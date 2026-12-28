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
-- Resolve at most one message by primary key before checking the channel.
-- Otherwise stale statistics can cause a channel scan for every notification.
LEFT JOIN LATERAL (
  SELECT id,channel_id,user_id,content,parent_id,created_at,deleted_at,forwarded_message_ids,display_data
  FROM messages WHERE id=n.message_id LIMIT 1
) m ON m.channel_id=n.channel_id
LEFT JOIN LATERAL (
  SELECT entry.value AS reaction FROM jsonb_array_elements(COALESCE(m.display_data->'reactions','[]'::jsonb)) AS entry(value)
  WHERE n.notification_type='reaction' AND entry.value->>'user_id'=n.actor_id
  ORDER BY entry.value->>'created_at' DESC,entry.value->>'id' LIMIT 1
) badge ON true
WHERE n.source='channel';

-- Plan only the lookup for the changed message ID. With skewed history a generic
-- lookup can scan unrelated notifications. Nested refreshes can reuse their plans.
CREATE OR REPLACE FUNCTION sync_message_notifications_display() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE target text;
BEGIN
  IF current_setting('zoo.display_refresh',true)='metadata' THEN
    EXECUTE $lookup$
      INSERT INTO display_refresh_queue(kind,target) SELECT 'notification',id FROM notification_events
        WHERE source='channel' AND message_id=$1 ORDER BY id ON CONFLICT DO NOTHING
    $lookup$ USING NEW.id;
    RETURN NULL;
  END IF;
  -- FOR uses a cursor. Even EXECUTE ... USING can get a generic cursor plan,
  -- so quote just the message ID as a literal and bind the display data.
  FOR target IN EXECUTE format($lookup$
    SELECT n.id FROM notification_events n
    WHERE n.source='channel' AND n.message_id=%L AND (
      $1 OR n.notification_type='reaction' AND n.actor_id IN (
        SELECT reaction->>'user_id' FROM (
          (SELECT value AS reaction FROM jsonb_array_elements($2)
           EXCEPT SELECT value FROM jsonb_array_elements($3))
          UNION
          (SELECT value FROM jsonb_array_elements($3)
           EXCEPT SELECT value FROM jsonb_array_elements($2))
        ) changed
      )
    ) ORDER BY n.id
  $lookup$, NEW.id) USING
    OLD.content IS DISTINCT FROM NEW.content OR OLD.user_id IS DISTINCT FROM NEW.user_id OR
      OLD.deleted_at IS DISTINCT FROM NEW.deleted_at OR
      OLD.forwarded_message_ids IS DISTINCT FROM NEW.forwarded_message_ids OR
      (OLD.display_data-'reactions') IS DISTINCT FROM (NEW.display_data-'reactions'),
    COALESCE(OLD.display_data->'reactions','[]'), COALESCE(NEW.display_data->'reactions','[]')
  LOOP
    PERFORM refresh_notification_display(target);
  END LOOP;
  RETURN NULL;
END;
$$;
