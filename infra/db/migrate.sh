#!/bin/sh
set -eu

if [ "${1:-}" = migrate ] && [ "${2:-}" = apply ] && [ -n "${DATABASE_URL:-}" ]; then
  revisions=$(psql -XqAt "$DATABASE_URL" -v ON_ERROR_STOP=1 -c "SELECT to_regclass('atlas_schema_revisions.atlas_schema_revisions') IS NOT NULL")
  if [ "$revisions" = t ]; then
    # One preview revision failed before its first statement. Complete the
    # empty revision before switching to the renumbered migrations.
    total=$(psql -XqAt "$DATABASE_URL" -v ON_ERROR_STOP=1 -c "SELECT total FROM atlas_schema_revisions.atlas_schema_revisions WHERE version='20261128000003' AND applied=0 AND total BETWEEN 1 AND 100")
    if [ -n "$total" ]; then
      recovery=$(mktemp -d "${TMPDIR:-/tmp}/zoo-atlas.XXXXXX")
      trap 'rm -rf "$recovery"' EXIT HUP INT TERM
      # Keep all no-op statements and revision updates in one transaction so
      # an interrupted recovery remains at applied=0 and can be retried.
      printf '%s\n' '-- atlas:txmode file' '' > "$recovery/20261128000003_reply_counters.sql"
      i=0
      while [ "$i" -lt "$total" ]; do
        printf '%s\n' 'SELECT 1;' >> "$recovery/20261128000003_reply_counters.sql"
        i=$((i + 1))
      done
      atlas migrate hash --dir "file://$recovery"
      atlas migrate apply --dir "file://$recovery" --url "$DATABASE_URL"
      rm -rf "$recovery"
      trap - EXIT HUP INT TERM
    fi

    # PR #1053 previews could apply the two former bundle revisions before the
    # icon update from main. Apply only that missing main revision out of order.
    needs_icon=$(psql -XqAt "$DATABASE_URL" -v ON_ERROR_STOP=1 -c "
      SELECT EXISTS (
        SELECT 1 FROM atlas_schema_revisions.atlas_schema_revisions
        WHERE version IN ('20261216080000', '20261216135617')
          AND applied = total AND total > 0
      ) AND NOT EXISTS (
        SELECT 1 FROM atlas_schema_revisions.atlas_schema_revisions
        WHERE version = '20261216020000' AND applied = total
      )")
    if [ "$needs_icon" = t ]; then
      filename=20261216020000_zoobot_icon.sql
      migrations=/db/migrations
      if [ ! -f "$migrations/$filename" ]; then
        migrations="$(dirname "$0")/migrations"
      fi
      recovery=$(mktemp -d "${TMPDIR:-/tmp}/zoo-atlas.XXXXXX")
      trap 'rm -rf "$recovery"' EXIT HUP INT TERM
      cp "$migrations/$filename" "$recovery/"
      atlas migrate hash --dir "file://$recovery"
      atlas migrate apply --dir "file://$recovery" --url "$DATABASE_URL" --exec-order non-linear
      rm -rf "$recovery"
      trap - EXIT HUP INT TERM
    fi
  fi
fi
exec atlas "$@"
