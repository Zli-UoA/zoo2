#!/bin/bash
# usage: explain.sh <scale label>
# Restarts PostgreSQL (empty shared buffers), then for a typical user and the user in every channel runs
# every SQL of one PATCH twice (first = cold, second = warm): nested plans via auto_explain, and logical
# buffers (shared hit+read, trigger SQL included) via pg_stat_statements track=all.
set -euo pipefail
. "$(dirname "$0")/env.sh"
L=$1
docker restart "$PG_CONTAINER" >/dev/null; until q -c "select 1" >/dev/null 2>&1; do sleep 1; done
for who in typical:00000000-0000-4000-8000-000000123456 heavy:00000000-0000-4000-8000-000000000001; do
  name=${who%%:*} u=${who#*:}
  for run in first second; do
    q -v u="$u" -v label="$L $name $run" < "$HERE/pgss.sql" > "$OUT/pgss-$L-$name-$run.txt" 2>&1
  done
  q -v u="$u" -v label="$L $name" < "$HERE/explain.sql" > "$OUT/ex-$L-$name.txt" 2>&1
  python3 "$HERE/parse_ae.py" "$OUT/ex-$L-$name.txt" 100 > "$OUT/ex-$L-$name-rowsxloops.txt"
  python3 "$HERE/trim_plans.py" "$OUT/ex-$L-$name.txt" "$OUT/plan-$L-$name.txt"
done
grep -h -A12 "pg_stat_statements" "$OUT"/pgss-$L-*-second.txt | head -60
