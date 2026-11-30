import { randomBytes } from "node:crypto";
import type { SupabaseClient } from "@supabase/supabase-js";
import { z } from "zod";

import { encryptWebhookSecret } from "@/lib/webhooks/secrets";
import { CHANNEL_PROVIDER_AUCTAFLUX } from "../capabilities";
import { auctaFluxConnectionSchema, auctaFluxRequest } from "./api";

export const auctaFluxConnectSchema = z.object({
  workspace_id: z.uuid(),
  api_key: z.string().trim().startsWith("aflx_rsl_").min(20).max(500),
  forward_secret: z.string().trim().min(16).max(500),
  expected_phone: z.string().regex(/^\d{7,15}$/),
  display_name: z.string().trim().min(1).max(120),
});

export async function connectAuctaFlux(
  admin: SupabaseClient,
  organizationId: string,
  input: z.infer<typeof auctaFluxConnectSchema>,
) {
  const workspaceId = input.workspace_id;
  const response = await auctaFluxRequest(workspaceId, input.api_key, "/connection");
  const remote = auctaFluxConnectionSchema.safeParse(await response.json().catch(() => null));
  if (!response.ok || !remote.success || remote.data.workspace_id !== workspaceId ||
      remote.data.status !== "connected" || !remote.data.phone_number_id) {
    return { ok: false, reason: "unverified" } as const;
  }
  const digits = remote.data.phone_number?.replace(/\D/g, "");
  if (!digits || digits !== input.expected_phone) {
    return { ok: false, reason: "phone_mismatch" } as const;
  }

  const existing = await admin.from("channel_sessions").select("id, webhook_path_token, meta_phone_number_id")
    .eq("organization_id", organizationId).eq("provider", CHANNEL_PROVIDER_AUCTAFLUX)
    .eq("auctaflux_workspace_id", workspaceId).is("archived_at", null).maybeSingle();
  if (existing.error) return { ok: false, reason: "storage" } as const;
  if (existing.data && existing.data.meta_phone_number_id !== remote.data.phone_number_id) {
    return { ok: false, reason: "phone_mismatch" } as const;
  }

  const phoneNumberId = remote.data.phone_number_id;
  const sealedPayload = JSON.stringify({ workspaceId, organizationId, phoneNumberId, apiKey: input.api_key });
  const [keyEncrypted, secretEncrypted] = await Promise.all([
    encryptWebhookSecret(admin, sealedPayload),
    encryptWebhookSecret(admin, input.forward_secret),
  ]);
  if (!keyEncrypted || !secretEncrypted) return { ok: false, reason: "storage" } as const;

  const webhookToken = existing.data?.webhook_path_token ?? randomBytes(24).toString("hex");
  const row = {
    organization_id: organizationId,
    provider: CHANNEL_PROVIDER_AUCTAFLUX,
    auctaflux_workspace_id: workspaceId,
    auctaflux_key_encrypted: keyEncrypted,
    meta_phone_number_id: phoneNumberId,
    webhook_path_token: webhookToken,
    webhook_secret_encrypted: secretEncrypted,
    phone_number: `+${digits}`,
    display_name: input.display_name,
    status: "WORKING",
  };
  const table = admin.from("channel_sessions");
  const query = existing.data
    ? table.update(row).eq("id", existing.data.id).eq("organization_id", organizationId)
      .eq("provider", CHANNEL_PROVIDER_AUCTAFLUX).eq("auctaflux_workspace_id", workspaceId)
      .eq("meta_phone_number_id", phoneNumberId)
      .is("archived_at", null)
    : table.insert(row);
  const saved = await query.select("id, display_name, phone_number").single();
  if (saved.error?.code === "23505") return { ok: false, reason: "conflict" } as const;
  if (saved.error || !saved.data) return { ok: false, reason: "storage" } as const;

  return { ok: true, session: saved.data, webhookToken } as const;
}
