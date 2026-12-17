\set ON_ERROR_STOP on
BEGIN;
DO $$ BEGIN
 IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='zoo_notify_worker') THEN
   CREATE ROLE zoo_notify_worker NOINHERIT;
 END IF;
END $$;
\ir notify-grants.sql
INSERT INTO users(id,user_name,display_name) VALUES ('probe','probe','Test');
INSERT INTO channels(id,channel_name,created_user_id,is_private) VALUES ('other','other','probe',true);
INSERT INTO messages(id,user_id,channel_id,content) VALUES ('other','probe','other','unrelated');
INSERT INTO apns_subscriptions(id,user_id,device_token,environment,revocation_hash,created_at)
 VALUES ('probe','probe','dummy','sandbox','old',now());
INSERT INTO notify_jobs(id,job,lease,ready_at)
 SELECT 'probe',jsonb_build_object('kind','test','recipient','probe','provider','sandbox','device','probe',
 'generation',encode(sha256(convert_to(jsonb_build_array(revocation_hash,extract(epoch FROM created_at))::text,'UTF8')),'hex')),
 'mine',now()+interval '30 seconds' FROM apns_subscriptions WHERE id='probe';
SET LOCAL ROLE zoo_notify_worker;
DO $$
DECLARE relation_name text;
BEGIN
  BEGIN
    PERFORM content,ciphertext,card,components FROM messages WHERE id='other';
    RAISE EXCEPTION 'unexpected direct access';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  FOREACH relation_name IN ARRAY ARRAY[
    'channel_notifications','notification_events','users','user_identities','channels','messages',
    'channel_user','user_channel_notification_settings','user_event_settings','call_invites',
    'call_rooms','attachments','home_posts','apns_subscriptions','push_subscriptions',
    'apns_revocations','apns_revocation_capacity','notify_jobs','notify_private.delivery'
  ] LOOP
    IF has_any_column_privilege(relation_name,'SELECT,INSERT,UPDATE,REFERENCES')
       OR has_table_privilege(relation_name,'SELECT,INSERT,UPDATE,DELETE,REFERENCES,TRIGGER,TRUNCATE') THEN
      RAISE EXCEPTION 'unexpected notify worker privileges on %', relation_name;
    END IF;
  END LOOP;
  IF has_schema_privilege('notify_private','CREATE') OR has_schema_privilege('public','CREATE') THEN
    RAISE EXCEPTION 'unexpected schema creation privilege';
  END IF;
  BEGIN
    UPDATE notify_jobs SET outcome='started',lease='mine' WHERE id='probe';
    RAISE EXCEPTION 'forged send';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  PERFORM notify_private.invalidate('probe','mine',timestamp '2099-01-01');
  PERFORM notify_private.finish('probe','mine','started');
  PERFORM notify_private.cleanup('probe','mine');
  IF NOT EXISTS (SELECT FROM notify_private.target('probe','mine') t WHERE t::jsonb->'data'->>'token'='dummy')
     OR EXISTS (SELECT FROM notify_private.target('probe','stale'))
     OR EXISTS (SELECT FROM notify_private.target('other','mine'))
     OR EXISTS (SELECT FROM notify_private.begin_send('probe','mine','wrong')) THEN
    RAISE EXCEPTION 'wrong delivery scope or invalid transition';
  END IF;
  IF NOT EXISTS (SELECT FROM notify_private.begin_send('probe','mine',
      (SELECT t::jsonb->>'digest' FROM notify_private.target('probe','mine') t))) THEN
    RAISE EXCEPTION 'not started';
  END IF;
  PERFORM notify_private.prepare_failed('probe','mine');
  IF EXISTS (SELECT FROM notify_private.target('probe','mine')) THEN
    RAISE EXCEPTION 'started job still readable';
  END IF;
  PERFORM notify_private.invalidate('probe','stale',timestamp '2099-01-01');
END $$;
RESET ROLE;
DO $$ BEGIN
  IF NOT EXISTS(SELECT FROM notify_jobs WHERE id='probe' AND outcome='started' AND lease='mine' AND NOT job ? 'failures') THEN
    RAISE EXCEPTION 'preparation failure reopened a started job';
  END IF;
  IF NOT EXISTS(SELECT FROM apns_subscriptions WHERE id='probe') THEN RAISE EXCEPTION 'stale lease'; END IF;
END $$;
SET LOCAL ROLE zoo_notify_worker;
SELECT notify_private.invalidate('probe','mine',timestamp '2099-01-01');
RESET ROLE;
DO $$ BEGIN
 IF EXISTS(SELECT FROM apns_subscriptions WHERE id='probe')
    OR NOT EXISTS(SELECT FROM apns_revocations WHERE id='probe') THEN RAISE EXCEPTION 'invalidation failed'; END IF;
END $$;
-- A refreshed timestamp may pass the test fence, but a different hash cannot.
INSERT INTO apns_subscriptions(id,user_id,device_token,environment,revocation_hash,created_at)
 VALUES ('refresh','probe','refresh','sandbox','changed',now());
INSERT INTO notify_jobs(id,job,lease,ready_at)
 VALUES ('refresh',jsonb_build_object('kind','test','recipient','probe','provider','sandbox','device','refresh',
 'generation',encode(sha256(convert_to('original','UTF8')),'hex')),'mine',now()+interval '30 seconds');
SET LOCAL ROLE zoo_notify_worker;
DO $$ BEGIN
 IF EXISTS(SELECT FROM notify_private.target('refresh','mine')) THEN RAISE EXCEPTION 'changed registration'; END IF;
END $$;
RESET ROLE;
UPDATE apns_subscriptions SET revocation_hash='original' WHERE id='refresh';
SET LOCAL ROLE zoo_notify_worker;
DO $$ BEGIN
 IF NOT EXISTS(SELECT FROM notify_private.begin_send('refresh','mine',
    (SELECT t::jsonb->>'digest' FROM notify_private.target('refresh','mine') t))) THEN RAISE EXCEPTION 'refresh rejected'; END IF;
END $$;
RESET ROLE;
DO $$ BEGIN
 IF NOT EXISTS(SELECT FROM notify_jobs j JOIN apns_subscriptions a ON a.id=j.id WHERE j.id='refresh'
   AND j.job->>'generation'=encode(sha256(convert_to(jsonb_build_array(a.revocation_hash,extract(epoch FROM a.created_at))::text,'UTF8')),'hex'))
 THEN RAISE EXCEPTION 'missing send generation'; END IF;
END $$;
UPDATE apns_subscriptions SET created_at=created_at+interval '1 second' WHERE id='refresh';
SET LOCAL ROLE zoo_notify_worker;
SELECT notify_private.invalidate('refresh','mine',timestamp '2099-01-01');
RESET ROLE;
DO $$ BEGIN
 IF NOT EXISTS(SELECT FROM apns_subscriptions WHERE id='refresh') THEN RAISE EXCEPTION 'newer registration deleted'; END IF;
END $$;
-- Failed preparation must release the lease, fence stale retries and terminate.
INSERT INTO notify_jobs(id,job,lease,ready_at) VALUES ('bad','{}','first',now()+interval '30 seconds');
SET LOCAL ROLE zoo_notify_worker;
SELECT notify_private.prepare_failed('bad','first');
SELECT notify_private.prepare_failed('bad','first');
RESET ROLE;
DO $$ BEGIN
 IF NOT EXISTS(SELECT FROM notify_jobs WHERE id='bad' AND lease IS NULL AND outcome IS NULL
   AND job->>'failures'='1' AND ready_at=now()+interval '5 seconds') THEN RAISE EXCEPTION 'first failure'; END IF;
END $$;
UPDATE notify_jobs SET lease='second' WHERE id='bad';
SET LOCAL ROLE zoo_notify_worker;
SELECT notify_private.prepare_failed('bad','second');
RESET ROLE;
UPDATE notify_jobs SET lease='third' WHERE id='bad';
SET LOCAL ROLE zoo_notify_worker;
SELECT notify_private.prepare_failed('bad','third');
SELECT notify_private.finish('bad','third','ok');
RESET ROLE;
DO $$ BEGIN
 IF NOT EXISTS(SELECT FROM notify_jobs WHERE id='bad' AND lease IS NULL AND outcome='error'
   AND job->>'failures'='3' AND ready_at=now()+interval '1 day') THEN RAISE EXCEPTION 'retry limit'; END IF;
END $$;
-- A full regular queue (including expired cleanup) cannot occupy the reserved slots.
INSERT INTO notify_jobs(id,job,ready_at,outcome)
 SELECT n::text,'{"kind":"event"}',now()-interval '1 minute',CASE WHEN n%2=0 THEN 'ok' END FROM generate_series(1,240) n;
INSERT INTO notify_jobs(id,job,ready_at,outcome)
 VALUES ('old-end','{"kind":"end"}',now()-interval '10 seconds','ok');
INSERT INTO channel_user(user_id,channel_id,joined_at) VALUES ('probe','other',now());
INSERT INTO push_subscriptions(id,user_id,endpoint,p256dh,auth_secret,created_at)
 VALUES ('web','probe','dummy','dummy','dummy',now());
INSERT INTO call_invites(id,channel_id,inviter_id,invitee_id,status,expires_at)
 SELECT md5(state)::uuid,'other','probe','probe',state,now()+interval '30 seconds'
 FROM (VALUES ('pending'),('cancelled'),('accepted')) states(state);
INSERT INTO notify_jobs(id,job,ready_at)
 SELECT label,jsonb_build_object('kind',kind,'id',md5(state)::uuid,'recipient','probe','device','web','provider','web',
 'generation',encode(sha256(convert_to(jsonb_build_array(p.endpoint,p.p256dh,p.auth_secret,extract(epoch FROM p.created_at))::text,'UTF8')),'hex')),
 now()-age*interval '1 second'
 FROM push_subscriptions p CROSS JOIN (VALUES
 ('incoming','start','pending',3),('cancelled','end','cancelled',2),('accepted','end','accepted',1),
 ('late','start','cancelled',0)) jobs(label,kind,state,age) WHERE p.id='web';
SET LOCAL ROLE zoo_notify_worker;
DO $$ BEGIN
 IF (SELECT r::jsonb->>'id' FROM notify_private.claim_call('urgent') r) IS DISTINCT FROM 'incoming'
  THEN RAISE EXCEPTION 'reserved start'; END IF;
 IF (SELECT r::jsonb->>'id' FROM notify_private.claim_call('cancel') r) IS DISTINCT FROM 'cancelled'
  THEN RAISE EXCEPTION 'reserved cancel'; END IF;
 IF (SELECT r::jsonb->>'id' FROM notify_private.claim('fifo') r) IS DISTINCT FROM '1'
  THEN RAISE EXCEPTION 'ordinary delivery starved'; END IF;
 IF (SELECT r::jsonb->>'id' FROM notify_private.claim_call('answer') r) IS DISTINCT FROM 'accepted'
  THEN RAISE EXCEPTION 'reserved answer'; END IF;
 IF NOT EXISTS(SELECT FROM notify_private.target('cancelled','cancel'))
    OR NOT EXISTS(SELECT FROM notify_private.target('accepted','answer'))
    OR NOT EXISTS(SELECT FROM notify_private.target('incoming','urgent')) THEN
    RAISE EXCEPTION 'authorized call missing';
 END IF;
 IF (SELECT r::jsonb->>'id' FROM notify_private.claim_call('late') r) IS DISTINCT FROM 'late'
    OR EXISTS(SELECT FROM notify_private.target('late','late')) THEN
    RAISE EXCEPTION 'cancelled start must be suppressed';
 END IF;
 IF EXISTS(SELECT FROM notify_private.claim_call('second')) THEN
    RAISE EXCEPTION 'duplicate reservation';
 END IF;
END $$;
RESET ROLE;
UPDATE channels SET deleted_at=now() WHERE id='other';
SET LOCAL ROLE zoo_notify_worker;
DO $$ BEGIN
 IF EXISTS(SELECT FROM notify_private.target('incoming','urgent'))
 OR NOT EXISTS(SELECT FROM notify_private.target('accepted','answer') t
   WHERE t::jsonb->'data'=jsonb_build_object('user','probe','endpoint','dummy','p256dh','dummy','auth','dummy')) THEN
   RAISE EXCEPTION 'deleted channel must allow only a minimal dismissal';
 END IF;
END $$;
RESET ROLE;
ROLLBACK;
