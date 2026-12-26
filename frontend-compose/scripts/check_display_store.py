"""Exercise the Android display schema with the host's SQLite. Run from any directory."""
import concurrent.futures
import pathlib
import re
import sqlite3
import statistics
import tempfile
import threading
import time

SOURCE = pathlib.Path(__file__).resolve().parents[1] / "androidApp/src/main/kotlin/zoo/android/DisplayDatabase.kt"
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
        db.rollback()
        steps.append(len(ticks))
        print(sql, plan, len(ticks))
    return steps


def timing(path, clients):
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
    for name, values in zip(("begin", "SQL+commit", "total"), zip(*(row for group in groups for row in group))):
        print(name, *(round(x, 3) for x in (statistics.median(values), sorted(values)[int(.95*len(values))-1], max(values))))


if __name__ == "__main__":
    print(sqlite3.sqlite_version)
    previous = None
    for size in (300_000, 1_000_000):
        print(size)
        with tempfile.TemporaryDirectory() as tmp:
            path = pathlib.Path(tmp) / "display.db"
            db = sqlite3.connect(path)
            db.execute("PRAGMA foreign_keys=ON")
            fixture(db, size)
            counts = measure(db)
            if previous:
                assert all(y <= x * 1.1 + 5 for x, y in zip(previous, counts))
            previous = counts
            db.close()
            for concurrency in (1, 8):
                timing(path, concurrency)
