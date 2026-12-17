-- atlas:txmode none

CREATE INDEX CONCURRENTLY app_deliveries_expiry_cursor ON app_deliveries(expires_at,id)
 WHERE acked_at IS NULL AND available_at<'infinity'::timestamptz;
