# Telemetry database runbook

The extension sends events to `public.extension_telemetry`. SQL in this directory runs separately from the [extension release](../docs/RELEASING.md). CI and Marketplace installs never run these scripts.

## Production record

| Applied (UTC) | Migration | Effect |
|---|---|---|
| 14 Dec 2026 | [1 · Permissions](migrations/20261214120000_telemetry_permissions.sql) | Restricts anonymous inserts to 11 client columns. The server sets and protects `created_at`. |
| 15 Dec 2026 | [2 · Validation](migrations/20261214120100_telemetry_validation.sql) | Strips legacy error text before checking event names, field sizes, types and allowed properties. |

Both migrations were applied manually in the Supabase SQL Editor. The review notices in their headers predate deployment. Keep applied files unchanged and add new timestamped migrations for future changes.

The operator reported 15/15 post-migration checks passing. On 16 Dec, the 24-hour API check returned 14 telemetry POSTs, all HTTP 201. The row check found v0.13.2 and v0.16.4 traffic and no raw error fields. These observations cover those clients and that window only.

**Before using automated deployment**, reconcile the manually applied versions with Supabase migration history. The migration history table was reported missing. Do not replay these files on production or use a blind database push. Both scripts assume the original table, grants and policy exist. A production baseline for a fresh installation is still outstanding. The fixtures under `tests/` are for isolated testing only.

## Verify production without changing data

1. Run [post_migration.sql](checks/post_migration.sql) in the SQL Editor. Expect every check to pass. RLS should allow only anonymous inserts, with no anonymous read access. All 11 checks use `NOT VALID`, so PostgreSQL enforces them on inserts and updates without scanning historical rows.
2. Check arrivals in the SQL Editor. For a new rollout, replace the rolling window with the recorded deployment time.

```sql
select extension_version, count(*) as events_received, max(created_at) as last_received,
       count(*) filter (where properties ?| array['error_message','error_stack']) as raw_error_rows
from public.extension_telemetry
where created_at >= now() - interval '24 hours'
group by extension_version;
```

3. In Supabase Explorer, choose **Run SQL → Logs** and the same time window. Compare requests separately from event counts because requests can contain batches.

```sql
select log_attributes['response.status_code'] as status, count() as requests
from logs
where source = 'edge_logs'
  and log_attributes['request.path'] = '/rest/v1/extension_telemetry'
  and log_attributes['request.method'] = 'POST'
group by status
```

Expect 201 for successful inserts. Investigate permission errors (`42501`), constraint failures (`23514`) and repeated requests a minute apart. Versions through 0.15.0 can retry rejected batches every minute and open the output panel. A single bad event rejects the whole batch. Check for real traffic before concluding a rollout is healthy.

## Test changes before deployment

- Compare the [client contract](../src/telemetry/schema-contract.ts) and released payloads against the SQL. With permission, run the [aggregate inventory](checks/payload_inventory_aggregate.sql). Treat returned keys as untrusted. Record coverage or mismatch counts only.
- From the repository root, run `bash supabase/tests/run.sh --local-cluster` with PostgreSQL 17 tools on PATH as a non-root user. This exercises synthetic payloads, permissions, retention, rollback and reapplication. Without the flag the harness drops and recreates its named local test database.
- On an **empty, disposable staging project**, run the [staging fixture](tests/staging_baseline.sql), then [baseline checks](checks/pre_migration_metadata.sql). Those checks describe the original schema and should fail on a hardened database. Apply migrations 1 and 2 in order, then check the resulting schema.
- After `npm ci`, make the `v0.15.0` tag available. Run `node supabase/tests/staging_api_check.mjs --build-only` offline. For real staging requests set `STAGING_URL` and `STAGING_ANON_KEY` in the environment and rerun without the flag. Use [staging_verify.sql](tests/staging_verify.sql) with the printed run ID. Never commit credentials or raw telemetry.

The December 2026 baseline passed 68 local checks before and after rollback and reapplication. Staging passed 8 API checks and 6 stored-data checks, including the legacy collector retry test. Repeat these tests for new schema changes.

## Rollback

Identify the failing change and review the impact first. Reverse only applied changes, newest first. If retention is scheduled, stop the job before [removing retention](maintenance/telemetry_retention_rollback.sql). Then use the [validation rollback](rollback/20261214120100_telemetry_validation_rollback.sql) before the [permissions rollback](rollback/20261214120000_telemetry_permissions_rollback.sql).

Reverting validation removes legacy redaction. Reverting permissions restores client control of receipt time. Prefer a forward fix if either would compromise privacy. After undoing only migration 2, the redaction and constraint checks should fail. After undoing both, use the baseline checks. Schema rollback cannot recover deleted or redacted data.

## Pending maintenance

These steps require separate decisions. No scheduled deletion was confirmed at rollout.

- Review [retention dry-run counts](maintenance/telemetry_retention_dry_run.sql) and backup coverage before deletion. Receipt times before migration 1 were client-writable. Investigate unexpected dates first.
- The [retention function](maintenance/telemetry_retention.sql) proposes a 12-month minimum. Installing it alone deletes nothing. The [Cron example](maintenance/telemetry_retention_schedule.sql) would run daily at 03:17 UTC. Confirm successful execution before changing the [privacy statement](../docs/PrivacyStatement.md).
- Review the count in [historical error cleanup](maintenance/redact_historical_error_details.sql) before approving its UPDATE. Separately assess historical violations before validating existing rows.
- Monitor insert volume and errors. No database rate limit was installed. Test legacy retries before adding throttling.
