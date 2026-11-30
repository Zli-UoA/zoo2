-- atlas:txmode none

CREATE INDEX CONCURRENTLY IF NOT EXISTS apub_remote_public_profile_order_visible ON apub_remote_posts(actor_id,published DESC,id DESC)
  WHERE origin_verified AND visibility='public' AND deleted_at IS NULL AND NOT audience_hidden;
DROP INDEX CONCURRENTLY IF EXISTS apub_remote_public_profile_order;
