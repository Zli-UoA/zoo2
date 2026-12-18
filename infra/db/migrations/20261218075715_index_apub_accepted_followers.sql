-- atlas:txmode none

-- Preserve an ordered author range for ActivityPub post updates.
CREATE INDEX CONCURRENTLY "apub_accepted_followers_by_user" ON "apub_follows" ("user_id", "actor_id") WHERE ((direction = 'incoming'::text) AND accepted);
