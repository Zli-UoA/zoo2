"""Summarise the bench_timing log lines (bench-timing.patch) written after line <start> of the backend log.
usage: parse_timing.py <backend log> <start line> <out json>"""
import json, re, statistics, sys

log, start, out = sys.argv[1], int(sys.argv[2]), sys.argv[3]
ansi = re.compile(r"\x1b\[[0-9;]*m")
steps = {}
for line in open(log, encoding="utf-8", errors="replace").readlines()[start:]:
    line = ansi.sub("", line)
    if "bench_timing" not in line:
        continue
    step = re.search(r'step="?(\w+)', line).group(1)
    fields = {k: int(v) / 1000 for k, v in re.findall(r"(\w+)_us=(\d+)", line)}
    for k, v in fields.items():
        steps.setdefault(step, {}).setdefault(k, []).append(v)
res = {}
for step, fields in steps.items():
    res[step] = {}
    for k, v in fields.items():
        v.sort()
        res[step][k] = dict(n=len(v), mean=round(statistics.mean(v), 2), p50=round(v[len(v) // 2], 2),
                            p95=round(v[min(len(v) - 1, int(0.95 * len(v)))], 2), max=round(v[-1], 2))
json.dump(res, open(out, "w"), indent=1)
for step, fields in res.items():
    print(step + ": " + ", ".join(f"{k} mean={s['mean']} p50={s['p50']} p95={s['p95']} max={s['max']}" for k, s in fields.items()))
