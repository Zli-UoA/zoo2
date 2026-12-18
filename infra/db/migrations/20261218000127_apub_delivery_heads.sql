-- Transactional projection of the earliest unfinished delivery for each recipient.
-- No FK: the deferred writer must never lock a delivery or a parent row.
-- Create "apub_delivery_heads" table
CREATE TABLE "apub_delivery_heads" (
  "user_id" text NOT NULL,
  "actor_id" text NOT NULL,
  "delivery_id" text NOT NULL,
  "sequence" bigint NOT NULL,
  "ready_at" timestamptz NOT NULL,
  PRIMARY KEY ("user_id", "actor_id")
);
-- Create index "idx_apub_delivery_heads_ready" to table: "apub_delivery_heads"
CREATE INDEX "idx_apub_delivery_heads_ready" ON "apub_delivery_heads" ("ready_at", "sequence");

CREATE FUNCTION refresh_apub_delivery_head(owner_id text, recipient_id text) RETURNS void
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE head record;
BEGIN
  SELECT d.id, d.sequence, GREATEST(d.next_attempt_at, d.lease_until) AS ready_at
  INTO head
  FROM public.apub_deliveries d
  WHERE d.delivered_at IS NULL AND NOT d.failed
    AND (d.user_id,d.actor_id,d.sequence) >= (owner_id,recipient_id,'-9223372036854775808'::bigint)
    AND (d.user_id,d.actor_id,d.sequence) <= (owner_id,recipient_id,'9223372036854775807'::bigint)
  ORDER BY d.user_id,d.actor_id,d.sequence LIMIT 1;

  IF FOUND THEN
    INSERT INTO public.apub_delivery_heads AS current_head(user_id,actor_id,delivery_id,sequence,ready_at)
    VALUES (owner_id,recipient_id,head.id,head.sequence,head.ready_at)
    ON CONFLICT (user_id,actor_id) DO UPDATE
      SET delivery_id=EXCLUDED.delivery_id, sequence=EXCLUDED.sequence, ready_at=EXCLUDED.ready_at
      WHERE (current_head.delivery_id,current_head.sequence,current_head.ready_at)
        IS DISTINCT FROM (EXCLUDED.delivery_id,EXCLUDED.sequence,EXCLUDED.ready_at);
  ELSE
    DELETE FROM public.apub_delivery_heads WHERE user_id=owner_id AND actor_id=recipient_id;
  END IF;
END $$;
REVOKE EXECUTE ON FUNCTION refresh_apub_delivery_head(text,text) FROM PUBLIC;

CREATE FUNCTION sync_apub_delivery_head() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE projected_sequence bigint;
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD.delivered_at IS NOT NULL OR OLD.failed THEN
      RETURN NULL;
    END IF;
  ELSIF TG_OP = 'INSERT' THEN
    IF NEW.delivered_at IS NOT NULL OR NEW.failed THEN
      RETURN NULL;
    END IF;
  ELSIF (OLD.delivered_at IS NOT NULL OR OLD.failed)
    AND (NEW.delivered_at IS NOT NULL OR NEW.failed) THEN
    RETURN NULL;
  END IF;

  -- At commit, serialize refreshes across old and new writers. Refresh only
  -- reads the deliveries, including this transaction's final changes.
  PERFORM pg_advisory_xact_lock(20882, 0);
  IF TG_OP <> 'INSERT' THEN
    SELECT sequence INTO projected_sequence
    FROM public.apub_delivery_heads WHERE user_id=OLD.user_id AND actor_id=OLD.actor_id;
    IF projected_sequence=OLD.sequence THEN
      PERFORM public.refresh_apub_delivery_head(OLD.user_id,OLD.actor_id);
    END IF;
  END IF;
  IF TG_OP <> 'DELETE' AND NEW.delivered_at IS NULL AND NOT NEW.failed THEN
    SELECT sequence INTO projected_sequence
    FROM public.apub_delivery_heads WHERE user_id=NEW.user_id AND actor_id=NEW.actor_id;
    IF projected_sequence IS NULL OR NEW.sequence<projected_sequence THEN
      PERFORM public.refresh_apub_delivery_head(NEW.user_id,NEW.actor_id);
    END IF;
  END IF;
  RETURN NULL;
END $$;
REVOKE EXECUTE ON FUNCTION sync_apub_delivery_head() FROM PUBLIC;
CREATE CONSTRAINT TRIGGER apub_delivery_heads_sync
  AFTER INSERT OR UPDATE OF delivered_at,failed,next_attempt_at,lease_until,user_id,actor_id,sequence,id OR DELETE
  ON apub_deliveries DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION sync_apub_delivery_head();

CREATE FUNCTION truncate_apub_delivery_heads() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  TRUNCATE public.apub_delivery_heads;
  RETURN NULL;
END $$;
REVOKE EXECUTE ON FUNCTION truncate_apub_delivery_heads() FROM PUBLIC;
CREATE TRIGGER apub_delivery_heads_truncate AFTER TRUNCATE ON apub_deliveries
  FOR EACH STATEMENT EXECUTE FUNCTION truncate_apub_delivery_heads();
