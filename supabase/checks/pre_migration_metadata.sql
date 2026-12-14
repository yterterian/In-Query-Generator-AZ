-- =============================================================================
-- Pre-migration compatibility check (metadata only, read-only)
-- Reads system catalogs only. Reads no telemetry rows.
-- Run in production before applying either migration. Every row must be ok = true.
-- If any row is false, STOP: production has drifted from the reviewed baseline.
-- =============================================================================
with t as (
  select 'public.extension_telemetry'::regclass as rel
),
expected_columns(column_name, data_type, max_length, is_nullable) as (
  values
    ('id', 'text', null::integer, 'NO'),
    ('event_name', 'character varying', 50, 'NO'),
    ('timestamp', 'timestamp with time zone', null, 'NO'),
    ('session_id', 'text', null, 'YES'),
    ('user_id', 'character varying', 64, 'YES'),
    ('extension_version', 'character varying', 20, 'YES'),
    ('vscode_version', 'character varying', 30, 'YES'),
    ('platform', 'character varying', 20, 'YES'),
    ('properties', 'jsonb', null, 'YES'),
    ('measurements', 'jsonb', null, 'YES'),
    ('context', 'jsonb', null, 'YES'),
    ('created_at', 'timestamp with time zone', null, 'YES')
),
actual_columns as (
  select column_name::text, data_type::text, character_maximum_length::integer as max_length, is_nullable::text
  from information_schema.columns
  where table_schema = 'public' and table_name = 'extension_telemetry'
),
checks(check_name, ok, detail) as (
  select 'server is PostgreSQL 15 or later',
         current_setting('server_version_num')::integer >= 150000,
         current_setting('server_version')
  union all
  select 'columns match the reviewed baseline',
         not exists (select * from expected_columns except select * from actual_columns)
           and not exists (select * from actual_columns except select * from expected_columns),
         (select count(*)::text || ' columns' from actual_columns)
  union all
  select 'RLS enabled', c.relrowsecurity, null from pg_class c, t where c.oid = t.rel
  union all
  select 'exactly one RLS policy: INSERT for anon',
         (select count(*) = 1 and bool_and(cmd = 'INSERT' and roles = '{anon}'::name[]
                                           and permissive = 'PERMISSIVE' and with_check = 'true')
          from pg_policies where schemaname = 'public' and tablename = 'extension_telemetry'),
         (select string_agg(policyname || ' ' || cmd || ' ' || roles::text, '; ')
          from pg_policies where schemaname = 'public' and tablename = 'extension_telemetry')
  union all
  select 'anon has INSERT only',
         has_table_privilege('anon', t.rel, 'INSERT')
           and not has_any_column_privilege('anon', t.rel, 'SELECT,UPDATE,REFERENCES')
           and not has_table_privilege('anon', t.rel, 'DELETE')
           and not has_table_privilege('anon', t.rel, 'TRUNCATE'),
         null
  from t
  union all
  select 'authenticated has no access',
         not has_any_column_privilege('authenticated', t.rel, 'SELECT,INSERT,UPDATE,REFERENCES')
           and not has_table_privilege('authenticated', t.rel, 'DELETE,TRUNCATE,TRIGGER'),
         null
  from t
  union all
  select 'no user triggers yet',
         not exists (select 1 from pg_trigger where tgrelid = t.rel and not tgisinternal),
         null
  from t
  union all
  select 'no CHECK constraints yet',
         not exists (select 1 from pg_constraint where conrelid = t.rel and contype = 'c'),
         null
  from t
  union all
  select 'schema telemetry_internal does not exist yet',
         not exists (select 1 from pg_namespace where nspname = 'telemetry_internal'),
         null
  union all
  select 'created_at default is now()',
         (select pg_get_expr(d.adbin, d.adrelid) from pg_attrdef d
          join pg_attribute a on a.attrelid = d.adrelid and a.attnum = d.adnum
          where d.adrelid = t.rel and a.attname = 'created_at') = 'now()',
         null
  from t
)
select check_name, ok, detail from checks;
