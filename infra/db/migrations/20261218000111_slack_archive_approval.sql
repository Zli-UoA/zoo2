-- Modify "channels" table
ALTER TABLE "channels" ADD COLUMN "slack_creation_job_id" text NULL;
-- Modify "slack_import_approvals" table
ALTER TABLE "slack_import_approvals" ADD COLUMN "archive" boolean NOT NULL DEFAULT false;
