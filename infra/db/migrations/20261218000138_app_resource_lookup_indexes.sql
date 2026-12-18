-- atlas:txmode none

-- Create index "user_event_settings_active_expiry" to table: "user_event_settings"
CREATE INDEX CONCURRENTLY "user_event_settings_active_expiry" ON "user_event_settings" ("active_until") WHERE ((presence = 'active'::text) AND (active_until IS NOT NULL));
-- Create index "user_event_settings_dnd_expiry" to table: "user_event_settings"
CREATE INDEX CONCURRENTLY "user_event_settings_dnd_expiry" ON "user_event_settings" ("dnd_until") WHERE (dnd_until IS NOT NULL);
-- Create index "users_status_expiry" to table: "users"
CREATE INDEX CONCURRENTLY "users_status_expiry" ON "users" ("status_expires_at") WHERE (status_expires_at IS NOT NULL);
-- Create index "workspace_emojis_image_by_url" to table: "workspace_emojis"
CREATE INDEX CONCURRENTLY "workspace_emojis_image_by_url" ON "workspace_emojis" (("left"(url, 64)), ((width IS NULL)), "name");
