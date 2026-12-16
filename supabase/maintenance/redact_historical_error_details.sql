-- =============================================================================
-- OPTIONAL one-off: remove error_message and error_stack from historical rows
-- STATUS: NOT APPROVED. This UPDATES existing production rows. Run only with
-- explicit approval, after migrations 1 and 2 (the created_at trigger keeps
-- created_at unchanged during this update).
--
-- Why: extension versions up to 0.15.0 sent raw error messages and stack
-- traces, which can contain local file paths and user names. Migration 2 stops
-- storing them for new rows; this removes them from rows already stored.
-- It is also required before VALIDATE CONSTRAINT extension_telemetry_properties_valid
-- could succeed.
-- =============================================================================

-- Dry run (aggregate): how many rows would change.
select count(*) as rows_to_redact
from public.extension_telemetry
where event_name = 'error'
  and jsonb_typeof(properties) = 'object'
  and properties ?| array['error_message', 'error_stack'];

-- Redaction (uncomment after approval):
-- begin;
-- set local lock_timeout = '5s';
-- update public.extension_telemetry
-- set properties = properties - 'error_message' - 'error_stack'
-- where event_name = 'error'
--   and jsonb_typeof(properties) = 'object'
--   and properties ?| array['error_message', 'error_stack'];
-- commit;
