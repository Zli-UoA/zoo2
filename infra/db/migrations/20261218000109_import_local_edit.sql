-- Modify "messages" table
ALTER TABLE "messages" ADD COLUMN "import_local_edited_at" timestamp NULL;
-- Modify "channel_user" table
ALTER TABLE "channel_user" ADD COLUMN "import_team_id" text NULL, ADD COLUMN "import_channel_id" text NULL;
-- Modify "messages" table
ALTER TABLE "messages" ADD COLUMN "import_team_id" text NULL, ADD COLUMN "import_channel_id" text NULL;
