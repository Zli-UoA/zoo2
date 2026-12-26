-- Disposable database only. Both projections are populated before measuring live triggers.
INSERT INTO users(id,user_name,display_name) SELECT u,u,u FROM unnest(ARRAY['u','v','rare']) u;
INSERT INTO channels(id,channel_name,created_user_id,is_private) VALUES ('c','c','u',false);
INSERT INTO messages(id,channel_id,user_id,content) VALUES ('m','c','u','test');
BEGIN;
SET LOCAL session_replication_role = replica;
INSERT INTO notification_events(id,user_id,actor_id,channel_id,message_id,notification_type)
SELECT n::text, CASE WHEN n%10=0 THEN 'v' ELSE 'u' END,'u','c','m','reaction'
FROM generate_series(1,:history) n;
INSERT INTO notifications(id,user_id,actor_id,channel_id,message_id,notification_type)
SELECT id,user_id,actor_id,channel_id,message_id,notification_type FROM notification_events;
COMMIT;
INSERT INTO notification_events(id,user_id,actor_id,channel_id,message_id,notification_type)
SELECT 'r'||n,'rare','u','c','m','reaction' FROM generate_series(1,80) n;
ANALYZE;
