"""PATCH /api/users/me/profile load generator (stdlib only).

usage: api-load.py <port> <mode: distinct|same|same-rev> <clients> <seconds> <user_base_index> <out_prefix>
same-rev sends base_rev like the clients do (from the last answer, or the 409 profile) and counts 409 profile_conflict.
Each client keeps one keep-alive HTTP connection and sends a status change with a new text every time,
so app_user_events always emits user.changed + user.status_changed.
"""
import http.client, json, random, sys, threading, time, datetime

port, mode, clients, seconds, base, out = sys.argv[1], sys.argv[2], int(sys.argv[3]), float(sys.argv[4]), int(sys.argv[5]), sys.argv[6]
uid = lambda i: f"00000000-0000-4000-8000-{i:012d}"
lat, first, errors, conflicts = [], [], [], [0]
lock = threading.Lock()
stop = time.monotonic() + seconds


def worker(k):
    user = uid(base if mode.startswith("same") else base + k * 7919)
    conn = http.client.HTTPConnection("127.0.0.1", int(port), timeout=60)
    n = 0
    rev = None
    if mode == "same-rev":
        conn.request("GET", "/api/users/me/profile", headers={"X-Dev-User": user})
        rev = json.loads(conn.getresponse().read())["profile_rev"]
    while time.monotonic() < stop:
        exp = (datetime.datetime.now(datetime.timezone.utc) + datetime.timedelta(hours=1)).isoformat().replace("+00:00", "Z")
        patch = {"status_text": f"会議中 {random.randrange(10**9)}", "status_emoji": "📅", "status_expires_at": exp}
        if rev is not None:
            patch["base_rev"] = rev
        body = json.dumps(patch)
        t = time.perf_counter()
        conn.request("PATCH", "/api/users/me/profile", body, {"Content-Type": "application/json", "X-Dev-User": user})
        r = conn.getresponse(); data = r.read()
        ms = (time.perf_counter() - t) * 1000
        if rev is not None and r.status in (200, 409):
            answer = json.loads(data)
            rev = (answer["profile"] if r.status == 409 else answer)["profile_rev"]
        with lock:
            if r.status == 409 and rev is not None:
                conflicts[0] += 1
                lat.append(ms)
            elif r.status != 200:
                errors.append(r.status)
            elif n == 0:
                first.append(ms)
            else:
                lat.append(ms)
        n += 1


ts = [threading.Thread(target=worker, args=(k,)) for k in range(clients)]
t0 = time.monotonic()
[t.start() for t in ts]
[t.join() for t in ts]
el = time.monotonic() - t0
lat.sort()
pct = lambda p: lat[min(len(lat) - 1, int(p / 100 * len(lat)))]
res = dict(mode=mode, clients=clients, seconds=round(el, 1), requests=len(lat) + len(first), rps=round((len(lat) + len(first)) / el, 1),
           conflicts=conflicts[0], errors=len(errors), error_codes=sorted(set(errors)), first_request_ms=[round(x, 1) for x in sorted(first)],
           p50=round(pct(50), 2), p95=round(pct(95), 2), p99=round(pct(99), 2), max=round(lat[-1], 2))
json.dump(res, open(out + ".json", "w"), ensure_ascii=False)
open(out + "-latencies.txt", "w").write("\n".join(f"{x:.3f}" for x in lat))
print(json.dumps({k: v for k, v in res.items() if k != "first_request_ms"}), "first(min/max)=", (round(min(first), 1), round(max(first), 1)) if first else None)
