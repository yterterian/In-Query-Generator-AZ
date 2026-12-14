-- =============================================================================
-- Retention schedule: Supabase Cron (pg_cron)
-- STATUS: NOT APPROVED. Enabling pg_cron is a database extension change and
-- the first run deletes data, so both need explicit approval.
--
-- Before scheduling:
--   1. Run telemetry_retention_dry_run.sql and approve the counts. The table
--      holds data from 30 May 2025, so the first run would delete every row
--      received more than 12 months earlier.
--   2. Confirm your backup or point-in-time recovery window covers the first run.
--   3. Enable "Cron" under Database > Integrations in the Supabase dashboard
--      (equivalent to the CREATE EXTENSION below).
-- =============================================================================

-- create extension if not exists pg_cron with schema pg_catalog;

-- Daily at 03:17 UTC, outside typical usage peaks.
-- select cron.schedule(
--   'extension-telemetry-retention',
--   '17 3 * * *',
--   $$select telemetry_internal.purge_expired_telemetry()$$
-- );

-- Monitor runs (status and timing only):
-- select jobid, status, return_message, start_time, end_time
-- from cron.job_run_details
-- where jobid = (select jobid from cron.job where jobname = 'extension-telemetry-retention')
-- order by start_time desc limit 20;
