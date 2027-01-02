-- usage: psql -v lo=0 -v hi=300000 -f load.sql   (incremental: run lo=300000 hi=1000000 to grow to 1M). Bench data only.
-- uid(i) = 00000000-0000-4000-8000-<i zero padded>  (UUID so X-Dev-User auth works)
\set ON_ERROR_STOP 1
-- Docker gives /dev/shm only 64MB: parallel index vacuum can fail on large tables.
SET max_parallel_maintenance_workers = 0;
SET session_replication_role = replica;
CREATE OR REPLACE FUNCTION pg_temp.uid(i bigint) RETURNS text LANGUAGE sql IMMUTABLE AS $$ SELECT '00000000-0000-4000-8000-'||lpad(i::text,12,'0') $$;
-- users: 30% have a status, half of those with a future expiry, 1% expired but not yet swept, 1% guests
INSERT INTO users(id,user_name,display_name,guest_kind,is_guest,status_text,status_emoji,status_expires_at)
 SELECT pg_temp.uid(i),'user'||i,'User '||i,
  CASE WHEN i%100=0 AND i>10 THEN 'multi' ELSE 'none' END, i%100=0 AND i>10,
  CASE WHEN i%10<3 THEN 'status '||i ELSE '' END,
  CASE WHEN i%10<3 THEN ':coffee:' ELSE '' END,
  CASE WHEN i%10=0 THEN now()+interval '2 hours' WHEN i%100=1 THEN now()-interval '1 minute' ELSE NULL END
 FROM generate_series(:lo,:hi-1) i;
INSERT INTO user_event_settings(user_id,presence,active_until,preferences)
 SELECT pg_temp.uid(i), CASE WHEN i%10=0 THEN 'active' ELSE 'away' END,
  now()+CASE WHEN i%10=0 THEN interval '60 seconds' ELSE interval '-1 day' END, '{"theme":"dark"}'
 FROM generate_series(:lo,:hi-1,2) i;
-- channels: N/100; c0 is huge, user 1 joins every channel (skew)
INSERT INTO channels(id,channel_name,created_user_id,is_private)
 SELECT 'c'||i,'ch'||i,pg_temp.uid(1),i%3=0 FROM generate_series(:lo/100,(:hi/100)-1) i;
INSERT INTO channel_user(user_id,channel_id,joined_at)
 SELECT pg_temp.uid(i),'c0',now() FROM generate_series(:lo,LEAST(:hi,100000)-1) i ON CONFLICT DO NOTHING;
INSERT INTO channel_user(user_id,channel_id,joined_at)
 SELECT pg_temp.uid(1),'c'||i,now() FROM generate_series(:lo/100,(:hi/100)-1) i ON CONFLICT DO NOTHING;
INSERT INTO channel_user(user_id,channel_id,joined_at)
 SELECT pg_temp.uid(i),'c'||(1+((i*7+k*13)%((:hi/100)-1))),now() FROM generate_series(:lo,:hi-1) i, generate_series(0,2) k ON CONFLICT DO NOTHING;
-- apps: I=5 installed apps subscribed to every user.* event (only once, on the first load)
INSERT INTO users(id,user_name,display_name,is_bot)
 SELECT 'bot-'||k,'benchbot'||k,'Bench Bot '||k,true FROM generate_series(0,4) k WHERE :lo=0;
INSERT INTO apps(id,owner_id,bot_user_id,name,status,manifest)
 SELECT 'app-'||k,pg_temp.uid(1),'bot-'||k,'Bench '||k,'installed',
  '{"events":["user.changed","user.status_changed","user.profile_changed","user.presence_changed","user.preferences_changed","user.manual_presence_changed","user.dnd_changed","user.dnd_changed_public"]}'
 FROM generate_series(0,4) k WHERE :lo=0;
INSERT INTO app_installations(id,app_id,approved_by,scopes,manifest,revision)
 SELECT 'inst-'||k,'app-'||k,pg_temp.uid(1),'["users:read","preferences:read","metadata:read"]',
  '{"events":["user.changed","user.status_changed","user.profile_changed","user.presence_changed","user.preferences_changed","user.manual_presence_changed","user.dnd_changed","user.dnd_changed_public"]}',1
 FROM generate_series(0,4) k WHERE :lo=0;
-- app_deliveries history grows with N (N/2 rows, older than this hour)
INSERT INTO app_deliveries(id,event_id,installation_id,event_type,payload,created_at,expires_at,acked_at,subject_user_id,actor_id)
 SELECT gen_random_uuid()::text,md5(i::text||'h'),'inst-'||(i%5),'user.changed',repeat('x',400),
  now()-interval '2 hours'-(i%720)*interval '1 hour', now()-interval '1 hour', now()-interval '1 hour', pg_temp.uid(i), pg_temp.uid(i)
 FROM generate_series(:lo,:hi-1,2) i;
-- current hour quota window: inst-0 at the 30,000 limit (worst case), others 1,000.
-- created_at is in the future so the rows stay inside the current-hour window during the whole run.
INSERT INTO app_deliveries(id,event_id,installation_id,event_type,payload,created_at,acked_at,subject_user_id,actor_id)
 SELECT gen_random_uuid()::text,md5(k::text||'q'||j),'inst-'||k,'user.changed',repeat('x',400),now()+interval '6 hours',now(),pg_temp.uid(j),pg_temp.uid(j)
 FROM generate_series(0,4) k, generate_series(1,CASE WHEN k=0 THEN 30000 ELSE 1000 END) j WHERE :lo=0;
SET session_replication_role = origin;
VACUUM ANALYZE users; VACUUM ANALYZE user_event_settings; VACUUM ANALYZE channels; VACUUM ANALYZE channel_user; VACUUM ANALYZE app_deliveries; ANALYZE apps; ANALYZE app_installations;
SELECT (SELECT count(*) FROM users) users,(SELECT count(*) FROM user_event_settings) ues,(SELECT count(*) FROM channel_user) memberships,
 (SELECT count(*) FROM channel_user WHERE user_id=pg_temp.uid(1)) heavy_user_memberships,(SELECT count(*) FROM app_deliveries) deliveries,
 pg_size_pretty(pg_database_size(current_database())) db_size;
