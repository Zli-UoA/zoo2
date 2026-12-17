-- atlas:txmode none

-- 暗号化への切り替え（POST /api/channels/{id}/encrypt、POST /api/dms）時に、未紐付けの平文添付
-- （WHERE channel_id = $1 AND message_id IS NULL）を削除する。既存の idx_attachments_channel_id と
-- idx_attachments_message_id は別々の索引のため、添付履歴が多い DM で削除対象が 0 件でも全添付を
-- 走査する恐れがある。未紐付け行だけの部分索引を張り、変換時の走査量を未紐付け件数 O(u) に抑える。
-- 書き込み・読み取りを止めないよう CONCURRENTLY で作成する。中断して INVALID 索引が残った場合は、
-- 通常構築へフォールバックせずトランザクション外で DROP INDEX CONCURRENTLY IF EXISTS
-- idx_attachments_channel_unattached を実行してから Atlas を再実行する（infra/README.md の手順と同様）。
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_attachments_channel_unattached ON attachments (channel_id) WHERE message_id IS NULL;
