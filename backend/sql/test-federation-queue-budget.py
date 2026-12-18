"""Check live-slot reads against VACUUM-free history in a disposable DB."""
import json
import os
from pathlib import Path
import re
import subprocess
import sys

root = Path(__file__).resolve().parents[2]
if sys.argv[1] == "--compose":
    psql = ["docker", "compose", "-f", str(root / "infra/db/compose.yml"),
            "exec", "-T", "postgres", "psql", "-U", "root", "-d", sys.argv[2]]
else:
    psql = ["psql", sys.argv[1]]
media_source = (root / "backend/src/activitypub/emoji.rs").read_text()
media_claim, = re.findall(
    r'"(WITH claimed AS \(\s*UPDATE apub_media_blurhash_queue.*?JOIN apub_actors a ON a.id=p.actor_id)"',
    media_source,
    re.S,
)
media_claim = media_claim.replace("$1", "'budget-lease'")

def sql(statement):
    return subprocess.check_output(
        [*psql, "-XqtA", "-v", "ON_ERROR_STOP=1"], input=statement, text=True
    ).strip()

def nested_plans(statement):
    # Include SQL run by deferred projection and selector functions. Outer
    # EXPLAIN alone can omit the accesses that dominate these paths.
    result = subprocess.run(
        [*psql, "-XqtA", "-v", "ON_ERROR_STOP=1"],
        input="""LOAD 'auto_explain'; SET auto_explain.log_min_duration=0;
        SET auto_explain.log_nested_statements=on; SET auto_explain.log_analyze=on;
        SET auto_explain.log_buffers=on; SET auto_explain.log_format='json';
        SET client_min_messages='log'; """ + statement,
        text=True, check=True, capture_output=True,
    )
    plans = []
    for payload in result.stderr.split("plan:\n")[1:]:
        decoded, _ = json.JSONDecoder().raw_decode(payload.lstrip())
        plans.append(decoded)
    return plans

def blocks(plan):
    node = plan["Plan"]
    return node["Shared Hit Blocks"] + node["Shared Read Blocks"]

def explain(name, statement, expected, max_blocks):
    plan = json.loads(sql(f"BEGIN; EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) {statement}; ROLLBACK;"))[0]["Plan"]
    blocks = plan["Shared Hit Blocks"] + plan["Shared Read Blocks"]
    print(name, "rows", plan["Actual Rows"], "buffers", blocks, flush=True)
    assert plan["Actual Rows"] == expected and blocks <= max_blocks, plan

sql("""
INSERT INTO users(id,user_name,display_name) VALUES('budget','budget','Budget');
INSERT INTO apub_actors(id,inbox,followers_url,user_name,display_name,key_id,public_key)
VALUES('budget-remote','inbox','followers','probe','Probe','key','dummy');
INSERT INTO apub_remote_posts(id,actor_id,content,visibility,published,updated_at)
VALUES('sample','budget-remote','','public',now(),now());
""")
assert sql("""
SELECT string_agg(relname||':'||relpersistence::text, ',' ORDER BY relname)
FROM pg_class
WHERE oid IN ('public.apub_queue_radix'::regclass, 'public.apub_queue_radix_changes'::regclass);
""") == "apub_queue_radix:p,apub_queue_radix_changes:u"

for size in (3000, 8000) if os.environ.get("FEDERATION_QUEUE_SCALE") != "1" else (300000, 1000000):
    sql(f"""
    TRUNCATE apub_deliveries,apub_media_blurhash_queue;
    INSERT INTO apub_deliveries(id,user_id,actor_id,payload) VALUES('first','budget','budget-remote','{{}}');
    BEGIN;
    SET LOCAL session_replication_role=replica;
    INSERT INTO apub_deliveries(id,user_id,actor_id,payload)
      SELECT 'gap-'||i,'budget','budget-remote','{{}}' FROM generate_series(1,{size}) i;
    UPDATE apub_deliveries SET delivered_at=now() WHERE id LIKE 'gap-%';
    INSERT INTO apub_media_blurhash_queue(post_id,available_at,schedule_order)
      SELECT 'media-history-'||i,'epoch',-i FROM generate_series(1,{size}) i;
    DELETE FROM apub_media_blurhash_queue;
    COMMIT;
    INSERT INTO apub_deliveries(id,user_id,actor_id,payload) VALUES('last','budget','budget-remote','{{}}');
    ANALYZE apub_deliveries;
    ANALYZE apub_media_blurhash_queue;
    """)
    explain(f"{size} media empty", media_claim, 0, 1050)
    selector = nested_plans("BEGIN; " + media_claim + "; ROLLBACK;")
    root_reads = [plan for plan in selector if "WITH live_shards AS MATERIALIZED" in plan["Query Text"]]
    assert len(root_reads) == 1 and blocks(root_reads[0]) <= 256, root_reads
    assert not any("AND prefix=node" in plan["Query Text"] for plan in selector), selector
    print(size, "empty media roots", blocks(root_reads[0]), flush=True)
    sql("INSERT INTO apub_media_blurhash_queue(post_id,available_at) VALUES('sample','epoch')")
    explain(f"{size} media ready", media_claim, 1, 1350)
    plans = nested_plans("""
    BEGIN; UPDATE apub_deliveries SET delivered_at=now() WHERE id='first'; COMMIT;
    """)
    head = [plan for plan in plans if "SELECT d.id, d.sequence" in plan["Query Text"]]
    assert len(head) == 1 and blocks(head[0]) <= 128, head
    assert sql("SELECT delivery_id FROM apub_delivery_heads WHERE user_id='budget'") == "last"
    explain(f"{size} live head", """
    SELECT id FROM apub_deliveries WHERE sequence=(
      apub_queue_slot_id(next_apub_queue_radix(0,'budget','budget-remote',NULL,8))
        # '-9223372036854775808'::bigint)
    """, 1, 64)

for first in [
    "INSERT INTO apub_deliveries(id,user_id,actor_id,payload) VALUES('before','budget','budget-remote','{}')",
    "DELETE FROM apub_deliveries WHERE id='existing'",
]:
    sql("INSERT INTO apub_deliveries(id,user_id,actor_id,payload) VALUES('existing','budget','budget-remote','{}')")
    assert sql(f"""
    BEGIN; {first}; TRUNCATE apub_deliveries;
    INSERT INTO apub_deliveries(id,user_id,actor_id,payload) VALUES('after','budget','budget-remote','{{}}');
    COMMIT;
    SELECT delivery_id FROM apub_delivery_heads WHERE user_id='budget';
    """) == "after"
    sql("UPDATE apub_deliveries SET delivered_at=now() WHERE id='after'")
    assert sql("SELECT count(*) FROM apub_delivery_heads") == "0"

assert sql("""
BEGIN; TRUNCATE apub_deliveries;
INSERT INTO apub_deliveries(id,user_id,actor_id,payload) VALUES('rolled-back','budget','budget-remote','{}');
ROLLBACK;
SELECT count(*) FROM apub_queue_radix WHERE kind=0;
""") == "0"

assert sql("""
BEGIN;
DELETE FROM apub_media_blurhash_queue WHERE post_id='sample';
TRUNCATE apub_media_blurhash_queue;
INSERT INTO apub_media_blurhash_queue(post_id,available_at) VALUES('sample','epoch');
COMMIT;
SELECT next_apub_media_order()=schedule_order FROM apub_media_blurhash_queue WHERE post_id='sample';
""") == "t"

for size in (3000, 6000) if os.environ.get("FEDERATION_QUEUE_SCALE") != "1" else (10000, 20000):
    sql(f"""TRUNCATE apub_deliveries;
    INSERT INTO apub_deliveries(id,user_id,actor_id,payload)
      SELECT 'bulk-'||i,'budget','budget-remote','{{}}' FROM generate_series(1,{size}) i;
    """)
    stages = sql("""
    BEGIN; UPDATE apub_deliveries SET failed=true;
    SELECT n_tup_ins,n_tup_upd FROM pg_stat_xact_user_tables WHERE relname='apub_delivery_head_changes';
    SELECT n_tup_ins,n_tup_upd FROM pg_stat_xact_user_tables WHERE relname='apub_queue_radix_changes';
    COMMIT; SELECT count(*) FROM apub_delivery_heads;
    """).splitlines()
    assert stages == ["2|0", f"{size}|0", "0"], stages
    print(size, "bulk terminal update", stages, flush=True)
