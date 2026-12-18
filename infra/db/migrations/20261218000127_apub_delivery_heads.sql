-- Transactional projection of the earliest unfinished delivery for each recipient.
-- Flushes lock only projection rows, in recipient-key order.
CREATE TABLE apub_delivery_heads (
  user_id text NOT NULL,
  actor_id text NOT NULL,
  delivery_id text,
  sequence bigint,
  ready_at timestamptz,
  PRIMARY KEY (user_id, actor_id)
);
CREATE INDEX idx_apub_delivery_heads_ready ON apub_delivery_heads(ready_at, sequence);

-- Uncommitted recipient keys and a single deferred flush event per writer.
CREATE TABLE apub_delivery_head_changes (
  writer xid8 NOT NULL,
  flush boolean NOT NULL,
  user_id text NOT NULL,
  actor_id text NOT NULL,
  first_sequence bigint NOT NULL,
  PRIMARY KEY (writer, flush, user_id, actor_id)
);

CREATE FUNCTION refresh_apub_delivery_head(owner_id text, recipient_id text) RETURNS void
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE head record;
BEGIN
  -- The flush holds the recipient row lock before taking this snapshot.
  SELECT d.id, d.sequence, GREATEST(d.next_attempt_at, d.lease_until) AS ready_at
  INTO head
  FROM public.apub_deliveries d
  WHERE d.delivered_at IS NULL AND NOT d.failed
    AND (d.user_id,d.actor_id,d.sequence) >= (owner_id,recipient_id,'-9223372036854775808'::bigint)
    AND (d.user_id,d.actor_id,d.sequence) <= (owner_id,recipient_id,'9223372036854775807'::bigint)
  ORDER BY d.user_id,d.actor_id,d.sequence LIMIT 1;

  IF FOUND THEN
    UPDATE public.apub_delivery_heads
    SET delivery_id=head.id, sequence=head.sequence, ready_at=head.ready_at
    WHERE user_id=owner_id AND actor_id=recipient_id
      AND (delivery_id,sequence,ready_at) IS DISTINCT FROM (head.id,head.sequence,head.ready_at);
  ELSE
    DELETE FROM public.apub_delivery_heads WHERE user_id=owner_id AND actor_id=recipient_id;
  END IF;
END $$;
REVOKE EXECUTE ON FUNCTION refresh_apub_delivery_head(text,text) FROM PUBLIC;

CREATE FUNCTION stage_apub_delivery_head() RETURNS trigger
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
  INSERT INTO public.apub_delivery_head_changes AS staged(writer,flush,user_id,actor_id,first_sequence)
  SELECT writer_id,false,owner_id,recipient_id,min(sequence)
  FROM (VALUES (old_owner,old_recipient,old_sequence),(new_owner,new_recipient,new_sequence))
       keys(owner_id,recipient_id,sequence)
  WHERE owner_id IS NOT NULL
  GROUP BY owner_id,recipient_id
  ON CONFLICT (writer,flush,user_id,actor_id) DO UPDATE
  SET first_sequence=EXCLUDED.first_sequence WHERE staged.first_sequence>EXCLUDED.first_sequence;
  IF FOUND THEN
    INSERT INTO public.apub_delivery_head_changes(writer,flush,user_id,actor_id,first_sequence)
    VALUES (writer_id,true,'','',0) ON CONFLICT DO NOTHING;
  END IF;
  RETURN NULL;
END $$;
REVOKE EXECUTE ON FUNCTION stage_apub_delivery_head() FROM PUBLIC;
CREATE TRIGGER apub_delivery_heads_stage
  AFTER INSERT OR UPDATE OF delivered_at,failed,next_attempt_at,lease_until,user_id,actor_id,sequence,id OR DELETE
  ON apub_deliveries FOR EACH ROW EXECUTE FUNCTION stage_apub_delivery_head();

CREATE FUNCTION flush_apub_delivery_heads() RETURNS trigger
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
    SELECT changed.user_id,changed.actor_id
    FROM public.apub_delivery_head_changes changed
    CROSS JOIN LATERAL (
      SELECT sequence FROM public.apub_delivery_heads
      WHERE user_id=changed.user_id AND actor_id=changed.actor_id LIMIT 1
    ) head
    WHERE changed.writer=NEW.writer AND NOT changed.flush
      AND (head.sequence IS NULL OR head.sequence>=changed.first_sequence)
  LOOP
    PERFORM public.refresh_apub_delivery_head(recipient.user_id,recipient.actor_id);
  END LOOP;
  DELETE FROM public.apub_delivery_head_changes WHERE writer=NEW.writer;
  RETURN NULL;
END $$;
REVOKE EXECUTE ON FUNCTION flush_apub_delivery_heads() FROM PUBLIC;
CREATE CONSTRAINT TRIGGER apub_delivery_heads_sync
  AFTER INSERT ON apub_delivery_head_changes DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW WHEN (NEW.flush) EXECUTE FUNCTION flush_apub_delivery_heads();

CREATE FUNCTION truncate_apub_delivery_heads() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  TRUNCATE public.apub_delivery_heads;
  RETURN NULL;
END $$;
REVOKE EXECUTE ON FUNCTION truncate_apub_delivery_heads() FROM PUBLIC;
CREATE TRIGGER apub_delivery_heads_truncate AFTER TRUNCATE ON apub_deliveries
  FOR EACH STATEMENT EXECUTE FUNCTION truncate_apub_delivery_heads();
