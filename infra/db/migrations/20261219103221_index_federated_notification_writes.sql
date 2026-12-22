-- atlas:txmode none

-- Create index "notification_activitypub_activity" to table: "notification_events"
CREATE INDEX CONCURRENTLY "notification_activitypub_activity" ON "notification_events" ("activity_id") WHERE (source = 'activitypub'::text);
-- Create index "notification_activitypub_post" to table: "notification_events"
CREATE INDEX CONCURRENTLY "notification_activitypub_post" ON "notification_events" ("post_id") WHERE ((source = 'activitypub'::text) AND (post_id IS NOT NULL));
