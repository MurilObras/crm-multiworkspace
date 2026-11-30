import { createHmac } from "node:crypto";
import type { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { POST } from "@/app/api/v1/webhooks/channel/[token]/route";
import { abrirArquivoDoWebhook } from "@/lib/channels/arquivo-de-webhook";
import { getAuctaFluxWebhookBinding, resolveAuctaFluxCredentials } from "@/lib/channels/auctaflux/credentials";
import { auctaFluxRequest } from "@/lib/channels/auctaflux/api";
import { ingestOfficialMessage } from "@/lib/channels/meta/ingest";
import { decryptWebhookSecret } from "@/lib/webhooks/secrets";

const lookup = vi.hoisted(() => vi.fn());
vi.mock("@/lib/supabase/admin", () => ({
  createAdminClient: () => ({
    from: () => ({ select: () => ({ eq: () => ({ maybeSingle: lookup }) }) }),
  }),
}));
vi.mock("@/lib/channels/arquivo-de-webhook", () => ({
  abrirArquivoDoWebhook: vi.fn(),
  fecharArquivoDoWebhook: vi.fn(),
}));
vi.mock("@/lib/channels/auctaflux/credentials", () => ({
  getAuctaFluxWebhookBinding: vi.fn(), resolveAuctaFluxCredentials: vi.fn(),
}));
vi.mock(import("@/lib/channels/auctaflux/api"), async (importOriginal) => ({
  ...await importOriginal(),
  auctaFluxRequest: vi.fn(),
}));
vi.mock("@/lib/channels/meta/ingest", () => ({ ingestOfficialMessage: vi.fn() }));
vi.mock("@/lib/webhooks/secrets", () => ({ decryptWebhookSecret: vi.fn() }));

const secret = "shared-test-secret";
const expectedWorkspace = "019fc320-2dec-73ab-a5be-fe288ee3deed";
const phoneNumberId = "1234567890";
const token = "01234567890123456789";

function request(workspace: string, type = "message"): NextRequest {
  const rawBody = JSON.stringify({
    type,
    workspace_id: workspace,
    received_at: "2026-11-30T12:00:00Z",
    meta_payload: { from: "5562999990000", id: "wamid.signed", type: "text", text: { body: "Privado" } },
  });
  const digest = createHmac("sha256", secret).update(rawBody).digest("hex");
  return new Request("https://crm.example/api/v1/webhooks/channel/" + token, {
    method: "POST",
    body: rawBody,
    headers: { "x-auctaflux-signature": "sha256=" + digest },
  }) as NextRequest;
}

const ctx = () => ({ params: Promise.resolve({ token }) });

beforeEach(() => {
  vi.resetAllMocks();
  lookup.mockResolvedValue({
    data: { id: "channel-1", organization_id: "org-1", provider: "auctaflux", webhook_secret_encrypted: "cipher" },
    error: null,
  });
  vi.mocked(decryptWebhookSecret).mockResolvedValue(secret);
  vi.mocked(getAuctaFluxWebhookBinding).mockResolvedValue({
    workspaceId: expectedWorkspace, phoneNumberId,
  });
  vi.mocked(resolveAuctaFluxCredentials).mockResolvedValue({
    workspaceId: expectedWorkspace, apiKey: "serialized-test-key",
  });
  vi.mocked(auctaFluxRequest).mockImplementation(async () => Response.json({
    workspace_id: expectedWorkspace, status: "connected", phone_number_id: phoneNumberId,
  }));
});

describe("rota de entrega da Flux", () => {
  it("rejeita o workspace diferente sem arquivar nem ingerir o corpo", async () => {
    const response = await POST(request("some-other-workspace"), ctx());
    expect(response.status).toBe(401);
    expect(abrirArquivoDoWebhook).not.toHaveBeenCalled();
    expect(ingestOfficialMessage).not.toHaveBeenCalled();
  });

  it("pede reentrega se a sessão ou o segredo não puder ser lido", async () => {
    lookup.mockResolvedValueOnce({ data: null, error: { code: "57014" } });
    expect((await POST(request(expectedWorkspace), ctx())).status).toBe(503);
    vi.mocked(decryptWebhookSecret).mockResolvedValueOnce(null);
    expect((await POST(request(expectedWorkspace), ctx())).status).toBe(503);
    expect(abrirArquivoDoWebhook).not.toHaveBeenCalled();
  });

  it("grava eventos assinados e vinculados no arquivo da organização correta", async () => {
    vi.mocked(ingestOfficialMessage)
      .mockResolvedValue({ status: "ingested", messageId: "message", conversationId: "conversation" });
    const response = await POST(request(expectedWorkspace), ctx());
    expect(response.status).toBe(200);
    expect(abrirArquivoDoWebhook).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      organizationId: "org-1",
      channelSessionId: "channel-1",
    }));
  });

  it("recusa mensagens depois de uma troca do número na Flux", async () => {
    vi.mocked(auctaFluxRequest).mockResolvedValueOnce(Response.json({
      workspace_id: expectedWorkspace, status: "connected", phone_number_id: "1234567899",
    }));
    expect((await POST(request(expectedWorkspace), ctx())).status).toBe(401);
    expect(abrirArquivoDoWebhook).not.toHaveBeenCalled();
    expect(ingestOfficialMessage).not.toHaveBeenCalled();
  });

  it("confirma eventos de histórico sem arquivar dados da importação", async () => {
    expect((await POST(request(expectedWorkspace, "history"), ctx())).status).toBe(200);
    expect(abrirArquivoDoWebhook).not.toHaveBeenCalled();
    expect(ingestOfficialMessage).not.toHaveBeenCalled();
  });
});
