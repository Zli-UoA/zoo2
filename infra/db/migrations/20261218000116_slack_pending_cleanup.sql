-- atlas:txmode none

-- Create index "idx_slack_pending_cleanup" to table: "slack_files"
CREATE INDEX CONCURRENTLY "idx_slack_pending_cleanup" ON "slack_files" ("lease_until" NULLS FIRST, "team_id", "slack_file_id", "message_id") WHERE (cleanup_started AND (upload_key IS NOT NULL) AND (status = 'pending'::text));
