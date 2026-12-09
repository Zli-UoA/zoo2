-- Modify "workspace_settings" table
ALTER TABLE "workspace_settings" ADD COLUMN "theme_topics" jsonb NOT NULL DEFAULT '[]';
