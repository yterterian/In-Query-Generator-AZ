-- =============================================================================
-- Telemetry hardening 1 of 2: permissions and server-managed created_at
-- Target: public.extension_telemetry (Supabase project yomxzbdletcfnjsrlnsk)
--
-- STATUS: FOR REVIEW. Do not apply to production without explicit approval.
-- Run supabase/checks/pre_migration_metadata.sql first. Every row must be ok.
-- Rollback: supabase/rollback/20261214120000_telemetry_permissions_rollback.sql
--
-- What this changes
--   * anon may INSERT only the 11 client columns. It loses INSERT on created_at.
--   * authenticated and PUBLIC keep no access (made explicit).
--   * created_at is set to the database time on every insert and cannot be
--     changed by an update, whoever writes the row.
--   * created_at becomes NOT NULL if no existing row has a NULL value.
-- What this does not change
--   * No existing row is updated or deleted.
--   * RLS stays enabled. The single insert-only policy for anon is unchanged.
--   * service_role privileges are unchanged.
-- =============================================================================

begin;

set local lock_timeout = '5s';
set local statement_timeout = '60s';

-- Stop if production no longer matches the reviewed baseline.
do $$
begin
  if not exists (
    select 1
    from pg_catalog.pg_class c
    join pg_catalog.pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'public' and c.relname = 'extension_telemetry' and c.relrowsecurity
  ) then
    raise exception 'public.extension_telemetry is missing or RLS is disabled. Re-run the pre-migration checks.';
  end if;

  if exists (
    select 1 from pg_catalog.pg_policies
    where schemaname = 'public' and tablename = 'extension_telemetry'
      and (cmd <> 'INSERT' or roles <> '{anon}'::name[])
  ) then
    raise exception 'Unexpected RLS policy on public.extension_telemetry. Re-run the pre-migration checks.';
  end if;

  if pg_catalog.has_table_privilege('anon', 'public.extension_telemetry', 'SELECT')
     or pg_catalog.has_table_privilege('anon', 'public.extension_telemetry', 'UPDATE')
     or pg_catalog.has_table_privilege('anon', 'public.extension_telemetry', 'DELETE')
     or pg_catalog.has_table_privilege('anon', 'public.extension_telemetry', 'TRUNCATE') then
    raise exception 'anon has unexpected privileges on public.extension_telemetry. Re-run the pre-migration checks.';
  end if;
end
$$;

-- -----------------------------------------------------------------------------
-- Internal schema for telemetry helper functions. It is not in the Data API's
-- exposed schemas, and the API roles get no access to it.
-- -----------------------------------------------------------------------------
create schema if not exists telemetry_internal;
revoke all on schema telemetry_internal from public, anon, authenticated;
comment on schema telemetry_internal is
  'Helper functions for public.extension_telemetry. Not exposed through the Data API.';

-- -----------------------------------------------------------------------------
-- 1. Anonymous clients: INSERT on exactly the 11 client columns.
--    A table-level grant covers every column, so it is revoked first.
-- -----------------------------------------------------------------------------
revoke all on table public.extension_telemetry from anon;
revoke all on table public.extension_telemetry from authenticated;
revoke all on table public.extension_telemetry from public;

grant insert (
  id,
  event_name,
  "timestamp",
  session_id,
  user_id,
  extension_version,
  vscode_version,
  platform,
  properties,
  measurements,
  context
) on table public.extension_telemetry to anon;

-- -----------------------------------------------------------------------------
-- 2. created_at is the server receipt time.
-- -----------------------------------------------------------------------------
create or replace function telemetry_internal.set_server_created_at()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if tg_op = 'INSERT' then
    new.created_at := pg_catalog.now();
  elsif tg_op = 'UPDATE' then
    new.created_at := old.created_at;
  end if;
  return new;
end;
$$;

revoke all on function telemetry_internal.set_server_created_at() from public, anon, authenticated;
comment on function telemetry_internal.set_server_created_at() is
  'Sets created_at to the database time on insert and keeps it unchanged on update.';

drop trigger if exists extension_telemetry_server_created_at on public.extension_telemetry;
create trigger extension_telemetry_server_created_at
  before insert or update on public.extension_telemetry
  for each row execute function telemetry_internal.set_server_created_at();

alter table public.extension_telemetry alter column created_at set default pg_catalog.now();

-- NOT NULL only when no historical row would violate it. This existence check
-- reads no row contents. If NULLs exist the column stays nullable and a notice
-- is raised; new rows are never NULL because of the trigger above.
do $$
begin
  if exists (select 1 from public.extension_telemetry where created_at is null) then
    raise notice 'created_at left nullable: historical rows with NULL created_at exist. Review them separately.';
  else
    alter table public.extension_telemetry alter column created_at set not null;
  end if;
end
$$;

comment on column public.extension_telemetry.created_at is
  'Server receipt time, set by trigger extension_telemetry_server_created_at. Not writable by API clients.';
comment on column public.extension_telemetry."timestamp" is
  'Client event time. Untrusted: never use for retention.';

commit;
