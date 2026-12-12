-- atlas:txmode none

-- display_scope_targets の actor / emoji_image が apub_reactions を Seq Scan していたため、索引を追加し、
-- after_id（カーソル）と batch で各索引から「候補の投稿ID」を batch 件までだけ読む形にする。
-- messages に行がない候補（ホーム投稿）は present=false で返し、調べた候補としてカーソルと件数に数える。
-- 戻り値の列が変わるため新しい関数 display_scope_batch を作り、expand_next_display_scope を置き換えてから旧関数を削除する
-- （どの文の完了後に止まっても再実行できるよう、CREATE OR REPLACE と DROP FUNCTION IF EXISTS を使う）。
-- 索引作成の中断時は infra/README.md の復旧手順と同じく、停止した文のインデックスだけを削除して再実行する。
CREATE INDEX CONCURRENTLY apub_reaction_actor_post ON apub_reactions(actor_id,post_id);
CREATE INDEX CONCURRENTLY apub_reaction_image_post ON apub_reactions((emoji->>'image_id'),post_id) WHERE (emoji->>'image_id') IS NOT NULL;

CREATE OR REPLACE FUNCTION display_scope_batch(scope_kind text,scope_target text,after_id text,batch integer)
RETURNS TABLE(row_kind text,row_id text,present boolean) LANGUAGE sql STABLE AS $$
  -- user_messages は各索引から after_id より後の異なる投稿IDを batch 件まで取り、本人の履歴全体を毎回は読まない。
  -- リアクション側は投稿IDごとに索引を引き直すため、同じ投稿に絵文字が多くても読む行数は batch 行で済む。
  SELECT 'message'::text,t.id,true FROM (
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
  SELECT 'message'::text,m.id,true FROM messages m WHERE scope_kind='emoji' AND (strpos(m.content,':'||scope_target||':')>0 OR EXISTS (
      SELECT 1 FROM message_display_reactions r WHERE r.message_id=m.id AND r.emoji=':'||scope_target||':'))
  UNION ALL
  -- emoji_image / actor は apub_reactions の索引から after_id より後の「候補の投稿ID」を batch 件までだけ取る。
  -- ホーム投稿のように messages に行がない候補は present=false で返す（呼び出し側はキューに積まず、
  -- 調べた候補としてカーソルと件数に数える）。これで messages にない投稿が続いても探索量は batch で止まる。
  -- emoji_image は同じ投稿に複数の連合ユーザーが付けるため、投稿IDごとに索引を引き直して重複を避ける。
  SELECT 'message'::text,t.id,EXISTS(SELECT 1 FROM messages m WHERE m.id=t.id) FROM (WITH RECURSIVE r(id,n) AS (
       SELECT (SELECT x.post_id FROM apub_reactions x WHERE x.emoji->>'image_id'=scope_target AND x.post_id>after_id
         ORDER BY x.post_id LIMIT 1),1 WHERE scope_kind='emoji_image'
       UNION ALL
       SELECT (SELECT x.post_id FROM apub_reactions x WHERE x.emoji->>'image_id'=scope_target AND x.post_id>r.id
         ORDER BY x.post_id LIMIT 1),r.n+1 FROM r WHERE r.id IS NOT NULL AND r.n<batch)
     SELECT id FROM r WHERE id IS NOT NULL) t
  UNION ALL
  SELECT 'message'::text,t.id,EXISTS(SELECT 1 FROM messages m WHERE m.id=t.id) FROM (SELECT r.post_id AS id FROM apub_reactions r
      WHERE scope_kind='actor' AND r.actor_id=scope_target AND r.post_id>after_id ORDER BY r.post_id LIMIT batch) t
  UNION ALL
  SELECT 'notification',n.id,true FROM notification_events n WHERE n.source='channel' AND (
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
  -- present=false（messages に行がない候補）は積まないが、調べた候補としてカーソルと件数には数える。
  FOR item IN SELECT * FROM display_scope_batch(job.kind,job.target,job.cursor_id,128)
    WHERE row_id>job.cursor_id ORDER BY row_id LIMIT 128 LOOP
    IF item.present THEN
      INSERT INTO display_refresh_queue(kind,target) VALUES(item.row_kind,item.row_id) ON CONFLICT DO NOTHING;
    END IF;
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
DROP FUNCTION IF EXISTS display_scope_targets(text,text,text,integer);
