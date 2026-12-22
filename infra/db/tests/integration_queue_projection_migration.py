#!/usr/bin/env python3
"""Exercise the 128 → 135 → 137 upgrade with Atlas on a fresh local database."""
import os
from pathlib import Path
import subprocess
import time
from local_test_postgres import local_test_connection

raw_url = os.environ["INTEGRATION_QUEUE_MIGRATION_TEST_DATABASE_URL"]
database = "zoo_integration_queue_migration"
url, connection_env = local_test_connection(raw_url, database)
infra = Path(__file__).resolve().parents[2]
psql = ["psql", url, "-XqAt", "-v", "ON_ERROR_STOP=1"]
atlas = [os.environ.get("ATLAS", "atlas"), "migrate", "apply", "--config", "file://db/atlas.hcl", "--env", "local"]
atlas_env = {**connection_env, "DATABASE_URL": url}


def sql(statement):
    return subprocess.check_output([*psql, "-c", statement], env=connection_env, text=True, timeout=10).strip()


versions = sorted(path.name.split("_", 1)[0] for path in (infra / "db/migrations").glob("*.sql"))
through_128 = versions.index("20261218000128") + 1
through_135 = versions.index("20261218000135") + 1
assert sql("SELECT to_regclass('public.apub_deliveries') IS NULL") == "t"
subprocess.run([*atlas, str(through_128)], cwd=infra, env=atlas_env, check=True, timeout=180)
sql("""
    INSERT INTO users(id,user_name,display_name) VALUES ('fixture','fixture','Fixture');
    INSERT INTO apub_actors(id,inbox,followers_url,user_name,display_name,key_id,public_key)
      VALUES ('fixture','inbox','followers','fixture','Fixture','key','dummy');
    INSERT INTO apub_deliveries(id,user_id,actor_id,payload)
      SELECT 'd'||lpad(n::text,4,'0'),'fixture','fixture','{}' FROM generate_series(1,780) n;
    SET session_replication_role=replica;
    INSERT INTO apub_media_blurhash_queue(post_id)
      SELECT 'm'||n FROM generate_series(1,255) n;
    INSERT INTO slack_import_jobs(id,created_by,file_name,file_size,storage_key,status)
      SELECT 'z'||n,'fixture','fixture.zip',1,'fixture','importing' FROM generate_series(1,256) n;
    INSERT INTO slack_channel_syncs(team_id,slack_channel_id)
      SELECT 't'||(n%2),'c'||n FROM generate_series(1,257) n
""")
subprocess.run([*atlas, str(through_135 - through_128)], cwd=infra, env=atlas_env, check=True, timeout=60)
assert sql("SELECT max(version) FROM atlas_schema_revisions.atlas_schema_revisions") == "20261218000135"
assert sql("SELECT delivery_id FROM apub_delivery_heads") == "d0001"
assert sql("SELECT count(schedule_order) FROM apub_media_blurhash_queue") == "255"
subprocess.run([*atlas, "1"], cwd=infra, env=atlas_env, check=True, timeout=60)
lock = subprocess.Popen(psql, env=connection_env, text=True, stdin=subprocess.PIPE, stdout=subprocess.PIPE)
try:
    lock.stdin.write("BEGIN; SELECT id FROM apub_deliveries WHERE id='d0257' FOR UPDATE;\n")
    lock.stdin.flush()
    assert lock.stdout.readline().strip() == "d0257"
    # Observe the real Atlas backend while it waits in its second batch.
    probe_url, _ = local_test_connection(raw_url, database, application_name="queue_backfill_probe")
    migrate_env = {**atlas_env, "DATABASE_URL": probe_url}
    with subprocess.Popen([*atlas, "1"], cwd=infra, env=migrate_env,
                          stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True) as migrate:
        try:
            deadline = time.monotonic() + 10
            while time.monotonic() < deadline and migrate.poll() is None:
                pid = sql("""SELECT pid FROM pg_stat_activity
                    WHERE application_name='queue_backfill_probe' AND wait_event_type='Lock'""")
                if pid:
                    break
                time.sleep(0.01)
            else:
                raise AssertionError("Atlas did not wait on the second batch")
            assert sql("SELECT count(*) FROM apub_deliveries WHERE queue_status_tracked") == "256"

            # An old writer can commit beyond the blocked batch, including
            # an insertion behind the backfill's current keyset cursor.
            sql("""
                SET lock_timeout='1s';
                UPDATE apub_deliveries SET delivered_at=now() WHERE id='d0770';
                INSERT INTO apub_deliveries(id,user_id,actor_id,payload)
                  VALUES ('d0000','fixture','fixture','{}')
            """)
            assert sql(f"SELECT pg_cancel_backend({int(pid)})") == "t"
            output, _ = migrate.communicate(timeout=10)
            assert migrate.returncode and "57014" in output, output
        finally:
            if migrate.poll() is None:
                migrate.terminate()
    # Retry from a fresh process while the original blocker is still held.
    # With lock_timeout=0 on the connection, only the migration can stop it.
    assert sql("SHOW lock_timeout") == "0"
    start = time.monotonic()
    retry = subprocess.run([*atlas, "1"], cwd=infra, env=atlas_env,
                           stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, timeout=8)
    assert retry.returncode and "55P03" in retry.stdout and "lock timeout" in retry.stdout, retry.stdout
    print(f"Retry hit the migration's lock timeout (55P03) in {time.monotonic() - start:.3f}s.", flush=True)
finally:
    lock.stdin.close()
    lock.wait(timeout=10)

assert sql("SELECT count(*) FROM apub_deliveries WHERE queue_status_tracked") == "258"
subprocess.run([*atlas, "1"], cwd=infra, env=atlas_env, check=True, timeout=60)
for table, expected in (("apub_deliveries", 781), ("apub_media_blurhash_queue", 255),
                        ("slack_import_jobs", 256), ("slack_channel_syncs", 257)):
    assert sql(f"SELECT count(*) FROM {table} WHERE queue_status_tracked") == str(expected)
    assert sql(f"SELECT * FROM public.integration_queue_reconcile('public.{table}')") == "0|0"
assert sql("SELECT count(*) FROM public.integration_queue_changes") == "0"
assert sql("""SELECT applied=total FROM atlas_schema_revisions.atlas_schema_revisions
              WHERE version='20261218000137'""") == "t"
assert sql("SELECT delivery_id FROM apub_delivery_heads") == "d0001"
sql("UPDATE apub_deliveries SET delivered_at=now() WHERE id='d0001'")
assert sql("SELECT delivery_id FROM apub_delivery_heads") == "d0002"
assert sql("SELECT * FROM public.integration_queue_reconcile('public.apub_deliveries')") == "0|0"
assert sql("SELECT count(*) FROM apub_queue_radix_changes") == "0"
print("Batch limits, committed legacy writes, interrupted Atlas retry, and exact counters passed.")
