-- 既存の分割 1 対 1 DM（dm:{a}:{b} と edm:{a}:{b}）の統合移行で、
-- ALTER TABLE ... DISABLE TRIGGER による ACCESS EXCLUSIVE ロックを取らず、
-- 同一ペアの平文 DM から暗号化 DM への channel_id 変更だけをトランザクションローカル設定で許可する。

CREATE OR REPLACE FUNCTION e2ee_reject_plaintext_messages() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  enc boolean;
  chan_is_dm boolean;
  chan_deleted_at timestamp(3);
BEGIN
  -- encrypted の条件を WHERE に入れると、切り替える前の版で条件に合わない行はロックされず、切り替えを待たない。
  SELECT encrypted, is_dm, deleted_at INTO enc, chan_is_dm, chan_deleted_at
  FROM channels WHERE id = NEW.channel_id FOR KEY SHARE;
  IF TG_OP = 'INSERT' AND COALESCE(chan_is_dm, false) AND chan_deleted_at IS NOT NULL THEN
    RAISE EXCEPTION 'cannot write to a deleted DM channel' USING ERRCODE = '23514';
  END IF;
  IF NOT COALESCE(enc, false) THEN
    RETURN NEW;
  END IF;
  -- 既存の分割 1 対 1 DM（dm:{a}:{b} と edm:{a}:{b}）の統合移行に限り、
  -- 同一ペアの有効な平文 DM から対応する暗号化 DM へ、channel_id 以外の全列を変えずに移す更新だけを認める。
  IF TG_OP = 'UPDATE'
     AND current_setting('zoo.dm_merge_migration', true) = 'on'
     AND OLD.channel_id IS DISTINCT FROM NEW.channel_id
     AND OLD.epoch IS NULL AND OLD.ciphertext IS NULL
     AND (to_jsonb(NEW) - 'channel_id') IS NOT DISTINCT FROM (to_jsonb(OLD) - 'channel_id')
     AND EXISTS (
       SELECT 1 FROM channels d
       JOIN channels e ON e.channel_name = 'e' || d.channel_name
       WHERE d.id = OLD.channel_id AND e.id = NEW.channel_id
         AND d.is_dm AND NOT d.encrypted AND d.deleted_at IS NULL
         AND d.channel_name LIKE 'dm:%' AND d.channel_name NOT LIKE 'dm:group:%'
         AND e.is_dm AND e.encrypted AND e.deleted_at IS NULL
     ) THEN
    RETURN NEW;
  END IF;
  -- 別のチャンネルから移した行は、切り替える前からこのチャンネルにあった行ではないので、例外にしない。
  IF TG_OP = 'UPDATE' AND OLD.channel_id = NEW.channel_id AND OLD.epoch IS NULL AND OLD.ciphertext IS NULL THEN
    IF NEW.ciphertext IS NOT NULL OR NEW.epoch IS NOT NULL
       OR (NEW.content IS DISTINCT FROM OLD.content AND NEW.content <> '')
       OR (NULLIF(NEW.app_attachments, '') IS DISTINCT FROM NULLIF(OLD.app_attachments, '') AND NULLIF(NEW.app_attachments, '') IS NOT NULL)
       OR (NULLIF(NEW.app_blocks, '') IS DISTINCT FROM NULLIF(OLD.app_blocks, '') AND NULLIF(NEW.app_blocks, '') IS NOT NULL)
       OR (NULLIF(NEW.app_unfurls, '') IS DISTINCT FROM NULLIF(OLD.app_unfurls, '') AND NULLIF(NEW.app_unfurls, '') IS NOT NULL)
       OR (NULLIF(NEW.metadata, '') IS DISTINCT FROM NULLIF(OLD.metadata, '') AND NULLIF(NEW.metadata, '') IS NOT NULL)
       OR (NULLIF(NEW.card, '') IS DISTINCT FROM NULLIF(OLD.card, '') AND NULLIF(NEW.card, '') IS NOT NULL)
       OR (NULLIF(NEW.components, '') IS DISTINCT FROM NULLIF(OLD.components, '') AND NULLIF(NEW.components, '') IS NOT NULL)
       OR (NEW.forwarded_message_ids IS DISTINCT FROM OLD.forwarded_message_ids AND NEW.forwarded_message_ids IS NOT NULL)
       OR (NEW.home_post_id IS DISTINCT FROM OLD.home_post_id AND NEW.home_post_id IS NOT NULL)
       OR (NEW.apub AND NOT OLD.apub)
       OR (OLD.deleted_at IS NOT NULL AND NEW.deleted_at IS NULL) THEN
      RAISE EXCEPTION 'messages written before the channel was encrypted cannot be changed to carry new content' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END IF;
  -- 削除済みの行は本文が空になる（messages_clear_deleted_content）。それでも、別のチャンネルから暗号文のない
  -- 行を移してくることは、削除済みかどうかにかかわらず認めない。
  IF NEW.content <> '' OR (NEW.deleted_at IS NULL AND NEW.ciphertext IS NULL)
     OR (TG_OP = 'UPDATE' AND OLD.channel_id IS DISTINCT FROM NEW.channel_id AND NEW.ciphertext IS NULL) THEN
    RAISE EXCEPTION 'messages in an encrypted channel require ciphertext and empty content' USING ERRCODE = '23514';
  END IF;
  IF NULLIF(NEW.app_attachments, '') IS NOT NULL OR NULLIF(NEW.app_blocks, '') IS NOT NULL
     OR NULLIF(NEW.app_unfurls, '') IS NOT NULL OR NULLIF(NEW.metadata, '') IS NOT NULL
     OR NULLIF(NEW.card, '') IS NOT NULL OR NULLIF(NEW.components, '') IS NOT NULL
     OR NEW.forwarded_message_ids IS NOT NULL
     -- Home との同期（sync_home_post）は、削除済みの行を INSERT ... ON CONFLICT で書き戻す。削除済みの行は本文が空なので、
     -- Home との紐付けだけは認める。
     OR (NEW.deleted_at IS NULL AND (NEW.home_post_id IS NOT NULL OR NEW.apub)) THEN
    RAISE EXCEPTION 'messages in an encrypted channel cannot carry plaintext fields' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;

CREATE OR REPLACE FUNCTION e2ee_reject_plaintext_attachments() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  enc boolean;
  chan_is_dm boolean;
  chan_deleted_at timestamp(3);
BEGIN
  SELECT encrypted, is_dm, deleted_at INTO enc, chan_is_dm, chan_deleted_at
  FROM channels WHERE id = NEW.channel_id FOR KEY SHARE;
  IF TG_OP = 'INSERT' AND COALESCE(chan_is_dm, false) AND chan_deleted_at IS NOT NULL THEN
    RAISE EXCEPTION 'cannot write to a deleted DM channel' USING ERRCODE = '23514';
  END IF;
  IF NOT COALESCE(enc, false) THEN
    RETURN NEW;
  END IF;
  -- 既存の分割 1 対 1 DM（dm:{a}:{b} と edm:{a}:{b}）の統合移行に限り、
  -- 紐付け済みかつ移行先チャンネルに親メッセージが移った添付を、channel_id 以外の全列を変えずに移す更新だけを認める。
  IF TG_OP = 'UPDATE'
     AND current_setting('zoo.dm_merge_migration', true) = 'on'
     AND OLD.channel_id IS DISTINCT FROM NEW.channel_id
     AND OLD.message_id IS NOT NULL
     AND (to_jsonb(NEW) - 'channel_id') IS NOT DISTINCT FROM (to_jsonb(OLD) - 'channel_id')
     AND EXISTS (
       SELECT 1 FROM channels d
       JOIN channels e ON e.channel_name = 'e' || d.channel_name
       WHERE d.id = OLD.channel_id AND e.id = NEW.channel_id
         AND d.is_dm AND NOT d.encrypted AND d.deleted_at IS NULL
         AND d.channel_name LIKE 'dm:%' AND d.channel_name NOT LIKE 'dm:group:%'
         AND e.is_dm AND e.encrypted AND e.deleted_at IS NULL
     )
     AND EXISTS (
       SELECT 1 FROM messages m
       WHERE m.id = OLD.message_id AND m.channel_id = NEW.channel_id
     ) THEN
    RETURN NEW;
  END IF;
  IF TG_OP = 'UPDATE'
     AND (OLD.file_name <> 'encrypted.bin' OR OLD.content_type <> 'application/octet-stream'
          OR OLD.width IS NOT NULL OR OLD.height IS NOT NULL OR OLD.blurhash IS NOT NULL
          OR left(OLD.storage_key, length('attachments/' || OLD.channel_id || '/')) <> 'attachments/' || OLD.channel_id || '/') THEN
    IF (NEW.file_name, NEW.content_type, NEW.width, NEW.height, NEW.blurhash, NEW.storage_key, NEW.message_id, NEW.channel_id)
       IS NOT DISTINCT FROM (OLD.file_name, OLD.content_type, OLD.width, OLD.height, OLD.blurhash, OLD.storage_key, OLD.message_id, OLD.channel_id) THEN
      RETURN NEW;
    END IF;
    RAISE EXCEPTION 'attachments uploaded before the channel was encrypted cannot be changed' USING ERRCODE = '23514';
  END IF;
  IF NEW.file_name <> 'encrypted.bin' OR NEW.content_type <> 'application/octet-stream'
     OR NEW.width IS NOT NULL OR NEW.height IS NOT NULL OR NEW.blurhash IS NOT NULL
     OR left(NEW.storage_key, length('attachments/' || NEW.channel_id || '/')) <> 'attachments/' || NEW.channel_id || '/' THEN
    RAISE EXCEPTION 'attachments in an encrypted channel must be encrypted on the client' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;
