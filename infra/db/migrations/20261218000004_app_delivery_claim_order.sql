-- atlas:txmode none

-- claim_filtered は未 ACK を終了通知優先・作成時刻・ID 順で読み、取得できた時点で止める。
-- 元の投稿が消えて回収済みの行は、手動再送で available_at が戻るまで索引から外す。
-- 中断時は SELECT indisvalid FROM pg_index WHERE indexrelid=to_regclass('app_deliveries_claim_order'); で確認する。
-- false ならトランザクション外で DROP INDEX CONCURRENTLY app_deliveries_claim_order; を実行して再適用する。
CREATE INDEX CONCURRENTLY app_deliveries_claim_order ON app_deliveries
 (installation_id,(CASE WHEN event_type='app.uninstalled' THEN 0 ELSE 1 END),created_at,id)
 WHERE acked_at IS NULL AND available_at<'infinity'::timestamptz;
