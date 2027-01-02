#!/bin/bash
# usage: reset.sh — recreate $BENCH_DB and apply every migration of this branch (the same files CI applies).
set -euo pipefail
. "$(dirname "$0")/env.sh"
docker exec "$PG_CONTAINER" psql -q -U root -d postgres -c "DROP DATABASE IF EXISTS $BENCH_DB WITH (FORCE)" -c "CREATE DATABASE $BENCH_DB"
for f in "$REPO"/infra/db/migrations/*.sql; do
  if grep -q '^-- atlas:txmode none' "$f"; then args=(); else args=(-1); fi
  q -q "${args[@]}" < "$f" >/dev/null 2>&1 || { echo "FAIL $f"; exit 1; }
done
q -c "CREATE EXTENSION IF NOT EXISTS pg_stat_statements" -c "ALTER DATABASE $BENCH_DB SET pg_stat_statements.track_planning = on"
