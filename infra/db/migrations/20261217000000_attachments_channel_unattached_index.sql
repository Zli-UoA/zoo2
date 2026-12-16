-- atlas:txmode none

-- 暗号化への切り替え（POST /api/channels/{id}/encrypt、POST /api/dms）時に、未紐付けの平文添付
-- （WHERE channel_id = $1 AND message_id IS NULL）を削除する。既存の idx_attachments_channel_id と
-- idx_attachments_message_id は別々の索引のため、添付履歴が多い DM で削除対象が 0 件でも全添付を
-- 走査する恐れがある。未紐付け行だけの部分索引を張り、変換時の走査量を未紐付け件数 O(u) に抑える。
-- 書き込みを止めないよう CONCURRENTLY で作成し、中断時の INVALID 索引も再実行で自動復旧する。
DO $$
BEGIN
 IF EXISTS(SELECT 1 FROM pg_index WHERE indexrelid=to_regclass('idx_attachments_channel_unattached') AND NOT (indisvalid AND indisready)) THEN
  PERFORM set_config('lock_timeout','10s',true);
  DROP INDEX idx_attachments_channel_unattached;
 END IF;
END $$;
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_attachments_channel_unattached ON attachments (channel_id) WHERE message_id IS NULL;
DO $$
BEGIN
 IF NOT EXISTS(SELECT 1 FROM pg_index WHERE indexrelid=to_regclass('idx_attachments_channel_unattached') AND indisvalid AND indisready) THEN
  PERFORM set_config('lock_timeout','10s',true);
  DROP INDEX IF EXISTS idx_attachments_channel_unattached;
  CREATE INDEX idx_attachments_channel_unattached ON attachments (channel_id) WHERE message_id IS NULL;
  IF NOT EXISTS(SELECT 1 FROM pg_index WHERE indexrelid=to_regclass('idx_attachments_channel_unattached') AND indisvalid AND indisready) THEN
   RAISE EXCEPTION 'index idx_attachments_channel_unattached is still missing or invalid after rebuilding it';
  END IF;
 END IF;
END $$;
