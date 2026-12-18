-- atlas:txmode none

-- Create index "idx_slack_scoped_expired_files" to table: "slack_files"
CREATE INDEX CONCURRENTLY "idx_slack_scoped_expired_files" ON "slack_files" ((COALESCE(upload_scope, ''::text)), "lease_until") WHERE ((status = 'pending'::text) AND (lease_token IS NOT NULL) AND (NOT cleanup_started) AND (attempts >= 3) AND ((upload_scope <> ''::text) OR ((upload_scope IS NULL) AND (upload_key IS NULL))));
-- Create index "idx_slack_scoped_team_expired_files" to table: "slack_files"
CREATE INDEX CONCURRENTLY "idx_slack_scoped_team_expired_files" ON "slack_files" ((COALESCE(upload_scope, ''::text)), "team_id", "lease_until") WHERE ((status = 'pending'::text) AND (lease_token IS NOT NULL) AND (NOT cleanup_started) AND (attempts >= 3) AND ((upload_scope <> ''::text) OR ((upload_scope IS NULL) AND (upload_key IS NULL))));
-- Create index "idx_slack_scoped_zip_cleanup" to table: "slack_import_jobs"
CREATE INDEX CONCURRENTLY "idx_slack_scoped_zip_cleanup" ON "slack_import_jobs" ("storage_scope", "updated_at", "id") WHERE ((source_id IS NULL) AND (status = ANY (ARRAY['cancelled'::text, 'failed'::text])) AND (storage_key = (('slack-imports/'::text || id) || '/export.zip'::text)));

DROP INDEX CONCURRENTLY idx_slack_import_jobs_zip_cleanup;
DROP INDEX CONCURRENTLY idx_slack_expired_files;
