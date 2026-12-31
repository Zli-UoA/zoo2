"""Run against an isolated PostgreSQL with schema.sql applied, using psql and stdlib."""
import concurrent.futures
import json
import hashlib
import math
import os
import pathlib
import subprocess
import time
import uuid
from urllib.parse import urlsplit
import threading

HERE = pathlib.Path(__file__).resolve().parent
ROOT = HERE.parents[1]
NOTIFY = ROOT / "domains/notify/src"
INSERT_JOBS = (NOTIFY / "push/insert_jobs.sql").read_text()
SCHEMA = "notify_" + uuid.uuid4().hex
OUT = pathlib.Path(os.environ["NOTIFY_BUDGET_OUTPUT"])
OUT.mkdir(parents=True, exist_ok=True)
url = urlsplit(os.environ["NOTIFY_BUDGET_URL"])
if not __debug__ or url.hostname not in ("127.0.0.1", "localhost"):
    raise ValueError("Run locally with Python assertions enabled")
ENV = dict(os.environ, PGHOST=url.hostname, PGPORT=str(url.port or 5432), PGDATABASE=url.path[1:])
if url.username is not None:
    ENV["PGUSER"] = url.username
PSQL = ["psql", "-XqAt", "-v", "ON_ERROR_STOP=1"]


def sql(file, start):
    source = (ROOT / "domains" / "notify" / "src" / file).read_text()
    pos = source.index(start)
    end = source.index('"',pos)
    while source[end - 1] == "\\":
        end = source.index('"',end+1)
    return source[pos:end]


def state(name):
    source = (ROOT.parent/"infra/db/schema.sql").read_text()
    return source.split("FUNCTION notify_private."+name+"(",1)[1].split("$$")[1].replace("public.","").replace("notify_private.","").strip()


def cases(i,digest):
    owner = f"'owner{i}'"
    auth = sql("push.rs", "SELECT json_build_object('expires',CASE")
    apns = sql("apns.rs", "SELECT COALESCE(NULLIF(actor.display_name")
    voip = (ROOT / "domains/notify/src/apns/call_payload.sql").read_text().strip()
    # Projection and registration predicates mirror the Toasty models.
    reg = " FROM push_subscriptions WHERE id=$1 AND user_id=$2 AND endpoint=$3 AND created_at=$4 AND p256dh IS NULL AND auth_secret IS NULL"
    cursor = (ROOT/"src/routes/read_states.rs").read_text().split('let sql = "INSERT INTO channel_read_states',1)[1].split('"',1)[0]
    yield "cursor", "INSERT INTO channel_read_states"+cursor, f"'{i}','{i}','2026-02-01'", 1
    yield "subscriptions", "SELECT * FROM push_subscriptions WHERE user_id=$1", "'1'", 1
    for user, unread, devices in ((i+2,240,4), (i+10,80,1)):
        ids = [str(uuid.UUID(hashlib.md5(f"{user}:{n}".encode()).hexdigest())) for n in range(1,unread+1)]
        for action, selected in (("selected",ids[:41]), ("all",ids)):
            key = f"{action}_{unread}u_{devices}d"
            args = f"'{user}','{json.dumps(selected)}','',''" if action == "selected" else f"'{user}','',''"
            yield "lock_"+key, (NOTIFY / f"read_{action}.sql").read_text(), args, len(selected)
            yield "mark_"+key, (NOTIFY / "read_locked.sql").read_text(), args, len(selected)
            jobs = [{"kind":"read", "recipient":str(user), "id":str(uuid.uuid4()),
                     "read":{"notificationIds":",".join(selected[n:n+80])}} for n in range(0,len(selected),80)]
            yield "insert_read_"+key, INSERT_JOBS, "'"+json.dumps(jobs)+"'", len(jobs)*(devices+1)
    yield "read_target", state("target"), f"'read{i}','mine'", 2
    yield "preview", sql("push.rs", "SELECT json_build_object(\n          'actor'"), "'1','3','dm'", 1
    yield "event", "SELECT * FROM channel_notifications WHERE id=$1", "'1'", 1
    yield "test_device", "SELECT * FROM apns_subscriptions WHERE id=$1", "'1'", 1
    yield "current", "SELECT *"+reg, f"'{i+40}','{i+40}','{i+40}','2026-01-01'", 1
    yield "revoke", "DELETE"+reg, f"'{i+40}','{i+40}','{i+40}','2026-01-01'", 1
    def registration(n):
        return f",'{n}','{n}','2026-01-01','',''"
    for n in (1, 2):
        yield f"event_{n}", auth, f"'{n}','{n}','3','{n}','{n}','event'"+registration(n), 2
        yield f"invite_{n}", auth, f"'{n}','{n}','3',md5('{n}'),'','start'"+registration(n), 2
        yield f"apns_{n}", apns, f"'{n}','test','{n}','{n}','{n}','dm','3','{n}'", 2
        yield f"voip_{n}", voip, f"md5('{n}'),'{n}','test',true", 2
    yield "end_call", auth, "'1','1','3',md5('1'),'','end'"+registration(1), 2
    yield "deleted_web_end", auth, "'90','90','3',md5('90'),'','end','90','90','2026-01-01','key','auth'", 2
    yield "test", apns, "'1','test','1',NULL,NULL,'',NULL,''", 2
    yield "absent", auth, "'1','1','3','absent','1','event'"+registration(1), 2
    for p in (1, 32):
        rows = [{"id": f"new{i}-{n}", "kind":"event", "recipient":str(n+40)} for n in range(p)]
        yield f"insert_{p}", INSERT_JOBS, "'"+json.dumps(rows)+"'", 2*p
    for kind in ("event", "start", "end"):
        recipients = [str(101 + (i-1)*32 + n) for n in range(32)]
        rows = [{"id": user if kind=="event" else hashlib.md5(user.encode()).hexdigest(),
                 "kind": kind, "recipient": user} for user in recipients]
        yield f"insert_fcm_{kind}", INSERT_JOBS, "'"+json.dumps(rows)+"'", 64
    yield "invalidate", "SELECT invalidate($1,$2,NULLIF($3,'')::timestamp)::text", f"'invalid{i}','mine','2099-01-01'", 1
    yield "delivery", state("target"), owner+",'mine'", 2
    yield "android", state("target"), f"'android{i}','mine'", 2
    yield "invalidate_web", "SELECT invalidate($1,$2,NULLIF($3,'')::timestamp)::text", f"'web{i}','mine',''", 1
    yield "lag_ready", state("lag_seconds"), "", 1
    yield "lag", state("lag_seconds"), "", 1
    yield "status", sql("push/worker.rs","SELECT json_build_object('status'"), owner, 1
    for key, name, args in [
        ("start", "begin_send", owner+f",'mine','{digest}'"),
        ("expired", "begin_send", owner+f",'stale','{digest}'"),
        ("prepare_failed","prepare_failed",owner+",'mine'"),
        ("skip", "skip", owner+",'mine'"),
        ("finish", "finish", owner+",'mine','ok'"),
        ("cleanup", "cleanup", owner+",'mine'"),
        ("empty", "claim", "'mine'"),
        ("claim", "claim", "'mine'"),
        ("claim_call", "claim_call", "'mine'"),
        ("claim_end", "claim_call", "'mine'"),
    ]:
        yield key, state(name), args, 8 if key.startswith("claim") else 3 if key in ("start","expired") else 1


def inspect(node, counts, limit, fcm_batch=False, inbox=False):
    work = (node["Actual Rows"] + node.get("Rows Removed by Filter",0)
            + node.get("Rows Removed by Index Recheck",0)
            + node.get("Rows Removed by Join Filter",0)) * node["Actual Loops"]
    name = node.get("Relation Name")
    if name and node["Node Type"] != "ModifyTable":
        counts[name] = counts.get(name,0)+work
        assert counts[name] <= (32 if fcm_batch and name in ("notification_events","channels","call_invites") else limit if inbox and name=="notification_events" else 2 if name=="users" else limit if name in ("notify_jobs","push_subscriptions","apns_subscriptions","user_event_settings") else 1), counts
    assert work <= limit and node["Node Type"] != "Recursive Union" and node.get("Sort Space Type") != "Disk", node
    for child in node.get("Plans",[]):
        inspect(child, counts, limit, fcm_batch, inbox)


def ms(t):
    return (time.perf_counter()-t)*1000


def stats(x):
    x = sorted(x)
    return [round(v,4) for v in (x[math.ceil(len(x)*.5)-1],x[math.ceil(len(x)*.95)-1],x[-1])]


def run(total, mode, workers, barrier, i):
    t = time.perf_counter()
    proc = subprocess.Popen(PSQL, stdin=subprocess.PIPE,stdout=subprocess.PIPE,text=True,env=ENV)

    def request(command):
        proc.stdin.write(command+";\n\\echo done\n")
        proc.stdin.flush()
        lines = []
        for line in proc.stdout:
            if line=="done\n":
                return "".join(lines)
            lines.append(line)
        raise RuntimeError(command)

    try:
        request(f"SET search_path={SCHEMA}; SET jit=off; SET plan_cache_mode=force_{mode}_plan")
        connection = ms(t)
        results = {}
        def renew_events():
            if i == 1:
                request("UPDATE notification_events SET created_at=clock_timestamp() AT TIME ZONE 'UTC' WHERE id IN ('1','2')")
            barrier.wait(60)
        renew_events()
        digest = request(f"SELECT encode(sha256(convert_to(payload::text,'UTF8')),'hex') FROM delivery WHERE id='owner{i}'").strip()
        assert len(digest)==64
        for key, query, args, limit in cases(i,digest):
            barrier.wait(60)
            # Repeated rollback of the preceding case leaves dead index entries.
            # Keep every sample including the first, but isolate distinct workloads.
            if key.startswith("insert_") or key in ("invalidate","delivery","android","invalidate_web","lag_ready","lag","status","start","expired","prepare_failed","skip","finish","cleanup","empty","claim","claim_call","claim_end"):
                if i==1:
                    request("VACUUM (INDEX_CLEANUP ON) notify_jobs")
                barrier.wait(60)
            renew_events()
            if key == "start":
                current = request(f"SELECT encode(sha256(convert_to(payload::text,'UTF8')),'hex') FROM delivery WHERE id='owner{i}'").strip()
                assert len(current)==64
                args = args.replace(digest, current)
            t = time.perf_counter()
            types = "(text,text,text,boolean)" if key.startswith("voip") else ""
            if key.startswith("mark_"):
                action = key.split("_")[1]
                request(f"PREPARE lock_rows AS {(NOTIFY / f'read_{action}.sql').read_text()}")
            request(f"PREPARE q{types} AS {query}")
            prep = ms(t)
            samples = []
            for attempt in range(30):
                request("BEGIN")
                if key in ("cleanup","finish"):
                    status = "cleanup" if key=="cleanup" else "started"
                    request(f"UPDATE notify_jobs SET outcome='{status}' WHERE id='owner{i}'")
                if key in ("claim_call","claim_end"):
                    kind = "end" if key=="claim_end" else "start"
                    request(f"INSERT INTO notify_jobs(id,job) VALUES ('call{i}',jsonb_build_object('kind','{kind}'))")
                if key in ("claim","lag_ready"):
                    request(f"INSERT INTO notify_jobs(id,job) VALUES ('pending{i}','{{}}')")
                params = f"({args})" if args else ""
                if key.startswith("mark_"):
                    # Physical addresses must come from the same transaction as the write.
                    tids = request(f"EXECUTE lock_rows{params}").strip()
                    params = f"('{tids}')"
                t = time.perf_counter()
                raw = request(f"EXPLAIN (ANALYZE,BUFFERS,FORMAT JSON) EXECUTE q{params}")
                elapsed = ms(t)
                request("ROLLBACK")
                # Let all transactions release their snapshots before the next round.
                # Otherwise slower sessions keep rolled-back queue entries visible to VACUUM.
                if key.startswith(("claim", "insert_")):
                    barrier.wait(60)
                plan = json.loads(raw)[0]
                root = plan["Plan"]
                counts = {}
                inspect(root,counts,limit,key.startswith("insert_fcm_"),key.startswith(("lock_", "mark_")))
                if key.startswith("mark_"):
                    changed = 41 if key.startswith("mark_selected") else limit
                    assert root["Actual Rows"] == changed
                    assert {t["Trigger Name"]:t["Calls"] for t in plan["Triggers"]} == {
                        "notification_events_sync_inbox":changed}, plan["Triggers"]
                if key.startswith("insert_read_"):
                    devices = 4 if key.endswith("4d") else 1
                    assert root["Tuples Inserted"] == devices * (limit // (devices+1)), key
                if key.startswith("insert_fcm_"):
                    assert root["Tuples Inserted"] == 32, key
                if key in ("delivery","android","deleted_web_end","read_target","preview","subscriptions"):
                    assert root["Actual Rows"] == 1, key
                if key.endswith(("_1","_2")) and not key.startswith("insert"):
                    assert root["Actual Rows"] == int(key.endswith("_1") or key in ("invite_2","voip_2")), key
                if key in ("claim","claim_call","claim_end","empty","expired","start","absent","end_call"):
                    assert root["Actual Rows"] == int(key in ("claim","claim_call","claim_end","start")), key
                samples.append([plan["Planning Time"],plan["Execution Time"],elapsed,
                                root["Shared Hit Blocks"]+root["Shared Read Blocks"]])
                if not attempt:
                    results[key] = dict(connect=connection,prepare=prep,first=plan,scans=counts)
            results[key]["samples"] = samples
            request("DEALLOCATE q")
            if key.startswith("mark_"):
                request("DEALLOCATE lock_rows")
        return results
    except BaseException:
        print("failed case",locals().get("key"),flush=True)
        barrier.abort()
        raise
    finally:
        proc.stdin.close()
        proc.wait()


def execute(command):
    subprocess.run(PSQL,input=command,text=True,env=ENV,check=True)


def main():
    summary = {}
    for total in (300000,1000000):
        execute(f"CREATE SCHEMA {SCHEMA}")
        try:
            fixture = (HERE/"fixture.sql").read_text().replace(":total",str(total))
            analyze = "".join(f"ANALYZE {line.split()[2].split('(')[0]};" for line in fixture.splitlines() if line.startswith("CREATE TABLE"))
            schema = (ROOT.parent/"infra/db/schema.sql").read_text()
            view = schema[schema.index("CREATE OR REPLACE VIEW notify_private.delivery"):schema.index("-- Owner-only relations")]
            revoke = schema.split("-- Only the exact device generation")[1]
            revoke = revoke[revoke.index("CREATE OR REPLACE FUNCTION"):revoke.index("REVOKE ALL ON FUNCTION")]
            definitions = (view+revoke).replace("public.",SCHEMA+".").replace("notify_private.",SCHEMA+".")
            execute(f"SET search_path={SCHEMA};"+fixture+analyze+definitions)
            for mode in ("custom","generic"):
                for workers in (1,8):
                    tag = f"{total}-{mode}-{workers}"
                    print(tag,flush=True)
                    execute(f"VACUUM (INDEX_CLEANUP ON) {SCHEMA}.notify_jobs;")
                    barrier = threading.Barrier(workers)
                    with concurrent.futures.ThreadPoolExecutor(workers) as pool:
                        batch = list(pool.map(lambda i:run(total,mode,workers,barrier,i),range(1,workers+1)))
                    (OUT/(tag+".json")).write_text(json.dumps(batch))
                    summary[tag] = {}
                    for key in batch[0]:
                        rows = [b[key] for b in batch]
                        summary[tag][key] = [stats(r[k] for r in rows) for k in ("connect","prepare")]
                        summary[tag][key] += [stats(col) for col in zip(*(s for r in rows for s in r["samples"]))]
                        if total==1000000:
                            small = summary[tag.replace("1000000","300000")][key][-1][-1]
                            assert summary[tag][key][-1][-1] <= 2*small+32,(tag,key,small,summary[tag][key])
        finally:
            execute(f"DROP SCHEMA {SCHEMA} CASCADE")
    (OUT/"summary.json").write_text(json.dumps(summary,indent=1))


if __name__ == "__main__":
    main()
