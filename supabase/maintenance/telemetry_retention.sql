-- =============================================================================
-- Telemetry retention: 12 months from server receipt time (created_at)
-- STATUS: FOR REVIEW. Separate approval required. Requires migration 1
-- (server-managed created_at). Installing this script deletes nothing:
-- it adds an index and a cleanup function. Rows are deleted only when the
-- function is called, manually or by a schedule (telemetry_retention_schedule.sql).
-- Rollback: telemetry_retention_rollback.sql
-- =============================================================================

begin;

set local lock_timeout = '5s';

-- Supports the cleanup's range scan. The table is small (about 6 MB), so a
-- plain CREATE INDEX completes quickly. On a large table, use
-- CREATE INDEX CONCURRENTLY outside a transaction instead.
create index if not exists idx_telemetry_created_at
  on public.extension_telemetry (created_at);

create or replace function telemetry_internal.purge_expired_telemetry(
  p_retention interval default interval '12 months',
  p_batch_size integer default 5000,
  p_max_batches integer default 200
)
returns bigint
language plpgsql
set search_path = ''
as $$
declare
  -- Fixed cutoff for the whole run, based on the database clock.
  v_cutoff timestamptz := pg_catalog.now() - p_retention;
  v_batch bigint;
  v_total bigint := 0;
  v_batches integer := 0;
begin
  if p_retention < interval '12 months' then
    raise exception 'Retention % is shorter than the approved 12 months.', p_retention;
  end if;

  if p_batch_size < 1 or p_batch_size > 50000 or p_max_batches < 1 then
    raise exception 'Invalid batch settings.';
  end if;

  loop
    delete from public.extension_telemetry
    where ctid in (
      select ctid
      from public.extension_telemetry
      where created_at < v_cutoff          -- server receipt time only; NULLs are never deleted
      limit p_batch_size
    );
    get diagnostics v_batch = row_count;
    v_total := v_total + v_batch;
    v_batches := v_batches + 1;
    exit when v_batch < p_batch_size or v_batches >= p_max_batches;
  end loop;

  -- Counts only: no row content is logged.
  raise log 'telemetry retention: deleted % row(s) older than % in % batch(es)', v_total, v_cutoff, v_batches;
  return v_total;
end;
$$;

revoke all on function telemetry_internal.purge_expired_telemetry(interval, integer, integer) from public, anon, authenticated;
comment on function telemetry_internal.purge_expired_telemetry(interval, integer, integer) is
  'Deletes telemetry rows whose server receipt time (created_at) is older than the retention period (minimum 12 months). Not callable by API roles.';

commit;
