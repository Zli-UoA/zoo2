-- atlas:txmode none

-- Existing writers already refresh the projection at commit. Walk recipients
-- by index and release the recipient row locks after at most 128 refreshes.
DO $$
DECLARE
  last_user text;
  last_actor text;
  final_user text;
  final_actor text;
  recipient record;
  exhausted boolean := false;
  writer_id xid8;
BEGIN
  SELECT user_id,actor_id INTO final_user,final_actor FROM public.apub_deliveries
  WHERE delivered_at IS NULL AND NOT failed
  ORDER BY user_id DESC,actor_id DESC,sequence DESC LIMIT 1;
  IF NOT FOUND THEN
    RETURN;
  END IF;

  LOOP
    LOCK TABLE public.apub_deliveries IN ACCESS SHARE MODE;
    writer_id := pg_current_xact_id();
    FOR i IN 1..128 LOOP
      IF last_user IS NULL THEN
        SELECT user_id,actor_id INTO recipient FROM public.apub_deliveries
        WHERE delivered_at IS NULL AND NOT failed
        ORDER BY user_id,actor_id,sequence LIMIT 1;
      ELSE
        SELECT user_id,actor_id INTO recipient FROM public.apub_deliveries
        WHERE delivered_at IS NULL AND NOT failed
          AND (user_id,actor_id)>(last_user,last_actor)
          AND (user_id,actor_id)<=(final_user,final_actor)
        ORDER BY user_id,actor_id,sequence LIMIT 1;
      END IF;
      IF NOT FOUND THEN
        exhausted := true;
        EXIT;
      END IF;
      INSERT INTO public.apub_delivery_head_changes(writer,flush,user_id,actor_id,first_sequence)
      VALUES (writer_id,false,recipient.user_id,recipient.actor_id,'-9223372036854775808'::bigint);
      last_user := recipient.user_id;
      last_actor := recipient.actor_id;
    END LOOP;
    INSERT INTO public.apub_delivery_head_changes(writer,flush,user_id,actor_id,first_sequence)
    VALUES (writer_id,true,'','',0);
    COMMIT;
    EXIT WHEN exhausted;
  END LOOP;
END $$;
