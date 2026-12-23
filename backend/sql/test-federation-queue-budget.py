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
media_source = (root / "backend/domains/federation/src/activitypub/emoji.rs").read_text()
media_claim, = re.findall(
    r'"(WITH claimed AS \(\s*UPDATE apub_media_blurhash_queue.*?JOIN apub_actors a ON a.id=p.actor_id)"',
    media_source,
    re.S,
)
media_claim = media_claim.replace("$1", "'budget-lease'")
delivery_source = (root / "backend/domains/federation/src/repository.rs").read_text()
delivery_claim, = re.findall(
    r'"(UPDATE apub_deliveries SET lease_until=.*?RETURNING row_to_json\(apub_deliveries\)::text)"',
    delivery_source,
    re.S,
)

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

has_status_projection = sql("SELECT to_regprocedure('public.integration_queue_adjust()') IS NOT NULL") == "t"
for name, claim in (("delivery", delivery_claim), ("media", media_claim)):
    miss = sql(f"""
    BEGIN; {claim};
    SELECT pg_current_xact_id_if_assigned() IS NOT NULL,
           (SELECT count(*) FROM apub_delivery_head_changes WHERE writer=pg_current_xact_id_if_assigned()),
           (SELECT count(*) FROM apub_queue_radix_changes WHERE writer=pg_current_xact_id_if_assigned());
    COMMIT;
    """)
    print(name, "miss xid|signals|slots", miss, flush=True)
    xid, signals, slots = miss.split("|")
    # The separate queue status projection may independently assign an XID.
    assert (signals, slots) == ("0", "0") and (has_status_projection or xid == "f"), miss

# Both claims still miss until the earlier INSERTs have reached the projection.
# Committing them must make both rows claimable even after the empty UPDATEs.
assert sql(f"""
BEGIN;
INSERT INTO apub_deliveries(id,user_id,actor_id,payload) VALUES('pending','budget','budget-remote','{{}}');
INSERT INTO apub_media_blurhash_queue(post_id,available_at) VALUES('sample','epoch');
{delivery_claim}; {media_claim};
SELECT count(*) FROM apub_queue_radix_changes WHERE writer=pg_current_xact_id_if_assigned();
COMMIT;
""") == "2"
assert json.loads(sql(delivery_claim))["id"] == "pending"
assert json.loads(sql(media_claim))["id"] == "sample"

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
    sql("UPDATE apub_deliveries SET delivered_at=now() WHERE id='last'")
    explain(f"{size} delivery empty", delivery_claim, 0, 128)

    # Materialize a full future queue without running the write path once per
    # fixture row. Build each parent from its children; the due item below
    # and its lease use the production triggers.
    sql(f"""
    BEGIN;
    SET LOCAL session_replication_role=replica;
    INSERT INTO apub_media_blurhash_queue(post_id,available_at,schedule_order)
      SELECT 'future-'||i,'infinity',i+10000000 FROM generate_series(1,{size}) i;
    INSERT INTO apub_queue_radix
      SELECT 1,'',(schedule_order & 31)::text,substring(slot FOR 15),
             bit_or(set_bit(0::bit(256),get_byte(slot,15),1))
      FROM apub_media_blurhash_queue
      CROSS JOIN LATERAL (SELECT apub_queue_media_key(available_at,schedule_order) AS slot) s
      WHERE available_at='infinity'
      GROUP BY (schedule_order & 31),substring(slot FOR 15);
    DO $$
    BEGIN
      FOR depth IN REVERSE 14..0 LOOP
        INSERT INTO apub_queue_radix
          SELECT 1,'',recipient_id,substring(prefix FOR depth),
                 bit_or(set_bit(0::bit(256),get_byte(prefix,depth),1))
          FROM apub_queue_radix WHERE kind=1 AND length(prefix)=depth+1
          GROUP BY recipient_id,substring(prefix FOR depth)
        ON CONFLICT (kind,owner_id,recipient_id,prefix)
          DO UPDATE SET occupied=apub_queue_radix.occupied | EXCLUDED.occupied;
      END LOOP;
    END $$;
    COMMIT;
    ANALYZE apub_queue_radix;
    ANALYZE apub_media_blurhash_queue;
    """)
    committed = nested_plans("BEGIN; " + media_claim + "; COMMIT;")
    claim = [plan for plan in committed if plan["Query Text"].startswith("WITH claimed AS")]
    lock = [plan for plan in committed
            if "FOR UPDATE" in plan["Query Text"] and "FROM public.apub_queue_radix" in plan["Query Text"]]
    writes = [plan for plan in committed if "SELECT public.set_apub_queue_radix(" in plan["Query Text"]]
    assert len(claim) == 1 and claim[0]["Plan"]["Actual Rows"] == 1 and blocks(claim[0]) <= 4096, claim
    assert len(lock) == 1 and lock[0]["Plan"]["Actual Rows"] == 1 and blocks(lock[0]) <= 16, lock
    assert len(writes) == 2 and sum(map(blocks, writes)) <= 320, writes
    assert sql("SELECT lease_id FROM apub_media_blurhash_queue WHERE post_id='sample'") == "budget-lease"
    print(size, "committed media claim/lock/radix blocks",
          blocks(claim[0]), blocks(lock[0]), sum(map(blocks, writes)), flush=True)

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
