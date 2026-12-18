-- atlas:txmode none

CREATE INDEX CONCURRENTLY idx_slack_scoped_pending_cleanup ON slack_files (upload_scope,lease_until NULLS FIRST,team_id,slack_file_id,message_id)
  WHERE cleanup_started AND upload_key IS NOT NULL AND status='pending';
CREATE INDEX CONCURRENTLY idx_slack_scoped_team_cleanup ON slack_files (upload_scope,team_id,lease_until NULLS FIRST,slack_file_id,message_id)
  WHERE cleanup_started AND upload_key IS NOT NULL AND status='pending';
CREATE INDEX CONCURRENTLY idx_slack_scoped_retired_uploads ON slack_files (upload_scope,updated_at,team_id,slack_file_id,message_id)
  WHERE cleanup_started AND upload_key IS NOT NULL AND status='skipped' AND lease_token IS NULL;
DROP INDEX CONCURRENTLY idx_slack_pending_cleanup;
DROP INDEX CONCURRENTLY idx_slack_team_cleanup;
DROP INDEX CONCURRENTLY idx_slack_retired_uploads;
CREATE INDEX CONCURRENTLY idx_slack_scoped_zip_retry ON slack_import_jobs (storage_scope,available_at,id)
  WHERE source_id IS NULL AND status='cancelled' AND error='ZIP deletion pending' AND storage_key='slack-imports/'||id||'/export.zip';
DROP INDEX CONCURRENTLY idx_slack_zip_retry;
CREATE INDEX CONCURRENTLY idx_slack_scoped_recovery ON slack_files (COALESCE(upload_scope,''),created_at,slack_file_id,message_id)
  WHERE status='pending' OR (upload_key IS NOT NULL AND NOT cleanup_started AND status IN ('failed','skipped'));
DROP INDEX CONCURRENTLY idx_slack_files_recovery;
