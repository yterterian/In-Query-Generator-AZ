-- =============================================================================
-- Synthetic telemetry tests for the hardening migrations.
-- Runs in the throwaway database only, inside one transaction that is always
-- rolled back. Every payload is synthetic.
--
-- pg_temp.api_insert() reproduces how the extension's supabase-js client and
-- PostgREST insert a batch: one INSERT for the whole batch (atomic), as the
-- requesting role, listing the union of the batch's JSON keys as columns, with
-- keys missing from a row inserted as NULL (supabase-js defaultToNull) and
-- values converted by json_populate_recordset.
-- =============================================================================
\set ON_ERROR_STOP on
\pset tuples_only on
\pset format unaligned

do $$
begin
  if current_database() <> 'telemetry_hardening_test' then
    raise exception 'Refusing to run: connect to the throwaway database telemetry_hardening_test, never production.';
  end if;
end
$$;

begin;

create temp table results (n serial, name text, passed boolean, detail text);

create function pg_temp.api_insert(p_role text, p_batch jsonb, p_returning boolean default false)
returns void language plpgsql as $$
declare
  v_cols text;
begin
  select string_agg(quote_ident(k), ', ' order by k) into v_cols
  from (select distinct jsonb_object_keys(e) as k from jsonb_array_elements(p_batch) e) keys;

  perform set_config('role', p_role, true);
  execute format(
    'insert into public.extension_telemetry (%1$s) select %1$s from jsonb_populate_recordset(null::public.extension_telemetry, $1)%2$s',
    v_cols,
    case when p_returning then ' returning *' else '' end
  ) using p_batch;
  perform set_config('role', 'none', true);
end;
$$;

create function pg_temp.expect_ok(p_name text, p_batch jsonb, p_role text default 'anon')
returns void language plpgsql as $$
begin
  perform pg_temp.api_insert(p_role, p_batch);
  insert into results (name, passed, detail) values (p_name, true, jsonb_array_length(p_batch) || ' row(s) accepted');
exception when others then
  insert into results (name, passed, detail) values (p_name, false, sqlstate || ' ' || sqlerrm);
end;
$$;

create function pg_temp.expect_error(p_name text, p_batch jsonb, p_sqlstate text, p_role text default 'anon', p_returning boolean default false)
returns void language plpgsql as $$
begin
  perform pg_temp.api_insert(p_role, p_batch, p_returning);
  insert into results (name, passed, detail) values (p_name, false, 'expected ' || p_sqlstate || ' but the insert succeeded');
exception when others then
  insert into results (name, passed, detail) values (p_name, sqlstate = p_sqlstate, sqlstate || ' ' || sqlerrm);
end;
$$;

create function pg_temp.expect_sql_error(p_name text, p_role text, p_sql text, p_sqlstate text)
returns void language plpgsql as $$
begin
  perform set_config('role', p_role, true);
  execute p_sql;
  perform set_config('role', 'none', true);
  insert into results (name, passed, detail) values (p_name, false, 'expected ' || p_sqlstate || ' but the statement succeeded');
exception when others then
  insert into results (name, passed, detail) values (p_name, sqlstate = p_sqlstate, sqlstate || ' ' || sqlerrm);
end;
$$;

create function pg_temp.check(p_name text, p_ok boolean, p_detail text default null)
returns void language sql as $$
  insert into results (name, passed, detail) values (p_name, coalesce(p_ok, false), p_detail);
$$;

-- Row builders --------------------------------------------------------------
-- Legacy collector (<= 0.15.0): evt_ IDs, base64 user IDs, +10:00 timestamps,
-- context {os, trigger?, editor, sydney_offset}.
create function pg_temp.legacy(p_id text, p_event text, p_version text, p_properties jsonb default null, p_context jsonb default null)
returns jsonb language sql as $$
  select jsonb_strip_nulls(jsonb_build_object(
    'id', p_id,
    'event_name', p_event,
    'timestamp', '2025-06-01T10:00:00+10:00',
    'session_id', '3f2b8c1e-9d4a-4f6b-8e2a-1c5d7e9f0a3b1748571234567',
    'user_id', 'Yzc4ZjM0YjY3ZWQ2NDgxOThh',
    'extension_version', p_version,
    'vscode_version', '1.97.2',
    'platform', 'win32',
    'context', coalesce(p_context, '{"os":"win32","editor":"Visual Studio Code","sydney_offset":"+10:00"}'::jsonb)
  )) || case when p_properties is null then '{}'::jsonb else jsonb_build_object('properties', p_properties) end;
$$;

-- Current collector (0.16.x): UUIDv7 IDs, SHA-256 user IDs, context {is_dev}.
create function pg_temp.modern(p_id text, p_event text, p_version text, p_properties jsonb default null, p_overrides jsonb default '{}')
returns jsonb language sql as $$
  select jsonb_build_object(
    'id', p_id,
    'event_name', p_event,
    'timestamp', '2026-12-14T19:00:00+11:00',
    'session_id', '9a1c2e3f-4b5d-4e6f-8a7b-0c1d2e3f4a5b1765699200000',
    'user_id', 'a3f1c9e2b7d4058e6f1a2b3c4d5e6f708192a3b4c5d6e7f8091a2b3c4d5e6f70',
    'extension_version', p_version,
    'vscode_version', '1.127.0',
    'platform', 'linux',
    'context', '{"is_dev":false}'::jsonb
  ) || case when p_properties is null then '{}'::jsonb else jsonb_build_object('properties', p_properties) end
    || p_overrides;
$$;

-- =============================================================================
-- 1. Every released payload shape is accepted
-- =============================================================================
select pg_temp.expect_ok('0.12.1 extension_activated (legacy context, no trigger key)', jsonb_build_array(
  pg_temp.legacy('evt_1748571234567_a1b2c3d4', 'extension_activated', '0.12.1',
    '{"first_activation":true,"workspace_type":"workspace"}')));

select pg_temp.expect_ok('0.12.1 paste_special_option with trigger in context', jsonb_build_array(
  pg_temp.legacy('evt_1748571234568_a1b2c3d5', 'paste_special_option', '0.12.1',
    '{"option":"paste_in_statement","deduplication":"distinct","trigger":"context_menu_or_command"}',
    '{"os":"win32","trigger":"context_menu_or_command","editor":"Visual Studio Code","sydney_offset":"+10:00"}')));

select pg_temp.expect_ok('0.15.0 paste_special_option with data_type_mode', jsonb_build_array(
  pg_temp.legacy('evt_1748571234569_a1b2c3d6', 'paste_special_option', '0.15.0',
    '{"option":"paste_column_in_statement","deduplication":"all","data_type_mode":"force_text","trigger":"context_menu_or_command"}')));

select pg_temp.expect_ok('0.13.1 legacy flattened session_sql_utilization', jsonb_build_array(
  pg_temp.legacy('evt_1748571234570_a1b2c3d7', 'session_sql_utilization', '0.13.1', jsonb_build_object(
    'session_id', '6f1e2d3c-4b5a-4968-8776-655443322110',
    'start_time', '2025-06-01T00:00:00.000Z',
    'end_time', '2025-06-01T00:30:00.000Z',
    'total_sql_generations', 3,
    'by_command', '{"pasteAsInStatementDirect":2,"copyAsInStatement":1}',
    'by_clause_type', '{"IN":3}',
    'deduped_count', 1,
    'duplicates_removed_total', 4,
    'error_count', 0))));

select pg_temp.expect_ok('0.15.0 legacy error with 6 KB stack (redacted, not rejected)', jsonb_build_array(
  pg_temp.legacy('evt_1748571234571_a1b2c3d8', 'error', '0.15.0', jsonb_build_object(
    'error_message', 'ENOENT: no such file or directory, open ''C:\Users\someone\secret.sql''',
    'error_stack', repeat('    at processSelection (c:\Users\someone\.vscode\extensions\yakovt\out\extension.js:1:1)' || chr(10), 70),
    'error_context', 'processSelection'))));

select pg_temp.expect_ok('Azure Data Studio era row (vscode_version AzureDataStudio, darwin)', jsonb_build_array(
  pg_temp.legacy('evt_1748571234572_a1b2c3d9', 'extension_activated', '0.13.2',
    '{"first_activation":false,"workspace_type":"no-workspace"}',
    '{"os":"darwin","editor":"Azure Data Studio","sydney_offset":"+10:00"}')
  || '{"vscode_version":"AzureDataStudio","platform":"darwin"}'));

select pg_temp.expect_ok('0.15.0 extension_deactivated alone (properties column omitted)', jsonb_build_array(
  pg_temp.legacy('evt_1748571234573_a1b2c3da', 'extension_deactivated', '0.15.0')));

select pg_temp.expect_ok('0.16.1 sql_generation without dialect_family or source', jsonb_build_array(
  pg_temp.modern('0193c4a2-7b1e-7c3d-9f4a-2b6c8d0e1f01', 'sql_generation', '0.16.1', jsonb_build_object(
    'command', 'pasteAsInStatementDirect', 'clause_type', 'IN', 'data_type_mode', 'auto',
    'used_distinct', true, 'duplicates_removed', 2, 'value_count_bucket', '11-100', 'origin', 'direct'))));

select pg_temp.expect_ok('0.16.1 paste_special_funnel (stage_reached, completed)', jsonb_build_array(
  pg_temp.modern('0193c4a2-7b1e-7c3d-9f4a-2b6c8d0e1f02', 'paste_special_funnel', '0.16.1',
    '{"stage_reached":3,"completed":true}')));

select pg_temp.expect_ok('0.16.4 sql_generation with dialect_family and source', jsonb_build_array(
  pg_temp.modern('0193c4a2-7b1e-7c3d-9f4a-2b6c8d0e1f03', 'sql_generation', '0.16.4', jsonb_build_object(
    'command', 'pasteColumnNotInStatement', 'clause_type', 'NOT IN', 'data_type_mode', 'force_number',
    'used_distinct', false, 'duplicates_removed', 0, 'value_count_bucket', '1001+',
    'dialect_family', 'sqlserver', 'origin', 'paste_special', 'source', 'detected_single_column'))));

select pg_temp.expect_ok('0.16.4 paste_special_funnel with flow_version and used_distinct', jsonb_build_array(
  pg_temp.modern('0193c4a2-7b1e-7c3d-9f4a-2b6c8d0e1f04', 'paste_special_funnel', '0.16.4',
    '{"stage_reached":2,"completed":false,"flow_version":2,"used_distinct":true}')));

select pg_temp.expect_ok('0.16.4 session_sql_utilization with delivery and duration', jsonb_build_array(
  pg_temp.modern('0193c4a2-7b1e-7c3d-9f4a-2b6c8d0e1f05', 'session_sql_utilization', '0.16.4', jsonb_build_object(
    'total_sql_generations', 12, 'deduped_count', 5, 'duplicates_removed_total', 40, 'error_count', 1,
    'delivery', 'next_activation', 'session_duration_seconds', 5400))));

select pg_temp.expect_ok('0.16.4 session_command_breakdown and session_clause_breakdown (space in clause_NOT IN)', jsonb_build_array(
  pg_temp.modern('0193c4a2-7b1e-7c3d-9f4a-2b6c8d0e1f06', 'session_command_breakdown', '0.16.4',
    '{"cmd_copyAsInStatement":2,"cmd_pasteAsNotInStatementDirect":1,"cmd_batchProcessInStatement":4}'),
  pg_temp.modern('0193c4a2-7b1e-7c3d-9f4a-2b6c8d0e1f07', 'session_clause_breakdown', '0.16.4',
    '{"clause_IN":6,"clause_NOT IN":1}')));

select pg_temp.expect_ok('0.16.5 error with string and numeric error_code', jsonb_build_array(
  pg_temp.modern('0193c4a2-7b1e-7c3d-9f4a-2b6c8d0e1f08', 'error', '0.16.5',
    '{"error_name":"Error","error_context":"processColumnPaste","error_code":"ENOENT"}'),
  pg_temp.modern('0193c4a2-7b1e-7c3d-9f4a-2b6c8d0e1f09', 'error', '0.16.5',
    '{"error_name":"SystemError","error_context":"parseText","error_code":-4058}')));

select pg_temp.expect_ok('0.16.5 extension_activated with is_dev and empty session_id fallback', jsonb_build_array(
  pg_temp.modern('0193c4a2-7b1e-7c3d-9f4a-2b6c8d0e1f0a', 'extension_activated', '0.16.5',
    '{"first_activation":true,"workspace_type":"no-workspace"}', '{"session_id":"","context":{"is_dev":true}}')));

select pg_temp.expect_ok('Multi-byte text at the 32-character limit', jsonb_build_array(
  pg_temp.modern('0193c4a2-7b1e-7c3d-9f4a-2b6c8d0e1f0b', 'extension_activated', '0.16.5',
    jsonb_build_object('first_activation', false, 'workspace_type', repeat('é', 31) || '😀'))));

-- A realistic mixed batch of 20 from several versions: keys differ per row, so
-- missing optional columns arrive as NULL, as supabase-js sends them.
select pg_temp.expect_ok('Mixed batch of 20 rows across 0.12.1 to 0.16.5', (
  select jsonb_agg(row_json order by n)
  from (
    select n, case n % 5
      when 0 then pg_temp.legacy('evt_17485712346' || lpad(n::text, 2, '0') || '_mixbatch', 'extension_deactivated', '0.14.0')
      when 1 then pg_temp.legacy('evt_17485712346' || lpad(n::text, 2, '0') || '_mixbatch', 'paste_special_option', '0.13.2',
                    '{"option":"paste_not_in_statement","deduplication":"distinct","trigger":"context_menu_or_command"}')
      when 2 then pg_temp.modern('0193c4a2-7b1e-7c3d-9f4a-2b6c8d0e2a' || lpad(n::text, 2, '0'), 'sql_generation', '0.16.2',
                    '{"command":"copyAsInStatement","clause_type":"IN","data_type_mode":"auto","used_distinct":true,"duplicates_removed":0,"value_count_bucket":"1-10","dialect_family":"postgres","origin":"copy"}')
      when 3 then pg_temp.modern('0193c4a2-7b1e-7c3d-9f4a-2b6c8d0e2a' || lpad(n::text, 2, '0'), 'paste_special_funnel', '0.16.3',
                    '{"stage_reached":1,"completed":false,"flow_version":2,"used_distinct":false}')
      else pg_temp.legacy('evt_17485712346' || lpad(n::text, 2, '0') || '_mixbatch', 'error', '0.12.2',
                    '{"error_message":"boom","error_stack":"Error: boom","error_context":""}')
    end as row_json
    from generate_series(1, 20) n
  ) rows));

-- =============================================================================
-- 2. Invalid payloads are rejected (check_violation 23514)
-- =============================================================================
select pg_temp.expect_error('Unknown event name', jsonb_build_array(
  pg_temp.modern('0193c4a2-0000-7000-8000-000000000001', 'custom_event', '0.16.5', '{}')), '23514');

select pg_temp.expect_error('Unknown property key (sql_text) on sql_generation', jsonb_build_array(
  pg_temp.modern('0193c4a2-0000-7000-8000-000000000002', 'sql_generation', '0.16.5',
    '{"command":"copyAsInStatement","sql_text":"SELECT * FROM customers"}')), '23514');

select pg_temp.expect_error('Raw error message on a non-error event', jsonb_build_array(
  pg_temp.modern('0193c4a2-0000-7000-8000-000000000003', 'sql_generation', '0.16.5',
    '{"error_message":"leak"}')), '23514');

select pg_temp.expect_error('Unknown key on error event (error_sql)', jsonb_build_array(
  pg_temp.modern('0193c4a2-0000-7000-8000-000000000004', 'error', '0.16.5',
    '{"error_name":"Error","error_sql":"IN (1, 2)"}')), '23514');

select pg_temp.expect_error('Nested object value', jsonb_build_array(
  pg_temp.modern('0193c4a2-0000-7000-8000-000000000005', 'sql_generation', '0.16.5',
    '{"command":{"nested":true}}')), '23514');

select pg_temp.expect_error('Array value', jsonb_build_array(
  pg_temp.modern('0193c4a2-0000-7000-8000-000000000006', 'sql_generation', '0.16.5',
    '{"command":["a","b"]}')), '23514');

select pg_temp.expect_error('Properties is an array, not an object', jsonb_build_array(
  pg_temp.modern('0193c4a2-0000-7000-8000-000000000007', 'sql_generation', '0.16.5', '[1,2]')), '23514');

select pg_temp.expect_error('Wrong type: used_distinct as a string', jsonb_build_array(
  pg_temp.modern('0193c4a2-0000-7000-8000-000000000008', 'sql_generation', '0.16.5',
    '{"used_distinct":"true"}')), '23514');

select pg_temp.expect_error('String over its limit (command, 65 characters)', jsonb_build_array(
  pg_temp.modern('0193c4a2-0000-7000-8000-000000000009', 'sql_generation', '0.16.5',
    jsonb_build_object('command', repeat('x', 65)))), '23514');

select pg_temp.expect_error('Multi-byte text one character over the limit', jsonb_build_array(
  pg_temp.modern('0193c4a2-0000-7000-8000-00000000000a', 'extension_activated', '0.16.5',
    jsonb_build_object('workspace_type', repeat('😀', 33)))), '23514');

select pg_temp.expect_error('Number out of range (1e10)', jsonb_build_array(
  pg_temp.modern('0193c4a2-0000-7000-8000-00000000000b', 'sql_generation', '0.16.5',
    '{"duplicates_removed":10000000000}')), '23514');

select pg_temp.expect_error('More than 40 properties', jsonb_build_array(
  pg_temp.modern('0193c4a2-0000-7000-8000-00000000000c', 'session_command_breakdown', '0.16.5',
    (select jsonb_object_agg('cmd_command' || n, n) from generate_series(1, 41) n))), '23514');

select pg_temp.expect_error('Unknown clause counter (clause_BETWEEN)', jsonb_build_array(
  pg_temp.modern('0193c4a2-0000-7000-8000-00000000000d', 'session_clause_breakdown', '0.16.5',
    '{"clause_BETWEEN":1}')), '23514');

select pg_temp.expect_error('Context with an unknown key (hostname)', jsonb_build_array(
  pg_temp.modern('0193c4a2-0000-7000-8000-00000000000e', 'extension_activated', '0.16.5', '{}',
    '{"context":{"is_dev":false,"hostname":"laptop-01"}}')), '23514');

select pg_temp.expect_error('Context with a nested object', jsonb_build_array(
  pg_temp.modern('0193c4a2-0000-7000-8000-00000000000f', 'extension_activated', '0.16.5', '{}',
    '{"context":{"os":{"name":"linux"}}}')), '23514');

select pg_temp.expect_error('Non-empty measurements', jsonb_build_array(
  pg_temp.modern('0193c4a2-0000-7000-8000-000000000010', 'sql_generation', '0.16.5', '{}',
    '{"measurements":{"duration_ms":5}}')), '23514');

select pg_temp.expect_error('ID with a space', jsonb_build_array(
  pg_temp.modern('bad id', 'sql_generation', '0.16.5', '{}')), '23514');

select pg_temp.expect_error('ID longer than 128 characters', jsonb_build_array(
  pg_temp.modern(repeat('a', 129), 'sql_generation', '0.16.5', '{}')), '23514');

select pg_temp.expect_error('session_id longer than 128 characters', jsonb_build_array(
  pg_temp.modern('0193c4a2-0000-7000-8000-000000000011', 'sql_generation', '0.16.5', '{}',
    jsonb_build_object('session_id', repeat('a', 129)))), '23514');

select pg_temp.expect_error('user_id with a space', jsonb_build_array(
  pg_temp.modern('0193c4a2-0000-7000-8000-000000000012', 'sql_generation', '0.16.5', '{}',
    '{"user_id":"not a hash"}')), '23514');

select pg_temp.expect_error('Platform not a Node.js platform name', jsonb_build_array(
  pg_temp.modern('0193c4a2-0000-7000-8000-000000000013', 'sql_generation', '0.16.5', '{}',
    '{"platform":"Win32 <script>"}')), '23514');

select pg_temp.expect_error('extension_version with a space', jsonb_build_array(
  pg_temp.modern('0193c4a2-0000-7000-8000-000000000014', 'sql_generation', '0.16.5', '{}',
    '{"extension_version":"0.16 5"}')), '23514');

select pg_temp.expect_error('Infinite event timestamp', jsonb_build_array(
  pg_temp.modern('0193c4a2-0000-7000-8000-000000000015', 'sql_generation', '0.16.5', '{}',
    '{"timestamp":"infinity"}')), '23514');

-- One invalid row among 19 valid ones: the whole batch is rejected and nothing is stored.
select count(*) as rows_before_atomic_batch from public.extension_telemetry \gset
select pg_temp.expect_error('Batch of 20 with one invalid row is rejected atomically', (
  select jsonb_agg(case when n = 13
    then pg_temp.modern('0193c4a2-0000-7000-8000-0000000001' || lpad(n::text, 2, '0'), 'custom_event', '0.16.5', '{}')
    else pg_temp.modern('0193c4a2-0000-7000-8000-0000000001' || lpad(n::text, 2, '0'), 'paste_special_funnel', '0.16.5',
                        '{"stage_reached":1,"completed":false}')
  end order by n)
  from generate_series(1, 20) n), '23514');
select pg_temp.check('No row from the rejected batch was stored',
  (select count(*) from public.extension_telemetry) = :rows_before_atomic_batch);

select pg_temp.expect_error('Duplicate event ID', jsonb_build_array(
  pg_temp.modern('0193c4a2-7b1e-7c3d-9f4a-2b6c8d0e1f01', 'paste_special_funnel', '0.16.5',
    '{"stage_reached":1,"completed":false}')), '23505');

-- =============================================================================
-- 3. Permissions (insufficient_privilege 42501)
-- =============================================================================
select pg_temp.expect_error('anon cannot supply created_at', jsonb_build_array(
  pg_temp.modern('0193c4a2-0000-7000-8000-000000000020', 'sql_generation', '0.16.5', '{}',
    '{"created_at":"2000-01-01T00:00:00Z"}')), '42501');

select pg_temp.expect_error('anon cannot supply created_at even as null', jsonb_build_array(
  pg_temp.modern('0193c4a2-0000-7000-8000-000000000021', 'sql_generation', '0.16.5', '{}',
    '{"created_at":null}')), '42501');

select pg_temp.expect_error('anon cannot request returned rows (return=representation)', jsonb_build_array(
  pg_temp.modern('0193c4a2-0000-7000-8000-000000000022', 'sql_generation', '0.16.5', '{}')), '42501', 'anon', true);

select pg_temp.expect_error('authenticated cannot insert', jsonb_build_array(
  pg_temp.modern('0193c4a2-0000-7000-8000-000000000023', 'sql_generation', '0.16.5', '{}')), '42501', 'authenticated');

select pg_temp.expect_sql_error('anon cannot read rows', 'anon', 'select count(*) from public.extension_telemetry', '42501');
select pg_temp.expect_sql_error('anon cannot update rows', 'anon', 'update public.extension_telemetry set platform = ''x''', '42501');
select pg_temp.expect_sql_error('anon cannot delete rows', 'anon', 'delete from public.extension_telemetry', '42501');
select pg_temp.expect_sql_error('anon cannot truncate', 'anon', 'truncate public.extension_telemetry', '42501');
select pg_temp.expect_sql_error('authenticated cannot read rows', 'authenticated', 'select count(*) from public.extension_telemetry', '42501');
select pg_temp.expect_sql_error('anon cannot call validation functions directly (no schema access)', 'anon',
  'select telemetry_internal.properties_are_valid(''error'', ''{}''::jsonb)', '42501');
select pg_temp.expect_sql_error('anon cannot run the retention cleanup', 'anon',
  'select telemetry_internal.purge_expired_telemetry()', '42501');

-- =============================================================================
-- 4. Stored data: server receipt time and redaction
-- =============================================================================
select pg_temp.check('Every stored row has a server created_at from this transaction',
  (select bool_and(created_at = now()) and count(*) > 0 from public.extension_telemetry),
  (select count(*) || ' rows' from public.extension_telemetry));

select pg_temp.check('Client event time is kept separately from created_at',
  (select "timestamp" = '2025-06-01T10:00:00+10:00'::timestamptz from public.extension_telemetry where id = 'evt_1748571234567_a1b2c3d4'));

select pg_temp.check('Legacy error_message and error_stack were removed; error_context kept',
  (select properties = '{"error_context":"processSelection"}'::jsonb
   from public.extension_telemetry where id = 'evt_1748571234571_a1b2c3d8'),
  (select properties::text from public.extension_telemetry where id = 'evt_1748571234571_a1b2c3d8'));

select pg_temp.check('extension_deactivated sent alone stores the column default {}',
  (select properties = '{}'::jsonb from public.extension_telemetry where id = 'evt_1748571234573_a1b2c3da'));

select pg_temp.check('Rows missing a key in a mixed batch store NULL properties',
  (select count(*) = 4 from public.extension_telemetry where id like '%_mixbatch' and event_name = 'extension_deactivated' and properties is null));

select pg_temp.check('Mixed batch stored all 20 rows',
  (select count(*) = 20 from public.extension_telemetry where id like '%_mixbatch' or id like '0193c4a2-7b1e-7c3d-9f4a-2b6c8d0e2a%'));

-- service_role (reporting and admin) still works, but cannot set or change created_at.
select pg_temp.expect_ok('service_role can insert', jsonb_build_array(
  pg_temp.modern('0193c4a2-0000-7000-8000-000000000030', 'sql_generation', '0.16.5', '{}',
    '{"created_at":"2000-01-01T00:00:00Z"}')), 'service_role');
select pg_temp.check('service_role-supplied created_at is replaced by the server time',
  (select created_at = now() from public.extension_telemetry where id = '0193c4a2-0000-7000-8000-000000000030'));

do $$
begin
  perform set_config('role', 'service_role', true);
  update public.extension_telemetry set created_at = '2000-01-01T00:00:00Z' where id = '0193c4a2-0000-7000-8000-000000000030';
  perform set_config('role', 'none', true);
end
$$;
select pg_temp.check('An update cannot change created_at',
  (select created_at = now() from public.extension_telemetry where id = '0193c4a2-0000-7000-8000-000000000030'));

do $$
declare
  v_count bigint;
begin
  perform set_config('role', 'service_role', true);
  select count(*) into v_count from public.extension_telemetry;
  perform set_config('role', 'none', true);
  insert into results (name, passed, detail) values ('service_role can still read for reporting', v_count > 0, v_count || ' rows');
end
$$;

select pg_temp.check('RLS still enabled', (select relrowsecurity from pg_class where oid = 'public.extension_telemetry'::regclass));
select pg_temp.check('Insert-only anon policy unchanged',
  (select count(*) = 1 and bool_and(cmd = 'INSERT' and roles = '{anon}'::name[] and with_check = 'true')
   from pg_policies where tablename = 'extension_telemetry'));

-- =============================================================================
-- 5. Retention cleanup (server receipt time only)
-- =============================================================================
alter table public.extension_telemetry disable trigger extension_telemetry_server_created_at;
insert into public.extension_telemetry (id, event_name, "timestamp", created_at) values
  ('retention-13-months', 'extension_activated', now(), now() - interval '13 months'),
  ('retention-11-months', 'extension_activated', now(), now() - interval '11 months'),
  -- client clock in the distant past, but received recently: must be kept
  ('retention-old-client-clock', 'extension_activated', '2001-01-01T00:00:00Z', now() - interval '1 day');
alter table public.extension_telemetry enable trigger extension_telemetry_server_created_at;

-- Execute the cleanup in its own statement so the assertions see the deletion.
create temp table retention_test_result as
select telemetry_internal.purge_expired_telemetry() as deleted_count;

select pg_temp.check('Retention cleanup deletes only rows received more than 12 months ago',
  (select deleted_count from retention_test_result) = 1
  and not exists (select 1 from public.extension_telemetry where id = 'retention-13-months')
  and exists (select 1 from public.extension_telemetry where id = 'retention-11-months')
  and exists (select 1 from public.extension_telemetry where id = 'retention-old-client-clock'));

do $$
begin
  perform telemetry_internal.purge_expired_telemetry(interval '6 months');
  insert into results (name, passed, detail) values ('Retention shorter than 12 months is refused', false, 'no error raised');
exception when others then
  insert into results (name, passed, detail) values ('Retention shorter than 12 months is refused', sqlerrm like 'Retention % is shorter%', sqlerrm);
end
$$;

-- =============================================================================
-- Report
-- =============================================================================
\echo
\echo '=== Test results ==='
\pset tuples_only off
\pset format aligned
select n, case when passed then 'PASS' else 'FAIL' end as result, name, detail from results order by n;

select count(*) filter (where passed) as passed, count(*) filter (where not passed) as failed from results \gset
\echo 'passed:' :passed ' failed:' :failed

do $$
begin
  if exists (select 1 from results where not passed) then
    raise exception '% test(s) failed', (select count(*) from results where not passed);
  end if;
end
$$;

rollback;
