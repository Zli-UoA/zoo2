-- Create index "notify_jobs_calls" to table: "notify_jobs"
CREATE INDEX "notify_jobs_calls" ON "notify_jobs" ("ready_at", "id") WHERE ((outcome IS NULL) AND ((job ->> 'kind'::text) = ANY (ARRAY['start'::text, 'end'::text])));

CREATE SCHEMA IF NOT EXISTS notify_private;
REVOKE ALL ON SCHEMA notify_private FROM PUBLIC;
-- The worker can neither supply an arbitrary message id nor rewrite job data.
CREATE OR REPLACE VIEW notify_private.delivery WITH (security_barrier=true) AS
SELECT q.id,q.lease,CASE WHEN q.job->>'kind'='end' THEN jsonb_build_object(
 'user',u.id,'endpoint',p.endpoint,'p256dh',p.p256dh,'auth',p.auth_secret
) ELSE jsonb_build_object(
 'user',u.id,'device',q.job->>'device','endpoint',p.endpoint,'p256dh',p.p256dh,'auth',p.auth_secret,
 'token',a.device_token,'hash',a.revocation_hash,
 'actor',coalesce(nullif(actor.display_name,''),actor.user_name),'actor_id',actor.id,
 'channel',c.channel_name,'channel_id',c.id,'dm',c.is_dm,
 'type',n.notification_type,'message_id',m.id,
 'content',CASE WHEN NOT c.encrypted THEN left(m.content,240) END,
 'forwarded',CASE WHEN NOT c.encrypted AND jsonb_typeof(m.forwarded_message_ids)='array' AND m.forwarded_message_ids<>'[]'::jsonb
   THEN btrim(m.content,U&'\0009\000A\000B\000C\000D\0020\0085\00A0\1680\2000\2001\2002\2003\2004\2005\2006\2007\2008\2009\200A\2028\2029\202F\205F\3000')='' END,
 'avatar_url',CASE WHEN NOT c.encrypted AND q.job->>'provider'='fcm' THEN actor.avatar_url END,
 'image_id',CASE WHEN q.job->>'provider'='fcm' AND NOT c.encrypted AND NOT c.is_private AND NOT c.is_dm AND NOT c.is_nsfw
       AND n.notification_type<>'reaction' THEN (
   SELECT att.id FROM public.attachments att
   JOIN public.home_posts h ON h.id=att.message_id AND h.channel_id=c.id AND h.deleted_at IS NULL
   WHERE att.channel_id=c.id AND att.message_id=m.id AND NOT att.is_sensitive AND att.file_size<=4194304
     AND att.content_type IN ('image/png','image/jpeg','image/webp','image/gif')
   ORDER BY att.created_at,att.id LIMIT 1) END,
 'encrypted',CASE WHEN c.encrypted AND m.ciphertext IS NOT NULL THEN jsonb_build_object(
    'channel_id',c.id,'message_id',m.id,'parent_id',m.parent_id,'user_id',m.user_id,
    'message_kind',m.message_kind,'epoch',m.epoch,'revision',m.revision,'ciphertext',m.ciphertext) END,
 'expires',CASE WHEN n.id IS NOT NULL THEN extract(epoch FROM n.created_at)+300
                ELSE extract(epoch FROM i.expires_at) END,
 'expires_at',to_char(i.expires_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
) END AS payload,
 CASE WHEN q.job->>'kind'='test' THEN
   encode(sha256(convert_to(jsonb_build_array(a.revocation_hash,extract(epoch FROM a.created_at))::text,'UTF8')),'hex')
 END AS send_generation
FROM public.notify_jobs q
JOIN public.users u ON u.id=q.job->>'recipient' AND NOT u.is_deactivated
LEFT JOIN public.push_subscriptions p ON p.id=q.job->>'device' AND p.user_id=u.id
 AND q.job->>'provider' IN ('web','fcm')
 AND encode(sha256(convert_to(jsonb_build_array(p.endpoint,p.p256dh,p.auth_secret,extract(epoch FROM p.created_at))::text,'UTF8')),'hex')=q.job->>'generation'
LEFT JOIN public.apns_subscriptions a ON a.id=q.job->>'device' AND a.user_id=u.id
 AND a.environment=q.job->>'provider'
 AND (encode(sha256(convert_to(jsonb_build_array(a.revocation_hash,extract(epoch FROM a.created_at))::text,'UTF8')),'hex')=q.job->>'generation'
   OR (q.job->>'kind'='test' AND encode(sha256(convert_to(a.revocation_hash,'UTF8')),'hex')=q.job->>'generation'))
LEFT JOIN public.notification_events n ON n.id=q.job->>'id' AND q.job->>'kind'='event'
 AND n.source='channel' AND n.user_id=u.id AND NOT n.message_deleted
LEFT JOIN public.call_invites i ON i.id=(CASE WHEN q.job->>'kind' IN ('start','end') THEN q.job->>'id' END)::uuid AND i.invitee_id=u.id
LEFT JOIN public.channels c ON c.id=coalesce(n.channel_id,i.channel_id)
LEFT JOIN public.users actor ON actor.id=coalesce(n.actor_id,i.inviter_id)
LEFT JOIN public.messages m ON m.id=n.message_id AND m.channel_id=c.id AND m.deleted_at IS NULL
LEFT JOIN public.user_channel_notification_settings s ON s.user_id=u.id AND s.channel_id=c.id
WHERE q.outcome IS NULL AND q.lease IS NOT NULL AND q.ready_at>clock_timestamp()
 AND (p.id IS NOT NULL OR a.id IS NOT NULL)
 AND (q.job->>'provider'<>'fcm' OR CASE q.job->>'kind'
      WHEN 'event' THEN n.notification_type<>'missed_call'
      ELSE c.is_dm AND p.endpoint LIKE 'fcm:%:dm-calls' END)
 AND ((q.job->>'kind'='test' AND a.id IS NOT NULL) OR (
    c.id IS NOT NULL AND (c.deleted_at IS NULL OR (q.job->>'kind'='end' AND q.job->>'provider'='web')) AND actor.id IS NOT NULL
    AND (q.job->>'kind'='end' OR NOT c.is_private AND NOT c.is_dm AND NOT u.is_guest OR EXISTS(
      SELECT 1 FROM public.channel_user WHERE user_id=u.id AND channel_id=c.id))
    AND (q.job->>'kind'='end' OR NOT EXISTS(
      SELECT 1 FROM public.user_event_settings WHERE user_id=u.id AND dnd_until>now()))
    AND CASE q.job->>'kind'
      WHEN 'event' THEN n.created_at+interval '5 minutes'>clock_timestamp() AT TIME ZONE 'UTC' AND (m.id IS NOT NULL OR n.notification_type='missed_call')
        AND CASE WHEN n.notification_type IN ('mention','missed_call') THEN true
                 WHEN n.notification_type='channel_message' THEN s.notification_level='all'
                 ELSE coalesce(s.notification_level,'mentions')<>'mute' END
      WHEN 'start' THEN i.status='pending' AND i.expires_at>clock_timestamp() AND c.archive_at IS NULL
        AND NOT actor.is_deactivated
        AND (a.id IS NULL OR q.job->>'sfu'<>'true' OR NOT EXISTS(
          SELECT 1 FROM public.call_rooms WHERE channel_id=c.id AND mode='sfu'))
      WHEN 'end' THEN i.status<>'pending' AND ((q.job->>'provider'='fcm' AND c.is_dm) OR (q.job->>'provider'='web' AND p.p256dh IS NOT NULL AND p.auth_secret IS NOT NULL))
      ELSE false END));

-- Owner-only relations. Each entry point enforces its own transition.
CREATE OR REPLACE FUNCTION notify_private.lag_seconds()
RETURNS SETOF text LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
SELECT json_build_object('lag',COALESCE((SELECT floor(extract(epoch FROM now()-ready_at))
    FROM public.notify_jobs WHERE outcome IS NULL AND ready_at<=now() ORDER BY ready_at,id LIMIT 1),0))::text
$$;
REVOKE ALL ON FUNCTION notify_private.lag_seconds() FROM PUBLIC;

CREATE OR REPLACE FUNCTION notify_private.claim_call(text)
RETURNS SETOF text LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
WITH candidate AS MATERIALIZED (
    SELECT id,ready_at FROM public.notify_jobs WHERE ready_at<=now() AND outcome IS NULL AND job->>'kind' IN ('start','end')
    ORDER BY ready_at,id LIMIT 1 FOR UPDATE SKIP LOCKED
) UPDATE public.notify_jobs j SET lease=$1,outcome=CASE WHEN j.outcome IS NOT NULL THEN 'cleanup' END,ready_at=now()+interval '30 seconds'
FROM candidate c WHERE j.id=c.id RETURNING json_build_object('id',j.id,'job',j.job,
    'cleanup',j.outcome IS NOT NULL,'lag',floor(extract(epoch FROM now()-c.ready_at)))::text
$$;
REVOKE ALL ON FUNCTION notify_private.claim_call(text) FROM PUBLIC;

CREATE OR REPLACE FUNCTION notify_private.claim(text)
RETURNS SETOF text LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
WITH candidate AS MATERIALIZED (
    SELECT id,ready_at FROM public.notify_jobs WHERE ready_at<=now()
    ORDER BY ready_at,id LIMIT 1 FOR UPDATE SKIP LOCKED
) UPDATE public.notify_jobs j SET lease=$1,outcome=CASE WHEN j.outcome IS NOT NULL THEN 'cleanup' END,ready_at=now()+interval '30 seconds'
FROM candidate c WHERE j.id=c.id RETURNING json_build_object('id',j.id,'job',j.job,
    'cleanup',j.outcome IS NOT NULL,'lag',floor(extract(epoch FROM now()-c.ready_at)))::text
$$;
REVOKE ALL ON FUNCTION notify_private.claim(text) FROM PUBLIC;

CREATE OR REPLACE FUNCTION notify_private.target(text,text)
RETURNS SETOF text LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
SELECT json_build_object('data',payload,
    'digest',encode(sha256(convert_to(payload::text,'UTF8')),'hex'))::text
    FROM notify_private.delivery WHERE id=$1 AND lease=$2
$$;
REVOKE ALL ON FUNCTION notify_private.target(text,text) FROM PUBLIC;

CREATE OR REPLACE FUNCTION notify_private.begin_send(text,text,text)
RETURNS SETOF text LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
WITH locked AS MATERIALIZED (
    SELECT id,ready_at FROM public.notify_jobs WHERE id=$1 AND lease=$2 AND outcome IS NULL FOR UPDATE
)
UPDATE public.notify_jobs j SET outcome='started',ready_at=now()+interval '1 day',
    job=CASE WHEN d.send_generation IS NULL THEN j.job ELSE jsonb_set(j.job,'{generation}',to_jsonb(d.send_generation)) END
    FROM notify_private.delivery d, locked l WHERE j.id=$1 AND l.id=j.id AND l.ready_at>clock_timestamp() AND j.lease=$2 AND j.outcome IS NULL
      AND j.ready_at>clock_timestamp() AND d.id=j.id AND d.lease=j.lease
      AND encode(sha256(convert_to(d.payload::text,'UTF8')),'hex')=$3
    RETURNING json_build_object('remaining',CASE WHEN j.job->>'kind' IN ('event','start')
        THEN (d.payload->>'expires')::numeric-extract(epoch FROM clock_timestamp()) END)::text
$$;
REVOKE ALL ON FUNCTION notify_private.begin_send(text,text,text) FROM PUBLIC;

CREATE OR REPLACE FUNCTION notify_private.cleanup(text,text)
RETURNS void LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DELETE FROM public.notify_jobs WHERE id=$1 AND lease=$2 AND outcome='cleanup' AND ready_at>clock_timestamp()
$$;
REVOKE ALL ON FUNCTION notify_private.cleanup(text,text) FROM PUBLIC;

CREATE OR REPLACE FUNCTION notify_private.skip(text,text)
RETURNS void LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
UPDATE public.notify_jobs SET outcome='skipped',ready_at=now()+interval '1 day' WHERE id=$1 AND lease=$2 AND outcome IS NULL AND ready_at>clock_timestamp()
$$;
REVOKE ALL ON FUNCTION notify_private.skip(text,text) FROM PUBLIC;

CREATE OR REPLACE FUNCTION notify_private.finish(text,text,text)
RETURNS void LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
UPDATE public.notify_jobs SET outcome=$3 WHERE id=$1 AND lease=$2 AND outcome='started' AND $3 IN ('ok','error')
$$;
REVOKE ALL ON FUNCTION notify_private.finish(text,text,text) FROM PUBLIC;

CREATE OR REPLACE FUNCTION notify_private.prepare_failed(text,text)
RETURNS void LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
UPDATE public.notify_jobs
SET job=jsonb_set(job,'{failures}',to_jsonb(coalesce((job->>'failures')::int,0)+1)),
    outcome=CASE WHEN coalesce((job->>'failures')::int,0)>=2 THEN 'error' END,
    ready_at=CASE WHEN coalesce((job->>'failures')::int,0)>=2 THEN now()+interval '1 day'
                  ELSE now()+interval '5 seconds' END,
    lease=NULL
WHERE id=$1 AND lease=$2 AND outcome IS NULL AND ready_at>clock_timestamp()
$$;
REVOKE ALL ON FUNCTION notify_private.prepare_failed(text,text) FROM PUBLIC;

-- Only the exact device generation marked for transmission can be revoked.
CREATE OR REPLACE FUNCTION notify_private.invalidate(k text, owner_token text, invalid_at timestamp)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp
SET lock_timeout='500ms' AS $$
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
