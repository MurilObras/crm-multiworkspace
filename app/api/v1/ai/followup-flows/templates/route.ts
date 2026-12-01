import { randomUUID } from "node:crypto";
import { fail, ok } from "@/lib/api/wrappers";
import { audit } from "@/lib/audit";
import { requireRole } from "@/lib/auth/require-role";
import { listFollowupUtilityTemplates } from "@/lib/channels/followup-template-catalog";
import { logger } from "@/lib/logger";
import { createAdminClient } from "@/lib/supabase/admin";

async function respond(sync: boolean): Promise<Response> {
  const requestId = randomUUID();
  const auth = await requireRole("manager", { requestId, resource: "followup_flows" });
  if (!auth.ok) return auth.response;
  const { org, user } = auth;
  try {
    const result = await listFollowupUtilityTemplates(createAdminClient(), org.orgId, { sync });
    if (sync && result.enabled) {
      await audit({
        action: "template.synced", organizationId: org.orgId, actorUserId: user.id, resourceType: "followup_flow_pointer",
        requestId, metadata: { total: result.templates.length },
      });
    }
    return ok(result, { requestId });
  } catch (error) {
    logger.warn("[followup/templates] falha no catálogo", { requestId, error: error instanceof Error ? error.message : "unknown" });
    return fail("upstream_error", "Não foi possível consultar os modelos Utility da conexão.", 502, { requestId });
  }
}

export async function GET(): Promise<Response> {
  return respond(false);
}

export async function POST(): Promise<Response> {
  return respond(true);
}
