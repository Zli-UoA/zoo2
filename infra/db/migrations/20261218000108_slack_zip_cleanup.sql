-- atlas:txmode none

-- Create index "idx_slack_import_jobs_zip_cleanup" to table: "slack_import_jobs"
CREATE INDEX CONCURRENTLY "idx_slack_import_jobs_zip_cleanup" ON "slack_import_jobs" ("updated_at", "id") WHERE ((source_id IS NULL) AND (status = ANY (ARRAY['cancelled'::text, 'failed'::text])) AND (storage_key = (('slack-imports/'::text || id) || '/export.zip'::text)));
