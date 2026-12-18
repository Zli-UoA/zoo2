#!/usr/bin/env python3
"""Exercise the production queue SQL on a disposable database with the full schema."""
import concurrent.futures
import json
import os
import subprocess
import pathlib
import statistics
import time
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
           CASE WHEN (n %% 4)=0 THEN '2030-01-01 UTC'::timestamptz ELSE '2000-01-01 UTC' END,
           CASE WHEN (n %% 4)=0 THEN NULL ELSE '2000-01-01 UTC'::timestamptz END
        FROM generate_series(%s,%s) AS n
    """,
    "apub_media_blurhash_queue": """
        INSERT INTO apub_media_blurhash_queue (post_id,available_at)
        SELECT n::text,'2030-01-01 UTC' FROM generate_series(%s,%s) AS n
    """,
    "slack_import_jobs": """
        INSERT INTO slack_import_jobs (id,created_by,file_name,file_size,storage_key,status,available_at)
        SELECT n::text,'fixture','fixture.zip',1,'fixture',
           CASE WHEN (n %% 4)=0 THEN 'analyzing' ELSE 'completed' END,
           CASE WHEN (n %% 4)=0 THEN '2030-01-01 UTC'::timestamptz ELSE '2000-01-01 UTC' END
        FROM generate_series(%s,%s) AS n
    """,
    "slack_channel_syncs": """
        INSERT INTO slack_channel_syncs (team_id,slack_channel_id,available_at)
        SELECT 'fixture',n::text,'2030-01-01 UTC' FROM generate_series(%s,%s) AS n
    """,
}
add_due = [
    "INSERT INTO apub_deliveries(id,user_id,actor_id,payload,next_attempt_at) SELECT 'due-'||n,'fixture','fixture','{}','2000-01-01 UTC' FROM generate_series(1,%s) n",
    "INSERT INTO apub_media_blurhash_queue(post_id,available_at) SELECT 'due-'||n,'2000-01-01 UTC' FROM generate_series(1,%s) n",
    "INSERT INTO slack_import_jobs(id,created_by,file_name,file_size,storage_key,status,available_at) SELECT 'due-'||n,'fixture','fixture.zip',1,'fixture','importing','2000-01-01 UTC' FROM generate_series(1,%s) n",
    "INSERT INTO slack_channel_syncs(team_id,slack_channel_id,available_at) SELECT 'fixture','due-'||n,'2000-01-01 UTC' FROM generate_series(1,%s) n",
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


def summarize(values):
    values = sorted(values)
    return [
        round(statistics.median(values), 3),
        round(values[int((len(values) - 1) * 0.95)], 3),
        round(values[-1], 3),
    ]

def run_connection(name, concurrency, worker, expected, n, label):
    start = time.perf_counter()
    with Session() as conn:
        connect = (time.perf_counter() - start) * 1000
        sql = queries[name]
        plans = []
        for mode in ("force_custom_plan", "force_generic_plan"):
            conn.execute("SET plan_cache_mode = " + mode)
            prep_start = time.perf_counter()
            conn.execute("PREPARE sample AS " + sql)
            prepare = (time.perf_counter() - prep_start) * 1000
            for _ in range(30):
                start = time.perf_counter()
                plan = json.loads(conn.execute("EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) EXECUTE sample"))
                elapsed = (time.perf_counter() - start) * 1000
                data = plan[0]
                scans = [node for node in nodes(data["Plan"]) if "Relation Name" in node]
                assert sorted(s["Index Name"] for s in scans) == sorted(domains[name]), data
                assert not any("Sort" in node["Node Type"] for node in nodes(data["Plan"])), data
                for scan in scans:
                    assert scan["Actual Loops"] == 1, data
                    assert scan["Actual Rows"] + scan.get("Rows Removed by Filter", 0) <= 101, data
                blocks = data["Plan"]["Shared Hit Blocks"] + data["Plan"]["Shared Read Blocks"]
                assert blocks <= 240, data
                plans.append((mode, elapsed, data["Planning Time"], data["Execution Time"], blocks,
                              [s["Actual Rows"] for s in scans], connect, prepare))
                if os.environ.get("INTEGRATION_QUEUE_PLAN_DIR") and worker == 0 and concurrency == 1 and len(plans) in (1, 2, 31, 32):
                    output = pathlib.Path(os.environ["INTEGRATION_QUEUE_PLAN_DIR"])
                    output.mkdir(parents=True, exist_ok=True)
                    (output / f"{n}-{label}-{name}-{len(plans)}.json").write_text(json.dumps(data, indent=2))
            actual = conn.execute("EXECUTE sample")
            assert int(actual) == expected, (name, label, actual)
            conn.execute("DEALLOCATE sample")
        return plans

with Session() as fixture:
    version = fixture.execute("SELECT version()")
    print(version, flush=True)
    if fixture.execute("SELECT current_database()") != "zoo_integration_queue_budget":
        raise RuntimeError("Use a disposable database named zoo_integration_queue_budget")
    for table in fixtures:
        if fixture.execute(f"SELECT EXISTS(SELECT 1 FROM {table})") != "f":
            raise RuntimeError(f"Expected an empty fixture table: {table}")
    measurements = {}
    fixture.execute("SET session_replication_role=replica")
    for lo, hi in ((1, 300000), (300001, 1000000)):
        for statement in fixtures.values():
            fixture.execute(statement, lo, hi)
        for label, per_queue, expected in (("zero", 0, 0), ("small", 9, 18), ("capped", 800, 101)):
            if per_queue:
                for statement in add_due:
                    fixture.execute(statement, per_queue)
            for table in fixtures:
                fixture.execute("VACUUM (ANALYZE, INDEX_CLEANUP ON) " + table)
            for name in domains:
                for nconn in (1, 8):
                    with concurrent.futures.ThreadPoolExecutor(nconn) as executor:
                        all_plans = list(executor.map(
                            lambda worker: run_connection(name, nconn, worker, expected, hi, label),
                            range(nconn),
                        ))
                    result = [row for conn in all_plans for row in conn]
                    maximum_buffers = max(row[4] for row in result)
                    comparison = (label, name, nconn)
                    if lo == 1:
                        measurements[comparison] = maximum_buffers
                    else:
                        # Permit extra B-tree levels and first execution reads.
                        assert maximum_buffers <= measurements[comparison] + 16, (comparison, maximum_buffers)
                    first = all_plans[0][0]
                    print(hi, label, name, nconn, "rows", first[5], "buffers", maximum_buffers,
                        "first roundtrip/planning/execution/connect/prepare", list(first[1:4]) + list(first[6:]),
                        "roundtrip", summarize([row[1] for row in result]),
                        "planning", summarize([row[2] for row in result]),
                        "execution", summarize([row[3] for row in result]), flush=True)
            if per_queue:
                for statement in clear_due:
                    fixture.execute(statement)
