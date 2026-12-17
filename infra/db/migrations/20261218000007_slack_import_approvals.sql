-- Create "slack_import_approvals" table
CREATE TABLE "slack_import_approvals" (
  "job_id" text NOT NULL,
  "slack_channel_id" text NOT NULL,
  "action" text NOT NULL,
  "channel_id" text NULL,
  "creator" text NULL,
  "is_private" boolean NOT NULL,
  PRIMARY KEY ("job_id", "slack_channel_id"),
  CONSTRAINT "slack_import_approvals_job_id_fkey" FOREIGN KEY ("job_id") REFERENCES "slack_import_jobs" ("id") ON UPDATE CASCADE ON DELETE CASCADE
);
