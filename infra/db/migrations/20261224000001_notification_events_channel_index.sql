-- atlas:txmode none

-- 既存分割 DM (dm:/edm:) の統合移行で notification_events を channel_id 単位・keyset バッチで
-- 更新できるよう、channel_id 非 NULL 行だけの部分索引をオンラインで張る。
-- Atlas は txmode none で文ごとに進捗を記録するため、中断して INVALID 索引が残った場合は
-- DROP INDEX CONCURRENTLY IF EXISTS 後に再適用できる。
DROP INDEX CONCURRENTLY IF EXISTS idx_notification_events_channel_id;
CREATE INDEX CONCURRENTLY idx_notification_events_channel_id
  ON notification_events (channel_id, id)
  WHERE channel_id IS NOT NULL;
