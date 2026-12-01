import { z } from "zod";

const BASE_URL = "https://api-flux.aucta.tech/reseller/v1";

export function auctaFluxRequest(
  workspaceId: string,
  apiKey: string,
  path: "/connection" | "/messages" | "/templates" | "/messages/template",
  body?: object,
  query?: URLSearchParams,
) {
  const url = new URL(`${BASE_URL}/workspaces/${encodeURIComponent(workspaceId)}${path}`);
  if (query) url.search = query.toString();
  return fetch(url.toString(), {
    method: body ? "POST" : "GET",
    headers: {
      "Authorization": `Bearer ${apiKey}`,
      "Accept": "application/json",
      ...(body ? { "Content-Type": "application/json" } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
    cache: "no-store",
    redirect: "error",
    signal: AbortSignal.timeout(15_000),
  });
}

export const auctaFluxConnectionSchema = z.object({
  workspace_id: z.uuid(),
  phone_number_id: z.string().regex(/^\d{1,24}$/).nullish(),
  status: z.enum(["connected", "pending_signup", "disconnected", "error"]),
  phone_number: z.string().nullish(),
});
