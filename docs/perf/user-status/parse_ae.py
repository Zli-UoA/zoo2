"""Summarise auto_explain NOTICE output: per section, every plan node with actual rows*loops >= threshold."""
import re, sys

path = sys.argv[1]
thr = int(sys.argv[2]) if len(sys.argv) > 2 else 100
section = None
query = None
out = {}
node_re = re.compile(r"^\s*(?:->\s+)?(.+?)\s+\(cost=.*?actual time=[\d.]+\.\.[\d.]+ rows=(\d+) loops=(\d+)\)")
never_re = re.compile(r"^\s*(?:->\s+)?(.+?)\s+\(cost=.*\(never executed\)")
for line in open(path, encoding="utf-8"):
    if line.startswith("===="):
        section = line.strip("= \n")
        continue
    if line.startswith("Query Text:"):
        query = re.sub(r"\s+", " ", line[11:]).strip()[:70]
        continue
    m = node_re.match(line)
    if m and section:
        name, rows, loops = m.group(1), int(m.group(2)), int(m.group(3))
        if rows * loops >= thr:
            out.setdefault(section, []).append((rows * loops, rows, loops, name[:70], query))
for sec, items in out.items():
    print(f"## {sec}")
    seen = set()
    for total, rows, loops, name, q in sorted(items, reverse=True):
        key = (name, q)
        if key in seen:
            continue
        seen.add(key)
        print(f"  rows*loops={total:>7} (rows={rows} loops={loops})  {name}  <- {q}")
