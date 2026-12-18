-- atlas:txmode none

-- Create index "idx_slack_import_jobs_importing" to table: "slack_import_jobs"
CREATE INDEX CONCURRENTLY "idx_slack_import_jobs_importing" ON "slack_import_jobs" ("source_id") WHERE (status = 'importing'::text);
-- Create index "idx_slack_import_jobs_ready" to table: "slack_import_jobs"
CREATE INDEX CONCURRENTLY "idx_slack_import_jobs_ready" ON "slack_import_jobs" ("team_id", "created_at", "id") WHERE ((source_id IS NULL) AND (status = 'ready'::text));
