#!/usr/bin/env bash
# Runs the migration + SQL tests on a throwaway database. Needs a local Postgres (PGHOST/PGPORT/PGUSER).
set -uo pipefail
cd "$(dirname "$0")"
DB=dialer_test_$$
psql -qAt -v ON_ERROR_STOP=1 -d postgres -c "create database $DB" >/dev/null || exit 1
trap 'psql -qAt -d postgres -c "drop database if exists $DB with (force)" >/dev/null' EXIT
for f in 00_supabase_stub.sql ../../supabase/migrations/*.sql 10_tests.sql 20_setup_team.sql; do
  out=$(psql -q -v ON_ERROR_STOP=1 -d "$DB" -f "$f" 2>&1); code=$?
  printf '%s\n' "$out" | grep -E 'ERROR|ASSERT|CONTEXT' || true
  [ $code -eq 0 ] || { echo "FAILED in $f"; exit 1; }
done
echo "SQL tests passed"
