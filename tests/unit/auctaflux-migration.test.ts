import { readFile } from "node:fs/promises";
import { PGlite } from "@electric-sql/pglite";
import { expect, it } from "vitest";

const first = "d0a70e1b-baa2-4d2c-a76a-d1b9f67a943a";

it("mantém as sessões antigas e impede duas organizações de usarem a mesma instância ativa", async () => {
  const db = new PGlite();
  try {
    await db.exec(`
      create role anon;
      create role authenticated;
      create role service_role;
      create table channel_sessions (
        id uuid primary key default gen_random_uuid(),
        organization_id text not null, provider text not null, archived_at timestamptz,
        waha_session_name text, meta_phone_number_id text, zernio_account_id text,
        constraint channel_sessions_provider_check check (provider in ('waha', 'meta_cloud', 'zernio')),
        constraint channel_sessions_provider_ref_check check (
          (provider = 'waha' and waha_session_name is not null) or
          (provider = 'meta_cloud' and meta_phone_number_id is not null) or
          (provider = 'zernio' and zernio_account_id is not null)
        )
      );
      create table webhook_events_log (
        provider text not null,
        constraint webhook_events_log_provider_check check (provider in ('waha', 'zernio'))
      );
      create table conversations (
        id text primary key, organization_id text, channel_session_id uuid,
        last_message_preview text, last_message_at timestamptz, last_inbound_at timestamptz,
        last_outbound_at timestamptz, unread_count_for_assignee integer default 0, updated_at timestamptz
      );
      create table contacts (id text primary key, organization_id text, last_activity_at timestamptz);
      create table messages (
        id text primary key, channel_session_id uuid, organization_id text, conversation_id text,
        contact_id text, body text, direction text, sent_at timestamptz, metadata jsonb
      );
      grant insert, select on channel_sessions to authenticated;
      insert into channel_sessions (organization_id, provider, waha_session_name)
        values ('org-1', 'waha', 'legacy');
      insert into channel_sessions (organization_id, provider, meta_phone_number_id)
        values ('org-2', 'meta_cloud', 'old_cloud');
      insert into channel_sessions (organization_id, provider, zernio_account_id)
        values ('org-2', 'zernio', 'existing');
      insert into webhook_events_log values ('zernio');
    `);
    const migration = await readFile("supabase/migrations/20261130180000_0248_auctaflux_channel.sql", "utf8");
    await db.exec(migration);
    await db.query(
      "insert into channel_sessions (organization_id, provider, auctaflux_workspace_id, meta_phone_number_id) values ($1, 'auctaflux', $2, 'unique_phone')",
      ["org-1", first],
    );
    await db.exec("insert into webhook_events_log values ('auctaflux')");
    await db.exec(migration);
    expect((await db.query("select provider from channel_sessions order by provider")).rows)
      .toEqual(["auctaflux", "meta_cloud", "waha", "zernio"].map(provider => ({ provider })));

    await expect(db.query(
      "insert into channel_sessions (organization_id, provider, auctaflux_workspace_id, meta_phone_number_id) values ($1, 'auctaflux', $2, 'other_phone')",
      ["org-2", first],
    )).rejects.toMatchObject({ code: "23505" });

    await db.exec("set role authenticated");
    await expect(db.query(
      "insert into channel_sessions (organization_id, provider, auctaflux_workspace_id, meta_phone_number_id) values ('org-2', 'auctaflux', $1, 'other_phone')",
      ["63a8447a-facc-40d1-b6ab-b68d6ab10322"],
    )).rejects.toMatchObject({ code: "42501" });
    await db.exec("reset role");

    await db.exec(`
      insert into contacts (id, organization_id) values ('contact-1', 'org-1');
      insert into conversations (id, organization_id, channel_session_id)
        select 'conv-1', 'org-1', id from channel_sessions where provider = 'auctaflux';
      insert into messages
        select 'new-in', channel_session_id, 'org-1', id, 'contact-1', 'Nova mensagem', 'inbound',
          '2026-11-30T12:00:00Z', '{"source":"auctaflux_webhook"}' from conversations;
      insert into messages
        select 'old-echo', channel_session_id, 'org-1', id, 'contact-1', 'Eco antigo', 'outbound',
          '2026-11-29T12:00:00Z', '{"source":"auctaflux_webhook"}' from conversations;
      insert into messages
        select 'old-in', channel_session_id, 'org-1', id, 'contact-1', 'Entrada antiga', 'inbound',
          '2026-11-29T11:00:00Z', '{"source":"auctaflux_webhook"}' from conversations;
    `);
    const projection = await db.query(`
      select last_message_preview, unread_count_for_assignee, extract(day from last_inbound_at)::integer as inbound_day
      from conversations
    `);
    expect(projection.rows).toEqual([{
      last_message_preview: "Nova mensagem", unread_count_for_assignee: 1, inbound_day: 30,
    }]);
  } finally {
    await db.close();
  }
}, 15_000);
