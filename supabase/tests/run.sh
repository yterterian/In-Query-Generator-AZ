#!/usr/bin/env bash
# =============================================================================
# Isolated test run for the telemetry hardening migrations. Synthetic data only.
#
#   ./run.sh --local-cluster   Create a throwaway PostgreSQL cluster in a temp
#                              directory (needs initdb/pg_ctl on PATH), run
#                              everything, then stop and delete it.
#   ./run.sh                   Use an existing local server via PGHOST, PGPORT
#                              and PGUSER (a superuser). The database
#                              telemetry_hardening_test is dropped and recreated.
#
# Never point this at production: Supabase hosts are refused.
# =============================================================================
set -euo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
root="$(cd "$here/.." && pwd)"
db=telemetry_hardening_test
cluster_dir=""

cleanup() {
  if [[ -n "$cluster_dir" ]]; then
    pg_ctl -D "$cluster_dir/data" -m fast stop >/dev/null 2>&1 || true
    rm -rf "$cluster_dir"
  fi
}
trap cleanup EXIT

if [[ "${1:-}" == "--local-cluster" ]]; then
  cluster_dir="$(mktemp -d)"
  export PGPORT="${PGPORT:-55432}" PGHOST=localhost PGUSER=postgres
  initdb -D "$cluster_dir/data" -U postgres -A trust -E UTF8 --locale=C >/dev/null
  pg_ctl -D "$cluster_dir/data" -o "-p $PGPORT -c listen_addresses=localhost" -l "$cluster_dir/server.log" -w start >/dev/null
  echo "Started throwaway cluster on localhost:$PGPORT"
fi

case "${PGHOST:-localhost}" in
  *supabase*|*pooler*) echo "Refusing to run against ${PGHOST}: tests use a throwaway local database only." >&2; exit 2 ;;
esac

export PGDATABASE="$db"
dropdb --if-exists "$db"
createdb "$db"

psql_file() {
  psql -X -q -v ON_ERROR_STOP=1 "$@"
}

assert_checks() {
  local label="$1" file="$2" out
  out="$(psql -X -q -At -F '|' -v ON_ERROR_STOP=1 -f "$file")"
  echo "$out" | sed 's/^/    /'
  if echo "$out" | awk -F'|' '$2 != "t" { bad = 1 } END { exit bad ? 0 : 1 }'; then
    echo "FAILED: $label has checks that are not ok" >&2
    exit 1
  fi
  echo "  ok: $label"
}

step() { echo; echo "== $*"; }

step "Baseline (replica of production as reviewed)"
psql_file -f "$here/baseline_schema.sql"
psql_file -v phase=baseline -f "$here/snapshot.sql"

step "Pre-migration compatibility checks"
assert_checks "pre-migration checks" "$root/checks/pre_migration_metadata.sql"

step "Forward migrations"
psql_file -f "$root/migrations/20261214120000_telemetry_permissions.sql"
psql_file -f "$root/migrations/20261214120100_telemetry_validation.sql"
psql_file -f "$root/maintenance/telemetry_retention.sql"

step "Post-migration verification"
assert_checks "post-migration checks" "$root/checks/post_migration.sql"

step "Synthetic payload tests"
psql_file -f "$here/tests.sql" | grep -v '^$'

step "Read-only scripts run cleanly (aggregate inventory, retention dry run, redaction dry run)"
psql_file -f "$root/checks/payload_inventory_aggregate.sql" >/dev/null
psql_file -f "$root/maintenance/telemetry_retention_dry_run.sql" >/dev/null
psql_file -f "$root/maintenance/redact_historical_error_details.sql" >/dev/null
echo "  ok"

step "Rollback (retention, validation, permissions) restores the baseline exactly"
psql_file -f "$root/maintenance/telemetry_retention_rollback.sql"
psql_file -f "$root/rollback/20261214120100_telemetry_validation_rollback.sql"
psql_file -f "$root/rollback/20261214120000_telemetry_permissions_rollback.sql"
psql_file -v phase=after_rollback -f "$here/snapshot.sql"
psql_file -v left_phase=baseline -v right_phase=after_rollback -f "$here/compare_snapshots.sql"
assert_checks "pre-migration checks after rollback" "$root/checks/pre_migration_metadata.sql"

step "Reapply after rollback and rerun the tests"
psql_file -f "$root/migrations/20261214120000_telemetry_permissions.sql"
psql_file -f "$root/migrations/20261214120100_telemetry_validation.sql"
psql_file -f "$root/maintenance/telemetry_retention.sql"
assert_checks "post-migration checks after reapply" "$root/checks/post_migration.sql"
psql_file -f "$here/tests.sql" | grep -v '^$' | tail -n 1

echo
echo "All telemetry hardening tests passed ($(psql -X -At -c 'select version()' | cut -d' ' -f1-2))."
