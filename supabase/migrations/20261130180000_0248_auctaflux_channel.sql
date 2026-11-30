-- A instância Flux tem o próprio identificador e a credencial cifrada da sessão.
alter table public.channel_sessions
  add column if not exists auctaflux_workspace_id uuid,
  add column if not exists auctaflux_key_encrypted bytea;

alter table public.channel_sessions
  drop constraint if exists channel_sessions_provider_check,
  drop constraint if exists channel_sessions_provider_ref_check;
alter table public.channel_sessions
  add constraint channel_sessions_provider_check
    check (provider in ('waha', 'meta_cloud', 'zernio', 'auctaflux')),
  add constraint channel_sessions_provider_ref_check check (
    (provider = 'waha' and waha_session_name is not null) or
    (provider = 'meta_cloud' and meta_phone_number_id is not null) or
    (provider = 'zernio' and zernio_account_id is not null) or
    (provider = 'auctaflux' and auctaflux_workspace_id is not null and meta_phone_number_id is not null)
  );

alter table public.webhook_events_log
  drop constraint if exists webhook_events_log_provider_check;
alter table public.webhook_events_log
  add constraint webhook_events_log_provider_check
    check (provider in ('waha', 'nuvemshop', 'generic', 'meta_cloud', 'zernio', 'auctaflux'));

-- Impede que uma instância ativa aponte para dois tenants.
create unique index if not exists channel_sessions_auctaflux_workspace_id_ativo_unique
  on public.channel_sessions (auctaflux_workspace_id)
  where provider = 'auctaflux' and archived_at is null;

-- Só o backend que verifica a instância pode gravar o vínculo da Flux.
create or replace function public.fn_proteger_vinculo_auctaflux()
returns trigger language plpgsql set search_path = public as $$
begin
  if current_user not in ('postgres', 'service_role', 'supabase_admin') then
    if (tg_op <> 'INSERT' and (old.provider = 'auctaflux' or old.auctaflux_workspace_id is not null))
        or (tg_op <> 'DELETE' and (new.provider = 'auctaflux' or new.auctaflux_workspace_id is not null
            or new.auctaflux_key_encrypted is not null)) then
      raise exception 'Vínculo da Flux exige verificação pelo servidor' using errcode = '42501';
    end if;
  end if;
  if tg_op = 'DELETE' then return old; end if;
  return new;
end;
$$;
revoke execute on function public.fn_proteger_vinculo_auctaflux() from public, anon, authenticated;
grant execute on function public.fn_proteger_vinculo_auctaflux() to service_role;

drop trigger if exists trg_proteger_vinculo_auctaflux on public.channel_sessions;
create trigger trg_proteger_vinculo_auctaflux before insert or update or delete
  on public.channel_sessions for each row execute function public.fn_proteger_vinculo_auctaflux();

-- A mensagem e a atualização da caixa de entrada fazem parte da mesma transação.
create or replace function public.fn_projetar_mensagem_auctaflux()
returns trigger language plpgsql set search_path = public as $$
begin
  if not exists (
    select 1 from public.channel_sessions
    where id = new.channel_session_id and organization_id = new.organization_id
      and provider = 'auctaflux' and archived_at is null
    for share
  ) then
    raise exception 'Sessão Flux inativa';
  end if;

  update public.conversations set
    last_message_preview = case when last_message_at is null or new.sent_at >= last_message_at
      then left(new.body, 120) else last_message_preview end,
    last_message_at = greatest(last_message_at, new.sent_at),
    last_inbound_at = case when new.direction = 'inbound'
      then greatest(last_inbound_at, new.sent_at) else last_inbound_at end,
    last_outbound_at = case when new.direction = 'outbound'
      then greatest(last_outbound_at, new.sent_at) else last_outbound_at end,
    unread_count_for_assignee = case
      when new.direction = 'inbound' and (last_outbound_at is null or new.sent_at > last_outbound_at)
        then unread_count_for_assignee + 1
      when new.direction = 'outbound' and (last_inbound_at is null or new.sent_at >= last_inbound_at)
        then 0
      else unread_count_for_assignee
    end,
    updated_at = now()
  where id = new.conversation_id and organization_id = new.organization_id
    and channel_session_id = new.channel_session_id;
  if not found then raise exception 'Conversa Flux fora da sessão'; end if;

  update public.contacts set last_activity_at = greatest(last_activity_at, new.sent_at)
    where id = new.contact_id and organization_id = new.organization_id;
  return new;
end;
$$;
revoke execute on function public.fn_projetar_mensagem_auctaflux() from public, anon, authenticated;
grant execute on function public.fn_projetar_mensagem_auctaflux() to service_role;

drop trigger if exists trg_projetar_mensagem_auctaflux on public.messages;
create trigger trg_projetar_mensagem_auctaflux after insert
  on public.messages for each row
  when (new.metadata->>'source' = 'auctaflux_webhook')
  execute function public.fn_projetar_mensagem_auctaflux();
