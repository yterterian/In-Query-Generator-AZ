-- =============================================================================
-- Post-migration verification (metadata only, read-only)
-- Reads system catalogs only. Every row must be ok = true.
-- Optional live check at the end runs inside a transaction that is always
-- rolled back, so no row is ever stored.
-- =============================================================================
with t as (
  select 'public.extension_telemetry'::regclass as rel
),
client_columns(column_name) as (
  values ('id'), ('event_name'), ('timestamp'), ('session_id'), ('user_id'), ('extension_version'),
         ('vscode_version'), ('platform'), ('properties'), ('measurements'), ('context')
),
expected_constraints(conname) as (
  values ('extension_telemetry_event_name_known'), ('extension_telemetry_id_format'),
         ('extension_telemetry_session_id_format'), ('extension_telemetry_user_id_format'),
         ('extension_telemetry_extension_version_format'), ('extension_telemetry_vscode_version_format'),
         ('extension_telemetry_platform_format'), ('extension_telemetry_timestamp_finite'),
         ('extension_telemetry_properties_valid'), ('extension_telemetry_context_valid'),
         ('extension_telemetry_measurements_valid')
),
checks(check_name, ok, detail) as (
  select 'RLS still enabled', c.relrowsecurity, null from pg_class c, t where c.oid = t.rel
  union all
  select 'RLS policies unchanged (one INSERT policy for anon)',
         (select count(*) = 1 and bool_and(cmd = 'INSERT' and roles = '{anon}'::name[])
          from pg_policies where schemaname = 'public' and tablename = 'extension_telemetry'),
         null
  union all
  select 'anon has no table-level INSERT',
         not exists (
           select 1 from information_schema.role_table_grants
           where table_schema = 'public' and table_name = 'extension_telemetry'
             and grantee = 'anon' and privilege_type = 'INSERT'
         ),
         null
  union all
  select 'anon can INSERT every client column',
         (select bool_and(has_column_privilege('anon', t.rel, column_name, 'INSERT')) from client_columns, t),
         null
  union all
  select 'anon cannot INSERT or UPDATE created_at',
         not has_column_privilege('anon', t.rel, 'created_at', 'INSERT')
           and not has_column_privilege('anon', t.rel, 'created_at', 'UPDATE'),
         null
  from t
  union all
  select 'anon cannot SELECT, UPDATE, DELETE or TRUNCATE',
         not has_table_privilege('anon', t.rel, 'SELECT')
           and not has_any_column_privilege('anon', t.rel, 'SELECT')
           and not has_table_privilege('anon', t.rel, 'UPDATE')
           and not has_any_column_privilege('anon', t.rel, 'UPDATE')
           and not has_table_privilege('anon', t.rel, 'DELETE')
           and not has_table_privilege('anon', t.rel, 'TRUNCATE'),
         null
  from t
  union all
  select 'authenticated has no access',
         not has_table_privilege('authenticated', t.rel, 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE')
           and not has_any_column_privilege('authenticated', t.rel, 'SELECT,INSERT,UPDATE'),
         null
  from t
  union all
  -- Looked up by OID so a missing schema gives ok = false instead of ERROR 3F000.
  select 'schema telemetry_internal exists (migration 1 applied)',
         exists (select 1 from pg_namespace where nspname = 'telemetry_internal'),
         case when not exists (select 1 from pg_namespace where nspname = 'telemetry_internal')
              then 'missing: apply migrations 1 and 2 before this check' end
  union all
  select 'API roles have no USAGE on telemetry_internal',
         coalesce((select not has_schema_privilege('anon', n.oid, 'USAGE')
                            and not has_schema_privilege('authenticated', n.oid, 'USAGE')
                   from pg_namespace n where n.nspname = 'telemetry_internal'), false),
         null
  union all
  select 'created_at trigger present and enabled',
         exists (select 1 from pg_trigger where tgrelid = t.rel and tgname = 'extension_telemetry_server_created_at' and tgenabled = 'O'),
         null
  from t
  union all
  select 'legacy error redaction trigger present and enabled',
         exists (select 1 from pg_trigger where tgrelid = t.rel and tgname = 'extension_telemetry_redact_legacy_error_details' and tgenabled = 'O'),
         null
  from t
  union all
  select 'all 11 validation constraints present',
         (select count(*) = 11 from pg_constraint c join expected_constraints e using (conname) where c.conrelid = t.rel and c.contype = 'c'),
         (select string_agg(conname || case when convalidated then ' (validated)' else ' (not valid: new rows only)' end, ', ')
          from pg_constraint where conrelid = t.rel and contype = 'c')
  from t
  union all
  select 'created_at default is now()',
         (select pg_get_expr(d.adbin, d.adrelid) from pg_attrdef d
          join pg_attribute a on a.attrelid = d.adrelid and a.attnum = d.adnum
          where d.adrelid = t.rel and a.attname = 'created_at') = 'now()',
         (select case when a.attnotnull then 'NOT NULL' else 'nullable (historical NULLs exist)' end
          from pg_attribute a where a.attrelid = t.rel and a.attname = 'created_at')
  from t
  union all
  select 'telemetry_internal functions pin search_path',
         not exists (
           select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace
           where n.nspname = 'telemetry_internal'
             and not coalesce(p.proconfig @> array['search_path=""'], false)
         ),
         null
  union all
  select 'anon cannot execute the retention function (if installed)',
         not exists (
           select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace
           where n.nspname = 'telemetry_internal' and p.proname = 'purge_expired_telemetry'
             and has_function_privilege('anon', p.oid, 'EXECUTE')
         ),
         null
)
select check_name, ok, detail from checks;

-- -----------------------------------------------------------------------------
-- Optional live check (writes nothing: the transaction is always rolled back).
-- Uncomment to run manually in the SQL editor after the metadata checks pass.
-- -----------------------------------------------------------------------------
-- begin;
-- set local role anon;
-- insert into public.extension_telemetry (id, event_name, "timestamp", session_id, user_id,
--   extension_version, vscode_version, platform, properties, context)
-- values ('verify-0000-0000', 'sql_generation', now(), 'verify', null, '0.16.5', '1.127.0', 'linux',
--   '{"command":"pasteAsInStatementDirect","clause_type":"IN","used_distinct":true}', '{"is_dev":true}');
-- -- expected: INSERT 0 1
-- insert into public.extension_telemetry (id, event_name, "timestamp", created_at)
-- values ('verify-0000-0001', 'sql_generation', now(), now());
-- -- expected: ERROR 42501 permission denied (created_at)
-- rollback;
