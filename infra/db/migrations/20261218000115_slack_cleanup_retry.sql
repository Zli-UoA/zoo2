-- atlas:txmode none

-- Create index "idx_slack_retired_uploads" to table: "slack_files"
CREATE INDEX CONCURRENTLY "idx_slack_retired_uploads" ON "slack_files" ("updated_at", "team_id", "slack_file_id", "message_id") WHERE (cleanup_started AND (upload_key IS NOT NULL) AND (status = 'skipped'::text) AND (lease_token IS NULL));
-- Create index "idx_slack_zip_retry" to table: "slack_import_jobs"
CREATE INDEX CONCURRENTLY "idx_slack_zip_retry" ON "slack_import_jobs" ("available_at", "id") WHERE ((source_id IS NULL) AND (status = 'cancelled'::text) AND (error = 'ZIP deletion pending'::text) AND (storage_key = (('slack-imports/'::text || id) || '/export.zip'::text)));
