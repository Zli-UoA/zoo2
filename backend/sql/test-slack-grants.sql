-- 空の検証 DB だけで実行する。ロールは隔離クラスタ内に用意する。
\set ON_ERROR_STOP on
\ir slack-grants.sql
\ir slack-grants.sql
BEGIN;
INSERT INTO users(id,user_name,display_name) VALUES ('probe','probe','Test');
INSERT INTO slack_user_links(user_id,team_id,slack_user_id,access_token_enc) VALUES ('probe','T','P','dummy');
INSERT INTO channels(id,channel_name,created_user_id,is_private) VALUES ('test','test','probe',true);
INSERT INTO slack_channels(team_id,slack_channel_id,channel_id) VALUES ('T','C','test');
INSERT INTO messages(id,channel_id,user_id,content) VALUES ('zoo','test','probe','original');
INSERT INTO slack_message_map(team_id,slack_channel_id,ts,message_id,origin)
VALUES ('T','C','1704067200','zoo','zoo');

INSERT INTO users(id,user_name,display_name,guest_kind) VALUES
 ('normal','normal','Normal','none'),('stopped','stopped','Stopped','deactivated'),
 ('ccdbce9c-6020-be7d-0adf-2d9d980719af','slack-test','Slack','deactivated'),('linked','linked','Linked','none');
INSERT INTO slack_user_links(user_id,team_id,slack_user_id,access_token_enc) VALUES('linked','T','U','dummy');
INSERT INTO channel_user(user_id,channel_id,joined_at) VALUES('stopped','test',now()),('ccdbce9c-6020-be7d-0adf-2d9d980719af','test',now());
INSERT INTO messages(id,channel_id,user_id,content,created_at) VALUES
 ('ordinary','test','stopped','ordinary',to_timestamp(1704070020)),('owned','test','ccdbce9c-6020-be7d-0adf-2d9d980719af','owned',now());
INSERT INTO attachments(id,message_id,uploader_id,channel_id,file_name,file_size,content_type,storage_key)
 SELECT id,id,user_id,channel_id,'notes',4,'text/plain','test/'||id FROM messages WHERE id IN ('ordinary','owned');
INSERT INTO slack_files(team_id,slack_file_id,message_id,channel_id,uploader_id,name,mimetype)
 SELECT 'T',id,id,channel_id,user_id,'notes','text/plain' FROM messages WHERE id IN ('ordinary','owned');
-- 同じファイル名や取得済み印だけで、別投稿の添付を空本文の根拠にしない。
SAVEPOINT attachment_check;
INSERT INTO slack_files(team_id,slack_channel_id,slack_file_id,message_id,channel_id,uploader_id,name,mimetype,status,attachment_id)
 SELECT 'T','C',fid,'owned','test','probe','notes','text/plain',state,
   substr(encode(sha256(convert_to('slack-file:T:'||fid||':owned','UTF8')),'hex'),1,32)::uuid::text
 FROM (VALUES ('ok','done'),('other','done'),('missing','done'),('waiting','pending'),('denied','skipped')) f(fid,state);
INSERT INTO attachments(id,message_id,uploader_id,channel_id,file_name,file_size,content_type,storage_key)
 SELECT attachment_id,CASE WHEN slack_file_id='other' THEN 'ordinary' ELSE 'owned' END,
   'probe','test','notes',4,'text/plain','attachments/test/'||attachment_id
 FROM slack_files WHERE attachment_id IS NOT NULL AND slack_file_id<>'missing';
SET LOCAL ROLE zoo_slack_worker;
DO $$ BEGIN
  IF (SELECT array_agg(r::json->>'id') FROM slack_private.queued_files('T','owned','C') r
      WHERE (r::json->>'attached')::boolean) IS DISTINCT FROM ARRAY['ok']
    OR EXISTS(SELECT FROM slack_private.queued_files('T','owned','OTHER') r WHERE (r::json->>'attached')::boolean)
    OR EXISTS(SELECT FROM slack_private.queued_files('OTHER','owned','C'))
  THEN RAISE EXCEPTION 'Unexpected attachment match'; END IF;
END $$;
ROLLBACK TO attachment_check;
SET LOCAL ROLE zoo_slack_worker;
SET LOCAL zoo.suppress_app_events='on';
SET LOCAL zoo.slack_import='on';
DO $$
DECLARE relation text;
BEGIN
  IF has_column_privilege('slack_files','uploader_id','UPDATE') THEN RAISE EXCEPTION 'Direct uploader grant'; END IF;
  BEGIN
    UPDATE slack_files SET uploader_id='normal' WHERE slack_file_id='owned';
    RAISE EXCEPTION 'Direct uploader change';
  EXCEPTION WHEN insufficient_privilege THEN NULL; END;
  PERFORM slack_private.move_queued_files('stopped','linked');
  PERFORM slack_private.move_queued_files('ccdbce9c-6020-be7d-0adf-2d9d980719af','normal');
  PERFORM slack_private.move_queued_files('ccdbce9c-6020-be7d-0adf-2d9d980719af','linked');
  IF EXISTS(SELECT FROM slack_files WHERE uploader_id IN ('linked','normal')) THEN RAISE EXCEPTION 'Premature move'; END IF;
  FOREACH relation IN ARRAY ARRAY['messages','channels','channel_user','users','attachments','user_role','slack_user_links','slack_import_approvals']
  LOOP
    IF has_any_column_privilege(relation,'INSERT,UPDATE') OR has_table_privilege(relation,'DELETE,TRUNCATE') THEN
      RAISE EXCEPTION 'Unexpected direct write access on %',relation;
    END IF;
  END LOOP;
  IF has_column_privilege('messages','content','SELECT') OR has_schema_privilege('slack_private','CREATE') THEN
    RAISE EXCEPTION 'Unexpected body or DDL access';
  END IF;
  -- 別チームの対応と衝突する ID、由来のない ID では保存しない。
  PERFORM slack_private.apply_message('unrelated','probe','test','invalid','1704070000','','','','','1','off','','T','C','P');
  PERFORM slack_private.apply_message('75b2b88a-6ff7-d80e-dc8d-a5073bebc377','probe','test','invalid','1704070000','','','','','1','off','','other','C','P');
  IF EXISTS(SELECT FROM messages WHERE id IN ('unrelated','75b2b88a-6ff7-d80e-dc8d-a5073bebc377')) THEN
    RAISE EXCEPTION 'Unexpected import identity';
  END IF;
  BEGIN
    INSERT INTO slack_private.import_map(team_id,slack_channel_id,ts,message_id,origin)
      VALUES ('T','C','1704070020','ordinary','zoo');
    RAISE EXCEPTION 'Forged Zoo mapping';
  EXCEPTION WHEN insufficient_privilege THEN NULL; END;
  PERFORM slack_private.record_map('T','C','1704070020','ordinary');
  IF EXISTS(SELECT FROM slack_private.lookup_message('ordinary','test','','T','C'))
    OR EXISTS(SELECT FROM slack_private.lookup_page('[{"id":"ordinary","ts":""}]','test','T','C')) THEN
    RAISE EXCEPTION 'Ordinary message exposed';
  END IF;
  PERFORM slack_private.edit_message('ordinary','wrong','','','','1704070000','T','C');
  PERFORM slack_private.remove_message('ordinary','test','T','C');
  PERFORM slack_private.remove_history('[{"id":"ordinary","ts":"1704070020"}]','test','T','C');
  PERFORM slack_private.rewrite_mentions('ordinary','wrong','','','T','C','[]');
  PERFORM slack_private.rewrite_mentions('zoo','wrong','','','T','C','[]');
  PERFORM slack_private.mark_channel('test','created');
  PERFORM slack_private.join_creator('normal','test');
  PERFORM slack_private.join_member('normal','test','T','C');
  PERFORM slack_private.join_creator('probe','test');
  IF EXISTS(SELECT FROM channel_user WHERE user_id='probe' AND channel_id='test') THEN
    RAISE EXCEPTION 'Rejoined without approval';
  END IF;
  IF to_regprocedure('slack_private.create_private(text,text,text,text,text,text,text,text,text)') IS NOT NULL
     OR EXISTS(SELECT FROM slack_private.create_channel('ff9f79f2-7e56-b858-be4e-20a103349152','new-private','','probe','true','0','T','NEW','',''))
     THEN RAISE EXCEPTION 'private creation without API verification'; END IF;
  PERFORM slack_private.move_messages('stopped','linked');
  PERFORM slack_private.transfer_members('stopped','linked');
  PERFORM slack_private.move_files('stopped','linked');
  PERFORM slack_private.transfer_members('ccdbce9c-6020-be7d-0adf-2d9d980719af','normal');
  PERFORM slack_private.move_files('ccdbce9c-6020-be7d-0adf-2d9d980719af','normal');
  PERFORM slack_private.move_messages('ccdbce9c-6020-be7d-0adf-2d9d980719af','normal');
  IF EXISTS(SELECT FROM channel_user WHERE user_id IN ('linked','normal')) THEN
    RAISE EXCEPTION 'Unauthorized private membership';
  END IF;
  IF EXISTS(SELECT FROM slack_private.lookup_page('[{"id":"zoo","ts":""}]','test','T','C') r
       WHERE r::jsonb <> '{"id":"zoo","deleted":false}'::jsonb)
    OR NOT EXISTS(SELECT FROM slack_private.lookup_page('[{"id":"zoo","ts":""}]','test','T','C')) THEN
    RAISE EXCEPTION 'Zoo metadata missing or body exposed';
  END IF;
  IF has_table_privilege('slack_channels','INSERT,DELETE') OR has_column_privilege('slack_channels','channel_id','UPDATE')
     OR has_column_privilege('slack_channels','creator_slack_user_id','UPDATE')
     OR has_column_privilege('slack_import_jobs','team_id','UPDATE')
     OR has_column_privilege('slack_import_jobs','mappings','UPDATE') THEN
    RAISE EXCEPTION 'Writable approval';
  END IF;
  PERFORM slack_private.apply_message('75b2b88a-6ff7-d80e-dc8d-a5073bebc377','normal','test','wrong','1704070000','','','','','1','off','','T','C','P');
  PERFORM slack_private.apply_message('75b2b88a-6ff7-d80e-dc8d-a5073bebc377','probe','test','wrong','1704070000','','','','','1','off','','T','C','U');
  PERFORM slack_private.apply_message('75b2b88a-6ff7-d80e-dc8d-a5073bebc377','probe','ff9f79f2-7e56-b858-be4e-20a103349152','wrong','1704070000','','','','','1','off','','T','C','P');
  IF EXISTS(SELECT FROM messages WHERE id='75b2b88a-6ff7-d80e-dc8d-a5073bebc377') THEN RAISE EXCEPTION 'Wrong identity or destination'; END IF;
  FOR i IN 1..2 LOOP
    PERFORM slack_private.apply_message('75b2b88a-6ff7-d80e-dc8d-a5073bebc377','probe','test','first','1704070000','','zoo','','','1','off','','T','C','P');
    PERFORM slack_private.apply_message('75b2b88a-6ff7-d80e-dc8d-a5073bebc377','probe','test','changed','1704070000','1704070001.000002','zoo','','','1','off','','T','C','P');
    PERFORM slack_private.apply_message('75b2b88a-6ff7-d80e-dc8d-a5073bebc377','probe','test','stale','1704070000','1704070001.000001','zoo','','','1','off','','T','C','P');
    PERFORM slack_private.edit_message('75b2b88a-6ff7-d80e-dc8d-a5073bebc377','stale','','1704070000','','1704070000','T','C');
    PERFORM slack_private.remove_message('zoo','test','T','C');
    PERFORM slack_private.edit_message('zoo','echo','','1704070001','','1704070000','T','C');
    PERFORM slack_private.enqueue_file('T','F','','75b2b88a-6ff7-d80e-dc8d-a5073bebc377','test','normal','notes','text/plain','4','','false','C','false','A');
    UPDATE slack_files SET lease_token='file-v1:A:active',lease_until=now()+interval '1 minute' WHERE team_id='T' AND slack_file_id='F';
    PERFORM slack_private.enqueue_file('T','F','retry','75b2b88a-6ff7-d80e-dc8d-a5073bebc377','test','probe','changed','text/plain','10','changed','false','C','true','A');
    IF to_regprocedure('slack_private.enqueue_file(text,text,text,text,text,text,text,text,text,text,text,text)') IS NOT NULL
      OR NOT EXISTS(SELECT FROM slack_files WHERE team_id='T' AND slack_file_id='F' AND lease_token='file-v1:A:active' AND name='notes' AND uploader_id='probe') THEN
      RAISE EXCEPTION 'Old command or overwritten lease';
    END IF;
    IF has_column_privilege('slack_files','upload_scope','UPDATE')
      OR has_column_privilege('slack_import_jobs','storage_scope','UPDATE')
      OR EXISTS(SELECT FROM slack_private.reserve_upload('T','F','75b2b88a-6ff7-d80e-dc8d-a5073bebc377','file-v1:A:active','attachments/test/820e5dd3-f021-17ef-5c01-dc7b2cbb9fc8','B'))
      THEN RAISE EXCEPTION 'storage scope changed'; END IF;
    PERFORM slack_private.reserve_upload('T','F','75b2b88a-6ff7-d80e-dc8d-a5073bebc377','file-v1:A:active','attachments/test/820e5dd3-f021-17ef-5c01-dc7b2cbb9fc8','A');
    IF EXISTS(SELECT FROM slack_private.attach('820e5dd3-f021-17ef-5c01-dc7b2cbb9fc8','75b2b88a-6ff7-d80e-dc8d-a5073bebc377','normal','test','notes','4','text/plain','attachments/test/820e5dd3-f021-17ef-5c01-dc7b2cbb9fc8','T','F','stale','')) THEN
      RAISE EXCEPTION 'Lease mismatch';
    END IF;
    PERFORM slack_private.attach('820e5dd3-f021-17ef-5c01-dc7b2cbb9fc8','75b2b88a-6ff7-d80e-dc8d-a5073bebc377','normal','test','notes','4','text/plain','attachments/test/820e5dd3-f021-17ef-5c01-dc7b2cbb9fc8','T','F','file-v1:A:active','');
  END LOOP;
  IF NOT EXISTS(SELECT FROM slack_private.lookup_message('75b2b88a-6ff7-d80e-dc8d-a5073bebc377','test','','T','C')) THEN RAISE EXCEPTION 'Missing import'; END IF;
END $$;
RESET ROLE;
-- 旧待機行の誤った帰属も確定時に信用しない。
UPDATE slack_files SET uploader_id='normal' WHERE slack_file_id='F';
UPDATE attachments SET uploader_id='normal' WHERE id='820e5dd3-f021-17ef-5c01-dc7b2cbb9fc8';
SET LOCAL ROLE zoo_slack_worker;
SELECT slack_private.attach('820e5dd3-f021-17ef-5c01-dc7b2cbb9fc8','75b2b88a-6ff7-d80e-dc8d-a5073bebc377','normal','test','notes','4','text/plain','attachments/test/820e5dd3-f021-17ef-5c01-dc7b2cbb9fc8','T','F','file-v1:A:active','');
RESET ROLE;
UPDATE users SET guest_kind='multi' WHERE id='linked';
SET LOCAL ROLE zoo_slack_worker;
SELECT slack_private.transfer_members('ccdbce9c-6020-be7d-0adf-2d9d980719af','linked');
DO $$ BEGIN IF EXISTS(SELECT FROM channel_user WHERE user_id='linked') THEN RAISE EXCEPTION 'Guest joined'; END IF; END $$;
RESET ROLE;
UPDATE users SET guest_kind='none' WHERE id='linked';
SET LOCAL ROLE zoo_slack_worker;
SELECT slack_private.transfer_members('ccdbce9c-6020-be7d-0adf-2d9d980719af','linked');
SELECT slack_private.move_messages('ccdbce9c-6020-be7d-0adf-2d9d980719af','linked');
SELECT slack_private.move_files('ccdbce9c-6020-be7d-0adf-2d9d980719af','linked');
SELECT slack_private.move_queued_files('ccdbce9c-6020-be7d-0adf-2d9d980719af','linked');
SELECT slack_private.move_queued_files('ccdbce9c-6020-be7d-0adf-2d9d980719af','linked');
RESET ROLE;
DO $$ BEGIN
  IF NOT EXISTS(SELECT FROM channels WHERE id='test' AND slack_import_kind='existing' AND created_user_id='probe')
    OR NOT EXISTS(SELECT FROM messages WHERE id='ordinary' AND content='ordinary' AND deleted_at IS NULL AND user_id='stopped')
    OR NOT EXISTS(SELECT FROM messages WHERE id='owned' AND user_id='linked')
    OR NOT EXISTS(SELECT FROM attachments WHERE id='ordinary' AND uploader_id='stopped')
    OR NOT EXISTS(SELECT FROM slack_files WHERE slack_file_id='owned' AND uploader_id='linked')
    OR NOT EXISTS(SELECT FROM slack_files WHERE slack_file_id='ordinary' AND uploader_id='stopped')
    OR NOT EXISTS(SELECT FROM attachments WHERE id='820e5dd3-f021-17ef-5c01-dc7b2cbb9fc8' AND uploader_id='probe')
    OR NOT EXISTS(SELECT FROM attachments WHERE id='owned' AND uploader_id='linked')
    OR NOT EXISTS(SELECT FROM channel_user WHERE user_id='linked' AND channel_id='test')
    OR EXISTS(SELECT FROM channel_user WHERE user_id='probe')
    OR NOT EXISTS(SELECT FROM messages WHERE id='zoo' AND deleted_at IS NULL AND content='original')
    OR NOT EXISTS(SELECT FROM messages WHERE id='75b2b88a-6ff7-d80e-dc8d-a5073bebc377' AND parent_id='zoo' AND content='changed' AND revision=1)
    OR (SELECT count(*) FROM attachments WHERE message_id='75b2b88a-6ff7-d80e-dc8d-a5073bebc377')<>1 THEN
    RAISE EXCEPTION 'Replay, origin, revision, reply or attachment check failed';
  END IF;
END $$;
SET LOCAL ROLE zoo_slack_worker;
SELECT slack_private.remove_message('75b2b88a-6ff7-d80e-dc8d-a5073bebc377','test','T','C');
DO $$ BEGIN
 IF EXISTS(SELECT FROM slack_private.attach('820e5dd3-f021-17ef-5c01-dc7b2cbb9fc8','75b2b88a-6ff7-d80e-dc8d-a5073bebc377','normal','test','notes','4','text/plain','attachments/test/820e5dd3-f021-17ef-5c01-dc7b2cbb9fc8','T','F','file-v1:A:active','')) THEN
    RAISE EXCEPTION 'Attached to deleted message';
 END IF;
END $$;
ROLLBACK;

-- コミットをまたいでも、ミリ秒に丸めると一致する二つの編集を区別する。
BEGIN;
INSERT INTO users(id,user_name,display_name) VALUES ('probe','probe','Test');
INSERT INTO slack_user_links(user_id,team_id,slack_user_id,access_token_enc) VALUES ('probe','T','P','dummy');
INSERT INTO channels(id,channel_name,created_user_id,is_private) VALUES ('test','test','probe',true);
INSERT INTO slack_channels(team_id,slack_channel_id,channel_id) VALUES ('T','C','test');
SET LOCAL ROLE zoo_slack_worker;
SELECT slack_private.apply_message('75b2b88a-6ff7-d80e-dc8d-a5073bebc377','probe','test','initial','1704070000','','','','','1','off','','T','C','P');
COMMIT;
BEGIN;
SET LOCAL ROLE zoo_slack_worker;
SELECT slack_private.record_map('T','C','1704070000','75b2b88a-6ff7-d80e-dc8d-a5073bebc377');
SELECT slack_private.apply_message('4865df11-921d-8503-a4d1-dfe0175de1c9','probe','test','parent','1704069999','','','','','1','off','','T','C','P');
SELECT slack_private.apply_message('75b2b88a-6ff7-d80e-dc8d-a5073bebc377','probe','test','latest','1704070000','1704070001.000002','4865df11-921d-8503-a4d1-dfe0175de1c9','','1704069999','1','off','','T','C','P');
RESET ROLE;
DO $$ BEGIN
  IF NOT EXISTS(SELECT FROM messages WHERE id='75b2b88a-6ff7-d80e-dc8d-a5073bebc377' AND parent_id='4865df11-921d-8503-a4d1-dfe0175de1c9'
    AND import_team_id='T' AND import_channel_id='C') THEN
    RAISE EXCEPTION 'Edit missed its parent';
  END IF;
END $$;
COMMIT;
BEGIN;
SET LOCAL ROLE zoo_slack_worker;
SELECT slack_private.apply_message('75b2b88a-6ff7-d80e-dc8d-a5073bebc377','probe','test','retry','1704070000','1704070001.000002','4865df11-921d-8503-a4d1-dfe0175de1c9','','1704069999','1','off','','T','C','P');
SELECT slack_private.edit_message('75b2b88a-6ff7-d80e-dc8d-a5073bebc377','stale','','1704070001.000001','','1704070000','T','C');
RESET ROLE;
DO $$ BEGIN
  IF NOT EXISTS(SELECT FROM messages WHERE id='75b2b88a-6ff7-d80e-dc8d-a5073bebc377' AND content='latest'
      AND parent_id='4865df11-921d-8503-a4d1-dfe0175de1c9' AND revision=1 AND import_version=1704070001.000002) THEN
    RAISE EXCEPTION 'Committed version changed on replay';
  END IF;
END $$;
DELETE FROM messages WHERE channel_id='test';
DELETE FROM channels WHERE id='test';
DELETE FROM slack_user_links WHERE user_id='probe';
DELETE FROM users WHERE id='probe';
COMMIT;

-- API による既存チャンネルへの承認と作成者の本人確認。
BEGIN;
INSERT INTO users(id,user_name,display_name) VALUES ('admin','admin','Admin'),('member','member','Member'),('other','other','Other');
INSERT INTO users(id,user_name,display_name,guest_kind) VALUES('ccdbce9c-6020-be7d-0adf-2d9d980719af','slack-placeholder','Slack','deactivated');
INSERT INTO slack_user_links(user_id,team_id,slack_user_id,access_token_enc) VALUES ('member','T','M','dummy');
INSERT INTO channels(id,channel_name,created_user_id,is_private) VALUES ('existing','existing','admin',true),('unapproved','unapproved','admin',true);
INSERT INTO channel_user(user_id,channel_id,joined_at) VALUES ('member','existing',now());
INSERT INTO slack_import_jobs(id,created_by,file_name,file_size,storage_key,team_id,status)
 VALUES ('src','admin','file',1,'zip','T','ready');
INSERT INTO slack_import_jobs(id,created_by,file_name,file_size,storage_key,team_id,status,source_id,lease_token,lease_until,mappings)
 VALUES ('run','admin','file',1,'zip','T','importing','src','active',now()+interval '1 minute',
 '[{"slack_channel_id":"E","action":"existing","channel_id":"existing","creator":"M"},
   {"slack_channel_id":"N","action":"create","creator":"M"},
   {"slack_channel_id":"H","action":"create","creator":"U"}]');
INSERT INTO slack_import_approvals(job_id,slack_channel_id,action,channel_id,creator,is_private)
 VALUES ('run','E','existing','existing','M',true),('run','N','create',NULL,'M',false),
        ('run','H','create',NULL,'U',false),('run','PRIV','create',NULL,NULL,true),('run','X','existing','existing','M',false);
SET LOCAL ROLE zoo_slack_worker;
DO $$ BEGIN
  IF EXISTS(SELECT FROM slack_private.register_zip('T','X','existing','run','active'))
    OR EXISTS(SELECT FROM slack_private.create_channel('5c7a5f66-f63f-d4a9-cf7a-3593a47ad3d7','leak','','admin','false','0','T','PRIV','run','active'))
    OR EXISTS(SELECT FROM slack_private.create_channel('5c7a5f66-f63f-d4a9-cf7a-3593a47ad3d7','stale','','admin','true','0','T','PRIV','run','lost'))
    OR EXISTS(SELECT FROM slack_private.register_zip('T','E','unapproved','run','active'))
    OR EXISTS(SELECT FROM slack_private.register_zip('T','E','existing','run','lost'))
    OR EXISTS(SELECT FROM slack_private.register_zip('wrong','E','existing','run','active'))
    OR EXISTS(SELECT FROM slack_private.register_zip('T','N','existing','run','active')) THEN
    RAISE EXCEPTION 'Unapproved target accepted';
  END IF;
  IF NOT EXISTS(SELECT FROM slack_private.pin_zip('existing','T','E','run','active') AS t(v)
       WHERE v::jsonb->'approved'='true' AND v::jsonb->'private'='true')
     OR EXISTS(SELECT FROM slack_private.pin_zip('existing','T','E','run','lost') AS t(v)
       WHERE v::jsonb->>'approved' IS NOT NULL) THEN
    RAISE EXCEPTION 'Invalid ZIP save approval';
  END IF;
  IF NOT EXISTS(SELECT FROM slack_private.register_zip('T','E','existing','run','active')) THEN
    RAISE EXCEPTION 'Approved target rejected';
  END IF;
  PERFORM slack_private.mark_channel('existing','created');
  INSERT INTO slack_users(team_id,slack_user_id,user_id) VALUES('T','M','member'),('T','U','ccdbce9c-6020-be7d-0adf-2d9d980719af');
  PERFORM slack_private.set_owner('T','E','["existing"]');
  IF NOT EXISTS(SELECT FROM channels WHERE id='existing' AND created_user_id='admin' AND slack_import_kind='existing') THEN
    RAISE EXCEPTION 'Existing target owner changed';
  END IF;
  PERFORM slack_private.create_channel('cc7c4ee9-4781-66d6-9bd2-b835dfd122b2','approved','','admin','false','0','T','N','run','active');
  PERFORM slack_private.register_zip('T','N','cc7c4ee9-4781-66d6-9bd2-b835dfd122b2','run','active');
  PERFORM slack_private.join_member('other','cc7c4ee9-4781-66d6-9bd2-b835dfd122b2','T','N');
  PERFORM slack_private.join_member('member','cc7c4ee9-4781-66d6-9bd2-b835dfd122b2','T','N');
  UPDATE slack_users SET user_id='other' WHERE team_id='T' AND slack_user_id='M';
  PERFORM slack_private.set_owner('T','N','["cc7c4ee9-4781-66d6-9bd2-b835dfd122b2"]');
  IF NOT EXISTS(SELECT FROM channels WHERE id='cc7c4ee9-4781-66d6-9bd2-b835dfd122b2' AND created_user_id='admin') THEN
    RAISE EXCEPTION 'Forged identity acquired ownership';
  END IF;
  UPDATE slack_users SET user_id='member' WHERE team_id='T' AND slack_user_id='M';
  PERFORM slack_private.set_owner('T','N','["cc7c4ee9-4781-66d6-9bd2-b835dfd122b2"]');
  IF NOT EXISTS(SELECT FROM channels WHERE id='cc7c4ee9-4781-66d6-9bd2-b835dfd122b2' AND created_user_id='member') THEN
    RAISE EXCEPTION 'Linked creator rejected';
  END IF;
  PERFORM slack_private.create_channel('4f5d0cae-89a9-7bbc-4e98-48a60dd2285b','historical','','admin','false','0','T','H','run','active');
  PERFORM slack_private.register_zip('T','H','4f5d0cae-89a9-7bbc-4e98-48a60dd2285b','run','active');
  PERFORM slack_private.create_channel('5c7a5f66-f63f-d4a9-cf7a-3593a47ad3d7','private','','admin','true','0','T','PRIV','run','active');
  FOR i IN 1..2 LOOP
    IF NOT EXISTS(SELECT FROM slack_private.register_zip('T','PRIV','5c7a5f66-f63f-d4a9-cf7a-3593a47ad3d7','run','active')) THEN
      RAISE EXCEPTION 'Private approval or replay rejected';
    END IF;
  END LOOP;
  PERFORM slack_private.join_member('ccdbce9c-6020-be7d-0adf-2d9d980719af','4f5d0cae-89a9-7bbc-4e98-48a60dd2285b','T','H');
  PERFORM slack_private.set_owner('T','H','["4f5d0cae-89a9-7bbc-4e98-48a60dd2285b"]');
  PERFORM slack_private.apply_message('f9bd4500-0c0a-cb40-9090-ccfb96717c44','ccdbce9c-6020-be7d-0adf-2d9d980719af','4f5d0cae-89a9-7bbc-4e98-48a60dd2285b','from Slack','1704070000','','','','','1','off','','T','H','U');
  PERFORM slack_private.apply_message('f9bd4500-0c0a-cb40-9090-ccfb96717c44','ccdbce9c-6020-be7d-0adf-2d9d980719af','4f5d0cae-89a9-7bbc-4e98-48a60dd2285b','from Slack','1704070000','1704070001.000003','','','','1','off','','T','H','U');
  PERFORM slack_private.apply_message('f9bd4500-0c0a-cb40-9090-ccfb96717c44','ccdbce9c-6020-be7d-0adf-2d9d980719af','4f5d0cae-89a9-7bbc-4e98-48a60dd2285b','late','1704070000','1704070001.000002','','','','1','off','','T','H','U');
  IF NOT EXISTS(SELECT FROM channels WHERE id='4f5d0cae-89a9-7bbc-4e98-48a60dd2285b' AND created_user_id='ccdbce9c-6020-be7d-0adf-2d9d980719af')
 THEN
    RAISE EXCEPTION 'Placeholder rejected';
  END IF;
END $$;
RESET ROLE;
DO $$ BEGIN IF NOT EXISTS(SELECT FROM messages WHERE id='f9bd4500-0c0a-cb40-9090-ccfb96717c44' AND user_id='ccdbce9c-6020-be7d-0adf-2d9d980719af'
  AND revision=0 AND content='from Slack' AND import_version=1704070001.000003 AND updated_at IS NULL) THEN RAISE EXCEPTION 'Placeholder author or edit version mismatch'; END IF; END $$;
-- 確定済みの対応があっても、公開範囲の変更、承認の欠落、期限切れは再送時に拒否する。
UPDATE channels SET is_private=false WHERE id='5c7a5f66-f63f-d4a9-cf7a-3593a47ad3d7';
DELETE FROM slack_import_approvals WHERE job_id='run' AND slack_channel_id='N';
SET LOCAL ROLE zoo_slack_worker;
DO $$ BEGIN
  IF EXISTS(SELECT FROM slack_private.register_zip('T','PRIV','5c7a5f66-f63f-d4a9-cf7a-3593a47ad3d7','run','active'))
    OR EXISTS(SELECT FROM slack_private.register_zip('T','N','cc7c4ee9-4781-66d6-9bd2-b835dfd122b2','run','active')) THEN
    RAISE EXCEPTION 'Replay bypassed visibility or approval';
  END IF;
END $$;
RESET ROLE;
UPDATE slack_import_jobs SET lease_until=now()-interval '1 second' WHERE id='run';
SET LOCAL ROLE zoo_slack_worker;
DO $$ BEGIN
  IF EXISTS(SELECT FROM slack_private.register_zip('T','E','existing','run','active')) THEN
    RAISE EXCEPTION 'Expired lease accepted';
  END IF;
END $$;
ROLLBACK;

-- 旧版の ZIP（対応なし）、履歴同期、Zoo 由来、情報不足を同じバッチにする。
BEGIN;
\ir slack-legacy.sql
DO $$ BEGIN
 BEGIN
   PERFORM pg_temp.restore_slack_versions(NULL);
   RAISE EXCEPTION 'Accepted empty CSV';
 EXCEPTION WHEN raise_exception THEN
   IF SQLERRM <> 'Expected 1 to 500 verified Slack receipts' THEN RAISE; END IF;
 END;
END $$;
INSERT INTO users(id,user_name,display_name) VALUES ('old','user','Old');
INSERT INTO users(id,user_name,display_name,guest_kind) VALUES('ccdbce9c-6020-be7d-0adf-2d9d980719af','slack-user','Slack','deactivated');
INSERT INTO slack_user_links(user_id,team_id,slack_user_id,access_token_enc) VALUES ('old','T','U','dummy');
INSERT INTO channels(id,channel_name,created_user_id,is_private) VALUES ('old-ch','old-ch','old',false);
INSERT INTO slack_channels(team_id,slack_channel_id,channel_id) VALUES ('T','C','old-ch');
CREATE TEMP TABLE receipts ON COMMIT DROP AS
 SELECT i,substr(encode(sha256(convert_to('slack-message:T:C:'||ts,'UTF8')),'hex'),1,32)::uuid::text AS message_id,
   ts,'T' AS team_id,'C' AS slack_channel_id,'old-ch' AS channel_id,'old' AS user_id,
   CASE WHEN i=6 THEN 'another' ELSE 'U' END AS slack_user_id,
   CASE WHEN i=2 THEN '1704070999.000002' WHEN i=4 THEN NULL WHEN i=7 THEN 'bad' ELSE '' END AS edited_ts,
   0 AS revision,encode(sha256(convert_to(jsonb_build_array('hi @slack-user',NULL,NULL,NULL)::text,'UTF8')),'hex') AS payload_sha256
 FROM (SELECT i,(1704070000+i)::text||'.000001' AS ts FROM generate_series(1,9) i) f;
INSERT INTO messages(id,user_id,channel_id,content,created_at,updated_at)
 SELECT message_id,user_id,channel_id,CASE WHEN i=5 THEN 'changed' ELSE 'hi @slack-user' END,
   (to_timestamp(ts::numeric) AT TIME ZONE 'UTC')::timestamp(3),
   CASE WHEN i=2 THEN to_timestamp(1704070999) AT TIME ZONE 'UTC' END FROM receipts;
INSERT INTO slack_message_map(team_id,slack_channel_id,ts,message_id,origin)
 SELECT team_id,slack_channel_id,ts,message_id,CASE WHEN i=3 THEN 'zoo' ELSE 'slack' END FROM receipts WHERE i IN (2,3);
-- 移行 112 より前に取得を終えた行と、同じ投稿にある照合できない行。
INSERT INTO slack_files(team_id,slack_file_id,message_id,channel_id,uploader_id,name,mimetype,status,attachment_id)
 SELECT CASE WHEN fid='team' THEN 'OTHER' ELSE 'T' END,fid,message_id,'old-ch','old','notes','text/plain',
   CASE WHEN fid='waiting' THEN 'pending' ELSE 'done' END,
   substr(encode(sha256(convert_to('slack-file:'||CASE WHEN fid='team' THEN 'OTHER' ELSE 'T' END||':'||
     CASE WHEN fid='wrong-id' THEN 'forged' ELSE fid END||':'||message_id,'UTF8')),'hex'),1,32)::uuid::text
 FROM receipts CROSS JOIN unnest(ARRAY['valid','other-post','missing','team','wrong-id','waiting','wrong-key','other-channel']) fid
 WHERE i IN (1,2,3,5);
INSERT INTO attachments(id,message_id,uploader_id,channel_id,file_name,file_size,content_type,storage_key)
 SELECT attachment_id,CASE WHEN slack_file_id='other-post' THEN (SELECT message_id FROM receipts WHERE i=9) ELSE message_id END,
   'old','old-ch','notes',4,'text/plain',CASE WHEN slack_file_id='wrong-key' THEN 'other/' ELSE 'attachments/old-ch/' END||attachment_id
 FROM slack_files WHERE slack_file_id<>'missing';
UPDATE slack_files SET slack_channel_id='OTHER' WHERE slack_file_id='other-channel';
INSERT INTO channels(id,channel_name,created_user_id,is_private) VALUES ('other-ch','other-ch','old',false);
-- 8 は移行の根拠がない。専用ロールが後から対応を作っても移行できない。
GRANT SELECT ON receipts TO zoo_slack_worker;
INSERT INTO slack_message_map(team_id,slack_channel_id,ts,message_id,origin)
 SELECT team_id,slack_channel_id,ts,message_id,'slack' FROM receipts WHERE i=8;
SET LOCAL ROLE zoo_slack_worker;
DO $$ BEGIN
  IF EXISTS(SELECT FROM slack_private.pin_mentions('T','@slack-','[{"f":"ccdbce9c-6020-be7d-0adf-2d9d980719af","t":"old"}]')) THEN
    RAISE EXCEPTION 'Legacy body exposed before verification';
  END IF;
  BEGIN
    PERFORM pg_temp.restore_slack_versions((SELECT jsonb_agg(r) FROM receipts r WHERE i=8));
    RAISE EXCEPTION 'Worker promoted legacy post';
  EXCEPTION WHEN insufficient_privilege THEN NULL; END;
END $$;
RESET ROLE;
UPDATE receipts SET ts='1704070030.000001' WHERE i=9;
DO $$
DECLARE batch jsonb := (SELECT jsonb_agg(r) FROM receipts r WHERE i<>8);
BEGIN
  BEGIN
    PERFORM pg_temp.restore_slack_versions(batch||batch);
    RAISE EXCEPTION 'Duplicate evidence accepted';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM<>'Duplicate message in Slack receipts' THEN RAISE; END IF;
  END;
  BEGIN
    PERFORM pg_temp.restore_slack_versions((SELECT jsonb_agg(i) FROM generate_series(1,501) i));
    RAISE EXCEPTION 'Oversized evidence accepted';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM<>'Expected 1 to 500 verified Slack receipts' THEN RAISE; END IF;
  END;
  IF (SELECT count(*) FROM pg_temp.restore_slack_versions(batch))<>2 THEN
    RAISE EXCEPTION 'Incorrect legacy promotion count';
  END IF;
  IF (SELECT count(*) FROM slack_files WHERE slack_channel_id='C')<>2
     OR EXISTS(SELECT FROM slack_files f JOIN receipts r USING(message_id)
        WHERE f.slack_channel_id IS DISTINCT FROM CASE WHEN f.slack_file_id='other-channel' THEN 'OTHER'
          WHEN r.i IN (1,2) AND f.slack_file_id='valid' THEN 'C' END) THEN
    RAISE EXCEPTION 'Incorrect legacy file source';
  END IF;
  UPDATE slack_files SET slack_channel_id=NULL WHERE slack_channel_id='C';
  UPDATE slack_channels SET channel_id='other-ch' WHERE team_id='T' AND slack_channel_id='C';
  IF EXISTS(SELECT FROM pg_temp.restore_slack_versions(batch)) THEN
    RAISE EXCEPTION 'Restored files after channel remap';
  END IF;
  UPDATE slack_channels SET channel_id='old-ch' WHERE team_id='T' AND slack_channel_id='C';
  UPDATE messages SET import_channel_id='OTHER' WHERE id=(SELECT message_id FROM receipts WHERE i=2);
  IF (SELECT count(*) FROM pg_temp.restore_slack_versions(batch))<>1
    OR EXISTS(SELECT FROM slack_files WHERE message_id=(SELECT message_id FROM receipts WHERE i=2) AND slack_channel_id='C') THEN
    RAISE EXCEPTION 'Restored files for a different source';
  END IF;
  UPDATE messages SET import_channel_id='C' WHERE id=(SELECT message_id FROM receipts WHERE i=2);
  IF (SELECT count(*) FROM pg_temp.restore_slack_versions(batch))<>1 THEN
    RAISE EXCEPTION 'Could not resume file-only migration';
  END IF;
  IF EXISTS(SELECT FROM pg_temp.restore_slack_versions(batch)) THEN
    RAISE EXCEPTION 'Legacy replay changed a version';
  END IF;
  IF EXISTS(SELECT FROM messages m JOIN receipts r ON m.id=r.message_id
      WHERE m.import_version IS DISTINCT FROM CASE r.i WHEN 1 THEN r.ts::numeric WHEN 2 THEN r.edited_ts::numeric END) THEN
    RAISE EXCEPTION 'Unverified or rounded legacy version';
  END IF;
END $$;
SET LOCAL ROLE zoo_slack_worker;
DO $$
DECLARE first_id text := (SELECT message_id FROM receipts WHERE i=1);
        second_id text := (SELECT message_id FROM receipts WHERE i=2);
        unknown_id text := (SELECT message_id FROM receipts WHERE i=8);
BEGIN
  IF (SELECT count(*) FROM slack_private.pin_mentions('T','@slack-','[{"f":"ccdbce9c-6020-be7d-0adf-2d9d980719af","t":"old"}]'))<>2 THEN
    RAISE EXCEPTION 'Verified mentions not found';
  END IF;
  -- 返信の ts と決定的 ID が合っても、専用ロールは未照合の旧投稿を接続しない。
  PERFORM slack_private.apply_message(unknown_id,'old','old-ch','ignored','1704070008.000001','',
    first_id,'','1704070001.000001','1','off','','T','C','U');
  IF EXISTS(SELECT FROM messages WHERE id=unknown_id AND parent_id IS NOT NULL) THEN
    RAISE EXCEPTION 'Unverified legacy reply reconnected';
  END IF;
  PERFORM slack_private.rewrite_mentions(first_id,'hi @user','','','T','C','[{"f":"ccdbce9c-6020-be7d-0adf-2d9d980719af","t":"old"}]');
  IF EXISTS(SELECT FROM slack_private.edit_message(second_id,'late','','1704070999.000001','','1704070000','T','C')) THEN
    RAISE EXCEPTION 'Older sub-millisecond edit accepted';
  END IF;
  PERFORM slack_private.react('reaction',first_id,'old','ok','1704070900','T','U','C');
  PERFORM slack_private.react('duplicate',first_id,'old','ok','1704070900','T','U','C');
  PERFORM slack_private.react('invalid',unknown_id,'old','ok','1704070900','T','U','C');
  PERFORM slack_private.remove_message(unknown_id,'old-ch','T','C');
  PERFORM slack_private.remove_history((SELECT jsonb_agg(jsonb_build_object('id',message_id,'ts',ts))::text FROM receipts WHERE i=2),'old-ch','T','C');
END $$;
RESET ROLE;
DO $$ BEGIN
  IF NOT EXISTS(SELECT FROM messages m JOIN receipts r ON m.id=r.message_id
        WHERE i=1 AND content='hi @user' AND m.revision=0 AND deleted_at IS NULL)
     OR NOT EXISTS(SELECT FROM messages m JOIN receipts r ON m.id=r.message_id
        WHERE i=2 AND content='' AND m.revision=0 AND deleted_at IS NOT NULL)
     OR EXISTS(SELECT FROM messages m JOIN receipts r ON m.id=r.message_id WHERE i>=3 AND deleted_at IS NOT NULL)
     OR (SELECT count(*) FROM message_reactions)<>1 THEN
    RAISE EXCEPTION 'Legacy edit, mention, reaction or delete mismatch';
  END IF;
END $$;
ROLLBACK;

-- 書き換えられる対応を本人の証明に使わない。Zoo 投稿の反応も同じ境界で守る。
BEGIN;
INSERT INTO users(id,user_name,display_name) VALUES ('actor','actor','Actor'),('other','other','Other');
INSERT INTO users(id,user_name,display_name,guest_kind)
 SELECT substr(encode(sha256(convert_to('slack-user:T:U','UTF8')),'hex'),1,32)::uuid::text,'guest','Guest','deactivated';
INSERT INTO slack_user_links(user_id,team_id,slack_user_id,access_token_enc) VALUES('actor','T','U','dummy');
INSERT INTO channels(id,channel_name,created_user_id,is_private) VALUES('test','test','actor',false);
INSERT INTO slack_channels(team_id,slack_channel_id,channel_id) VALUES('T','C','test');
INSERT INTO messages(id,user_id,channel_id,content) VALUES('target','actor','test','test');
INSERT INTO slack_message_map(team_id,slack_channel_id,ts,message_id,origin) VALUES('T','C','1','target','zoo');
INSERT INTO message_reactions(id,message_id,user_id,emoji) VALUES('protected','target','other','ok');
SET LOCAL ROLE zoo_slack_worker;
DO $$
DECLARE guest text := substr(encode(sha256(convert_to('slack-user:T:U','UTF8')),'hex'),1,32)::uuid::text;
BEGIN
 IF to_regprocedure('slack_private.unreact(text,text,text,text)') IS NOT NULL
 OR to_regprocedure('slack_private.react(text,text,text,text,text)') IS NOT NULL THEN
   RAISE EXCEPTION 'Old reaction command still available';
 END IF;
 INSERT INTO slack_users(team_id,slack_user_id,user_id,linked) VALUES ('T','U','other',true);
 PERFORM slack_private.react('forged','target','other','bad','1','T','U','C');
 PERFORM slack_private.react('wrongteam','target','actor','bad','1','X','U','C');
 PERFORM slack_private.react('wronguser','target','actor','bad','1','T','X','C');
 IF EXISTS(SELECT FROM slack_private.unreact('target','other','ok','T','U','C')) THEN
   RAISE EXCEPTION 'Unrelated reaction deleted';
 END IF;
 PERFORM slack_private.react('linked','target','actor','heart','1','T','U','C');
 PERFORM slack_private.react('guest','target',guest,'smile','1','T','U','C');
 IF EXISTS(SELECT FROM slack_private.unreact('target','actor','heart','X','U','C'))
 OR EXISTS(SELECT FROM slack_private.unreact('target','actor','heart','T','X','C'))
 OR NOT EXISTS(SELECT FROM slack_private.unreact('target','actor','heart','T','U','C'))
 OR NOT EXISTS(SELECT FROM slack_private.unreact('target','actor','smile','T','U','C')) THEN
   RAISE EXCEPTION 'Wrong actor or placeholder';
 END IF;
 PERFORM slack_private.react('before','target','actor','heart','1','T','U','C');
END $$;
RESET ROLE;
-- 投稿対応が残っていても、現在の取り込み先から外れた投稿は変更できない。
INSERT INTO channels(id,channel_name,created_user_id,is_private) VALUES('dest','dest','actor',false);
UPDATE slack_channels SET channel_id='dest' WHERE team_id='T' AND slack_channel_id='C';
SET LOCAL ROLE zoo_slack_worker;
SELECT slack_private.react('cross','target','actor','cross','1','T','U','C');
SELECT slack_private.unreact('target','actor','heart','T','U','C');
RESET ROLE;
DO $$ BEGIN
 IF (SELECT array_agg(id ORDER BY id) FROM message_reactions) IS DISTINCT FROM ARRAY['before','protected'] THEN
    RAISE EXCEPTION 'Old destination changed reactions';
 END IF;
END $$;
UPDATE slack_channels SET channel_id='test' WHERE team_id='T' AND slack_channel_id='C';
SET LOCAL ROLE zoo_slack_worker;
DO $$ BEGIN
 PERFORM slack_private.react('back','target','actor','restored','1','T','U','C');
 IF NOT EXISTS(SELECT FROM slack_private.unreact('target','actor','restored','T','U','C')) THEN
    RAISE EXCEPTION 'Restored destination rejected';
 END IF;
END $$;
RESET ROLE;
DELETE FROM slack_user_links WHERE user_id='actor';
SET LOCAL ROLE zoo_slack_worker;
UPDATE slack_users SET user_id='actor' WHERE team_id='T' AND slack_user_id='U';
SELECT slack_private.react('after','target','actor','bad','1','T','U','C');
SELECT slack_private.unreact('target','actor','heart','T','U','C');
RESET ROLE;
DO $$ BEGIN
 IF (SELECT array_agg(id ORDER BY id) FROM message_reactions) IS DISTINCT FROM ARRAY['before','protected'] THEN
    RAISE EXCEPTION 'Forged or unlinked identity changed reactions';
 END IF;
END $$;
ROLLBACK;

BEGIN;
INSERT INTO users(id,user_name,display_name) VALUES('owner','owner','Owner');
INSERT INTO slack_import_jobs(id,created_by,file_name,file_size,status,storage_key)
 VALUES('c04b7a2a-20b1-4a86-899a-ca78c0fe47e1','owner','a.zip',1,'cancelled','slack-imports/c04b7a2a-20b1-4a86-899a-ca78c0fe47e1/export.zip'),
       ('c04b7a2a-20b1-4a86-899a-ca78c0fe47e2','owner','b.zip',1,'cancelled','attachments/ch/file'),
       ('c04b7a2a-20b1-4a86-899a-ca78c0fe47e3','owner','c.zip',1,'ready','slack-imports/c04b7a2a-20b1-4a86-899a-ca78c0fe47e3/export.zip');
UPDATE slack_import_jobs SET storage_scope='A' WHERE created_by='owner';
INSERT INTO channels(id,channel_name,created_user_id,is_private) VALUES('test','test','owner',false);
INSERT INTO slack_channels(team_id,slack_channel_id,channel_id) VALUES('T','C','test');
INSERT INTO messages(id,user_id,channel_id,content,import_version,import_team_id,import_channel_id) VALUES('m','owner','test','current',2.000003,'T','C');
SET LOCAL ROLE zoo_slack_worker;
DO $$ BEGIN
 IF to_regprocedure('slack_private.zip_removed(text)') IS NOT NULL OR to_regprocedure('slack_private.advance_version(text,text)') IS NOT NULL
    OR to_regprocedure('slack_private.fill_edited(text,text,text)') IS NOT NULL
    OR has_column_privilege(current_user,'slack_import_jobs','storage_key','UPDATE')
    OR has_column_privilege(current_user,'slack_private.exports','storage_key','UPDATE')
    OR to_regprocedure('slack_private.forwards(text,text,text,text)') IS NOT NULL
    OR to_regprocedure('slack_private.fill_forwards(text,text)') IS NOT NULL THEN
   RAISE EXCEPTION 'Unexpected worker privilege';
 END IF;
 BEGIN
   UPDATE slack_import_jobs SET storage_key='attachments/ch/file' WHERE id='c04b7a2a-20b1-4a86-899a-ca78c0fe47e1';
   RAISE EXCEPTION 'Worker changed the storage key';
 EXCEPTION WHEN insufficient_privilege THEN NULL;
 END;
 PERFORM slack_private.zip_removed('["c04b7a2a-20b1-4a86-899a-ca78c0fe47e1"]','B');
 IF EXISTS(SELECT FROM slack_import_jobs WHERE id='c04b7a2a-20b1-4a86-899a-ca78c0fe47e1' AND storage_key='') THEN RAISE EXCEPTION 'foreign ZIP cleared'; END IF;
 PERFORM slack_private.zip_removed(jsonb_build_array('c04b7a2a-20b1-4a86-899a-ca78c0fe47e2','c04b7a2a-20b1-4a86-899a-ca78c0fe47e3','c04b7a2a-20b1-4a86-899a-ca78c0fe47e1')::text,'A');
 PERFORM slack_private.forwards('m','["old"]','test','','2.000002','T','C');
 PERFORM slack_private.fill_forwards('m','["old"]','1','T','C');
 PERFORM slack_private.fill_edited('m','["old"]','2.000002','current','','T','C');
 PERFORM slack_private.forwards('m','["current"]','test','','2.000003','T','C');
 PERFORM slack_private.forwards('m','["old"]','test','','1','T','C');
 IF EXISTS(SELECT FROM slack_private.advance_version('m','3','previous','','["current"]','T','C'))
    OR EXISTS(SELECT FROM slack_private.advance_version('m','3','current','changed','["current"]','T','C'))
    OR EXISTS(SELECT FROM slack_private.advance_version('m','3','current','','','T','C'))
    OR NOT EXISTS(SELECT FROM slack_private.advance_version('m','3','current','','["current"]','T','C')) THEN
   RAISE EXCEPTION 'Version advance ignored the current message';
 END IF;
END $$;
RESET ROLE;
DO $$ BEGIN
 IF (SELECT storage_key FROM slack_import_jobs WHERE id='c04b7a2a-20b1-4a86-899a-ca78c0fe47e1')<>''
    OR (SELECT storage_key FROM slack_import_jobs WHERE id='c04b7a2a-20b1-4a86-899a-ca78c0fe47e2')<>'attachments/ch/file'
    OR (SELECT storage_key FROM slack_import_jobs WHERE id='c04b7a2a-20b1-4a86-899a-ca78c0fe47e3')<>'slack-imports/c04b7a2a-20b1-4a86-899a-ca78c0fe47e3/export.zip'
    OR (SELECT forwarded_message_ids FROM messages WHERE id='m') IS DISTINCT FROM '["current"]'::jsonb THEN
   RAISE EXCEPTION 'ZIP cleanup or forward version mismatch';
 END IF;
END $$;
ROLLBACK;

-- 停止中の一般利用者と、Slack の決定的なプレースホルダーを区別する。
BEGIN;
INSERT INTO users(id,user_name,display_name,guest_kind) VALUES
  ('disabled','disabled','Disabled','deactivated'),
  ('ccdbce9c-6020-be7d-0adf-2d9d980719af','placeholder','Before','deactivated');
SET LOCAL ROLE zoo_slack_worker;
INSERT INTO slack_users(team_id,slack_user_id,user_id) VALUES('T','U','disabled');
SELECT slack_private.profile('disabled','wrong','true','wrong','T','U');
SELECT slack_private.profile('ccdbce9c-6020-be7d-0adf-2d9d980719af','After','true','avatar','T','U');
SELECT slack_private.profile('ccdbce9c-6020-be7d-0adf-2d9d980719af','wrong','false','','OTHER','U');
SELECT slack_private.profile('ccdbce9c-6020-be7d-0adf-2d9d980719af','wrong','false','','T','OTHER');
RESET ROLE;
DO $$ BEGIN
  IF to_regprocedure('slack_private.profile(text,text,text,text)') IS NOT NULL
    OR NOT EXISTS(SELECT FROM users WHERE id='disabled' AND display_name='Disabled' AND NOT is_bot AND avatar_url IS NULL)
    OR NOT EXISTS(SELECT FROM users WHERE id='ccdbce9c-6020-be7d-0adf-2d9d980719af' AND display_name='After' AND is_bot AND avatar_url='avatar')
  THEN RAISE EXCEPTION 'Profile identity mismatch'; END IF;
END $$;
ROLLBACK;

-- 同期カーソルは専用ロールが変更できる。既読の根拠は同じチャンネルに保存した履歴だけ。
BEGIN;
INSERT INTO users(id,user_name,display_name) VALUES ('reader','reader','Reader'),('other','other','Other');
INSERT INTO channels(id,channel_name,created_user_id,is_private) VALUES ('read','read','reader',false),('elsewhere','elsewhere','reader',false);
INSERT INTO channel_user(user_id,channel_id,joined_at) VALUES ('reader','read',now()),('other','read',now());
INSERT INTO slack_channels(team_id,slack_channel_id,channel_id) VALUES('T','C','read');
INSERT INTO messages(id,user_id,channel_id,content,created_at,import_version,deleted_at) VALUES
 ('normal','reader','read','normal','2025-01-01',NULL,NULL),
 ('elsewhere','reader','elsewhere','other','2025-01-01',1,NULL),
 ('future','reader','read','future',now()+interval '1 year',2,NULL),
 ('removed','reader','read','removed','2025-01-01',3,now());
UPDATE messages SET import_team_id='T',import_channel_id='C' WHERE import_version IS NOT NULL;
SET LOCAL ROLE zoo_slack_worker;
UPDATE slack_channels SET last_ts='4102444800' WHERE team_id='T';
SELECT slack_private.read_zip('read','T','C');
SELECT slack_private.read_sync('read','T','C');
RESET ROLE;
DO $$ BEGIN
 IF EXISTS(SELECT FROM channel_read_states WHERE channel_id='read') THEN RAISE EXCEPTION 'Read without history'; END IF;
END $$;
INSERT INTO messages(id,user_id,channel_id,content,created_at,import_version) VALUES ('past','reader','read','past','2024-01-01',1);
UPDATE messages SET import_team_id='T',import_channel_id='C' WHERE id='past';
INSERT INTO channel_read_states VALUES ('other','read','2025-01-01');
SET LOCAL ROLE zoo_slack_worker;
SELECT slack_private.read_zip('read','other','C');
SELECT slack_private.read_sync('read','T','other');
RESET ROLE;
DO $$ BEGIN
 IF EXISTS(SELECT FROM channel_read_states WHERE channel_id='read' AND user_id='reader') THEN RAISE EXCEPTION 'Wrong mapping'; END IF;
END $$;
SET LOCAL ROLE zoo_slack_worker;
SELECT slack_private.read_zip('read','T','C');
RESET ROLE;
DO $$ BEGIN
 IF (SELECT last_read_at FROM channel_read_states WHERE channel_id='read' AND user_id='reader') IS DISTINCT FROM timestamp '2024-01-01' THEN RAISE EXCEPTION 'ZIP read ceiling'; END IF;
END $$;
INSERT INTO messages(id,user_id,channel_id,content,created_at,import_version,parent_id) VALUES ('reply','reader','read','reply','2024-02-01',2,'past');
UPDATE messages SET import_team_id='T',import_channel_id='C' WHERE id='reply';
SET LOCAL ROLE zoo_slack_worker;
SELECT slack_private.read_sync('read','T','C');
SELECT slack_private.read_sync('read','T','C');
RESET ROLE;
DO $$ BEGIN
 IF (SELECT last_read_at FROM channel_read_states WHERE channel_id='read' AND user_id='reader') IS DISTINCT FROM timestamp '2024-02-01'
 OR (SELECT last_read_at FROM channel_read_states WHERE channel_id='read' AND user_id='other') IS DISTINCT FROM timestamp '2025-01-01'
 THEN RAISE EXCEPTION 'Sync read ceiling or rewind'; END IF;
END $$;
ROLLBACK;

-- プレースホルダーの予約名、衝突時の候補、最終候補と不正な ID を検証。
BEGIN;
SET LOCAL ROLE zoo_slack_worker;
SELECT slack_private.placeholder('invalid','slack-bad','bad','false','','T','U');
SELECT slack_private.placeholder('ccdbce9c-6020-be7d-0adf-2d9d980719af','normal','bad','false','','T','U');
SELECT slack_private.placeholder('ccdbce9c-6020-be7d-0adf-2d9d980719af','slack_other','bad','false','','T','U');
SELECT slack_private.placeholder('ccdbce9c-6020-be7d-0adf-2d9d980719af','slack-other','bad','false','','X','U');
SELECT slack_private.placeholder('ccdbce9c-6020-be7d-0adf-2d9d980719af','slack-other','bad','false','','T','X');
SELECT slack_private.placeholder('ccdbce9c-6020-be7d-0adf-2d9d980719af','slack-alice','Alice','false','','T','U');
SELECT slack_private.placeholder('83ecfda0-3e34-7b3c-681e-e407778e5340','slack-alice_83ecfd','Alice 2','false','','T','V');
SELECT slack_private.placeholder('39171280-bf09-6c6a-0531-1063976a9ab1','slack_39171280bf096c6a05311063976a9ab1','Alice 3','false','','T','W');
SELECT slack_private.placeholder('ccdbce9c-6020-be7d-0adf-2d9d980719af','slack-alice_new','retry','false','','T','U');
RESET ROLE;
DO $$ BEGIN
 IF to_regprocedure('slack_private.placeholder(text,text,text,text,text)') IS NOT NULL
 OR EXISTS(SELECT FROM users WHERE id='invalid' OR display_name='bad')
 OR (SELECT count(*) FROM users WHERE guest_kind='deactivated' AND user_name IN ('slack-alice','slack-alice_83ecfd','slack_39171280bf096c6a05311063976a9ab1'))<>3
 THEN RAISE EXCEPTION 'Invalid placeholder identity or name'; END IF;
END $$;
ROLLBACK;

-- A と B が同じチャンネルにあるときも、A 由来の所属と履歴だけを使う。
BEGIN;
INSERT INTO users(id,user_name,display_name,guest_kind) VALUES
 ('reader','reader','Reader','none'),('dest','dest','Dest','none'),
 ('ccdbce9c-6020-be7d-0adf-2d9d980719af','slack-u','U','deactivated');
INSERT INTO slack_user_links(user_id,team_id,slack_user_id,access_token_enc,created_at)
 VALUES ('dest','T','U','dummy','2024-01-01 10:30+00');
INSERT INTO channels(id,channel_name,created_user_id,is_private) VALUES ('shared','shared','reader',false);
INSERT INTO channel_user(user_id,channel_id,joined_at) VALUES ('reader','shared',now());
INSERT INTO slack_channels(team_id,slack_channel_id,channel_id,last_ts)
 VALUES ('T','A','shared','4102444800'),('T','B','shared','4102444800'),('other','A','shared','4102444800');
INSERT INTO slack_link_moves(team_id,slack_user_id,user_id,linked_at,cursors)
 VALUES ('T','U','dest','2100-01-01','{"shared":"4102444800"}');
SET LOCAL ROLE zoo_slack_worker;
DO $$ DECLARE col text; BEGIN
 FOREACH col IN ARRAY ARRAY['team_id','slack_user_id','user_id','linked_at','cursors','created_at'] LOOP
   IF has_column_privilege(current_user,'slack_link_moves',col,'UPDATE') THEN RAISE EXCEPTION 'Mutable queue column %',col; END IF;
 END LOOP;
 BEGIN
   UPDATE slack_link_moves SET cursors='{}',linked_at=now();
   RAISE EXCEPTION 'Changed link snapshot';
 EXCEPTION WHEN insufficient_privilege THEN NULL;
 END;
 IF to_regprocedure('slack_private.join_member(text,text)') IS NOT NULL THEN RAISE EXCEPTION 'Old join_member'; END IF;
END $$;
UPDATE slack_link_moves SET attempts=attempts+1,lease_until=now(),available_at=now(),last_error=NULL,updated_at=now() WHERE team_id='T';
SELECT slack_private.join_member('ccdbce9c-6020-be7d-0adf-2d9d980719af','shared','T','A');
SELECT slack_private.join_member('ccdbce9c-6020-be7d-0adf-2d9d980719af','shared','T','B');
RESET ROLE;
INSERT INTO messages(id,user_id,channel_id,content,created_at,import_team_id,import_channel_id,import_version,deleted_at) VALUES
 ('z','reader','shared','Zoo','2024-01-01 11:00',NULL,NULL,NULL,NULL),
 ('b','reader','shared','B','2024-01-01 12:00','T','B',1,NULL),
 ('x','reader','shared','other','2024-01-01 13:00','other','A',1,NULL),
 ('legacy','reader','shared','unknown','2024-01-01 14:00',NULL,NULL,1,NULL),
 ('deleted','reader','shared','deleted','2024-01-01 10:05','T','A',1,now()),
 ('future','reader','shared','future',now()+interval '1 day','T','A',1,NULL);
SET LOCAL ROLE zoo_slack_worker;
SELECT slack_private.read_zip('shared','T','A');
SELECT slack_private.read_sync('shared','T','A');
SELECT slack_private.move_reads('ccdbce9c-6020-be7d-0adf-2d9d980719af','dest');
RESET ROLE;
DO $$ BEGIN IF EXISTS(SELECT FROM channel_read_states WHERE channel_id='shared') THEN RAISE EXCEPTION 'Unknown source'; END IF; END $$;
INSERT INTO messages(id,user_id,channel_id,content,created_at,import_team_id,import_channel_id,import_version)
 VALUES ('a','reader','shared','A','2024-01-01 10:00','T','A',1);
SET LOCAL ROLE zoo_slack_worker;
SELECT slack_private.read_zip('shared','T','A');
SELECT slack_private.read_sync('shared','T','A');
RESET ROLE;
DO $$ BEGIN IF (SELECT last_read_at FROM channel_read_states WHERE channel_id='shared' AND user_id='reader') IS DISTINCT FROM timestamp '2024-01-01 10:00'
 THEN RAISE EXCEPTION 'A read B'; END IF; END $$;
INSERT INTO messages(id,user_id,channel_id,content,created_at,import_team_id,import_channel_id,import_version)
 VALUES ('after','reader','shared','after link','2024-01-01 10:31','T','A',1);
SET LOCAL ROLE zoo_slack_worker;
SELECT slack_private.move_reads('ccdbce9c-6020-be7d-0adf-2d9d980719af','dest');
SELECT slack_private.move_reads('ccdbce9c-6020-be7d-0adf-2d9d980719af','dest');
RESET ROLE;
DO $$ BEGIN IF (SELECT last_read_at FROM channel_read_states WHERE channel_id='shared' AND user_id='dest') IS DISTINCT FROM timestamp '2024-01-01 10:00'
 THEN RAISE EXCEPTION 'Read past the link'; END IF; END $$;
UPDATE channel_read_states SET last_read_at='2024-01-01 09:00' WHERE user_id='dest';
SET LOCAL ROLE zoo_slack_worker;
DELETE FROM slack_link_moves WHERE user_id='dest';
SELECT slack_private.move_reads('ccdbce9c-6020-be7d-0adf-2d9d980719af','dest');
RESET ROLE;
DO $$ BEGIN IF (SELECT last_read_at FROM channel_read_states WHERE channel_id='shared' AND user_id='dest') IS DISTINCT FROM timestamp '2024-01-01 09:00'
 THEN RAISE EXCEPTION 'Replaced existing read'; END IF; END $$;
ROLLBACK;

-- 古い反応・完了関数と実行ジョブの予定件数を変更する権限を残さない。
BEGIN;
SET LOCAL ROLE zoo_slack_worker;
DO $$ BEGIN
 IF to_regprocedure('slack_private.react(text,text,text,text,text,text,text)') IS NOT NULL
 OR to_regprocedure('slack_private.unreact(text,text,text,text,text)') IS NOT NULL
 OR to_regprocedure('slack_private.finish_zip(text)') IS NOT NULL
 OR has_column_privilege(current_user,'slack_import_jobs','total_messages','UPDATE')
 THEN RAISE EXCEPTION 'Obsolete import privileges'; END IF;
END $$;
ROLLBACK;

-- 複数の取り込み元と承認済み ZIP の完了境界。
BEGIN;
INSERT INTO users(id,user_name,display_name) VALUES ('a','a','A'),('b','b','B');
INSERT INTO slack_user_links(user_id,team_id,slack_user_id,access_token_enc) VALUES ('a','T','U','dummy'),('b','B','U','dummy');
INSERT INTO channels(id,channel_name,created_user_id,is_private) VALUES('ch','ch','a',false),('outside','outside','a',false);
INSERT INTO slack_channels(team_id,slack_channel_id,channel_id) VALUES ('T','C','ch'),('T','D','ch'),('B','C','ch');
INSERT INTO messages(id,user_id,channel_id,content,import_version,import_team_id,import_channel_id)
 VALUES ('post','a','ch','post',1,'T','C'),('unknown','a','ch','unknown',1,NULL,NULL),('native','a','ch','zoo',NULL,NULL,NULL);
INSERT INTO slack_message_map(team_id,slack_channel_id,ts,message_id,origin) VALUES ('T','C','1','native','zoo');
INSERT INTO message_reactions(id,message_id,user_id,emoji) VALUES ('keep','post','b','ok'),('legacy','unknown','a','ok');
INSERT INTO slack_import_jobs(id,created_by,status,file_name,file_size,storage_key,team_id) VALUES ('src','a','ready','zip',1,'zip','T');
INSERT INTO slack_import_jobs(id,created_by,status,file_name,file_size,storage_key,team_id,source_id,lease_token,lease_until,total_messages)
 VALUES ('run','a','importing','zip',1,'zip','T','src','active',now()+interval '1 hour',1);
INSERT INTO slack_import_approvals(job_id,slack_channel_id,action,channel_id,is_private) VALUES('run','C','existing','ch',false);
SET LOCAL ROLE zoo_slack_worker;
SELECT slack_private.react('foreign','post','b','bad','1','B','U','C');
SELECT slack_private.react('other','post','a','bad','1','T','U','D');
SELECT slack_private.react('unverified','unknown','a','bad','1','T','U','C');
SELECT slack_private.react('wrongzoo','native','a','bad','1','T','U','D');
SELECT slack_private.react('valid','post','a','ok','1','T','U','C');
SELECT slack_private.react('zoo','native','a','ok','1','T','U','C');
SELECT slack_private.unreact('post','b','ok','B','U','C');
SELECT slack_private.unreact('post','a','ok','T','U','D');
SELECT slack_private.unreact('unknown','a','ok','T','U','C');
SELECT slack_private.unreact('native','a','ok','T','U','D');
SELECT slack_private.finish_zip('ch','T','C','run','active');
RESET ROLE;
DO $$ BEGIN
 IF (SELECT array_agg(id ORDER BY id) FROM message_reactions) IS DISTINCT FROM ARRAY['keep','legacy','valid','zoo']
 OR EXISTS(SELECT FROM channels WHERE slack_imported_at IS NOT NULL AND id='ch')
 THEN RAISE EXCEPTION 'Cross-source reaction or premature ZIP completion'; END IF;
END $$;
UPDATE slack_import_jobs SET processed_messages=1 WHERE id='run';
SET LOCAL ROLE zoo_slack_worker;
SELECT slack_private.unreact('post','a','ok','T','U','C');
SELECT slack_private.unreact('native','a','ok','T','U','C');
SELECT slack_private.finish_zip('outside','T','C','run','active');
SELECT slack_private.finish_zip('ch','B','C','run','active');
SELECT slack_private.finish_zip('ch','T','D','run','active');
SELECT slack_private.finish_zip('ch','T','C','src','active');
SELECT slack_private.finish_zip('ch','T','C','run','stale');
UPDATE slack_private.runnable_jobs SET lease_until=now()-interval '1 minute' WHERE id='run';
SELECT slack_private.finish_zip('ch','T','C','run','active');
RESET ROLE;
UPDATE slack_import_jobs SET status='failed',lease_until=now()+interval '1 hour' WHERE id='run';
SET LOCAL ROLE zoo_slack_worker;
SELECT slack_private.finish_zip('ch','T','C','run','active');
RESET ROLE;
DO $$ BEGIN
 IF (SELECT array_agg(id ORDER BY id) FROM message_reactions) IS DISTINCT FROM ARRAY['keep','legacy']
 OR EXISTS(SELECT FROM channels WHERE slack_imported_at IS NOT NULL AND id IN ('ch','outside'))
 THEN RAISE EXCEPTION 'Invalid ZIP completion or valid reaction not removed'; END IF;
END $$;
UPDATE slack_import_jobs SET status='importing' WHERE id='run';
SET LOCAL ROLE zoo_slack_worker;
SELECT slack_private.finish_zip('ch','T','C','run','active');
RESET ROLE;
DO $$ BEGIN
 IF NOT EXISTS(SELECT FROM channels WHERE id='ch' AND slack_imported_at IS NOT NULL)
 THEN RAISE EXCEPTION 'Approved ZIP completion rejected'; END IF;
END $$;
ROLLBACK;

-- 旧版で作れた別チーム・別会話の対応が残っても、Core の記録と現在の取り込み先を優先する。
BEGIN;
INSERT INTO users(id,user_name,display_name) VALUES('author','author','Author');
INSERT INTO channels(id,channel_name,created_user_id,is_private) VALUES('shared','shared','author',false),('else','else','author',false);
INSERT INTO slack_channels(team_id,slack_channel_id,channel_id) VALUES('T','C','shared'),('B','C','shared'),('T','D','shared');
INSERT INTO messages(id,user_id,channel_id,content,import_version,import_team_id,import_channel_id)
 VALUES ('a','author','shared','a',1,'T','C'),('b','author','shared','b',1,'T','C'),
 ('unknown','author','shared','unknown',1,NULL,NULL),('native','author','shared','native',NULL,NULL,NULL),
 ('valid','author','shared','valid',1,'T','C');
INSERT INTO slack_message_map(team_id,slack_channel_id,ts,message_id,origin)
 VALUES ('B','C','1','a','slack'),('T','D','2','b','slack'),('T','C','3','unknown','slack'),
 ('T','C','4','native','zoo'),('T','C','5','valid','slack');
SET LOCAL ROLE zoo_slack_worker;
DO $$ DECLARE r record; BEGIN
 IF has_any_column_privilege(current_user,'slack_private.import_map','INSERT')
 OR to_regprocedure('slack_private.archive_channels(text)') IS NOT NULL
 OR to_regprocedure('slack_private.lookup_page(text,text)') IS NOT NULL
 OR to_regprocedure('slack_private.lookup_message(text,text,text)') IS NOT NULL
 OR to_regprocedure('slack_private.edit_message(text,text,text,text,text,text)') IS NOT NULL
 OR to_regprocedure('slack_private.remove_message(text,text)') IS NOT NULL THEN RAISE EXCEPTION 'Unsafe old commands'; END IF;
 FOR r IN SELECT * FROM (VALUES ('a','B','C'),('b','T','D'),('unknown','T','C'),('native','T','C')) x(id,t,c) LOOP
   IF EXISTS(SELECT FROM slack_private.lookup_message(r.id,'shared','',r.t,r.c))
   OR EXISTS(SELECT FROM slack_private.lookup_page(jsonb_build_array(jsonb_build_object('id',r.id,'ts',''))::text,'shared',r.t,r.c) v
             WHERE r.id<>'native' OR v::jsonb?'content')
   OR EXISTS(SELECT FROM slack_private.recheck_candidates(r.t,r.c,'0','shared') v WHERE v::jsonb->>'id'=r.id)
   OR EXISTS(SELECT FROM slack_private.edit_message(r.id,'bad','','2','','1',r.t,r.c))
   OR EXISTS(SELECT FROM slack_private.remove_message(r.id,'shared',r.t,r.c)) THEN RAISE EXCEPTION 'Changed protected post %',r.id; END IF;
 END LOOP;
 IF NOT EXISTS(SELECT FROM slack_private.lookup_page('[{"id":"valid","ts":""}]','shared','T','C') v WHERE v::jsonb->>'content'='valid')
 OR NOT EXISTS(SELECT FROM slack_private.recheck_candidates('T','C','0','shared') v WHERE v::jsonb->>'id'='valid')
 OR NOT EXISTS(SELECT FROM slack_private.edit_message('valid','good','','2','','1','T','C')) THEN RAISE EXCEPTION 'Valid import rejected'; END IF;
END $$;
RESET ROLE;
UPDATE slack_channels SET channel_id='else' WHERE team_id='T' AND slack_channel_id='C';
SET LOCAL ROLE zoo_slack_worker;
DO $$ BEGIN
 IF EXISTS(SELECT FROM slack_private.lookup_message('valid','shared','','T','C'))
 OR EXISTS(SELECT FROM slack_private.edit_message('valid','bad','','3','','1','T','C'))
 OR EXISTS(SELECT FROM slack_private.remove_message('valid','shared','T','C')) THEN RAISE EXCEPTION 'Remapped post changed'; END IF;
END $$;
ROLLBACK;

-- 新規作成の記録は作成したジョブにのみ残す。同じチームの別ジョブでは再利用できない。
BEGIN;
INSERT INTO users(id,user_name,display_name) VALUES('admin','admin','Admin');
INSERT INTO slack_import_jobs(id,created_by,file_name,file_size,storage_key,team_id,status) VALUES('src','admin','zip',1,'zip','T','ready');
INSERT INTO slack_import_jobs(id,created_by,file_name,file_size,storage_key,team_id,status,source_id,lease_token,lease_until)
 VALUES ('run','admin','zip',1,'zip','T','importing','src','active',now()+interval '1 hour'),
 ('next','admin','zip',1,'zip','T','ready','src','active',now()+interval '1 hour');
INSERT INTO slack_import_approvals(job_id,slack_channel_id,action,is_private,archive)
 VALUES('run','N','create',false,true),('run','H','create',false,false),('next','N','create',false,true);
SET LOCAL ROLE zoo_slack_worker;
SELECT slack_private.create_channel('cc7c4ee9-4781-66d6-9bd2-b835dfd122b2','approved','','admin','false','0','T','N','run','active');
SELECT slack_private.create_channel('4f5d0cae-89a9-7bbc-4e98-48a60dd2285b','historical','','admin','false','0','T','H','run','active');
SELECT slack_private.register_zip('T','N','cc7c4ee9-4781-66d6-9bd2-b835dfd122b2','run','active');
SELECT slack_private.register_zip('T','H','4f5d0cae-89a9-7bbc-4e98-48a60dd2285b','run','active');
RESET ROLE;
UPDATE slack_import_approvals SET creator='U1' WHERE job_id='run' AND slack_channel_id='N';
SET LOCAL ROLE zoo_slack_worker;
SELECT slack_private.register_zip('T','N','cc7c4ee9-4781-66d6-9bd2-b835dfd122b2','run','active');
RESET ROLE;
UPDATE slack_import_approvals SET creator='U2' WHERE job_id='run' AND slack_channel_id='N';
SET LOCAL ROLE zoo_slack_worker;
SELECT slack_private.register_zip('T','N','cc7c4ee9-4781-66d6-9bd2-b835dfd122b2','run','active');
DO $$ BEGIN IF NOT EXISTS(SELECT FROM slack_channels WHERE team_id='T' AND slack_channel_id='N' AND creator_slack_user_id='U1')
 THEN RAISE EXCEPTION 'Creator not restored or overwritten'; END IF; END $$;
SELECT slack_private.finish_zip('cc7c4ee9-4781-66d6-9bd2-b835dfd122b2','T','N','run','active');
SELECT slack_private.finish_zip('4f5d0cae-89a9-7bbc-4e98-48a60dd2285b','T','H','run','active');
DO $$ DECLARE n text := '{"N":"cc7c4ee9-4781-66d6-9bd2-b835dfd122b2"}'; BEGIN
 IF EXISTS(SELECT FROM slack_private.archive_channels(n,'T','run','lost'))
 OR EXISTS(SELECT FROM slack_private.archive_channels(n,'X','run','active'))
 OR EXISTS(SELECT FROM slack_private.archive_channels('{"H":"4f5d0cae-89a9-7bbc-4e98-48a60dd2285b"}','T','run','active'))
 OR EXISTS(SELECT FROM slack_private.archive_channels('{"N":"4f5d0cae-89a9-7bbc-4e98-48a60dd2285b"}','T','run','active'))
 THEN RAISE EXCEPTION 'Unapproved archive'; END IF;
 UPDATE slack_private.runnable_jobs SET lease_until=now()-interval '1 second' WHERE id='run';
 IF EXISTS(SELECT FROM slack_private.archive_channels(n,'T','run','active')) THEN RAISE EXCEPTION 'Expired archive'; END IF;
 IF has_column_privilege('slack_import_jobs','status','UPDATE')
 OR has_column_privilege('slack_import_jobs','lease_token','UPDATE')
 OR has_column_privilege('slack_import_jobs','lease_until','UPDATE')
 OR has_column_privilege('slack_private.exports','status','UPDATE')
 OR has_column_privilege('slack_files','slack_channel_id','UPDATE')
 OR to_regprocedure('slack_private.remove_history(text,text)') IS NOT NULL
 OR to_regprocedure('slack_private.rewrite_mentions(text,text,text,text)') IS NOT NULL
 OR to_regprocedure('slack_private.upload_verified(text)') IS NOT NULL THEN RAISE EXCEPTION 'Old privileges'; END IF;
END $$;
RESET ROLE;
UPDATE slack_import_jobs SET status='failed' WHERE id='run';
UPDATE slack_import_jobs SET status='importing' WHERE id='next';
SET LOCAL ROLE zoo_slack_worker;
DO $$ DECLARE n text := '{"N":"cc7c4ee9-4781-66d6-9bd2-b835dfd122b2"}'; BEGIN
 IF EXISTS(SELECT FROM slack_private.archive_channels(n,'T','next','active')) THEN RAISE EXCEPTION 'Historical archive'; END IF;
END $$;
RESET ROLE;
UPDATE slack_import_jobs SET status='completed' WHERE id='next';
UPDATE slack_import_jobs SET status='importing' WHERE id='run';
SET LOCAL ROLE zoo_slack_worker;
UPDATE slack_private.runnable_jobs SET lease_token='fresh',lease_until=now()+interval '1 hour' WHERE id='run';
SAVEPOINT abandoned;
SELECT slack_private.archive_channels('{"N":"cc7c4ee9-4781-66d6-9bd2-b835dfd122b2"}','T','run','fresh');
ROLLBACK TO abandoned;
DO $$ DECLARE n text := '{"N":"cc7c4ee9-4781-66d6-9bd2-b835dfd122b2"}'; BEGIN
 IF EXISTS(SELECT FROM slack_private.archive_channels(n,'T','run','active'))
 OR NOT EXISTS(SELECT FROM slack_private.archive_channels(n,'T','run','fresh')) THEN RAISE EXCEPTION 'Lease swap'; END IF;
 IF EXISTS(SELECT FROM slack_private.finish_import('run','fresh','importing','0','0'))
 OR NOT EXISTS(SELECT FROM slack_private.finish_import('run','fresh','completed','0','0')) THEN RAISE EXCEPTION 'Bad transition'; END IF;
END $$;
RESET ROLE;
DO $$ BEGIN
 IF NOT EXISTS(SELECT FROM channels WHERE channel_name='approved' AND archive_at IS NOT NULL) THEN RAISE EXCEPTION 'Archive not saved'; END IF;
END $$;
UPDATE channels SET archive_at=NULL WHERE channel_name='approved';
SET LOCAL ROLE zoo_slack_worker;
DO $$ BEGIN
 BEGIN
   UPDATE slack_import_jobs SET status='importing',lease_token='fresh',lease_until=now()+interval '1 hour' WHERE id='run';
   RAISE EXCEPTION 'Restarted completed job';
 EXCEPTION WHEN insufficient_privilege THEN NULL; END;
 UPDATE slack_private.runnable_jobs SET lease_token='fresh',lease_until=now()+interval '1 hour' WHERE id='run';
 IF FOUND OR EXISTS(SELECT FROM slack_private.archive_channels('{"N":"cc7c4ee9-4781-66d6-9bd2-b835dfd122b2"}','T','run','fresh'))
 THEN RAISE EXCEPTION 'Reused archive approval'; END IF;
END $$;
RESET ROLE;
DO $$ BEGIN
 IF NOT EXISTS(SELECT FROM channels WHERE channel_name='approved' AND archive_at IS NULL AND slack_creation_job_id IS NULL)
 THEN RAISE EXCEPTION 'Did not consume archive approval'; END IF;
END $$;
ROLLBACK;

-- 旧版が作れた越境対応と取得待ち。正しい取り込み元の本人連携だけを反映する。
BEGIN;
INSERT INTO users(id,user_name,display_name) VALUES('alice','alice','Alice'),('other','other','Other');
INSERT INTO users(id,user_name,display_name,guest_kind)
 VALUES('ccdbce9c-6020-be7d-0adf-2d9d980719af','slack-user','Placeholder','deactivated');
INSERT INTO slack_user_links(user_id,team_id,slack_user_id,access_token_enc) VALUES('alice','T','U','dummy');
INSERT INTO channels(id,channel_name,created_user_id,is_private) VALUES('ch','ch','alice',false),('else','else','alice',false);
INSERT INTO slack_channels(team_id,slack_channel_id,channel_id) VALUES('T','C','ch'),('T','D','ch'),('B','C','ch');
INSERT INTO messages(id,user_id,channel_id,content,created_at,import_version,import_team_id,import_channel_id,components,card)
 VALUES ('75b2b88a-6ff7-d80e-dc8d-a5073bebc377','alice','ch','mail@slack-user @slack-user',to_timestamp(1704070000),1704070000,'T','C',
 '{"components":[{"type":10,"content":"@slack-user"}]}','{"title":"Slack","description":"@slack-user"}');
INSERT INTO slack_message_map(team_id,slack_channel_id,ts,message_id,origin)
 VALUES('T','D','1704070000','75b2b88a-6ff7-d80e-dc8d-a5073bebc377','slack');
INSERT INTO slack_files(team_id,slack_channel_id,slack_file_id,channel_id,message_id,uploader_id,name,mimetype,lease_token,lease_until)
 SELECT team,src,'F','ch','75b2b88a-6ff7-d80e-dc8d-a5073bebc377','alice','old','text/plain','token',now()+interval '1 hour'
 FROM (VALUES('T','D'),('B','C')) f(team,src);
-- 会話が未確認の行に、確認済みの会話 ID だけを付けない。
INSERT INTO slack_files(team_id,slack_file_id,channel_id,message_id,uploader_id,name,mimetype,size,url_private_download,in_content,lease_until)
 SELECT 'T',id,'ch','75b2b88a-6ff7-d80e-dc8d-a5073bebc377','alice','old','image/png',32,'https://files.slack.com/old',true,
   CASE WHEN id='leased' THEN now()+interval '1 hour' END
 FROM (VALUES('legacy'),('leased')) f(id);
-- 完了ジョブの旧添付を行単位のワーカーが先に拒否した場合。
INSERT INTO slack_import_jobs(id,created_by,file_name,file_size,storage_key,team_id,status)
 VALUES ('src','alice','file',1,'zip','T','ready');
INSERT INTO slack_import_jobs(id,created_by,file_name,file_size,storage_key,team_id,status,source_id,lease_token,lease_until)
 SELECT id,'alice','file',1,'zip','T',CASE WHEN id='prior' THEN 'completed' ELSE 'importing' END,'src','token',
   CASE WHEN id='expired' THEN now()-interval '1 hour' ELSE now()+interval '1 hour' END
 FROM (VALUES('prior'),('run'),('expired'),('wrong')) jobs(id);
INSERT INTO slack_import_approvals(job_id,slack_channel_id,action,channel_id,is_private)
 SELECT id,'C','existing',CASE WHEN id='wrong' THEN 'else' ELSE 'ch' END,false
 FROM (VALUES('prior'),('run'),('expired'),('wrong')) jobs(id);
INSERT INTO slack_files(team_id,slack_file_id,channel_id,message_id,uploader_id,name,mimetype,url_private_download,
 job_id,status,error,slack_channel_id,upload_key,cleanup_started,lease_until)
 SELECT 'T',id,'ch','75b2b88a-6ff7-d80e-dc8d-a5073bebc377','alice','old','image/png','https://files.slack.com/old',
   'prior','skipped','Unverified message',CASE WHEN id='known' THEN 'C' END,
   CASE WHEN id='put' THEN 'reserved' END,id='cleanup',CASE WHEN id='busy' THEN now()+interval '1 hour' END
 FROM (VALUES('recover'),('known'),('put'),('cleanup'),('busy')) files(id);
SET LOCAL ROLE zoo_slack_worker;
DO $$ DECLARE
 mid text := '75b2b88a-6ff7-d80e-dc8d-a5073bebc377';
 pairs text := '[{"f":"ccdbce9c-6020-be7d-0adf-2d9d980719af","t":"alice"}]';
 changed text := 'mail@slack-user @alice';
 r record;
 fid text;
BEGIN
 -- 同期と ZIP のどちらが先でも、同版の再送で取得先とトークンの種類を切り離さない。
 FOREACH fid IN ARRAY ARRAY['sync-first','zip-first'] LOOP
   PERFORM slack_private.enqueue_file('T',fid,'run',mid,'ch','alice','old','text/plain','0','','true','C','false','A');
   IF fid='zip-first' THEN
     PERFORM slack_private.enqueue_file('T',fid,'run',mid,'ch','alice','zip','text/plain','5','https://files.slack.com/zip','false','C','true','A');
   END IF;
   FOR i IN 1..2 LOOP
     PERFORM slack_private.enqueue_file('T',fid,'',mid,'ch','alice','sync','text/plain','5','https://files.slack.com/sync','false','C','true','A');
     PERFORM slack_private.enqueue_file('T',fid,'run',mid,'ch','alice','zip','text/plain','5','https://files.slack.com/zip','false','C','false','A');
   END LOOP;
   IF NOT EXISTS(SELECT FROM slack_files WHERE slack_file_id=fid AND status='pending' AND name='old' AND in_content
     AND ((fid='sync-first' AND job_id IS NULL AND url_private_download='https://files.slack.com/sync')
       OR (fid='zip-first' AND job_id='run' AND url_private_download='https://files.slack.com/zip')))
   THEN RAISE EXCEPTION 'File source changed: %',fid; END IF;
 END LOOP;
 FOR r IN SELECT * FROM (VALUES
   ('recover','','C','true'),('recover','prior','C','true'),('recover','wrong','C','true'),
   ('recover','expired','C','true'),('recover','run','D','true'),('recover','run','C','false'),
   ('known','run','C','true'),('put','run','C','true'),('cleanup','run','C','true'),('busy','run','C','true')
 ) x(file,job,src,valid) LOOP
   PERFORM slack_private.enqueue_file('T',r.file,r.job,mid,'ch','alice','new','text/plain','64','https://files.slack.com/new','false',r.src,r.valid,'A');
   IF NOT EXISTS(SELECT FROM slack_files WHERE slack_file_id=r.file AND job_id='prior' AND status='skipped'
     AND error='Unverified message' AND url_private_download='https://files.slack.com/old')
   THEN RAISE EXCEPTION 'Unexpected recovery: %',r; END IF;
 END LOOP;
 FOR i IN 1..2 LOOP
   PERFORM slack_private.enqueue_file('T','recover','run',mid,'ch','alice','new','text/plain','64','https://files.slack.com/new','false','C','true','A');
 END LOOP;
 IF NOT EXISTS(SELECT FROM slack_files WHERE slack_file_id='recover' AND job_id='run' AND status='pending'
   AND error IS NULL AND slack_channel_id='C' AND url_private_download='https://files.slack.com/new')
 THEN RAISE EXCEPTION 'Verified ZIP did not restore skipped file'; END IF;
 PERFORM slack_private.enqueue_file('T','legacy','',mid,'ch','alice','new','text/plain','64','','false','C','true','A');
 PERFORM slack_private.enqueue_file('T','legacy','',mid,'ch','alice','new','text/plain','64','denied','false','C','false','A');
 PERFORM slack_private.enqueue_file('T','legacy','',mid,'ch','alice','new','text/plain','64','https://files.slack.com/new','false','D','true','A');
 PERFORM slack_private.enqueue_file('T','leased','',mid,'ch','alice','new','text/plain','64','https://files.slack.com/new','false','C','true','A');
 IF EXISTS(SELECT FROM slack_files WHERE slack_file_id IN ('legacy','leased')
     AND (slack_channel_id IS NOT NULL OR url_private_download<>'https://files.slack.com/old'))
 THEN RAISE EXCEPTION 'Unverified or leased file adopted'; END IF;
 PERFORM slack_private.enqueue_file('T','legacy','',mid,'ch','alice','new','text/plain','64','https://files.slack.com/new','false','C','true','A');
 IF NOT EXISTS(SELECT FROM slack_files WHERE slack_file_id='legacy' AND slack_channel_id='C'
     AND name='new' AND mimetype='text/plain' AND size=64 AND NOT in_content AND url_private_download='https://files.slack.com/new')
 THEN RAISE EXCEPTION 'Legacy metadata retained'; END IF;
 IF has_any_column_privilege('slack_files','INSERT') OR EXISTS(SELECT FROM slack_private.pin_mentions('B','@slack-',pairs))
 THEN RAISE EXCEPTION 'Untrusted access'; END IF;
 FOR r IN SELECT * FROM (VALUES ('T','D'),('B','C')) x(team,src) LOOP
   PERFORM slack_private.remove_history(jsonb_build_array(jsonb_build_object('id',mid,'ts','1704070000'))::text,'ch',r.team,r.src);
   PERFORM slack_private.rewrite_mentions(mid,changed,'','',r.team,r.src,pairs);
   PERFORM slack_private.enqueue_file(r.team,'new','',mid,'ch','alice','file','text/plain','1','','false',r.src,'false','A');
   fid:=substr(encode(sha256(convert_to('slack-file:'||r.team||':F:'||mid,'UTF8')),'hex'),1,32)::uuid::text;
   IF EXISTS(SELECT FROM slack_files WHERE slack_file_id='new')
     OR slack_private.upload_verified(mid,r.team,r.src,'ch')
     OR NOT EXISTS(SELECT FROM slack_private.pin_upload(r.team,'F',mid,'ch',fid,'token') v WHERE v::jsonb->>'unverified'='true')
     OR EXISTS(SELECT FROM slack_private.attach(fid,mid,'alice','ch','old','1','text/plain','attachments/ch/'||fid,r.team,'F','token',''))
   THEN RAISE EXCEPTION 'Cross-source file'; END IF;
 END LOOP;
 PERFORM slack_private.remove_history(jsonb_build_array(jsonb_build_object('id',mid,'ts','1704070000.000001'))::text,'ch','T','C');
 PERFORM slack_private.rewrite_mentions(mid,'changed','','','T','C',pairs);
 PERFORM slack_private.rewrite_mentions(mid,'@alice @alice','','','T','C',pairs);
 PERFORM slack_private.rewrite_mentions(mid,'','{"components":[{"type":10,"content":"arbitrary"}]}','','T','C',pairs);
 PERFORM slack_private.rewrite_mentions(mid,'','','{"title":"changed","description":"@alice"}','T','C',pairs);
 PERFORM slack_private.rewrite_mentions(mid,'mail@slack-user @other','','','T','C',replace(pairs,'alice','other'));
 IF NOT EXISTS(SELECT FROM slack_private.pin_mentions('T','@slack-',pairs) v WHERE v::jsonb->>'content'='mail@slack-user @slack-user'
   AND v::jsonb->>'card'='{"title":"Slack","description":"@slack-user"}'
   AND v::jsonb->>'components'='{"components":[{"type":10,"content":"@slack-user"}]}')
 THEN RAISE EXCEPTION 'Changed without verified link'; END IF;
END $$;
RESET ROLE;
UPDATE slack_channels SET channel_id='else' WHERE team_id='T' AND slack_channel_id='C';
SET LOCAL ROLE zoo_slack_worker;
DO $$ DECLARE pairs text := '[{"f":"ccdbce9c-6020-be7d-0adf-2d9d980719af","t":"alice"}]'; BEGIN
 PERFORM slack_private.remove_history('[{"id":"75b2b88a-6ff7-d80e-dc8d-a5073bebc377","ts":"1704070000"}]','ch','T','C');
 PERFORM slack_private.rewrite_mentions('75b2b88a-6ff7-d80e-dc8d-a5073bebc377','mail@slack-user @alice','','','T','C',pairs);
 IF EXISTS(SELECT FROM slack_private.pin_mentions('T','@slack-',pairs)) THEN RAISE EXCEPTION 'Exposed moved source'; END IF;
END $$;
RESET ROLE;
UPDATE slack_channels SET channel_id='ch' WHERE team_id='T' AND slack_channel_id='C';
SET LOCAL ROLE zoo_slack_worker;
DO $$ DECLARE pairs text := '[{"f":"ccdbce9c-6020-be7d-0adf-2d9d980719af","t":"alice"}]'; BEGIN
 IF NOT EXISTS(SELECT FROM slack_private.pin_mentions('T','@slack-',pairs) v WHERE v::jsonb->>'content'='mail@slack-user @slack-user')
 THEN RAISE EXCEPTION 'Changed after remap'; END IF;
 FOR i IN 1..2 LOOP
   PERFORM slack_private.rewrite_mentions('75b2b88a-6ff7-d80e-dc8d-a5073bebc377','mail@slack-user @alice',
     '{"components":[{"type":10,"content":"@alice"}]}','{"title":"Slack","description":"@alice"}','T','C',pairs);
 END LOOP;
END $$;
RESET ROLE;
DO $$ BEGIN
 IF NOT EXISTS(SELECT FROM messages WHERE content='mail@slack-user @alice' AND deleted_at IS NULL
   AND components::jsonb#>>'{components,0,content}'='@alice' AND card::jsonb->>'description'='@alice')
 THEN RAISE EXCEPTION 'Valid replacement rejected'; END IF;
END $$;
INSERT INTO users(id,user_name,display_name) VALUES ('dotted','alice..','Dotted');
UPDATE messages SET content='@slack-user @slack-user.' WHERE id='75b2b88a-6ff7-d80e-dc8d-a5073bebc377';
SET LOCAL ROLE zoo_slack_worker;
SELECT slack_private.rewrite_mentions('75b2b88a-6ff7-d80e-dc8d-a5073bebc377','@alice @slack-user.','','','T','C',
 '[{"f":"ccdbce9c-6020-be7d-0adf-2d9d980719af","t":"alice"}]');
RESET ROLE;
DO $$ BEGIN IF NOT EXISTS(SELECT FROM messages WHERE content='@alice @slack-user.')
 THEN RAISE EXCEPTION 'Dotted recipient'; END IF; END $$;
ROLLBACK;

-- 同じチームの新しい解析済み ZIP だけが置き換え先になる。使用中と再送は変更しない。
BEGIN;
INSERT INTO users(id,user_name,display_name) VALUES('owner','owner','Owner');
INSERT INTO slack_import_jobs(id,created_by,file_name,file_size,storage_key,team_id,status,created_at)
 VALUES ('old','owner','old',1,'old','T','ready',now()-interval '1 hour'),
        ('other','owner','other',1,'other','B','ready',now()),
        ('new','owner','new',1,'new','T','failed',now());
SET LOCAL ROLE zoo_slack_worker;
DO $$ BEGIN
 IF EXISTS(SELECT FROM slack_private.retire_export('old')) THEN RAISE EXCEPTION 'Retired last ZIP'; END IF;
END $$;
RESET ROLE;
UPDATE slack_import_jobs SET status='ready' WHERE id='new';
INSERT INTO slack_import_jobs(id,created_by,file_name,file_size,storage_key,team_id,status,source_id)
 VALUES('active','owner','active',1,'active','T','importing','old');
SET LOCAL ROLE zoo_slack_worker;
DO $$ BEGIN
 IF EXISTS(SELECT FROM slack_private.retire_export('old')) THEN RAISE EXCEPTION 'Retired active ZIP'; END IF;
END $$;
RESET ROLE;
UPDATE slack_import_jobs SET status='completed' WHERE id='active';
SET LOCAL ROLE zoo_slack_worker;
DO $$ BEGIN
 IF NOT EXISTS(SELECT FROM slack_private.retire_export('old')) THEN RAISE EXCEPTION 'Missed old ZIP'; END IF;
 IF EXISTS(SELECT FROM slack_private.retire_export('old')) OR EXISTS(SELECT FROM slack_private.retire_export('new'))
 THEN RAISE EXCEPTION 'Replayed retirement or retired newest ZIP'; END IF;
END $$;
ROLLBACK;

-- 同じ取り込み先に複数の会話がある。親だけ、返信だけ、添付だけが別の会話でも更新しない。
BEGIN;
INSERT INTO users(id,user_name,display_name) VALUES('owner','owner','Owner');
INSERT INTO channels(id,channel_name,created_user_id,is_private) VALUES('ch','ch','owner',false);
INSERT INTO slack_channels(team_id,slack_channel_id,channel_id) VALUES('T','C','ch'),('B','C','ch'),('T','D','ch');
INSERT INTO messages(id,user_id,channel_id,created_at,content,import_team_id,import_channel_id,import_version)
 VALUES ('parent','owner','ch',to_timestamp(1),'parent','T','C',1),
        ('child','owner','ch',to_timestamp(2),'','T','C',2),
        ('alien','owner','ch',to_timestamp(3),'file','T','D',3),
        ('native','owner','ch',to_timestamp(4),'native',NULL,NULL,NULL);
INSERT INTO slack_message_map(team_id,slack_channel_id,ts,message_id,origin) VALUES('T','C','4','native','zoo');
INSERT INTO slack_files(team_id,slack_channel_id,slack_file_id,channel_id,message_id,uploader_id,name,mimetype,in_content)
 VALUES ('T','D','bad','ch','child','owner','file','text/plain',false),
        ('B','C','bad','ch','alien','owner','file','text/plain',true),
        ('T','C','good','ch','child','owner','file','text/plain',false);
SET LOCAL ROLE zoo_slack_worker;
DO $$ DECLARE r record;
BEGIN
 IF to_regprocedure('slack_private.forwards(text,text,text,text,text)') IS NOT NULL
    OR to_regprocedure('slack_private.fill_forwards(text,text,text)') IS NOT NULL
    OR to_regprocedure('slack_private.fill_edited(text,text,text,text,text)') IS NOT NULL
    OR to_regprocedure('slack_private.restore_replies(text,text,text)') IS NOT NULL
 THEN RAISE EXCEPTION 'Old source-free function'; END IF;
 FOR r IN SELECT * FROM (VALUES ('T','D'),('B','C')) x(team,src) LOOP
   PERFORM slack_private.forwards('parent','["bad"]','ch','','1',r.team,r.src);
   PERFORM slack_private.fill_forwards('parent','["bad"]','1',r.team,r.src);
   PERFORM slack_private.fill_edited('parent','["bad"]','5','parent','',r.team,r.src);
 END LOOP;
 PERFORM slack_private.restore_replies('parent','ch','[{"id":"alien","ts":"3"}]','T','C','1');
 PERFORM slack_private.restore_replies('parent','ch','[{"id":"alien","ts":"3"}]','T','D','1');
 PERFORM slack_private.restore_replies('native','ch','[{"id":"alien","ts":"3"}]','T','D','4');
 PERFORM slack_private.add_name('T','child','bad');
 PERFORM slack_private.remove_name('B','alien','bad');
END $$;
RESET ROLE;
DO $$ BEGIN
 IF EXISTS(SELECT FROM messages WHERE channel_id='ch' AND (parent_id IS NOT NULL OR forwarded_message_ids IS NOT NULL
   OR (id='child' AND content<>'') OR (id='alien' AND content<>'file')))
 THEN RAISE EXCEPTION 'Changed unrelated message'; END IF;
END $$;
SET LOCAL ROLE zoo_slack_worker;
SELECT slack_private.restore_replies('native','ch','[{"id":"child","ts":"2"}]','T','C','4');
SELECT slack_private.fill_forwards('parent','["child"]','1','T','C');
SELECT slack_private.add_name('T','child','good');
RESET ROLE;
DO $$ BEGIN
 IF NOT EXISTS(SELECT FROM messages WHERE id='child' AND parent_id='native' AND content='file')
 OR NOT EXISTS(SELECT FROM messages WHERE id='parent' AND forwarded_message_ids='["child"]'::jsonb)
 THEN RAISE EXCEPTION 'Missed verified update'; END IF;
END $$;
ROLLBACK;

-- 旧関数を直接呼んで参加者だけを入れ替える経路を残さない。
BEGIN;
INSERT INTO users(id,user_name,display_name,guest_kind) VALUES
 ('ccdbce9c-6020-be7d-0adf-2d9d980719af','slack-user','Placeholder','deactivated'),
 ('person','person','Person','none'),('owner','owner','Owner','none');
INSERT INTO slack_user_links(user_id,team_id,slack_user_id,access_token_enc) VALUES('person','T','U','dummy');
INSERT INTO channels(id,channel_name,created_user_id,is_private,encrypted,membership_epoch)
 VALUES('secure','secure','owner',true,true,7),('joined','joined','owner',true,true,8),('plain','plain','owner',false,false,0);
INSERT INTO channel_user(user_id,channel_id,joined_at)
 SELECT 'ccdbce9c-6020-be7d-0adf-2d9d980719af',id,now() FROM channels WHERE id IN ('secure','joined','plain');
INSERT INTO channel_user(user_id,channel_id,joined_at) VALUES('person','joined',to_timestamp(1));
INSERT INTO slack_channels(team_id,slack_channel_id,channel_id) VALUES('T','D','plain');
INSERT INTO messages(id,user_id,channel_id,content,import_team_id,import_channel_id,import_version,import_local_edited_at)
 VALUES('versioned','person','plain','same','T','C',1,to_timestamp(2));
SET LOCAL ROLE zoo_slack_worker;
DO $$ BEGIN
 IF to_regprocedure('slack_private.epoch(text,text)') IS NOT NULL
    OR to_regprocedure('slack_private.move_members(text,text)') IS NOT NULL
    OR to_regprocedure('slack_private.remove_members(text,text)') IS NOT NULL
    OR to_regprocedure('slack_private.advance_version(text,text,text,text,text)') IS NOT NULL
    OR to_regprocedure('slack_private.restore_replies(text,text,text,text,text)') IS NOT NULL
    OR has_any_column_privilege('channel_user','INSERT,UPDATE')
    OR has_table_privilege('channel_user','DELETE') OR has_column_privilege('channels','membership_epoch','UPDATE')
 THEN RAISE EXCEPTION 'Split membership or old import commands still available'; END IF;
END $$;
SELECT slack_private.transfer_members('ccdbce9c-6020-be7d-0adf-2d9d980719af','owner');
SAVEPOINT before_transfer;
SELECT slack_private.transfer_members('ccdbce9c-6020-be7d-0adf-2d9d980719af','person');
ROLLBACK TO before_transfer;
DO $$ BEGIN
 IF (SELECT count(*) FROM channel_user WHERE user_id='ccdbce9c-6020-be7d-0adf-2d9d980719af')<>3
    OR EXISTS(SELECT FROM channel_user WHERE user_id='owner')
    OR NOT EXISTS(SELECT FROM channels WHERE id='secure' AND membership_epoch=7)
 THEN RAISE EXCEPTION 'Partial transfer on rollback or wrong identity'; END IF;
END $$;
SELECT slack_private.transfer_members('ccdbce9c-6020-be7d-0adf-2d9d980719af','person');
SELECT slack_private.transfer_members('ccdbce9c-6020-be7d-0adf-2d9d980719af','person');
-- 同じ取り込み先に D だけ残っていても、C の版を進めてはならない。
SELECT slack_private.advance_version('versioned','10','same','','','T','C');
SELECT slack_private.advance_version('versioned','10','same','','','T','D');
RESET ROLE;
DO $$ BEGIN
 IF EXISTS(SELECT FROM channel_user WHERE user_id='ccdbce9c-6020-be7d-0adf-2d9d980719af')
    OR (SELECT count(*) FROM channel_user WHERE user_id='person')<>3
    OR NOT EXISTS(SELECT FROM channel_user WHERE user_id='person' AND channel_id='joined' AND joined_at=to_timestamp(1))
    OR NOT EXISTS(SELECT FROM channels WHERE id='secure' AND membership_epoch=8)
    OR NOT EXISTS(SELECT FROM channels WHERE id='joined' AND membership_epoch=9)
    OR NOT EXISTS(SELECT FROM channels WHERE id='plain' AND membership_epoch=0)
 THEN RAISE EXCEPTION 'Membership and epoch differ'; END IF;
 IF NOT EXISTS(SELECT FROM messages WHERE id='versioned' AND import_version=1 AND import_local_edited_at=to_timestamp(2))
 THEN RAISE EXCEPTION 'Missing mapping discarded a local edit'; END IF;
END $$;
INSERT INTO slack_channels(team_id,slack_channel_id,channel_id) VALUES('T','C','plain'),('B','C','plain');
INSERT INTO messages(id,user_id,channel_id,content,created_at)
 VALUES ('4865df11-921d-8503-a4d1-dfe0175de1c9','person','plain','parent',to_timestamp(1704069999)),
        ('75b2b88a-6ff7-d80e-dc8d-a5073bebc377','person','plain','child',to_timestamp(1704070000));
SET LOCAL ROLE zoo_slack_worker;
SELECT slack_private.advance_version('versioned','10','same','','','B','C');
SELECT slack_private.edit_message('versioned','restored','','3','','1','T','C');
SELECT slack_private.advance_version('versioned','4','restored','','','T','C');
SELECT slack_private.advance_version('versioned','4','restored','','','T','C');
SELECT slack_private.apply_message('75b2b88a-6ff7-d80e-dc8d-a5073bebc377','person','plain','child','1704070000','','4865df11-921d-8503-a4d1-dfe0175de1c9','','1704069999','1','off','','T','C','U');
SELECT slack_private.restore_replies('4865df11-921d-8503-a4d1-dfe0175de1c9','plain','[{"id":"75b2b88a-6ff7-d80e-dc8d-a5073bebc377","ts":"1704070000"}]','T','C','1704069999');
RESET ROLE;
DO $$ BEGIN
 IF NOT EXISTS(SELECT FROM messages WHERE id='versioned' AND import_version=4 AND content='restored' AND import_local_edited_at IS NULL)
    OR EXISTS(SELECT FROM messages WHERE channel_id='plain' AND parent_id IS NOT NULL)
 THEN RAISE EXCEPTION 'Restored edit failed or unverified reply moved'; END IF;
END $$;
ROLLBACK;

-- トランザクション開始後に失効したリースは、トークンが交代していなくても使えない。
BEGIN;
INSERT INTO users(id,user_name,display_name) VALUES('admin','admin','Admin');
INSERT INTO slack_import_jobs(id,created_by,file_name,file_size,storage_key,team_id,status,lease_token,lease_until)
 VALUES ('analysis','admin','zip',1,'zip','T','analyzing','active',clock_timestamp()),
        ('files','admin','zip',1,'zip','T','fetching_files','active',clock_timestamp());
INSERT INTO slack_import_jobs(id,created_by,file_name,file_size,storage_key,team_id,status,lease_token,lease_until,source_id)
 VALUES ('run','admin','zip',1,'zip','T','importing','active',clock_timestamp(),'analysis');
INSERT INTO slack_import_approvals(job_id,slack_channel_id,action,is_private) VALUES ('run','N','create',false);
SET LOCAL ROLE zoo_slack_worker;
DO $$ BEGIN
 IF EXISTS(SELECT FROM slack_private.finish_analysis('analysis','active','T','{}','0'))
 OR EXISTS(SELECT FROM slack_private.finish_files('files','active'))
 OR EXISTS(SELECT FROM slack_private.create_channel('cc7c4ee9-4781-66d6-9bd2-b835dfd122b2','free','','admin','false','0','T','N','run','active'))
 THEN RAISE EXCEPTION 'Expired token accepted'; END IF;
END $$;
UPDATE slack_private.runnable_jobs SET lease_until=clock_timestamp()+interval '1 hour',lease_token='next';
DO $$ BEGIN
 IF NOT EXISTS(SELECT FROM slack_private.finish_analysis('analysis','next','T','{}','0'))
 OR NOT EXISTS(SELECT FROM slack_private.finish_files('files','next'))
 OR NOT EXISTS(SELECT FROM slack_private.create_channel('cc7c4ee9-4781-66d6-9bd2-b835dfd122b2','free','','admin','false','0','T','N','run','next'))
 THEN RAISE EXCEPTION 'New lease rejected'; END IF;
END $$;
RESET ROLE;
UPDATE slack_import_jobs SET lease_until=clock_timestamp() WHERE id='run';
SET LOCAL ROLE zoo_slack_worker;
DO $$ BEGIN
 IF EXISTS(SELECT FROM slack_private.register_zip('T','N','cc7c4ee9-4781-66d6-9bd2-b835dfd122b2','run','next'))
 OR EXISTS(SELECT FROM slack_private.pin_zip('cc7c4ee9-4781-66d6-9bd2-b835dfd122b2','T','N','run','next') v
           WHERE v::jsonb->>'approved' IS NOT NULL)
 THEN RAISE EXCEPTION 'Expired mapping'; END IF;
END $$;
ROLLBACK;
