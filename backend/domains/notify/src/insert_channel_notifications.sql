-- The legacy channel_notifications view intentionally keeps its old column list.
INSERT INTO notification_events
    (id, user_id, actor_id, channel_id, message_id, notification_type, is_read, created_at, in_app_only)
SELECT e->>'id', e->>'user_id', e->>'actor_id', e->>'channel_id', e->>'message_id',
       e->>'notification_type', (e->>'is_read')::boolean, (e->>'created_at')::timestamp,
       COALESCE((e->>'in_app_only')::boolean, false)
FROM jsonb_array_elements($1::jsonb) AS e
