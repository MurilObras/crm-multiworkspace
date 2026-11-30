import type { SupabaseClient } from "@supabase/supabase-js";
import { z } from "zod";

import { decryptWebhookSecret } from "@/lib/webhooks/secrets";
import { CHANNEL_PROVIDER_AUCTAFLUX } from "../capabilities";

const credentialSchema = z.object({
  workspaceId: z.uuid(),
  organizationId: z.uuid(),
  phoneNumberId: z.string(),
  apiKey: z.string(),
});

export async function getAuctaFluxWebhookBinding(
  admin: SupabaseClient,
  session: { id: string; organization_id: string },
): Promise<{ workspaceId: string; phoneNumberId: string } | null> {
  const { data, error } = await admin.from("channel_sessions")
    .select("auctaflux_workspace_id, meta_phone_number_id")
    .eq("organization_id", session.organization_id)
    .eq("id", session.id)
    .eq("provider", CHANNEL_PROVIDER_AUCTAFLUX)
    .is("archived_at", null)
    .maybeSingle();
  if (error) throw new Error("auctaflux_webhook_workspace_unavailable");
  if (!data?.auctaflux_workspace_id || !data.meta_phone_number_id) return null;
  return { workspaceId: data.auctaflux_workspace_id, phoneNumberId: data.meta_phone_number_id };
}

export async function resolveAuctaFluxCredentials(
  admin: SupabaseClient,
  input: { organizationId: string; sessionRef: string; channelSessionId?: string },
  working = true,
): Promise<{ apiKey: string; workspaceId: string } | null> {
  let query = admin.from("channel_sessions")
    .select("auctaflux_workspace_id, auctaflux_key_encrypted")
    .eq("organization_id", input.organizationId)
    .eq("provider", CHANNEL_PROVIDER_AUCTAFLUX)
    .eq("meta_phone_number_id", input.sessionRef)
    .is("archived_at", null);
  if (working) query = query.eq("status", "WORKING");
  if (input.channelSessionId !== undefined) query = query.eq("id", input.channelSessionId);
  const { data, error } = await query.maybeSingle();
  if (error) throw new Error("auctaflux_credentials_lookup_failed");
  if (!data?.auctaflux_key_encrypted) return null;
  const decoded = await decryptWebhookSecret(admin, data.auctaflux_key_encrypted as string);
  if (!decoded) return null;
  try {
    const parsed = credentialSchema.safeParse(JSON.parse(decoded));
    if (!parsed.success || parsed.data.workspaceId !== data.auctaflux_workspace_id ||
        parsed.data.organizationId !== input.organizationId ||
        parsed.data.phoneNumberId !== input.sessionRef) return null;
    return { apiKey: parsed.data.apiKey, workspaceId: parsed.data.workspaceId };
  } catch {
    return null;
  }
}
