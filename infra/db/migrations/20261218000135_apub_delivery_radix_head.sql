CREATE OR REPLACE FUNCTION refresh_apub_delivery_head(owner_id text, recipient_id text) RETURNS void
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE head record;
BEGIN
  -- The flush holds the recipient row lock before taking this snapshot.
  SELECT d.id, d.sequence, GREATEST(d.next_attempt_at, d.lease_until) AS ready_at
  INTO head
  FROM public.apub_deliveries d
  WHERE d.sequence=(
    public.apub_queue_slot_id(public.next_apub_queue_radix(0,owner_id,recipient_id,NULL,8))
      # '-9223372036854775808'::bigint);

  IF FOUND THEN
    UPDATE public.apub_delivery_heads
    SET delivery_id=head.id, sequence=head.sequence, ready_at=head.ready_at
    WHERE user_id=owner_id AND actor_id=recipient_id
      AND (delivery_id,sequence,ready_at) IS DISTINCT FROM (head.id,head.sequence,head.ready_at);
  ELSE
    DELETE FROM public.apub_delivery_heads WHERE user_id=owner_id AND actor_id=recipient_id;
  END IF;
END $$;
