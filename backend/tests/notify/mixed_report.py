"""Render enqueue_api measurements for both mixed-mention history databases."""
import json
import math
from pathlib import Path
import sys


def stats(samples):
    ordered = sorted(samples)
    values = (samples[0], *(ordered[math.ceil(len(samples) * p) - 1] for p in (.5, .95, 1)))
    return " / ".join(f"{v:.2f}" for v in values)


def report(directory, history):
    groups = json.loads((directory / "api.json").read_text())
    assert len(groups) == 4
    inserts = []
    for line in (directory / "run.log").read_text().splitlines():
        if line.startswith('{"timestamp"'):
            fields = json.loads(line)["fields"]
            if fields["stage"] == "notif_insert":
                inserts.append(fields["elapsed_us"] / 1000)
    for group in groups:
        assert group["total"] == history
        count = len(group["api"])
        pool, enqueue = zip(*group["pool_enqueue"])
        lock, http = zip(*group["lock_api"])
        assert count == len(pool) == 30 * group["workers"]
        assert len(lock) == 30
        # Each timed batch is followed by the separately measured lock probes.
        timings = (pool, inserts[:count], enqueue, group["api"], lock, http)
        inserts = inserts[count + len(lock):]
        mode = group["mode"].removeprefix("force_").removesuffix("_plan")
        print(f"| {history // 10000} 万 | {mode} | {group['workers']} | {group['prepare']:.2f} | "
              + " | ".join(map(stats, timings)) + " |")
    assert len(inserts) == 1  # final rollback probe


if __name__ == "__main__":
    for size in (300_000, 1_000_000):
        report(Path(sys.argv[1]) / str(size), size)
