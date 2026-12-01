import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { auctafluxAdapter } from "@/lib/channels/adapters/auctaflux";

const resolveCredentials = vi.hoisted(() => vi.fn());
vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: () => ({}) }));
vi.mock("@/lib/channels/auctaflux/credentials", () => ({ resolveAuctaFluxCredentials: resolveCredentials }));

const workspaceId = "6dba701b-a3e0-43b8-848d-85bbbfeefd1c";
const scope = { organizationId: "org-1", channelSessionId: "session-1", sessionRef: "1255" };
const approved = { name: "lembrete", language: "pt_BR", status: "APPROVED", category: "UTILITY",
  components: [{ type: "BODY", text: "A aula {{1}} começa às {{2}}." }] };
const template = { ...scope, to: "5562000001983", name: approved.name, language: approved.language,
  values: { "2": "19h", "1": "Planejamento" } };
let requests: { url: URL; method: string; body: unknown }[];
let remote = approved;
let phoneNumberId = scope.sessionRef;

beforeEach(() => {
  requests = [];
  remote = approved;
  phoneNumberId = scope.sessionRef;
  resolveCredentials.mockReset().mockResolvedValue({ workspaceId, apiKey: "fake" });
  vi.stubGlobal("fetch", async (input: string, init: RequestInit) => {
    const url = new URL(input);
    const method = init.method!;
    requests.push({ url, method, body: init.body ? JSON.parse(String(init.body)) : null });
    if (url.pathname.endsWith("/connection")) return Response.json({ workspace_id: workspaceId,
      phone_number_id: phoneNumberId, status: "connected" });
    if (url.pathname.endsWith("/templates")) return Response.json({ data: [remote], cursors: { after: "last" } });
    if (url.pathname.endsWith("/messages/template")) return Response.json({ wamid: "wamid.template-1" });
    throw new Error("unexpected route");
  });
});
afterEach(() => vi.unstubAllGlobals());

describe("templates da Flux", () => {
  it("carrega as definições da instância do canal", async () => {
    const result = await auctafluxAdapter.templates?.list(scope);
    expect(result).toMatchObject([approved]);
    expect(resolveCredentials).toHaveBeenCalledWith(expect.anything(), scope);
    expect(requests[1]?.url.pathname).toBe(`/reseller/v1/workspaces/${workspaceId}/templates`);
  });

  it("envia o Utility aprovado com os campos na ordem do modelo e conserva o wamid", async () => {
    expect(await auctafluxAdapter.sendTemplate?.(template)).toEqual({ externalId: "wamid.template-1" });
    expect(requests.find(x => x.method === "POST")).toMatchObject({ body: {
      to: template.to, template_name: approved.name, language: approved.language,
      components: [{ type: "body", parameters: [{ type: "text", text: "Planejamento" }, { type: "text", text: "19h" }] }],
    } });
  });

  it.each([{ category: "MARKETING" }, { status: "PAUSED" }])("bloqueia fallback com alteração remota %j", async (change) => {
    remote = { ...approved, ...change };
    await expect(Promise.resolve().then(() => auctafluxAdapter.sendTemplate?.(template))).rejects.toThrow(/template/);
    expect(requests.every(x => x.method === "GET")).toBe(true);
  });

  it("interrompe antes de enviar quando o número da instância mudou", async () => {
    phoneNumberId = "1299";
    await expect(Promise.resolve().then(() => auctafluxAdapter.sendTemplate?.(template))).rejects.toThrow("auctaflux_connection_changed");
    expect(requests.map(x => x.url.pathname)).toEqual([`/reseller/v1/workspaces/${workspaceId}/connection`]);
  });

  it("faz a última checagem da janela depois de ler o modelo e antes do POST", async () => {
    const beforeTemplateTransport = async () => {
      expect(requests.at(-1)?.url.pathname).toMatch(/\/templates$/);
      throw new Error("template_window_open");
    };
    await expect(Promise.resolve().then(() => auctafluxAdapter.sendTemplate?.({ ...template, beforeTemplateTransport })))
      .rejects.toThrow("template_window_open");
    expect(requests.every(x => x.method === "GET")).toBe(true);
  });
});
