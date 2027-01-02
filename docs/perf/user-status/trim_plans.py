"""Shorten auto_explain output for review.

Keeps the plan of every top-level statement and every nested (trigger / function) plan that took at least
0.2 ms, with the first 160 characters of its Query Text (the full text repeats whole function bodies).
The omitted nested plans are each under 0.2 ms; explain.sh writes the full output to $OUT.
usage: trim_plans.py <auto_explain output> <trimmed output>"""
import re, sys

TOP = ("SELECT json_build_object('disabled'", "SELECT length(", "UPDATE users SET", "INSERT INTO user_event_settings",
       "UPDATE user_event_settings", "SELECT installation_id, event_type")
src, dst = sys.argv[1], sys.argv[2]
blocks, head, cur = [], [], None
for line in open(src, encoding="utf-8"):
    if line.startswith("NOTICE:  duration:"):
        cur = [line]
        blocks.append(("plan", cur))
    elif line.startswith("====") or (cur is None and not line.startswith(" ")):
        cur = None
        blocks.append(("text", [line]))
    elif cur is not None:
        cur.append(line)
    else:
        blocks.append(("text", [line]))
out, omitted = [], 0
for kind, lines in blocks:
    if kind == "text":
        if not lines[0].startswith(("SET", "LOAD", "Pager", "BEGIN", "ROLLBACK", "{")) and not re.match(r"^\d+$", lines[0].strip()):
            out += lines
        continue
    ms = float(re.search(r"duration: ([\d.]+) ms", lines[0]).group(1))
    text_i = next((i for i, l in enumerate(lines) if l.startswith("Query Text:")), None)
    query = re.sub(r"\s+", " ", lines[text_i][11:]).strip() if text_i is not None else ""
    if ms < 0.2 and not query.startswith(TOP):
        omitted += 1
        continue
    plan_i = next(i for i, l in enumerate(lines) if "(cost=" in l)
    out += [lines[0], "Query Text: " + query[:160] + "\n"] + lines[plan_i:]
out.insert(0, f"-- trimmed by trim_plans.py: {omitted} nested plans under 0.2 ms omitted\n")
open(dst, "w", encoding="utf-8").writelines(out)
