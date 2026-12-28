INSERT INTO notify_jobs(id,job)
 SELECT CASE WHEN j->>'kind'='test' THEN j->>'key'
        ELSE concat_ws(':',j->>'kind',j->>'id',d.provider,d.device,d.generation) END,
        j || jsonb_build_object('provider',d.provider,'device',d.device,'generation',d.generation)
 FROM jsonb_array_elements($1::text::jsonb) j
 CROSS JOIN LATERAL (
   SELECT p.id AS device,CASE WHEN p.endpoint LIKE 'fcm:%' THEN 'fcm' ELSE 'web' END AS provider,
     encode(sha256(convert_to(jsonb_build_array(p.endpoint,p.p256dh,p.auth_secret,extract(epoch FROM p.created_at))::text,'UTF8')),'hex') AS generation
   FROM push_subscriptions p
   WHERE p.user_id=j->>'recipient' AND j->>'kind'<>'test'
     AND CASE
       WHEN j->>'kind'='read' THEN p.endpoint LIKE 'fcm:%'
       WHEN p.endpoint NOT LIKE 'fcm:%' THEN j->>'kind'<>'end' OR (p.p256dh IS NOT NULL AND p.auth_secret IS NOT NULL)
       WHEN j->>'kind'='event' THEN (SELECT n.notification_type<>'missed_call'
           FROM notification_events n WHERE n.id=j->>'id' AND n.user_id=p.user_id)
       WHEN j->>'kind' IN ('start','end') AND p.endpoint LIKE 'fcm:%:dm-calls' THEN
           (SELECT c.is_dm FROM call_invites i JOIN channels c ON c.id=i.channel_id
            WHERE i.id=(j->>'id')::uuid AND i.invitee_id=p.user_id)
       ELSE false END
   UNION ALL
   SELECT a.id,a.environment,CASE WHEN j->>'kind'='test' THEN encode(sha256(convert_to(a.revocation_hash,'UTF8')),'hex')
     ELSE encode(sha256(convert_to(jsonb_build_array(a.revocation_hash,extract(epoch FROM a.created_at))::text,'UTF8')),'hex') END
   FROM apns_subscriptions a
   WHERE a.user_id=j->>'recipient' AND j->>'kind' NOT IN ('end','read')
     AND (j->>'kind'<>'test' OR a.id=j->>'device')
     AND (a.id=encode(sha256(('voip:'||a.environment||':'||a.device_token)::bytea),'hex'))=(j->>'kind'='start')
 ) d
 -- Probe the recipient's unique row. NOT EXISTS under OR can hash every active DND
 -- setting in the workspace. A missing row or deadline still allows delivery.
 WHERE j->>'kind' NOT IN ('event','start') OR (
   SELECT dnd_until > statement_timestamp() FROM user_event_settings WHERE user_id=j->>'recipient'
 ) IS NOT TRUE ON CONFLICT DO NOTHING
