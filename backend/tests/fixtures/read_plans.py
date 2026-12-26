"""Run from repository root against two disposable read_history.sql databases."""
import json
from pathlib import Path
import subprocess
import sys

SQL = Path("backend/domains/notify/src")


def nodes(plan):
    yield plan
    for child in plan.get("Plans", []):
        yield from nodes(child)


plans = {}
for db in sys.argv[1:]:
    for mode in ("custom", "generic"):
        for case, count in (("selected", 500), ("all", 80), ("foreign", 0), ("empty", 0)):
            kind = "all" if case == "all" else "selected"
            ids = [str(i * 10 + 1) for i in reversed(range(500))]
            if case == "foreign":
                ids = [str(i * 10) for i in range(1, 501)]
            if case == "empty":
                ids = []
            args = "'rare','',''" if kind == "all" else f"'u','{json.dumps(ids)}','',''"
            types = "text,text,text" if kind == "all" else "text,text,text,text"
            # Rollbacks preserve the original physical addresses. Capture once so
            # EXPLAIN doesn't need an extra lock query inside each measured pair.
            setup = f"""
SET plan_cache_mode = force_{mode}_plan;
PREPARE lock_rows({types}) AS {(SQL / f'read_{kind}.sql').read_text()};
PREPARE write_rows(text) AS {(SQL / 'read_locked.sql').read_text()};
BEGIN;
EXECUTE lock_rows({args}) \\gset
ROLLBACK;
"""
            pair = f"""
BEGIN;
EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) EXECUTE lock_rows({args});
EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) EXECUTE write_rows(:'array');
ROLLBACK;
"""
            out = subprocess.check_output(
                ["psql", "-XqAt", "-v", "ON_ERROR_STOP=1", db],
                input=setup + pair * 30, text=True,
            )
            rows = json.loads("[" + out.strip().replace("]\n[", "],[") + "]")
            pairs = list(zip(rows[::2], rows[1::2]))
            assert len(pairs) == 30
            for (lock,), (write,) in pairs:
                scans = [p for p in nodes(lock["Plan"]) if "Relation Name" in p]
                assert len(scans) == 1
                scan = scans[0]
                expected = "notification_events_unread" if kind == "all" else "notification_events_pkey"
                assert scan.get("Index Name") == expected, scan
                limit = 80 if kind == "all" else len(ids)
                scanned = (scan["Actual Rows"] + scan["Rows Removed by Filter"]) * scan["Actual Loops"]
                assert scanned == limit, scan
                assert write["Plan"]["Actual Rows"] == count
                tid, = [p for p in nodes(write["Plan"]) if "Relation Name" in p and p["Node Type"] != "ModifyTable"]
                assert tid["Node Type"] == "Tid Scan" and tid["Actual Rows"] * tid["Actual Loops"] == count
                assert write["Plan"]["Temp Written Blocks"] == 0
                assert sum(t["Calls"] for t in write["Triggers"]) == count
                for p in nodes(lock["Plan"]):
                    assert p["Temp Written Blocks"] == 0
                    if p["Node Type"] == "Sort":
                        assert p["Plans"][0]["Actual Rows"] <= limit
            def stats(key):
                v = [a[key] + b[key] for (a,), (b,) in pairs]
                return [round(x, 3) for x in (v[0], sorted(v)[14], sorted(v)[28], max(v))]
            buffers = [
                max(p[i][0]["Plan"]["Shared Hit Blocks"] + p[i][0]["Plan"]["Shared Read Blocks"] for p in pairs)
                for i in (0, 1)
            ]
            print(db, mode, case, stats("Planning Time"), stats("Execution Time"), buffers, flush=True)
            if count:
                plans.setdefault((mode, case), []).append(sum(buffers))
# Allow index growth and page splits, but not proportional growth with history.
assert all(len(v) == 2 and v[1] <= v[0] * 2 for v in plans.values())
