-- Modify "notification_events" table
ALTER TABLE "notification_events" ADD COLUMN "in_app_only" boolean NOT NULL DEFAULT false;
