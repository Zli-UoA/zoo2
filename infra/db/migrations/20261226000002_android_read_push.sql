CREATE OR REPLACE VIEW notify_private.delivery WITH (security_barrier=true) AS
SELECT q.id,q.lease,CASE WHEN q.job->>'kind'='read' THEN jsonb_build_object(
 'user',u.id,'read_endpoint',p.endpoint
) WHEN q.job->>'kind'='end' THEN jsonb_build_object(
 'user',u.id,'endpoint',p.endpoint,'p256dh',p.p256dh,'auth',p.auth_secret
) ELSE jsonb_build_object(
 'user',u.id,'device',q.job->>'device','endpoint',p.endpoint,'p256dh',p.p256dh,'auth',p.auth_secret,
 'token',a.device_token,'hash',a.revocation_hash,
 'actor',coalesce(nullif(actor.display_name,''),actor.user_name),'actor_id',actor.id,
 'channel',c.channel_name,'channel_id',c.id,'dm',c.is_dm,
 'type',n.notification_type,'message_id',m.id,
 'is_root',m.parent_id IS NULL,
 'message_at',CASE WHEN q.job->>'provider'='fcm' AND n.notification_type<>'reaction'
    THEN (extract(epoch FROM m.created_at)*1000)::bigint END,
 'content',CASE WHEN NOT c.encrypted THEN left(m.content,240) END,
 'forwarded',CASE WHEN NOT c.encrypted AND jsonb_typeof(m.forwarded_message_ids)='array' AND m.forwarded_message_ids<>'[]'::jsonb
   THEN btrim(m.content,U&'\0009\000A\000B\000C\000D\0020\0085\00A0\1680\2000\2001\2002\2003\2004\2005\2006\2007\2008\2009\200A\2028\2029\202F\205F\3000')='' END,
 'reaction_allowed',q.job->>'provider'='fcm' AND n.notification_type='reaction'
    AND NOT c.encrypted AND NOT c.is_dm AND NOT c.is_nsfw,
 'avatar_url',CASE WHEN NOT c.encrypted AND NOT c.is_nsfw AND q.job->>'provider'='fcm' THEN actor.avatar_url END,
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
 AND n.source='channel' AND n.user_id=u.id AND NOT n.message_deleted AND NOT n.is_read
LEFT JOIN public.call_invites i ON i.id=(CASE WHEN q.job->>'kind' IN ('start','end') THEN q.job->>'id' END)::uuid AND i.invitee_id=u.id
LEFT JOIN public.channels c ON c.id=coalesce(n.channel_id,i.channel_id)
LEFT JOIN public.users actor ON actor.id=coalesce(n.actor_id,i.inviter_id)
LEFT JOIN public.messages m ON m.id=n.message_id AND m.channel_id=c.id AND m.deleted_at IS NULL
LEFT JOIN public.user_channel_notification_settings s ON s.user_id=u.id AND s.channel_id=c.id
WHERE q.outcome IS NULL AND q.lease IS NOT NULL AND q.ready_at>clock_timestamp()
 AND (p.id IS NOT NULL OR a.id IS NOT NULL)
 AND (q.job->>'provider'<>'fcm' OR CASE q.job->>'kind'
      WHEN 'read' THEN p.endpoint LIKE 'fcm:%'
      WHEN 'event' THEN n.notification_type<>'missed_call'
        AND (n.notification_type='reaction' OR m.parent_id IS NOT NULL OR NOT EXISTS (
          SELECT 1 FROM public.channel_read_states r
          WHERE r.user_id=u.id AND r.channel_id=c.id AND r.last_read_at>=m.created_at))
      ELSE c.is_dm AND p.endpoint LIKE 'fcm:%:dm-calls' END)
 AND ((q.job->>'kind'='read' AND q.job->>'provider'='fcm' AND p.id IS NOT NULL)
   OR (q.job->>'kind'='test' AND a.id IS NOT NULL) OR (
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

CREATE OR REPLACE VIEW notification_display AS
SELECT n.id, jsonb_build_object(
  'message', CASE WHEN m.deleted_at IS NULL AND m.id IS NOT NULL THEN
    jsonb_build_object('id',m.id,'user_id',m.user_id,'content',left(m.content,281),
      'root_at',CASE WHEN m.parent_id IS NULL THEN (extract(epoch FROM m.created_at)*1000)::bigint END,
      'has_forwards',(m.forwarded_message_ids IS NOT NULL AND jsonb_typeof(m.forwarded_message_ids)='array' AND jsonb_array_length(m.forwarded_message_ids)>0),
      'emojis',COALESCE((SELECT jsonb_object_agg(e.key,e.value)
        FROM jsonb_each(COALESCE(m.display_data->'emojis','{}'::jsonb)) e
        WHERE strpos(left(m.content,281),':'||e.key||':')>0 OR
          badge.reaction->>'emoji' IN (e.key,':'||e.key||':')), '{}'::jsonb)) ELSE NULL END,
  'reactions', CASE WHEN n.notification_type='reaction' AND m.deleted_at IS NULL AND badge.reaction IS NOT NULL
    THEN jsonb_build_array(badge.reaction) ELSE '[]'::jsonb END,
  'actor', jsonb_build_object('id',u.id,'user_name',u.user_name,'display_name',u.display_name,
    'avatar_url',u.avatar_url,'is_bot',u.is_bot,'app_id',u.app_id),
  'channel', jsonb_build_object('id',c.id,'channel_name',c.channel_name,'description',c.description,'created_user_id',c.created_user_id,'is_private',c.is_private,'is_dm',c.is_dm,'created_at',c.created_at,'updated_at',c.updated_at,'archive_at',c.archive_at,'deleted_at',c.deleted_at,'imported_from_slack',c.imported_from_slack,'slack_import_kind',c.slack_import_kind,'slack_imported_at',c.slack_imported_at,'topic',c.topic,'posting_policy',c.posting_policy,'encrypted',c.encrypted,'is_nsfw',c.is_nsfw)
) AS display_data
FROM notification_events n JOIN users u ON u.id=n.actor_id JOIN channels c ON c.id=n.channel_id
LEFT JOIN messages m ON m.id=n.message_id AND m.channel_id=n.channel_id
LEFT JOIN LATERAL (
  SELECT entry.value AS reaction FROM jsonb_array_elements(COALESCE(m.display_data->'reactions','[]'::jsonb)) AS entry(value)
  WHERE n.notification_type='reaction' AND entry.value->>'user_id'=n.actor_id
  ORDER BY entry.value->>'created_at' DESC,entry.value->>'id' LIMIT 1
) badge ON true
WHERE n.source='channel';
