-- atlas:txmode none

-- Create index "apub_remote_public_profile_order" to table: "apub_remote_posts"
CREATE INDEX CONCURRENTLY "apub_remote_public_profile_order" ON "apub_remote_posts" ("actor_id", "published" DESC, "id" DESC) WHERE (origin_verified AND (visibility = 'public'::text) AND (deleted_at IS NULL));
