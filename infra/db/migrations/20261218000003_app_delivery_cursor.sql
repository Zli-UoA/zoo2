-- atlas:txmode none

-- 中断時は SELECT indisvalid FROM pg_index WHERE indexrelid=to_regclass('app_deliveries_expiry_cursor'); で確認する。
-- false ならトランザクション外で DROP INDEX CONCURRENTLY app_deliveries_expiry_cursor; を実行して再適用する。
CREATE INDEX CONCURRENTLY app_deliveries_expiry_cursor ON app_deliveries(expires_at,id)
 WHERE acked_at IS NULL AND available_at<'infinity'::timestamptz;
