-- 表示データの再投影を、1回の呼び出しで複数行・1トランザクションにする（関数の置き換えのみ。互換性あり）。
CREATE OR REPLACE FUNCTION refresh_next_display() RETURNS boolean LANGUAGE plpgsql SET jit=off AS $$
-- 1回の呼び出しで、新規の行 (attempts=0) を最大32行、最初の行から約50ms以内に始められる分だけ
-- 1トランザクションで投影する。再試行の行 (attempts>0) は、呼び出し側が行ごとに広げた
-- statement_timeout で動くため、必ず単独で (ループで最初に取得した行として) 処理し、
-- 新規の行とは混ぜない。先頭の行が編集中でスキップされた場合も、後続の再試行の行は次の呼び出しに回す。
-- 50ms は GUC zoo.display_refresh_budget_ms で上書きできる (テスト用)。
-- 表示名の変更などで同じ投稿者の全投稿を書き直すとき、行ごとに別トランザクションにすると、
-- Electric が行ごとに別の更新として配信し、購読側の要求数が行数に比例して増える。
-- ロックの保持は、この呼び出しの間に限る (呼び出し側の statement_timeout が上限)。
DECLARE job record; i integer; started timestamptz := clock_timestamp(); processed integer := 0; fetched integer := 0;
  skipped_kinds text[] := '{}'; skipped_targets text[] := '{}'; skipped_generations bigint[] := '{}';
  budget interval := COALESCE(NULLIF(current_setting('zoo.display_refresh_budget_ms',true),'')::integer,50) * interval '1 millisecond';
BEGIN
  FOR job IN SELECT * FROM display_refresh_queue WHERE kind IN ('message','notification') AND retry_at<=statement_timestamp() ORDER BY retry_at,kind,target,generation LIMIT 32 FOR UPDATE SKIP LOCKED LOOP
    -- 再試行の行は、先頭に取得した行でなければ (処理できたかに関わらず) 次の呼び出しに回す。
    IF fetched>0 AND job.attempts>0 THEN
      IF processed=0 AND cardinality(skipped_targets)>0 THEN
        -- 先頭の行が編集中で飛ばされ、何も処理できなかった。飛ばした行を短く延期して、次の呼び出しが
        -- この再試行の行を (自分の attempts のタイムアウトで) 先頭として予約できるようにする。
        FOR i IN 1..cardinality(skipped_targets) LOOP
          UPDATE display_refresh_queue SET retry_at=clock_timestamp()+interval '500 milliseconds'
            WHERE kind=skipped_kinds[i] AND target=skipped_targets[i] AND generation=skipped_generations[i];
        END LOOP;
        RETURN true;
      END IF;
      EXIT;
    END IF;
    EXIT WHEN processed>0 AND clock_timestamp()-started>budget;
    fetched := fetched+1;
    BEGIN
    IF job.kind='message' THEN
      IF EXISTS(SELECT 1 FROM messages WHERE id=job.target) THEN
        PERFORM 1 FROM messages WHERE id=job.target FOR NO KEY UPDATE SKIP LOCKED;
        IF NOT FOUND THEN
          skipped_kinds := skipped_kinds||job.kind; skipped_targets := skipped_targets||job.target; skipped_generations := skipped_generations||job.generation;
          CONTINUE;
        END IF;
        PERFORM set_config('zoo.display_refresh','metadata',true);
        PERFORM refresh_message_display(job.target);
        PERFORM set_config('zoo.display_refresh','',true);
      END IF;
    ELSE
      IF EXISTS(SELECT 1 FROM notification_events WHERE id=job.target) THEN
        PERFORM 1 FROM notification_events WHERE id=job.target FOR NO KEY UPDATE SKIP LOCKED;
        IF NOT FOUND THEN
          skipped_kinds := skipped_kinds||job.kind; skipped_targets := skipped_targets||job.target; skipped_generations := skipped_generations||job.generation;
          CONTINUE;
        END IF;
        PERFORM refresh_notification_display(job.target);
      END IF;
    END IF;
    DELETE FROM display_refresh_queue WHERE kind=job.kind AND target=job.target AND generation=job.generation;
    processed := processed+1;
    EXIT WHEN job.attempts>0;
    EXCEPTION WHEN query_canceled OR OTHERS THEN
      UPDATE display_refresh_queue SET attempts=attempts+1,
        retry_at=clock_timestamp()+LEAST(60,power(2,LEAST(job.attempts,6))) * interval '1 second'
        WHERE kind=job.kind AND target=job.target AND generation=job.generation;
      RAISE WARNING 'Display row %/% deferred (SQLSTATE %)',job.kind,job.target,SQLSTATE;
      -- 時間切れの後に続けても同じ予算を使い切るため、ここまでの成果を確定して終える。
      RETURN true;
    END;
  END LOOP;
  RETURN processed>0;
END;
$$;
