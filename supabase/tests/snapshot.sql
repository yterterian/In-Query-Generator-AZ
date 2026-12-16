-- Records a metadata snapshot of public.extension_telemetry under a phase label.
-- Usage: psql -v phase=baseline -f snapshot.sql
create schema if not exists test_meta;
create table if not exists test_meta.snapshot (phase text not null, item text not null);
delete from test_meta.snapshot where phase = :'phase';

insert into test_meta.snapshot (phase, item)
select :'phase', item from (
  select 'column ' || a.attname || ' ' || format_type(a.atttypid, a.atttypmod)
         || case when a.attnotnull then ' not null' else '' end
         || coalesce(' default ' || pg_get_expr(d.adbin, d.adrelid), '')
         || coalesce(' comment ' || col_description(a.attrelid, a.attnum), '') as item
  from pg_attribute a
  left join pg_attrdef d on d.adrelid = a.attrelid and d.adnum = a.attnum
  where a.attrelid = 'public.extension_telemetry'::regclass and a.attnum > 0 and not a.attisdropped
  union all
  select 'constraint ' || conname || ' ' || pg_get_constraintdef(oid) || ' validated=' || convalidated
  from pg_constraint where conrelid = 'public.extension_telemetry'::regclass
  union all
  select 'trigger ' || tgname from pg_trigger where tgrelid = 'public.extension_telemetry'::regclass and not tgisinternal
  union all
  select 'index ' || indexdef from pg_indexes where schemaname = 'public' and tablename = 'extension_telemetry'
  union all
  select 'policy ' || policyname || ' ' || cmd || ' ' || roles::text || ' ' || coalesce(qual, '-') || ' ' || coalesce(with_check, '-')
  from pg_policies where schemaname = 'public' and tablename = 'extension_telemetry'
  union all
  select 'rls ' || relrowsecurity || ' force ' || relforcerowsecurity from pg_class where oid = 'public.extension_telemetry'::regclass
  union all
  select 'table_grant ' || grantee || ' ' || privilege_type
  from information_schema.role_table_grants
  where table_schema = 'public' and table_name = 'extension_telemetry' and grantee in ('anon', 'authenticated', 'service_role', 'PUBLIC')
  union all
  select 'column_acl ' || a.attname || ' ' || a.attacl::text
  from pg_attribute a
  where a.attrelid = 'public.extension_telemetry'::regclass and a.attnum > 0 and a.attacl is not null
  union all
  select 'schema telemetry_internal exists' where exists (select 1 from pg_namespace where nspname = 'telemetry_internal')
) s;
