-- =============================================================================
-- Staging verification of rows stored by staging_api_check.mjs.
-- Run in the STAGING project's SQL editor (never production) after the script.
-- Replace the run ID below with the one the script printed. Every row must be ok.
-- =============================================================================
with params as (
  select 'REPLACE_WITH_RUN_ID'::text as run_id
),
run_rows as (
  select t.* from public.extension_telemetry t, params p where t.session_id = p.run_id
),
checks(check_name, ok, detail) as (
  select 'v0.15.0 collector stored all 5 legacy events',
         (select count(*) = 5 from run_rows where extension_version = '0.15.0'),
         (select string_agg(event_name, ', ' order by event_name) from run_rows where extension_version = '0.15.0')
  union all
  select 'legacy error stored without error_message or error_stack',
         (select count(*) = 1 and bool_and(properties = '{"error_context": "processSelection"}'::jsonb)
          from run_rows where extension_version = '0.15.0' and event_name = 'error'),
         (select properties::text from run_rows where extension_version = '0.15.0' and event_name = 'error')
  union all
  select 'legacy rows kept their legacy context and evt_ IDs',
         (select bool_and(id like 'evt\_%' and context ? 'sydney_offset') from run_rows where extension_version = '0.15.0'),
         null
  union all
  select '0.16.5 mixed batch stored all 20 rows',
         (select count(*) = 20 from run_rows where extension_version = '0.16.5'),
         (select count(*)::text from run_rows where extension_version = '0.16.5')
  union all
  select 'no rejected row was stored (created_at, returning, unknown event)',
         not exists (select 1 from run_rows where event_name = 'custom_event' or created_at < now() - interval '1 day'),
         null
  union all
  select 'every created_at is the server receipt time',
         (select bool_and(created_at between now() - interval '2 hours' and now()) from run_rows),
         (select min(created_at)::text || ' .. ' || max(created_at)::text from run_rows)
)
select check_name, ok, detail from checks;
