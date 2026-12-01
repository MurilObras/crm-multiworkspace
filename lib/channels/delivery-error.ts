import type { Message } from '@/lib/types/messaging';

/** Escrita controlada: metadata da tentativa é mesclado a partir da linha atual,
 * nunca restaurado de uma fotografia do executor. */
export interface OutboundAttemptWrite {
  expectedPhase: string | null;
  phase: 'prepared' | 'started' | 'rejected' | 'uncertain';
  patch: Partial<Pick<Message, 'status' | 'error_code' | 'error_message' | 'external_id' | 'ack'>> & {
    template_name?: string;
    template_language?: string;
  };
  queuedReason?: string;
  retryable?: boolean;
}

/** Só usar quando há prova de rejeição: timeout/erro de rede não são prova. */
export class DeliveryRejectedError extends Error {
  readonly retryable: boolean;
  readonly beforeTransport: boolean;
  constructor(message: string, retryable = false, beforeTransport = false) {
    super(message);
    this.retryable = retryable;
    this.beforeTransport = beforeTransport;
    this.name = 'DeliveryRejectedError';
  }
}

/** Resposta superada antes da rede: descarte terminal, nunca autorização de retry. */
export class OutboundSupersededError extends DeliveryRejectedError {
  constructor(reason: 'inbound_superseded' | 'human_in_control' | 'followup_inactive' = 'inbound_superseded') {
    super(reason, false, true);
    this.name = 'OutboundSupersededError';
  }
}

/** A janela mudou antes do POST. Só uma intenção ainda preparada pode ser refeita. */
export class OutboundWindowChangedError extends Error {
  constructor() {
    super('followup_window_changed');
    this.name = 'OutboundWindowChangedError';
  }
}

/** Aprovação ou etapa deixou de permitir o áudio; o agente pode seguir por texto. */
export class OutboundAudioUnavailableError extends DeliveryRejectedError {
  constructor(reason: 'audio_approval_revoked' | 'audio_stage_mismatch' | 'audio_already_used' | 'audio_text_preference') {
    super(reason, false, true); this.name = 'OutboundAudioUnavailableError';
  }
}
export class OutboundApprovalRevokedError extends OutboundAudioUnavailableError {
  constructor() { super('audio_approval_revoked'); this.name = 'OutboundApprovalRevokedError'; }
}

/** Perda de propriedade não é falha da mensagem de outro executor. */
export class OutboundLeaseLostError extends Error {
  constructor() { super('outbound_lease_lost'); this.name = 'OutboundLeaseLostError'; }
}

/** Espera de uma dependência pré-envio. Só PREPARED permite retomar com segurança. */
export class OutboundPreflightDeferredError extends Error {
  constructor(readonly reason: string) {
    super(reason);
    this.name = 'OutboundPreflightDeferredError';
  }
}
