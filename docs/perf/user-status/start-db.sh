#!/bin/bash
# usage: start-db.sh — start (or create) the measurement-only PostgreSQL container $PG_CONTAINER on
# 127.0.0.1:$PG_PORT, with the same image and settings as infra/db/compose.yml. explain.sh and run-api.sh restart it
# to empty the shared buffers, so it is kept apart from the development PostgreSQL. Remove it with
# `docker rm -f "$PG_CONTAINER"` when done.
set -euo pipefail
. "$(dirname "$0")/env.sh"
if ! docker container inspect "$PG_CONTAINER" >/dev/null 2>&1; then
  docker compose -f "$REPO/infra/db/compose.yml" build postgres
  docker run -d --name "$PG_CONTAINER" --label zoo2.user-status-bench=1 -p "127.0.0.1:$PG_PORT:5432" \
    -e POSTGRES_USER=root -e POSTGRES_PASSWORD=password -e POSTGRES_DB=postgres zoo2-postgres-bigm:16 \
    postgres -c wal_level=logical -c shared_preload_libraries=pg_stat_statements >/dev/null
fi
docker start "$PG_CONTAINER" >/dev/null
# On the first start the image's entrypoint runs a temporary server for initialisation, reachable only
# through the Unix socket, and then restarts. Wait on TCP so that only the final server counts.
until docker exec "$PG_CONTAINER" pg_isready -h 127.0.0.1 -U root -d postgres -q; do sleep 1; done
