-- =============================================================================
-- Retention dry run (aggregate, read-only)
-- Shows what a 12-month cleanup would delete, without deleting anything.
-- Returns counts and date bounds only. Run and review before any deletion.
-- =============================================================================
select
  now() - interval '12 months'                                    as cutoff,
  count(*)                                                         as total_rows,
  count(*) filter (where created_at < now() - interval '12 months') as rows_to_delete,
  count(*) filter (where created_at is null)                       as rows_without_created_at,
  min(created_at)                                                  as oldest_created_at,
  max(created_at)                                                  as newest_created_at,
  count(*) filter (where created_at > now() + interval '1 day')    as rows_with_future_created_at
from public.extension_telemetry;

-- Monthly distribution of what would be deleted (counts only).
select date_trunc('month', created_at) as month, count(*) as rows_to_delete
from public.extension_telemetry
where created_at < now() - interval '12 months'
group by 1
order by 1;
