-- =============================================================================
-- Payload inventory (aggregate, read-only)
-- APPROVAL REQUIRED before running in production: it reads table data, but
-- returns only key names, JSON types, counts and lengths. It never returns a
-- value, an ID, a user or session identifier, or a single row.
--
-- Purpose: confirm that every property key and type already stored by released
-- versions is covered by telemetry_internal.property_is_allowed(). Any
-- (event, key, type) combination listed here but missing from the allowlist
-- would be rejected for new rows after migration 2. error_message and
-- error_stack on 'error' are expected: the migration strips them on insert.
--
-- Handling: property keys are client-controlled JSON. Treat the output as
-- untrusted and keep it out of PRs, issues, chat and logs. Record only the
-- outcome (fully covered, or the number of uncovered combinations).
-- =============================================================================
select
  t.event_name,
  t.extension_version,
  item.key as property_key,
  jsonb_typeof(item.value) as json_type,
  count(*) as row_count,
  max(char_length(item.value #>> '{}')) as max_text_length
from public.extension_telemetry t
cross join lateral jsonb_each(
  case when jsonb_typeof(t.properties) = 'object' then t.properties else '{}'::jsonb end
) as item(key, value)
group by 1, 2, 3, 4
order by 1, 3, 2;

-- Events, context keys and identifier shapes (aggregate).
select
  'event_name' as dimension, event_name as value_or_key, count(*) as row_count
from public.extension_telemetry group by 2
union all
select 'context_key', item.key || ':' || jsonb_typeof(item.value), count(*)
from public.extension_telemetry t
cross join lateral jsonb_each(case when jsonb_typeof(t.context) = 'object' then t.context else '{}'::jsonb end) as item(key, value)
group by 2
union all
select 'measurements', case when measurements is null then 'null' when measurements = '{}'::jsonb then 'empty' else 'non-empty' end, count(*)
from public.extension_telemetry group by 2
union all
select 'id_shape', case when id ~ '^[A-Za-z0-9_-]{1,128}$' then 'accepted' else 'rejected' end, count(*)
from public.extension_telemetry group by 2
union all
select 'platform', coalesce(platform, '(null)'), count(*)
from public.extension_telemetry group by 2
order by 1, 2;
