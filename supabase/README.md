# Telemetry database hardening (for review)

**Status: proposal. Nothing here has been applied to the live database.** Separate from extension release PR #47.

Target: `public.extension_telemetry` in Supabase project `yomxzbdletcfnjsrlnsk` (PostgreSQL 17). About 5.8 MB of data, received since 30 May 2025.

## Summary

| Area | Change | Where |
|---|---|---|
| Permissions | `anon` may insert only the 11 client columns; `created_at` is server-set and immutable; RLS and the insert-only policy are unchanged | [migration 1](migrations/20261214120000_telemetry_permissions.sql) |
| Validation | Known event names; per-event property allowlist with types and sizes; bounded IDs, versions, platform, context and measurements; legacy error text removed on insert | [migration 2](migrations/20261214120100_telemetry_validation.sql) |
| Retention | 12 months from server receipt time; cleanup function and schedule proposal; nothing deleted on install | [maintenance/](maintenance/) |
| Rate limiting | Options and costs; recommendation: monitor, don't build yet | [below](#rate-limiting) |
| Safety | Pre-checks, rollbacks, post-checks, synthetic tests | [checks/](checks/), [rollback/](rollback/), [tests/](tests/) |

No existing row is changed or deleted by either migration. No database extension is enabled.

## Compatibility with released extension versions

Every Supabase-enabled release (0.12.1 to 0.16.5) must keep working. The allowlist in migration 2 was built from every telemetry call in this repository's history, and [tests.sql](tests/tests.sql) has a synthetic payload for each released shape.

This matters more than usual because of how older clients handle errors:

| Versions | On a rejected insert | Consequence of a wrongly rejected event |
|---|---|---|
| 0.12.1 to 0.15.0 | Requeues the whole batch, retries every minute while VS Code is open, and shows the extension's output panel on every failure | Repeated panel pop-ups for the user, a request every minute, and the batch's other events never arrive |
| 0.16.0 to 0.16.5 | 4xx is treated as permanent: the batch is dropped and logged to the output channel | Up to 20 events lost per rejected batch, silently |

So the migration **normalises rather than rejects** legacy data where it can:

- **Legacy error details.** Versions up to 0.15.0 sent `error_message` and `error_stack`, which can contain local file paths and user names. A trigger removes those two keys from new `error` rows before validation. Rejecting them instead (as the draft plan in `docs/plans` proposes) would put every 0.12.1 to 0.15.0 installation that hits an error into the retry loop above. Removing them also brings stored data in line with the privacy statement, which lists only error names, codes and a context label.
- **Legacy shapes stay valid:** `evt_…` IDs, 24-character base64 user IDs, `+10:00` timestamps, the flattened `session_sql_utilization` with JSON-string `by_command`/`by_clause_type`, `paste_special_option`, `extension_deactivated` without properties, the `{os, trigger, editor, sydney_offset}` context, and `vscode_version = 'AzureDataStudio'`.
- **Missing keys.** supabase-js sends keys missing from some rows of a batch as SQL `NULL`. Every column the clients use accepts `NULL` where a released version can omit it.

### Impact on existing installations

- **No client change is needed.** Wire format, endpoint and key are unchanged.
- **0.12.1 to 0.15.0:** inserts keep succeeding. Error events are stored without message and stack.
- **0.16.x:** no visible change.
- **`created_at`:** no released client sends it, so revoking client access to it affects none of them.
- **Per-insert overhead:** a few immutable function calls per row (at most 20 rows per request). Negligible at current volume.
- **Future releases:** a client that adds an event name or property must ship *after* the allowlist in `property_is_allowed()` is updated. Otherwise 0.16+ clients drop that batch. Add a release-checklist item.

### Remaining compatibility risk

The inventory comes from source history, not from stored data. Before applying migration 2, run [payload_inventory_aggregate.sql](checks/payload_inventory_aggregate.sql) **with approval**. It reads the table but returns only key names, JSON types, counts and lengths. Every `(event, key, type)` it lists, apart from the two redacted error keys, must be covered by the allowlist.

Property keys are client-controlled JSON, so treat the inventory output as untrusted and keep it out of PRs, issues, chat and logs. Record only the outcome: whether every combination is covered, or how many are not.

### Data API verification on staging

The local tests reproduce the Data API insert at the SQL level. Before production, apply both migrations in order to a staging project (a Supabase branch or a separate project, never production) and check through the real Data API with the extension's client library:

1. A 0.15.0-style batch that includes an `error` event with `error_message` and a long `error_stack` returns success. The stored row keeps only the allowed fields.
2. Sending `created_at` (including `null`) fails with a permission error, and an insert that asks for returned rows (`.insert(...).select()`) fails.
3. A 0.16.5 mixed batch of 20 succeeds.
4. **An older client stays quiet.** Point a 0.15.0 build at staging (or replay its exact request), trigger an error event, and confirm over several flush intervals that no retry loop starts and the output panel never opens.

These are scripted. They need an empty staging project, never production:

1. In the staging SQL editor, run [tests/staging_baseline.sql](tests/staging_baseline.sql). It refuses to run if the table already exists. Run [checks/pre_migration_metadata.sql](checks/pre_migration_metadata.sql) to confirm the replica matches production (all `ok`), then migrations 1 and 2 in order, then [checks/post_migration.sql](checks/post_migration.sql); every row must be `ok`.
2. Run the API checks with the staging URL and its anon or publishable key (the production project ref is refused):

   ```bash
   STAGING_URL=https://<staging-ref>.supabase.co STAGING_ANON_KEY=<key> node supabase/tests/staging_api_check.mjs
   ```

   - Check 4 runs the **real v0.15.0 collector**, taken from git tag `v0.15.0` and bundled with a stub `vscode` module.
   - It sends a legacy batch that includes an error with message and stack, then runs three flush cycles.
   - It passes only if the collector never calls the output panel's `show()` and leaves nothing queued for retry.
   - The other checks use the current client library.
3. Run [tests/staging_verify.sql](tests/staging_verify.sql) in the staging SQL editor with the run ID the script prints. It confirms the legacy error row holds only `error_context`, all 20 modern rows were stored, nothing rejected was stored, and every `created_at` is the server time.

`node supabase/tests/staging_api_check.mjs --build-only` checks the legacy collector bundle without any network access.

**Staging result (15 December 2026): passed** on a temporary Supabase project (PostgreSQL 17.12, us-east-2), using the legacy anon key that released clients ship with:

- Baseline replica: pre-migration checks all `ok`. Both migrations applied; post-migration checks all `ok` (15 of 15). Security advisor: no findings.
- API checks: 8 of 8 passed. The real v0.15.0 collector's legacy batch was accepted, the output panel was never shown and nothing was left queued across three flushes. A 0.16.5 batch of 20 returned 201. `created_at` (also `null`), `return=representation` and anon reads were refused with 42501, and an unknown event with 23514.
- Stored rows: 6 of 6 checks `ok`. The legacy error row holds only `error_context`; `created_at` is the server time.
- Rollback of both migrations on Supabase restored the baseline grants, defaults and triggers, with the stored rows kept.

## Database permissions after migration 1

| Role | Before | After |
|---|---|---|
| `anon` | INSERT (all 12 columns, table-level) | INSERT on 11 client columns only; no SELECT, UPDATE, DELETE, TRUNCATE; no access to `telemetry_internal` |
| `authenticated` | none | none (explicitly revoked) |
| `service_role` | all | all, but `created_at` is still set by the server on insert and cannot be updated |

- **`created_at`** is the server receipt time: `default now()`, forced by a `BEFORE INSERT` trigger, and kept unchanged by a `BEFORE UPDATE` trigger. It becomes `NOT NULL` if no historical row is NULL; otherwise the migration leaves it nullable and raises a notice.
- **Client event time** stays in `timestamp`. It is untrusted and never used for retention.
- **Helper functions** live in schema `telemetry_internal`. It is not exposed through the Data API, the API roles have no `USAGE` on it, and each function pins `search_path = ''`. Two functions run as their owner: `properties_are_valid` (`SECURITY DEFINER`, so the CHECK constraint can call the private helper; it reads no tables) and the trigger functions.

## Validation rules (migration 2)

All constraints are added **`NOT VALID`**: they apply to new rows only, so historical rows are never checked or blocked.

| Field | Rule |
|---|---|
| `event_name` | One of the 9 events any released version sends |
| `id` | 1 to 128 characters of `[A-Za-z0-9_-]` (UUIDs and legacy `evt_…`) |
| `session_id` | NULL or up to 128 characters of `[A-Za-z0-9._:-]` (empty allowed: legacy fallback) |
| `user_id` | NULL or 1 to 64 characters of `[A-Za-z0-9+/=_-]` (SHA-256 hex and legacy base64) |
| `extension_version`, `vscode_version`, `platform` | Version-like or Node.js platform-name characters, within the existing column lengths |
| `timestamp` | Finite. No range check: a client with a wrong clock must not be rejected |
| `properties` | NULL or an object of at most 40 keys and 4 KB; each key allowed for that event; scalar values of the expected type; strings within per-key limits (6 to 1,024 characters); numbers within ±1e9 |
| `context` | NULL or an object of at most 1 KB with keys `os`, `trigger`, `editor`, `sydney_offset` (strings of 64 characters or fewer) or `is_dev` (boolean) |
| `measurements` | NULL or `{}`. No released version sends any |

Validating existing rows (`VALIDATE CONSTRAINT`) is a separate decision. It would fail while historical legacy error rows still hold `error_message`/`error_stack`; see [redact_historical_error_details.sql](maintenance/redact_historical_error_details.sql), which needs its own approval because it updates production rows.

## Retention

**Proposal: delete rows 12 months after server receipt (`created_at`), daily.**

- [telemetry_retention.sql](maintenance/telemetry_retention.sql) adds an index on `created_at` and the function `telemetry_internal.purge_expired_telemetry()`. Installing it deletes nothing. The function:
  - uses a fixed cutoff from the database clock;
  - deletes in batches (5,000 rows, at most 200 batches per run);
  - never deletes rows with NULL `created_at`;
  - refuses retention shorter than 12 months;
  - logs counts only;
  - cannot be called by the API roles.
- [telemetry_retention_dry_run.sql](maintenance/telemetry_retention_dry_run.sql) shows counts and date bounds only.
- **First run:** data goes back to 30 May 2025, so the first run would delete everything received more than 12 months earlier. Approve the dry-run counts and confirm backup or point-in-time-recovery coverage first.
- **Historical trust:** before migration 1, `created_at` was client-writable, though no released client wrote it. The dry run reports NULL and future-dated values for review.

### Scheduling options

| Option | Setup | Cost | Notes |
|---|---|---|---|
| **Supabase Cron (pg_cron)**, recommended | Enable the Cron integration, one `cron.schedule` call ([script](maintenance/telemetry_retention_schedule.sql)) | No extra charge | Runs inside the database, no credentials leave it; run history in `cron.job_run_details`. Requires approval to enable the extension |
| GitHub Actions scheduled workflow | Workflow plus a database connection string stored as a repository secret | Free at this volume | Puts a privileged credential in CI; scheduled runs can be delayed or disabled on inactive repositories |
| Manual monthly run | Run the function from the SQL editor | None | Easy to forget; retention would be "up to 13 months" |

### Privacy statement (apply only once the schedule is active and verified)

Proposed addition to `docs/PrivacyStatement.md`, under data retention:

> Telemetry events are deleted automatically 12 months after our server receives them. Deletion runs daily. Events already deleted cannot be recovered.

Do not publish this wording until the schedule has run successfully at least once.

## Rate limiting

There is no demonstrated need today: the table holds about 5.8 MB after 18 months. The public key ships in the extension, so anyone can insert rows that pass validation. Validation bounds each row at roughly 6 KB, but nothing bounds the request rate.

| Option | What it does | Cost | Complexity and risks |
|---|---|---|---|
| **1. Monitor only (recommended now)** | Weekly aggregate check of row growth and table size; Supabase usage alerts and spend cap | None | Low. Detects abuse; doesn't prevent it |
| 2. Global volume guard in a trigger | Rejects inserts when, say, more than N rows arrived in the last minute (uses the `created_at` index) | None | Medium. Blocks legitimate users during an attack, and **0.12.1 to 0.15.0 clients retry rejected batches every minute**, adding load. Easy to tune wrongly |
| 3. Per-IP limit via PostgREST `db_pre_request` | A private table logs each write request by `X-Forwarded-For`; requests over a threshold get HTTP 420 ([Supabase guide](https://supabase.com/docs/guides/api/securing-your-api)) | None in money; one extra write per request | Medium to high. Applies to every Data API request in the project; needs its own cleanup job; users behind shared corporate NAT, common for this extension's audience, would share a limit; old clients retry on rejection |
| 4. Edge Function gateway | Clients post to a function that validates, rate-limits (e.g. with a KV store) and inserts with a server key; `anon` loses direct INSERT | Edge Function invocations (free tier allowance, then usage-based; check current pricing) plus any KV service | High. Needs an extension release. Removing direct `anon` INSERT would break every installation older than that release, putting 0.12.1 to 0.15.0 into the retry loop permanently |

**Recommendation:** option 1 now. Reconsider option 3 only if monitoring shows sustained abuse. Option 4 is only worth it as part of a deliberate client transition that accepts losing telemetry from older versions.

Example weekly check (aggregate only):

```sql
select date_trunc('week', created_at) as week, count(*) as rows,
       pg_size_pretty(pg_total_relation_size('public.extension_telemetry')) as table_size
from public.extension_telemetry
where created_at > now() - interval '8 weeks'
group by 1 order by 1;
```

## Testing

[tests/run.sh](tests/run.sh) builds a replica of the production table, policy and grants in a **throwaway local database** (`telemetry_hardening_test`; Supabase hosts are refused), then runs in order:

1. Snapshot the baseline metadata and run the pre-migration checks.
2. Apply both migrations and the retention script, then run the post-migration checks.
3. Run [tests.sql](tests/tests.sql), all inside one transaction that is rolled back:
   - every released payload shape, a mixed 20-row batch and multi-byte limits are accepted;
   - 23 invalid payloads are rejected;
   - a batch with one invalid row of 20 is rejected as a whole and stores nothing;
   - duplicate IDs are rejected;
   - `anon` and `authenticated` cannot read, update, delete, truncate, request returned rows, set `created_at` (even as NULL), or call the internal functions;
   - `service_role` can still insert and read for reporting;
   - `created_at` is server-set and immutable, and legacy error text is redacted;
   - retention deletes only rows received more than 12 months ago, keeps old client clocks that were received recently, and refuses shorter periods.
4. Run the read-only scripts.
5. Roll back everything, then compare metadata with the baseline. It must match exactly.
6. Reapply and rerun the tests.

```bash
cd supabase/tests
./run.sh --local-cluster     # needs initdb, pg_ctl, postgres and psql (PostgreSQL 15+, ideally 17) on PATH
```

`api_insert()` in tests.sql reproduces PostgREST's batched insert from supabase-js at the SQL level: one statement per batch, the union of keys as columns, missing keys as NULL, executed as the API role. A final end-to-end check through the real Data API is still recommended on a Supabase branch or local Supabase stack before production.

**Test status (14 December 2026): passed on PostgreSQL 17.11**, the production major and minor version, in a throwaway local cluster. All pre- and post-migration checks are ok; tests.sql passes 68 of 68, before and after rollback-and-reapply; and the metadata after rollback is identical to the baseline.

## Runbook (after approval)

1. Run [checks/pre_migration_metadata.sql](checks/pre_migration_metadata.sql). Every row must be `ok = true`.
2. With approval, run [checks/payload_inventory_aggregate.sql](checks/payload_inventory_aggregate.sql) and confirm full allowlist coverage. Record the outcome only, not the output.
3. Pass the [Data API verification on staging](#data-api-verification-on-staging).
4. Apply migration 1. Run [checks/post_migration.sql](checks/post_migration.sql); the validation rows fail until step 5, which is expected.
5. Watch a normal usage cycle (inserts still arriving, no new error patterns), then apply migration 2 and rerun the post-migration checks. All rows must be `ok`.
6. Retention, scheduling, historical redaction and the privacy statement update each need separate approval, decided after reviewing the retention dry-run counts. Historical `created_at` values were client-writable before migration 1, so review NULL, future-dated and implausibly old values before any deletion.

**Rollback** in reverse order: retention rollback, then validation rollback, then permissions rollback. Rollbacks restore the reviewed baseline exactly and never disable RLS or widen read access. Rolling back migration 1 makes `created_at` client-writable again, as it was before. If rolling back would reopen a privacy gap, pause ingestion instead.
