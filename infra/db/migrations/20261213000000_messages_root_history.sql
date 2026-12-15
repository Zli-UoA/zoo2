-- atlas:txmode none

CREATE INDEX CONCURRENTLY "idx_messages_root_history" ON "messages" ("channel_id", "created_at" DESC, "id" DESC) WHERE ((parent_id IS NULL) AND (deleted_at IS NULL));
