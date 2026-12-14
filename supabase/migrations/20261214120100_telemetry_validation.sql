-- =============================================================================
-- Telemetry hardening 2 of 2: server-side payload validation
-- Target: public.extension_telemetry
--
-- STATUS: FOR REVIEW. Do not apply to production without explicit approval.
-- Requires 20261214120000_telemetry_permissions.sql.
-- Rollback: supabase/rollback/20261214120100_telemetry_validation_rollback.sql
--
-- Compatibility contract
--   Every payload sent by a released extension version (0.12.1 to 0.16.5) must
--   be accepted. Versions up to 0.15.0 retry a failed batch every minute
--   for as long as VS Code is open and show their output panel on each failure,
--   and a batch insert is atomic, so rejecting a legitimate legacy row would
--   cause retry loops and lose the other events in that batch.
--   The allowlist below was built from every telemetry call in the repository's
--   history; supabase/tests/tests.sql has a fixture for each released shape.
--
-- Design
--   * CHECK constraints, added NOT VALID: they apply to new rows only. Existing
--     rows are neither checked nor changed. VALIDATE is a separate decision.
--   * Validation logic lives in IMMUTABLE functions in telemetry_internal.
--   * Legacy error events (<= 0.15.0) carried error_message and error_stack,
--     which can contain local file paths. A BEFORE INSERT trigger removes those
--     two keys from new rows instead of rejecting them, which keeps old clients
--     working and stops storing that data. This matches the privacy statement,
--     which lists only error names, codes and a context label.
--   * Adding a new event or property in a future client requires updating
--     property_is_allowed() here first, before that client is released.
-- =============================================================================

begin;

set local lock_timeout = '5s';
set local statement_timeout = '60s';

do $$
begin
  if pg_catalog.has_column_privilege('anon', 'public.extension_telemetry', 'created_at', 'INSERT')
     or not exists (select 1 from pg_catalog.pg_namespace where nspname = 'telemetry_internal') then
    raise exception 'Apply 20261214120000_telemetry_permissions.sql first.';
  end if;
end
$$;

-- -----------------------------------------------------------------------------
-- Property allowlist: (event, key pattern, JSON type, max characters).
-- Numbers must be within +/- 1e9. Strings are measured in characters.
-- -----------------------------------------------------------------------------
create or replace function telemetry_internal.property_is_allowed(
  p_event_name text,
  p_key text,
  p_value jsonb
)
returns boolean
language sql
immutable
parallel safe
set search_path = ''
as $$
  select exists (
    select 1
    from (values
      -- extension_activated: all versions
      ('extension_activated',       '^first_activation$',                                 'boolean', null::integer),
      ('extension_activated',       '^workspace_type$',                                   'string',  32),
      -- error: name, context and code (0.16.x); legacy message and stack are removed by trigger first
      ('error',                     '^error_name$',                                       'string',  100),
      ('error',                     '^error_context$',                                    'string',  100),
      ('error',                     '^error_code$',                                       'string',  64),
      ('error',                     '^error_code$',                                       'number',  null),
      -- sql_generation: 0.16.x (dialect_family from 0.16.2, source from 0.16.4)
      ('sql_generation',            '^(command|data_type_mode|dialect_family|origin|source|value_count_bucket)$', 'string', 64),
      ('sql_generation',            '^clause_type$',                                      'string',  6),
      ('sql_generation',            '^used_distinct$',                                    'boolean', null),
      ('sql_generation',            '^duplicates_removed$',                               'number',  null),
      -- session_sql_utilization: counters (all versions), delivery and duration (0.16.x)
      ('session_sql_utilization',   '^(total_sql_generations|deduped_count|duplicates_removed_total|error_count|session_duration_seconds)$', 'number', null),
      ('session_sql_utilization',   '^delivery$',                                         'string',  32),
      -- session_sql_utilization: legacy flattened session (<= 0.15.0)
      ('session_sql_utilization',   '^(session_id|start_time|end_time)$',                 'string',  64),
      ('session_sql_utilization',   '^(by_command|by_clause_type)$',                      'string',  1024),
      -- session breakdowns: 0.16.x, one numeric counter per command or clause type
      ('session_command_breakdown', '^cmd_[A-Za-z0-9_]{1,64}$',                           'number',  null),
      ('session_clause_breakdown',  '^clause_(IN|NOT IN)$',                               'number',  null),
      -- paste_special_option: legacy (<= 0.15.0)
      ('paste_special_option',      '^(option|deduplication|data_type_mode|trigger)$',    'string',  64),
      -- paste_special_funnel: 0.16.x (flow_version and used_distinct from 0.16.2)
      ('paste_special_funnel',      '^(stage_reached|flow_version)$',                     'number',  null),
      ('paste_special_funnel',      '^(completed|used_distinct)$',                        'boolean', null)
      -- extension_deactivated (<= 0.15.0) has no properties
    ) as rule(event_name, key_pattern, value_type, max_length)
    where rule.event_name = p_event_name
      and p_key ~ rule.key_pattern
      and case
            when pg_catalog.jsonb_typeof(p_value) <> rule.value_type then false
            when rule.value_type = 'string' then pg_catalog.char_length(p_value #>> '{}') <= rule.max_length
            when rule.value_type = 'number' then p_value between '-1000000000'::jsonb and '1000000000'::jsonb
            else true
          end
  );
$$;

create or replace function telemetry_internal.properties_are_valid(
  p_event_name text,
  p_properties jsonb
)
returns boolean
language sql
immutable
parallel safe
security definer
set search_path = ''
as $$
  select case
    when p_properties is null then true
    when pg_catalog.jsonb_typeof(p_properties) <> 'object' then false
    when pg_catalog.octet_length(p_properties::text) > 4096 then false
    else (
      (select count(*) from pg_catalog.jsonb_object_keys(p_properties)) <= 40
      and not exists (
        select 1
        from pg_catalog.jsonb_each(p_properties) as item(key, value)
        where not telemetry_internal.property_is_allowed(p_event_name, item.key, item.value)
      )
    )
  end;
$$;

-- context: legacy {os, trigger, editor, sydney_offset} (<= 0.15.0) and {is_dev} (0.16.x)
create or replace function telemetry_internal.context_is_valid(p_context jsonb)
returns boolean
language sql
immutable
parallel safe
set search_path = ''
as $$
  select case
    when p_context is null then true
    when pg_catalog.jsonb_typeof(p_context) <> 'object' then false
    when pg_catalog.octet_length(p_context::text) > 1024 then false
    else not exists (
        select 1
        from pg_catalog.jsonb_each(p_context) as item(key, value)
        where not (
          (item.key in ('os', 'trigger', 'editor', 'sydney_offset')
            and pg_catalog.jsonb_typeof(item.value) = 'string'
            and pg_catalog.char_length(item.value #>> '{}') <= 64)
          or (item.key = 'is_dev' and pg_catalog.jsonb_typeof(item.value) = 'boolean')
        )
    )
  end;
$$;

-- measurements: no released version sends any. Accept only absent or empty.
create or replace function telemetry_internal.measurements_are_valid(p_measurements jsonb)
returns boolean
language sql
immutable
parallel safe
set search_path = ''
as $$
  select p_measurements is null or p_measurements = '{}'::jsonb;
$$;

-- CHECK constraints call these functions with the writing role's privileges.
-- Only the property validator runs as owner so it can resolve and call the
-- private helper. It uses a fixed search path and operates only on its inputs.
-- Keep schema USAGE and direct EXECUTE on the helper private.
revoke all on function telemetry_internal.property_is_allowed(text, text, jsonb) from public;
revoke all on function telemetry_internal.properties_are_valid(text, jsonb) from public;
revoke all on function telemetry_internal.context_is_valid(jsonb) from public;
revoke all on function telemetry_internal.measurements_are_valid(jsonb) from public;
grant execute on function telemetry_internal.properties_are_valid(text, jsonb) to anon, authenticated, service_role;
grant execute on function telemetry_internal.context_is_valid(jsonb) to anon, authenticated, service_role;
grant execute on function telemetry_internal.measurements_are_valid(jsonb) to anon, authenticated, service_role;

-- -----------------------------------------------------------------------------
-- Legacy error details: remove before constraints are checked.
-- -----------------------------------------------------------------------------
create or replace function telemetry_internal.redact_legacy_error_details()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if new.event_name = 'error'
     and new.properties is not null
     and pg_catalog.jsonb_typeof(new.properties) = 'object' then
    new.properties := new.properties - 'error_message' - 'error_stack';
  end if;
  return new;
end;
$$;

revoke all on function telemetry_internal.redact_legacy_error_details() from public, anon, authenticated;

drop trigger if exists extension_telemetry_redact_legacy_error_details on public.extension_telemetry;
create trigger extension_telemetry_redact_legacy_error_details
  before insert on public.extension_telemetry
  for each row execute function telemetry_internal.redact_legacy_error_details();

-- -----------------------------------------------------------------------------
-- Constraints. NOT VALID: enforced for new rows, existing rows untouched.
-- -----------------------------------------------------------------------------
alter table public.extension_telemetry
  add constraint extension_telemetry_event_name_known check (event_name in (
    'extension_activated',
    'extension_deactivated',
    'error',
    'sql_generation',
    'session_sql_utilization',
    'session_command_breakdown',
    'session_clause_breakdown',
    'paste_special_option',
    'paste_special_funnel'
  )) not valid,
  add constraint extension_telemetry_id_format
    check (id ~ '^[A-Za-z0-9_-]{1,128}$') not valid,
  add constraint extension_telemetry_session_id_format
    check (session_id is null or session_id ~ '^[A-Za-z0-9._:-]{0,128}$') not valid,
  add constraint extension_telemetry_user_id_format
    check (user_id is null or user_id ~ '^[A-Za-z0-9+/=_-]{1,64}$') not valid,
  add constraint extension_telemetry_extension_version_format
    check (extension_version is null or extension_version ~ '^[0-9A-Za-z.+-]{1,20}$') not valid,
  add constraint extension_telemetry_vscode_version_format
    check (vscode_version is null or vscode_version ~ '^[0-9A-Za-z.+ -]{1,30}$') not valid,
  add constraint extension_telemetry_platform_format
    check (platform is null or platform ~ '^[a-z0-9]{1,20}$') not valid,
  add constraint extension_telemetry_timestamp_finite
    check (pg_catalog.isfinite("timestamp")) not valid,
  add constraint extension_telemetry_properties_valid
    check (telemetry_internal.properties_are_valid(event_name, properties)) not valid,
  add constraint extension_telemetry_context_valid
    check (telemetry_internal.context_is_valid(context)) not valid,
  add constraint extension_telemetry_measurements_valid
    check (telemetry_internal.measurements_are_valid(measurements)) not valid;

comment on constraint extension_telemetry_properties_valid on public.extension_telemetry is
  'Per-event property allowlist, types and sizes. See telemetry_internal.property_is_allowed.';

commit;
