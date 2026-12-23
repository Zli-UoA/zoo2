-- atlas:txmode none

CREATE INDEX CONCURRENTLY "idx_slack_expired_files" ON "slack_files" ("lease_until")
  WHERE status='pending' AND lease_token IS NOT NULL AND NOT cleanup_started;
