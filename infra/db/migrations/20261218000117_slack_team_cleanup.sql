-- atlas:txmode none

-- Create index "idx_slack_team_cleanup" to table: "slack_files"
CREATE INDEX CONCURRENTLY "idx_slack_team_cleanup" ON "slack_files" ("team_id", "lease_until" NULLS FIRST, "slack_file_id", "message_id") WHERE (cleanup_started AND (upload_key IS NOT NULL) AND (status = 'pending'::text));
