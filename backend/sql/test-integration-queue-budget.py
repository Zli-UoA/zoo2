#!/usr/bin/env python3
"""Exercise the production queue SQL on a disposable database with the full schema."""
import concurrent.futures
import json
import os
import subprocess
import pathlib
import re
import statistics
import sys
import threading
import time

root = pathlib.Path(__file__).resolve().parents[2]
sys.path.insert(0, str(root / "infra/db/tests"))
from local_test_postgres import local_test_connection

url, connection_env = local_test_connection(
    os.environ["INTEGRATION_QUEUE_TEST_DATABASE_URL"], "zoo_integration_queue_budget"
)
psql = ["psql", url, "-qXAt", "-v", "ON_ERROR_STOP=1"]
domains = ("federation", "slack")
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

    def __init__(self, *, timeout=None):
        self.timeout = timeout

    def __enter__(self):
        self.proc = subprocess.Popen(
            psql, env=connection_env, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
            text=True,
        )
        try:
            self.execute("SELECT 1", timeout=10)
            if self.timeout is not None:
                self.execute(f"SET statement_timeout='{self.timeout * 0.8:g}s'")
        except BaseException:
            self.__exit__()
            raise
        return self

    def __exit__(self, *_):
        try:
            self.proc.stdin.close()
            self.proc.wait(timeout=10)
        except (BrokenPipeError, subprocess.TimeoutExpired):
            self.proc.kill()
            self.proc.wait()
        finally:
            self.proc.stdout.close()

    def execute(self, sql, *numbers, timeout=None, operation=None):
        if numbers:
            sql = sql % tuple(numbers)
        deadline = self.timeout if timeout is None else timeout
        expired = threading.Event()

        def stop():
            expired.set()
            self.proc.kill()

        alarm = None if deadline is None else threading.Timer(deadline, stop)
        if alarm is not None:
            alarm.start()
        rows = []
        complete = False
        try:
            self.proc.stdin.write(sql.strip() + ";\n\\echo __end_integration_queue__\n")
            self.proc.stdin.flush()
            for line in self.proc.stdout:
                if line.rstrip() == "__end_integration_queue__":
                    complete = True
                    break
                rows.append(line.rstrip())
        except BrokenPipeError:
            pass
        finally:
            if alarm is not None:
                alarm.cancel()
                alarm.join()
        if expired.is_set():
            self.proc.wait()
            raise TimeoutError(f"psql exceeded {deadline}s while running: {operation or sql}")
        if not complete:
            raise RuntimeError(f"psql exited while running: {operation or sql}\n" + "\n".join(rows))
        return "\n".join(rows)


def complete_due(fixture):
    # Keep invisible entries in the old index ranges. No VACUUM between this
    # write and the check; the plans must account for visits to dead tuples.
    fixture.execute("UPDATE apub_deliveries SET delivered_at=now() WHERE id LIKE 'due-%'")
    fixture.execute("UPDATE slack_import_jobs SET status='completed' WHERE id LIKE 'due-%'")
    fixture.execute("DELETE FROM apub_media_blurhash_queue WHERE post_id LIKE 'due-%'")
    fixture.execute("UPDATE slack_channel_syncs SET available_at=now()+interval '1 year' WHERE slack_channel_id LIKE 'due-%'")


def clear_due_rows(fixture):
    for statement in clear_due:
        fixture.execute(statement)


def scan_stats(db):
    rows = db.execute("""
        SELECT relname, seq_scan, idx_scan, idx_tup_fetch
        FROM pg_stat_xact_user_tables WHERE relname IN (
          'apub_deliveries','apub_media_blurhash_queue','slack_import_jobs','slack_channel_syncs',
          'apub_delivery_due_counts','apub_media_due_counts','slack_zip_due_counts','slack_sync_due_counts'
        )
    """)
    return {name: tuple(map(int, values)) for name, *values in (line.split("|") for line in rows.splitlines())}


def profile(stage, expected):
    for name in domains:
        with Session() as db:
            db.execute("PREPARE sample AS " + queries[name])
            for mode in ("force_custom_plan", "force_generic_plan"):
                db.execute("SET plan_cache_mode = " + mode)
                for attempt in range(2):
                    db.execute("BEGIN")
                    before = scan_stats(db)
                    result = json.loads(db.execute(
                        "EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) EXECUTE sample"
                    ))[0]
                    after = scan_stats(db)
                    stats = {table: tuple(x - y for x, y in zip(row, before[table])) for table, row in after.items()}
                    for table, (seq, scans, heap) in stats.items():
                        if table in fixtures:
                            assert (seq, scans, heap) == (0, 0, 0), stats
                        else:
                            assert seq == 0 and scans <= 32 and heap <= 256, stats
                    blocks = result["Plan"]["Shared Hit Blocks"] + result["Plan"]["Shared Read Blocks"]
                    assert blocks <= 1600, result
                    assert int(db.execute("EXECUTE sample")) == expected, (name, stage, expected)
                    db.execute("COMMIT")
                    print(stage, name, mode, attempt, "due", expected, "buffers", blocks,
                          "execution ms", result["Execution Time"], stats, flush=True)
                    if directory := os.environ.get("INTEGRATION_QUEUE_PLAN_DIR"):
                        output = pathlib.Path(directory)
                        output.mkdir(parents=True, exist_ok=True)
                        (output / f"{stage}-{name}-{mode}-{attempt}.json").write_text(json.dumps(
                            {"execution": result, "transaction_scans": stats}, indent=2
                        ))


projection = {
    "apub_deliveries": "apub_delivery_due_counts",
    "apub_media_blurhash_queue": "apub_media_due_counts",
    "slack_import_jobs": "slack_zip_due_counts",
    "slack_channel_syncs": "slack_sync_due_counts",
}
moves_to_due = (
    "UPDATE apub_deliveries SET next_attempt_at=now() WHERE id LIKE 'due-%' AND delivered_at IS NULL",
    "UPDATE apub_media_blurhash_queue SET available_at=now() WHERE post_id LIKE 'due-%'",
    "UPDATE slack_import_jobs SET available_at=now() WHERE id LIKE 'due-%' AND status='importing'",
    "UPDATE slack_channel_syncs SET available_at=now() WHERE slack_channel_id LIKE 'due-%'",
)


def plan_nodes(plan):
    yield plan
    for child in plan.get("Plans", []):
        yield from plan_nodes(child)


def logged_plans(output):
    return [
        json.JSONDecoder().raw_decode(output[match.end():])[0]
        for match in re.finditer(r"(?m)^NOTICE: +duration: .* plan:\n(?=\{)", output)
    ]


def check_empty_writes(db):
    journal = "public.integration_queue_changes"
    key_columns = ("id", "post_id", "id", "slack_channel_id")
    for table, key, insert in zip(projection, key_columns, add_due, strict=True):
        empty = (
            insert.replace("generate_series(1,%s)", "generate_series(1,0)"),
            f"UPDATE {table} SET {key} = {key} WHERE false",
            f"DELETE FROM {table} WHERE false",
        )
        for statement in empty:
            db.execute("BEGIN")
            db.execute("SET LOCAL session_replication_role = origin")
            db.execute(statement)
            # Empty statements also let the normal federation and FK triggers run.
            assert db.execute("SELECT pg_current_xact_id_if_assigned() IS NULL") == "t", (table, statement)
            db.execute("SET auto_explain.log_min_duration = 0")
            assert not logged_plans(db.execute("COMMIT")), (table, statement)
            db.execute("SET auto_explain.log_min_duration = -1")

        db.execute("BEGIN")
        db.execute(insert, 1)
        pending = f"SELECT sequence,tick,delta FROM {journal} ORDER BY sequence"
        before = db.execute(pending).splitlines()
        assert len(before) == 2 and before[0] == "0||", table
        for statement in empty:
            db.execute(statement)
        db.execute(f"UPDATE {table} SET queue_status_tracked = true WHERE {key} = 'due-1'")
        assert before == db.execute(pending).splitlines(), table
        db.execute("COMMIT")
        assert db.execute(f"SELECT public.integration_queue_due('public.{projection[table]}',now())") == "1", table
        db.execute(f"DELETE FROM {table} WHERE {key} = 'due-1'")
        assert db.execute(f"SELECT count(*) FROM {journal}") == "0", table


def check_reset_visibility(writer):
    for (table, target), insert in zip(projection.items(), add_due, strict=True):
        due = f"SELECT public.integration_queue_due('public.{target}',now())"
        truncate = f"TRUNCATE {table} CASCADE"
        writer.execute(insert, 1)
        with Session(timeout=10) as reader:
            reader.execute("BEGIN ISOLATION LEVEL REPEATABLE READ")
            reader.execute("SELECT pg_current_snapshot()")
            writer.execute("BEGIN", timeout=10)
            writer.execute(truncate, timeout=10)
            writer.execute(insert, 2, timeout=10)
            writer.execute("COMMIT", timeout=10, operation=f"{table} reset COMMIT")
            assert reader.execute(due) == "1", table
            reader.execute("COMMIT")
        assert writer.execute(due) == "2", table
        writer.execute(truncate, timeout=10)
        assert writer.execute(due) == "0", table


def write_plan_stats(statement_log, commit_log, statement, table, target, jobs, completion):
    statement_plans, commit_plans = map(logged_plans, (statement_log, commit_log))
    plans = statement_plans + commit_plans
    by_step = {}
    journal = "public.integration_queue_changes"
    for entry in plans:
        query = " ".join(entry["Query Text"].split())
        if query.startswith(f"INSERT INTO {journal}(writer,target,tick,shard,delta)"):
            step = "stage"
        elif query.startswith(f"INSERT INTO {journal}(writer,sequence)"):
            step = "defer" if "NEW.writer" in query else "sentinel"
        elif query.startswith("SELECT target, bool_or") and journal in query:
            step = "group"
        elif query.startswith("WITH changes AS MATERIALIZED") and f"public.{target} AS counts" in query:
            step = "apply"
        elif query.startswith(f"DELETE FROM {journal}"):
            step = "cleanup"
        else:
            continue
        assert step not in by_step, (table, step, entry)
        assert (entry in statement_plans) == (step in {"stage", "sentinel"}), (table, step, entry)
        by_step[step] = entry["Plan"]
    assert set(by_step) == {"stage", "sentinel", "defer", "group", "apply", "cleanup"}, (table, plans)

    # UPDATE can contribute an old and a new schedule. Sentinels add two
    # entries per transaction; each nonzero delta expands to 32 prefixes.
    deltas = jobs * (2 if completion and table == "slack_channel_syncs" else 1)
    visited = {}
    buffers = {}
    for step, root_plan in by_step.items():
        nodes = list(plan_nodes(root_plan))
        buffers[step] = root_plan["Shared Hit Blocks"] + root_plan["Shared Read Blocks"]
        for node in nodes:
            name = node.get("Relation Name")
            assert name in {None, "integration_queue_changes", target}, (table, step, node)
            rows = node["Actual Loops"] * (node["Actual Rows"]
                + node.get("Rows Removed by Filter", 0) + node.get("Rows Removed by Index Recheck", 0))
            assert rows <= 32 * deltas, (table, step, node)
            if node["Node Type"] == "Named Tuplestore Scan":
                assert rows == jobs, (table, step, node)
            if name == "integration_queue_changes" and node["Node Type"] != "ModifyTable":
                assert any(
                    access.get("Index Name") == "integration_queue_changes_pkey"
                    and "(writer = " in access.get("Index Cond", "")
                    for access in plan_nodes(node)
                ), (table, step, node)
                assert rows <= deltas + 2, (table, step, node)
                visited[step] = rows
        assert root_plan.get("Temp Written Blocks", 0) == 0, (table, step, root_plan)
    assert set(visited) == {"group", "apply", "cleanup"}, (table, visited)
    apply = by_step["apply"]
    apply_input = apply["Tuples Inserted"] + apply["Conflicting Tuples"]
    assert 0 < apply_input <= 32 * deltas, (table, apply_input)
    # Count each executor plan once. Parent DML and the PERFORM wrapper
    # also include child accesses and would double-count these blocks.
    for step, count in buffers.items():
        limit = 24 * deltas * 32 + 64 if step == "apply" else 96
        assert count <= limit, (table, step, count, limit)

    # Report existing source DML separately. It includes the immediate
    # trigger and can choose a scheduling index to locate the source rows.
    source, = (entry["Plan"] for entry in statement_plans
               if entry["Query Text"].strip().rstrip(";") == statement)
    assert source["Relation Name"] == table
    source_blocks = source["Shared Hit Blocks"] + source["Shared Read Blocks"]
    return buffers, visited, apply_input, source_blocks, plans


def check_write_budget(db, sizes):
    jobs = 8
    for table, target in projection.items():
        key = {
            "apub_deliveries": "id", "apub_media_blurhash_queue": "post_id",
            "slack_import_jobs": "id", "slack_channel_syncs": "slack_channel_id",
        }[table]
        extra_key = "team_id='fixture' AND " if table == "slack_channel_syncs" else ""
        finish = {
            "apub_deliveries": "UPDATE apub_deliveries SET delivered_at=now()",
            "apub_media_blurhash_queue": "DELETE FROM apub_media_blurhash_queue",
            "slack_import_jobs": "UPDATE slack_import_jobs SET status='completed'",
            "slack_channel_syncs": "UPDATE slack_channel_syncs SET available_at=available_at+interval '2 years'",
        }[table]
        enqueue = add_due[list(projection).index(table)].replace("'due-'||n", "'write-'||lpad(n::text,7,'0')")
        enqueue = enqueue.replace(
            "now() - interval '1 day'", "current_date - interval '1 day' + n * interval '4 microseconds'"
        )

        def insert(first, last):
            return enqueue.replace("generate_series(1,%s)", f"generate_series({first},{last})")

        def complete(first, last):
            return f"{finish} WHERE {extra_key}{key} BETWEEN 'write-{first:07}' AND 'write-{last:07}'"

        probe_first = 1_100_001
        probe_last = probe_first + jobs - 1
        probe_ids = ",".join(f"'write-{n:07}'" for n in range(probe_first, probe_last + 1))
        finish_probe = f"{finish} WHERE {extra_key}{key} IN ({probe_ids})"

        def due(expected, *, timeout=None):
            assert db.execute(
                f"SELECT public.integration_queue_due('public.{target}',now())", timeout=timeout
            ) == str(expected)

        previous = previous_buckets = 0
        baseline = {}
        for size in sizes:
            for first in range(previous + 1, size + 1, 10_000):
                last = min(size, first + 9_999)
                db.execute(insert(first, last))
                db.execute(complete(first, last))
                # Reclaim the ephemeral journal between history batches.
                # Neither source nor projection is vacuumed during the check.
                db.execute("VACUUM public.integration_queue_changes")
            due(0)
            buckets, bytes_ = map(int, db.execute(
                f"SELECT count(*), pg_relation_size('{target}') FROM {target}"
            ).split("|"))
            assert buckets - previous_buckets >= size - previous, (table, size, buckets, previous_buckets)
            print("write fixture", table, "history", size, "buckets", buckets, "heap bytes", bytes_, flush=True)
            db.execute(f"ANALYZE {table}; ANALYZE {target}; ANALYZE public.integration_queue_changes")

            # The journal has unrelated entries (uncommitted, and therefore
            # invisible to scans of this writer). Never force plans in psql.
            with Session(timeout=10) as other:
                other.execute("SET session_replication_role=replica")
                other.execute("BEGIN")
                other.execute(insert(1_500_001, 1_503_000))
                for operation, statement, expected in (
                    ("enqueue", insert(probe_first, probe_last), jobs),
                    ("complete", finish_probe, 0),
                ):
                    db.execute("SET auto_explain.log_min_duration = 0", timeout=10)
                    db.execute("BEGIN", timeout=10)
                    db.execute("SET LOCAL statement_timeout='8s'", timeout=10)
                    start = time.perf_counter()
                    statement_log = db.execute(statement, timeout=10)
                    before_commit = time.perf_counter()
                    commit_log = db.execute("COMMIT", timeout=10, operation=f"{table} {operation} COMMIT")
                    committed = time.perf_counter()
                    db.execute("SET auto_explain.log_min_duration = -1", timeout=10)
                    buffers, visits, upsert, source_blocks, plans = write_plan_stats(
                        statement_log, commit_log, statement, table, target, jobs, operation == "complete"
                    )
                    due(expected, timeout=10)
                    if operation in baseline:
                        for step, count in buffers.items():
                            # Allow a new B-tree level per index visit plus
                            # page splits. The visit/upsert limits stay fixed.
                            prior = baseline[operation][step]
                            allowance = 4 * upsert + 32 if step == "apply" else 32
                            assert count <= prior + allowance, (table, size, step, count, prior, allowance)
                    else:
                        baseline[operation] = buffers
                    print("write profile", table, size, operation, "journal rows", visits,
                          "upsert input", upsert, "buffers", buffers, "statement buffers", source_blocks,
                          "statement/commit ms",
                          round((before_commit - start) * 1000, 3), round((committed - before_commit) * 1000, 3),
                          flush=True)
                    if directory := os.environ.get("INTEGRATION_QUEUE_PLAN_DIR"):
                        output = pathlib.Path(directory)
                        output.mkdir(parents=True, exist_ok=True)
                        (output / f"write-{size}-{table}-{operation}.json").write_text(json.dumps(plans, indent=2))
                other.execute("ROLLBACK")
            assert db.execute("SELECT count(*) FROM public.integration_queue_changes") == "0"
            db.execute(f"DELETE FROM {table} WHERE {extra_key}{key} LIKE 'write-11%'")
            previous, previous_buckets = size, buckets
        db.execute(f"TRUNCATE {table} CASCADE")
        assert db.execute(f"SELECT count(*) FROM {target}") == "0"


def reverse_order_writers():
    def delivery(db, label, position, shard):
        prefix = f"paired-{label}-{position}"
        db.execute(f"""
          INSERT INTO apub_deliveries(id,user_id,actor_id,payload)
          SELECT id,'fixture','{prefix}','{{}}'
          FROM (SELECT '{prefix}-'||n AS id FROM generate_series(1,128) AS n) AS candidates
          WHERE (hashtextextended(id,0) & 7)={shard}
          ORDER BY id LIMIT 1
        """)

    with Session(timeout=10) as admin, concurrent.futures.ThreadPoolExecutor(2) as pool:
        combined = admin.execute("SELECT to_regclass('public.apub_delivery_heads')") != ""
        if combined:
            admin.execute("ALTER TABLE apub_media_blurhash_queue ENABLE ALWAYS TRIGGER apub_media_schedule_order")
            for event in ("insert", "update", "delete"):
                admin.execute(f"ALTER TABLE apub_deliveries ENABLE ALWAYS TRIGGER apub_queue_radix_delivery_{event}")
                admin.execute(f"ALTER TABLE apub_media_blurhash_queue ENABLE ALWAYS TRIGGER apub_queue_radix_media_{event}")
            admin.execute("ALTER TABLE apub_delivery_head_changes ENABLE ALWAYS TRIGGER apub_delivery_heads_sync")
        timings = []
        for round_number in range(15):
            rendezvous = threading.Barrier(2, timeout=5)

            def write(label, first):
                with Session(timeout=10) as db:
                    db.execute("SET session_replication_role=replica")
                    db.execute("SET statement_timeout='5s'")
                    db.execute("BEGIN")
                    # Reverse table order as well as shard order. In the
                    # combined tree one transaction thus stages heads first
                    # and the other stages aggregate counts first.
                    start = time.perf_counter()
                    zip_job = (
                        "INSERT INTO slack_import_jobs(id,created_by,status,file_name,file_size,storage_key) "
                        f"VALUES ('paired-{label}','fixture','analyzing','fixture.zip',1,'fixture')"
                    )
                    sync_job = (
                        "INSERT INTO slack_channel_syncs(team_id,slack_channel_id) "
                        f"VALUES ('fixture','paired-{label}')"
                    )
                    if first == 1:
                        db.execute(zip_job)
                        db.execute(sync_job)
                        db.execute(
                            "INSERT INTO apub_media_blurhash_queue(post_id) "
                            f"VALUES ('paired-{label}')"
                        )
                    delivery(db, label, 1, first)
                    rendezvous.wait()
                    delivery(db, label, 2, 1 - first)
                    if first == 0:
                        db.execute(
                            "INSERT INTO apub_media_blurhash_queue(post_id) "
                            f"VALUES ('paired-{label}')"
                        )
                    if first == 0:
                        db.execute(sync_job)
                        db.execute(zip_job)
                    before_commit = time.perf_counter()
                    db.execute("COMMIT")
                    return ((before_commit - start) * 1000, (time.perf_counter() - before_commit) * 1000)

            writers = [pool.submit(write, f"{round_number}-{first}", first) for first in (0, 1)]
            timings.extend(writer.result(timeout=12) for writer in writers)
        assert admin.execute("SELECT count(*) FROM apub_deliveries WHERE id LIKE 'paired-%'") == "60"
        assert admin.execute("SELECT count(DISTINCT actor_id) FROM apub_deliveries WHERE id LIKE 'paired-%'") == "60"
        assert admin.execute("SELECT public.activitypub_queue_due()") == "90"
        assert admin.execute("SELECT public.slack_queue_due()") == "60"

        # A commit on a shared shard must not wait for another writer that
        # has finished its statement but still holds an open transaction.
        with Session(timeout=10) as open_writer:
            open_writer.execute("SET session_replication_role=replica")
            open_writer.execute("BEGIN")
            delivery(open_writer, "open", 1, 0)

            def unrelated():
                with Session(timeout=10) as db:
                    db.execute("SET session_replication_role=replica")
                    db.execute("SET statement_timeout='2s'")
                    delivery(db, "independent", 1, 0)

            pool.submit(unrelated).result(timeout=5)
            assert admin.execute("SELECT public.activitypub_queue_due()") == "91"
            open_writer.execute("ROLLBACK")

        with Session(timeout=10) as completing:
            completing.execute("SET session_replication_role=replica")
            completing.execute("BEGIN")
            completing.execute("UPDATE apub_deliveries SET delivered_at=now() WHERE actor_id='paired-independent-1'")
            pool.submit(unrelated_after_completion, delivery).result(timeout=5)
            assert admin.execute("SELECT public.activitypub_queue_due()") == "92"
            completing.execute("COMMIT")
        assert admin.execute("SELECT public.activitypub_queue_due()") == "91"
        if combined:
            assert admin.execute("SELECT count(*) FROM public.apub_delivery_heads WHERE actor_id LIKE 'paired-%'") == "61"
            # While a head flush waits, an unrelated writer can still
            # commit on the same counter shard.
            with Session(timeout=10) as writer, Session(timeout=10) as head_lock:
                writer.execute("SET session_replication_role=replica")
                writer.execute("SET statement_timeout='5s'")
                pid = int(writer.execute("SELECT pg_backend_pid()"))
                head_lock.execute("BEGIN")
                head_lock.execute(
                    "INSERT INTO public.apub_delivery_heads(user_id,actor_id) VALUES ('fixture','paired-head-wait-1')"
                )
                writer.execute("BEGIN")
                writer.execute("INSERT INTO apub_media_blurhash_queue(post_id) VALUES ('paired-head-wait')")
                delivery(writer, "head-wait", 1, 0)
                committing = pool.submit(writer.execute, "COMMIT")
                for _ in range(100):
                    if admin.execute(f"SELECT cardinality(pg_blocking_pids({pid})) > 0") == "t":
                        break
                    time.sleep(0.01)
                else:
                    raise AssertionError("head writer did not wait on the locked recipient")
                pool.submit(unrelated_after_head_wait, delivery).result(timeout=5)
                head_lock.execute("COMMIT")
                committing.result(timeout=5)
            assert admin.execute("SELECT public.activitypub_queue_due()") == "94"

        def percentile(values):
            ordered = sorted(values)
            return [round(statistics.median(ordered), 3), round(ordered[28], 3), round(ordered[-1], 3)]

        print("reverse writers statement ms", percentile([a for a, _ in timings]),
              "commit ms", percentile([b for _, b in timings]), flush=True)

        admin.execute("SET session_replication_role=replica")
        admin.execute("DELETE FROM apub_deliveries WHERE id LIKE 'paired-%'")
        admin.execute("DELETE FROM apub_media_blurhash_queue WHERE post_id LIKE 'paired-%'")
        admin.execute("DELETE FROM slack_import_jobs WHERE id LIKE 'paired-%'")
        admin.execute("DELETE FROM slack_channel_syncs WHERE slack_channel_id LIKE 'paired-%'")
        assert admin.execute("SELECT public.activitypub_queue_due()") == "0"
        assert admin.execute("SELECT public.slack_queue_due()") == "0"
        assert admin.execute("SELECT count(*) FROM public.integration_queue_changes") == "0"
        if combined:
            assert admin.execute("SELECT count(*) FROM public.apub_delivery_head_changes") == "0"
            assert admin.execute("SELECT count(*) FROM public.apub_queue_radix_changes") == "0"


def unrelated_after_completion(delivery):
    with Session(timeout=10) as db:
        db.execute("SET session_replication_role=replica")
        db.execute("SET statement_timeout='2s'")
        delivery(db, "after-completion", 1, 0)



def unrelated_after_head_wait(delivery):
    with Session(timeout=10) as db:
        db.execute("SET session_replication_role=replica")
        db.execute("SET statement_timeout='2s'")
        delivery(db, "head-independent", 1, 0)


def check_repair():
    with Session(timeout=10) as db:
        db.execute("SET session_replication_role=replica")
        # A restored row can be untracked; a manually damaged bucket can
        # also be wrong for rows already present in the projection.
        db.execute("ALTER TABLE apub_media_blurhash_queue DISABLE TRIGGER track_apub_media_due_counts")
        db.execute("ALTER TABLE apub_media_blurhash_queue DISABLE TRIGGER insert_apub_media_due_counts")
        db.execute("INSERT INTO apub_media_blurhash_queue(post_id) VALUES ('restored')")
        db.execute("ALTER TABLE apub_media_blurhash_queue ENABLE ALWAYS TRIGGER track_apub_media_due_counts")
        db.execute("ALTER TABLE apub_media_blurhash_queue ENABLE ALWAYS TRIGGER insert_apub_media_due_counts")
        db.execute("UPDATE apub_media_due_counts SET n0=n0+1")
        db.execute("SET session_replication_role=origin")
        verify = "SELECT * FROM public.integration_queue_reconcile('apub_media_blurhash_queue'"
        buckets, untracked = map(int, db.execute(verify + ")").split("|"))
        assert buckets > 0 and untracked == 1
        db.execute("BEGIN")
        assert db.execute(verify + ",true)") == f"{buckets}|1"
        # The source lock must protect replacement until it commits. A
        # different queue can still complete while maintenance is open.
        blocked = subprocess.run(
            [*psql, "-c",
             "SET lock_timeout='100ms'; DELETE FROM apub_media_blurhash_queue WHERE post_id='restored'"],
            env=connection_env, capture_output=True, text=True, timeout=5,
        )
        assert blocked.returncode and "lock timeout" in blocked.stderr, blocked.stderr
        with Session(timeout=10) as unrelated:
            unrelated.execute("SET lock_timeout='250ms'")
            unrelated.execute("SET session_replication_role=replica")
            unrelated.execute("INSERT INTO slack_channel_syncs(team_id,slack_channel_id) VALUES ('fixture','repair-independent')")
            assert unrelated.execute("SELECT public.slack_queue_due()") == "1"
            unrelated.execute("DELETE FROM slack_channel_syncs WHERE slack_channel_id='repair-independent'")
        db.execute("COMMIT")
        assert db.execute("SELECT public.activitypub_queue_due()") == "1"
        assert db.execute(verify + ",true)") == "0|0"
        db.execute("DELETE FROM apub_media_blurhash_queue WHERE post_id='restored'")
        assert db.execute("SELECT public.activitypub_queue_due()") == "0"
        db.execute("BEGIN")
        db.execute("CREATE ROLE zoo_queue_budget_unprivileged")
        assert db.execute("""
          SELECT NOT has_function_privilege('zoo_queue_budget_unprivileged',
            'public.integration_queue_reconcile(regclass,boolean)','EXECUTE')
          AND NOT has_table_privilege('zoo_queue_budget_unprivileged',
            'public.integration_queue_changes','INSERT')
        """) == "t"
        db.execute("ROLLBACK")


with Session() as fixture:
    print(fixture.execute("SELECT version()"), flush=True)
    assert fixture.execute("SELECT current_database()") == "zoo_integration_queue_budget"
    for table in (*fixtures, *projection.values()):
        assert fixture.execute(f"SELECT EXISTS(SELECT 1 FROM {table})") == "f", table
        # Preserve the post-write heap and indexes for the immediate read.
        fixture.execute(f"ALTER TABLE {table} SET (autovacuum_enabled = false)")
    fixture.execute("ALTER TABLE integration_queue_changes ENABLE ALWAYS TRIGGER flush_integration_queue_changes")
    fixture.execute("SET session_replication_role=replica")
    sizes = (300_000, 1_000_000) if os.environ.get("INTEGRATION_QUEUE_SCALE") == "1" else (3000,)
    fixture.execute("""
        LOAD 'auto_explain';
        SET client_min_messages = notice;
        SET auto_explain.log_level = notice;
        SET auto_explain.log_format = json;
        SET auto_explain.log_analyze = on;
        SET auto_explain.log_buffers = on;
        SET auto_explain.log_timing = off;
        SET auto_explain.log_nested_statements = on
    """)
    for table, target in projection.items():
        for event in ("track", "insert", "update", "delete", "clear"):
            fixture.execute(f"ALTER TABLE {table} ENABLE ALWAYS TRIGGER {event}_{target}")
    check_reset_visibility(fixture)
    check_empty_writes(fixture)
    check_write_budget(fixture, sizes if len(sizes) > 1 else (300, 3000))
    previous = 0
    for size in sizes:
        # The original storage accumulates completed versions before migration.
        # Manufacture that history without firing application triggers or FKs.
        for table, target in projection.items():
            fixture.execute(f"ALTER TABLE {table} DISABLE TRIGGER track_{target}")
            for event in ("insert", "update", "delete"):
                fixture.execute(f"ALTER TABLE {table} DISABLE TRIGGER {event}_{target}")
        for table, statement in fixtures.items():
            fixture.execute(statement, previous + 1, size)
            if table in ("apub_media_blurhash_queue", "slack_channel_syncs"):
                fixture.execute(f"DELETE FROM {table}")
        fixture.execute("UPDATE apub_deliveries SET delivered_at=now() WHERE delivered_at IS NULL")
        fixture.execute("UPDATE slack_import_jobs SET status='completed' WHERE status='analyzing'")
        for table, target in projection.items():
            fixture.execute(f"ALTER TABLE {table} ENABLE ALWAYS TRIGGER track_{target}")
            for event in ("insert", "update", "delete"):
                fixture.execute(f"ALTER TABLE {table} ENABLE ALWAYS TRIGGER {event}_{target}")
        profile(f"{size}-history", 0)

        for statement in add_due:
            # Preserve the exact cutoff: first schedule in the future, then
            # move the same rows to the past through regular updates.
            fixture.execute(statement.replace("now() - interval '1 day'", "now() + interval '1 year'"), 50)
        profile(f"{size}-future", 0)
        for statement in moves_to_due:
            fixture.execute(statement)
        profile(f"{size}-100", 100)
        for statement in add_due:
            first = statement.replace("generate_series(1,%s)", "generate_series(51,%s)")
            fixture.execute(first, 150)
        profile(f"{size}-capped", 101)
        complete_due(fixture)
        profile(f"{size}-completed-before-vacuum", 0)
        clear_due_rows(fixture)
        if len(sizes) > 1:
            for statement in add_due:
                fixture.execute(statement, size)
            profile(f"{size}-bulk-active", 101)
            complete_due(fixture)
            profile(f"{size}-bulk-completion-before-vacuum", 0)
            clear_due_rows(fixture)
        previous = size

    def write_job(n, finishing=False, rollback=False):
        with Session(timeout=10) as connection:
            connection.execute("SET session_replication_role=replica")
            connection.execute("BEGIN")
            if finishing:
                for statement in (
                    "UPDATE apub_deliveries SET delivered_at=now() WHERE id='due-{n}'",
                    "DELETE FROM apub_media_blurhash_queue WHERE post_id='due-{n}'",
                    "UPDATE slack_import_jobs SET status='completed' WHERE id='due-{n}'",
                    "UPDATE slack_channel_syncs SET available_at=now()+interval '1 year' WHERE slack_channel_id='due-{n}'",
                ):
                    connection.execute(statement.format(n=n))
            else:
                for statement in add_due:
                    connection.execute(statement.replace("generate_series(1,%s)", f"generate_series({n},{n})"))
            connection.execute("ROLLBACK" if rollback else "COMMIT")

    write_job(1000, rollback=True)
    profile("rolled-back-write", 0)
    with concurrent.futures.ThreadPoolExecutor(8) as workers:
        list(workers.map(write_job, range(1001, 1009)))
        profile("concurrent-enqueue", 16)
        list(workers.map(lambda n: write_job(n, finishing=True), range(1001, 1009)))
    profile("concurrent-completion", 0)

    # Check inclusion at exactly the stored microsecond. UPSERT must replace
    # the old deadline, and DO NOTHING must not count a conflicting insert.
    fixture.execute("""
        INSERT INTO apub_media_blurhash_queue(post_id,available_at)
        VALUES ('boundary','2000-01-01 00:00:00.000001+00')
        ON CONFLICT DO NOTHING
    """)
    fixture.execute("""
        INSERT INTO apub_media_blurhash_queue(post_id,available_at)
        VALUES ('boundary','1999-12-31 23:59:59.999999+00')
        ON CONFLICT DO NOTHING
    """)
    assert fixture.execute("""
        SELECT public.integration_queue_due('public.apub_media_due_counts','2000-01-01 00:00:00+00')
    """) == "0"
    assert fixture.execute("""
        SELECT public.integration_queue_due('public.apub_media_due_counts','2000-01-01 00:00:00.000001+00')
    """) == "1"
    fixture.execute("""
        INSERT INTO apub_media_blurhash_queue(post_id,available_at)
        VALUES ('boundary','1999-12-31 23:59:59.999999+00')
        ON CONFLICT (post_id) DO UPDATE SET available_at=excluded.available_at
    """)
    assert fixture.execute("""
        SELECT public.integration_queue_due('public.apub_media_due_counts','2000-01-01 00:00:00+00')
    """) == "1"
    fixture.execute("DELETE FROM apub_media_blurhash_queue WHERE post_id='boundary'")

reverse_order_writers()
check_repair()
