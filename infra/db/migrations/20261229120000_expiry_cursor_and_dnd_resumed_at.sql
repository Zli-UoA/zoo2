-- atlas:txmode none

-- Modify "user_event_settings" table
ALTER TABLE "user_event_settings" ADD COLUMN "dnd_resumed_at" timestamptz NULL;
-- The expiry goes on from a (deadline, key) cursor. The new indexes are built online before the
-- old ones go, so the running backend always has an expiry index. If a build is interrupted and
-- leaves an INVALID index, DROP INDEX CONCURRENTLY IF EXISTS it and apply again.
-- Create index "user_event_settings_active_expiry_cursor" to table: "user_event_settings"
CREATE INDEX CONCURRENTLY "user_event_settings_active_expiry_cursor" ON "user_event_settings" ("active_until", "user_id") WHERE ((presence = 'active'::text) AND (active_until IS NOT NULL));
-- Create index "user_event_settings_dnd_expiry_cursor" to table: "user_event_settings"
CREATE INDEX CONCURRENTLY "user_event_settings_dnd_expiry_cursor" ON "user_event_settings" ("dnd_until", "user_id") WHERE (dnd_until IS NOT NULL);
-- Create index "users_status_expiry_cursor" to table: "users"
CREATE INDEX CONCURRENTLY "users_status_expiry_cursor" ON "users" ("status_expires_at", "id") WHERE (status_expires_at IS NOT NULL);
-- Drop index "user_event_settings_active_expiry" from table: "user_event_settings"
DROP INDEX CONCURRENTLY IF EXISTS "user_event_settings_active_expiry";
-- Drop index "user_event_settings_dnd_expiry" from table: "user_event_settings"
DROP INDEX CONCURRENTLY IF EXISTS "user_event_settings_dnd_expiry";
-- Drop index "users_status_expiry" from table: "users"
DROP INDEX CONCURRENTLY IF EXISTS "users_status_expiry";
