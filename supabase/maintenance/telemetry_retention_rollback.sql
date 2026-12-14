-- =============================================================================
-- Retention rollback: stops the schedule and removes the cleanup function and index.
-- Stopping the schedule does not restore rows already deleted.
-- =============================================================================
begin;

do $$
begin
  if exists (select 1 from pg_catalog.pg_extension where extname = 'pg_cron') then
    perform cron.unschedule(jobid) from cron.job where jobname = 'extension-telemetry-retention';
  end if;
end
$$;

drop function if exists telemetry_internal.purge_expired_telemetry(interval, integer, integer);
drop index if exists public.idx_telemetry_created_at;

commit;
