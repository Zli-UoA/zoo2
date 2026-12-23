-- atlas:txmode none

-- すでに平文 dm:{a}:{b} と暗号化 edm:{a}:{b} に分かれた 1 対 1 DM（自分自身との DM を含む）を
-- edm:{a}:{b} に統合する。
-- ・ペアごとに小バッチ（256 件単位、1 バッチ 1 COMMIT、lock_timeout = 2s）で履歴を移す。
-- ・移し終えた行は WHERE channel_id = dm_id から外れるため、途中中断・再実行でも冪等に再開できる。
-- ・完了トランザクションで残存端数をドレインし、メンバー・既読・未読・ピン留め・保存・通知設定・
--   会話表示を統合したうえで、平文 dm: のメンバーを外して論理削除する。

DO $$
DECLARE
  pair_cursor_id text := NULL;
  dm_id text;
  edm_id text;
  dm_name text;
  participants text[];
  pin_users text[];
  affected_pin_users text[];
  uid text;
  dm_r timestamp(3);
  edm_r timestamp(3);
  dm_has_unread boolean;
  edm_has_other boolean;
  edm_has_unread boolean;
  edm_min_other timestamp(3);
  msg_cursor_ts timestamp(3);
  msg_cursor_id text;
  next_ts timestamp(3);
  next_id text;
  notif_cursor_id text;
  batch_ids text[];
  batch_count integer;
  updated_count integer;
  added_members integer;
  still_active boolean;
  now_utc timestamp(3);
  phase0_unread jsonb;
  saved_dm_r timestamp(3);
BEGIN
  LOOP
    SET LOCAL lock_timeout = '2s';
    IF pair_cursor_id IS NULL THEN
      SELECT d.id, e.id, d.channel_name
      INTO dm_id, edm_id, dm_name
      FROM public.channels d
      JOIN public.channels e ON e.channel_name = 'e' || d.channel_name
      WHERE d.is_dm AND NOT d.encrypted AND d.deleted_at IS NULL
        AND d.channel_name LIKE 'dm:%' AND d.channel_name NOT LIKE 'dm:group:%'
        AND e.is_dm AND e.encrypted AND e.deleted_at IS NULL
      ORDER BY d.id ASC
      LIMIT 1;
    ELSE
      SELECT d.id, e.id, d.channel_name
      INTO dm_id, edm_id, dm_name
      FROM public.channels d
      JOIN public.channels e ON e.channel_name = 'e' || d.channel_name
      WHERE d.is_dm AND NOT d.encrypted AND d.deleted_at IS NULL
        AND d.channel_name LIKE 'dm:%' AND d.channel_name NOT LIKE 'dm:group:%'
        AND e.is_dm AND e.encrypted AND e.deleted_at IS NULL
        AND d.id > pair_cursor_id
      ORDER BY d.id ASC
      LIMIT 1;
    END IF;
    EXIT WHEN NOT FOUND;
    pair_cursor_id := dm_id;

    -- Phase 0: メッセージ移動前に既読・未読を edm へ事前統合する（途中中断後の再実行でも冪等）。
    phase0_unread := '{}'::jsonb;
    SELECT COALESCE(array_agg(DISTINCT raw_uid ORDER BY raw_uid), ARRAY[]::text[])
    INTO participants
    FROM (
      SELECT split_part(dm_name, ':', 2) AS raw_uid
      UNION
      SELECT split_part(dm_name, ':', 3) AS raw_uid
      UNION
      SELECT user_id AS raw_uid FROM public.channel_user WHERE channel_id IN (dm_id, edm_id)
    ) s
    WHERE raw_uid <> '' AND EXISTS (SELECT 1 FROM public.users u WHERE u.id = s.raw_uid);

    FOREACH uid IN ARRAY participants LOOP
      SELECT last_read_at INTO dm_r
      FROM public.channel_read_states WHERE user_id = uid AND channel_id = dm_id;
      SELECT last_read_at INTO edm_r
      FROM public.channel_read_states WHERE user_id = uid AND channel_id = edm_id;

      SELECT EXISTS (
        SELECT 1 FROM public.channel_message_authors a
        WHERE a.channel_id = dm_id AND a.user_id <> uid
          AND a.latest_at > COALESCE(dm_r, '-infinity'::timestamp)
      ) INTO dm_has_unread;

      SELECT EXISTS (
        SELECT 1 FROM public.channel_message_authors a
        WHERE a.channel_id = edm_id AND a.user_id <> uid AND a.latest_at IS NOT NULL
      ) INTO edm_has_other;

      SELECT EXISTS (
        SELECT 1 FROM public.channel_message_authors a
        WHERE a.channel_id = edm_id AND a.user_id <> uid
          AND a.latest_at > COALESCE(edm_r, '-infinity'::timestamp)
      ) INTO edm_has_unread;

      edm_min_other := NULL;
      IF edm_has_other AND edm_r IS NULL AND dm_r IS NOT NULL THEN
        SELECT min(first_at) INTO edm_min_other
        FROM (
          SELECT (
            SELECT m.created_at FROM public.messages m
            WHERE m.channel_id = edm_id AND m.user_id = a.user_id
              AND m.parent_id IS NULL AND m.deleted_at IS NULL
            ORDER BY m.created_at ASC, m.id ASC LIMIT 1
          ) AS first_at
          FROM public.channel_message_authors a
          WHERE a.channel_id = edm_id AND a.user_id <> uid AND a.latest_at IS NOT NULL
        ) firsts;
      END IF;

      IF dm_has_unread THEN
        -- Phase 1 中の並行 mark_read で dm 由来の未読が消えないよう、未読のあった参加者の境界を記録する。
        phase0_unread := phase0_unread || jsonb_build_object(uid, to_jsonb(dm_r));
        IF dm_r IS NULL THEN
          DELETE FROM public.channel_read_states
          WHERE user_id = uid AND channel_id = edm_id;
        ELSIF edm_r IS NOT NULL THEN
          UPDATE public.channel_read_states
          SET last_read_at = LEAST(last_read_at, dm_r)
          WHERE user_id = uid AND channel_id = edm_id AND last_read_at > dm_r;
        ELSIF NOT edm_has_other OR dm_r < edm_min_other THEN
          INSERT INTO public.channel_read_states (user_id, channel_id, last_read_at)
          VALUES (uid, edm_id, dm_r)
          ON CONFLICT (user_id, channel_id) DO UPDATE
            SET last_read_at = LEAST(public.channel_read_states.last_read_at, EXCLUDED.last_read_at);
        END IF;
      ELSIF dm_r IS NOT NULL THEN
        IF edm_r IS NOT NULL THEN
          IF NOT edm_has_unread AND dm_r > edm_r THEN
            UPDATE public.channel_read_states
            SET last_read_at = dm_r
            WHERE user_id = uid AND channel_id = edm_id;
          END IF;
        ELSIF NOT edm_has_other OR dm_r < edm_min_other THEN
          INSERT INTO public.channel_read_states (user_id, channel_id, last_read_at)
          VALUES (uid, edm_id, dm_r)
          ON CONFLICT (user_id, channel_id) DO NOTHING;
        END IF;
      END IF;
    END LOOP;
    COMMIT;

    -- Phase 1A: 生きているメッセージを idx_messages_channel_history の逆走査（昇順）で keyset バッチ移動する。
    -- 親メッセージが返信より先または同時に移り、時刻と順序をそのまま保つ。
    msg_cursor_ts := NULL;
    msg_cursor_id := NULL;
    LOOP
      SET LOCAL lock_timeout = '2s';
      SET LOCAL zoo.dm_merge_migration = 'on';
      IF msg_cursor_ts IS NULL THEN
        SELECT array_agg(id ORDER BY id), count(*),
               (array_agg(created_at ORDER BY created_at ASC, id ASC))[count(*)],
               (array_agg(id ORDER BY created_at ASC, id ASC))[count(*)]
        INTO batch_ids, batch_count, next_ts, next_id
        FROM (
          SELECT id, created_at
          FROM public.messages
          WHERE channel_id = dm_id AND deleted_at IS NULL
          ORDER BY created_at ASC, id ASC
          LIMIT 256
        ) page;
      ELSE
        SELECT array_agg(id ORDER BY id), count(*),
               (array_agg(created_at ORDER BY created_at ASC, id ASC))[count(*)],
               (array_agg(id ORDER BY created_at ASC, id ASC))[count(*)]
        INTO batch_ids, batch_count, next_ts, next_id
        FROM (
          SELECT id, created_at
          FROM public.messages
          WHERE channel_id = dm_id AND deleted_at IS NULL
            AND (created_at, id) > (msg_cursor_ts, msg_cursor_id)
          ORDER BY created_at ASC, id ASC
          LIMIT 256
        ) page;
      END IF;
      EXIT WHEN COALESCE(batch_count, 0) = 0;

      PERFORM 1 FROM public.messages WHERE id = ANY(batch_ids) ORDER BY id FOR UPDATE;
      UPDATE public.messages SET channel_id = edm_id
      WHERE id = ANY(batch_ids) AND channel_id = dm_id;

      msg_cursor_ts := next_ts;
      msg_cursor_id := next_id;
      COMMIT;
      EXIT WHEN batch_count < 256;
    END LOOP;

    -- Phase 1B: 削除済みメッセージ（スレッド親参照を壊さないよう同じチャンネルへ移す）
    LOOP
      SET LOCAL lock_timeout = '2s';
      SET LOCAL zoo.dm_merge_migration = 'on';
      SELECT array_agg(id ORDER BY id), count(*)
      INTO batch_ids, batch_count
      FROM (
        SELECT id FROM public.messages
        WHERE channel_id = dm_id AND deleted_at IS NOT NULL
        LIMIT 256
      ) page;
      EXIT WHEN COALESCE(batch_count, 0) = 0;

      PERFORM 1 FROM public.messages WHERE id = ANY(batch_ids) ORDER BY id FOR UPDATE;
      UPDATE public.messages SET channel_id = edm_id
      WHERE id = ANY(batch_ids) AND channel_id = dm_id;
      GET DIAGNOSTICS updated_count = ROW_COUNT;
      COMMIT;
      EXIT WHEN batch_count < 256 OR updated_count = 0;
    END LOOP;

    -- Phase 1C: 紐付け済み添付（親メッセージがすでに edm へ移った行だけを対象にし、並行追加の端数は Phase 2 で処理）
    LOOP
      SET LOCAL lock_timeout = '2s';
      SET LOCAL zoo.dm_merge_migration = 'on';
      SELECT array_agg(id ORDER BY message_id, id), count(*)
      INTO batch_ids, batch_count
      FROM (
        SELECT a.id, a.message_id
        FROM public.attachments a
        WHERE a.channel_id = dm_id AND a.message_id IS NOT NULL
          AND EXISTS (SELECT 1 FROM public.messages m WHERE m.id = a.message_id AND m.channel_id = edm_id)
        LIMIT 256
      ) page;
      EXIT WHEN COALESCE(batch_count, 0) = 0;

      PERFORM 1 FROM public.attachments WHERE id = ANY(batch_ids) ORDER BY message_id, id FOR UPDATE;
      UPDATE public.attachments SET channel_id = edm_id
      WHERE id = ANY(batch_ids) AND channel_id = dm_id AND message_id IS NOT NULL;
      GET DIAGNOSTICS updated_count = ROW_COUNT;
      COMMIT;
      EXIT WHEN batch_count < 256 OR updated_count = 0;
    END LOOP;

    -- Phase 1D: notification_events（新設の部分索引 idx_notification_events_channel_id による keyset 移動。
    -- トリガーにより notifications と notification_display も連動更新される）
    notif_cursor_id := NULL;
    LOOP
      SET LOCAL lock_timeout = '2s';
      IF notif_cursor_id IS NULL THEN
        SELECT array_agg(id ORDER BY id), count(*), max(id)
        INTO batch_ids, batch_count, next_id
        FROM (
          SELECT n.id
          FROM public.notification_events n
          WHERE n.channel_id = dm_id
          ORDER BY n.id ASC
          LIMIT 256
        ) page;
      ELSE
        SELECT array_agg(id ORDER BY id), count(*), max(id)
        INTO batch_ids, batch_count, next_id
        FROM (
          SELECT n.id
          FROM public.notification_events n
          WHERE n.channel_id = dm_id AND n.id > notif_cursor_id
          ORDER BY n.id ASC
          LIMIT 256
        ) page;
      END IF;
      EXIT WHEN COALESCE(batch_count, 0) = 0;

      PERFORM 1 FROM public.notification_events WHERE id = ANY(batch_ids) ORDER BY id FOR UPDATE;
      UPDATE public.notification_events n SET channel_id = edm_id
      WHERE n.id = ANY(batch_ids) AND n.channel_id = dm_id
        AND (n.message_id IS NULL
             OR EXISTS (SELECT 1 FROM public.messages m WHERE m.id = n.message_id AND m.channel_id = edm_id));

      notif_cursor_id := next_id;
      COMMIT;
      EXIT WHEN batch_count < 256;
    END LOOP;

    -- Phase 1E: 万一 notification_events に対応行のない notifications が残っていれば移動する
    LOOP
      SET LOCAL lock_timeout = '2s';
      SELECT array_agg(id ORDER BY id), count(*)
      INTO batch_ids, batch_count
      FROM (
        SELECT n.id FROM public.notifications n
        WHERE n.channel_id = dm_id
          AND EXISTS (SELECT 1 FROM public.messages m WHERE m.id = n.message_id AND m.channel_id = edm_id)
        LIMIT 256
      ) page;
      EXIT WHEN COALESCE(batch_count, 0) = 0;

      PERFORM 1 FROM public.notifications WHERE id = ANY(batch_ids) ORDER BY id FOR UPDATE;
      UPDATE public.notifications SET channel_id = edm_id
      WHERE id = ANY(batch_ids) AND channel_id = dm_id;
      GET DIAGNOSTICS updated_count = ROW_COUNT;
      COMMIT;
      EXIT WHEN batch_count < 256 OR updated_count = 0;
    END LOOP;

    -- Phase 2: ペア単位の原子的完了トランザクション。
    -- ロック順は既存コード（dms.rs / e2ee_convert.rs / channel_pins.rs）に揃える:
    -- 1) users FOR NO KEY UPDATE + pg_advisory_xact_lock(1, hashtext(uid))（uid 昇順）
    -- 2) user_channel_pin_states FOR UPDATE（uid 昇順）
    -- 3) channels FOR UPDATE（id 昇順）
    SET LOCAL lock_timeout = '2s';
    SET LOCAL zoo.dm_merge_migration = 'on';

    SELECT COALESCE(array_agg(DISTINCT raw_uid ORDER BY raw_uid), ARRAY[]::text[])
    INTO participants
    FROM (
      SELECT split_part(dm_name, ':', 2) AS raw_uid
      UNION
      SELECT split_part(dm_name, ':', 3) AS raw_uid
      UNION
      SELECT user_id AS raw_uid FROM public.channel_user WHERE channel_id IN (dm_id, edm_id)
    ) s
    WHERE raw_uid <> '' AND EXISTS (SELECT 1 FROM public.users u WHERE u.id = s.raw_uid);

    IF cardinality(participants) > 0 THEN
      PERFORM 1 FROM public.users WHERE id = ANY(participants) ORDER BY id FOR NO KEY UPDATE;
      FOREACH uid IN ARRAY participants LOOP
        PERFORM pg_advisory_xact_lock(1, hashtext(uid));
      END LOOP;
    END IF;

    SELECT COALESCE(array_agg(DISTINCT raw_uid ORDER BY raw_uid), ARRAY[]::text[])
    INTO pin_users
    FROM (
      SELECT unnest(participants) AS raw_uid
      UNION
      SELECT user_id AS raw_uid FROM public.user_pinned_channels WHERE channel_id = dm_id
    ) s
    WHERE raw_uid <> '' AND EXISTS (SELECT 1 FROM public.users u WHERE u.id = s.raw_uid);

    IF cardinality(pin_users) > 0 THEN
      INSERT INTO public.user_channel_pin_states (user_id, version)
      SELECT raw_uid, 0 FROM unnest(pin_users) AS raw_uid ORDER BY raw_uid
      ON CONFLICT (user_id) DO NOTHING;
      PERFORM 1 FROM public.user_channel_pin_states
      WHERE user_id = ANY(pin_users) ORDER BY user_id FOR UPDATE;
    END IF;

    PERFORM 1 FROM public.channels WHERE id IN (dm_id, edm_id) ORDER BY id FOR UPDATE;

    SELECT EXISTS (
      SELECT 1 FROM public.channels d
      JOIN public.channels e ON e.channel_name = 'e' || d.channel_name
      WHERE d.id = dm_id AND e.id = edm_id
        AND d.is_dm AND NOT d.encrypted AND d.deleted_at IS NULL
        AND e.is_dm AND e.encrypted AND e.deleted_at IS NULL
    ) INTO still_active;

    IF NOT still_active THEN
      COMMIT;
      CONTINUE;
    END IF;

    -- Phase 0 で未読があった参加者の境界を再適用し、Phase 1 中の並行 mark_read で
    -- 移動した未読メッセージが黙って既読化されるのを防ぐ（未読保持を優先）。
    IF phase0_unread <> '{}'::jsonb THEN
      FOREACH uid IN ARRAY participants LOOP
        IF phase0_unread ? uid THEN
          IF phase0_unread->uid = 'null'::jsonb THEN
            DELETE FROM public.channel_read_states
            WHERE user_id = uid AND channel_id = edm_id;
          ELSE
            saved_dm_r := (phase0_unread->>uid)::timestamp(3);
            UPDATE public.channel_read_states
            SET last_read_at = LEAST(last_read_at, saved_dm_r)
            WHERE user_id = uid AND channel_id = edm_id AND last_read_at > saved_dm_r;
          END IF;
        END IF;
      END LOOP;
    END IF;

    -- Phase 1 の間に並行書き込みされた端数があれば、既読状態を反映してからドレインする。
    IF EXISTS (SELECT 1 FROM public.messages WHERE channel_id = dm_id LIMIT 1) THEN
      FOREACH uid IN ARRAY participants LOOP
        SELECT last_read_at INTO dm_r
        FROM public.channel_read_states WHERE user_id = uid AND channel_id = dm_id;
        SELECT last_read_at INTO edm_r
        FROM public.channel_read_states WHERE user_id = uid AND channel_id = edm_id;

        SELECT EXISTS (
          SELECT 1 FROM public.channel_message_authors a
          WHERE a.channel_id = dm_id AND a.user_id <> uid
            AND a.latest_at > COALESCE(dm_r, '-infinity'::timestamp)
        ) INTO dm_has_unread;

        IF dm_has_unread THEN
          IF dm_r IS NULL THEN
            DELETE FROM public.channel_read_states
            WHERE user_id = uid AND channel_id = edm_id;
          ELSIF edm_r IS NOT NULL THEN
            UPDATE public.channel_read_states
            SET last_read_at = LEAST(last_read_at, dm_r)
            WHERE user_id = uid AND channel_id = edm_id AND last_read_at > dm_r;
          END IF;
        END IF;
      END LOOP;

      PERFORM 1 FROM public.messages WHERE channel_id = dm_id ORDER BY id FOR UPDATE;
      UPDATE public.messages SET channel_id = edm_id WHERE channel_id = dm_id;
    END IF;

    IF EXISTS (SELECT 1 FROM public.attachments WHERE channel_id = dm_id AND message_id IS NOT NULL LIMIT 1) THEN
      PERFORM 1 FROM public.attachments WHERE channel_id = dm_id AND message_id IS NOT NULL ORDER BY message_id, id FOR UPDATE;
      UPDATE public.attachments SET channel_id = edm_id
      WHERE channel_id = dm_id AND message_id IS NOT NULL;
    END IF;

    -- 未紐付けの平文添付は暗号化チャンネルに持ち込めないため削除する（#367 と同じ方針）。
    DELETE FROM public.attachments WHERE channel_id = dm_id AND message_id IS NULL;

    IF EXISTS (SELECT 1 FROM public.notification_events WHERE channel_id = dm_id LIMIT 1) THEN
      PERFORM 1 FROM public.notification_events WHERE channel_id = dm_id ORDER BY id FOR UPDATE;
      UPDATE public.notification_events SET channel_id = edm_id WHERE channel_id = dm_id;
    END IF;

    IF EXISTS (SELECT 1 FROM public.notifications WHERE channel_id = dm_id LIMIT 1) THEN
      PERFORM 1 FROM public.notifications WHERE channel_id = dm_id ORDER BY id FOR UPDATE;
      UPDATE public.notifications SET channel_id = edm_id WHERE channel_id = dm_id;
    END IF;

    -- ピン留めメッセージ・ファイル
    INSERT INTO public.channel_pins (channel_id, item_type, item_id, created_by, created_at)
    SELECT edm_id, item_type, item_id, created_by, created_at
    FROM public.channel_pins
    WHERE channel_id = dm_id
    ON CONFLICT (channel_id, item_type, item_id) DO NOTHING;
    DELETE FROM public.channel_pins WHERE channel_id = dm_id;

    -- 保存済みアイテム（参加者の PK 先頭列 user_id で絞り込む）
    IF cardinality(participants) > 0 THEN
      UPDATE public.saved_items
      SET channel_id = edm_id
      WHERE user_id = ANY(participants)
        AND item_type IN ('message', 'file')
        AND channel_id = dm_id;

      INSERT INTO public.saved_items (user_id, item_type, item_id, channel_id, created_at)
      SELECT user_id, 'channel', edm_id, edm_id, created_at
      FROM public.saved_items
      WHERE user_id = ANY(participants)
        AND item_type = 'channel'
        AND item_id = dm_id
      ON CONFLICT (user_id, item_type, item_id) DO NOTHING;

      DELETE FROM public.saved_items
      WHERE user_id = ANY(participants)
        AND item_type = 'channel'
        AND item_id = dm_id;
    END IF;

    -- ピン留めチャンネル（位置と version を維持する）
    SELECT COALESCE(array_agg(DISTINCT user_id ORDER BY user_id), ARRAY[]::text[])
    INTO affected_pin_users
    FROM public.user_pinned_channels
    WHERE channel_id = dm_id;

    IF cardinality(affected_pin_users) > 0 THEN
      now_utc := (now() AT TIME ZONE 'UTC')::timestamp(3);

      UPDATE public.user_pinned_channels p
      SET channel_id = edm_id, updated_at = now_utc
      WHERE p.channel_id = dm_id
        AND p.user_id = ANY(affected_pin_users)
        AND NOT EXISTS (
          SELECT 1 FROM public.user_pinned_channels e
          WHERE e.user_id = p.user_id AND e.channel_id = edm_id
        );

      DELETE FROM public.user_pinned_channels
      WHERE channel_id = dm_id;

      WITH ordered AS (
        SELECT user_id, channel_id,
               row_number() OVER (PARTITION BY user_id ORDER BY position, channel_id) - 1 AS new_position
        FROM public.user_pinned_channels
        WHERE user_id = ANY(affected_pin_users)
      )
      UPDATE public.user_pinned_channels p
      SET position = ordered.new_position, updated_at = now_utc
      FROM ordered
      WHERE p.user_id = ordered.user_id AND p.channel_id = ordered.channel_id
        AND p.position <> ordered.new_position;

      UPDATE public.user_channel_pin_states
      SET version = version + 1, updated_at = now_utc
      WHERE user_id = ANY(affected_pin_users);
    END IF;

    -- メンバー統合（dm に参加中で edm に不在の非 Bot ユーザーを追加し、membership_epoch を進める）
    now_utc := (now() AT TIME ZONE 'UTC')::timestamp(3);

    WITH added AS (
      INSERT INTO public.channel_user (user_id, channel_id, joined_at, notification_level)
      SELECT cu.user_id, edm_id, cu.joined_at, COALESCE(ns.notification_level, cu.notification_level)
      FROM public.channel_user cu
      JOIN public.users u ON u.id = cu.user_id
      LEFT JOIN public.user_channel_notification_settings ns
        ON ns.user_id = cu.user_id AND ns.channel_id = cu.channel_id
      WHERE cu.channel_id = dm_id AND NOT u.is_bot
        AND NOT EXISTS (
          SELECT 1 FROM public.channel_user existing
          WHERE existing.user_id = cu.user_id AND existing.channel_id = edm_id
        )
      ON CONFLICT (user_id, channel_id) DO NOTHING
      RETURNING user_id
    )
    SELECT count(*) INTO added_members FROM added;

    IF added_members > 0 THEN
      DELETE FROM public.channel_leave
      WHERE channel_id = edm_id
        AND user_id IN (SELECT user_id FROM public.channel_user WHERE channel_id = edm_id);

      UPDATE public.channels
      SET membership_epoch = membership_epoch + 1, updated_at = now_utc
      WHERE id = edm_id;
    END IF;

    -- 会話の開閉状態
    IF cardinality(participants) > 0 THEN
      INSERT INTO public.conversation_views (user_id, channel_id, is_open)
      SELECT user_id, edm_id, is_open
      FROM public.conversation_views
      WHERE user_id = ANY(participants) AND channel_id = dm_id
      ON CONFLICT (user_id, channel_id) DO UPDATE
        SET is_open = public.conversation_views.is_open OR EXCLUDED.is_open;

      DELETE FROM public.conversation_views
      WHERE user_id = ANY(participants) AND channel_id = dm_id;

      DELETE FROM public.channel_leave
      WHERE user_id = ANY(participants) AND channel_id = dm_id;

      DELETE FROM public.channel_read_states
      WHERE user_id = ANY(participants) AND channel_id = dm_id;
    END IF;

    -- 平文 dm: のメンバー・一時状態を掃除し、論理削除して UI・Shape・API・検索から完全に外す。
    DELETE FROM public.channel_user WHERE channel_id = dm_id;
    DELETE FROM public.user_channel_notification_settings WHERE channel_id = dm_id;
    DELETE FROM public.typing_presence WHERE channel_id = dm_id;
    DELETE FROM public.call_presence WHERE channel_id = dm_id;
    DELETE FROM public.call_invites WHERE channel_id = dm_id AND status = 'pending';
    DELETE FROM public.call_rooms WHERE channel_id = dm_id;
    DELETE FROM public.channel_message_authors WHERE channel_id = dm_id;

    UPDATE public.channels
    SET deleted_at = now_utc, updated_at = now_utc
    WHERE id = dm_id;

    COMMIT;
  END LOOP;
END
$$;
