-- 空の検証 DB だけで実行する。ロールは隔離クラスタ内に用意する。
\set ON_ERROR_STOP on
\ir slack-grants.sql
\ir slack-grants.sql
BEGIN;
INSERT INTO users(id,user_name,display_name) VALUES ('probe','probe','Test');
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
SET LOCAL ROLE zoo_slack_worker;
SET LOCAL zoo.suppress_app_events='on';
SET LOCAL zoo.slack_import='on';
DO $$
DECLARE relation text;
BEGIN
  FOREACH relation IN ARRAY ARRAY['messages','channels','channel_user','users','attachments','user_role','slack_user_links']
  LOOP
    IF has_any_column_privilege(relation,'INSERT,UPDATE') OR has_table_privilege(relation,'DELETE,TRUNCATE') THEN
      RAISE EXCEPTION 'Unexpected direct write access on %',relation;
    END IF;
  END LOOP;
  IF has_column_privilege('messages','content','SELECT') OR has_schema_privilege('slack_private','CREATE') THEN
    RAISE EXCEPTION 'Unexpected body or DDL access';
  END IF;
  -- 別チームの対応と衝突する ID、由来のない ID では保存しない。
  PERFORM slack_private.apply_message('unrelated','probe','test','invalid','1704070000','','','','','1','off','','T','C');
  PERFORM slack_private.apply_message('75b2b88a-6ff7-d80e-dc8d-a5073bebc377','probe','test','invalid','1704070000','','','','','1','off','','other','C');
  IF EXISTS(SELECT FROM messages WHERE id IN ('unrelated','75b2b88a-6ff7-d80e-dc8d-a5073bebc377')) THEN
    RAISE EXCEPTION 'Unexpected import identity';
  END IF;
  BEGIN
    INSERT INTO slack_private.import_map(team_id,slack_channel_id,ts,message_id,origin)
      VALUES ('T','C','1704070020','ordinary','zoo');
    RAISE EXCEPTION 'Forged Zoo mapping';
  EXCEPTION WHEN with_check_option_violation THEN NULL; END;
  INSERT INTO slack_private.import_map(team_id,slack_channel_id,ts,message_id,origin)
    VALUES ('T','C','1704070020','ordinary','slack');
  IF EXISTS(SELECT FROM slack_private.lookup_message('ordinary','test',''))
    OR EXISTS(SELECT FROM slack_private.lookup_page('[{"id":"ordinary","ts":""}]','test')) THEN
    RAISE EXCEPTION 'Ordinary message exposed';
  END IF;
  PERFORM slack_private.edit_message('ordinary','wrong','','','');
  PERFORM slack_private.remove_message('ordinary','test');
  PERFORM slack_private.remove_history('[{"id":"ordinary","ts":"1704070020"}]','test');
  PERFORM slack_private.rewrite_mentions('ordinary','wrong','','');
  PERFORM slack_private.rewrite_mentions('zoo','wrong','','');
  PERFORM slack_private.mark_channel('test','created');
  PERFORM slack_private.join_creator('normal','test');
  PERFORM slack_private.join_member('normal','test');
  PERFORM slack_private.join_creator('probe','test');
  IF EXISTS(SELECT FROM channel_user WHERE user_id='probe' AND channel_id='test') THEN
    RAISE EXCEPTION 'Rejoined without approval';
  END IF;
  PERFORM slack_private.create_channel('new-private','new-private','','probe','true','0');
  PERFORM slack_private.create_channel('test','existing','','normal','true','0');
  PERFORM slack_private.move_messages('stopped','linked');
  PERFORM slack_private.move_members('stopped','linked');
  PERFORM slack_private.move_files('stopped','linked');
  PERFORM slack_private.move_members('ccdbce9c-6020-be7d-0adf-2d9d980719af','normal');
  PERFORM slack_private.move_files('ccdbce9c-6020-be7d-0adf-2d9d980719af','normal');
  PERFORM slack_private.move_messages('ccdbce9c-6020-be7d-0adf-2d9d980719af','normal');
  IF EXISTS(SELECT FROM channel_user WHERE user_id IN ('linked','normal')) THEN
    RAISE EXCEPTION 'Unauthorized private membership';
  END IF;
  FOR i IN 1..2 LOOP
    PERFORM slack_private.apply_message('75b2b88a-6ff7-d80e-dc8d-a5073bebc377','probe','test','first','1704070000','','zoo','','','1','off','','T','C');
    PERFORM slack_private.apply_message('75b2b88a-6ff7-d80e-dc8d-a5073bebc377','probe','test','changed','1704070000','1704070001.000002','zoo','','','1','off','','T','C');
    PERFORM slack_private.apply_message('75b2b88a-6ff7-d80e-dc8d-a5073bebc377','probe','test','stale','1704070000','1704070001.000001','zoo','','','1','off','','T','C');
    PERFORM slack_private.edit_message('75b2b88a-6ff7-d80e-dc8d-a5073bebc377','stale','','1704070000','');
    PERFORM slack_private.remove_message('zoo','test');
    PERFORM slack_private.edit_message('zoo','echo','','1704070001','');
    INSERT INTO slack_files(team_id,slack_file_id,message_id,channel_id,uploader_id,name,mimetype,lease_token,lease_until)
      VALUES('T','F','75b2b88a-6ff7-d80e-dc8d-a5073bebc377','test','probe','notes','text/plain','active',now()+interval '1 minute') ON CONFLICT DO NOTHING;
    IF EXISTS(SELECT FROM slack_private.attach('820e5dd3-f021-17ef-5c01-dc7b2cbb9fc8','75b2b88a-6ff7-d80e-dc8d-a5073bebc377','probe','test','notes','4','text/plain','attachments/test/820e5dd3-f021-17ef-5c01-dc7b2cbb9fc8','T','F','stale','')) THEN
      RAISE EXCEPTION 'Lease mismatch';
    END IF;
    PERFORM slack_private.attach('820e5dd3-f021-17ef-5c01-dc7b2cbb9fc8','75b2b88a-6ff7-d80e-dc8d-a5073bebc377','probe','test','notes','4','text/plain','attachments/test/820e5dd3-f021-17ef-5c01-dc7b2cbb9fc8','T','F','active','');
  END LOOP;
  IF NOT EXISTS(SELECT FROM slack_private.lookup_message('75b2b88a-6ff7-d80e-dc8d-a5073bebc377','test','')) THEN RAISE EXCEPTION 'Missing import'; END IF;
END $$;
RESET ROLE;
UPDATE users SET guest_kind='multi' WHERE id='linked';
SET LOCAL ROLE zoo_slack_worker;
SELECT slack_private.move_members('ccdbce9c-6020-be7d-0adf-2d9d980719af','linked');
DO $$ BEGIN IF EXISTS(SELECT FROM channel_user WHERE user_id='linked') THEN RAISE EXCEPTION 'Guest joined'; END IF; END $$;
RESET ROLE;
UPDATE users SET guest_kind='none' WHERE id='linked';
SET LOCAL ROLE zoo_slack_worker;
SELECT slack_private.move_members('ccdbce9c-6020-be7d-0adf-2d9d980719af','linked'),slack_private.move_files('ccdbce9c-6020-be7d-0adf-2d9d980719af','linked'),slack_private.move_messages('ccdbce9c-6020-be7d-0adf-2d9d980719af','linked');
RESET ROLE;
DO $$ BEGIN
  IF NOT EXISTS(SELECT FROM messages WHERE id='ordinary' AND content='ordinary' AND deleted_at IS NULL AND user_id='stopped')
    OR NOT EXISTS(SELECT FROM messages WHERE id='owned' AND user_id='linked')
    OR NOT EXISTS(SELECT FROM attachments WHERE id='ordinary' AND uploader_id='stopped')
    OR NOT EXISTS(SELECT FROM attachments WHERE id='owned' AND uploader_id='linked')
    OR (SELECT count(*) FROM channel_user WHERE user_id IN ('linked','probe'))<>2
    OR NOT EXISTS(SELECT FROM messages WHERE id='zoo' AND deleted_at IS NULL AND content='original')
    OR NOT EXISTS(SELECT FROM messages WHERE id='75b2b88a-6ff7-d80e-dc8d-a5073bebc377' AND parent_id='zoo' AND content='changed' AND revision=1)
    OR (SELECT count(*) FROM attachments WHERE message_id='75b2b88a-6ff7-d80e-dc8d-a5073bebc377')<>1 THEN
    RAISE EXCEPTION 'Replay, origin, revision, reply or attachment check failed';
  END IF;
END $$;
SET LOCAL ROLE zoo_slack_worker;
SELECT slack_private.remove_message('75b2b88a-6ff7-d80e-dc8d-a5073bebc377','test');
DO $$ BEGIN
 IF EXISTS(SELECT FROM slack_private.attach('820e5dd3-f021-17ef-5c01-dc7b2cbb9fc8','75b2b88a-6ff7-d80e-dc8d-a5073bebc377','probe','test','notes','4','text/plain','attachments/test/820e5dd3-f021-17ef-5c01-dc7b2cbb9fc8','T','F','active','')) THEN
    RAISE EXCEPTION 'Attached to deleted message';
 END IF;
END $$;
ROLLBACK;

-- コミットをまたいでも、ミリ秒に丸めると一致する二つの編集を区別する。
BEGIN;
INSERT INTO users(id,user_name,display_name) VALUES ('probe','probe','Test');
INSERT INTO channels(id,channel_name,created_user_id,is_private) VALUES ('test','test','probe',true);
INSERT INTO slack_channels(team_id,slack_channel_id,channel_id) VALUES ('T','C','test');
SET LOCAL ROLE zoo_slack_worker;
SELECT slack_private.apply_message('75b2b88a-6ff7-d80e-dc8d-a5073bebc377','probe','test','initial','1704070000','','','','','1','off','','T','C');
COMMIT;
BEGIN;
SET LOCAL ROLE zoo_slack_worker;
SELECT slack_private.apply_message('75b2b88a-6ff7-d80e-dc8d-a5073bebc377','probe','test','latest','1704070000','1704070001.000002','','','','1','off','','T','C');
COMMIT;
BEGIN;
SET LOCAL ROLE zoo_slack_worker;
SELECT slack_private.apply_message('75b2b88a-6ff7-d80e-dc8d-a5073bebc377','probe','test','retry','1704070000','1704070001.000002','','','','1','off','','T','C');
SELECT slack_private.edit_message('75b2b88a-6ff7-d80e-dc8d-a5073bebc377','stale','','1704070001.000001','');
RESET ROLE;
DO $$ BEGIN
  IF NOT EXISTS(SELECT FROM messages WHERE id='75b2b88a-6ff7-d80e-dc8d-a5073bebc377' AND content='latest'
      AND revision=1 AND import_version=1704070001.000002) THEN
    RAISE EXCEPTION 'Committed version changed on replay';
  END IF;
END $$;
DELETE FROM messages WHERE channel_id='test';
DELETE FROM channels WHERE id='test';
DELETE FROM users WHERE id='probe';
COMMIT;
