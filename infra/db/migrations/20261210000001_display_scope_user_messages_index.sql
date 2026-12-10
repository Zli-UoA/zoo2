-- atlas:txmode none

-- display_scope_targets の user_messages が OR で messages を Seq Scan していたため、索引を引ける UNION に分ける。
-- 旧アプリは関数を呼ばず、索引の追加と関数の置き換えだけなので後方互換。
CREATE INDEX CONCURRENTLY messages_user_id_id ON messages (user_id, id);
CREATE INDEX CONCURRENTLY message_reactions_user_message ON message_reactions (user_id, message_id);

CREATE OR REPLACE FUNCTION display_scope_targets(scope_kind text,scope_target text)
RETURNS TABLE(row_kind text,row_id text) LANGUAGE sql STABLE AS $$
  SELECT 'message'::text,t.id FROM (
    SELECT m.id FROM messages m WHERE scope_kind='user_messages' AND m.user_id=scope_target
    UNION
    SELECT r.message_id FROM message_reactions r WHERE scope_kind='user_messages' AND r.user_id=scope_target
  ) t
  UNION ALL
  SELECT 'message'::text,m.id FROM messages m WHERE scope_kind='emoji' AND (strpos(m.content,':'||scope_target||':')>0 OR EXISTS (
      SELECT 1 FROM message_display_reactions r WHERE r.message_id=m.id AND r.emoji=':'||scope_target||':'))
  UNION ALL
  SELECT 'message'::text,m.id FROM messages m WHERE scope_kind='emoji_image' AND EXISTS (
      SELECT 1 FROM apub_reactions r WHERE r.post_id=m.id AND r.emoji->>'image_id'=scope_target)
  UNION ALL
  SELECT 'message'::text,m.id FROM messages m WHERE scope_kind='actor' AND EXISTS (
      SELECT 1 FROM apub_reactions r WHERE r.post_id=m.id AND r.actor_id=scope_target)
  UNION ALL
  SELECT 'notification',n.id FROM notification_events n WHERE n.source='channel' AND (
    (scope_kind='user_notifications' AND n.actor_id=scope_target) OR
    (scope_kind='channel' AND n.channel_id=scope_target));
$$;
