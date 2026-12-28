"""Run against the two disposable databases loaded by read_history.sql."""
from concurrent.futures import ThreadPoolExecutor
import json
from pathlib import Path
import subprocess
import sys
from uuid import uuid4


insert = Path("backend/domains/notify/src/insert_channel_notifications.sql").read_text()


def measure(db, mode):
    sql = f"SET plan_cache_mode = force_{mode}_plan; PREPARE save(text) AS {insert};\n"
    for _ in range(30):
        rows = [
            dict(id=str(uuid4()), user_id=user, actor_id="u", channel_id="c",
                 message_id="m", notification_type="mention", is_read=False,
                 in_app_only=quiet, created_at="2026-12-01 00:00:00")
            for user, quiet in [("v", False), ("rare", True)]
        ]
        sql += f"""
BEGIN;
EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) EXECUTE save('{json.dumps(rows)}');
ROLLBACK;
"""
    out = subprocess.check_output(["psql", "-XqAt", "-v", "ON_ERROR_STOP=1", db],
                                  input=sql, text=True)
    samples = json.loads("[" + out.strip().replace("]\n[", "],[") + "]")
    assert len(samples) == 30
    for (sample,) in samples:
        plan = sample["Plan"]
        source, = plan["Plans"]
        assert source["Node Type"] == "Function Scan", source
        assert source["Actual Rows"] * source["Actual Loops"] == len(rows)
        assert source.get("Rows Removed by Filter", 0) == 0
        assert not source.get("Plans") and plan["Temp Written Blocks"] == 0
        calls = {t["Trigger Name"]: t["Calls"] for t in sample["Triggers"]}
        assert calls["notification_events_sync_inbox"] == len(rows), calls
        assert all(count <= len(rows) for count in calls.values()), calls
    return [s for (s,) in samples]


def stats(samples, key):
    values = [s[key] for s in samples]
    n = len(values)
    return [values[0], sorted(values)[n // 2 - 1], sorted(values)[(95 * n - 1) // 100], max(values)]


if len(sys.argv) != 3:
    sys.exit("Expected databases with 300,000 and 1,000,000 notifications")
for mode in ("custom", "generic"):
    for workers in (1, 8):
        peaks = []
        for db in sys.argv[1:]:
            with ThreadPoolExecutor(workers) as pool:
                runs = list(pool.map(measure, [db] * workers, [mode] * workers))
            samples = [s for run in runs for s in run]
            blocks = max(s["Plan"]["Shared Hit Blocks"] + s["Plan"]["Shared Read Blocks"]
                         for s in samples)
            peaks.append(blocks)
            print(mode, workers, stats(samples, "Planning Time"),
                  stats(samples, "Execution Time"), blocks, flush=True)
        # Include index maintenance and nested triggers, allow splits and index growth.
        assert peaks[1] <= 2 * peaks[0], peaks
