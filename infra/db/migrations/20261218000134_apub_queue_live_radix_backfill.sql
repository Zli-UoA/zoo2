-- atlas:txmode none

-- Keyset batches keep writer locks short. Subsequent writes use the new
-- triggers, so restarting these idempotent passes is safe.
DO $$
DECLARE
  end_sequence bigint;
  first_sequence bigint := '-9223372036854775808'::bigint;
  last_post text;
  next_post text;
  next_sequence bigint;
  pending tid[];
  writer_id xid8;
BEGIN
  SELECT max(sequence) INTO end_sequence FROM apub_deliveries;
  WHILE end_sequence IS NOT NULL AND first_sequence<=end_sequence LOOP
    writer_id := pg_current_xact_id();
    WITH page AS MATERIALIZED (
      SELECT sequence,user_id,actor_id,delivered_at,failed FROM apub_deliveries
      WHERE sequence>=first_sequence AND sequence<=end_sequence ORDER BY sequence LIMIT 512
    ), dirty AS (
      INSERT INTO apub_delivery_head_changes AS staged(writer,flush,user_id,actor_id,first_sequence)
      SELECT writer_id,false,user_id,actor_id,min(sequence)
      FROM page WHERE delivered_at IS NULL AND NOT failed GROUP BY user_id,actor_id
      ON CONFLICT (writer,flush,user_id,actor_id) DO UPDATE
      SET first_sequence=LEAST(staged.first_sequence,EXCLUDED.first_sequence)
    ), slots AS (
      INSERT INTO apub_queue_radix_changes(writer,kind,owner_id,recipient_id,slot,delta,backfill)
      SELECT writer_id,0,user_id,actor_id,int8send(sequence # '-9223372036854775808'::bigint),1,true
      FROM page WHERE delivered_at IS NULL AND NOT failed
    )
    SELECT max(sequence) INTO next_sequence FROM page;
    EXIT WHEN next_sequence IS NULL;
    INSERT INTO apub_delivery_head_changes(writer,flush,user_id,actor_id,first_sequence)
    VALUES (writer_id,true,'','',0) ON CONFLICT DO NOTHING;
    COMMIT;
    EXIT WHEN next_sequence=end_sequence;
    first_sequence := next_sequence + 1;
  END LOOP;

  LOOP
    IF last_post IS NULL THEN
      SELECT max(post_id),array_agg(row_id) FILTER (WHERE schedule_order IS NULL)
      INTO next_post,pending FROM (
        SELECT post_id,ctid AS row_id,schedule_order FROM apub_media_blurhash_queue
        ORDER BY post_id LIMIT 512 FOR UPDATE
      ) page;
    ELSE
      SELECT max(post_id),array_agg(row_id) FILTER (WHERE schedule_order IS NULL)
      INTO next_post,pending FROM (
        SELECT post_id,ctid AS row_id,schedule_order FROM apub_media_blurhash_queue
        WHERE post_id>last_post ORDER BY post_id LIMIT 512 FOR UPDATE
      ) page;
    END IF;
    EXIT WHEN next_post IS NULL;
    UPDATE apub_media_blurhash_queue SET schedule_order=nextval('public.apub_media_schedule_order_seq')
    WHERE ctid=ANY(pending);
    last_post := next_post;
    COMMIT;
  END LOOP;
END $$;
