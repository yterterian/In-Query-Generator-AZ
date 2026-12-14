-- =============================================================================
-- Test baseline: replica of production public.extension_telemetry as reviewed
-- on 14 December 2026 (columns, defaults, indexes, RLS, policy, grants).
-- Synthetic environment only: refuses to run outside the throwaway test database.
-- =============================================================================
do $$
begin
  if current_database() <> 'telemetry_hardening_test' then
    raise exception 'Refusing to run: connect to the throwaway database telemetry_hardening_test, never production.';
  end if;
end
$$;

-- Supabase API roles.
do $$
begin
  if not exists (select 1 from pg_roles where rolname = 'anon') then create role anon nologin noinherit; end if;
  if not exists (select 1 from pg_roles where rolname = 'authenticated') then create role authenticated nologin noinherit; end if;
  if not exists (select 1 from pg_roles where rolname = 'service_role') then create role service_role nologin noinherit bypassrls; end if;
end
$$;

grant usage on schema public to anon, authenticated, service_role;

create table public.extension_telemetry (
  id text not null,
  event_name character varying(50) not null,
  "timestamp" timestamp with time zone not null default now(),
  session_id text,
  user_id character varying(64),
  extension_version character varying(20),
  vscode_version character varying(30),
  platform character varying(20),
  properties jsonb default '{}'::jsonb,
  measurements jsonb default '{}'::jsonb,
  context jsonb default '{}'::jsonb,
  created_at timestamp with time zone default now(),
  constraint extension_telemetry_pkey primary key (id)
);

create index idx_telemetry_event_name on public.extension_telemetry using btree (event_name);
create index idx_telemetry_event_timestamp on public.extension_telemetry using btree (event_name, "timestamp" desc);
create index idx_telemetry_session on public.extension_telemetry using btree (session_id);
create index idx_telemetry_timestamp on public.extension_telemetry using btree ("timestamp" desc);
create index idx_telemetry_user on public.extension_telemetry using btree (user_id);
create index idx_telemetry_user_timestamp on public.extension_telemetry using btree (user_id, "timestamp" desc);
create index idx_telemetry_version on public.extension_telemetry using btree (extension_version);

alter table public.extension_telemetry enable row level security;

create policy "Allow insert for anon" on public.extension_telemetry
  as permissive for insert to anon with check (true);

-- Supabase's default privileges grant ALL on new public tables to the API roles; production has only INSERT for anon.
revoke all on table public.extension_telemetry from public, anon, authenticated;
grant insert on table public.extension_telemetry to anon;
grant all on table public.extension_telemetry to service_role;
