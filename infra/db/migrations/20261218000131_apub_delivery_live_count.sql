-- Stabilize the existing projection while initializing the counter of live rows.
LOCK TABLE apub_deliveries IN SHARE ROW EXCLUSIVE MODE;
ALTER TABLE apub_delivery_heads ADD COLUMN pending_count bigint NOT NULL DEFAULT 0 CHECK (pending_count>=0);
ALTER TABLE apub_delivery_head_changes ADD COLUMN pending_delta bigint NOT NULL DEFAULT 0, ADD COLUMN first_added bigint;

UPDATE apub_delivery_heads head SET pending_count=queue.total
FROM (
  SELECT user_id,actor_id,count(*) AS total
  FROM apub_deliveries
  WHERE delivered_at IS NULL AND NOT failed
  GROUP BY user_id,actor_id
) queue WHERE (head.user_id,head.actor_id)=(queue.user_id,queue.actor_id);

CREATE FUNCTION refresh_apub_delivery_head(owner_id text, recipient_id text, first_candidate bigint) RETURNS void
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE head record;
BEGIN
  -- The flush holds the recipient row lock before taking this snapshot.
  SELECT d.id, d.sequence, GREATEST(d.next_attempt_at, d.lease_until) AS ready_at
  INTO head
  FROM public.apub_deliveries d
  WHERE d.delivered_at IS NULL AND NOT d.failed
    AND (d.user_id,d.actor_id,d.sequence) >= (owner_id,recipient_id,first_candidate)
    AND (d.user_id,d.actor_id,d.sequence) <= (owner_id,recipient_id,'9223372036854775807'::bigint)
  ORDER BY d.user_id,d.actor_id,d.sequence LIMIT 1;

  IF FOUND THEN
    UPDATE public.apub_delivery_heads
    SET delivery_id=head.id, sequence=head.sequence, ready_at=head.ready_at
    WHERE user_id=owner_id AND actor_id=recipient_id
      AND (delivery_id,sequence,ready_at) IS DISTINCT FROM (head.id,head.sequence,head.ready_at);
  ELSE
    RAISE EXCEPTION 'pending delivery count has no corresponding head';
  END IF;
END $$;
REVOKE EXECUTE ON FUNCTION refresh_apub_delivery_head(text,text,bigint) FROM PUBLIC;

CREATE OR REPLACE FUNCTION stage_apub_delivery_head() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  old_owner text;
  old_recipient text;
  old_sequence bigint;
  new_owner text;
  new_recipient text;
  new_sequence bigint;
  writer_id xid8;
BEGIN
  IF TG_OP <> 'INSERT' AND OLD.delivered_at IS NULL AND NOT OLD.failed THEN
    old_owner := OLD.user_id;
    old_recipient := OLD.actor_id;
    old_sequence := OLD.sequence;
  END IF;
  IF TG_OP <> 'DELETE' AND NEW.delivered_at IS NULL AND NOT NEW.failed THEN
    new_owner := NEW.user_id;
    new_recipient := NEW.actor_id;
    new_sequence := NEW.sequence;
  END IF;
  IF old_owner IS NULL AND new_owner IS NULL THEN
    RETURN NULL;
  END IF;

  writer_id := pg_current_xact_id();
  INSERT INTO public.apub_delivery_head_changes AS staged(
    writer,flush,user_id,actor_id,first_sequence,pending_delta,first_added)
  SELECT writer_id,false,owner_id,recipient_id,min(sequence),sum(delta),
         min(sequence) FILTER (WHERE delta=1)
  FROM (VALUES (old_owner,old_recipient,old_sequence,-1),(new_owner,new_recipient,new_sequence,1))
       keys(owner_id,recipient_id,sequence,delta)
  WHERE owner_id IS NOT NULL
  GROUP BY owner_id,recipient_id
  ON CONFLICT (writer,flush,user_id,actor_id) DO UPDATE
  SET first_sequence=LEAST(staged.first_sequence,EXCLUDED.first_sequence),
      pending_delta=staged.pending_delta+EXCLUDED.pending_delta,
      first_added=LEAST(staged.first_added,EXCLUDED.first_added);
  IF FOUND THEN
    INSERT INTO public.apub_delivery_head_changes(writer,flush,user_id,actor_id,first_sequence)
    VALUES (writer_id,true,'','',0) ON CONFLICT DO NOTHING;
  END IF;
  RETURN NULL;
END $$;
REVOKE EXECUTE ON FUNCTION stage_apub_delivery_head() FROM PUBLIC;
CREATE OR REPLACE FUNCTION flush_apub_delivery_heads() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE recipient record;
BEGIN
  -- Lock in the same order for every writer. PostgreSQL locks each
  -- conflicting row before checking the filter, without rewriting it.
  INSERT INTO public.apub_delivery_heads AS current_head(user_id,actor_id)
  SELECT user_id,actor_id FROM public.apub_delivery_head_changes
  WHERE writer=NEW.writer AND NOT flush ORDER BY user_id,actor_id
  ON CONFLICT (user_id,actor_id) DO UPDATE SET sequence=current_head.sequence WHERE false;

  FOR recipient IN
    SELECT changed.user_id,changed.actor_id,changed.first_sequence,changed.first_added,
           head.sequence,
           head.pending_count+changed.pending_delta AS remaining,
           changed.pending_delta
    FROM public.apub_delivery_head_changes changed
    CROSS JOIN LATERAL (
      SELECT sequence,pending_count FROM public.apub_delivery_heads
      WHERE user_id=changed.user_id AND actor_id=changed.actor_id LIMIT 1
    ) head
    WHERE changed.writer=NEW.writer AND NOT changed.flush
  LOOP
    IF recipient.remaining=0 THEN
      DELETE FROM public.apub_delivery_heads
      WHERE user_id=recipient.user_id AND actor_id=recipient.actor_id;
    ELSE
      IF recipient.pending_delta<>0 THEN
        UPDATE public.apub_delivery_heads SET pending_count=recipient.remaining
        WHERE user_id=recipient.user_id AND actor_id=recipient.actor_id;
      END IF;
      IF recipient.sequence IS NULL OR recipient.sequence>=recipient.first_sequence THEN
        PERFORM public.refresh_apub_delivery_head(recipient.user_id,recipient.actor_id,
          LEAST(recipient.sequence,recipient.first_added));
      END IF;
    END IF;
  END LOOP;
  DELETE FROM public.apub_delivery_head_changes WHERE writer=NEW.writer;
  RETURN NULL;
END $$;
REVOKE EXECUTE ON FUNCTION flush_apub_delivery_heads() FROM PUBLIC;
DROP FUNCTION refresh_apub_delivery_head(text,text);
