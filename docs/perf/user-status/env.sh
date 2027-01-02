# Shared settings for the PATCH /api/users/me/profile measurement scripts. Override with environment variables.
# The scripts only touch the database named $BENCH_DB in the container $PG_CONTAINER (it is dropped and recreated).
# By default that is the measurement-only container that start-db.sh starts, not the development PostgreSQL:
# explain.sh and run-api.sh restart the server, which drops every connection to it.
PG_CONTAINER=${PG_CONTAINER:-zoo2-user-status-bench}
BENCH_DB=${BENCH_DB:-bench}
PG_PORT=${PG_PORT:-55480}
OUT=${OUT:-/tmp/user-status-bench}
HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
REPO=$(cd "$HERE/../../.." && pwd)
mkdir -p "$OUT"
q() { docker exec -i "$PG_CONTAINER" psql -U root -X -At -v ON_ERROR_STOP=1 -d "$BENCH_DB" "$@"; }
# Statistics of $BENCH_DB only (pg_stat_statements 1.10: userid, dbid, queryid; 0 means all). Other databases keep theirs.
PGSS_RESET="SELECT pg_stat_statements_reset(0, (SELECT oid FROM pg_database WHERE datname = current_database()), 0)"
# Restart the server to empty the shared buffers (cold runs). It drops every connection to the server, so only the
# labelled container from start-db.sh is restarted, unless BENCH_ALLOW_RESTART=1 says another one may be.
restart_db() {
  if [ "$(docker inspect -f '{{index .Config.Labels "zoo2.user-status-bench"}}' "$PG_CONTAINER")" != 1 ] &&
    [ "${BENCH_ALLOW_RESTART:-}" != 1 ]; then
    echo "$PG_CONTAINER is not the measurement container from start-db.sh. Restarting it drops every connection" \
      "to it; set BENCH_ALLOW_RESTART=1 to restart it anyway." >&2
    exit 1
  fi
  docker restart "$PG_CONTAINER" >/dev/null
  until q -c "select 1" >/dev/null 2>&1; do sleep 1; done
}
