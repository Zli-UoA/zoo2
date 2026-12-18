-- atlas:txmode none

CREATE UNIQUE INDEX CONCURRENTLY apub_media_blurhash_schedule_order ON apub_media_blurhash_queue(schedule_order)
  WHERE schedule_order IS NOT NULL;
