-- atlas:txmode none

-- Create index "idx_apub_delivery_pending_sequence" to table: "apub_deliveries"
CREATE INDEX CONCURRENTLY "idx_apub_delivery_pending_sequence" ON "apub_deliveries" ("sequence") WHERE ((delivered_at IS NULL) AND (NOT failed));
-- Create index "idx_apub_delivery_recipient_sequence" to table: "apub_deliveries"
CREATE INDEX CONCURRENTLY "idx_apub_delivery_recipient_sequence" ON "apub_deliveries" ("user_id", "actor_id", "sequence") WHERE ((delivered_at IS NULL) AND (NOT failed));
