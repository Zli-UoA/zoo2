-- Only for the disposable ThreadDb. The measured requests always run with triggers enabled.
BEGIN;
SET LOCAL session_replication_role = replica;
INSERT INTO users(id, user_name, display_name)
SELECT 'k'||n, 'k'||n, 'user' FROM generate_series({first}, {total}) n;
INSERT INTO user_notification_keywords(user_id, keywords)
SELECT 'k'||n, jsonb_build_array(jsonb_build_object(
    'keyword', CASE WHEN n % 100 = 0 THEN 'rare'||n ELSE 'Zoo' END, 'in_app_only', n % 2 = 1
)) FROM generate_series({first}, {total}) n;

-- Real recipients have four devices each. Unrelated accounts grow with the history.
INSERT INTO push_subscriptions(id, user_id, endpoint, created_at)
SELECT 'web'||n, 'k'||n, 'https://example.invalid/'||n, now()
FROM generate_series(GREATEST({first}, 32), {total}) n;
INSERT INTO apns_subscriptions(id, user_id, device_token, environment, revocation_hash, created_at)
SELECT 'apns'||n, 'k'||n, n::text, 'sandbox', 'stub', now()
FROM generate_series(GREATEST({first}, 32), {total}) n;
INSERT INTO user_event_settings(user_id, dnd_until)
SELECT 'k'||n, CASE WHEN n % 100 = 2 THEN 'infinity'::timestamptz END
FROM generate_series({first}, {total}) n;

-- All posts share one channel. Looking up a notification's message through
-- channel_id instead of its primary key would visit the entire channel per row.
INSERT INTO messages(id, channel_id, user_id, content)
SELECT 'other'||n, m.channel_id, m.user_id, 'past'
FROM messages m CROSS JOIN generate_series({first}, {total}) n WHERE m.id = 'history';

-- Most of the old rows belong to just one of today's recipients. Populate both
-- projections explicitly since bulk loading skips the normal synchronization trigger.
INSERT INTO notification_events(id, user_id, actor_id, channel_id, message_id, notification_type)
SELECT 'h'||n, CASE WHEN n % 10 = 0 THEN 'k3' ELSE 'k4' END,
       m.user_id, m.channel_id, m.id, 'reaction'
FROM messages m CROSS JOIN generate_series({first}, {total}) n WHERE m.id = 'history';
INSERT INTO notifications(id, user_id, actor_id, channel_id, message_id, notification_type)
SELECT 'h'||n, CASE WHEN n % 10 = 0 THEN 'k3' ELSE 'k4' END,
       m.user_id, m.channel_id, m.id, 'reaction'
FROM messages m CROSS JOIN generate_series({first}, {total}) n WHERE m.id = 'history';
INSERT INTO notify_jobs(id, job, outcome)
SELECT 'old'||n, jsonb_build_object('kind', 'event', 'id', 'h'||n), 'sent'
FROM generate_series({first}, {total}) n;
COMMIT;
ANALYZE users, messages, user_notification_keywords, push_subscriptions, apns_subscriptions,
        user_event_settings, notification_events, notifications, notify_jobs;
