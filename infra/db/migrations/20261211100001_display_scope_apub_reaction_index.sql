-- atlas:txmode none

-- display_scope_targets の actor / emoji_image が apub_reactions を Seq Scan していたため、索引を追加し、
-- after_id（カーソル）と batch で各索引から次の投稿IDを batch 件までだけ読む形にする。
-- 索引作成の中断時は infra/README.md の復旧手順と同じく、停止した文のインデックスだけを削除して再実行する。
CREATE INDEX CONCURRENTLY apub_reaction_actor_post ON apub_reactions(actor_id,post_id);
CREATE INDEX CONCURRENTLY apub_reaction_image_post ON apub_reactions((emoji->>'image_id'),post_id) WHERE emoji IS NOT NULL;

CREATE OR REPLACE FUNCTION display_scope_targets(scope_kind text,scope_target text,after_id text,batch integer)
RETURNS TABLE(row_kind text,row_id text) LANGUAGE sql STABLE AS $$
  -- user_messages は各索引から after_id より後の異なる投稿IDを batch 件まで取り、本人の履歴全体を毎回は読まない。
  -- リアクション側は投稿IDごとに索引を引き直すため、同じ投稿に絵文字が多くても読む行数は batch 行で済む。
  SELECT 'message'::text,t.id FROM (
    (SELECT m.id FROM messages m WHERE scope_kind='user_messages' AND m.user_id=scope_target AND m.id>after_id
      ORDER BY m.id LIMIT batch)
    UNION
    (WITH RECURSIVE r(id,n) AS (
       SELECT (SELECT x.message_id FROM message_reactions x WHERE x.user_id=scope_target AND x.message_id>after_id
         ORDER BY x.message_id LIMIT 1),1 WHERE scope_kind='user_messages'
       UNION ALL
       SELECT (SELECT x.message_id FROM message_reactions x WHERE x.user_id=scope_target AND x.message_id>r.id
         ORDER BY x.message_id LIMIT 1),r.n+1 FROM r WHERE r.id IS NOT NULL AND r.n<batch)
     SELECT id FROM r WHERE id IS NOT NULL)
  ) t
  UNION ALL
  SELECT 'message'::text,m.id FROM messages m WHERE scope_kind='emoji' AND (strpos(m.content,':'||scope_target||':')>0 OR EXISTS (
      SELECT 1 FROM message_display_reactions r WHERE r.message_id=m.id AND r.emoji=':'||scope_target||':'))
  UNION ALL
  -- emoji_image / actor は apub_reactions の索引から after_id より後の投稿IDを batch 件まで取る。
  -- emoji_image は同じ投稿に複数の連合ユーザーが付けるため、投稿IDごとに索引を引き直して重複を避ける。
  SELECT 'message'::text,t.id FROM (WITH RECURSIVE r(id,n) AS (
       SELECT (SELECT x.post_id FROM apub_reactions x WHERE x.emoji->>'image_id'=scope_target AND x.post_id>after_id
         AND EXISTS(SELECT 1 FROM messages m WHERE m.id=x.post_id) ORDER BY x.post_id LIMIT 1),1 WHERE scope_kind='emoji_image'
       UNION ALL
       SELECT (SELECT x.post_id FROM apub_reactions x WHERE x.emoji->>'image_id'=scope_target AND x.post_id>r.id
         AND EXISTS(SELECT 1 FROM messages m WHERE m.id=x.post_id) ORDER BY x.post_id LIMIT 1),r.n+1 FROM r WHERE r.id IS NOT NULL AND r.n<batch)
     SELECT id FROM r WHERE id IS NOT NULL) t
  UNION ALL
  SELECT 'message'::text,t.id FROM (SELECT r.post_id AS id FROM apub_reactions r WHERE scope_kind='actor' AND r.actor_id=scope_target
      AND r.post_id>after_id AND EXISTS(SELECT 1 FROM messages m WHERE m.id=r.post_id) ORDER BY r.post_id LIMIT batch) t
  UNION ALL
  SELECT 'notification',n.id FROM notification_events n WHERE n.source='channel' AND (
    (scope_kind='user_notifications' AND n.actor_id=scope_target) OR
    (scope_kind='channel' AND n.channel_id=scope_target));
$$;
