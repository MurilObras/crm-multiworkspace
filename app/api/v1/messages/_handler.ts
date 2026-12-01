import type { AutomaticPreflight } from "@/lib/automation/automatic-preflight";
import { z } from 'zod';
/**
 * Core handlers para messages (list + send).
 *
 * Reusados por:
 *  - POST /api/v1/messages (sendMessageHandler)
 *  - GET  /api/v1/conversations/[id]/messages (listMessagesHandler)
 *  - MCP tools (S-13.04)
 */
import type { SupabaseClient } from "@supabase/supabase-js";

import { ApiError } from "@/lib/api/types";
import type { Actor, HandlerCtx } from "@/lib/api/handlers/types";
import { audit } from "@/lib/audit";
import { DeliveryRejectedError, OutboundAudioUnavailableError, OutboundLeaseLostError, OutboundPreflightDeferredError, OutboundSupersededError, OutboundWindowChangedError, type OutboundAttemptWrite } from "@/lib/channels/delivery-error";
import { isWindowOpen } from "@/lib/agent-engine/guardrails/messaging-window";
import {
  capabilitiesOf,
  CHANNEL_SESSION_REF_COLUMNS,
  DEFAULT_CHANNEL_PROVIDER,
  getAdapter,
  resolveSessionRef,
  type ChannelSessionRef,
} from "@/lib/channels";
import { ARCHIVED_AT, queryTolerantToMissingArchived } from "@/lib/channels/archived";
import { conferirDefinicao } from "@/lib/channels/conferir-definicao";
import { isMediaPathOwnedBy } from "@/lib/messaging/media/upload-validation";
import {
  buildVcard,
  normalizePhoneForDisplay,
  parseDialablePhone,
  phoneToWhatsappId,
} from "@/lib/messaging/contact-card";
import type { ListMessagesQuery, SendMessageInput } from "@/lib/schemas";
import { sendTemplateForSession } from "@/lib/channels/meta/send-template-for-session";
import { createAdminClient } from "@/lib/supabase/admin";
import type { Message } from "@/lib/types/messaging";
import type { OutboundSendPhase } from '@/lib/channels/outbound-timing';
import { currentAutomaticRecipient } from "@/lib/automation/current-recipient";
import { decidirElegibilidade, normalizarInstante } from "@/lib/ai/elegibilidade/gate";
import { getRequestPool } from "@/lib/agent-engine/db/request-pool";
import { prepareCaseResolution, assertCaseResolutionBeforeTransport, cancelCaseResolution } from "@/lib/escalacao/resolucao-vinculada";
import { logger } from "@/lib/logger";

type SB = SupabaseClient;

const MSG_COLS =
  "id, organization_id, conversation_id, channel_session_id, contact_id, external_id, type, direction, status, ack, error_code, error_message, body, media_url, media_mime, media_size_bytes, media_storage_path, media_derived_status, sent_via, sent_by_user_id, sent_at, delivered_at, read_at, metadata, edited_at, revoked_at, reply_to_message_id, created_at";

function actorAuditPayload(actor: Actor): {
  actorUserId: string | null;
  metadataActor: Record<string, unknown>;
} {
  if (actor.type === "user") {
    return { actorUserId: actor.id, metadataActor: { actor_type: "user" } };
  }
  return {
    actorUserId: null,
    metadataActor: {
      actor_type: actor.type,
      actor_id: actor.id,
      ...(actor.type === "ai_agent" && actor.api_token_id
        ? { actor_api_token_id: actor.api_token_id }
        : {}),
    },
  };
}

// ---------------------------------------------------------------------------
// list
// ---------------------------------------------------------------------------

const cursorSchema = z.object({
  sent_at: z.string().datetime({ offset: true }),
  created_at: z.string().datetime({ offset: true }).optional(),
  id: z.string().uuid(),
});
type MsgCursorPayload = z.infer<typeof cursorSchema>;
function encodeMsgCursor(p: MsgCursorPayload): string {
  return Buffer.from(JSON.stringify(p), "utf8").toString("base64url");
}
function decodeMsgCursor(raw: string): MsgCursorPayload | null {
  try {
    const parsed = cursorSchema.safeParse(JSON.parse(Buffer.from(raw, "base64url").toString("utf8")));
    return parsed.success ? parsed.data : null;
  } catch { return null; }
}

export interface ListMessagesResult {
  messages: Message[];
  cursor: string | null;
  has_more: boolean;
}

export async function listMessagesHandler(
  supabase: SB,
  ctx: HandlerCtx,
  conversationId: string,
  q: ListMessagesQuery,
): Promise<ListMessagesResult> {
  // A CONSULTA VAI DO MAIS NOVO PARA O MAIS VELHO — de propósito.
  //
  // Antes era `ascending: true`: a primeira página trazia as `limit` mensagens
  // MAIS ANTIGAS da conversa, e as novas ficavam atrás do cursor. Numa conversa
  // com mais mensagens que o limite (50, o padrão), o atendente simplesmente
  // NÃO VIA o que acabou de chegar — a tela travava num ponto do passado e não
  // se mexia mais, por mais que o cliente escrevesse.
  //
  // Medido numa instalação real: conversa com 64 mensagens: a tela parava na
  // #50 (16:15) e as 14 seguintes (16:20 → 16:48) eram invisíveis, embora
  // gravadas. E piora com o uso: quanto mais se conversa com alguém, mais
  // mensagens novas somem. Num CRM de WhatsApp, é a conversa mais importante
  // que fica pior.
  //
  // Chat lê de baixo para cima: o padrão certo é buscar as ÚLTIMAS N e paginar
  // para trás ao rolar. O cursor, portanto, passa a andar para o passado
  // (`lt`), e não mais para o futuro.
  let query = supabase
    .from("messages")
    .select(MSG_COLS)
    .eq("conversation_id", conversationId)
    .is("metadata->>reconciled_into_message_id", null)
    .eq("organization_id", ctx.organization_id)
    .order("sent_at", { ascending: false })
    .order("created_at", { ascending: false })
    .order("id", { ascending: false })
    .limit(q.limit + 1);

  if (q.cursor) {
    const c = decodeMsgCursor(q.cursor);
    if (!c) {
      throw new ApiError(400, "invalid_cursor", undefined, ctx.requestId, "Cursor inválido.");
    }
    // Cursor antigo: descubra o desempate da âncora dentro da MESMA conversa/org.
    // Não use UUID como cronologia nem reinicie silenciosamente a paginação.
    let createdAt = c.created_at;
    if (!createdAt) {
      const { data: anchor, error: anchorError } = await supabase.from("messages")
        .select("created_at").eq("organization_id", ctx.organization_id)
        .eq("conversation_id", conversationId).eq("id", c.id).eq("sent_at", c.sent_at).maybeSingle();
      if (anchorError) throw new ApiError(500, "internal_error", undefined, ctx.requestId, "Erro ao ler cursor.");
      if (!anchor) throw new ApiError(400, "invalid_cursor", undefined, ctx.requestId, "Cursor inválido.");
      createdAt = anchor.created_at as string;
    }
    query = query.or(`sent_at.lt.${c.sent_at},and(sent_at.eq.${c.sent_at},created_at.lt.${createdAt}),and(sent_at.eq.${c.sent_at},created_at.eq.${createdAt},id.lt.${c.id})`);
  }

  const { data, error } = await query;
  if (error) {
    throw new ApiError(500, "internal_error", undefined, ctx.requestId, error.message);
  }

  const rows = (data ?? []) as unknown as Message[];
  const hasMore = rows.length > q.limit;
  const page = hasMore ? rows.slice(0, q.limit) : rows;

  // Em ordem decrescente, o ÚLTIMO da página é o mais antigo dela — é dele que
  // sai o cursor, porque a próxima página é a que vem ANTES no tempo.
  const oldest = page[page.length - 1];
  const cursor =
    hasMore && oldest ? encodeMsgCursor({ sent_at: oldest.sent_at, created_at: oldest.created_at, id: oldest.id }) : null;

  // A RESPOSTA continua cronológica (antigo → novo), igual a antes: o consumidor
  // renderiza de cima para baixo sem mudar nada. O que mudou foi QUAIS mensagens
  // entram na página, não a ordem em que saem.
  return { messages: page.slice().reverse(), cursor, has_more: hasMore };
}

// ---------------------------------------------------------------------------
// send
// ---------------------------------------------------------------------------

function previewFrom(input: {
  body?: string;
  media_url?: string;
  media_storage_path?: string;
  type?: string;
}): string {
  if (input.body) return input.body.slice(0, 280);
  if (input.media_url || input.media_storage_path) return `[${input.type ?? "media"}]`;
  return "";
}

/**
 * Atendente respondeu manualmente → IA fica quieta nesta conversa por uma janela curta,
 * renovada a cada mensagem humana (sliding window). Sem isto, a IA só "parecia" quieta
 * por coincidência de timing (nenhum turno novo disparado) e voltava a responder junto
 * com o humano assim que o cliente mandava a próxima mensagem — `isLeadInHandoff`
 * (lib/agent-engine/agent/human-handoff.ts) só olhava `force_human`/`bot_silenced_until`,
 * e nenhum envio manual tocava nenhum dos dois.
 */
const HUMAN_REPLY_SILENCE_MS = 5 * 60 * 1000;

/**
 * Postgres 'infinity' (handoff permanente — regex/tool/orquestrador) chega do PostgREST
 * como o literal texto "infinity", que `new Date(...)` não parseia. Nunca encurtar isso
 * para uma janela de 5min: se já está travado pra sempre, este helper não mexe.
 */
function extendBotSilence(current: string | null, now: string): string | undefined {
  if (current === "infinity") return undefined;
  const candidate = new Date(new Date(now).getTime() + HUMAN_REPLY_SILENCE_MS);
  if (current && new Date(current) >= candidate) return undefined;
  return candidate.toISOString();
}

export async function sendMessageHandler(
  supabase: SB,
  ctx: HandlerCtx,
  input: SendMessageInput,
  options?: {
    messageId?: string;
    beforeSend?: (message: Message) => Promise<void>;
    beforeTransport?: (message: Message, requiredWindow?: 'open' | 'closed') => Promise<void>;
    reselectOnWindowChange?: boolean;
    loadAutomaticPreflight?: (scope:{conversationId:string;contactId:string;channelSessionId:string}) => Promise<AutomaticPreflight>;
    writeAttemptState?: (message: Message, change: OutboundAttemptWrite) => Promise<Message>;
    onPhase?: (phase: OutboundSendPhase) => void;
    /**
     * Idempotência de escrita MANUAL: quando o INSERT colide (23505) porque já
     * existe uma linha com o MESMO `messageId` e a MESMA `idempotency_key`,
     * devolve a linha existente SEM re-transportar — o "resultado iniciado/
     * incerto" daquela tentativa não autoriza outro transporte. O caminho de
     * automação NÃO passa este flag (ele segue reagendando `queued`).
     */
    returnExistingOnConflict?: boolean;
  },
): Promise<Message> {
  if (input.resolve_case_id) {
    if (ctx.actor.type !== "user") throw new ApiError(403, "forbidden", undefined, ctx.requestId, "Somente atendentes podem resolver uma consulta com a resposta.");
    if (!((input.type === "text" && input.body?.trim()) || (input.type === "audio" && input.media_storage_path)))
      throw new ApiError(422, "validation_failed", undefined, ctx.requestId, "Use uma resposta em texto ou áudio para resolver a consulta.");
  }
  options?.onPhase?.('recipient');
  // Um ID deterministico manual nao vincula a mensagem a um plano de automacao.
  // As RPCs do plano sao exclusivas de service_role; o envio manual conserva
  // o client autenticado, as guardas do sink e sua atualizacao normal de previa.
  // Os demais consumidores conservam o fence do plano, inclusive se passarem
  // returnExistingOnConflict com um ator nao humano.
  const manualIdempotency = ctx.actor.type === "user" && options?.returnExistingOnConflict === true;
  // `archived_at` entra pelo helper tolerante porque este é O caminho de saída do
  // sistema inteiro (UI, automação, MCP e o agente passam por aqui): num clone que
  // subiu o código sem a migration 0106, pedir a coluna direto derrubaria TODO
  // envio com 42703. Sem a coluna, nada está arquivado — e a consulta sem ela é a
  // consulta certa (ver lib/channels/archived).
  const convSelect = (comArchived: boolean) =>
    `id, organization_id, contact_id, channel_session_id, is_group, group_chat_id, bot_silenced_until, last_inbound_at, provider_conversation_id, contacts:contact_id(phone_number, wa_identity, wa_lid, is_blocked), channel_sessions:channel_session_id(${CHANNEL_SESSION_REF_COLUMNS}, status${comArchived ? `, ${ARCHIVED_AT}` : ""})`;
  const { data: conv, error: convErr } = await queryTolerantToMissingArchived(
    () => supabase.from("conversations").select(convSelect(true)).eq("id", input.conversation_id).eq("organization_id", ctx.organization_id).maybeSingle(),
    () => supabase.from("conversations").select(convSelect(false)).eq("id", input.conversation_id).eq("organization_id", ctx.organization_id).maybeSingle(),
  );

  if (convErr) {
    throw new ApiError(500, "internal_error", undefined, ctx.requestId, convErr.message);
  }
  if (!conv) {
    throw new ApiError(404, "not_found", undefined, ctx.requestId, "Conversa não encontrada.");
  }

  type Joined = {
    id: string;
    organization_id: string;
    contact_id: string;
    channel_session_id: string;
    is_group: boolean;
    group_chat_id: string | null;
    bot_silenced_until: string | null;
    last_inbound_at: string | null;
    /** Thread do provider, quando ele endereça por thread própria (migration 0132). */
    provider_conversation_id: string | null;
    contacts: {
      phone_number: string | null;
      wa_identity: string | null;
      wa_lid: string | null;
      is_blocked: boolean;
    } | null;
    channel_sessions: (ChannelSessionRef & { status: string; archived_at?: string | null }) | null;
  };
  const c = conv as unknown as Joined;
  if ((ctx.actor.type !== "user" && ctx.actor.type !== "responsible")) {
    await currentAutomaticRecipient(supabase,ctx.organization_id,c.contact_id);
  }

  if (c.contacts?.is_blocked) {
    throw new ApiError(
      403,
      "forbidden",
      undefined,
      ctx.requestId,
      "Contato bloqueou o atendimento.",
    );
  }

  if (input.media_storage_path && !isMediaPathOwnedBy(input.media_storage_path, c.organization_id, c.id)) {
    throw new ApiError(
      422,
      "invalid_media_path",
      undefined,
      ctx.requestId,
      "media_storage_path fora da conversa.",
    );
  }

  let outboundBody = input.body ?? null;
  let outboundMetadata: Record<string, unknown> = { ...(input.metadata ?? {}) };

  if (input.type === "contact") {
    const sharedId = input.metadata?.shared_contact_id;
    const inline = input.metadata?.shared_contact;

    if (typeof sharedId === "string" && sharedId.length > 0) {
      const { data: shared, error: sharedErr } = await supabase
        .from("contacts")
        .select("id, display_name, name, phone_number, is_anonymized, is_blocked")
        .eq("id", sharedId)
        .eq("organization_id", ctx.organization_id)
        .maybeSingle();
      if (sharedErr) {
        throw new ApiError(500, "internal_error", undefined, ctx.requestId, sharedErr.message);
      }
      if (!shared) {
        throw new ApiError(404, "not_found", undefined, ctx.requestId, "Contato não encontrado.");
      }
      const row = shared as {
        id: string;
        display_name: string | null;
        name: string | null;
        phone_number: string | null;
        is_anonymized: boolean;
        is_blocked: boolean;
      };
      if (row.is_anonymized) {
        throw new ApiError(
          422,
          "contact_anonymized",
          undefined,
          ctx.requestId,
          "Contato anonimizado não pode ser compartilhado.",
        );
      }
      if (!row.phone_number) {
        throw new ApiError(
          422,
          "missing_phone_number",
          undefined,
          ctx.requestId,
          "Contato sem telefone para envio como cartão.",
        );
      }
      const displayName = row.display_name ?? row.name ?? row.phone_number;
      outboundBody = displayName;
      outboundMetadata = {
        ...outboundMetadata,
        shared_contact: {
          contact_id: row.id,
          name: displayName,
          phone_number: row.phone_number,
        },
      };
    } else if (inline && typeof inline === "object" && !Array.isArray(inline)) {
      const o = inline as Record<string, unknown>;
      const rawPhone = typeof o.phone_number === "string" ? o.phone_number : "";
      const phone = parseDialablePhone(rawPhone);
      if (!phone) {
        throw new ApiError(
          422,
          "invalid_payload",
          undefined,
          ctx.requestId,
          "Telefone inválido para envio como cartão.",
        );
      }
      const nameRaw = typeof o.name === "string" ? o.name.trim() : "";
      const displayName = nameRaw || phone;
      outboundBody = displayName;
      outboundMetadata = {
        ...outboundMetadata,
        shared_contact: { name: displayName, phone_number: phone },
      };
    } else {
      throw new ApiError(
        422,
        "invalid_payload",
        undefined,
        ctx.requestId,
        "Informe metadata.shared_contact_id ou metadata.shared_contact com telefone.",
      );
    }
  }

  const now = new Date().toISOString();
  // ─── A CITAÇÃO, e a checagem que ela obriga ────────────────────────────────
  //
  // O id da citada vem do CLIENTE. Sem confirmar que ela é da MESMA conversa,
  // alguém poderia citar uma mensagem de outra conversa — e a citação é
  // renderizada com o texto, então isso vaza conteúdo de um atendimento para
  // dentro de outro. O filtro de conversa é o que fecha isso; o de organização
  // vem de brinde por `conversation_id` já ser desta org.
  //
  // Recusar em silêncio (citar nada) seria pior que recusar alto: quem clicou
  // "responder" veria a mensagem sair sem o fio e não saberia por quê.
  let citada: { id: string; external_id: string | null } | null = null;
  if (input.reply_to_message_id) {
    const { data: alvo } = await supabase
      .from("messages")
      .select("id, external_id")
      .eq("id", input.reply_to_message_id)
      .eq("organization_id", ctx.organization_id)
      .eq("conversation_id", c.id)
      .maybeSingle();

    if (!alvo) {
      throw new ApiError(
        422,
        "validation_error",
        undefined,
        ctx.requestId,
        "A mensagem citada não é desta conversa.",
      );
    }
    citada = alvo as { id: string; external_id: string | null };
  }

  const insertRow = {
    ...(options?.messageId ? { id: options.messageId } : {}),
    organization_id: c.organization_id,
    // Guardado mesmo quando o canal não sabe citar: o fio existe no NOSSO
    // histórico de qualquer jeito, e é o que a tela desenha.
    reply_to_message_id: citada?.id ?? null,
    conversation_id: c.id,
    channel_session_id: c.channel_session_id,
    contact_id: c.contact_id,
    type: input.type,
    ...(input.type === "template" ? {template_name:input.template_name,template_language:input.template_language} : {}),
    direction: "outbound" as const,
    status: "queued",
    body: input.body ?? null,
    media_url: input.media_url ?? null,
    media_mime: input.media_mime ?? null,
    media_storage_path: input.media_storage_path ?? null,
    media_size_bytes: input.media_size_bytes ?? null,
    sent_via: (ctx.actor.type !== "user" && ctx.actor.type !== "responsible") ? ("ai" as const) : ("user" as const),
    sent_by_user_id: ctx.actor.type === "user" ? ctx.actor.id : null,
    sent_at: now,
    metadata: {
      ...(input.metadata ?? {}),
      ...(ctx.actor.type === "ai_agent" ? { ai_actor_id: ctx.actor.id } : {}),
    },
  };

  options?.onPhase?.('persist_message');
  let { data: created, error: insErr } = await supabase
    .from("messages")
    .insert(insertRow)
    .select(MSG_COLS)
    .single();

  if (insErr?.code === '23505' && options?.messageId) {
    const existing = await supabase.from('messages').select(MSG_COLS)
      .eq('id', options.messageId).eq('organization_id', ctx.organization_id)
      .eq('conversation_id', c.id).eq('contact_id', c.contact_id)
      .eq('metadata->>idempotency_key', input.metadata?.idempotency_key).maybeSingle();
    if (existing.error || !existing.data) throw new OutboundLeaseLostError();
    if (options?.returnExistingOnConflict) {
      // O hash original fica gravado na PRÓPRIA mensagem, então a colisão de PK
      // verifica o vínculo chave→payload mesmo depois da limpeza do
      // idempotency_keys: hash diferente é 409, nunca replay silencioso.
      const existingHash = (existing.data as { metadata?: Record<string, unknown> }).metadata?.idempotency_hash;
      if (existingHash !== input.metadata?.idempotency_hash) {
        throw new ApiError(409, "idempotency_conflict", undefined, ctx.requestId, "Requisicão repetida com conteúdo divergente.");
      }
      return existing.data as unknown as Message;
    }
    created = existing.data;
    insErr = null;
  }

  if (insErr || !created) {
    throw new ApiError(
      500,
      "internal_error",
      undefined,
      ctx.requestId,
      insErr?.message ?? "insert_failed",
    );
  }
  let message = created as unknown as Message;
  if (options?.messageId && ['sent', 'delivered', 'read'].includes(message.status) && message.external_id) return message;

  // Autoridade fica numa intenção de serviço, nunca no metadata editável do
  // navegador. Sem preparar a intenção, o transporte não começa.
  if (input.resolve_case_id && ctx.actor.type === "user") {
    try {
      await prepareCaseResolution(getRequestPool(), {
        organizationId: ctx.organization_id, conversationId: c.id,
        messageId: message.id, caseId: input.resolve_case_id, actorUserId: ctx.actor.id,
      });
    } catch {
      await createAdminClient().from("messages").update({ status: "failed", error_code: "case_resolution_unavailable",
        error_message: "A consulta não pôde ser vinculada. Nenhuma resposta foi enviada." })
        .eq("organization_id", ctx.organization_id).eq("id", message.id);
      try { await cancelCaseResolution(getRequestPool(), { organizationId: ctx.organization_id, messageId: message.id }); }
      catch { /* Sem transporte. A pendência permanece visível para conferência. */ }
      throw new ApiError(409, "state_conflict", undefined, ctx.requestId,
        "Não foi possível vincular esta consulta. Recarregue e confira o caso antes de enviar.");
    }
  }

  options?.onPhase?.('prepare_transport');
  // Tentativas do ledger escrevem pelo fence transacional do executor. Uma
  // checagem antes deste UPDATE não bastaria: o lease pode mudar durante o await.
  const writeState = async (
    patch: Record<string, unknown>, expectedPhase: 'prepared' | 'started' = 'prepared',
    phase: OutboundAttemptWrite['phase'] = expectedPhase, retryable?: boolean,
  ) => {
    if (options?.writeAttemptState) {
      const { metadata, ...fields } = patch;
      const queuedReason = (metadata as Record<string, unknown> | undefined)?.queued_reason;
      return { data: await options.writeAttemptState(message, {
        patch: fields, expectedPhase, phase, retryable,
        ...(typeof queuedReason === 'string' ? { queuedReason } : {}),
      }), error: null };
    }
    // Só o resultado escrito pelo servidor pode confirmar uma intenção. O
    // INSERT original e as validações continuam no client autenticado.
    const statusClient = input.resolve_case_id ? createAdminClient() : supabase;
    return statusClient.from('messages').update(patch).eq('id', message.id)
      .eq('organization_id', ctx.organization_id).select(MSG_COLS).maybeSingle();
  };

  // Campanha vincula a linha e repete opt-out antes de qualquer transporte.
  if (options) {
    try {
      await options.beforeSend?.(message);
    } catch (error) {
      if (error instanceof OutboundLeaseLostError) throw error;
      const rejected = {
        status: "failed", error_code: "send_guard_rejected",
        error_message: "Envio interrompido antes do transporte.",
      };
      if (options.writeAttemptState || input.resolve_case_id) await writeState(rejected);
      else await supabase.from('messages').update(rejected).eq('id', message.id).eq('organization_id', ctx.organization_id);
      throw error;
    }
  }

  // O canal vem da SESSÃO (migration 0087), não de um literal. O fallback só
  // alcança o caso em que o embed não trouxe a sessão — impossível hoje
  // (`conversations.channel_session_id` é NOT NULL com FK ON DELETE RESTRICT),
  // e ainda assim mantido para não trocar o desfecho desse ramo defensivo.
  const provider = c.channel_sessions?.provider ?? DEFAULT_CHANNEL_PROVIDER;
  const adapter = getAdapter(provider);
  const utilityFallback = input.type === "template" && capabilitiesOf(provider).utilityFollowupFallback === true &&
    ctx.actor.type !== "user" && ctx.actor.type !== "responsible";
  const reselectOnWindowChange = options?.reselectOnWindowChange && capabilitiesOf(provider).utilityFollowupFallback === true;
  const lateTextWindow = reselectOnWindowChange && input.type === "text";
  const chatId = adapter.resolveRecipient({
    isGroup: c.is_group,
    groupChatId: c.group_chat_id,
    phoneNumber: c.contacts?.phone_number,
    waIdentity: c.contacts?.wa_identity,
    waLid: c.contacts?.wa_lid,
  });

  if (c.channel_sessions?.archived_at) {
    // Canal ARQUIVADO = canal excluído pelo usuário: a sessão já foi deslogada e
    // removida do transporte, e a credencial do canal oficial já foi revogada. É a
    // promessa da migration 0106 ("não é mais elegível para envio") virando
    // comportamento.
    //
    // `failed` e não `queued` de propósito: fila implica "vai sair quando der", e
    // por este canal não vai sair nunca. Falha com código é o que aparece na tela
    // e é o que o ledger do agente lê como desfecho TERMINAL — em `queued` o
    // follow-up ficaria retentando contra um número que não existe mais.
    // Vem ANTES de `isConfigured`: um canal excluído não espera configuração.
    const { data: updated } = await writeState({
        status: "failed",
        error_code: "channel_archived",
        error_message: "Este número foi excluído da Central de Conexões.",
      });
    if (updated) message = updated as unknown as Message;
  } else if (
    input.type !== "template" &&
    !capabilitiesOf(provider).freeformOutsideWindow &&
    !isWindowOpen(new Date(), c.last_inbound_at ? new Date(c.last_inbound_at) : null)
  ) {
    if (lateTextWindow) throw new OutboundWindowChangedError();
    // Proteção universal do sink, inclusive mídia e texto fixo. A cadeia do agente
    // já roda antes daqui; repeti-la consumiria pacing/quotas duas vezes.
    // Janela fechada não espera configuração nem sessão: falha terminal na linha,
    // nunca queued (que reagendaria sem consumir attempts). Só inbound reabre.
    const { data: updated, error } = await writeState({
        status: "failed",
        error_code: "messaging_window_closed",
        error_message: "Janela de atendimento encerrada. Envie um template aprovado ou aguarde uma resposta do contato.",
      });
    if (error || !updated) {
      throw new ApiError(500, "internal_error", undefined, ctx.requestId, error?.message ?? "message_update_failed");
    }
    message = updated as unknown as Message;
  } else if (!adapter.isConfigured({ channelSessionId: c.channel_session_id })) {
    const { data: updated } = await writeState({
        status: 'queued',
        metadata: { ...(message.metadata ?? {}), queued_reason: adapter.codes.notConfigured },
      });
    if (updated) message = updated as unknown as Message;
  } else if (!chatId) {
    const { data: updated } = await writeState({
        status: "failed",
        error_code: "missing_phone_number",
        error_message: "Contato sem telefone para envio WhatsApp.",
      });
    if (updated) message = updated as unknown as Message;
  } else if (!c.channel_sessions || c.channel_sessions.status !== "WORKING") {
    const { data: updated } = await writeState({
        status: 'queued',
        metadata: {
          ...(message.metadata ?? {}),
          queued_reason: "channel_session_not_working",
        },
      });
    if (updated) message = updated as unknown as Message;
  } else {
    let transportStarted = false;
    let preflightStarted = false;
    const beginTransport = async () => {
      preflightStarted = true;
      options?.onPhase?.('preflight');
      if ((ctx.actor.type !== "user" && ctx.actor.type !== "responsible")) {
        const preflight = await options?.loadAutomaticPreflight?.({conversationId:c.id,contactId:c.contact_id,channelSessionId:c.channel_session_id});
        const pending = preflight ? {data:preflight.waiting,error:null} : await supabase.rpc("fn_responsible_waiting", { p_org: ctx.organization_id, p_contact: c.contact_id });
        if (pending.error) throw new ApiError(503,"internal_error",undefined,ctx.requestId,"responsible_pause_unavailable");
        if (pending.data === true) throw new OutboundPreflightDeferredError("awaiting_responsible");
        const current = preflight?.current ?? await currentAutomaticRecipient(supabase, ctx.organization_id, c.contact_id);
        if (current.phone_number !== c.contacts?.phone_number || current.wa_identity !== c.contacts?.wa_identity ||
            current.wa_lid !== c.contacts?.wa_lid) {
          throw new ApiError(403, "forbidden", undefined, ctx.requestId, "recipient_changed");
        }
        const { data: latest, error: latestError } = preflight ? {data:preflight.latest,error:null} : await supabase.from("conversations")
          .select("contact_id, channel_session_id, last_inbound_at, bot_silenced_until, assignee_kind, status")
          .eq("id",c.id).eq("organization_id",ctx.organization_id).maybeSingle();
        const { data: channel, error: channelError } = preflight ? {data:preflight.channel,error:null} : await supabase.from("channel_sessions")
          .select("status, archived_at").eq("id",c.channel_session_id)
          .eq("organization_id",ctx.organization_id).maybeSingle();
        if (latestError || channelError) throw new ApiError(503,'internal_error',undefined,ctx.requestId,'automation_preflight_unavailable');
        if (!latest || latest.contact_id !== current.id ||
            latest.channel_session_id !== c.channel_session_id || !channel || channel.archived_at || channel.status !== "WORKING") {
          throw new ApiError(403,"forbidden",undefined,ctx.requestId,"channel_unavailable");
        }
        const command = decidirElegibilidade({ modo: "open", forceHuman: current.force_human === true,
          botSilencedUntil: normalizarInstante(latest.bot_silenced_until),
          assigneeKind: latest.assignee_kind, aiAuthorizedAt: null, agora: new Date(), ttlMs: 0 });
        if (!command.permite || ["closed", "archived"].includes(latest.status)) {
          if (options?.messageId && !["closed", "archived"].includes(latest.status))
            throw new OutboundPreflightDeferredError("human_in_control");
          throw new ApiError(403, "forbidden", undefined, ctx.requestId, "human_in_control");
        }
        const windowOpen = isWindowOpen(new Date(), latest.last_inbound_at ? new Date(latest.last_inbound_at) : null);
        if (utilityFallback && windowOpen) {
          throw reselectOnWindowChange ? new OutboundWindowChangedError() : new OutboundSupersededError();
        }
        if (input.type !== "template" && !capabilitiesOf(provider).freeformOutsideWindow && !windowOpen) {
          if (lateTextWindow) throw new OutboundWindowChangedError();
          throw new ApiError(403,"forbidden",undefined,ctx.requestId,"messaging_window_closed");
        }
      }
      if (options?.messageId && !manualIdempotency) {
        const { data, error } = await supabase.rpc("fn_automation_message_live", {
          p_org:ctx.organization_id,p_message:message.id,p_contact:c.contact_id,
        });
        if(error) throw new ApiError(503,'internal_error',undefined,ctx.requestId,'automation_preflight_unavailable');
        if (data !== true) throw new ApiError(403,"forbidden",undefined,ctx.requestId,"contact_anonymized");
      }
      await options?.beforeTransport?.(message, utilityFallback ? 'closed' : lateTextWindow ? 'open' : undefined);
      if (input.resolve_case_id) await assertCaseResolutionBeforeTransport(getRequestPool(), {
        organizationId: ctx.organization_id, messageId: message.id,
      });
      transportStarted = true;
      options?.onPhase?.('transport');
    };
    try {
      // O que separa mídia de texto é a presença de `media` no envelope — o
      // adapter preserva o mesmo branch (e a mesma mensagem de erro de cada
      // método) do outro lado do seam.
      let externalId: string | null;
      if (input.type === "template") {
        if ((ctx.actor.type !== "user" && ctx.actor.type !== "responsible") && !capabilitiesOf(provider).requiresTemplates) {
          throw new Error("template_not_supported");
        }
        // Template é caminho próprio: não passa pelo `adapter.send` (que fala em
        // texto/mídia) porque o payload da plataforma é outro — e porque o envio
        // exige checar o contrato ANTES de sair (bind vigente, valores completos),
        // coisa que só faz sentido para template.
        //
        // Mas quem SABE falar template é o adapter, quando sabe. Antes disto a
        // linha de baixo era o único caminho, e ela lê `META_PHONE_NUMBER_ID` e
        // `META_SYSTEM_USER_TOKEN` do ambiente: template de QUALQUER canal saía
        // pelo número da Meta, com o token da Meta. Para o canal intermediado
        // isso não é falha de envio — é a mensagem saindo pelo número ERRADO
        // para o cliente certo, e ninguém percebe porque ela sai.
        // ─── Pré-voo ANTES de escolher transporte ──────────────────────────
        //
        // Vale para os dois caminhos, e é por isso que está aqui e não dentro
        // de um deles: a definição aprovada é contrato da plataforma, não
        // característica do transporte. O caminho de baixo já conferia; o
        // adapter postava direto, e um parâmetro a mais virava `400` cru em vez
        // de "falta o valor {{2}}".
        await conferirDefinicao(supabase, {
          organizationId: ctx.organization_id,
          // A conexão dona da definição: dois números têm modelos diferentes, e
          // conferir a do número errado aprovaria um envio que a plataforma
          // recusa. `null` só em base anterior à 0144.
          channelSessionId: c.channel_session_id ?? null,
          name: input.template_name ?? "",
          language: input.template_language ?? "",
          values: input.template_values ?? {},
          requireApproved: (ctx.actor.type !== "user" && ctx.actor.type !== "responsible"),
        });

        if (!utilityFallback) await beginTransport();
        if (utilityFallback && !adapter.sendTemplate) throw new Error("template_not_supported");
        externalId = adapter.sendTemplate
          ? (
              await adapter.sendTemplate({
                organizationId: ctx.organization_id,
                channelSessionId: c.channel_session_id,
                sessionRef: resolveSessionRef(c.channel_sessions),
                to: chatId,
                providerConversationId: c.provider_conversation_id,
                name: input.template_name ?? "",
                language: input.template_language ?? "",
                values: input.template_values ?? {},
                ...(utilityFallback ? {
                  beforeTemplateTransport: beginTransport,
                } : {}),
              })
            ).externalId
          : await sendTemplateForSession(supabase, {
              organizationId: ctx.organization_id,
              channelSessionId: c.channel_session_id,
              to: chatId,
              name: input.template_name ?? "",
              language: input.template_language ?? "",
              values: input.template_values ?? {},
            });
      } else if (input.media_storage_path) {
        // Storage-first: signed URL curta só pro canal baixar (nunca base64).
        const admin = createAdminClient();
        const { data: signed, error: signErr } = await admin.storage
          .from("whatsapp-media")
          .createSignedUrl(input.media_storage_path, 600);
        if (signErr || !signed?.signedUrl) {
          throw new Error(`storage_sign_failed: ${signErr?.message ?? "no_url"}`);
        }
        const filename = input.media_storage_path.split("/").pop() ?? undefined;
        await beginTransport();
        ({ externalId } = await adapter.send({
          organizationId: ctx.organization_id,
          channelSessionId: c.channel_session_id,
          sessionRef: resolveSessionRef(c.channel_sessions),
          to: chatId,
          providerConversationId: c.provider_conversation_id,
          kind: input.type,
          media: {
            url: signed.signedUrl,
            mime: input.media_mime ?? "application/octet-stream",
            filename,
            // Áudio não tem legenda: o body pode ser o título no histórico.
            caption: input.type === 'audio' ? null : input.body ?? null,
          },
          // O id que a PLATAFORMA conhece, lido da linha citada agora — não uma
          // cópia guardada no envio, que poderia divergir da linha.
          replyToExternalId: citada?.external_id ?? null,
        }));
      } else if (input.type === "contact") {
        const sc = outboundMetadata.shared_contact as
          | { name: string; phone_number: string }
          | undefined;
        if (!sc?.phone_number) {
          throw new Error("contact_payload_missing");
        }
        // O envelope leva o cartão em formato AGNÓSTICO (vCard é formato, não
        // provider). Quem traduz para o payload do transporte é o adapter — o
        // de QR inclusive REESCREVE `whatsappId` e `vcard` depois de resolver o
        // wa_id real, então montá-los aqui com o nome do provider seria, além
        // de proibido pelo invariante 1, trabalho jogado fora.
        const telefone = normalizePhoneForDisplay(sc.phone_number);
        const nome = sc.name?.trim() || telefone;
        await beginTransport();
        ({ externalId } = await adapter.send({
          organizationId: ctx.organization_id,
          channelSessionId: c.channel_session_id,
          sessionRef: resolveSessionRef(c.channel_sessions),
          to: chatId,
          providerConversationId: c.provider_conversation_id,
          kind: "contact",
          body: outboundBody ?? nome,
          contact: {
            fullName: nome,
            phoneNumber: telefone,
            whatsappId: phoneToWhatsappId(telefone),
            vcard: buildVcard(nome, telefone),
          },
        }));
      } else {
        if (!lateTextWindow) await beginTransport();
        ({ externalId } = await adapter.send({
          organizationId: ctx.organization_id,
          channelSessionId: c.channel_session_id,
          sessionRef: resolveSessionRef(c.channel_sessions),
          to: chatId,
          providerConversationId: c.provider_conversation_id,
          kind: input.type,
          body: input.body ?? "",
          ...(lateTextWindow ? { beforeTextTransport: beginTransport } : {}),
          replyToExternalId: citada?.external_id ?? null,
        }));
      }
      options?.onPhase?.('persist_result');
      const { data: updated } = await writeState({
          status: "sent",
          external_id: externalId,
          ack: 0,
          // Colunas só do template — é o que responde custo e conformidade de
          // janela depois, sem varrer jsonb.
          ...(input.type === "template"
            ? { template_name: input.template_name, template_language: input.template_language }
            : {}),
        }, 'started');
      if (updated) message = updated as unknown as Message;
    } catch (err) {
      if (transportStarted) options?.onPhase?.('persist_result');
      if (err instanceof OutboundLeaseLostError) throw err;
      if (err instanceof OutboundWindowChangedError && !transportStarted) throw err;
      if (utilityFallback && reselectOnWindowChange && !preflightStarted) {
        const { data: latest, error } = await supabase.from("conversations").select("last_inbound_at")
          .eq("organization_id", ctx.organization_id).eq("id", c.id).eq("channel_session_id", c.channel_session_id).maybeSingle();
        if (!error && latest?.last_inbound_at && isWindowOpen(new Date(), new Date(latest.last_inbound_at))) {
          throw new OutboundWindowChangedError();
        }
      }
      if (!transportStarted && (err instanceof OutboundSupersededError || err instanceof OutboundAudioUnavailableError)) {
        // Veto antes da rede: a mensagem sai de queued e não pode ser retomada.
        await writeState({ status: 'failed', error_code: err.message,
          error_message: err instanceof OutboundAudioUnavailableError ? 'Este áudio deixou de estar disponível para o atendimento antes do envio.' : 'Resposta dispensada porque chegou uma nova mensagem.' }, 'prepared', 'rejected', false);
        throw err;
      }
      // Uma dependência indisponível antes da rede conserva a mesma tentativa.
      // Depois de STARTED, nem este erro autoriza repetir o transporte.
      if (!transportStarted && options?.messageId && err instanceof OutboundPreflightDeferredError) {
        const { data: queued } = await writeState({ status: "queued",
          metadata: { ...message.metadata, queued_reason: err.reason },
        }, 'prepared', 'prepared');
        if (queued) message = queued as unknown as Message;
        return message;
      }
      const msg = err instanceof Error ? err.message : adapter.codes.unknownError;
      // `storage_sign_failed` fica literal: é falha do NOSSO Storage, não do
      // canal — a URL assinada é montada antes de qualquer coisa tocar o adapter.
      const templateFailure = ["template_not_found", "template_definition_unavailable", "template_not_approved",
        "template_invalid_values", "template_missing_values", "template_not_supported", "template_incompleto",
        "auctaflux_template_not_utility", "auctaflux_template_not_approved", "auctaflux_template_missing_values",
        "meta_credentials_lookup_failed", "meta_session_credentials_missing", "template_lookup_failed", "template_missing", "template_stale"]
        .find(reason => msg === reason || msg.startsWith(`${reason}:`));
      const code = (!transportStarted || (err instanceof DeliveryRejectedError && err.beforeTransport)) && templateFailure ? templateFailure
        : !transportStarted && (ctx.actor.type !== "user" && ctx.actor.type !== "responsible") && err instanceof ApiError && err.status === 403
        ? "automatic_send_blocked" : msg.startsWith("storage_sign_failed")
        ? "storage_sign_failed"
        : !transportStarted && ['recipient_unavailable','responsible_pause_unavailable','automation_preflight_unavailable'].includes(msg)
          ? 'automation_preflight_unavailable'
        : !transportStarted && (err instanceof Error && ['TimeoutError','AbortError'].includes(err.name)) ? 'automation_preflight_timeout'
        : adapter.codes.sendFailed;

      // Falta de CREDENCIAL não é falha desta mensagem: é canal ainda não
      // conectado, e o desfecho certo é `queued` — a mesma coisa que o ramo de
      // `!isConfigured()` acima grava. Marcar `failed` mandaria o follow-up
      // desistir de uma mensagem que sai sozinha assim que alguém conectar.
      //
      // Este ramo existe porque nem todo canal consegue responder `isConfigured`
      // com honestidade: quando a credencial mora na SESSÃO (conta conectada
      // pela tela) e não no ambiente, um método SÍNCRONO não tem como saber, e
      // responder "não configurado" travaria em `queued` um canal que funciona.
      // Quem sabe é `send()`, que pode consultar o banco — então ele lança, e a
      // tradução do desfecho acontece aqui.
      if (msg.startsWith(adapter.codes.notConfigured)) {
        const { data: emFila } = await writeState({
            status: "queued",
            metadata: { ...(message.metadata ?? {}), queued_reason: adapter.codes.notConfigured },
          }, transportStarted ? 'started' : 'prepared', 'prepared');
        if (emFila) message = emFila as unknown as Message;
        return message;
      }

      const vetoed = !transportStarted && (ctx.actor.type !== "user" && ctx.actor.type !== "responsible") && err instanceof ApiError && err.status === 403;
      const refusedTemplate = utilityFallback && !transportStarted &&
        (err instanceof DeliveryRejectedError ? !err.retryable :
          ["template_not_found", "template_not_approved", "template_missing_values",
            "template_invalid_values", "template_not_supported"].includes(templateFailure ?? ""));
      const phase = vetoed || refusedTemplate ? 'rejected' : !transportStarted || (err instanceof DeliveryRejectedError && err.beforeTransport)
        ? 'prepared' : err instanceof DeliveryRejectedError ? 'rejected' : 'uncertain';
      const { data: updated } = await writeState({
          status: "failed",
          error_code: code,
          error_message: msg,
          ...(options?.messageId ? { metadata: { ...message.metadata, outbound_attempt: {
            ...(message.metadata?.outbound_attempt as Record<string, unknown>),
            phase,
            ...(err instanceof DeliveryRejectedError ? { retryable: err.retryable } : {}),
          } } } : {}),
        }, transportStarted ? 'started' : 'prepared', phase,
        vetoed || refusedTemplate ? false : err instanceof DeliveryRejectedError ? err.retryable : undefined);
      if (updated) message = updated as unknown as Message;
    }
  }

  if (input.resolve_case_id && message.status === "failed") {
    // A função só encerra tentativas que não cruzaram a rede. Um resultado
    // incerto mantém a intenção para conferência, nunca libera outra resposta.
    try { await cancelCaseResolution(getRequestPool(), { organizationId: ctx.organization_id, messageId: message.id }); }
    catch { logger.warn("case_resolution_cancellation_pending", { message_id: message.id, organization_id: ctx.organization_id }); }
  }
  options?.onPhase?.('finalize');
  const conversationUpdate: {
    last_outbound_at: string;
    last_message_at: string;
    last_message_preview: string;
    unread_count_for_assignee: number;
    bot_silenced_until?: string;
  } = {
    last_outbound_at: now,
    last_message_at: now,
    last_message_preview: previewFrom({
      body: input.body,
      media_url: input.media_url,
      media_storage_path: input.media_storage_path,
      type: input.type,
    }),
    // Resposta humana/CRM zera pendências — espelha fn_mark_conversation_message
    // outbound, que o envio pelo CRM não chama (só atualiza colunas à mão).
    unread_count_for_assignee: 0,
  };
  if (ctx.actor.type === "user" && !input.resolve_case_id) {
    const silenceUntil = extendBotSilence(c.bot_silenced_until, now);
    if (silenceUntil) conversationUpdate.bot_silenced_until = silenceUntil;
  }

  // Uma resposta tardia não pode restaurar o texto do input após o redact.
  // A RPC usa a mensagem persistida sob o mesmo fence do contato.
  let protectedPreview = false;
  if (options?.messageId && !manualIdempotency) {
    const { data, error } = await supabase.rpc("fn_automation_message_preview", {
      p_org:ctx.organization_id,p_message:message.id,
    });
    if (error) throw new Error("automation_preview_unavailable");
    protectedPreview = data === true;
  }
  if (!protectedPreview) await supabase.from("conversations").update(conversationUpdate)
    .eq("id", c.id).eq("organization_id", c.organization_id);

  // Envio pelo CRM não passa por `fn_mark_conversation_message` — carimba o
  // contato aqui para /app/contacts refletir a resposta (migration 0162).
  //
  // O `organization_id` entra explícito, e não é redundância: este handler
  // também é chamado pelo agent-engine com o client de SERVICE ROLE, que
  // BYPASSA RLS (`lib/agent-engine/edge/crm/mcp-client.ts` diz isso no próprio
  // cabeçalho: "todo uso filtra organization_id manualmente"). Sem o filtro, a
  // única coisa entre esta escrita e outro tenant seria a confiança em
  // `c.contact_id` — e o anti-pattern nº 10 do CLAUDE.md existe justamente
  // porque essa confiança já falhou antes.
  await supabase
    .from("contacts")
    .update({ last_activity_at: now })
    .eq("id", c.contact_id)
    .eq("organization_id", c.organization_id);

  const a = actorAuditPayload(ctx.actor);
  await audit({
    action: "message.sent",
    actorUserId: a.actorUserId,
    organizationId: c.organization_id,
    resourceType: "message",
    resourceId: message.id,
    requestId: ctx.requestId,
    metadata: { ...a.metadataActor, status: message.status, type: message.type },
  });

  if (ctx.actor.type !== "responsible" || message.metadata?.responsible_internal !== true) await supabase
    .rpc("emit_event", {
      p_event_type: "message.sent",
      p_entity_kind: "message",
      p_entity_id: message.id,
      p_payload: { status: message.status, conversation_id: c.id },
      p_metadata: { request_id: ctx.requestId, ...a.metadataActor },
      p_organization_id: c.organization_id,
    })
    .then(({ error }) => {
      if (error) console.error("[messages.send] emit_event failed", error.message);
    });

  return message;
}
