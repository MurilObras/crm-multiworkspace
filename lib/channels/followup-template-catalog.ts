import type { SupabaseClient } from "@supabase/supabase-js";
import { getRequestPool } from "@/lib/agent-engine/db/request-pool";
import { capabilitiesOf } from "./capabilities";
import { getAdapter } from "./index";
import { slotKey } from "./meta/build-components";
import { hashContract } from "./meta/contract-hash";
import { describeAddress, deriveTemplateContract } from "./meta/template-contract";
import { CHANNEL_SESSION_REF_COLUMNS, resolveSessionRef, type ChannelSessionRef } from "./session-ref";
import type { ChannelProvider } from "./types";

const TEMPLATE_FIELDS = "id, channel_session_id, name, language, parameter_format, components";

export interface FollowupUtilityCatalog {
  enabled: boolean;
  failed_sync_count?: number;
  templates: {
    id: string; name: string; language: string; channel: string;
    slots: { key: string; label: string }[];
  }[];
}

type CatalogSession = ChannelSessionRef & { id: string; display_name: string | null };

async function listChannels(db: SupabaseClient, organizationId: string): Promise<CatalogSession[]> {
  const { data, error } = await db.from("channel_sessions")
    .select(`id, display_name, ${CHANNEL_SESSION_REF_COLUMNS}`)
    .eq("organization_id", organizationId).eq("status", "WORKING").is("archived_at", null);
  if (error) throw new Error("followup_template_channel_lookup_failed");
  return ((data ?? []) as unknown as CatalogSession[]).filter(row =>
    capabilitiesOf(row.provider).utilityFollowupFallback === true);
}

async function withCatalogSyncLock<T>(organizationId: string, sync: () => Promise<T>): Promise<T> {
  const client = await getRequestPool().connect();
  try {
    await client.query("begin");
    const { rows } = await client.query<{ locked: boolean }>(
      "select pg_try_advisory_xact_lock(hashtextextended($1, 0)) as locked",
      [`followup-utility-catalog:${organizationId}`],
    );
    if (!rows[0]?.locked) throw new Error("followup_template_sync_in_progress");
    return await sync();
  } finally {
    try { await client.query("rollback"); }
    finally { client.release(); }
  }
}

export async function listFollowupUtilityTemplates(
  db: SupabaseClient, organizationId: string, options?: { sync?: boolean },
): Promise<FollowupUtilityCatalog> {
  const sessions = await listChannels(db, organizationId);
  if (!sessions.length) return { enabled: false, templates: [] };
  const channels = new Map(sessions.map(session => [session.id, session.display_name ?? "WhatsApp"]));
  let failedSyncCount = 0;
  if (options?.sync) {
    const results = await withCatalogSyncLock(organizationId, () => Promise.allSettled(sessions.map(async (session) => {
      const sessionRef = resolveSessionRef(session);
      const adapter = getAdapter(session.provider);
      if (!sessionRef || !adapter.templates) throw new Error("followup_template_channel_unavailable");
      const data = await adapter.templates.list({ organizationId, channelSessionId: session.id, sessionRef });
      const syncedAt = new Date().toISOString();
      const definitions = data.filter(t => t.category === "UTILITY").map(t => ({
        organization_id: organizationId, channel_session_id: session.id, waba_id: `partner:${session.id}`,
        name: t.name, language: t.language, status: t.status, category: t.category,
        components: t.components, parameter_format: t.parameterFormat ?? "POSITIONAL",
        rejected_reason: t.rejectedReason ?? null, contract_hash: hashContract(t.components, t.parameterFormat ?? undefined),
        synced_at: syncedAt, updated_at: syncedAt,
      }));
      if (definitions.length) {
        const { error } = await db.from("meta_templates")
          .upsert(definitions, { onConflict: "organization_id,waba_id,name,language" });
        if (error) throw new Error("followup_template_sync_failed");
      }
      const { data: old, error: lookup } = await db.from("meta_templates").select("id, name, language")
        .eq("organization_id", organizationId).eq("channel_session_id", session.id)
        .eq("category", "UTILITY").eq("status", "APPROVED").lt("synced_at", syncedAt);
      if (lookup) throw new Error("followup_template_sync_failed");
      const keys = new Set(definitions.map(row => JSON.stringify([row.name, row.language])));
      const stale = (old ?? []).filter(row => !keys.has(JSON.stringify([row.name, row.language]))).map(row => row.id);
      if (stale.length) {
        const { error } = await db.from("meta_templates").update({ status: "UNAVAILABLE", updated_at: syncedAt })
          .eq("organization_id", organizationId).eq("channel_session_id", session.id)
          .in("id", stale).lt("synced_at", syncedAt);
        if (error) throw new Error("followup_template_sync_failed");
      }
    })));
    failedSyncCount = results.filter(result => result.status === "rejected").length;
    if (failedSyncCount === sessions.length) throw new Error("followup_template_sync_failed");
  }
  const { data, error } = await db.from("meta_templates").select(TEMPLATE_FIELDS)
    .eq("organization_id", organizationId).in("channel_session_id", [...channels.keys()])
    .eq("status", "APPROVED").eq("category", "UTILITY").order("name");
  if (error) throw new Error("followup_template_lookup_failed");
  return {
    enabled: true,
    ...(failedSyncCount ? { failed_sync_count: failedSyncCount } : {}),
    templates: (data ?? []).map(row => ({
      id: row.id, name: row.name, language: row.language, channel: channels.get(row.channel_session_id) ?? "WhatsApp",
      slots: deriveTemplateContract(row).slots.map(slot => ({
        key: slotKey(slot.address, slot.key),
        label: slot.contextBefore || slot.contextAfter
          ? `${slot.contextBefore}{{${slot.key}}}${slot.contextAfter}`.trim()
          : `${describeAddress(slot.address)} · {{${slot.key}}}`,
      })),
    })),
  };
}

/** O modelo escolhido vincula o envio ao número certo quando há mais de uma conexão. */
export async function resolveUtilityFallbackSession(
  db: SupabaseClient, organizationId: string, templateId: string | undefined,
): Promise<string | undefined> {
  if (!templateId) return undefined;
  const { data, error } = await db.from("meta_templates")
    .select("channel_session_id, channel_sessions:channel_session_id(provider)")
    .eq("organization_id", organizationId).eq("id", templateId).maybeSingle();
  if (error) throw new Error("followup_template_lookup_failed");
  const row = data as unknown as {
    channel_session_id: string | null;
    channel_sessions: { provider: ChannelProvider } | null;
  } | null;
  if (!row?.channel_session_id || !row.channel_sessions) return undefined;
  return capabilitiesOf(row.channel_sessions.provider).utilityFollowupFallback ? row.channel_session_id : undefined;
}
