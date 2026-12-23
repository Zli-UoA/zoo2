-- 一時的な失権と、投稿自体が消えたイベントを区別する。
CREATE OR REPLACE FUNCTION app_delivery_source_exists(delivery app_deliveries) RETURNS boolean LANGUAGE sql STABLE AS $$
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
)
 ELSE true END
$$;

-- 保留中の旧形式も含め、削除通知は投稿の識別に必要な項目だけを渡す。
CREATE OR REPLACE FUNCTION app_delivery_payload(delivery app_deliveries) RETURNS jsonb LANGUAGE sql STABLE AS $$
 SELECT CASE WHEN delivery.event_type='message.metadata_deleted' THEN
  -- 投稿が残っていればメタデータ単独の削除。再送時にも現在の権限と投稿を照合する。
  jsonb_set(delivery.payload::jsonb,'{data}',
   jsonb_build_object('id',delivery.payload::jsonb #> '{data,id}') ||
   CASE WHEN i.scopes::jsonb ? 'metadata:read' AND delivery.payload::jsonb->'data' ? 'previous_metadata'
    AND EXISTS (SELECT 1 FROM messages m WHERE m.id=delivery.payload::jsonb #>> '{data,id}'
     AND m.channel_id=delivery.channel_id AND m.deleted_at IS NULL)
   THEN jsonb_build_object('previous_metadata',delivery.payload::jsonb #> '{data,previous_metadata}')
   ELSE '{}'::jsonb END)
 WHEN delivery.event_type='message.deleted'
 THEN jsonb_set(delivery.payload::jsonb,'{data}',jsonb_build_object(
  'id',delivery.payload::jsonb #> '{data,id}','channel_id',delivery.channel_id,
  'parent_id',delivery.payload::jsonb #> '{data,parent_id}','user_id',delivery.payload::jsonb #> '{data,user_id}',
  'deleted_at',delivery.payload::jsonb #> '{data,deleted_at}')
  || CASE WHEN delivery.payload::jsonb #> '{data,encrypted}'='true'::jsonb THEN jsonb_build_object(
   'encrypted',true,'epoch',delivery.payload::jsonb #> '{data,epoch}',
   'revision',delivery.payload::jsonb #> '{data,revision}','ciphertext',NULL,
   'message_kind',delivery.payload::jsonb #> '{data,message_kind}',
   'created_at',delivery.payload::jsonb #> '{data,created_at}',
   'updated_at',delivery.payload::jsonb #> '{data,updated_at}')
  ELSE '{}'::jsonb END)
 WHEN delivery.event_type='link.shared' THEN
  jsonb_set(delivery.payload::jsonb,'{data}',jsonb_build_object(
   'id',delivery.payload::jsonb #> '{data,id}',
   'links',app_link_urls(COALESCE(
    (SELECT string_agg(url,' ') FROM jsonb_array_elements_text(delivery.payload::jsonb #> '{data,links}') url),
    delivery.payload::jsonb #>> '{data,content}',''),i.manifest::jsonb->'link_domains')))
 ELSE app_filter_payload(delivery.payload::jsonb,i.manifest,i.scopes) END
 FROM app_installations i WHERE i.id=delivery.installation_id
$$;

CREATE OR REPLACE FUNCTION app_delivery_allowed(delivery app_deliveries) RETURNS boolean LANGUAGE sql STABLE AS $$
 SELECT app_delivery_source_exists(delivery)
 AND CASE WHEN delivery.event_type IN ('message.created','message.updated','message.deleted','message.replied',
  'message.thread_broadcast','message.emote','message.metadata_posted','message.metadata_updated',
  'message.metadata_deleted','app.mentioned','link.shared')
 THEN EXISTS (SELECT 1 FROM channels c WHERE c.id=delivery.channel_id
  AND c.encrypted=COALESCE(delivery.payload::jsonb #> '{data,encrypted}'='true'::jsonb,false)
  AND (NOT c.encrypted OR EXISTS (
   SELECT 1 FROM app_installations i JOIN apps a ON a.id=i.app_id
   JOIN e2ee_bot_grants g ON g.bot_user_id=a.bot_user_id AND g.channel_id=c.id
   WHERE i.id=delivery.installation_id AND i.scopes::jsonb ? 'e2ee:device')))
 ELSE true END
 AND (delivery.event_type<>'link.shared' OR jsonb_array_length(app_delivery_payload(delivery) #> '{data,links}')>0)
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
