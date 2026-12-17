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
BEGIN
  BEGIN
    PERFORM content,ciphertext,card,components FROM messages WHERE id='other';
    RAISE EXCEPTION 'unexpected direct access';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  IF has_any_column_privilege('notification_events','UPDATE,INSERT,SELECT')
     OR has_table_privilege('notification_events','DELETE')
     OR has_any_column_privilege('user_channel_notification_settings','UPDATE,INSERT,SELECT')
     OR has_any_column_privilege('messages','UPDATE,INSERT,SELECT')
     OR has_any_column_privilege('users','SELECT')
     OR has_any_column_privilege('notify_jobs','INSERT')
     OR has_column_privilege('notify_jobs','job','UPDATE')
     OR has_any_column_privilege('user_identities','SELECT')
     OR has_any_column_privilege('push_subscriptions','SELECT') OR has_table_privilege('push_subscriptions','DELETE')
     OR has_any_column_privilege('apns_subscriptions','SELECT,INSERT,UPDATE') OR has_table_privilege('apns_subscriptions','DELETE') THEN
    RAISE EXCEPTION 'unexpected notify worker privileges';
  END IF;
  IF NOT EXISTS (SELECT FROM notify_private.delivery WHERE id='probe' AND payload->>'token'='dummy')
     OR EXISTS (SELECT FROM notify_private.delivery WHERE payload->>'message_id'='other' OR payload->>'content'='unrelated') THEN
    RAISE EXCEPTION 'wrong delivery scope';
  END IF;
  UPDATE notify_jobs SET outcome='started' WHERE id='probe';
  IF EXISTS (SELECT FROM notify_private.delivery WHERE id='probe') THEN
    RAISE EXCEPTION 'started job still readable';
  END IF;
  PERFORM notify_private.invalidate('probe','stale',timestamp '2099-01-01');
END $$;
RESET ROLE;
DO $$ BEGIN
  IF NOT EXISTS(SELECT FROM apns_subscriptions WHERE id='probe') THEN RAISE EXCEPTION 'stale lease'; END IF;
END $$;
SET LOCAL ROLE zoo_notify_worker;
SELECT notify_private.invalidate('probe','mine',timestamp '2099-01-01');
RESET ROLE;
DO $$ BEGIN
 IF EXISTS(SELECT FROM apns_subscriptions WHERE id='probe')
    OR NOT EXISTS(SELECT FROM apns_revocations WHERE id='probe') THEN RAISE EXCEPTION 'invalidation failed'; END IF;
END $$;
ROLLBACK;
