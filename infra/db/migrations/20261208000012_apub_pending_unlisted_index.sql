-- atlas:txmode none

CREATE INDEX CONCURRENTLY IF NOT EXISTS apub_pending_unlisted_recheck ON apub_remote_posts(actor_id,origin_unlisted_at,id)
WHERE origin_verified AND deleted_at IS NULL AND audience_hidden
  AND (origin_narrowed_at IS NULL OR origin_narrowed_at<origin_unlisted_at)
  AND (origin_unlisted_at>updated_at AND visibility IN ('public','unlisted')
    OR origin_unlisted_at=updated_at AND visibility='public');
