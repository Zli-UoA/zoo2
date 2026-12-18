#!/usr/bin/env python3
"""Exercise the production queue SQL on a disposable database with the full schema."""
import json
import os
import subprocess
import pathlib
from urllib.parse import unquote, urlsplit

dsn = urlsplit(os.environ["INTEGRATION_QUEUE_TEST_DATABASE_URL"])
if dsn.hostname not in {"localhost", "127.0.0.1", "::1"} or dsn.path != "/zoo_integration_queue_budget":
    raise SystemExit("Use local PostgreSQL with a disposable database named zoo_integration_queue_budget")
connection_env = {
    "PGHOST": dsn.hostname,
    "PGPORT": str(dsn.port or 5432),
    "PGDATABASE": dsn.path[1:],
}
if dsn.username is not None:
    connection_env["PGUSER"] = unquote(dsn.username)
if dsn.password is not None:
    connection_env["PGPASSWORD"] = unquote(dsn.password)
root = pathlib.Path(__file__).resolve().parents[2]
domains = {
    "federation": ["idx_apub_delivery_pending", "apub_media_blurhash_queue_available"],
    "slack": ["idx_slack_import_jobs_runnable", "slack_channel_syncs_due_order"],
}
queries = {
    name: (root / f"backend/domains/{name}/src/queue_due.sql").read_text()
    for name in domains
}
fixtures = {
    "apub_deliveries": """
        INSERT INTO apub_deliveries (id,user_id,actor_id,payload,next_attempt_at,delivered_at)
        SELECT n::text,'fixture','fixture','{}',
           CASE WHEN (n %% 4)=0 THEN now() + interval '1 year' ELSE now() - interval '1 day' END,
           CASE WHEN (n %% 4)=0 THEN NULL ELSE now() - interval '1 day' END
        FROM generate_series(%s,%s) AS n
    """,
    "apub_media_blurhash_queue": """
        INSERT INTO apub_media_blurhash_queue (post_id,available_at)
        SELECT n::text,now() + interval '1 year' FROM generate_series(%s,%s) AS n
    """,
    "slack_import_jobs": """
        INSERT INTO slack_import_jobs (id,created_by,file_name,file_size,storage_key,status,available_at)
        SELECT n::text,'fixture','fixture.zip',1,'fixture',
           CASE WHEN (n %% 4)=0 THEN 'analyzing' ELSE 'completed' END,
           CASE WHEN (n %% 4)=0 THEN now() + interval '1 year' ELSE now() - interval '1 day' END
        FROM generate_series(%s,%s) AS n
    """,
    "slack_channel_syncs": """
        INSERT INTO slack_channel_syncs (team_id,slack_channel_id,available_at)
        SELECT 'fixture',n::text,now() + interval '1 year' FROM generate_series(%s,%s) AS n
    """,
}
add_due = [
    "INSERT INTO apub_deliveries(id,user_id,actor_id,payload,next_attempt_at) SELECT 'due-'||n,'fixture','fixture','{}',now() - interval '1 day' FROM generate_series(1,%s) n",
    "INSERT INTO apub_media_blurhash_queue(post_id,available_at) SELECT 'due-'||n,now() - interval '1 day' FROM generate_series(1,%s) n",
    "INSERT INTO slack_import_jobs(id,created_by,file_name,file_size,storage_key,status,available_at) SELECT 'due-'||n,'fixture','fixture.zip',1,'fixture','importing',now() - interval '1 day' FROM generate_series(1,%s) n",
    "INSERT INTO slack_channel_syncs(team_id,slack_channel_id,available_at) SELECT 'fixture','due-'||n,now() - interval '1 day' FROM generate_series(1,%s) n",
]
clear_due = [
    "DELETE FROM apub_deliveries WHERE id LIKE 'due-%'",
    "DELETE FROM apub_media_blurhash_queue WHERE post_id LIKE 'due-%'",
    "DELETE FROM slack_import_jobs WHERE id LIKE 'due-%'",
    "DELETE FROM slack_channel_syncs WHERE slack_channel_id LIKE 'due-%'",
]

class Session:
    """Keep psql open so repeated plans use the same connection and prepared SQL."""

    def __enter__(self):
        env = {**os.environ, **connection_env}
        self.proc = subprocess.Popen(
            ["psql", "-qXAt", "-v", "ON_ERROR_STOP=1"],
            env=env, stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True,
        )
        self.execute("SELECT 1")
        return self

    def __exit__(self, *_):
        self.proc.stdin.close()
        self.proc.wait()

    def execute(self, sql, *numbers):
        if numbers:
            sql = sql % tuple(numbers)
        self.proc.stdin.write(sql.strip() + ";\n\\echo __end_integration_queue__\n")
        self.proc.stdin.flush()
        rows = []
        for line in self.proc.stdout:
            if line.rstrip() == "__end_integration_queue__":
                return "\n".join(rows)
            rows.append(line.rstrip())
        raise RuntimeError(f"psql exited while running: {sql}")


def nodes(plan):
    yield plan
    for child in plan.get("Plans", ()):
        yield from nodes(child)


def verify(name, expected, largest_heap_fetches):
    with Session() as conn:
        conn.execute("PREPARE sample AS " + queries[name])
        for mode in ("force_custom_plan", "force_generic_plan"):
            conn.execute("SET plan_cache_mode = " + mode)
            for attempt in range(2):
                plan = json.loads(conn.execute(
                    "EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) EXECUTE sample"
                ))[0]
                scans = [node for node in nodes(plan["Plan"]) if "Relation Name" in node]
                active = [scan for scan in scans if scan["Actual Loops"]]
                assert not any(
                    "Sort" in node["Node Type"] and node["Actual Loops"]
                    for node in nodes(plan["Plan"])
                ), plan
                if expected is None:
                    assert len(scans) == 2 and not active, plan
                else:
                    assert sorted(scan.get("Index Name") for scan in active) == sorted(domains[name]), plan
                    for scan in active:
                        assert scan["Actual Loops"] == 1, plan
                        assert scan["Actual Rows"] + scan.get("Rows Removed by Filter", 0) <= 101, plan
                        assert scan.get("Heap Fetches", 0) <= largest_heap_fetches, plan
                blocks = plan["Plan"]["Shared Hit Blocks"] + plan["Plan"]["Shared Read Blocks"]
                if expected is None:
                    assert blocks <= 128, plan
                print(
                    stage, name, mode, attempt + 1, "value", expected,
                    "rows", [scan["Actual Rows"] for scan in active],
                    "heap fetches", [scan.get("Heap Fetches", 0) for scan in active],
                    "buffers", blocks, "planning ms", plan["Planning Time"],
                    "execution ms", plan["Execution Time"],
                    flush=True,
                )
                if directory := os.environ.get("INTEGRATION_QUEUE_PLAN_DIR"):
                    output = pathlib.Path(directory)
                    output.mkdir(parents=True, exist_ok=True)
                    key = f"{name}-{expected}-{stage}-{mode}-{attempt}"
                    (output / f"{key}.json").write_text(json.dumps(plan, indent=2))
            assert json.loads(conn.execute("EXECUTE sample")) == expected


def verify_both(expected, largest_heap_fetches=0):
    for name in domains:
        verify(name, expected, largest_heap_fetches)


def complete_due(fixture):
    # Keep invisible entries in the old index ranges. No VACUUM between this
    # write and the check; the plans must account for visits to dead tuples.
    fixture.execute("UPDATE apub_deliveries SET delivered_at=now() WHERE id LIKE 'due-%'")
    fixture.execute("UPDATE slack_import_jobs SET status='completed' WHERE id LIKE 'due-%'")
    fixture.execute("DELETE FROM apub_media_blurhash_queue WHERE post_id LIKE 'due-%'")
    fixture.execute("UPDATE slack_channel_syncs SET available_at=now()+interval '1 year' WHERE slack_channel_id LIKE 'due-%'")


def add_due_rows(fixture, count):
    for statement in add_due:
        fixture.execute(statement, count)


def clear_due_rows(fixture):
    for statement in clear_due:
        fixture.execute(statement)


with Session() as fixture:
    print(fixture.execute("SELECT version()"), flush=True)
    if fixture.execute("SELECT current_database()") != "zoo_integration_queue_budget":
        raise RuntimeError("Use a disposable database named zoo_integration_queue_budget")
    for table in fixtures:
        if fixture.execute(f"SELECT EXISTS(SELECT 1 FROM {table})") != "f":
            raise RuntimeError(f"Expected an empty fixture table: {table}")
    fixture.execute("SET session_replication_role=replica")
    for statement in fixtures.values():
        fixture.execute(statement, 1, 3000)
    for table in fixtures:
        fixture.execute("ANALYZE " + table)
    stage = "small-empty"
    verify_both(0)
    stage = "small-exact"
    add_due_rows(fixture, 50)
    verify_both(100, 101)
    clear_due_rows(fixture)
    add_due_rows(fixture, 51)
    stage = "small-completed"
    complete_due(fixture)
    verify_both(0, 101)
    clear_due_rows(fixture)
    stage = "small-capped"
    add_due_rows(fixture, 150)
    verify_both(101, 256)
    clear_due_rows(fixture)

    # 4,000 padded rows per relation exercise the same physical guard cheaply
    # in CI. The optional scale run uses ordinary rows and checks both sizes.
    scale = os.environ.get("INTEGRATION_QUEUE_SCALE") == "1"
    for size in ((300_000, 1_000_000) if scale else (4_000,)):
        stage = f"oversized-active-{size}"
        add_due_rows(fixture, size)
        if not scale:
            for table, column, key, value in (
                ("apub_deliveries", "payload", "id", "repeat(md5(id),40)"),
                ("apub_media_blurhash_queue", "image_retry_counts", "post_id", "to_jsonb(repeat(md5(post_id),40))"),
                ("slack_import_jobs", "analysis", "id", "repeat(md5(id),40)"),
                ("slack_channel_syncs", "last_error", "slack_channel_id", "repeat(md5(slack_channel_id),40)"),
            ):
                fixture.execute(f"UPDATE {table} SET {column}={value} WHERE {key} LIKE 'due-%'")
        verify_both(None)
        stage = f"oversized-completed-{size}"
        complete_due(fixture)
        verify_both(None)
        clear_due_rows(fixture)
