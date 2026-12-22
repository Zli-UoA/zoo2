-- Create index "notify_jobs_pending" to table: "notify_jobs"
CREATE INDEX "notify_jobs_pending" ON "notify_jobs" ("ready_at", "id") WHERE (outcome IS NULL);
