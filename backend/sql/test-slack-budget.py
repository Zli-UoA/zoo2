"""Run only on an empty disposable schema with slack-grants.sql installed.

The owner loads skewed unrelated history. The actual write uses the restricted
role, including triggers. Explain the same SQL body separately for scan counts.
"""
from concurrent.futures import ThreadPoolExecutor
import json
import os
from pathlib import Path
import subprocess

if os.environ.get("SLACK_BUDGET_COMPOSE") == "1":
    PSQL = ["docker", "compose", "-f", "infra/db/compose.yml", "exec", "-T",
            "postgres", "psql", "-U", "root", "-d", "slack_budget"]
else:
    PSQL = ["psql", os.environ["SLACK_BUDGET_TEST_DATABASE_URL"]]
PSQL += ["-XAtq", "-v", "ON_ERROR_STOP=1"]
COMMAND = (Path(__file__).parents[1] / "domains/core/src/import.sql").read_text()
COMMAND += (Path(__file__).parents[1] / "domains/media/src/import.sql").read_text()
COMMAND += (Path(__file__).parents[1] / "domains/slack/src/import.sql").read_text()
BODY = COMMAND.split("FUNCTION slack_private.apply_message(")[1].split("$command$")[1]
ARGS = "('72a3b9ac-6d01-147e-70c4-a1a599ece2d4','probe','test','a','1704070100','','root','','','1','off','','T','C','P')"
EXPLAIN = "EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) "


def run(sql):
    subprocess.run(PSQL, input=sql, text=True, check=True)


def visits(node):
    rows = sum(node.get(key, 0) for key in (
        "Actual Rows", "Rows Removed by Filter", "Rows Removed by Join Filter",
        "Rows Removed by Index Recheck"))
    if node.get("Temp Written Blocks", 0) or node["Node Type"] in ("Sort", "Recursive Union"):
        raise RuntimeError(node)
    own = rows * node["Actual Loops"] if "Relation Name" in node else 0
    return own + sum(visits(child) for child in node.get("Plans", []))


def shared_blocks(plan):
    return plan["Shared Hit Blocks"] + plan["Shared Read Blocks"]


def check_buffers(samples, key, plan, allowance=16, *, context=None):
    # Root buffers include child and trigger work. Allow 16 blocks for index
    # height and page boundaries, or 50% for work that touches many keys.
    blocks = shared_blocks(plan)
    first = samples.setdefault(key, blocks)
    if blocks > first + max(allowance, first // 2):
        raise RuntimeError((key, "shared buffers", first, blocks, context if context is not None else plan))
    return blocks


def measure_case(setup, execute, verify=""):
    # Compare executions of the same prepared statement in the same backend.
    # A savepoint restores the fixture and releases locks before the second
    # execution, while leaving the prepared plan and backend caches available.
    attempt = f"SAVEPOINT measured; {EXPLAIN} {execute}; {verify} ROLLBACK TO measured; RELEASE measured;"
    try:
        raw = subprocess.check_output(PSQL, input=setup + attempt * 2 + "ROLLBACK;", text=True).lstrip()
    except subprocess.CalledProcessError as error:
        raise RuntimeError(("case execution failed", execute, error.output)) from error
    first, end = json.JSONDecoder().raw_decode(raw)
    repeat = json.loads(raw[end:])
    yield "first", first[0]
    yield "repeat", repeat[0]


def sample(_):
    setup = "BEGIN; SET LOCAL zoo.suppress_app_events='on'; SET LOCAL zoo.slack_import='on';"
    pair = f"""
    {setup}
    {EXPLAIN} EXECUTE op{ARGS};
    ROLLBACK;
    {setup}
    SET LOCAL ROLE zoo_slack_worker;
    {EXPLAIN} SELECT * FROM slack_private.apply_message{ARGS};
    ROLLBACK;
    """
    sql = "SET plan_cache_mode=force_generic_plan; PREPARE op(" + ",".join(["text"] * 15)
    sql += ") AS " + BODY + ";" + pair * 30
    raw = subprocess.check_output(PSQL, input=sql, text=True)
    decoder = json.JSONDecoder()
    for _ in range(30):
        body, end = decoder.raw_decode(raw.lstrip())
        raw = raw.lstrip()[end:].lstrip()
        call, end = decoder.raw_decode(raw)
        raw = raw[end:]
        plan = call[0]["Plan"]
        if plan["Actual Rows"] != 1 or body[0]["Plan"]["Actual Rows"] != 1:
            raise RuntimeError("reply was not saved")
        yield (visits(body[0]["Plan"]), plan["Shared Hit Blocks"] + plan["Shared Read Blocks"],
               call[0]["Planning Time"], call[0]["Execution Time"])


def mentions(total, baseline):
    body = COMMAND.split("FUNCTION slack_private.pin_mentions(")[1].split("$command$")[1]
    for needle, expected, other in [("@missing", 0, 0), ("@slack-probe", 1, 0), ("@", 1, 0), ("@slack-", 1, 0), ("@slack-probe", 1, 32)]:
        sql = f"""
        BEGIN;
        SET LOCAL plan_cache_mode=force_generic_plan;
        INSERT INTO users(id,user_name,display_name,guest_kind) VALUES('46a88c21-0ed8-8e60-2dcf-22bbc6004fab','slack-probe','Slack','deactivated');
        INSERT INTO messages(id,channel_id,user_id,content,import_version,import_team_id,import_channel_id)
          SELECT 'foreign'||i,'other','probe','@slack-probe',1,'OTHER','C' FROM generate_series(1,{other}) i;
        PREPARE lookup(text,text,text) AS {body};
        """
        selector = json.dumps([{"f": "46a88c21-0ed8-8e60-2dcf-22bbc6004fab", "t": "probe"}])
        for attempt, result in measure_case(sql, f"EXECUTE lookup('T','{needle}','{selector}')"):
            plan = result["Plan"]
            rows = visits(plan)
            blocks = shared_blocks(plan)
            print("mentions", total, needle, other, attempt, rows, result["Execution Time"], blocks)
            if attempt == "repeat" and blocks > 2 * baseline.setdefault((needle, other), blocks):
                raise RuntimeError(("Slack mention buffers grew with history", plan))
            if plan["Actual Rows"] != expected or rows > 10 or "idx_messages_import_mentions" not in json.dumps(plan):
                raise RuntimeError(plan)


def replay_and_lookup(total):
    page = COMMAND.split("FUNCTION slack_private.lookup_page(")[1].split("$command$")[1]
    orphan = ARGS.replace("'root'", "''")
    edit = ARGS.replace("'1704070100',''", "'1704070100','1704070101.000001'")
    params = ",".join(["text"] * 15)
    advance = COMMAND.split("FUNCTION slack_private.advance_version(")[1].split("$command$")[1]
    refresh = COMMAND.split("FUNCTION slack_private.refresh_names(")[1].split("$command$")[1]
    file_setup = """INSERT INTO slack_files(team_id,slack_file_id,message_id,channel_id,uploader_id,name,mimetype,in_content,slack_channel_id)
                    VALUES ('T','F','72a3b9ac-6d01-147e-70c4-a1a599ece2d4','test','probe','test','text/plain',true,'C');"""
    cases = [
        ("advance", f"PREPARE op(text,text,text,text,text,text,text) AS {advance};",
         "EXECUTE op('hit','2','@slack-probe','','','T','C')", 4),
        ("edit_file", f"PREPARE seed({params}) AS {BODY}; EXECUTE seed{orphan}; {file_setup} PREPARE op(text,text,text) AS {refresh};",
         "EXECUTE op('T','72a3b9ac-6d01-147e-70c4-a1a599ece2d4','{}')", 3),
        ("edit", f"PREPARE op({params}) AS {BODY}; EXECUTE op{orphan};",
         f"EXECUTE op{edit}", 12),
        ("lookup", f"PREPARE op(text,text,text,text) AS {page};",
         """EXECUTE op('[{"id":"root","ts":""},{"id":"hit","ts":""}]','test','T','C')""", 10),
    ]
    for name, args, limit in [
        ("lookup_message", "'hit','test','','T','C'", 5),
        ("edit_message", "'hit','new','','2','','1','T','C'", 6),
        ("remove_message", "'hit','test','T','C'", 6),
        ("record_map", "'T','C','1704070100','72a3b9ac-6d01-147e-70c4-a1a599ece2d4'", 5),
        ("recheck_candidates", "'T','C','0','test'", 10),
        ("recheck_candidates", "'T','D','0','test'", 10),
    ]:
        cmd = COMMAND.split(f"FUNCTION slack_private.{name}(")[1].split("$command$")[1]
        types = ",".join(["text"] * (args.count(",") + 1))
        seed = ""
        if name == "record_map":
            seed = f"PREPARE seed({params}) AS {BODY}; EXECUTE seed{orphan};"
        if name == "recheck_candidates":
            seed = "INSERT INTO slack_message_map(team_id,slack_channel_id,ts,message_id,origin) VALUES ('T','C','1','hit','slack');"
        cases.append((name, f"{seed} PREPARE op({types}) AS {cmd};", f"EXECUTE op({args})", limit))
    for name in ["read_zip", "read_sync"]:
        read = COMMAND.split(f"FUNCTION slack_private.{name}(")[1].split("$command$")[1]
        for case in ["hit", "empty"]:
            seed = "INSERT INTO channel_user(user_id,channel_id,joined_at) VALUES ('probe','test',now());"
            if case == "empty":
                seed += "UPDATE messages SET import_version=NULL WHERE id='hit';"
            # read_sync additionally returns the one saved participant.
            cases.append((f"{name}_{case}", f"{seed} PREPARE op(text,text,text) AS {read};",
                          "EXECUTE op('test','T','C')", 6 if name == "read_sync" else 5))
    move = COMMAND.split("FUNCTION slack_private.move_reads(")[1].split("$command$")[1]
    src = "46a88c21-0ed8-8e60-2dcf-22bbc6004fab"
    seed = f"""INSERT INTO users(id,user_name,display_name,guest_kind) VALUES('{src}','slack-p','p','deactivated');
               INSERT INTO channel_user(user_id,channel_id,joined_at,import_team_id,import_channel_id)
                  VALUES('{src}','test',now(),'T','C');
               INSERT INTO slack_link_moves(team_id,slack_user_id,user_id,cursors)
                  VALUES('T','P','probe','{{"test":"4102444800"}}');
               UPDATE slack_user_links SET created_at=now() WHERE user_id='probe';"""
    for case in ["hit", "empty"]:
        extra = "UPDATE messages SET import_channel_id='B' WHERE id='hit';" if case == "empty" else ""
        cases.append((f"read_move_{case}", f"{seed} {extra} PREPARE op(text,text) AS {move};",
                      f"EXECUTE op('{src}','probe')", 12))
    for name, setup, statement, limit in cases:
        verify = """DO $$ BEGIN IF NOT EXISTS(SELECT FROM slack_files WHERE team_id='T'
          AND slack_file_id='F' AND message_id='72a3b9ac-6d01-147e-70c4-a1a599ece2d4' AND NOT in_content)
          THEN RAISE EXCEPTION 'mark not cleared'; END IF; END $$;""" if name == "edit_file" else ""
        sql = f"""
        BEGIN;
        SET LOCAL plan_cache_mode=force_generic_plan;
        SET LOCAL zoo.suppress_app_events='on';
        SET LOCAL zoo.slack_import='on';
        \\o /dev/null
        {setup}
        \\o
        {EXPLAIN} {statement};
        {verify}
        ROLLBACK;
        """
        result = json.loads(subprocess.check_output(PSQL, input=sql, text=True))[0]
        plan = result["Plan"]
        rows = visits(plan)
        print(name, total, rows, result["Execution Time"],
              plan["Shared Hit Blocks"] + plan["Shared Read Blocks"])
        if name.startswith("read_") and "idx_messages_import_latest" not in str(plan):
            raise RuntimeError(plan)
        if name == "edit_file" and "idx_slack_files_message" not in str(plan):
            raise RuntimeError(plan)
        if rows > limit or (name == "lookup" and plan["Actual Rows"] != 2):
            raise RuntimeError(plan)


def zip_approvals(start, total):
    # One large unrelated job, with the matching approval at the end of this job.
    if start == 1:
        run("""
        INSERT INTO slack_import_jobs(id,created_by,file_name,file_size,storage_key,team_id,status)
          VALUES ('src','probe','file',1,'zip','T','ready');
        INSERT INTO slack_import_jobs(id,created_by,file_name,file_size,storage_key,team_id,status,source_id,lease_token,lease_until)
          VALUES ('run','probe','file',1,'zip','T','importing','src','active',now()+interval '1 hour');
        INSERT INTO slack_import_approvals(job_id,slack_channel_id,action,is_private,archive) VALUES('run','N','create',false,true);
        SELECT slack_private.create_channel('cc7c4ee9-4781-66d6-9bd2-b835dfd122b2','approved','','probe','false','0','T','N','run','active');
        UPDATE channels SET slack_imported_at=now() WHERE id='cc7c4ee9-4781-66d6-9bd2-b835dfd122b2';
        INSERT INTO slack_import_approvals(job_id,slack_channel_id,action,channel_id,is_private) VALUES('run','C','existing','test',true);
        INSERT INTO slack_import_approvals(job_id,slack_channel_id,action,channel_id,is_private)
          SELECT 'run','C'||i,'existing','other',true FROM generate_series(1,20000) i;
        """)
    run(f"""
    SET session_replication_role=replica;
    INSERT INTO slack_import_approvals(job_id,slack_channel_id,action,channel_id,is_private)
      SELECT 'src','C'||i,'existing','test',true FROM generate_series({start},{total}) i;
    ANALYZE slack_import_approvals;
    ANALYZE slack_import_jobs;
    ANALYZE slack_channels;
    """)
    source = (Path(__file__).parents[1] / "domains/slack/src/import.sql").read_text()
    register = source.split("FUNCTION slack_private.register_zip(")[1].split("$command$")[1]
    for channel, expected in [("C20000", 1), ("missing", 0)]:
        sql = f"""
        BEGIN;
        SET LOCAL plan_cache_mode=force_generic_plan;
        PREPARE target(text,text,text,text,text) AS {register};
        {EXPLAIN} EXECUTE target('T','{channel}','other','run','active');
        ROLLBACK;
        """
        result = json.loads(subprocess.check_output(PSQL, input=sql, text=True))[0]
        plan = result["Plan"]
        print("approval", total, channel, visits(plan), result["Execution Time"],
              plan["Shared Hit Blocks"] + plan["Shared Read Blocks"])
        # Count the INSERT result and both rows of the small jobs fixture, too.
        if (visits(plan) > 5 or plan["Actual Rows"] != expected
                or "slack_import_approvals_pkey" not in json.dumps(plan)):
            raise RuntimeError(plan)


def save_and_react(start, total, samples):
    if start == 1:
        run("""
        INSERT INTO slack_files(team_id,slack_file_id,message_id,channel_id,uploader_id,name,mimetype,lease_token,lease_until,slack_channel_id)
          VALUES ('T','F','hit','test','probe','test','text/plain','active',now()+interval '1 hour','C');
        INSERT INTO slack_users(team_id,slack_user_id,user_id,linked) VALUES('T','P','probe',true);
        INSERT INTO message_reactions(id,message_id,user_id,emoji) VALUES ('prior','root','probe','eyes');
        """)
    run(f"""
    SET session_replication_role=replica;
    INSERT INTO message_reactions(id,message_id,user_id,emoji)
      SELECT 'noise'||i,'load'||i,'probe','eyes' FROM generate_series({start},{total}) i;
    INSERT INTO attachments(id,message_id,channel_id,uploader_id,file_name,file_size,content_type,storage_key)
      SELECT 'att'||i,'load'||i,'other','probe','noise',1,'text/plain','noise'||i FROM generate_series({start},{total}) i;
    INSERT INTO slack_files(team_id,slack_file_id,message_id,channel_id,uploader_id,name,mimetype,status,upload_key,cleanup_started,upload_scope)
      SELECT 'T','noise'||i,'load'||i,'other','probe','noise','text/plain','skipped','noise'||i,true,'A'
      FROM generate_series({start},{total}) i;
    UPDATE slack_files SET upload_scope='A',lease_token='file-v1:A:active',upload_key='attachments/test/dfc07152-9136-6f24-a8dc-62708fd8859c'
      WHERE team_id='T' AND slack_file_id='F' AND message_id='hit';
    ANALYZE slack_files;
    ANALYZE attachments;
    ANALYZE message_reactions;
    ANALYZE slack_users;
    """)
    schema = (Path(__file__).parents[2] / "infra/db/schema.sql").read_text()
    guard = schema.split("FOR reserved IN ", 1)[1].split("  LOOP", 1)[0].replace("NEW.storage_key", "$1")
    for key in ("attachments/test/dfc07152-9136-6f24-a8dc-62708fd8859c", "missing"):
        sql = f"""BEGIN;
        SET LOCAL plan_cache_mode=force_generic_plan;
        PREPARE guard(text) AS {guard};
        {EXPLAIN} EXECUTE guard('{key}');
        ROLLBACK;"""
        result = json.loads(subprocess.check_output(PSQL, input=sql, text=True))[0]
        plan = result["Plan"]
        print("upload_guard", total, visits(plan), result["Execution Time"])
        if visits(plan) > 1 or "idx_slack_files_upload_key" not in str(plan):
            raise RuntimeError(plan)
    for command, args, limit in [
        ("create_channel", "'ff9f79f2-7e56-b858-be4e-20a103349152','new-private','','probe','true','0','T','NEW','',''", 5),
        ("attach", "'dfc07152-9136-6f24-a8dc-62708fd8859c','hit','probe','test','abc','1','text/plain','attachments/test/dfc07152-9136-6f24-a8dc-62708fd8859c','T','F','file-v1:A:active',''", 8),
        ("pin_sync", "'test','false'", 1),
        ("fill_forwards", """'hit','["root"]','1','T','C'""", 5),
        ("reserve_upload", "'T','F','hit','file-v1:A:active','attachments/test/dfc07152-9136-6f24-a8dc-62708fd8859c','A'", 2),
        ("reserve_upload", "'T','F','hit','file-v1:A:active','attachments/test/dfc07152-9136-6f24-a8dc-62708fd8859c','B'", 2),
        ("enqueue_file", "'T','X','','hit','test','','a','text/plain','1','https://files.slack.com/a','false','C','true','A'", 6),
        ("zip_removed", """'["ff9f79f2-7e56-b858-be4e-20a103349152"]','A'""", 2),
        ("finish_import", "'run','active','completed','0','0'", 4),
        ("move_files", "'46a88c21-0ed8-8e60-2dcf-22bbc6004fab','probe'", 9),
        ("finish_zip", "'test','T','C','run','active'", 8),
        ("archive_channels", """'{"N":"cc7c4ee9-4781-66d6-9bd2-b835dfd122b2"}','T','run','active'""", 14),
        ("archive_channels", """'{"N":"cc7c4ee9-4781-66d6-9bd2-b835dfd122b2"}','T','run','expired'""", 14),
        ("finish_zip", "'test','T','C','run','expired'", 8),
        ("pin_zip", "'other','T','C20000','run','active'", 6),
        ("pin_zip", "'other','T','missing','run','active'", 6),
        ("pin_upload", "'T','F','hit','test','dfc07152-9136-6f24-a8dc-62708fd8859c','file-v1:A:active'", 5),
        ("pin_upload", "'T','F','hit','test','dfc07152-9136-6f24-a8dc-62708fd8859c','stale'", 5),
        ("react", "'new','hit','probe','heart','1704070900','T','P','C'", 8),
        ("unreact", "'root','probe','eyes','T','P','C'", 10),
        ("react", "'new','root','probe','eyes','1704070900','T','P','C'", 8),
        ("react", "'new','root','probe','heart','1704070900','T','P','C'", 8),
    ]:
        body = COMMAND.split(f"FUNCTION slack_private.{command}(")[1].split("$command$")[1]
        params = ",".join(["text"] * (args.count(",") + 1))
        setup = ""
        verify = ""
        if command == "zip_removed":
            setup = """INSERT INTO slack_import_jobs(id,created_by,file_name,file_size,status,error,storage_key,storage_scope)
              VALUES('ff9f79f2-7e56-b858-be4e-20a103349152','probe','zip',1,'cancelled','ZIP deletion pending',
              'slack-imports/ff9f79f2-7e56-b858-be4e-20a103349152/export.zip','A');"""
            verify = """DO $$ BEGIN IF NOT EXISTS(SELECT FROM slack_import_jobs
              WHERE id='ff9f79f2-7e56-b858-be4e-20a103349152' AND storage_key='' AND error IS NULL)
              THEN RAISE EXCEPTION 'zip not cleared'; END IF; END $$;"""
        if command == "move_files":
            setup = """INSERT INTO users(id,user_name,display_name,guest_kind)
                VALUES('46a88c21-0ed8-8e60-2dcf-22bbc6004fab','slack-probe','Slack','deactivated');
                INSERT INTO attachments(id,message_id,channel_id,uploader_id,file_name,file_size,content_type,storage_key)
                VALUES('move','hit','test','46a88c21-0ed8-8e60-2dcf-22bbc6004fab','a',1,'text/plain','move');"""
            verify = """DO $$ BEGIN IF NOT EXISTS(SELECT FROM attachments WHERE id='move' AND uploader_id='probe')
                THEN RAISE EXCEPTION 'attachment not moved'; END IF; END $$;"""
        if command == "react":
            expected = "NOT EXISTS" if "'eyes'" in args else "EXISTS"
            verify = f"""DO $$ BEGIN IF NOT ({expected} (SELECT FROM message_reactions WHERE id='new'))
             THEN RAISE EXCEPTION 'unexpected reaction result'; END IF; END $$;"""
        if command == "archive_channels":
            setup = """INSERT INTO slack_channels(team_id,slack_channel_id,channel_id) VALUES('T','N','cc7c4ee9-4781-66d6-9bd2-b835dfd122b2');"""
        sql = f"""
        BEGIN;
        {setup}
        SET LOCAL plan_cache_mode=force_generic_plan;
        SET LOCAL zoo.suppress_app_events='on';
        PREPARE op({params}) AS {body};
        """
        for attempt, result in measure_case(sql, f"EXECUTE op({args})", verify):
            plan = result["Plan"]
            blocks = shared_blocks(plan)
            if attempt == "repeat":
                blocks = check_buffers(samples, (command, args), plan)
            print(command, total, attempt, visits(plan), result["Execution Time"], blocks)
            if command in ("attach", "pin_sync", "fill_forwards") and plan["Actual Rows"] != 1:
                raise RuntimeError((command, plan["Actual Rows"]))
            if command in ("archive_channels", "finish_zip", "pin_upload", "unreact"):
                expected = 0 if "'expired'" in args or "'stale'" in args else 1
                if plan["Actual Rows"] != expected:
                    raise RuntimeError((command, args, plan["Actual Rows"]))
            if command == "move_files" and "idx_attachments_uploader_id" not in str(plan):
                raise RuntimeError(plan)
            if visits(plan) > limit:
                raise RuntimeError(plan)


def queued_files(total):
    # F rows via (team_id, message_id), F sort inputs, <= F primary key probes.
    body = COMMAND.split("FUNCTION slack_private.queued_files(")[1].split("$command$")[1]
    installed = subprocess.check_output(PSQL, input="""
        SELECT prosrc FROM pg_proc WHERE oid='slack_private.queued_files(text,text,text)'::regprocedure;
    """, text=True)
    if installed.strip() != body.strip():
        raise RuntimeError("queued_files differs from installed function")

    for count in (0, 1, 8, 32):
        for mode in ("force_generic_plan", "force_custom_plan"):
            sql = f"""
            BEGIN;
            SET LOCAL plan_cache_mode={mode};
            WITH files AS (
                SELECT 'Q'||i AS file, substr(encode(sha256(convert_to(
                    'slack-file:T:Q'||i||':root','UTF8')),'hex'),1,32)::uuid::text AS id
                FROM generate_series(1,{count}) i
            ), added AS (
                INSERT INTO attachments(id,message_id,channel_id,uploader_id,file_name,file_size,content_type,storage_key)
                SELECT id,'root','test','probe',file,1,'text/plain',id FROM files
            )
            INSERT INTO slack_files(team_id,slack_channel_id,slack_file_id,message_id,channel_id,uploader_id,name,mimetype,status,attachment_id)
                SELECT 'T','C',file,'root','test','probe',file,'text/plain','done',id FROM files;
            PREPARE lookup(text,text,text) AS {body};
            {EXPLAIN} EXECUTE lookup('T','root','C');
            SET LOCAL ROLE zoo_slack_worker;
            SELECT coalesce(json_agg(f::json), '[]'::json) FROM slack_private.queued_files('T','root','C') AS f;
            ROLLBACK;"""
            output = subprocess.check_output(PSQL, input=sql, text=True)
            result, end = json.JSONDecoder().raw_decode(output)
            actual = json.loads(output[end:])
            expected = sorted(f"Q{i+1}" for i in range(count))
            if [r["id"] for r in actual] != expected or not all(r["attached"] for r in actual):
                raise RuntimeError((count, actual))
            plan = result[0]["Plan"]
            scans = {}
            sort_inputs = 0
            for node in nodes(plan):
                rows = node["Actual Rows"] * node["Actual Loops"]
                if rows > count or node.get("Temp Written Blocks", 0):
                    raise RuntimeError(node)
                if node["Node Type"] == "Sort":
                    child = node["Plans"][0]
                    sort_inputs += child["Actual Rows"] * child["Actual Loops"]
                if "Relation Name" in node:
                    if node.get("Index Name") in scans:
                        raise RuntimeError(node)
                    scans[node.get("Index Name")] = (rows, node["Actual Loops"])
                    if visits({**node, "Plans": []}) != rows:
                        raise RuntimeError(node)
            print("queued_files", total, mode, count, scans, sort_inputs, result[0]["Planning Time"],
                  result[0]["Execution Time"], plan["Shared Hit Blocks"] + plan["Shared Read Blocks"])
            if sort_inputs > count or scans != {"idx_slack_files_message": (count, 1), "attachments_pkey": (count, count)}:
                raise RuntimeError(plan)


def intermediate(plan):
    # Include CTE scans, materialization, join filters and repeated loops.
    rows = sum(plan.get(k, 0) for k in ("Actual Rows", "Rows Removed by Filter",
               "Rows Removed by Join Filter", "Rows Removed by Index Recheck"))
    return rows * plan["Actual Loops"] + sum(intermediate(n) for n in plan.get("Plans", []))


def nodes(plan):
    yield plan
    for child in plan.get("Plans", []):
        yield from nodes(child)


def job_budget(directory, total, samples):
    # The fixture also has one leased import. Pin its expiry inside this transaction.
    body = (directory / "claim_job.sql").read_text().format(
        jobs="slack_private.runnable_jobs", filter="", MAX_ATTEMPTS=5, LEASE_SQL="interval '2 minutes'")
    for mode in ("force_generic_plan", "force_custom_plan"):
        for count, scope in ((0, "B"), (8, "B"), (8, "A")):
            sql = f"""BEGIN;
            UPDATE slack_import_jobs SET lease_until=now()+interval '1 hour' WHERE id='run';
            INSERT INTO slack_import_jobs(id,created_by,file_name,file_size,status,storage_key,storage_scope)
              SELECT 'lease'||i,'probe','zip',1,'fetching_files','zip','B' FROM generate_series(1,{count}) i;
            SET LOCAL ROLE zoo_slack_worker;
            SET LOCAL plan_cache_mode={mode};
            PREPARE op(text) AS {body};
            """
            for attempt, result in measure_case(sql, f"EXECUTE op('zip-v2:{scope}:claim')"):
                plan = result["Plan"]
                cap = count + 1
                work = sum(visits({**n, "Plans": []}) for n in nodes(plan) if "Relation Name" in n)
                blocks = shared_blocks(plan)
                if attempt == "repeat":
                    blocks = check_buffers(samples, ("claim_job", mode, count, scope), plan)
                print("claim_job", total, mode, count, scope, attempt, work, intermediate(plan), result["Execution Time"], blocks)
                if ("idx_slack_import_jobs_runnable" not in str(plan) or work > 2 * cap + 1
                        or plan["Actual Rows"] != int(count > 0 and scope == "B")
                        or intermediate(plan) > 12 * cap or plan["Temp Written Blocks"]
                        or any(n["Node Type"] == "Sort" and n["Plans"][0]["Actual Rows"] > cap for n in nodes(plan))):
                    raise RuntimeError(("claim_job", mode, count, work, plan))


def file_budget(directory, total, samples):
    # A holds N pending rows. B and legacy each contribute at most one immediately
    # eligible candidate to the final sort. No blocked rows in these two ranges.
    body = (directory / "claim_file.sql").read_text().replace(
        "{verified}", "slack_private.upload_verified(m.id,f.team_id,f.slack_channel_id,f.channel_id)"
    ).replace("{FILE_LEASE_SQL}", "interval '10 minutes'")
    for mode in ("force_generic_plan", "force_custom_plan"):
        for count in (0, 8):
            sql = f"""BEGIN;
            INSERT INTO slack_files(team_id,slack_file_id,message_id,channel_id,uploader_id,name,mimetype,status,upload_scope)
              SELECT 'T','claim'||i,'load'||i,'test','probe','claim','text/plain','pending',
                CASE WHEN i%2=0 THEN 'B' END FROM generate_series(1,{count}) i;
            SET LOCAL ROLE zoo_slack_worker;
            SET LOCAL plan_cache_mode={mode};
            PREPARE op(text,text,text,text,text) AS {body};
            """
            for attempt, result in measure_case(sql, "EXECUTE op('T','file-v1:B:claim','3','true','B')"):
                plan = result["Plan"]
                scans = [n for n in nodes(plan) if n.get("Index Name") == "idx_slack_scoped_recovery"]
                work = sum(visits({**n, "Plans": []}) for n in scans)
                blocks = plan["Shared Hit Blocks"] + plan["Shared Read Blocks"]
                if (len(scans) != 1 or scans[0]["Actual Loops"] != 2 or work != min(count, 2)
                        or "upload_scope" not in scans[0].get("Index Cond", "") or plan["Actual Rows"] != int(count > 0)
                        or intermediate(plan) > 128 or plan["Temp Written Blocks"] or blocks > 256):
                    raise RuntimeError(("claim_file", mode, count, attempt, work, blocks, plan))
                if attempt == "repeat":
                    check_buffers(samples, ("claim_file_range", mode, count), scans[0], context=plan)
                    check_buffers(samples, ("claim_file", mode, count), plan)
                print("claim_file", total, mode, count, attempt, work, intermediate(plan), result["Execution Time"], blocks)
                for node in nodes(plan):
                    if node["Node Type"] in ("Sort", "Incremental Sort") and node["Plans"][0]["Actual Rows"] * node["Actual Loops"] > 2:
                        raise RuntimeError(node)

        # One job, J=8 rows. Run the API and worker statements without committing.
        for name, params, args, cap, index in [
            ("reset_files", "text", "'zip1'", 8, "idx_slack_files_job_status"),
            ("restart_files", "text,text", "'zip1','A'", 9, "idx_slack_files_job_status"),
            ("file_batch", "text,text", "'zip1','A'", 8, "idx_slack_files_job_status"),
        ]:
            body_sql = (directory / (name + ".sql")).read_text()
            sql = f"""BEGIN;
            UPDATE slack_import_jobs SET status='completed',
              updated_at=now()-interval '2 days' WHERE id='zip1';
            UPDATE slack_files SET cleanup_started=false,lease_until=NULL,
              status='{"failed" if name == "reset_files" else "pending"}' WHERE job_id='zip1';
            SET LOCAL plan_cache_mode={mode};
            PREPARE op({params}) AS {body_sql};
            """
            for attempt, result in measure_case(sql, f"EXECUTE op({args})"):
                plan = result["Plan"]
                scans = sum(visits({**n, "Plans": []}) for n in nodes(plan) if "Relation Name" in n)
                # Allow up to four extra index/heap blocks per fixture row.
                blocks = shared_blocks(plan)
                if attempt == "repeat":
                    blocks = check_buffers(samples, (name, mode), plan, allowance=4 * 8)
                print(name, total, mode, attempt, scans, result["Execution Time"], blocks)
                matched = plan["Plans"][0] if name in ("reset_files", "restart_files") else plan
                if (matched["Actual Rows"] != (8 if name in ("reset_files", "file_batch") else 1)
                        or scans > cap or index not in str(plan) or intermediate(plan) > cap * 8
                        or plan["Temp Written Blocks"] or any(n["Node Type"] == "Sort" and
                        n["Plans"][0]["Actual Rows"] * n["Actual Loops"] > cap for n in nodes(plan))):
                    raise RuntimeError((name, plan))


def cleanup_budget(start, total, samples):
    # Keep the backlog outside the due window. Even an empty pass must stop at
    # the time bound, including when all cleanup leases are still held.
    run(f"""
    SET session_replication_role=replica;
    INSERT INTO slack_import_jobs(id,created_by,file_name,file_size,status,error,storage_key,available_at,storage_scope)
      SELECT 'zip'||i,'probe','zip',1,'cancelled','ZIP deletion pending',
             'slack-imports/zip'||i||'/export.zip',now()+interval '1 day','A'
      FROM generate_series({start},{total}) i;
    INSERT INTO slack_files(team_id,slack_file_id,message_id,channel_id,uploader_id,name,mimetype,status,
                            upload_key,cleanup_started,lease_until,upload_scope)
      SELECT 'T','pending'||i,'load'||i,'other','probe','pending','text/plain','pending','pending'||i,true,
             now()+interval '1 day','A' FROM generate_series({start},{total}) i;
    UPDATE slack_files SET job_id='zip1' WHERE team_id='T' AND
      (slack_file_id,message_id) IN (SELECT 'pending'||i,'load'||i FROM generate_series(1,8) i);
    ANALYZE slack_files;
    ANALYZE slack_import_jobs;
    """)
    directory = Path(__file__).parents[1] / "domains/slack/src"
    job_budget(directory, total, samples)
    file_budget(directory, total, samples)
    # 16 candidates + 16 locks + 16 updates + 16 RETURNING rows. For HEAD recovery
    # the UPDATE matches the full key. The lease takes only the first candidate.
    generation = subprocess.check_output(PSQL, input="SELECT xmin::text FROM slack_files WHERE team_id='T' AND slack_file_id='noise1' AND message_id='load1';", text=True).strip()
    for name, index, cap, params, args, hits in [
        ("retry_zip", "idx_slack_scoped_zip_retry", 64, "(text)", "('A')", 16),
        ("retired_uploads", "idx_slack_scoped_retired_uploads", 64, "(text)", "('A')", 16),
        ("recover_upload", ("slack_files_pkey", "idx_slack_files_upload_key"), 1, "(text,text,text,text,text,text,text)",
         "('T','noise1','load1','noise1',':generation','true','A')", 1),
        ("recover_upload", ("slack_files_pkey", "idx_slack_files_upload_key"), 1, "(text,text,text,text,text,text,text)",
         "('T','noise1','load1','noise1',':generation','false','A')", 1),
        ("late_put", ("slack_files_pkey", "idx_slack_files_upload_key"), 1, "(text,text,text,text,text,text)",
         "('T','noise1','load1','noise1','expired','A')", 1),
        ("check_file_storage", "idx_slack_files_job_status", 8, "(text,text)", "('zip1','A')", 1),
        ("check_storage", "slack_import_jobs_pkey", 1, "(text,text)", "('zip1','worker')", 1),
        ("increment_files", "slack_import_jobs_pkey", 1, "(text)", "('zip1')", 1),
        ("claim_cleanup", "idx_slack_scoped_team_cleanup", 5, "(text,text,text)", "('T','claim','A')", 1),
        ("claim_cleanup", "idx_slack_scoped_pending_cleanup", 5, "(text,text,text)", "('','claim','A')", 1),
    ]:
        body = (directory / (name + ".sql")).read_text()
        if index == "idx_slack_scoped_team_cleanup":
            body = body.replace("/*team*/", "team_id BETWEEN $1 AND $1 AND").replace("lease_until NULLS FIRST,team_id", "team_id,lease_until NULLS FIRST")
        args = args.replace(":generation", generation) if ":generation" in args else args
        for due in (False, True):
            setup = ""
            if due and name == "check_file_storage":
                setup = "UPDATE slack_files SET upload_scope='B' WHERE job_id='zip1' AND slack_file_id='pending8';"
            if due and name == "check_storage":
                setup = "UPDATE slack_import_jobs SET storage_scope='api' WHERE id='zip1';"
            if due and name == "retry_zip":
                setup = """UPDATE slack_import_jobs SET available_at=now()
                            WHERE id IN (SELECT 'zip'||i FROM generate_series(1,64) i);"""
            if due and name == "retired_uploads":
                setup = """UPDATE slack_files SET updated_at=now()-interval '2 hours' WHERE team_id='T'
                          AND (slack_file_id,message_id) IN
                          (SELECT 'noise'||i,'load'||i FROM generate_series(1,64) i);"""
            if due and name == "claim_cleanup":
                setup = """UPDATE slack_files SET lease_until=NULL WHERE team_id='T'
                          AND (slack_file_id,message_id) IN
                          (SELECT 'pending'||i,'load'||i FROM generate_series(1,64) i);"""
            values = args
            if not due:
                values = args.replace("'zip1'", "'missing'")
                if name == "check_file_storage":
                    values = args
                if name == "late_put":
                    values = args.replace("'load1'", "'missing'")
                if name == "recover_upload":
                    # 同じキーが HEAD 後に新しい世代に変わった場合は pending に戻さない。
                    setup = """UPDATE slack_files SET updated_at=now()
                               WHERE team_id='T' AND slack_file_id='noise1' AND message_id='load1';"""
            for mode in ("force_generic_plan", "force_custom_plan"):
                sql = f"""BEGIN;
                {setup}
                SET LOCAL ROLE zoo_slack_worker;
                SET LOCAL plan_cache_mode={mode};
                PREPARE op{params} AS {body};
                {EXPLAIN} EXECUTE op{values};
                ROLLBACK;"""
                result = json.loads(subprocess.check_output(PSQL, input=sql, text=True))[0]
                plan = result["Plan"]
                print(name, total, mode, due, visits(plan), intermediate(plan), result["Execution Time"],
                      plan["Shared Hit Blocks"] + plan["Shared Read Blocks"])
                matched = plan["Plans"][0] if name in ("increment_files","recover_upload","late_put") else plan
                indexes = (index,) if isinstance(index, str) else index
                if (matched["Actual Rows"] != (hits if due else 0) or visits(plan) > cap or intermediate(plan) > cap * 8
                        or not any(key in json.dumps(plan) for key in indexes)):
                    raise RuntimeError((name, total, mode, due, plan))




def deadline_budget(directory, start, total, samples):
    run(f"""
    SET session_replication_role=replica;
    INSERT INTO slack_import_jobs(id,created_by,file_name,file_size,status,storage_key,updated_at,storage_scope)
      SELECT 'expired'||i,'probe','zip',1,'cancelled',
             'slack-imports/expired'||i||'/export.zip','2020-01-01 00:00:00+00','B'
      FROM generate_series({start},{total}) i;
    INSERT INTO slack_files(team_id,slack_file_id,message_id,channel_id,uploader_id,name,mimetype,
                            upload_key,lease_until,lease_token,attempts,upload_scope)
      SELECT 'T','expired'||i,'load'||i,'other','probe','expired','text/plain',
             'expired'||i,'2020-01-01 00:00:00+00','expired',3,'D' FROM generate_series({start},{total}) i;
    ANALYZE slack_files;
    ANALYZE slack_import_jobs;
    """)
    late = (directory / "late_zip.sql").read_text()
    reap = (directory / "reap_files.sql").read_text()
    for mode in ("force_generic_plan", "force_custom_plan"):
        for size, cursor, count in ((0, "", 0), (105, "", 100), (105, "probezip100", 5)):
            sql = f"""BEGIN;
            INSERT INTO slack_import_jobs(id,created_by,file_name,file_size,status,storage_key,updated_at,storage_scope)
              SELECT id,'probe','zip',1,'failed','slack-imports/'||id||'/export.zip','2020-01-02 00:00:00+00','A'
              FROM (SELECT 'probezip'||lpad(i::text,3,'0') AS id FROM generate_series(1,{size}) i) fixture;
            SET LOCAL ROLE zoo_slack_worker;
            SET LOCAL plan_cache_mode={mode};
            PREPARE op(text,text,text,text) AS {late};
            """
            deadline = "2020-01-02 00:00:00+00" if cursor else "-infinity"
            execute = f"EXECUTE op('86400','A','{deadline}','{cursor}')"
            for attempt, result in measure_case(sql, execute):
                plan = result["Plan"]
                index = [n for n in nodes(plan) if n.get("Index Name") == "idx_slack_scoped_zip_cleanup"]
                blocks = plan["Shared Hit Blocks"] + plan["Shared Read Blocks"]
                print("late_zip", total, mode, size, cursor, attempt, visits(plan), result["Planning Time"], result["Execution Time"], blocks)
                if (len(index) != 1 or visits(plan) != count or plan["Actual Rows"] != count
                        or "storage_scope" not in index[0].get("Index Cond", "")
                        or blocks > 256 or any(n["Node Type"] == "Sort" for n in nodes(plan))):
                    raise RuntimeError(plan)
                if attempt == "repeat":
                    check_buffers(samples, ("late_zip", mode, size, cursor), plan)

        for size in (0, 8, 64):
            for team, index in (("T", "idx_slack_scoped_team_expired_files"), ("", "idx_slack_scoped_expired_files")):
                sql = f"""BEGIN;
                UPDATE slack_files SET cleanup_started=false,job_id='zip1',lease_token='expired',
                  attempts=3,lease_until=now()-interval '1 hour',upload_key=NULL,
                  upload_scope=CASE WHEN right(slack_file_id,1) IN ('0','2','4','6','8') THEN 'A' END
                  WHERE team_id='T' AND (slack_file_id,message_id) IN
                    (SELECT 'pending'||i,'load'||i FROM generate_series(1,{size}) i);
                SET LOCAL ROLE zoo_slack_worker;
                SET LOCAL plan_cache_mode={mode};
                PREPARE op(text,text) AS {reap};
                """
                verify = f"""DO $$ BEGIN
                  IF (SELECT processed_files FROM slack_import_jobs WHERE id='zip1') IS DISTINCT FROM {min(size,32)}
                  THEN RAISE EXCEPTION 'unexpected processed files'; END IF;
                END $$;"""
                for attempt, result in measure_case(sql, f"EXECUTE op('{team}','A')", verify):
                    plan = result["Plan"]
                    active = [n for n in nodes(plan) if n.get("Index Name") == index and n["Actual Loops"]]
                    blocks = shared_blocks(plan)
                    scans = sum(visits({**n, "Plans": []}) for n in nodes(plan) if "Relation Name" in n)
                    print("reap", total, mode, size, team, attempt, scans,
                          result["Planning Time"], result["Execution Time"], blocks,
                          [(node["Index Name"], visits(node), shared_blocks(node)) for node in active])
                    if (len(active) != 1 or active[0]["Actual Loops"] != 2 or visits(active[0]) != size
                            or "upload_scope" not in active[0].get("Index Cond", "")
                            or scans > size + 96 or intermediate(plan) > 16 + size * 20 or plan["Temp Written Blocks"]
                            or any(n["Node Type"] == "Sort" and
                                   n["Plans"][0]["Actual Rows"] * n["Actual Loops"] > size for n in nodes(plan))):
                        raise RuntimeError(("reap plan", total, mode, size, team, attempt, scans, plan))
                    if attempt == "repeat":
                        check_buffers(samples, ("reap_range", mode, size, team), active[0], context=plan)
                        check_buffers(samples, ("reap", mode, size, team), plan)


def measure():
    run("""
    DO $$ BEGIN
      IF EXISTS(SELECT FROM messages) THEN RAISE EXCEPTION 'Expected empty DB'; END IF;
    END $$;
    INSERT INTO users(id,user_name,display_name) VALUES ('probe','probe','Test');
    INSERT INTO slack_user_links(user_id,team_id,slack_user_id,access_token_enc) VALUES('probe','T','P','dummy');
    INSERT INTO channels(id,channel_name,created_user_id,is_private)
      VALUES ('other','other','probe',true),('test','test','probe',true);
    INSERT INTO slack_channels(team_id,slack_channel_id,channel_id) VALUES('T','C','test');
    INSERT INTO messages(id,channel_id,user_id,content) VALUES ('root','test','probe','test');
    """)
    run("""INSERT INTO slack_message_map(team_id,slack_channel_id,ts,message_id,origin)
           VALUES ('T','C','1704070000','root','zoo');
           INSERT INTO messages(id,channel_id,user_id,content,import_version)
           VALUES ('hit','test','probe','@slack-probe',1);
           UPDATE messages SET import_team_id='T',import_channel_id='C' WHERE id='hit';""")
    # Keep even the small lookup tables large enough for stable index plans.
    run("""
    SET session_replication_role=replica;
    INSERT INTO users(id,user_name,display_name)
      SELECT 'budget-user-'||i,'budget-user-'||i,'Unrelated user' FROM generate_series(1,1024) i;
    ANALYZE users;
    INSERT INTO channels(id,channel_name,created_user_id,is_private)
      SELECT 'extra'||i,'extra'||i,'probe',true FROM generate_series(1,1024) i;
    INSERT INTO slack_channels(team_id,slack_channel_id,channel_id)
      SELECT 'Z','C'||i,'extra'||i FROM generate_series(1,1024) i;
    INSERT INTO slack_import_jobs(id,created_by,file_name,file_size,status,storage_key)
      SELECT 'extra'||i,'probe','file',1,'completed','zip' FROM generate_series(1,1024) i;
    ANALYZE channels;
    ANALYZE slack_channels;
    ANALYZE slack_import_jobs;
    """)
    baseline = {}
    samples = {}
    for start, total in [(1, 300000), (300001, 1000000)]:
        run(f"""
        SET session_replication_role=replica;
        INSERT INTO messages(id,channel_id,user_id,content,import_version,import_team_id,import_channel_id)
          SELECT 'load'||i,'test','probe','@slack-other @slack-probe',1,'OTHER','B' FROM generate_series({start},{total}) i;
        VACUUM ANALYZE messages;
        """)
        zip_approvals(start, total)
        save_and_react(start, total, samples)
        queued_files(total)
        mentions(total, baseline)
        replay_and_lookup(total)
        cleanup_budget(start, total, samples)
        for count in [1, 8]:
            with ThreadPoolExecutor(count) as pool:
                rows = [row for group in pool.map(lambda i: list(sample(i)), range(count))
                        for row in group]
            print(total, count, "visits / buffers / plan ms / execution ms")
            for col in zip(*rows):
                print("first, p50, p95, max", col[0], *[sorted(col)[i] for i in
                      (len(col)//2, int(.95*len(col)), -1)])
            buffers = sorted(row[1] for row in rows)[len(rows)//2]
            # Parent, existing ID, origin and at most one child. Allow index
            # height changes and contention, but not linear growth with history.
            if max(row[0] for row in rows) > 10 or buffers > 2 * baseline.setdefault(count, buffers):
                raise RuntimeError("Slack reply exceeded work budget")

    # Add the skewed expired rows after the regular claim scenarios. Otherwise
    # expiry-only data from the smaller scale changes the claim fixture for the
    # larger scale and the two claim plans no longer measure the same workload.
    directory = Path(__file__).parents[1] / "domains/slack/src"
    for start, total in [(1, 300000), (300001, 1000000)]:
        deadline_budget(directory, start, total, samples)


if __name__ == "__main__":
    measure()
