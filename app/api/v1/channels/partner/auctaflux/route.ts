import { randomUUID } from "node:crypto";
import type { NextRequest } from "next/server";

import { audit } from "@/lib/audit";
import { fail, ok } from "@/lib/api/wrappers";
import { requireRole } from "@/lib/auth/require-role";
import { auctaFluxConnectSchema, connectAuctaFlux } from "@/lib/channels/auctaflux/connect";
import { env } from "@/lib/env";
import { createAdminClient } from "@/lib/supabase/admin";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function POST(req: NextRequest): Promise<Response> {
  const requestId = randomUUID();
  const auth = await requireRole("admin", { requestId, resource: "channel_sessions" });
  if (!auth.ok) return auth.response;

  const input = auctaFluxConnectSchema.safeParse(await req.json().catch(() => null));
  if (!input.success) return fail("invalid_request", "Confira os dados da conexão.", 422, { requestId });

  const organizationId = auth.org.orgId;
  let result;
  try {
    result = await connectAuctaFlux(createAdminClient(), organizationId, input.data);
  } catch {
    return fail("service_unavailable", "Conexão indisponível. Tente novamente.", 503, { requestId });
  }
  if (!result.ok) {
    switch (result.reason) {
      case "unverified":
        return fail("invalid_request", "A Flux não confirmou uma instância conectada.", 422, { requestId });
      case "phone_mismatch":
        return fail("invalid_request", "A instância usa um telefone diferente do informado.", 422, { requestId });
      case "conflict":
        return fail("state_conflict", "A instância ou o telefone já está em uso.", 409, { requestId });
      case "storage":
        return fail("service_unavailable", "A conexão não pôde ser gravada.", 503, { requestId });
    }
  }

  void audit({
    action: "channel.connected",
    organizationId,
    actorUserId: auth.user.id,
    resourceType: "channel_session",
    resourceId: result.session.id,
    requestId,
  });
  const appUrl = env.NEXT_PUBLIC_APP_URL;
  const origin = appUrl && !appUrl.includes("placeholder.invalid") ? appUrl : req.nextUrl.origin;
  const webhookUrl = new URL(`/api/v1/webhooks/channel/${result.webhookToken}`, origin).toString();
  return ok({ ...result.session, webhook_url: webhookUrl }, { requestId });
}
