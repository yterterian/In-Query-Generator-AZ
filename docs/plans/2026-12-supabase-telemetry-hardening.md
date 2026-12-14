# Supabase telemetry hardening

**Draft for review · 14 December 2026 · Separate from release PR #47**

Protect `public.extension_telemetry` while keeping the extension's existing batched inserts. Start with PostgreSQL grants, row level security (RLS) and constraints. No new service, client credential or database extension is proposed for the first deployment.

## What we know

The supplied backend review reported RLS enabled, anonymous inserts only, no authenticated access, a client-writable `created_at`, about 5.8 MB of data and no scheduled retention. Recheck these before writing production SQL. The source contract is a July snapshot, not a live permission audit.

The [collector](../../src/telemetry/supabase-telemetry.ts) inserts up to 20 events at once. A permanent 4xx response drops the batch. One incompatible event can therefore lose other valid metrics. SQL generation must keep working even if telemetry fails. Anyone can obtain the public client key. Treat accepted events as unverified analytics, never as proof of identity or an audit record.

## 1. Capture the baseline

- Use a read-only metadata query to record column types, defaults, nullability, indexes, constraints, triggers, RLS policies, table ownership, role memberships and effective table and column privileges. Include PUBLIC, anon, authenticated and any service roles used for reporting. Confirm the actual Data API schema and whether inserts request returned rows.
- Compare with the [schema contract](../../src/telemetry/schema-contract.ts). Stop on unexpected access or schema drift. Save a reviewed permission snapshot for rollback without credentials or customer data.
- Generate synthetic request bodies from the released collectors and the candidate release. Record the actual wire keys, omitted fields, JSON nulls and largest valid sizes. No production row exports. If approved separately, obtain only aggregate counts of incompatible records, untrusted timestamps and candidate expirations.

## 2. Restrict writes and establish receipt time

Make one transactional change with a short lock timeout. Preserve the insert-only RLS policy and remove any broader effective write grant for the public client. Revoke table-wide INSERT before granting column INSERT on exactly the 11 writable columns below. Verify inherited grants too. A column revoke alone cannot override a table grant. See [Supabase column permissions](https://supabase.com/docs/guides/database/postgres/column-level-security).

`id`, `event_name`, `timestamp`, `session_id`, `user_id`, `extension_version`, `vscode_version`, `platform`, `properties`, `measurements`, `context`.

Keep `created_at` outside that list. Verify a server default of `now()` or equivalent and prohibit null receipt times on new rows. Preserve the client timestamp as event time. Do not rewrite existing rows. Test through the local Supabase Data API with the real SDK, since a SQL-only privilege check misses request serialization.

## 3. Validate new payloads

Deploy separately from permissions. Prefer named CHECK constraints, initially NOT VALID where supported so historical rows do not block protection of new writes. Validate historical data in a later step only after compatibility checks. Avoid broad table locks and automatic cleanup of exceptions. See [PostgreSQL ALTER TABLE](https://www.postgresql.org/docs/current/sql-altertable.html).

| Item | Proposed rule to test |
|---|---|
| Required fields | Explicitly reject missing or null required values. Preserve existing varchar limits. Require finite event times and a nonempty event ID. |
| Identifiers | Start with 128 bytes each for ID and session ID. Support UUID and historical event ID formats. Test the empty session fallback. Preserve the 64-character user ID ceiling. |
| JSON | Start with 4 KiB for properties and 1 KiB each for context and measurements, measured as UTF-8 bytes of JSONB text. Confirm headroom with fixtures. Bound individual strings and counts. |
| Structure | Permit omitted optional objects or SQL NULL where emitted. Require objects when present, known keys, scalar values of expected types, numeric measurements and no arrays or nested objects. Check JSON null separately. |
| Privacy | Strip the two legacy error-detail keys before storing error events. Reject unknown keys, including SQL, path and clipboard fields. Limit classification strings and use known categories wherever possible. Bounds cannot guarantee that a caller supplied truthful data. |

### Version compatibility

| Events | Allowed content |
|---|---|
| `extension_activated`, `paste_special_funnel` | Activation flags, workspace category, picker stages and choices from the client contract |
| `sql_generation` | [Generation properties](../../src/telemetry/sql-generation-properties.ts), including optional source and dialect fields for older clients |
| `session_sql_utilization`, `session_command_breakdown`, `session_clause_breakdown` | [Summary fields](../../src/telemetry/sessionSummary.ts) and finite sets of command and clause counters, including the space in `clause_NOT IN` |
| `error` | Bounded error name, code and context only |
| Historical `paste_special_option`, `extension_deactivated` | Keep documented safe fields and allow missing properties for deactivation. Test historical context and session summary shapes separately. |

The v0.15.0 collector used `evt_...` IDs and could send `error_message` and `error_stack`. The migration strips these two keys from all incoming error events, regardless of the declared version. This preserves valid batches and keeps those fields out of storage. The same keys fail validation on other events. Historical rows require a separate decision. Confirm all supported versions and add future event names server-side before releasing clients.

## 4. Prove the change in isolation

1. Recreate the schema and grants locally. Use synthetic data only. Run each forward migration, verify it, roll it back, compare metadata with the baseline, then reapply.
2. With anon, send valid single events and mixed batches of 20 from v0.15.0, v0.16.1, v0.16.4 and v0.16.5. Include optional keys missing from some rows. Verify persisted counts and server receipt times via a separate privileged test connection.
3. Confirm anon cannot supply `created_at` even as null, read rows, request returned rows, update, delete or truncate. Confirm authenticated has no access and authorised reporting still works.
4. Test every size boundary, multi-byte text, unknown fields and events, invalid types, raw legacy errors, duplicate IDs and one invalid row among 19 valid ones. Confirm legacy error details are stripped, invalid batches are rejected atomically, retries behave as expected and editing continues.
5. Require passing fixtures, reviewed historical exceptions, a tested rollback and explicit deployment approval. Apply grants first, then validation after observing normal inserts. Compare aggregate accepted volume, 4xx responses, latency and storage growth against the baseline over a normal usage cycle. Avoid logging request bodies.

**Rollback** if valid supported requests fail or reporting breaks. Revert the affected validation rules first. Restore only reviewed prior grants and defaults if essential. Never disable RLS or widen read access to recover writes. If rollback would reopen a privacy gap, pause ingestion instead.

## 5. Retention and abuse controls

- **Proposed retention** is 12 calendar months from trusted server receipt, with a daily UTC cleanup. Keep this a separately approved change. First dry-run counts only, verify recovery arrangements and check backup retention. Historical receipt times were client-writable. Review older and missing dates separately before any deletion. Never use client event time for expiry.
- Use an existing trusted scheduler if available. Otherwise assess [Supabase Cron](https://supabase.com/docs/guides/cron) separately. Run bounded deletes with a fixed cutoff, record counts and failures only, and check the query plan before adding an index. Stopping a job does not restore deleted rows. Update the [privacy statement](../PrivacyStatement.md) once enforcement is verified.
- Track accepted rows, request volume, storage growth and failed inserts. Establish normal weekly patterns before choosing alerts. Row limits do not cap request frequency. If sustained abuse or cost warrants a gateway, design limits for shared networks and a client transition that closes direct anonymous inserts. Document the effect on older clients. Do not rely on client-supplied IDs for enforcement.

## Deliverables for the next review

Separate baseline checks, grants and validation migrations with corresponding rollback scripts, synthetic API tests, and a compatibility report. Keep retention dry-run and scheduling proposals separate. No production SQL, data deletion, scheduler installation or extension release is authorised by this plan.
