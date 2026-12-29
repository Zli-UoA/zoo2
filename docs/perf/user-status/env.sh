# Shared settings for the PATCH /api/users/me/profile measurement scripts. Override with environment variables.
# The scripts only touch the database named $BENCH_DB in the container $PG_CONTAINER (it is dropped and recreated).
PG_CONTAINER=${PG_CONTAINER:-zoo2pearl-postgres-1}
BENCH_DB=${BENCH_DB:-bench}
PG_PORT=${PG_PORT:-55491}
OUT=${OUT:-/tmp/user-status-bench}
HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
REPO=$(cd "$HERE/../../.." && pwd)
mkdir -p "$OUT"
q() { docker exec -i "$PG_CONTAINER" psql -U root -X -At -v ON_ERROR_STOP=1 -d "$BENCH_DB" "$@"; }
