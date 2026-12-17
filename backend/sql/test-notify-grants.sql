\set ON_ERROR_STOP on
BEGIN;
CREATE ROLE zoo_notify_worker NOINHERIT;
\ir notify-grants.sql
INSERT INTO notify_jobs (id,job) VALUES ('probe','{}');
SET LOCAL ROLE zoo_notify_worker;
UPDATE notify_jobs SET lease='mine',ready_at=now() WHERE id='probe' RETURNING id;
DELETE FROM notify_jobs WHERE lease='mine';
SELECT id FROM apns_revocation_capacity FOR UPDATE;
INSERT INTO apns_revocations(id,revoked_at) VALUES ('probe',now());
DELETE FROM apns_revocations WHERE id='probe';
DO $$
BEGIN
  IF has_any_column_privilege('notification_events','UPDATE,INSERT')
     OR has_table_privilege('notification_events','DELETE')
     OR has_any_column_privilege('user_channel_notification_settings','UPDATE,INSERT')
     OR has_any_column_privilege('messages','UPDATE,INSERT')
     OR has_any_column_privilege('notify_jobs','INSERT')
     OR has_any_column_privilege('user_identities','SELECT')
     OR has_any_column_privilege('apns_subscriptions','INSERT,UPDATE') THEN
    RAISE EXCEPTION 'unexpected notify worker privileges';
  END IF;
END $$;
ROLLBACK;
