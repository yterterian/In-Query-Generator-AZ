-- =============================================================================
-- Rollback for 20261214120000_telemetry_permissions.sql
-- Restores the reviewed baseline (captured 14 December 2026):
--   anon: table-level INSERT; authenticated and PUBLIC: none;
--   created_at: nullable, default now(), no trigger.
-- Roll back 20261214120100 (validation) and the retention script first.
-- Never disables RLS and never widens read access.
-- Note: restoring the baseline makes created_at client-writable again.
-- =============================================================================

begin;

set local lock_timeout = '5s';
set local statement_timeout = '60s';

do $$
begin
  if exists (
    select 1 from pg_catalog.pg_constraint
    where conrelid = 'public.extension_telemetry'::regclass
      and conname like 'extension_telemetry\_%' escape '\'
      and contype = 'c'
  ) then
    raise exception 'Validation constraints still exist. Run 20261214120100_telemetry_validation_rollback.sql first.';
  end if;
end
$$;

drop trigger if exists extension_telemetry_server_created_at on public.extension_telemetry;
drop function if exists telemetry_internal.set_server_created_at();

alter table public.extension_telemetry alter column created_at drop not null;
alter table public.extension_telemetry alter column created_at set default now();
comment on column public.extension_telemetry.created_at is null;
comment on column public.extension_telemetry."timestamp" is null;

revoke insert (
  id, event_name, "timestamp", session_id, user_id, extension_version,
  vscode_version, platform, properties, measurements, context
) on table public.extension_telemetry from anon;
grant insert on table public.extension_telemetry to anon;

-- RESTRICT: fails if anything else (e.g. the retention function) is still in the schema.
drop schema if exists telemetry_internal restrict;

commit;
