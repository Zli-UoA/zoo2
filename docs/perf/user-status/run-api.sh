#!/bin/bash
# usage: run-api.sh <scale label> <max user index>
# Builds nothing: first `git apply docs/perf/user-status/bench-timing.patch` and `cargo build --bin zoo_backend`
# in backend/ (debug build), and `git apply -R` the patch afterwards. The patch logs, per request, the time to get a
# pooled connection (acquire), each SQL step, and the handler total, so the API time splits into
# connection wait / SQL / the rest. Planning vs execution per SQL comes from pg_stat_statements (track_planning).
set -euo pipefail
. "$(dirname "$0")/env.sh"
L=$1 MAX=$2 PORT=${PORT:-18093}
POOL=${DB_MAX_POOL_SIZE:-10}
log=$OUT/backend-$L.log
reset() { q -c "DELETE FROM app_deliveries WHERE created_at<=now() AND created_at>=now()-interval '3 hours'" -c "SET max_parallel_maintenance_workers=0" -c "VACUUM ANALYZE app_deliveries" -c "SELECT pg_stat_statements_reset()" >/dev/null; }
pgss() { q -F ' | ' -c "SELECT calls, round(mean_plan_time::numeric,3) plan_ms, round(mean_exec_time::numeric,3) exec_ms, round(max_exec_time::numeric,2) max_exec_ms, left(regexp_replace(query,'\s+',' ','g'),60) FROM pg_stat_statements WHERE dbid=(SELECT oid FROM pg_database WHERE datname='$BENCH_DB') AND toplevel AND calls>=20 ORDER BY total_exec_time DESC LIMIT 8"; }
# Run a copy under its own name and stop only that process (other checkouts may run zoo_backend too).
cp "$REPO/backend/target/debug/zoo_backend" "$OUT/zoo-status-bench"
stop() {
  [ -f "$OUT/backend.pid" ] || return 0
  local pid; pid=$(cat "$OUT/backend.pid"); rm -f "$OUT/backend.pid"
  kill "$pid" 2>/dev/null || return 0
  for _ in $(seq 20); do kill -0 "$pid" 2>/dev/null || return 0; sleep 0.5; done
  kill -9 "$pid" 2>/dev/null || true
}
stop; trap stop EXIT
docker restart "$PG_CONTAINER" >/dev/null; until q -c "select 1" >/dev/null 2>&1; do sleep 1; done
reset
(cd "$REPO/backend" && DATABASE_URL="postgres://root:password@127.0.0.1:$PG_PORT/$BENCH_DB?sslmode=disable" DEV_AUTH_ENABLED=true \
  DB_MAX_POOL_SIZE=$POOL PORT=$PORT MCP_INTERNAL_PORT=$((PORT+1)) METRICS_HOST=127.0.0.1 METRICS_PORT=$((PORT+2)) HOST=127.0.0.1 RUST_LOG=warn NO_COLOR=1 \
  "$OUT/zoo-status-bench" --local > "$log" 2>&1 & echo $! > "$OUT/backend.pid")
for _ in $(seq 120); do curl -s -o /dev/null "http://127.0.0.1:$PORT/api/users/me/profile" -H "X-Dev-User: 00000000-0000-4000-8000-000000000003" && break; kill -0 "$(cat "$OUT/backend.pid")" 2>/dev/null || { tail -5 "$log"; exit 1; }; sleep 1; done
sleep 5
run() { # <name> <mode> <clients> <base>
  reset; local start; start=$(wc -l < "$log")
  echo "== $L $1 (pool $POOL)"
  python3 "$HERE/api-load.py" "$PORT" "$2" "$3" 30 "$4" "$OUT/api-$L-$1"
  python3 "$HERE/parse_timing.py" "$log" "$start" "$OUT/api-$L-$1-timing.json"
  pgss | tee "$OUT/api-$L-$1-pgss.txt"
}
run c1 distinct 1 123456
run c16-distinct distinct 16 $((MAX / 3))
run c16-same same 16 123456
run c16-same-rev same-rev 16 123456
