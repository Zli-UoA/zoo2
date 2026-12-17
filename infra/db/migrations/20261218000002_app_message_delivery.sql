CREATE OR REPLACE FUNCTION app_delivery_allowed(delivery app_deliveries) RETURNS boolean LANGUAGE sql STABLE AS $$
 SELECT CASE
 WHEN delivery.event_type IN ('message.created','message.updated','message.replied',
  'message.thread_broadcast','message.emote','message.metadata_posted','message.metadata_updated',
  'app.mentioned','link.shared')
  OR delivery.event_type='shortcut.invoked' AND jsonb_typeof(delivery.payload::jsonb #> '{data,message}')='object'
 THEN EXISTS (
  SELECT 1 FROM messages m
  WHERE m.id=CASE delivery.event_type
   WHEN 'message.replied' THEN delivery.payload::jsonb #>> '{data,reply,id}'
   WHEN 'shortcut.invoked' THEN delivery.payload::jsonb #>> '{data,message_id}'
   ELSE delivery.payload::jsonb #>> '{data,id}' END
  AND m.channel_id=delivery.channel_id AND m.deleted_at IS NULL
  AND (delivery.payload::jsonb #>> '{data,encrypted}' IS DISTINCT FROM 'true'
   OR EXISTS (SELECT 1 FROM app_installations i JOIN apps a ON a.id=i.app_id
    JOIN e2ee_bot_grants g ON g.bot_user_id=a.bot_user_id AND g.channel_id=m.channel_id
    WHERE i.id=delivery.installation_id AND i.scopes::jsonb ? 'e2ee:device')))
 ELSE true END
 AND app_event_access(delivery.installation_id,
 COALESCE(delivery.required_scope,
  CASE WHEN delivery.event_type='command.invoked' THEN 'commands:read'
   WHEN delivery.event_type IN('home.opened','action.invoked','view.submitted','options.requested') THEN 'ui:write'
   WHEN delivery.event_type='shortcut.invoked' AND (jsonb_typeof(delivery.payload::jsonb #> '{data,message_id}')='string'
    OR jsonb_typeof(delivery.payload::jsonb #> '{data,message}')='object') THEN 'messages:read' END,
  (SELECT required_scope FROM app_event_types WHERE name=delivery.event_type)),
 delivery.channel_id,delivery.subject_user_id,
 CASE WHEN delivery.allow_departed THEN delivery.access_user_id END,
 delivery.event_type IN('app.uninstalled','app.deleted','tokens.revoked','channel.deleted'),
 delivery.event_type,delivery.actor_id) IS NOT NULL
 AND (delivery.event_type<>'app.mentioned' OR delivery.channel_id IS NULL
  OR EXISTS(SELECT 1 FROM app_installations i JOIN apps a ON a.id=i.app_id JOIN channel_user bot ON bot.user_id=a.bot_user_id
   WHERE i.id=delivery.installation_id AND bot.channel_id=delivery.channel_id)
  OR COALESCE(delivery.mention_addressed,false))
 AND (delivery.channel_id IS NULL
  OR delivery.event_type NOT IN('command.invoked','shortcut.invoked','action.invoked','view.submitted','options.requested','home.opened')
  OR NOT EXISTS(SELECT 1 FROM channels c WHERE c.id=delivery.channel_id AND c.encrypted)
   AND (delivery.event_type='home.opened' OR delivery.actor_id IS NULL
    OR EXISTS(SELECT 1 FROM channel_user me JOIN channels c ON c.id=me.channel_id JOIN users u ON u.id=me.user_id WHERE me.channel_id=delivery.channel_id AND me.user_id=delivery.actor_id AND c.deleted_at IS NULL AND c.archive_at IS NULL AND NOT u.is_deactivated)
    OR app_addressed_access(delivery.installation_id,delivery.channel_id,delivery.actor_id,delivery.event_type)))
$$;

-- 保留中の旧形式も含め、削除通知は投稿の識別に必要な項目だけを渡す。
CREATE OR REPLACE FUNCTION app_delivery_payload(delivery app_deliveries) RETURNS jsonb LANGUAGE sql STABLE AS $$
 SELECT CASE WHEN delivery.event_type IN ('message.deleted','message.metadata_deleted')
 THEN jsonb_set(delivery.payload::jsonb,'{data}',jsonb_build_object(
  'id',delivery.payload::jsonb #> '{data,id}','channel_id',delivery.channel_id,
  'parent_id',delivery.payload::jsonb #> '{data,parent_id}','user_id',delivery.payload::jsonb #> '{data,user_id}',
  'deleted_at',delivery.payload::jsonb #> '{data,deleted_at}'))
 ELSE app_filter_payload(delivery.payload::jsonb,i.manifest,i.scopes) END
 FROM app_installations i WHERE i.id=delivery.installation_id
$$;
