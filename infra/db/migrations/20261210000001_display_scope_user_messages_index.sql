-- atlas:txmode none

-- display_scope_targets の user_messages が OR で messages を Seq Scan していたため、索引を引ける UNION に分ける。
-- さらに after_id（カーソル）と batch を関数へ渡し、各索引から次の異なる投稿IDを batch 件までだけ読む。
-- 関数はDB内の expand_next_display_scope からだけ呼ばれる（アプリは呼ばない）。
-- どの文の完了後に Atlas が止まっても再実行できるよう、CREATE OR REPLACE と DROP IF EXISTS を使う。
-- 新関数を追加 → 呼び出し側を置き換え → 旧関数を削除の順にし、どの時点でも呼び出しが壊れないようにする。
CREATE INDEX CONCURRENTLY messages_user_id_id ON messages (user_id, id);
CREATE INDEX CONCURRENTLY message_reactions_user_message ON message_reactions (user_id, message_id);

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

CREATE OR REPLACE FUNCTION expand_next_display_scope() RETURNS boolean LANGUAGE plpgsql SET jit=off AS $$
DECLARE job record; item record; last_id text; processed integer := 0;
BEGIN
  SELECT * INTO job FROM display_refresh_queue
    WHERE kind NOT IN ('message','notification') AND retry_at<=statement_timestamp() ORDER BY retry_at,kind,target,generation LIMIT 1 FOR UPDATE SKIP LOCKED;
  IF NOT FOUND THEN RETURN false; END IF;
  BEGIN
  FOR item IN SELECT * FROM display_scope_targets(job.kind,job.target,job.cursor_id,128)
    WHERE row_id>job.cursor_id ORDER BY row_id LIMIT 128 LOOP
    INSERT INTO display_refresh_queue(kind,target) VALUES(item.row_kind,item.row_id) ON CONFLICT DO NOTHING;
    last_id := item.row_id;
    processed := processed+1;
  END LOOP;
  IF processed<128 THEN
    DELETE FROM display_refresh_queue WHERE kind=job.kind AND target=job.target AND generation=job.generation;
  ELSE
    UPDATE display_refresh_queue SET cursor_id=last_id WHERE kind=job.kind AND target=job.target AND generation=job.generation;
  END IF;
  EXCEPTION WHEN query_canceled OR OTHERS THEN
    UPDATE display_refresh_queue SET attempts=attempts+1,
      retry_at=clock_timestamp()+LEAST(60,power(2,LEAST(job.attempts,6))) * interval '1 second'
      WHERE kind=job.kind AND target=job.target AND generation=job.generation;
    RAISE WARNING 'Display scope %/% deferred (SQLSTATE %)',job.kind,job.target,SQLSTATE;
  END;
  RETURN true;
END;
$$;
DROP FUNCTION IF EXISTS display_scope_targets(text,text);
