-- atlas:txmode none

-- Keep the due index out of post-id point mutations while preserving delivery order.
CREATE INDEX CONCURRENTLY apub_media_blurhash_queue_schedule ON apub_media_blurhash_queue(available_at,(post_id || ''));
