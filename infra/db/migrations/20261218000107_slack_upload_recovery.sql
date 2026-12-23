-- atlas:txmode none

-- Create index "idx_slack_files_recovery" to table: "slack_files"
CREATE INDEX CONCURRENTLY "idx_slack_files_recovery" ON "slack_files" ("created_at", "slack_file_id", "message_id") WHERE ((status = 'pending'::text) OR ((upload_key IS NOT NULL) AND (NOT cleanup_started) AND (status = ANY (ARRAY['failed'::text, 'skipped'::text]))));
