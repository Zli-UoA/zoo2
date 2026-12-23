"""Measure the three unscoped view writes on a disposable, migrated database."""
import argparse
from concurrent.futures import ThreadPoolExecutor
import json
import math
import os
from pathlib import Path
import re
import subprocess

parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument("rows", choices=[300_000, 1_000_000], type=int)
parser.add_argument("--baseline", action="store_true", help="measure without enforcing index bounds")
parser.add_argument("--output", type=Path, required=True)
args = parser.parse_args()
source = (Path(__file__).resolve().parents[2] / "domains/notify/src/federated.rs").read_text()
cases = {
    "mark": r'"(UPDATE federated_notifications SET is_read=true WHERE activity_id=\$1[^"]*)"',
    "reaction": r'"(UPDATE federated_notifications SET reaction=\$2,emoji=\$3::jsonb WHERE activity_id=\$1)"',
    "delete": r'"(DELETE FROM federated_notifications WHERE post_id=\$1)"',
}
sql = {name: re.search(pattern, source)[1] for name, pattern in cases.items()}
params = {"mark": "text", "reaction": "text,text,text", "delete": "text"}


def psql(query):
    return subprocess.run(
        ["psql", "-XqAt", "-v", "ON_ERROR_STOP=1", os.environ["DATABASE_URL"]],
        input=query, text=True, stdout=subprocess.PIPE, check=True,
    ).stdout


def stats(values):
    values = sorted(values)
    return [round(values[math.ceil(len(values) * pct) - 1], 4) for pct in (0.5, 0.95, 1)]


def nodes(node):
    yield node
    for child in node.get("Plans", []):
        yield from nodes(child)


def sample(mode, name, worker, iterations, missing=False):
    key = f"budget-{worker}" if not missing else "missing"
    values = f"'{key}'" + (", '❤️', '{}'" if name == "reaction" else "")
    query = f"SET jit=off; SET plan_cache_mode={mode}; PREPARE write({params[name]}) AS {sql[name]};\n"
    query += (
        f"BEGIN;\n\\timing on\nEXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) EXECUTE write({values});\n"
        "\\timing off\nROLLBACK;\n"
    ) * iterations
    output = psql(query)
    plans = [json.loads(raw)[0] for raw in re.findall(r"^\[\n.*?^\]", output, re.M | re.S)]
    durations = [float(ms) for ms in re.findall(r"^Time: ([\d.]+) ms", output, re.M)]
    assert len(plans) == iterations and len(durations) == iterations
    samples = []
    for plan, duration in zip(plans, durations):
        root = plan["Plan"]
        scans = [node for node in nodes(root) if node.get("Relation Name") == "notification_events"
                 and node["Node Type"] != "ModifyTable"]
        visited = sum((node["Actual Rows"] + node.get("Rows Removed by Filter", 0)
                       + node.get("Rows Removed by Index Recheck", 0)) * node["Actual Loops"]
                      for node in scans)
        blocks = root["Shared Hit Blocks"] + root["Shared Read Blocks"]
        expected = 0 if missing else (16 if name == "mark" else 17)
        assert sum(node["Actual Rows"] * node["Actual Loops"] for node in scans) == expected, plan
        if not args.baseline:
            # The activity index can also find the one follow request skipped by mark.
            assert visited <= (0 if missing else 17), plan
            # Budget 64 blocks per target for both inboxes and their indexes,
            # plus 32 for the initial lookup. Include aborted row versions from
            # earlier repetitions and all nested trigger accesses.
            assert blocks <= 32 + 64 * expected, plan
        samples.append({
            "visited": visited, "blocks": blocks, "roundtrip_ms": duration,
            "plan_ms": plan["Planning Time"], "execution_ms": plan["Execution Time"],
        })
    return {"first_plan": plans[0], "samples": samples}


def main():
    psql(f"""
        DO $$ BEGIN
          IF EXISTS (SELECT 1 FROM notification_events) THEN
            RAISE EXCEPTION 'Expected a disposable database with an empty inbox';
          END IF;
        END $$;
        INSERT INTO users(id,user_name,display_name)
            SELECT 'budget-user-'||n, 'budget-user-'||n, 'Budget' FROM generate_series(1,17) n;
        -- Unrelated history has distinct keys and is concentrated on one recipient.
        SET session_replication_role=replica;
        INSERT INTO notification_events(id,user_id,actor_id,source,activity_id,post_id,notification_type)
            SELECT 'noise-'||n,'budget-user-1','actor','activitypub','activity-'||n,'post-'||n,'like'
            FROM generate_series(1,{args.rows}) n;
        INSERT INTO apub_notifications(id,user_id,actor_id,activity_id,kind,post_id)
            SELECT id,user_id,actor_id,activity_id,notification_type,post_id FROM notification_events;
        RESET session_replication_role;
        INSERT INTO notification_events(id,user_id,actor_id,source,activity_id,post_id,notification_type)
            SELECT 'target-'||k||'-'||n,'budget-user-'||n,'actor','activitypub',
                   'budget-'||k,'budget-'||k,CASE WHEN n=17 THEN 'follow_request' ELSE 'like' END
            FROM generate_series(0,7) k CROSS JOIN generate_series(1,17) n;
        ANALYZE notification_events;
        ANALYZE apub_notifications;
    """)
    results = {}
    for name in cases:
        for mode in ("force_custom_plan", "force_generic_plan"):
            for workers in (1, 8):
                if args.baseline and workers != 1:
                    continue
                with ThreadPoolExecutor(max_workers=workers) as pool:
                    jobs = [pool.submit(sample, mode, name, worker, 1 if args.baseline else 30)
                            for worker in range(workers)]
                    runs = [job.result() for job in jobs]
                key = f"{name}/{mode}/{workers}"
                samples = [item for run in runs for item in run["samples"]]
                print(key, "rows", max(x["visited"] for x in samples),
                      "blocks", max(x["blocks"] for x in samples),
                      "roundtrip p50/p95/max", stats([x["roundtrip_ms"] for x in samples]), flush=True)
                results[key] = runs
            results[f"{name}/{mode}/missing"] = [sample(mode, name, 0, 1, missing=True)]
    args.output.write_text(json.dumps(results, indent=2) + "\n")


if __name__ == "__main__":
    main()
