import { recordDeliveryRetention } from './delivery-retention';
import { createHash } from 'node:crypto';
import type { HandlerCtx } from '@/lib/api/handlers/types';
import { ApiError } from '@/lib/api/types';
import type { SendMessageInput as SinkInput } from '@/lib/schemas';
import { sendMessageHandler } from '@/app/api/v1/messages/_handler';
import { OutboundApprovalRevokedError, OutboundAudioUnavailableError, OutboundLeaseLostError, OutboundPreflightDeferredError, OutboundSupersededError, OutboundWindowChangedError, type OutboundAttemptWrite } from '@/lib/channels/delivery-error';
import { z } from 'zod';
import { assertAudioStillApproved } from '../../agent/approved-audios';
import { assertConversationAudioAvailable, assertRawMediaNotPreviouslyManaged } from '../../agent/conversation-audios';
import type { Message } from '@/lib/types/messaging';
import { cancelJob, type Queryable } from '../../queue/queue';
import type { CrmEdgeConfig } from './mcp-client';
import type { SendMessageInput, SendOutcome } from './send-message';
import { decideOutboundRecovery, type RecoveryMessage } from './outbound-recovery';
import { guardObraFollowup } from '@/lib/obra-no-bolso/followup-guard';
import { prepareAgentMedia } from './prepare-media';
import { followupJobGate } from './followup-job-gate';
import { automaticPreflight } from '@/lib/automation/automatic-preflight';
import { currentAutomaticRecipient } from '@/lib/automation/current-recipient';
import { isUnavailableFollowupTemplate } from '@/lib/channels/followup-delivery';
import { outboundTiming } from '@/lib/channels/outbound-timing';
import { OUTBOUND_PREPARATION_BUDGET_MS,
  withServiceRequestBudget, resetServiceRequestBudget } from '@/lib/supabase/service-fetch';

export interface OutboundAttemptOptions {
  actor?: HandlerCtx['actor'];
  prepare?: () => Promise<SinkInput>;
  sleep?: (milliseconds:number)=>Promise<void>;
}

/** Um protocolo de envio usado pelos DOIS consumidores. Os CTEs de owner tomam
 * lock na mesma linha que o reaper: quem perdeu lease não prepara transporte.
 * messages.id = ledger.id na criação torna crash pré-insert retomável sem criar
 * outra mensagem. O CAS prepared -> started é o limite de incerteza da rede. */
export async function executeOutboundAttempt(
  db: Queryable, cfg: CrmEdgeConfig, input: SendMessageInput, options: OutboundAttemptOptions = {},
): Promise<SendOutcome> {
  const timing = outboundTiming({ organization_id: input.tenantId, job_id: input.jobId, seq: input.seq });
  let outcome = 'interrupted';
  try {
    let result = await withServiceRequestBudget(OUTBOUND_PREPARATION_BUDGET_MS,
      () => executeAttempt(db, cfg, input, options, timing));
    if(result.kind==='failed'||result.kind==='queued') await recordDeliveryRetention(db,input);
    if(result.kind==='failed') {
      const {rows}=await db.query<RecoveryMessage & {ledger_status:string}>(
        `select m.id,m.status,m.external_id,m.error_code,m.metadata,l.status ledger_status
          from send_ledger l join messages m on m.organization_id=l.organization_id and m.id=l.crm_message_id
          where l.organization_id=$1 and l.contact_id is not distinct from $2 and l.job_id=$3 and l.seq=$4`,
        [input.tenantId,input.leadId,input.jobId,input.seq]);
      const failed=rows[0];
      if(failed && (failed.metadata?.outbound_attempt as {phase?:string}|undefined)?.phase==='prepared' && decideOutboundRecovery(failed.ledger_status,failed)==='retry_safe') {
        await (options.sleep??(ms=>new Promise(resolve=>setTimeout(resolve,ms))))(2000);
        result=await withServiceRequestBudget(OUTBOUND_PREPARATION_BUDGET_MS,
          ()=>executeAttempt(db,cfg,input,options,timing));
      }
    }
    outcome = result.kind;
    return result;
  } finally {
    timing.finish(outcome);
  }
}

async function executeAttempt(
  db: Queryable, cfg: CrmEdgeConfig, input: SendMessageInput, options: OutboundAttemptOptions,
  timing: ReturnType<typeof outboundTiming>,
): Promise<SendOutcome> {
  const { tenantId: org, leadId: contact, jobId: job, workerId: owner, seq } = input;
  if (!owner) throw new OutboundLeaseLostError();
  const hash = (body: string) => createHash('sha256').update(body).digest('hex');
  type LedgerEntry = { id: string; status: string; window_reselect: boolean };
  const claim = await db.query<LedgerEntry>(
    `with owner as materialized (
       select id, kind='followup_turn' and payload->>'purpose'='send_message'
         and payload->>'fallback_template_id' is not null as window_reselect
       from job_queue where id=$1 and organization_id=$2 and contact_id is not distinct from $3
         and status='running' and locked_by=$4 for update
     ), claimed as (insert into send_ledger (organization_id,contact_id,job_id,seq,body_hash)
       select $2,$3,id,$5,$6 from owner on conflict (job_id,seq) do nothing returning id,status)
     select claimed.*, owner.window_reselect from claimed cross join owner`,
    [job, org, contact, owner, seq, hash(input.media ? JSON.stringify({ body: input.body, media: input.media }) : input.body)],
  );
  let ledger = claim.rows[0];
  if (!ledger) {
    const found = await db.query<LedgerEntry>(
      `select l.id,l.status,j.kind='followup_turn' and j.payload->>'purpose'='send_message'
         and j.payload->>'fallback_template_id' is not null as window_reselect
       from send_ledger l join job_queue j on j.id=l.job_id and j.organization_id=l.organization_id
       where l.organization_id=$1 and l.contact_id is not distinct from $2 and l.job_id=$3 and l.seq=$4
         and j.status='running' and j.locked_by=$5`, [org, contact, job, seq, owner],
    );
    ledger = found.rows[0];
  }
  if (!ledger) throw new OutboundLeaseLostError();
  const key = ledger.id;
  const readMessage = async (): Promise<RecoveryMessage | null> => {
    const { rows } = await db.query<RecoveryMessage>(
      `select id,status,external_id,error_code,metadata from messages
       where organization_id=$1 and contact_id is not distinct from $2 and direction='outbound'
         and metadata->>'idempotency_key'=$3`, [org, contact, key],
    );
    if (rows.length > 1) throw new Error('outbound_duplicate_identity');
    return rows[0] ?? null;
  };
  // O mesmo fence protege resultado, erro e requeue. Em particular, o booleano
  // local "transportStarted=false" de A não autoriza apagar o started de B.
  const writeAttemptState = async (id: string, change: OutboundAttemptWrite): Promise<Message> => {
    const { rows } = await db.query<Message>(
      `with owner as materialized (
         select id from job_queue where id=$1 and organization_id=$2 and locked_by=$3
           and contact_id is not distinct from $10 and status='running' for update
       ) update messages m set
         status=coalesce($8::jsonb->>'status',m.status),
         error_code=case when $8::jsonb ? 'error_code' then $8::jsonb->>'error_code' else m.error_code end,
         error_message=case when $8::jsonb ? 'error_message' then $8::jsonb->>'error_message' else m.error_message end,
         external_id=case when $8::jsonb ? 'external_id' then $8::jsonb->>'external_id' else m.external_id end,
         ack=case when $8::jsonb ? 'ack' then ($8::jsonb->>'ack')::integer else m.ack end,
         template_name=case when $8::jsonb ? 'template_name' then $8::jsonb->>'template_name' else m.template_name end,
         template_language=case when $8::jsonb ? 'template_language' then $8::jsonb->>'template_language' else m.template_language end,
         metadata=coalesce(m.metadata,'{}'::jsonb) || $6::jsonb || jsonb_build_object(
           'outbound_attempt',coalesce(m.metadata->'outbound_attempt','{}'::jsonb) || $7::jsonb)
       where m.id=$4 and m.organization_id=$2 and m.contact_id is not distinct from $10
         and m.metadata->>'idempotency_key'=$9
         and (m.metadata->'outbound_attempt'->>'phase') is not distinct from $5::text
         and (m.status not in ('sent','delivered','read') or m.external_id is null)
         and exists(select 1 from owner) returning m.*`,
      [job, org, owner, id, change.expectedPhase,
        JSON.stringify(change.queuedReason === undefined ? {} : { queued_reason: change.queuedReason }),
        JSON.stringify({ phase: change.phase, ...(change.retryable === undefined ? {} : { retryable: change.retryable }) }),
        JSON.stringify(change.patch), key, contact],
    );
    if (!rows[0]) throw new OutboundLeaseLostError();
    return rows[0];
  };
  const saveLedger = async (status: string, messageId: string | null, error: string | null) => {
    const {rows} = await db.query(`with owner as materialized (
      select id from job_queue where id=$6 and organization_id=$5 and status='running' and locked_by=$8 for update
    ) update send_ledger set status=$1,crm_message_id=coalesce($2,crm_message_id),last_error=$3,updated_at=now()
      where id=$4 and organization_id=$5 and job_id=$6 and seq=$7 and exists(select 1 from owner) returning id`,
      [status, messageId, error, key, org, job, seq, owner]);
    if (!rows.length) throw new OutboundLeaseLostError();
  };
  const settle = async (message: RecoveryMessage | null, afterSend: boolean): Promise<SendOutcome | null> => {
    const decision = decideOutboundRecovery(ledger!.status, message);
    if (decision === 'confirmed') {
      await saveLedger('accepted', message!.id, null);
      return { kind: afterSend ? 'sent' : 'already_sent', idempotencyKey: key, crmMessageId: message!.id };
    }
    if (decision === 'retry_safe') {
      if (!afterSend) return null;
      const queued = message?.status === 'queued';
      await saveLedger(queued ? 'queued' : 'failed', message?.id ?? null, message?.error_code ?? 'outbound_pre_network_failure');
      return { kind: queued ? 'queued' : 'failed', idempotencyKey: key, crmMessageId: message?.id ?? null };
    }
    const reason = decision === 'uncertain' ? 'outbound_delivery_uncertain' : 'outbound_rejected_terminal';
    if (message && decision === 'uncertain') {
      const phase = (message.metadata?.outbound_attempt as { phase?: string } | undefined)?.phase ?? null;
      try {
        await writeAttemptState(message.id, { expectedPhase: phase, phase: 'uncertain', patch: { status: 'failed', error_code: reason } });
      } catch (error) {
        if (error instanceof OutboundLeaseLostError) {
          const latest = await readMessage();
          if (decideOutboundRecovery(ledger!.status, latest) === 'confirmed') return settle(latest, afterSend);
        }
        throw error;
      }
      const latest = await readMessage();
      if (decideOutboundRecovery(ledger!.status, latest) === 'confirmed') return settle(latest, afterSend);
    }
    await saveLedger('failed', message?.id ?? null, reason);
    await cancelJob(db, job, owner, reason);
    return { kind: 'failed', idempotencyKey: key, crmMessageId: message?.id ?? null };
  };
  const previous = await readMessage();
  const outcome = await settle(previous, false);
  if (outcome) return outcome;

  const previousAttempt = previous?.metadata?.outbound_attempt as { input?: SinkInput; reselect_window?: boolean } | undefined;
  const persisted = previousAttempt?.input;
  let audioSource = persisted ? previous?.metadata?.approved_media ?? previous?.metadata?.approved_audio
    : input.media && 'agent_id' in input.media ? { agent_id: input.media.agent_id,
      audio_id: 'audio_id' in input.media ? input.media.audio_id : input.media.media_id, media_type: input.media.type } : undefined;
  const assertAudioApproved = async () => {
    if (!audioSource) return;
    const source = z.object({ agent_id: z.string().uuid(), audio_id: z.string().uuid() }).safeParse(audioSource);
    if (!source.success) throw new OutboundApprovalRevokedError();
    const approved = await assertAudioStillApproved(db, org, source.data.agent_id, source.data.audio_id, contact);
    const kind = 'type' in approved ? approved.type : 'audio';
    const originalKind = (audioSource as { media_type?: string }).media_type ?? 'audio';
    if (kind !== originalKind) throw new OutboundApprovalRevokedError();
    const { rows: requests } = await db.query<{ inbound: string | null }>(
      `select payload->>'inbound_message_id' as inbound from job_queue where organization_id=$1 and id=$2
       and kind='inbound_turn' and payload->>'conversation_id'=$3`, [org,job,input.conversationId]);
    audioSource = { ...source.data, media_id: source.data.audio_id, media_type: kind,
      fingerprint: approved.content_sha256 ?? null, request_inbound_id: requests[0]?.inbound ?? null };
    await assertConversationAudioAvailable(db, org, persisted?.conversation_id ?? input.conversationId,
      source.data.agent_id, source.data.audio_id, previous?.id ?? key, job, approved);
  };
  const approvalMetadata = () => audioSource ? { approved_media: audioSource,
    ...((audioSource as { media_type?: string }).media_type === 'audio' ? { approved_audio: audioSource } : {}) } : {};
  const messageId = previous?.id ?? key;
  let preparedSnapshot: string | undefined;

  try {
    timing.phase('prepare_media');
    await assertAudioApproved();
    const prepared: SinkInput = persisted ?? (options.prepare ? await options.prepare() : {
      conversation_id: input.conversationId, body: input.body,
      ...(input.template ? { type: 'template', template_name: input.template.name,
        template_language: input.template.language, template_values: input.template.values }
        : input.media ? { type: input.media.type,
          ...await prepareAgentMedia(cfg.supabase, input, key) }
        : { type: 'text' }),
    });
    const snapshot = JSON.stringify({ ...prepared, metadata: undefined });
    preparedSnapshot = snapshot;
    const rawFingerprint = prepared.metadata?.agent_media_fingerprint ?? previous?.metadata?.agent_media_fingerprint;
    const assertRawMedia = async () => {
      if (!audioSource && typeof rawFingerprint === 'string' && /^[a-f0-9]{64}$/.test(rawFingerprint))
        await assertRawMediaNotPreviouslyManaged(db,org,input.conversationId,rawFingerprint,messageId);
    };
    await assertAudioApproved();
    await assertRawMedia();
    await input.beforePersist?.();
    await sendMessageHandler(cfg.supabase, { organization_id: org, requestId: key,
      actor: options.actor ?? { type: 'ai_agent', id: cfg.agentActorId ?? 'agent-engine', role: 'manager' } }, {
      ...prepared, metadata: { ...prepared.metadata,
        ...(typeof rawFingerprint === 'string' ? { agent_media_fingerprint: rawFingerprint } : {}),
        ...approvalMetadata(), idempotency_key: key,
        ...(input.responseKey ? { response_key: input.responseKey, response_part_count: input.responsePartCount } : {}),
        outbound_attempt: { phase: 'prepared', input: { ...prepared, metadata: undefined } } },
    }, {
      messageId,
      loadAutomaticPreflight: contact ? scope => {
        if(scope.contactId!==contact || scope.conversationId!==prepared.conversation_id) throw new Error('automation_recipient_changed');
        return automaticPreflight(db,org,contact,prepared.conversation_id,scope.channelSessionId);
      } : undefined,
      onPhase: phase => {
        timing.phase(phase);
        // O transporte possui deadline específico do adapter (vídeo pode levar
        // mais que texto). Depois dele cada request mantém seu teto: auditoria
        // lenta não pode esgotar antecipadamente o prazo do evento de negócio.
        if (phase === 'transport') resetServiceRequestBudget(null);
      },
      writeAttemptState: (message, change) => writeAttemptState(message.id, change),
      beforeSend: async () => {
        const { rows } = await db.query<{ id: string }>(
          `with owner as materialized (select id from job_queue where id=$1 and organization_id=$2
             and status='running' and locked_by=$3 for update),
           prepared as (update messages set status='queued',
             type=case when metadata#>>'{outbound_attempt,reselect_window}'='true' then $8::jsonb->>'type' else type end,
             body=case when metadata#>>'{outbound_attempt,reselect_window}'='true' then $8::jsonb->>'body' else body end,
             template_name=case when metadata#>>'{outbound_attempt,reselect_window}'='true' then $8::jsonb->>'template_name' else template_name end,
             template_language=case when metadata#>>'{outbound_attempt,reselect_window}'='true' then $8::jsonb->>'template_language' else template_language end,
             error_code=null, error_message=null,
             metadata=coalesce(metadata,'{}'::jsonb) || $7::jsonb
             where id=$4 and organization_id=$2 and exists(select 1 from owner)
               and conversation_id=($8::jsonb->>'conversation_id')::uuid
               and status in ('queued','failed') and external_id is null
               and (metadata->'outbound_attempt'->'input' is null or
                    metadata->'outbound_attempt'->'input'=($7::jsonb)->'outbound_attempt'->'input')
               and coalesce(metadata->'outbound_attempt'->>'phase','prepared') in ('prepared','rejected') returning id)
           update send_ledger set crm_message_id=$4,body_hash=$5 where id=$6 and organization_id=$2
             and exists(select 1 from prepared) returning id`,
          [job, org, owner, messageId, hash(prepared.body ?? ''), key,
            JSON.stringify({ ...approvalMetadata(), idempotency_key: key, outbound_attempt: { phase: 'prepared', input: { ...prepared, metadata: undefined } } }), snapshot],
        );
        if (!rows.length) throw new OutboundLeaseLostError();
      },
      reselectOnWindowChange: ledger.window_reselect,
      beforeTransport: async (_message, requiredWindow) => {
        const gate = await followupJobGate(db, org, job, contact, owner);
        if (gate.retryAt) throw new OutboundPreflightDeferredError('followup_paused');
        if (!gate.allowed) throw new ApiError(403, 'forbidden', undefined, job, 'followup_inactive');
        const obra = contact ? await guardObraFollowup(db, org, job, contact) : { allowed: true };
        if (!obra.allowed) throw new ApiError(403, 'forbidden', undefined, job, 'obra_followup_not_eligible');
        // Depois da assinatura do Storage/pré-voo e antes do CAS que abre a rede.
        await assertAudioApproved();
        await assertRawMedia();
        await input.beforePersist?.();
        const { rows } = await db.query<{ id: string | null; window_changed?: boolean }>(
          `with owner as materialized (select id from job_queue where id=$1 and organization_id=$2
             and status='running' and locked_by=$3 for update),
           eligible_flow as materialized (select e.id from followup_enrollments e join job_queue j
             on e.id::text=j.payload->>'followup_enrollment_id' and e.organization_id=j.organization_id and e.contact_id=j.contact_id
             where j.id=$1 and j.organization_id=$2 and exists(select 1 from owner)
               and e.status in ('active','waiting_reply') and e.current_node_id=j.payload->>'node_id'
               and (j.payload->>'node_epoch' is null or e.node_epoch=(j.payload->>'node_epoch')::integer)
               and public.fn_followup_job_live($2,$1,j.contact_id) for update of e),
           eligible_conversation as materialized (select v.id,
             coalesce(v.last_inbound_at > clock_timestamp() - interval '24 hours', false) as window_open
             from conversations v join messages m
             on m.conversation_id=v.id and m.organization_id=v.organization_id
             join contacts c on c.id=v.contact_id and c.organization_id=v.organization_id
             where m.id=$4 and v.organization_id=$2 and exists(select 1 from owner)
               and not c.force_human and not c.is_blocked and not c.is_anonymized
               and not public.fn_responsible_waiting($2,c.id)
               and v.assignee_kind is distinct from 'user' and v.status not in ('closed','archived')
               and (v.bot_silenced_until is null or v.bot_silenced_until<=now()) for update of v),
           eligible_contact as materialized (select c.id from contacts c join job_queue j
             on j.contact_id=c.id and j.organization_id=c.organization_id
             where j.id=$1 and j.organization_id=$2 and j.kind='followup_turn'
               and exists(select 1 from owner) and public.fn_obra_followup_live($2,$1,c.id)
               and public.fn_followup_job_live($2,$1,c.id) for update of c),
           start_transport as (update messages set status='sending',
              metadata=jsonb_set(metadata,'{outbound_attempt,phase}','"started"'::jsonb)
                || coalesce((select jsonb_build_object('automation_destination_phone',c.phone_number)
                  from contacts c where c.id=messages.contact_id and c.organization_id=$2
                    and not c.is_anonymized), '{}'::jsonb)
           where id=$4 and organization_id=$2 and status='queued'
             and metadata->'outbound_attempt'->>'phase'='prepared'
             and metadata->'outbound_attempt'->'input'=$7::jsonb
             and public.fn_case_internal_outbound_live($2,$1,$4)
             and ($5::boolean or exists(select 1 from eligible_conversation))
             and ($6::text is null or not exists(select 1 from eligible_conversation where window_open<>($6='open')))
             and (not exists(select 1 from job_queue where id=$1 and organization_id=$2
               and payload->>'followup_enrollment_id' is not null) or exists(select 1 from eligible_flow))
             and (not exists(select 1 from job_queue where id=$1 and organization_id=$2 and kind='followup_turn')
               or exists(select 1 from eligible_contact))
             and exists(select 1 from owner) returning id)
           select id, false as window_changed from start_transport
           union all select null, true from eligible_conversation where $6::text is not null and window_open<>($6='open')`,
          [job, org, owner, messageId, (options.actor?.type === 'user' || options.actor?.type === 'responsible'), requiredWindow ?? null, snapshot],
        );
        if (rows[0]?.window_changed) {
          if (ledger.window_reselect) throw new OutboundWindowChangedError();
          throw new OutboundSupersededError();
        }
        if (!rows.length) {
          const owned = await db.query('select id from job_queue where id=$1 and organization_id=$2 and status=\'running\' and locked_by=$3',
            [job, org, owner]);
          if (owned.rows.length) {
            const live = await db.query<{ live: boolean }>(
              'select public.fn_case_internal_outbound_live($1,$2,$3) live', [org,job,messageId]);
            if (live.rows[0]?.live === false) throw new OutboundSupersededError('human_in_control');
            if (contact) await currentAutomaticRecipient(cfg.supabase, org, contact);
            const current = await followupJobGate(db, org, job, contact, owner);
            if (!current.allowed && !current.retryAt)
              throw new ApiError(403, 'forbidden', undefined, job, 'followup_inactive');
            throw new OutboundPreflightDeferredError('automation_command_changed');
          }
          throw new OutboundLeaseLostError();
        }
      },
    });
  } catch (error) {
    timing.fault();
    timing.phase('reconcile');
    if (error instanceof OutboundLeaseLostError) throw error;
    if (previous && previousAttempt?.reselect_window && !preparedSnapshot) {
      if (error instanceof Error && isUnavailableFollowupTemplate(error.message)) {
        await writeAttemptState(previous.id, { expectedPhase: 'prepared', phase: 'rejected', retryable: false,
          patch: { status: 'failed', error_code: error.message } });
        return (await settle(await readMessage(), true))!;
      }
      throw error;
    }
    if (error instanceof OutboundWindowChangedError && ledger.window_reselect && preparedSnapshot) {
      // Retoma o mesmo job para que ambos os consumidores recalculem a janela e
      // reapliquem os gates de conteúdo. O marcador não pode apagar um STARTED.
      const changed = await db.query(`with owner as materialized (
          select id from job_queue where id=$1 and organization_id=$2 and contact_id is not distinct from $3
            and status='running' and locked_by=$4 for update
        ) update messages set metadata=jsonb_set(metadata,'{outbound_attempt}',
            '{"phase":"prepared","reselect_window":true}'::jsonb), error_code=$7
          where id=$5 and organization_id=$2 and contact_id is not distinct from $3
            and metadata->>'idempotency_key'=$6 and status='queued' and external_id is null
            and metadata->'outbound_attempt'->>'phase'='prepared'
            and metadata->'outbound_attempt'->'input'=$8::jsonb
            and exists(select 1 from owner) returning id`,
        [job, org, contact, owner, messageId, key, error.message, preparedSnapshot]);
      if (!changed.rows.length) throw new OutboundLeaseLostError();
      return (await settle(await readMessage(), true))!;
    }
    if (error instanceof OutboundSupersededError || error instanceof OutboundAudioUnavailableError) {
      const reason = error.message;
      const message = await readMessage();
      const phase = (message?.metadata?.outbound_attempt as { phase?: string } | undefined)?.phase;
      // Também encerra a linha de um retry que foi dispensado no beforePersist.
      if (message && phase === 'prepared') {
        await writeAttemptState(message.id, { expectedPhase: 'prepared', phase: 'rejected', retryable: false,
          patch: { status: 'failed', error_code: reason,
            error_message: error instanceof OutboundAudioUnavailableError ? 'Esta mídia deixou de estar disponível para o atendimento antes do envio.' : 'Resposta dispensada porque chegou uma nova mensagem.' } });
      }
      await saveLedger('vetoed', message?.id ?? null, reason);
      throw error; // O turno conserva sua lane até terminar o laço de tools.
    }
    if (error instanceof ApiError && error.status === 403) {
      const message = await readMessage();
      if (message?.metadata?.outbound_attempt &&
          (message.metadata.outbound_attempt as { phase?: string }).phase === 'prepared') {
        await writeAttemptState(message.id, { expectedPhase: 'prepared', phase: 'rejected', retryable: false,
          patch: { status: 'failed', error_code: 'automatic_send_blocked' } });
      }
      await saveLedger('vetoed', message?.id ?? null, 'automatic_send_blocked');
      return { kind: 'blocked', idempotencyKey: key };
    }
    // Se a rede pode ter começado, settle fecha a tentativa como incerta. Antes
    // da criação da mensagem, preserva requested para retomada sob novo lease.
    const message = await readMessage();
    if (message) return (await settle(message, true))!;
    throw error;
  }
  timing.phase('reconcile');
  return (await settle(await readMessage(), true))!;
}
