-- 新規の継承なしロールに対して、信頼できる所有者で実行する。
\set ON_ERROR_STOP on
BEGIN;
CREATE SCHEMA IF NOT EXISTS slack_private;
REVOKE ALL ON SCHEMA slack_private FROM PUBLIC;
-- 古い引数の関数にも権限が残らないようにする。
DROP FUNCTION IF EXISTS slack_private.zip_removed(text);
DROP FUNCTION IF EXISTS slack_private.unreact(text,text,text,text);
DROP FUNCTION IF EXISTS slack_private.forwards(text,text,text,text);
DROP FUNCTION IF EXISTS slack_private.fill_forwards(text,text);
DROP FUNCTION IF EXISTS slack_private.edit_message(text,text,text,text,text);
DROP FUNCTION IF EXISTS slack_private.apply_message(text,text,text,text,text,text,text,text,text,text,text,text,text,text,text);
DROP FUNCTION IF EXISTS slack_private.advance_version(text,text);
DROP FUNCTION IF EXISTS slack_private.fill_edited(text,text,text);
DROP FUNCTION IF EXISTS slack_private.join_member(text,text);
DROP FUNCTION IF EXISTS slack_private.placeholder(text,text,text,text,text);
DROP FUNCTION IF EXISTS slack_private.profile(text,text,text,text);
DROP FUNCTION IF EXISTS slack_private.finish_zip(text);
DROP FUNCTION IF EXISTS slack_private.react(text,text,text,text,text,text,text);
DROP FUNCTION IF EXISTS slack_private.unreact(text,text,text,text,text);
DROP FUNCTION IF EXISTS slack_private.lookup_message(text,text,text);
DROP FUNCTION IF EXISTS slack_private.lookup_page(text,text);
DROP FUNCTION IF EXISTS slack_private.edit_message(text,text,text,text,text,text);
DROP FUNCTION IF EXISTS slack_private.remove_message(text,text);
DROP FUNCTION IF EXISTS slack_private.archive_channels(text);
DROP FUNCTION IF EXISTS slack_private.epoch(text);
DROP FUNCTION IF EXISTS slack_private.pin_zip(text);
DROP FUNCTION IF EXISTS slack_private.react(text,text,text,text,text);
DROP FUNCTION IF EXISTS slack_private.attach(text,text,text,text,text,text,text,text,text,text);
DROP FUNCTION IF EXISTS slack_private.apply_message(text,text,text,text,text,text,text,text,text,text,text,text,text,text);
DROP FUNCTION IF EXISTS slack_private.create_private(text,text,text,text,text,text,text,text,text);
DROP FUNCTION IF EXISTS slack_private.create_channel(text,text,text,text,text,text);
DROP FUNCTION IF EXISTS slack_private.create_channel(text,text,text,text,text,text,text,text,text);
DROP FUNCTION IF EXISTS slack_private.remove_history(text,text);
DROP FUNCTION IF EXISTS slack_private.rewrite_mentions(text,text,text,text);
DROP FUNCTION IF EXISTS slack_private.upload_verified(text);
DROP FUNCTION IF EXISTS slack_private.forwards(text,text,text,text,text);
DROP FUNCTION IF EXISTS slack_private.fill_forwards(text,text,text);
DROP FUNCTION IF EXISTS slack_private.fill_edited(text,text,text,text,text);
DROP FUNCTION IF EXISTS slack_private.restore_replies(text,text,text);
DROP FUNCTION IF EXISTS slack_private.epoch(text,text);
DROP FUNCTION IF EXISTS slack_private.move_members(text,text);
DROP FUNCTION IF EXISTS slack_private.remove_members(text,text);
DROP FUNCTION IF EXISTS slack_private.advance_version(text,text,text,text,text);
DROP FUNCTION IF EXISTS slack_private.restore_replies(text,text,text,text,text);
DROP FUNCTION IF EXISTS slack_private.enqueue_file(text,text,text,text,text,text,text,text,text,text,text,text,text);
DROP FUNCTION IF EXISTS slack_private.enqueue_file(text,text,text,text,text,text,text,text,text,text,text,text);
\ir ../domains/core/src/import.sql
\ir ../domains/media/src/import.sql
\ir ../domains/slack/src/import.sql
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA slack_private FROM PUBLIC;
GRANT USAGE ON SCHEMA public, slack_private TO zoo_slack_worker;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA slack_private TO zoo_slack_worker;
-- チーム ID は解析する元 ZIP だけに書き込める。実行ジョブは API が確定させる。
CREATE OR REPLACE VIEW slack_private.exports AS
  SELECT * FROM public.slack_import_jobs WHERE source_id IS NULL WITH CASCADED CHECK OPTION;
REVOKE ALL ON slack_private.exports FROM PUBLIC;
REVOKE UPDATE(status,team_id,analysis,total_messages,attempts,error,lease_until,lease_token,updated_at)
  ON slack_private.exports FROM zoo_slack_worker;
REVOKE UPDATE ON slack_import_jobs FROM zoo_slack_worker;
REVOKE UPDATE(status,team_id,analysis,storage_key,total_messages,lease_until,lease_token) ON slack_import_jobs FROM zoo_slack_worker;
GRANT SELECT,UPDATE(processed_messages,total_files,processed_files,error,attempts,available_at,updated_at,
  finished_at,import_progress,handoffs) ON slack_import_jobs TO zoo_slack_worker;
-- 完了後のファイル再取得は管理者 API が開始する。実行中の行だけでリースを交代する。
CREATE OR REPLACE VIEW slack_private.runnable_jobs AS
  SELECT * FROM public.slack_import_jobs WHERE status IN ('analyzing','importing','fetching_files') WITH CASCADED CHECK OPTION;
REVOKE ALL ON slack_private.runnable_jobs FROM PUBLIC;
GRANT SELECT,UPDATE(lease_until,lease_token,attempts,handoffs,available_at,updated_at)
  ON slack_private.runnable_jobs TO zoo_slack_worker;
REVOKE INSERT,UPDATE,DELETE ON slack_channels FROM zoo_slack_worker;
GRANT SELECT,UPDATE(last_ts,updated_at) ON slack_channels TO zoo_slack_worker;
REVOKE INSERT,UPDATE ON slack_files FROM zoo_slack_worker;
REVOKE UPDATE(uploader_id,upload_scope) ON slack_files FROM zoo_slack_worker;
GRANT SELECT,UPDATE(status,attempts,error,lease_until,lease_token,updated_at,
  in_content,attachment_id,upload_key,cleanup_started,cleanup_counted) ON slack_files TO zoo_slack_worker;
GRANT SELECT,INSERT,UPDATE ON slack_users,slack_channel_syncs TO zoo_slack_worker;
GRANT SELECT,INSERT ON slack_forward_targets TO zoo_slack_worker;
GRANT SELECT,INSERT,DELETE ON slack_channel_wakes TO zoo_slack_worker;
-- Zoo 由来の対応は API だけが作る。ワーカーには Slack 由来の行だけを書けるビューを渡す。
REVOKE INSERT,UPDATE,DELETE ON slack_message_map FROM zoo_slack_worker;
GRANT SELECT ON slack_message_map TO zoo_slack_worker;
CREATE OR REPLACE VIEW slack_private.import_map AS
  SELECT * FROM public.slack_message_map WHERE origin='slack' WITH CASCADED CHECK OPTION;
REVOKE ALL ON slack_private.import_map FROM PUBLIC;
REVOKE INSERT ON slack_private.import_map FROM zoo_slack_worker;
GRANT SELECT,DELETE ON slack_private.import_map TO zoo_slack_worker;
GRANT UPDATE ON slack_channel_wakes TO zoo_slack_worker;
GRANT SELECT,UPDATE,DELETE ON slack_message_hints TO zoo_slack_worker;
REVOKE SELECT,UPDATE ON slack_link_moves FROM zoo_slack_worker;
REVOKE UPDATE(team_id,slack_user_id,user_id,linked_at,cursors,created_at) ON slack_link_moves FROM zoo_slack_worker;
GRANT SELECT(team_id,slack_user_id,user_id,available_at,lease_until,attempts,last_error),
  UPDATE(lease_until,attempts,last_error,available_at,updated_at),DELETE ON slack_link_moves TO zoo_slack_worker;
GRANT SELECT(user_id,team_id,slack_user_id,access_token_enc,scopes,updated_at) ON slack_user_links TO zoo_slack_worker;
GRANT SELECT(id,user_name,display_name,avatar_url,is_bot,is_guest,guest_kind,is_deactivated) ON users TO zoo_slack_worker;
-- 遅延トリガー app_conversation_created は COMMIT 時に to_jsonb(c) で全列を読む。
GRANT SELECT ON channels TO zoo_slack_worker;
GRANT SELECT(user_id,channel_id) ON channel_user TO zoo_slack_worker;
GRANT SELECT(id,channel_id,created_at,deleted_at,parent_id) ON messages TO zoo_slack_worker;
GRANT SELECT(id) ON attachments TO zoo_slack_worker;
GRANT SELECT(user_id,role_id) ON user_role TO zoo_slack_worker;
COMMIT;
