-- Create "notify_jobs" table
CREATE TABLE "notify_jobs" (
  "id" text NOT NULL,
  "job" jsonb NOT NULL,
  "ready_at" timestamptz NOT NULL DEFAULT now(),
  "lease" text NULL,
  "outcome" text NULL,
  PRIMARY KEY ("id")
);
-- Create index "notify_jobs_ready" to table: "notify_jobs"
CREATE INDEX "notify_jobs_ready" ON "notify_jobs" ("ready_at", "id");
