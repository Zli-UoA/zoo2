"""Run DisplayDatabaseTest first, then replay its bound SQL with host SQLite."""
import concurrent.futures
import ctypes as ffi
import _sqlite3
import pathlib
import re
import sqlite3
import statistics
import tempfile
import threading
import time

SOURCE = pathlib.Path(__file__).resolve().parents[1] / "data/platform/src/main/kotlin/zoo/android/DisplayDatabase.kt"
CODE = SOURCE.read_text()
DDL = re.findall(r'db.execSQL\("{1,3}(CREATE .*?)"{1,3}\)', CODE, re.S)
QUERIES = [
    ("SELECT bytes FROM windows WHERE id=?", ("deep",), 1),
    ("SELECT body FROM entities WHERE id=? ORDER BY part", ("deep",), 1),
    ("SELECT window_id FROM window_members WHERE entity_id=?", ("focus",), 50),
    ("SELECT window_id FROM dependencies WHERE target=?", ("channel",), 50),
    ("SELECT window_id FROM dependencies WHERE target=?", ("missing",), 0),
    ("SELECT id FROM windows WHERE protected=0 ORDER BY accessed,id LIMIT 1", (), 1),
    ("SELECT target_generation FROM invalidation_marks WHERE target=?", ("denied",), 1),
    ("SELECT target FROM invalidation_marks WHERE blocked=1 AND target IN (?)", ("denied",), 1),
    ("SELECT value FROM kv_meta WHERE key=?", ("bytes",), 1),
    ("UPDATE windows SET protected=0 WHERE protected=2", (), 0),
    ("UPDATE entities SET accessed=? WHERE id=?", (10, "deep"), 0),
    ("DELETE FROM windows WHERE id=?", ("deep",), 0),
    ("UPDATE windows SET protected=1 WHERE id=? AND protected<>1", ("deep",), 0),
]


def fixture(db, n):
    for sql in DDL:
        db.execute(sql)
    db.executescript(f"""
        BEGIN;
        CREATE TEMP TABLE seed AS WITH RECURSIVE numbers(i) AS (
          VALUES(1) UNION ALL SELECT i+1 FROM numbers WHERE i<{n}
        ) SELECT i, CASE WHEN i={n} THEN 'deep' ELSE CAST(i AS TEXT) END AS id FROM numbers;
        INSERT INTO windows(id,scope,committed_version,bytes,accessed,protected)
            SELECT id,'main',i,2,i,CASE WHEN i=1 THEN 2 WHEN i<{n}/2 THEN 1 ELSE 0 END FROM seed;
        INSERT INTO entities SELECT id,0,'main',x'7b7d',2,i,i,'login',1 FROM seed;
        INSERT INTO window_members SELECT id,0,CASE WHEN i>{n}-50 THEN 'focus' ELSE id END FROM seed;
        INSERT INTO dependencies SELECT id,CASE WHEN i>{n}-50 THEN 'channel' ELSE 'skew' END FROM seed;
        INSERT INTO invalidation_marks SELECT id,1,0 FROM seed;
        INSERT INTO invalidation_marks VALUES ('denied',1,1);
        INSERT INTO kv_meta VALUES ('bytes',{2*n});
        DROP TABLE seed;
        COMMIT;
        ANALYZE;
    """)


def measure(db):
    steps = []
    for sql, args, expected in QUERIES:
        assert sql in CODE.replace("$placeholders", "?")
        plan = [row[3] for row in db.execute("EXPLAIN QUERY PLAN " + sql, args)]
        assert all("SEARCH" in detail for detail in plan), plan
        db.execute("BEGIN")
        ticks = []
        db.set_progress_handler(lambda: ticks.append(1), 1)
        rows = db.execute(sql, args).fetchall()
        db.set_progress_handler(None, 0)
        assert len(rows) == expected
        if sql.startswith("DELETE"):
            assert db.execute("SELECT changes()").fetchone() == (1,)
            assert db.execute("SELECT count(*) FROM entities WHERE id='deep'").fetchone() == (0,)
        if sql.startswith("UPDATE windows SET protected=1"):
            assert db.execute("SELECT changes()").fetchone() == (1,)
            db.execute(sql, args)
            assert db.execute("SELECT changes()").fetchone() == (0,)
        db.rollback()
        steps.append(len(ticks))
        print(sql, plan, len(ticks))
    return steps


def replay(db, statements):
    for sql in statements:
        db.execute(sql).fetchall()


def scan_counts(path, statements):
    """Read NLOOP and NVISIT from the same SQLite library that backs Python."""
    lib = ffi.CDLL(_sqlite3.__file__)
    if not hasattr(lib, "sqlite3_stmt_scanstatus"):
        raise RuntimeError("Use Python linked with SQLite ENABLE_STMT_SCANSTATUS for visit counts")
    handle = ffi.c_void_p()
    assert lib.sqlite3_open(bytes(path), ffi.byref(handle)) == 0
    totals = [0, 0]
    try:
        for sql in ["PRAGMA foreign_keys=ON", "BEGIN IMMEDIATE", *statements, "ROLLBACK"]:
            stmt = ffi.c_void_p()
            assert lib.sqlite3_prepare_v2(handle, sql.encode(), -1, ffi.byref(stmt), None) == 0
            try:
                status = lib.sqlite3_step(stmt)
                while status == 100:  # SQLITE_ROW
                    status = lib.sqlite3_step(stmt)
                assert status == 101  # SQLITE_DONE
                index = 0
                value = ffi.c_int64()
                while lib.sqlite3_stmt_scanstatus(stmt, index, 0, ffi.byref(value)) == 0:
                    totals[0] += value.value
                    assert lib.sqlite3_stmt_scanstatus(stmt, index, 1, ffi.byref(value)) == 0
                    totals[1] += value.value
                    index += 1
            finally:
                lib.sqlite3_finalize(stmt)
    finally:
        lib.sqlite3_close(handle)
    return totals


def trace_cases(db, path):
    counts = []
    for removed in (1, 8):
        source = SOURCE.parents[5] / "build" / f"display-{removed}.sql"
        if not source.exists():
            raise SystemExit("Run :data:platform:testDebugUnitTest --tests '*DisplayDatabaseTest' --rerun first")
        setup, revoke, prepare, trim = [
            section.strip().splitlines()
            for section in re.split(r"^-- (?:revoke|prepare|trim)$", source.read_text(), flags=re.M)
        ]
        db.execute("BEGIN")
        db.execute("UPDATE kv_meta SET value=0 WHERE key='bytes'")
        db.execute("INSERT INTO kv_meta VALUES ('clock',0),('committed_version',0),('login_generation','fixture')")
        replay(db, setup)
        for name, statements in (("revoke", revoke), ("trim", trim)):
            if name == "trim":
                replay(db, prepare)
            db.commit()
            assert sum(sql.startswith("INSERT INTO windows") for sql in statements) == (4 if name == "revoke" else 1)
            db.execute("BEGIN IMMEDIATE")
            ticks = []
            db.set_progress_handler(lambda: ticks.append(1), 1)
            replay(db, statements)
            db.set_progress_handler(None, 0)
            counts.extend([len(statements), len(ticks)])
            print(name, removed, "SQL", len(statements), "VM", len(ticks))
            if name == "trim":
                assert db.execute("SELECT id FROM windows WHERE id IN ('oldest','latest')").fetchall() == [("latest",)]
            else:
                assert db.execute("SELECT count(*) FROM invalidation_marks WHERE target LIKE 'room%' AND blocked=1").fetchone() == (removed,)
            db.rollback()
            scans = scan_counts(path, statements)
            print("loops / visits", scans)
            # Four fixed summaries of 32 rows and one dependent per revoked target.
            # Each sidebar replacement inserts 32 - removed dependency rows.
            assert len(statements) <= (144 + 11 * removed if name == "revoke" else 24)
            assert scans[1] <= (132 + 9 * removed if name == "revoke" else 17)
            counts.extend(scans)
            for concurrency in (1, 8):
                timing(path, concurrency, statements)
            db.execute("BEGIN")
            replay(db, statements)
        # Remove synthetic rows only. The large seed uses numeric IDs and the single ID deep.
        db.execute("DELETE FROM windows WHERE scope!='main' OR id='latest'")
        db.execute("DELETE FROM invalidation_marks WHERE target LIKE 'room%'")
        db.execute("DELETE FROM kv_meta")
        db.execute("INSERT INTO kv_meta VALUES ('bytes',0)")
        db.commit()
    return counts


def conversation_cases(db, path):
    source = SOURCE.parents[5] / "build" / "display-conversation.sql"
    if not source.exists():
        raise SystemExit("Run :data:platform:testDebugUnitTest --tests '*DisplayDatabaseTest' --rerun first")
    setup, save, read, position, missing, main_setup, main_rollover, return_live, delete_setup, delete_message, _ = [
        section.strip().splitlines()
        for section in re.split(r"^-- (?:save|read|position|missing|main-setup|main-rollover|return-to-live|remove-other-message|delete-message|end)$", source.read_text(), flags=re.M)
    ]
    db.execute("UPDATE kv_meta SET value=0 WHERE key='bytes'")
    replay(db, setup)
    db.commit()
    counts = []
    for name, statements, max_visits in (
        ("conversation save", save, 45),
        ("conversation read", read, 20),
        ("viewport update", position, 12),
        ("missing conversation", missing, 8),
        ("main rollover", main_rollover, 100),
        ("return to live", return_live, 100),
        ("delete message", delete_message, 100),
    ):
        if name == "main rollover":
            replay(db, main_setup)
            db.commit()
        ticks = []
        db.execute("BEGIN IMMEDIATE")
        db.set_progress_handler(lambda: ticks.append(1), 1)
        replay(db, statements)
        db.set_progress_handler(None, 0)
        db.rollback()
        scans = scan_counts(path, statements)
        assert scans[1] <= max_visits, (name, scans, max_visits)
        print(name, "SQL", len(statements), "VM", len(ticks), "loops / visits", scans)
        if name == "viewport update":
            selects = [sql for sql in statements if sql.startswith("SELECT 1 FROM window_members")]
            assert len(selects) == 1
            plan = db.execute("EXPLAIN QUERY PLAN " + selects[0]).fetchall()
            assert "SEARCH" in plan[0][3] and "reverse_members" in plan[0][3], plan
            print(plan[0][3])
        counts.extend([len(statements), len(ticks), *scans])
        for concurrency in (1, 8):
            timing(path, concurrency, statements)
        if name in ("conversation save", "main rollover", "return to live"):
            replay(db, statements)
            if name == "return to live":
                replay(db, delete_setup)
            db.commit()
    return counts


def activitypub_cases(db, path):
    source = SOURCE.parents[5] / "build" / "display-activitypub.sql"
    if not source.exists():
        raise SystemExit("Run :data:platform:testDebugUnitTest --tests '*DisplayDatabaseTest' --rerun first")
    setup, save, read, acknowledge, revoke, stale, _ = [
        section.strip().splitlines()
        for section in re.split(r"^-- (?:save|read|acknowledge|revoke|stale|end)$", source.read_text(), flags=re.M)
    ]
    return bounded_display_cases(db, path, setup, [
        ("activitypub save", save, 25, True),
        ("activitypub read", read, 12, False),
        ("activitypub acknowledge", acknowledge, 26, True),
        ("activitypub revoke", revoke, 25, True),
        ("activitypub stale and missing", stale, 27, False),
    ])


def settings_cases(db, path):
    source = SOURCE.parents[5] / "build" / "display-settings.sql"
    if not source.exists():
        raise SystemExit("Run :data:platform:testDebugUnitTest --tests '*DisplayDatabaseTest' --rerun first")
    setup, missing, save, read, empty, confirmed, revoke, revoked, _ = [
        section.strip().splitlines()
        for section in re.split(r"^-- (?:missing|save|read|empty|confirmed|revoke|revoked|end)$", source.read_text(), flags=re.M)
    ]
    # One named projection, one body fragment, no members, dependencies or evictions.
    return bounded_display_cases(db, path, setup, [
        ("settings missing", missing, 4, False),
        ("settings save", save, 25, True),
        ("settings read", read, 12, False),
        ("settings empty", empty, 32, True),
        ("settings confirmed", confirmed, 12, False),
        ("settings revoke", revoke, 16, True),
        ("settings revoked", revoked, 4, False),
    ])


def bounded_display_cases(db, path, setup, cases):
    # These rows exist when the app opens a database, before the traced transactions.
    db.execute("INSERT OR IGNORE INTO kv_meta VALUES ('clock',0),('committed_version',0),('login_generation','fixture')")
    replay(db, setup)
    db.commit()
    counts = []
    for name, statements, max_visits, commit in cases:
        assert statements, name
        for sql in statements:
            if not sql.startswith("SELECT"):
                continue
            plan = db.execute("EXPLAIN QUERY PLAN " + sql).fetchall()
            assert all("SEARCH" in row[3] for row in plan), plan
            if "FROM dependencies" in sql:
                assert "reverse_targets" in plan[0][3], plan
        db.execute("BEGIN IMMEDIATE")
        ticks = []
        db.set_progress_handler(lambda: ticks.append(1), 1)
        replay(db, statements)
        db.set_progress_handler(None, 0)
        db.rollback()
        scans = scan_counts(path, statements)
        assert scans[1] <= max_visits, (name, scans, max_visits)
        print(name, "SQL", len(statements), "VM", len(ticks), "loops / visits", scans)
        counts.extend([len(statements), len(ticks), *scans])
        for concurrency in (1, 8):
            timing(path, concurrency, statements)
        if commit:
            replay(db, statements)
            db.commit()
    return counts


def migration_cases(db, path):
    source = SOURCE.parents[5] / "build" / "display-migration.sql"
    setup, full, free, retry, restored, _ = [
        section.strip().splitlines()
        for section in re.split(r"^-- (?:full|free|retry|restored|end)$", source.read_text(), flags=re.M)
    ]
    db.execute("DELETE FROM kv_meta")
    db.execute("INSERT INTO kv_meta VALUES ('bytes',0),('clock',0),('committed_version',0),('login_generation','fixture')")
    replay(db, setup)
    db.commit()
    counts = []
    for name, statements, max_visits in (
        ("migration without space", full, 25),
        ("migration retry", retry, 15),
        ("migration restored", restored, 12),
    ):
        for sql in statements:
            if sql.startswith("SELECT"):
                plan = db.execute("EXPLAIN QUERY PLAN " + sql).fetchall()
                assert all("SEARCH" in row[3] for row in plan), plan
                if "WHERE protected=0" in sql:
                    assert "lru" in plan[0][3], plan
        db.execute("BEGIN IMMEDIATE")
        ticks = []
        db.set_progress_handler(lambda: ticks.append(1), 1)
        replay(db, statements)
        db.set_progress_handler(None, 0)
        db.rollback()
        scans = scan_counts(path, statements)
        assert scans[1] <= max_visits, (name, scans, max_visits)
        print(name, "SQL", len(statements), "VM", len(ticks), "loops / visits", scans)
        counts.extend([len(statements), len(ticks), *scans])
        for concurrency in (1, 8):
            timing(path, concurrency, statements)
        if name == "migration without space":
            assert db.execute("SELECT id FROM windows WHERE id='cold'").fetchone() == ("cold",)
            replay(db, free)
        elif name == "migration retry":
            replay(db, statements)
            assert db.execute("SELECT value FROM kv_meta WHERE key='m:activitypub-instance-colors'").fetchone() == ("1",)
        db.commit()
    return counts


def reply_lookup_cases(db, path):
    source = SOURCE.parents[5] / "build" / "display-reply-lookup.sql"
    setup, refresh, _, hit, miss, _ = [
        section.strip().splitlines()
        for section in re.split(r"^-- (?:refresh|refreshed|lookup|missing|end)$", source.read_text(), flags=re.M)
    ]
    db.execute("DELETE FROM kv_meta")
    db.execute("INSERT INTO kv_meta VALUES ('bytes',0),('clock',0),('committed_version',0),('login_generation','fixture')")
    # The same reply ID appears across unrelated windows, outside this channel's key range.
    db.execute("INSERT INTO window_members SELECT id, 1, 'r69' FROM windows WHERE id GLOB '[0-9]*' OR id='deep'")
    replay(db, setup)
    db.commit()
    return measure_lookups(db, path, (
        ("reply refresh", refresh, 160),
        ("reply lookup", hit, 16),
        ("reply missing", miss, 6),
    ))


def main_lookup_cases(db, path):
    source = SOURCE.parents[5] / "build" / "display-main-lookup.sql"
    setup, resume, main, missing, _ = [
        section.strip().splitlines()
        for section in re.split(r"^-- (?:resume|main|missing|end)$", source.read_text(), flags=re.M)
    ]
    reset_reply_fixture(db, setup)
    replay(db, setup)
    db.commit()
    return measure_lookups(db, path, (
        ("resume lookup", resume, 16),
        ("main lookup", main, 16),
        ("main missing", missing, 6),
    ))


def measure_lookups(db, path, cases):
    counts = []
    for name, statements, max_visits in cases:
        if name.endswith("missing"):
            assert len(statements) <= 8, (name, len(statements))
        for sql in statements:
            if sql.startswith("SELECT"):
                plan = db.execute("EXPLAIN QUERY PLAN " + sql).fetchall()
                assert all("SEARCH" in row[3] for row in plan), plan
                if sql.startswith("SELECT 1 FROM window_members WHERE entity_id="):
                    assert "reverse_members" in plan[0][3], plan
                    assert scan_counts(path, [sql])[1] <= 1
                if "AND window_id>=" in sql:
                    assert "reverse_members" in plan[0][3], plan
                    print(plan[0][3])
                    assert scan_counts(path, [sql])[1] == (1 if name == "reply lookup" else 0)
        scans = scan_counts(path, statements)
        assert scans[1] <= max_visits, (name, scans, max_visits)
        print(name, "SQL", len(statements), "loops / visits", scans)
        counts.extend([len(statements), *scans])
        for concurrency in (1, 8):
            timing(path, concurrency, statements)
        if name == "reply refresh":
            replay(db, statements)
            db.commit()
    return counts


def reset_reply_fixture(db, setup):
    # The preceding fixture uses the same account keys. Keep unrelated history to preserve the skew.
    for sql in setup:
        match = re.match(r"INSERT INTO windows VALUES \(('(?:[^']|'')*'),", sql)
        if match:
            db.execute("DELETE FROM windows WHERE id=?", (match[1][1:-1].replace("''", "'"),))
    db.execute("DELETE FROM kv_meta")
    db.execute("INSERT INTO kv_meta VALUES ('bytes',0),('clock',0),('committed_version',0),('login_generation','fixture')")
    db.execute("INSERT INTO kv_meta SELECT 'reply-history:unrelated:' || id, '1' FROM windows WHERE id GLOB '[0-9]*'")

def empty_reply_cases(db, path):
    source = SOURCE.parents[5] / "build" / "display-reply-empty.sql"
    setup, empty, _, stale, _ = [
        section.strip().splitlines()
        for section in re.split(r"^-- (?:empty|emptied|stale|end)$", source.read_text(), flags=re.M)
    ]
    reset_reply_fixture(db, setup)
    replay(db, setup)
    db.commit()
    counts = []
    for name, statements, max_visits in (
        ("reply empty", empty, 200),
        ("reply stale focus", stale, 20),
    ):
        for sql in statements:
            if sql.startswith("SELECT"):
                plan = db.execute("EXPLAIN QUERY PLAN " + sql).fetchall()
                assert all("SEARCH" in row[3] for row in plan), plan
        scans = scan_counts(path, statements)
        assert scans[1] <= max_visits, (name, scans, max_visits)
        print(name, "SQL", len(statements), "loops / visits", scans)
        counts.extend([len(statements), *scans])
        for concurrency in (1, 8):
            timing(path, concurrency, statements)
        if name == "reply empty":
            replay(db, statements)
            db.commit()
    return counts


def reply_resume_cases(db, path):
    source = SOURCE.parents[5] / "build" / "display-reply-resume.sql"
    setup, statements, _ = [
        section.strip().splitlines()
        for section in re.split(r"^-- (?:resume|end)$", source.read_text(), flags=re.M)
    ]
    reset_reply_fixture(db, setup)
    replay(db, setup)
    db.commit()
    for sql in statements:
        if sql.startswith("SELECT"):
            plan = db.execute("EXPLAIN QUERY PLAN " + sql).fetchall()
            assert all("SEARCH" in row[3] for row in plan), plan
    scans = scan_counts(path, statements)
    assert scans[1] <= 220, scans
    print("reply resume SQL", len(statements), "loops / visits", scans)
    for concurrency in (1, 8):
        timing(path, concurrency, statements)
    return [len(statements), *scans]


def timing(path, clients, statements=None):
    barrier = threading.Barrier(clients)
    def runner(_):
        conn = sqlite3.connect(path, timeout=30)
        conn.execute("PRAGMA foreign_keys=ON")
        barrier.wait()
        samples = []
        for i in range(30):
            start = time.perf_counter_ns()
            conn.execute("BEGIN IMMEDIATE")
            acquired = time.perf_counter_ns()
            if statements:
                # Repeat the same pre-state, including the eviction victim, for every writer.
                replay(conn, statements)
                conn.rollback()
            else:
                for sql, args, _ in QUERIES[:9]:
                    conn.execute(sql, args).fetchall()
                conn.execute("UPDATE windows SET accessed=? WHERE id=?", (i, "deep"))
                conn.execute("UPDATE entities SET accessed=? WHERE id=?", (i, "deep"))
                conn.commit()
            end = time.perf_counter_ns()
            samples.append(((acquired-start)/1e6, (end-acquired)/1e6, (end-start)/1e6))
        conn.close()
        return samples

    with concurrent.futures.ThreadPoolExecutor(clients) as pool:
        groups = list(pool.map(runner, range(clients)))
    print(clients, "first total ms", groups[0][0][-1])
    for name, values in zip(("begin", "SQL+end", "total"), zip(*(row for group in groups for row in group))):
        print(name, *(round(x, 3) for x in (statistics.median(values), sorted(values)[int(.95*len(values))-1], max(values))))


if __name__ == "__main__":
    if not __debug__:
        raise SystemExit("Run without -O to enforce the query bounds")
    print(sqlite3.sqlite_version)
    previous = None
    for size in (300_000, 1_000_000):
        print(size)
        with tempfile.TemporaryDirectory() as tmp:
            path = pathlib.Path(tmp) / "display.db"
            db = sqlite3.connect(path)
            db.execute("PRAGMA foreign_keys=ON")
            fixture(db, size)
            counts = measure(db) + trace_cases(db, path) + conversation_cases(db, path)
            counts += activitypub_cases(db, path)
            counts += settings_cases(db, path)
            counts += migration_cases(db, path)
            counts += reply_lookup_cases(db, path)
            counts += main_lookup_cases(db, path)
            counts += empty_reply_cases(db, path)
            counts += reply_resume_cases(db, path)
            if previous:
                assert all(y <= x * 1.1 + 5 for x, y in zip(previous, counts))
            previous = counts
            db.close()
            for concurrency in (1, 8):
                timing(path, concurrency)
