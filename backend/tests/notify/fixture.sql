-- Search path is restricted to this run's schema. Same lookup keys as public.
CREATE TABLE notify_jobs (LIKE public.notify_jobs INCLUDING ALL);
INSERT INTO notify_jobs(id,job,ready_at,outcome)
 SELECT n::text,'{}',now()+interval '1 day','started' FROM generate_series(1,:total) n;
CREATE TABLE users(id text PRIMARY KEY,user_name text,display_name text,is_guest bool,is_deactivated bool);
CREATE TABLE channels(id text PRIMARY KEY,channel_name text,is_dm bool,is_private bool,encrypted bool,deleted_at timestamp,archive_at timestamp);
CREATE TABLE messages(id text PRIMARY KEY,channel_id text,user_id text,content text,deleted_at timestamp,ciphertext jsonb,parent_id text,message_kind text,epoch bigint,revision bigint);
CREATE TABLE notification_events(id text PRIMARY KEY,user_id text,actor_id text,channel_id text,message_id text,message_deleted bool,notification_type text,is_read bool,created_at timestamp,source text,in_app_only boolean NOT NULL DEFAULT false);
CREATE VIEW channel_notifications AS SELECT id,user_id,actor_id,channel_id,message_id,notification_type,is_read,created_at FROM notification_events WHERE source='channel';
CREATE TABLE call_invites(id uuid PRIMARY KEY,channel_id text,inviter_id text,invitee_id text,status text,expires_at timestamptz);
CREATE TABLE call_rooms(channel_id text PRIMARY KEY,mode text);
CREATE TABLE channel_user(user_id text,channel_id text,PRIMARY KEY(user_id,channel_id));
CREATE TABLE user_channel_notification_settings(user_id text,channel_id text,notification_level text,PRIMARY KEY(user_id,channel_id));
CREATE TABLE user_event_settings(user_id text PRIMARY KEY,dnd_until timestamptz);
CREATE TABLE apns_subscriptions (LIKE public.apns_subscriptions INCLUDING ALL);
CREATE TABLE push_subscriptions (LIKE public.push_subscriptions INCLUDING ALL);
INSERT INTO users SELECT n,'user','test',false,false FROM generate_series(1,:total) n;
INSERT INTO channels SELECT id,'test',true,true,false FROM users;
INSERT INTO messages SELECT id,id,'3','test' FROM users;
INSERT INTO notification_events SELECT id,CASE WHEN id IN ('1','2') THEN id ELSE '3' END,'3',id,id,false,'dm',id NOT IN ('1','2'),clock_timestamp() AT TIME ZONE 'UTC','channel' FROM users;
INSERT INTO call_invites SELECT md5(id)::uuid,id,'3',id,'pending',now()+interval '1 day' FROM users;
INSERT INTO call_rooms SELECT id,'mesh' FROM users;
INSERT INTO channel_user SELECT id,id FROM users;
INSERT INTO user_channel_notification_settings SELECT id,id,CASE WHEN id='1' THEN 'mentions' ELSE 'mute' END FROM users;
INSERT INTO user_event_settings SELECT id,NULL FROM users;
INSERT INTO apns_subscriptions(id,user_id,device_token,environment,revocation_hash,created_at) SELECT id,id,id,'sandbox','test',now() FROM users;
INSERT INTO push_subscriptions(id,user_id,endpoint,created_at) SELECT id,id,id,'2026-01-01' FROM users;
INSERT INTO notify_jobs(id,job,ready_at,lease)
 SELECT 'owner'||n,'{}',now()+interval '1 hour','mine' FROM generate_series(1,8) n;
ANALYZE notify_jobs;
ALTER TABLE users ADD COLUMN avatar_url text;
ALTER TABLE channels ADD COLUMN is_nsfw boolean DEFAULT false;
ALTER TABLE messages ADD COLUMN forwarded_message_ids jsonb;
ALTER TABLE messages ADD COLUMN created_at timestamp DEFAULT now();
CREATE TABLE home_posts(id text PRIMARY KEY,channel_id text,deleted_at timestamp);
CREATE TABLE attachments(id text PRIMARY KEY,channel_id text,message_id text,is_sensitive boolean,file_size bigint,content_type text,created_at timestamp);
CREATE INDEX attachment_message ON attachments(message_id);
INSERT INTO home_posts SELECT id,id FROM users;
INSERT INTO attachments SELECT id,id,id,false,42,'image/png',now() FROM users;
CREATE TABLE apns_revocations (LIKE public.apns_revocations INCLUDING ALL);
CREATE TABLE apns_revocation_capacity (LIKE public.apns_revocation_capacity INCLUDING ALL);
INSERT INTO apns_revocation_capacity VALUES (true,0);
INSERT INTO apns_revocations(id,revoked_at) SELECT id,now() FROM users;
UPDATE notify_jobs SET job=jsonb_build_object(
  'provider','web','kind','event','id','1','recipient','1','device','1',
  'generation',encode(sha256(convert_to(jsonb_build_array('1'::text,NULL,NULL,extract(epoch FROM timestamp '2026-01-01'))::text,'UTF8')),'hex'))
WHERE id IN (SELECT 'owner'||n FROM generate_series(1,8) n);
INSERT INTO notify_jobs(id,job,lease,ready_at,outcome)
 SELECT 'invalid'||a.id,jsonb_build_object('provider','sandbox','device',a.id,'recipient',a.user_id,
 'generation',encode(sha256(convert_to(jsonb_build_array(a.revocation_hash,extract(epoch FROM a.created_at))::text,'UTF8')),'hex')),
 'mine',now()+interval '1 day','started'
 FROM apns_subscriptions a WHERE a.id IN (SELECT n::text FROM generate_series(1,8) n);
-- Exercise the Android preview join and the bounded attachment sort.
UPDATE channels SET is_dm=false,is_private=false WHERE id='1';
INSERT INTO notify_jobs(id,job,ready_at,lease)
 SELECT 'android'||n,jsonb_set(job,'{provider}','"fcm"'),ready_at,lease
 FROM notify_jobs CROSS JOIN generate_series(1,8) n WHERE id='owner1';
INSERT INTO notify_jobs(id,job,lease,ready_at,outcome)
 SELECT 'web'||p.id,jsonb_build_object('provider','web','device',p.id,'recipient',p.user_id,
 'generation',encode(sha256(convert_to(jsonb_build_array(p.endpoint,p.p256dh,p.auth_secret,extract(epoch FROM p.created_at))::text,'UTF8')),'hex')),
 'mine',now()+interval '1 day','started'
 FROM push_subscriptions p WHERE p.id IN (SELECT n::text FROM generate_series(1,8) n);
-- Disjoint 32-device FCM batches for each concurrent session.
UPDATE push_subscriptions SET endpoint='fcm:device:'||md5(id)::uuid::text||':dm-calls'
 WHERE id IN (SELECT n::text FROM generate_series(101,356) n);
UPDATE notification_events SET user_id=id,is_read=false WHERE id IN (SELECT n::text FROM generate_series(101,356) n);
DELETE FROM apns_subscriptions WHERE id IN (SELECT n::text FROM generate_series(101,356) n);
-- A keyed Web subscription with a cancelled invite in a deleted DM.
UPDATE channels SET deleted_at=clock_timestamp() AT TIME ZONE 'UTC' WHERE id='90';
UPDATE call_invites SET status='cancelled' WHERE id=md5('90')::uuid;
UPDATE push_subscriptions SET p256dh='key',auth_secret='auth' WHERE id='90';
CREATE INDEX notification_events_unread ON notification_events(user_id) WHERE NOT is_read;
INSERT INTO notify_jobs(id,job,ready_at,lease)
 SELECT 'read'||n,jsonb_build_object('provider','fcm','kind','read','recipient',p.user_id,'device',p.id,
 'generation',encode(sha256(convert_to(jsonb_build_array(p.endpoint,p.p256dh,p.auth_secret,extract(epoch FROM p.created_at))::text,'UTF8')),'hex')),
 now()+interval '1 hour','mine' FROM generate_series(1,8) n JOIN push_subscriptions p ON p.id=(100+n)::text;
CREATE TABLE channel_read_states (LIKE public.channel_read_states INCLUDING ALL);
INSERT INTO channel_read_states SELECT id,id,'2026-01-01' FROM users;

-- User 3 owns the cold history. Each concurrent session gets a separate hot inbox.
-- Keep the active population fixed when increasing total history.
INSERT INTO notification_events
 SELECT md5(u||':'||n)::uuid::text,u::text,'1',u::text,u::text,false,'dm',false,now(),'channel'
 FROM generate_series(3,18) u CROSS JOIN LATERAL generate_series(1,CASE WHEN u<=10 THEN 240 ELSE 80 END) n;
INSERT INTO push_subscriptions(id,user_id,endpoint,created_at)
 SELECT 'read-'||u||'-'||n,u::text,'fcm:device'||n||':'||md5(u::text)::uuid::text,now()
 FROM generate_series(3,18) u CROSS JOIN LATERAL generate_series(1,CASE WHEN u<=10 THEN 4 ELSE 1 END) n;
CREATE TABLE notifications (LIKE public.notifications INCLUDING ALL);
INSERT INTO notifications(id,user_id,actor_id,channel_id,message_id,notification_type,is_read,created_at)
 SELECT id,user_id,actor_id,channel_id,message_id,notification_type,is_read,created_at FROM notification_events;
CREATE TRIGGER notifications_sync_inbox AFTER INSERT OR UPDATE OR DELETE ON notifications
 FOR EACH ROW EXECUTE FUNCTION public.sync_notification_events();
CREATE TRIGGER notification_events_sync_inbox AFTER INSERT OR UPDATE OR DELETE ON notification_events
 FOR EACH ROW EXECUTE FUNCTION public.sync_notification_events();
