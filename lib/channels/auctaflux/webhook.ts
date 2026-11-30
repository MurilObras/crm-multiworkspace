import { createHmac, timingSafeEqual } from "node:crypto";
import type { SupabaseClient } from "@supabase/supabase-js";
import { z } from "zod";

import type { InboundWebhookInput, InboundWebhookOutcome } from "../inbound";
import { ingestOfficialMessage } from "../meta/ingest";
import { applyMetaMessageStatus } from "../meta/message-status";
import { getAuctaFluxWebhookBinding, resolveAuctaFluxCredentials } from "./credentials";
import { auctaFluxConnectionSchema, auctaFluxRequest } from "./api";

const envelopeSchema = z.object({
  type: z.string(),
  workspace_id: z.string(),
  received_at: z.iso.datetime({ offset: true }),
  meta_payload: z.unknown(),
});
export type AuctaFluxWebhookEvent = z.infer<typeof envelopeSchema> & { items?: unknown[] };
type Rejected = Extract<InboundWebhookOutcome, { ok: false }>;
const passthroughSchema = z.object({
  field: z.string(),
  value: z.object({
    metadata: z.object({ phone_number_id: z.string().regex(/^\d{1,24}$/) }),
    messages: z.array(z.unknown()).optional(),
    statuses: z.array(z.unknown()).optional(),
    message_echoes: z.array(z.unknown()).optional(),
  }),
});

function readBatch(event: AuctaFluxWebhookEvent): { items: unknown[]; phoneNumberId?: string } | null {
  const raw = event.meta_payload;
  if (!raw || typeof raw !== "object" || (!("field" in raw) && !("value" in raw))) {
    return { items: [raw] };
  }
  const parsed = passthroughSchema.safeParse(raw);
  if (!parsed.success) return null;
  const value = parsed.data.value;
  const items = event.type === "message_status" ? value.statuses
    : event.type === "message_echo" ? value.message_echoes ?? value.messages
    : value.messages;
  return items?.length ? { items, phoneNumberId: value.metadata.phone_number_id } : null;
}
const messageSchema = z.object({
  id: z.string().startsWith("wamid.").max(256),
  type: z.string(),
  from: z.string().regex(/^\d{7,15}$/).optional(),
  to: z.string().regex(/^\d{7,15}$/).optional(),
  timestamp: z.coerce.number().int().positive().max(253402300799).optional(),
  text: z.object({ body: z.string().max(65536) }).optional(),
});
const statusSchema = z.object({
  id: z.string().startsWith("wamid.").max(256),
  status: z.enum(["sent", "delivered", "read", "failed"]),
  timestamp: z.coerce.number().int().positive().max(253402300799).optional(),
  errors: z.array(z.object({
    code: z.number().int().optional(),
    title: z.string().optional(),
    message: z.string().optional(),
  })).optional(),
});

function verifyAuctaFluxSignature(input: InboundWebhookInput): boolean {
  const signature = input.headers.get("x-auctaflux-signature");
  if (!input.secret || !signature || !/^sha256=[a-f0-9]{64}$/i.test(signature)) return false;
  const expected = createHmac("sha256", input.secret).update(input.rawBody).digest();
  return timingSafeEqual(expected, Buffer.from(signature.slice(7), "hex"));
}

export async function readAuctaFluxWebhook(
  admin: SupabaseClient,
  input: InboundWebhookInput,
): Promise<Rejected | { ok: true; event: AuctaFluxWebhookEvent; archive: boolean }> {
  if (!verifyAuctaFluxSignature(input)) {
    return { ok: false, code: "unauthorized", message: "invalid_signature" };
  }
  let raw: unknown;
  try {
    raw = JSON.parse(input.rawBody);
  } catch {
    return { ok: false, code: "invalid_json", message: "invalid_json" };
  }
  const parsed = envelopeSchema.safeParse(raw);
  if (!parsed.success) return invalidPayload();
  const event: AuctaFluxWebhookEvent = parsed.data;
  try {
    const binding = await getAuctaFluxWebhookBinding(admin, input.session);
    if (event.workspace_id !== binding?.workspaceId) {
      return { ok: false, code: "unauthorized", message: "workspace_mismatch" };
    }
    if (!["message", "message_echo", "message_status"].includes(event.type)) {
      return { ok: true, event, archive: false };
    }
    const batch = readBatch(event);
    if (!batch) return invalidPayload();
    if (batch.phoneNumberId && batch.phoneNumberId !== binding.phoneNumberId) {
      return { ok: false, code: "unauthorized", message: "webhook_phone_mismatch" };
    }
    event.items = batch.items;
    const credentials = await resolveAuctaFluxCredentials(admin, {
      organizationId: input.session.organization_id,
      channelSessionId: input.session.id,
      sessionRef: binding.phoneNumberId,
    }, false);
    if (!credentials || credentials.workspaceId !== binding.workspaceId) {
      return { ok: false, code: "retry", message: "webhook_connection_unavailable" };
    }
    const response = await auctaFluxRequest(credentials.workspaceId, credentials.apiKey, "/connection");
    const checked = auctaFluxConnectionSchema.safeParse(await response.json().catch(() => null));
    if (!response.ok || !checked.success || checked.data.workspace_id !== binding.workspaceId) {
      return { ok: false, code: "retry", message: "webhook_connection_unavailable" };
    }
    if (checked.data.phone_number_id && checked.data.phone_number_id !== binding.phoneNumberId) {
      return { ok: false, code: "unauthorized", message: "webhook_connection_changed" };
    }
    if (checked.data.status !== "connected" || !checked.data.phone_number_id) {
      return { ok: false, code: "retry", message: "webhook_connection_unavailable" };
    }
  } catch {
    return { ok: false, code: "retry", message: "webhook_workspace_unavailable" };
  }
  return { ok: true, event, archive: true };
}

export async function ingestAuctaFluxWebhook(
  admin: SupabaseClient,
  input: InboundWebhookInput,
  verifiedEvent?: AuctaFluxWebhookEvent,
): Promise<InboundWebhookOutcome> {
  const result = verifiedEvent ? { ok: true, event: verifiedEvent } as const : await readAuctaFluxWebhook(admin, input);
  if (!result.ok) return result;
  const event = result.event;
  let response: InboundWebhookOutcome = {
    ok: true, body: { status: "ignored", reason: "unsupported_event" },
  };
  for (const payload of event.items ?? []) {
    const outcome = await ingestAuctaFluxItem(admin, input, event, payload);
    if (response.ok || (!outcome.ok && outcome.code === "retry")) response = outcome;
  }
  return response;
}

async function ingestAuctaFluxItem(
  admin: SupabaseClient,
  input: InboundWebhookInput,
  event: AuctaFluxWebhookEvent,
  raw: unknown,
): Promise<InboundWebhookOutcome> {
  const { id, organization_id } = input.session;
  if (event.type === "message_status") {
    const status = statusSchema.safeParse(raw);
    if (!status.success) return invalidPayload();
    const receipt = status.data;
    const error = receipt.errors?.[0];
    const outcome = await applyMetaMessageStatus(
      admin,
      { id, organizationId: organization_id, wabaId: null },
      {
        kind: "message_status",
        wabaId: "",
        externalId: receipt.id,
        status: receipt.status,
        recipient: null,
        errorCode: error?.code ?? null,
        errorTitle: null,
        errorMessage: (error?.message ?? error?.title)?.slice(0, 500) ?? null,
        occurredAt: receipt.timestamp ? new Date(receipt.timestamp * 1000).toISOString() : null,
      },
    );
    if (outcome === "pending_correlation") {
      return { ok: false, code: "retry", message: "delivery_receipt_pending_correlation" };
    }
    return { ok: true, body: { status: outcome } };
  }

  if (event.type !== "message" && event.type !== "message_echo") {
    return { ok: true, body: { status: "ignored", reason: "unsupported_event" } };
  }

  const message = messageSchema.safeParse(raw);
  if (!message.success) return invalidPayload();
  const payload = message.data;
  if (payload.type !== "text") {
    return { ok: true, body: { status: "ignored", reason: "unsupported_message_type" } };
  }
  const direction = event.type === "message" ? "inbound" : "outbound";
  const contact = direction === "inbound" ? payload.from : payload.to;
  if (!contact || !payload.text?.body) return invalidPayload();

  const outcome = await ingestOfficialMessage(
    admin,
    {
      kind: "inbound_message",
      wabaId: "",
      phoneNumberId: "",
      externalId: payload.id,
      from: contact,
      profileName: null,
      sentAt: payload.timestamp ? new Date(payload.timestamp * 1000) : new Date(event.received_at),
      type: "text",
      text: payload.text.body,
      media: null,
    },
    { id, organization_id },
    { direction, source: "auctaflux_webhook", projectOnInsert: true },
  );
  if (outcome.status === "failed" || outcome.status === "no_session") {
    return { ok: false, code: "retry", message: "message_ingestion_failed" };
  }
  return { ok: true, body: { status: outcome.status } };
}

function invalidPayload(): Rejected {
  return { ok: false, code: "contrato_violado", message: "invalid_payload" };
}
