-- =============================================================================
-- Rollback for 20261214120100_telemetry_validation.sql
-- Removes the validation constraints, the legacy-redaction trigger and the
-- validation functions. Permissions from migration 1 stay in place.
-- Never disables RLS and never widens read access.
-- =============================================================================

begin;

set local lock_timeout = '5s';
set local statement_timeout = '60s';

alter table public.extension_telemetry
  drop constraint if exists extension_telemetry_event_name_known,
  drop constraint if exists extension_telemetry_id_format,
  drop constraint if exists extension_telemetry_session_id_format,
  drop constraint if exists extension_telemetry_user_id_format,
  drop constraint if exists extension_telemetry_extension_version_format,
  drop constraint if exists extension_telemetry_vscode_version_format,
  drop constraint if exists extension_telemetry_platform_format,
  drop constraint if exists extension_telemetry_timestamp_finite,
  drop constraint if exists extension_telemetry_properties_valid,
  drop constraint if exists extension_telemetry_context_valid,
  drop constraint if exists extension_telemetry_measurements_valid;

drop trigger if exists extension_telemetry_redact_legacy_error_details on public.extension_telemetry;

drop function if exists telemetry_internal.redact_legacy_error_details();
drop function if exists telemetry_internal.properties_are_valid(text, jsonb);
drop function if exists telemetry_internal.property_is_allowed(text, text, jsonb);
drop function if exists telemetry_internal.context_is_valid(jsonb);
drop function if exists telemetry_internal.measurements_are_valid(jsonb);

commit;
