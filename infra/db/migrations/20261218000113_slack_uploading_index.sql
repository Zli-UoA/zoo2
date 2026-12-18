-- atlas:txmode none

-- Create index "idx_slack_import_jobs_uploading" to table: "slack_import_jobs"
CREATE INDEX CONCURRENTLY "idx_slack_import_jobs_uploading" ON "slack_import_jobs" ("created_at") WHERE ((source_id IS NULL) AND (status = 'uploading'::text));
