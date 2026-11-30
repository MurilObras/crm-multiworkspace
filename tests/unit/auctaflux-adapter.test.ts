import { afterEach, describe, expect, it, vi } from "vitest";

import { getAdapter } from "@/lib/channels";
import { resolveAuctaFluxCredentials } from "@/lib/channels/auctaflux/credentials";
import { CHANNEL_PROVIDER_AUCTAFLUX } from "@/lib/channels/capabilities";

vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: vi.fn() }));
vi.mock("@/lib/channels/auctaflux/credentials", () => ({ resolveAuctaFluxCredentials: vi.fn() }));

const envelope = {
  organizationId: "org-1",
  channelSessionId: "session-1",
  sessionRef: "123456789012345",
  to: "5562999990000",
  kind: "text",
  body: "Olá",
  replyToExternalId: "wamid.incoming",
} as const;

afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe("envio do CRM pela Flux", () => {
  it("usa a instância selecionada e devolve o mesmo ID que chega nos recibos", async () => {
    vi.mocked(resolveAuctaFluxCredentials).mockResolvedValue({
      apiKey: "test-api-key",
      workspaceId: "019fc320-2dec-73ab-a5be-fe288ee3deed",
    });
    const fetch = vi.fn()
      .mockResolvedValueOnce(Response.json({
        workspace_id: "019fc320-2dec-73ab-a5be-fe288ee3deed",
        status: "connected",
        phone_number_id: "123456789012345",
      }))
      .mockResolvedValueOnce(Response.json({ wamid: "wamid.outgoing", status: "sent" }));
    vi.stubGlobal("fetch", fetch);

    expect(await getAdapter(CHANNEL_PROVIDER_AUCTAFLUX).send(envelope))
      .toEqual({ externalId: "wamid.outgoing" });
    expect(fetch).toHaveBeenCalledWith(
      "https://api-flux.aucta.tech/reseller/v1/workspaces/019fc320-2dec-73ab-a5be-fe288ee3deed/messages",
      expect.objectContaining({
        method: "POST",
        body: '{"to":"5562999990000","text":"Olá","context_message_id":"wamid.incoming"}',
        headers: expect.objectContaining({ Authorization: "Bearer test-api-key" }),
      }),
    );
  });

  it("recusa a saída quando a sessão selecionada não tem credencial", async () => {
    vi.mocked(resolveAuctaFluxCredentials).mockResolvedValue(null);
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);

    await expect(getAdapter(CHANNEL_PROVIDER_AUCTAFLUX).send(envelope))
      .rejects.toThrow("auctaflux_not_configured");
    expect(fetch).not.toHaveBeenCalled();
  });

  it("impede que uma reconexão do provedor envie pelo novo número em conversas antigas", async () => {
    vi.mocked(resolveAuctaFluxCredentials).mockResolvedValue({
      apiKey: "test-api-key",
      workspaceId: "019fc320-2dec-73ab-a5be-fe288ee3deed",
    });
    const fetch = vi.fn().mockResolvedValueOnce(Response.json({
      workspace_id: "019fc320-2dec-73ab-a5be-fe288ee3deed",
      status: "connected",
      phone_number_id: "123456789012346",
    }));
    vi.stubGlobal("fetch", fetch);
    await expect(getAdapter(CHANNEL_PROVIDER_AUCTAFLUX).send(envelope))
      .rejects.toThrow("auctaflux_connection_changed");
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});
