-- Run as a trusted non-login owner. No inherited privileges or CREATE on public.
\set ON_ERROR_STOP on
REVOKE ALL ON channel_notifications, notification_events, users, channels, messages,
 channel_user, user_channel_notification_settings, user_event_settings, call_invites,
 call_rooms, attachments, home_posts, apns_subscriptions, push_subscriptions,
 apns_revocations, apns_revocation_capacity, notify_jobs FROM zoo_notify_worker;
GRANT USAGE ON SCHEMA public TO zoo_notify_worker;
GRANT SELECT, DELETE, UPDATE (ready_at, lease, outcome) ON notify_jobs TO zoo_notify_worker;
CREATE SCHEMA IF NOT EXISTS notify_private;
REVOKE ALL ON SCHEMA notify_private FROM PUBLIC;
GRANT USAGE ON SCHEMA notify_private TO zoo_notify_worker;
\ir notify-delivery.sql
GRANT SELECT ON notify_private.delivery TO zoo_notify_worker;

-- Only the exact device generation marked for transmission can be revoked.
CREATE OR REPLACE FUNCTION notify_private.invalidate(k text, owner_token text, invalid_at timestamp)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE
  j jsonb;
  device text;
  previous_hash text;
BEGIN
  SELECT job INTO j FROM public.notify_jobs
   WHERE id=k AND lease=owner_token AND outcome='started' FOR UPDATE;
  IF NOT FOUND THEN RETURN; END IF;
  device:=j->>'device';
  IF j->>'provider' IN ('web','fcm') THEN
    DELETE FROM public.push_subscriptions p WHERE p.id=device AND p.user_id=j->>'recipient'
      AND encode(sha256(convert_to(jsonb_build_array(p.endpoint,p.p256dh,p.auth_secret,extract(epoch FROM p.created_at))::text,'UTF8')),'hex')=j->>'generation';
    RETURN;
  END IF;
  IF invalid_at IS NULL THEN RETURN; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended(device,0));
  SELECT revocation_hash INTO previous_hash FROM public.apns_subscriptions a
   WHERE a.id=device AND a.user_id=j->>'recipient'
     AND encode(sha256(convert_to(jsonb_build_array(a.revocation_hash,extract(epoch FROM a.created_at))::text,'UTF8')),'hex')=j->>'generation';
  IF NOT FOUND THEN RETURN; END IF;
  LOCK TABLE public.apns_revocations IN ROW EXCLUSIVE MODE;
  PERFORM id FROM public.apns_revocation_capacity WHERE id FOR UPDATE;
  WITH expired AS (
    SELECT id FROM public.apns_revocations
    WHERE revoked_at < (statement_timestamp() AT TIME ZONE 'UTC') - interval '11 minutes'
    ORDER BY revoked_at LIMIT 128 FOR UPDATE SKIP LOCKED
  ) DELETE FROM public.apns_revocations r USING expired WHERE r.id=expired.id;
  WITH removed AS (
    DELETE FROM public.apns_subscriptions WHERE id=device AND revocation_hash=previous_hash
       AND created_at<=invalid_at RETURNING id
  ), markers AS (
    SELECT device AS id UNION ALL SELECT encode(sha256(convert_to(device||':'||previous_hash,'UTF8')),'hex') FROM removed
  )
  INSERT INTO public.apns_revocations AS r(id,revoked_at,invalidated_at)
  SELECT id,statement_timestamp() AT TIME ZONE 'UTC',invalid_at FROM markers
  ON CONFLICT (id) DO UPDATE SET revoked_at=EXCLUDED.revoked_at,
      invalidated_at=GREATEST(r.invalidated_at,EXCLUDED.invalidated_at)
  WHERE r.invalidated_at IS NOT NULL
     OR r.revoked_at < (statement_timestamp() AT TIME ZONE 'UTC') - interval '11 minutes';
END $$;
REVOKE ALL ON FUNCTION notify_private.invalidate(text,text,timestamp) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION notify_private.invalidate(text,text,timestamp) TO zoo_notify_worker;
