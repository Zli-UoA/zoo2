#!/bin/bash
# usage: run-pgb.sh <label> <same|distinct> <max user index> <clients> <seconds>
# pgbench of the SQL of one PATCH (auth SELECT + BEGIN..COMMIT) with lock-wait logging and a 100 ms sampler of
# the wait events of the pgbench backends. Writes $OUT/pgb-<label>/summary.txt.
set -euo pipefail
. "$(dirname "$0")/env.sh"
label=$1 mode=$2 maxid=$3 c=$4 t=$5
out=$OUT/pgb-$label; mkdir -p "$out"; rm -f "$out"/*
docker cp "$HERE/pgb-$mode.sql" "$PG_CONTAINER:/tmp/pgb-$mode.sql"
# Keep the current-hour quota window at the loaded size (see load.sql) for every run.
q -c "DELETE FROM app_deliveries WHERE created_at<=now() AND created_at>=now()-interval '2 hours'" -c "SET max_parallel_maintenance_workers=0" -c "VACUUM ANALYZE app_deliveries" >/dev/null
q -c "SELECT pg_stat_statements_reset()" >/dev/null
dl0=$(q -c "SELECT deadlocks FROM pg_stat_database WHERE datname='$BENCH_DB'")
docker exec "$PG_CONTAINER" sh -c 'rm -f /tmp/pgblog*'
since=$(date -u +%Y-%m-%dT%H:%M:%SZ)
docker exec -i "$PG_CONTAINER" timeout $((t+3)) psql -U root -X -At -d "$BENCH_DB" >"$out/waits-raw.txt" 2>/dev/null <<SQL &
SELECT coalesce(wait_event_type,'CPU')||':'||coalesce(wait_event,'-'), count(*) FROM pg_stat_activity WHERE application_name='pgbench' AND state='active' GROUP BY 1 \watch 0.1
SQL
sp=$!
docker exec -e PGOPTIONS="-c log_lock_waits=on -c deadlock_timeout=10ms -c jit=off" "$PG_CONTAINER" \
  pgbench -U root -n -M prepared -c "$c" -j "$c" -T "$t" -r -l --log-prefix=/tmp/pgblog -D maxid="$maxid" -f "/tmp/pgb-$mode.sql" "$BENCH_DB" > "$out/pgbench.txt" 2>&1
wait $sp || true
docker exec "$PG_CONTAINER" sh -c 'cat /tmp/pgblog*' > "$out/txlog.txt"
dl1=$(q -c "SELECT deadlocks FROM pg_stat_database WHERE datname='$BENCH_DB'")
docker logs --since "$since" "$PG_CONTAINER" 2>&1 | grep -E "still waiting|acquired|deadlock detected" > "$out/lockwaits-log.txt" || true
q -F ' | ' -c "SELECT calls, round(mean_plan_time::numeric,3) plan_ms, round(mean_exec_time::numeric,3) exec_ms, round(max_exec_time::numeric,2) max_exec_ms, left(regexp_replace(query,'\s+',' ','g'),60) FROM pg_stat_statements WHERE dbid=(SELECT oid FROM pg_database WHERE datname='$BENCH_DB') AND toplevel AND calls>=$c ORDER BY total_exec_time DESC LIMIT 6" > "$out/pgss.txt"
python3 - "$out" $((dl1-dl0)) <<'PY'
import collections, re, sys
out, dl = sys.argv[1], sys.argv[2]
lat = sorted(int(l.split()[2]) / 1000 for l in open(out + '/txlog.txt') if l.strip())
pct = lambda p: lat[min(len(lat) - 1, int(p / 100 * len(lat)))]
w = collections.Counter()
for l in open(out + '/waits-raw.txt'):
    if '|' in l:
        k, n = l.strip().split('|'); w[k] += int(n)
logs = open(out + '/lockwaits-log.txt').read().splitlines()
waits = sorted(float(m.group(1)) for l in logs if 'acquired' in l for m in [re.search(r'after ([\d.]+) ms', l)] if m)
tot = sum(w.values()) or 1
s = open(out + '/summary.txt', 'w')
print(f"tx={len(lat)} p50={pct(50):.2f}ms p95={pct(95):.2f}ms p99={pct(99):.2f}ms max={lat[-1]:.2f}ms deadlocks={dl}", file=s)
print(f"lock waits >10ms: {sum('still waiting' in l for l in logs)} (max acquired after {max(waits) if waits else 0:.1f}ms)", file=s)
print("wait events (100ms samples):", ", ".join(f"{k}={v * 100 / tot:.0f}%" for k, v in w.most_common(6)), file=s)
s.close()
PY
{ cat "$out/summary.txt"; grep -aE "^tps|latency average|^ +[0-9.]+ +[0-9]+ +(SELECT|BEGIN|UPDATE|COMMIT)" "$out/pgbench.txt" | cut -c1-100; echo "plan/exec per statement (ms):"; cat "$out/pgss.txt"; } | tee "$out/report.txt"
