import { createHmac } from "node:crypto";
import type { SupabaseClient } from "@supabase/supabase-js";
import { describe, expect, it, vi } from "vitest";

import { handleInboundWebhook } from "@/lib/channels/inbound";
import { ingestOfficialMessage } from "@/lib/channels/meta/ingest";
import { applyMetaMessageStatus } from "@/lib/channels/meta/message-status";
import { getAuctaFluxWebhookBinding } from "@/lib/channels/auctaflux/credentials";

vi.mock("@/lib/channels/meta/ingest", () => ({
  ingestOfficialMessage: vi.fn(async () => ({ status: "ingested" })),
}));
vi.mock("@/lib/channels/meta/message-status", () => ({
  applyMetaMessageStatus: vi.fn(async () => "processed"),
}));
vi.mock("@/lib/channels/auctaflux/credentials", () => ({
  getAuctaFluxWebhookBinding: vi.fn(),
  resolveAuctaFluxCredentials: vi.fn(async () => ({ workspaceId, apiKey: "serialized-test-key" })),
}));
vi.mock(import("@/lib/channels/auctaflux/api"), async (importOriginal) => ({
  ...await importOriginal(),
  auctaFluxRequest: vi.fn(async () => Response.json({
    workspace_id: workspaceId, status: "connected", phone_number_id: phoneNumberId,
  })),
}));

const session = {
  id: "crm-session",
  organization_id: "crm-organization",
  provider: "auctaflux",
};
const workspaceId = "d0a70e1b-baa2-4d2c-a76a-d1b9f67a943a";
const phoneNumberId = "1234567890";
vi.mocked(getAuctaFluxWebhookBinding).mockResolvedValue({ workspaceId, phoneNumberId });
const secret = "test-only-forward-secret";
const admin = {} as SupabaseClient;

function request(type: string, payload: object, workspace = workspaceId) {
  const rawBody = JSON.stringify({
    type,
    workspace_id: workspace,
    received_at: "2026-11-30T12:00:00Z",
    meta_payload: payload,
  });
  const digest = createHmac("sha256", secret).update(rawBody).digest("hex");
  return {
    rawBody,
    session,
    secret,
    headers: new Headers({ "x-auctaflux-signature": `sha256=${digest}` }),
  };
}

const message = { from: "5562999990000", id: "wamid.test", type: "text", text: { body: "Olá" } };

function passthrough(value: object, phone = phoneNumberId, field = "messages") {
  return {
    field,
    value: { messaging_product: "whatsapp", metadata: { phone_number_id: phone }, ...value },
  };
}

describe("webhook da Flux no canal do CRM", () => {
  it("entrega mensagem assinada para a sessão e organização do canal", async () => {
    const input = request("message", message);
    expect(await handleInboundWebhook(admin, input)).toMatchObject({ ok: true });
    expect(ingestOfficialMessage).toHaveBeenCalledWith(
      admin,
      expect.objectContaining({ from: "5562999990000", text: "Olá", externalId: "wamid.test" }),
      { id: "crm-session", organization_id: "crm-organization" },
      expect.objectContaining({ direction: "inbound" }),
    );
  });

  it("rejeita HMAC malformado e instância diferente mesmo com HMAC válido", async () => {
    const input = request("message", message);
    input.headers.set("x-auctaflux-signature", `sha256=${"g".repeat(64)}`);
    expect(await handleInboundWebhook(admin, input)).toMatchObject({ ok: false, code: "unauthorized" });
    expect(await handleInboundWebhook(admin, request("message", message, "other-instance")))
      .toMatchObject({ ok: false, code: "unauthorized" });
  });

  it("correlaciona a entrega pelo ID do WhatsApp e pela sessão do CRM", async () => {
    const input = request("message_status", { id: "wamid.test", status: "delivered" });
    expect(await handleInboundWebhook(admin, input)).toMatchObject({ ok: true });
    expect(applyMetaMessageStatus).toHaveBeenCalledWith(
      admin,
      { id: "crm-session", organizationId: "crm-organization", wabaId: null },
      expect.objectContaining({ externalId: "wamid.test", status: "delivered" }),
    );
  });

  it("espelha o texto enviado pelo celular na conversa com o destinatário", async () => {
    const input = request("message_echo", {
      ...message, from: "5562999990000", to: "5562999990001", id: "wamid.echo",
    });
    expect(await handleInboundWebhook(admin, input)).toMatchObject({ ok: true });
    expect(ingestOfficialMessage).toHaveBeenCalledWith(
      admin,
      expect.objectContaining({ from: "5562999990001", externalId: "wamid.echo" }),
      { id: "crm-session", organization_id: "crm-organization" },
      expect.objectContaining({ direction: "outbound" }),
    );
  });

  it("pede nova entrega quando o CRM ainda não gravou o ID do envio", async () => {
    vi.mocked(applyMetaMessageStatus).mockResolvedValueOnce("pending_correlation");
    const input = request("message_status", { id: "wamid.test", status: "delivered" });
    expect(await handleInboundWebhook(admin, input)).toMatchObject({ ok: false, code: "retry" });
  });

  it("ingere todas as mensagens de texto do envelope passthrough observado no provedor", async () => {
    const input = request("message", passthrough({ messages: [
      { ...message, id: "wamid.passthrough_one", timestamp: "1796030400" },
      { ...message, id: "wamid.passthrough_two", text: { body: "Segunda mensagem" } },
    ] }));
    expect(await handleInboundWebhook(admin, input)).toMatchObject({ ok: true });
    for (const externalId of ["wamid.passthrough_one", "wamid.passthrough_two"]) {
      expect(ingestOfficialMessage).toHaveBeenCalledWith(
        admin, expect.objectContaining({ externalId }),
        { id: "crm-session", organization_id: "crm-organization" },
        expect.objectContaining({ direction: "inbound" }),
      );
    }
  });

  it("correlaciona recibos passthrough sem perder o ID da mensagem", async () => {
    const input = request("message_status", passthrough({
      statuses: [{ id: "wamid.passthrough_receipt", status: "delivered" }],
    }));
    expect(await handleInboundWebhook(admin, input)).toMatchObject({ ok: true });
    expect(applyMetaMessageStatus).toHaveBeenCalledWith(
      admin, { id: "crm-session", organizationId: "crm-organization", wabaId: null },
      expect.objectContaining({ externalId: "wamid.passthrough_receipt", status: "delivered" }),
    );
  });

  it("não aceita um lote passthrough assinado para outro número", async () => {
    const input = request("message", passthrough({ messages: [message] }, "1234567891"));
    expect(await handleInboundWebhook(admin, input))
      .toMatchObject({ ok: false, code: "unauthorized", message: "webhook_phone_mismatch" });
  });
});
