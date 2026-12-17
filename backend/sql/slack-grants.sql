-- 新規の継承なしロールに対して、信頼できる所有者で実行する。
\set ON_ERROR_STOP on
BEGIN;
CREATE SCHEMA IF NOT EXISTS slack_private;
REVOKE ALL ON SCHEMA slack_private FROM PUBLIC;
\ir ../domains/core/src/import.sql
\ir ../domains/media/src/import.sql
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA slack_private FROM PUBLIC;
GRANT USAGE ON SCHEMA public, slack_private TO zoo_slack_worker;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA slack_private TO zoo_slack_worker;
GRANT SELECT,UPDATE ON slack_import_jobs TO zoo_slack_worker;
GRANT SELECT,INSERT,UPDATE ON slack_channels,slack_files,slack_users,slack_channel_syncs TO zoo_slack_worker;
GRANT SELECT,INSERT ON slack_forward_targets TO zoo_slack_worker;
GRANT SELECT,INSERT,DELETE ON slack_channel_wakes,slack_message_map TO zoo_slack_worker;
GRANT UPDATE ON slack_channel_wakes TO zoo_slack_worker;
GRANT SELECT,UPDATE,DELETE ON slack_link_moves,slack_message_hints TO zoo_slack_worker;
GRANT SELECT(user_id,team_id,slack_user_id,access_token_enc,scopes,updated_at) ON slack_user_links TO zoo_slack_worker;
GRANT SELECT(id,user_name,display_name,avatar_url,is_bot,is_guest,guest_kind,is_deactivated) ON users TO zoo_slack_worker;
-- 遅延トリガー app_conversation_created は COMMIT 時に to_jsonb(c) で全列を読む。
GRANT SELECT ON channels TO zoo_slack_worker;
GRANT SELECT(user_id,channel_id) ON channel_user TO zoo_slack_worker;
GRANT SELECT(id,channel_id,created_at,deleted_at,parent_id) ON messages TO zoo_slack_worker;
GRANT SELECT(id) ON attachments TO zoo_slack_worker;
GRANT SELECT(user_id,role_id) ON user_role TO zoo_slack_worker;
COMMIT;
