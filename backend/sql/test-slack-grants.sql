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
  FOR i IN 1..2 LOOP
    PERFORM slack_private.apply_message('75b2b88a-6ff7-d80e-dc8d-a5073bebc377','probe','test','first','1704070000','','zoo','','','1','off','','T','C');
    PERFORM slack_private.edit_message('75b2b88a-6ff7-d80e-dc8d-a5073bebc377','changed','','1704070001','');
    PERFORM slack_private.edit_message('75b2b88a-6ff7-d80e-dc8d-a5073bebc377','stale','','1704070000','');
    PERFORM slack_private.remove_message('zoo','test');
    PERFORM slack_private.edit_message('zoo','echo','','1704070001','');
    INSERT INTO slack_files(team_id,slack_file_id,message_id,channel_id,uploader_id,name,mimetype)
      VALUES('T','F','75b2b88a-6ff7-d80e-dc8d-a5073bebc377','test','probe','notes','text/plain') ON CONFLICT DO NOTHING;
    PERFORM slack_private.attach('file','75b2b88a-6ff7-d80e-dc8d-a5073bebc377','probe','test','notes','4','text/plain','attachments/test/file','T','F');
  END LOOP;
END $$;
RESET ROLE;
DO $$ BEGIN
  IF NOT EXISTS(SELECT FROM messages WHERE id='zoo' AND deleted_at IS NULL AND content='original')
    OR NOT EXISTS(SELECT FROM messages WHERE id='75b2b88a-6ff7-d80e-dc8d-a5073bebc377' AND parent_id='zoo' AND content='changed' AND revision=1)
    OR (SELECT count(*) FROM attachments WHERE message_id='75b2b88a-6ff7-d80e-dc8d-a5073bebc377')<>1 THEN
    RAISE EXCEPTION 'Replay, origin, revision, reply or attachment check failed';
  END IF;
END $$;
ROLLBACK;
