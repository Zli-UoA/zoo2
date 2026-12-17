-- Search path is restricted to this run's schema. Same lookup keys as public.
CREATE TABLE notify_jobs (LIKE public.notify_jobs INCLUDING ALL);
INSERT INTO notify_jobs(id,job,ready_at,outcome)
 SELECT n::text,'{}',now()+interval '1 day','started' FROM generate_series(1,:total) n;
CREATE TABLE users(id text PRIMARY KEY,user_name text,display_name text,is_guest bool,is_deactivated bool);
CREATE TABLE channels(id text PRIMARY KEY,channel_name text,is_dm bool,is_private bool,encrypted bool,deleted_at timestamp,archive_at timestamp);
CREATE TABLE messages(id text PRIMARY KEY,channel_id text,user_id text,content text,deleted_at timestamp,ciphertext jsonb,parent_id text,message_kind text,epoch bigint,revision bigint);
CREATE TABLE notification_events(id text PRIMARY KEY,user_id text,actor_id text,channel_id text,message_id text,message_deleted bool,notification_type text,is_read bool,created_at timestamp,source text);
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
INSERT INTO notification_events SELECT id,CASE WHEN id IN ('1','2') THEN id ELSE '3' END,'3',id,id,false,'dm',false,now(),'channel' FROM users;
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
