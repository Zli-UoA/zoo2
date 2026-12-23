-- atlas:txmode none

-- Probe remaining webhooks by bot user when retiring a notification-only app.
CREATE INDEX CONCURRENTLY "idx_channel_webhooks_user_id" ON "channel_webhooks" ("user_id");
