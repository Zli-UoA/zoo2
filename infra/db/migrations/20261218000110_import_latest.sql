-- atlas:txmode none

-- Create index "idx_messages_import_latest" to table: "messages"
CREATE INDEX CONCURRENTLY "idx_messages_import_latest" ON "messages" ("channel_id", "import_team_id", "import_channel_id", "created_at" DESC) WHERE ((import_version IS NOT NULL) AND (deleted_at IS NULL));
