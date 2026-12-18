-- atlas:txmode none

-- Create index "idx_slack_files_upload_key" to table: "slack_files"
CREATE INDEX CONCURRENTLY "idx_slack_files_upload_key" ON "slack_files" ("upload_key") WHERE (upload_key IS NOT NULL);
