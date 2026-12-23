-- Sparse paths of live slots. Every lookup uses a full primary key.
CREATE TABLE apub_queue_radix (
  kind smallint NOT NULL,
  owner_id text NOT NULL,
  recipient_id text NOT NULL,
  prefix bytea NOT NULL,
  occupied bit(256) NOT NULL,
  PRIMARY KEY (kind,owner_id,recipient_id,prefix)
);
-- These rows are staged and consumed by a deferred trigger in the same
-- transaction. Crash recovery needs only the logged queue and radix.
CREATE UNLOGGED TABLE apub_queue_radix_changes (
  writer xid8 NOT NULL,
  kind smallint NOT NULL,
  owner_id text NOT NULL,
  recipient_id text NOT NULL,
  slot bytea NOT NULL,
  delta smallint NOT NULL,
  backfill boolean NOT NULL DEFAULT false,
  PRIMARY KEY (writer,kind,owner_id,recipient_id,slot)
);
ALTER TABLE apub_media_blurhash_queue ADD COLUMN schedule_order bigint;
CREATE SEQUENCE apub_media_schedule_order_seq OWNED BY apub_media_blurhash_queue.schedule_order;
CREATE FUNCTION assign_apub_media_order() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog,pg_temp AS $$
BEGIN
  NEW.schedule_order := nextval('public.apub_media_schedule_order_seq');
  RETURN NEW;
END $$;
REVOKE EXECUTE ON FUNCTION assign_apub_media_order() FROM PUBLIC;
CREATE TRIGGER apub_media_schedule_order BEFORE INSERT ON apub_media_blurhash_queue
  FOR EACH ROW EXECUTE FUNCTION assign_apub_media_order();


CREATE FUNCTION apub_queue_media_key(at_time timestamptz, slot_id bigint) RETURNS bytea
LANGUAGE sql IMMUTABLE STRICT SET search_path = pg_catalog AS $$
  SELECT set_byte(timestamptz_send(at_time),0,get_byte(timestamptz_send(at_time),0)#128)||int8send(slot_id)
$$;
CREATE FUNCTION apub_queue_slot_id(slot bytea) RETURNS bigint
LANGUAGE sql IMMUTABLE STRICT SET search_path = pg_catalog AS $$
  SELECT ('x'||right(encode(slot,'hex'),16))::bit(64)::bigint
$$;

CREATE FUNCTION set_apub_queue_radix(kind_id integer, owner_key text, recipient_key text,
                                     slot bytea, present boolean) RETURNS void
LANGUAGE plpgsql SET search_path = pg_catalog,pg_temp AS $$
DECLARE
  depth integer;
  node bytea;
  previous bit(256);
  changed bit(256);
BEGIN
  -- The caller holds the delivery head or media shard lock.
  FOR depth IN REVERSE length(slot)-1..0 LOOP
    node := substring(slot FOR depth);
    SELECT occupied INTO previous FROM public.apub_queue_radix
    WHERE kind=kind_id AND owner_id=owner_key AND recipient_id=recipient_key AND prefix=node;
    changed := set_bit(COALESCE(previous,0::bit(256)),get_byte(slot,depth),present::integer);
    IF changed=COALESCE(previous,0::bit(256)) THEN
      EXIT;
    END IF;
    IF NOT present AND changed=0::bit(256) AND (kind_id<>1 OR depth<>0) THEN
      DELETE FROM public.apub_queue_radix
      WHERE kind=kind_id AND owner_id=owner_key AND recipient_id=recipient_key AND prefix=node;
    ELSIF previous IS NOT NULL THEN
      UPDATE public.apub_queue_radix SET occupied=changed
      WHERE kind=kind_id AND owner_id=owner_key AND recipient_id=recipient_key AND prefix=node;
    ELSE
      INSERT INTO public.apub_queue_radix VALUES(kind_id,owner_key,recipient_key,node,changed);
    END IF;
    EXIT WHEN (COALESCE(previous,0::bit(256))=0::bit(256))=(changed=0::bit(256));
  END LOOP;
END $$;
REVOKE EXECUTE ON FUNCTION set_apub_queue_radix(integer,text,text,bytea,boolean) FROM PUBLIC;

CREATE FUNCTION next_apub_queue_radix(kind_id integer, owner_key text, recipient_key text,
                                      after_slot bytea, slot_length integer) RETURNS bytea
LANGUAGE plpgsql STABLE SET search_path = pg_catalog,pg_temp AS $$
DECLARE
  depth integer;
  node bytea := ''::bytea;
  mask bit(256);
  next_bit integer;
  skipped integer;
BEGIN
  IF after_slot IS NOT NULL THEN
    node := NULL;
    FOR depth IN REVERSE slot_length-1..0 LOOP
      skipped := get_byte(after_slot,depth)+1;
      SELECT occupied INTO mask FROM public.apub_queue_radix
      WHERE kind=kind_id AND owner_id=owner_key AND recipient_id=recipient_key
        AND prefix=substring(after_slot FOR depth);
      next_bit := position(B'1' IN substring(mask FROM skipped+1));
      IF next_bit>0 THEN
        node := substring(after_slot FOR depth)||set_byte(decode('00','hex'),0,skipped+next_bit-1);
        EXIT;
      END IF;
    END LOOP;
    IF node IS NULL THEN RETURN NULL; END IF;
  END IF;
  WHILE length(node)<slot_length LOOP
    SELECT occupied INTO mask FROM public.apub_queue_radix
    WHERE kind=kind_id AND owner_id=owner_key AND recipient_id=recipient_key AND prefix=node;
    next_bit := position(B'1' IN mask);
    IF next_bit IS NULL OR next_bit=0 THEN RETURN NULL; END IF;
    node := node||set_byte(decode('00','hex'),0,next_bit-1);
  END LOOP;
  RETURN node;
END $$;

CREATE FUNCTION stage_apub_queue_radix() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog,pg_temp AS $$
DECLARE
  writer_id xid8;
  kind_id integer := TG_ARGV[0]::integer;
  source_sql text;
  old_sql text;
  new_sql text;
  input_sql text;
BEGIN
  -- Check the transition table that exists for this event. UPDATE populates
  -- both tables for the same rows, including changes to the previous head.
  IF TG_OP='DELETE' THEN
    IF NOT EXISTS (SELECT 1 FROM radix_old) THEN RETURN NULL; END IF;
  ELSE
    IF NOT EXISTS (SELECT 1 FROM radix_new) THEN RETURN NULL; END IF;
  END IF;
  writer_id := pg_current_xact_id();

  IF kind_id=0 THEN
    source_sql := 'SELECT user_id AS owner_key,actor_id AS recipient_key,sequence,
        int8send(sequence # ''-9223372036854775808''::bigint) AS slot,%s AS delta
        FROM %s WHERE delivered_at IS NULL AND NOT failed';
  ELSE
    source_sql := 'SELECT ''''::text AS owner_key,(schedule_order & 31)::text AS recipient_key,
        schedule_order AS sequence,public.apub_queue_media_key(available_at,schedule_order) AS slot,%s AS delta
        FROM %s WHERE schedule_order IS NOT NULL';
  END IF;
  IF TG_OP<>'INSERT' THEN old_sql := format(source_sql,-1,'radix_old'); END IF;
  IF TG_OP<>'DELETE' THEN new_sql := format(source_sql,1,'radix_new'); END IF;
  input_sql := concat_ws(' UNION ALL ',old_sql,new_sql);
  IF kind_id=0 THEN
    EXECUTE 'INSERT INTO public.apub_delivery_head_changes AS staged(writer,flush,user_id,actor_id,first_sequence)
      SELECT $1,false,owner_key,recipient_key,min(sequence) FROM ('||input_sql||') keys
      GROUP BY owner_key,recipient_key
      ON CONFLICT (writer,flush,user_id,actor_id) DO UPDATE SET first_sequence=EXCLUDED.first_sequence
      WHERE EXCLUDED.first_sequence<staged.first_sequence' USING writer_id;
  END IF;
  EXECUTE 'INSERT INTO public.apub_queue_radix_changes AS changes(writer,kind,owner_id,recipient_id,slot,delta)
    SELECT $1,$2,owner_key,recipient_key,slot,sum(delta)
    FROM ('||input_sql||') keys GROUP BY owner_key,recipient_key,slot HAVING sum(delta)<>0
    ON CONFLICT (writer,kind,owner_id,recipient_id,slot) DO UPDATE SET delta=changes.delta+EXCLUDED.delta'
    USING writer_id,kind_id;
  INSERT INTO public.apub_delivery_head_changes(writer,flush,user_id,actor_id,first_sequence)
  VALUES (writer_id,true,'','',0) ON CONFLICT DO NOTHING;
  RETURN NULL;
END $$;
REVOKE EXECUTE ON FUNCTION stage_apub_queue_radix() FROM PUBLIC;
DROP TRIGGER apub_delivery_heads_stage ON apub_deliveries;
CREATE TRIGGER apub_queue_radix_delivery_insert
  AFTER INSERT ON apub_deliveries REFERENCING NEW TABLE AS radix_new
  FOR EACH STATEMENT EXECUTE FUNCTION stage_apub_queue_radix('0');
CREATE TRIGGER apub_queue_radix_delivery_update
  AFTER UPDATE ON apub_deliveries REFERENCING OLD TABLE AS radix_old NEW TABLE AS radix_new
  FOR EACH STATEMENT EXECUTE FUNCTION stage_apub_queue_radix('0');
CREATE TRIGGER apub_queue_radix_delivery_delete
  AFTER DELETE ON apub_deliveries REFERENCING OLD TABLE AS radix_old
  FOR EACH STATEMENT EXECUTE FUNCTION stage_apub_queue_radix('0');
CREATE TRIGGER apub_queue_radix_media_insert
  AFTER INSERT ON apub_media_blurhash_queue REFERENCING NEW TABLE AS radix_new
  FOR EACH STATEMENT EXECUTE FUNCTION stage_apub_queue_radix('1');
CREATE TRIGGER apub_queue_radix_media_update
  AFTER UPDATE ON apub_media_blurhash_queue REFERENCING OLD TABLE AS radix_old NEW TABLE AS radix_new
  FOR EACH STATEMENT EXECUTE FUNCTION stage_apub_queue_radix('1');
CREATE TRIGGER apub_queue_radix_media_delete
  AFTER DELETE ON apub_media_blurhash_queue REFERENCING OLD TABLE AS radix_old
  FOR EACH STATEMENT EXECUTE FUNCTION stage_apub_queue_radix('1');

CREATE FUNCTION truncate_apub_queue_radix() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog,pg_temp AS $$
DECLARE kind_id integer := TG_ARGV[0]::integer;
BEGIN
  DELETE FROM public.apub_queue_radix_changes WHERE writer=pg_current_xact_id() AND kind=kind_id;
  DELETE FROM public.apub_queue_radix WHERE kind=kind_id AND (kind_id<>1 OR prefix<>''::bytea);
  IF kind_id=1 THEN
    UPDATE public.apub_queue_radix SET occupied=0::bit(256) WHERE kind=1;
  ELSE
    DELETE FROM public.apub_delivery_head_changes WHERE writer=pg_current_xact_id() AND NOT flush;
  END IF;
  RETURN NULL;
END $$;
REVOKE EXECUTE ON FUNCTION truncate_apub_queue_radix() FROM PUBLIC;
CREATE TRIGGER apub_queue_radix_delivery_truncate AFTER TRUNCATE ON apub_deliveries
  FOR EACH STATEMENT EXECUTE FUNCTION truncate_apub_queue_radix('0');
CREATE TRIGGER apub_queue_radix_media_truncate AFTER TRUNCATE ON apub_media_blurhash_queue
  FOR EACH STATEMENT EXECUTE FUNCTION truncate_apub_queue_radix('1');

-- Try the earliest live slot across the fixed shards. Skip a locked or
-- concurrently rescheduled candidate by seeking strictly after its key.
CREATE FUNCTION next_apub_media_order() RETURNS bigint
LANGUAGE plpgsql SET search_path = pg_catalog,pg_temp AS $$
DECLARE
  cursor_slot bytea;
  candidate bytea;
  configured_order bigint;
  cutoff bytea := public.apub_queue_media_key(now(),9223372036854775807);
BEGIN
  LOOP
    WITH live_shards AS MATERIALIZED (
      SELECT shard FROM generate_series(0,31) shard
      CROSS JOIN LATERAL (
        SELECT occupied FROM public.apub_queue_radix
        WHERE kind=1 AND owner_id='' AND recipient_id=shard::text AND prefix=''::bytea
        LIMIT 1
      ) root
      WHERE occupied<>0::bit(256)
    )
    SELECT slot INTO candidate FROM live_shards
    CROSS JOIN LATERAL (SELECT public.next_apub_queue_radix(1,'',shard::text,cursor_slot,16) AS slot OFFSET 0) node
    WHERE slot<=cutoff ORDER BY slot LIMIT 1;
    IF NOT FOUND THEN RETURN NULL; END IF;
    SELECT schedule_order INTO configured_order FROM public.apub_media_blurhash_queue
    WHERE schedule_order=public.apub_queue_slot_id(candidate)
      AND public.apub_queue_media_key(available_at,schedule_order)=candidate
    FOR UPDATE SKIP LOCKED;
    IF FOUND THEN RETURN configured_order; END IF;
    cursor_slot := candidate;
  END LOOP;
END $$;

CREATE OR REPLACE FUNCTION flush_apub_delivery_heads() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  recipient record;
  radix_change record;
  media_shard text;
  present boolean;
BEGIN
  -- Lock in the same order for every writer. PostgreSQL locks each
  -- conflicting row before checking the filter, without rewriting it.
  INSERT INTO public.apub_delivery_heads AS current_head(user_id,actor_id)
  SELECT user_id,actor_id FROM public.apub_delivery_head_changes
  WHERE writer=NEW.writer AND NOT flush ORDER BY user_id,actor_id
  ON CONFLICT (user_id,actor_id) DO UPDATE SET sequence=current_head.sequence WHERE false;

  -- Media changes share this deferred event. Lock their roots after
  -- delivery heads and before touching any sparse paths.
  FOR media_shard IN
    SELECT DISTINCT recipient_id FROM public.apub_queue_radix_changes
    WHERE writer=NEW.writer AND kind=1 AND delta<>0
    ORDER BY recipient_id
  LOOP
    PERFORM 1 FROM public.apub_queue_radix
    WHERE kind=1 AND owner_id='' AND recipient_id=media_shard AND prefix=''::bytea
    FOR UPDATE;
  END LOOP;
  FOR radix_change IN
    SELECT kind,owner_id,recipient_id,slot,delta,backfill FROM public.apub_queue_radix_changes
    WHERE writer=NEW.writer AND delta<>0 ORDER BY kind,owner_id,recipient_id,slot
  LOOP
    present := radix_change.delta>0;
    IF radix_change.backfill THEN
      -- A legacy writer may have completed the candidate after the page was read.
      SELECT EXISTS (
        SELECT 1 FROM public.apub_deliveries
        WHERE sequence=(public.apub_queue_slot_id(radix_change.slot) # '-9223372036854775808'::bigint)
          AND user_id=radix_change.owner_id AND actor_id=radix_change.recipient_id
          AND delivered_at IS NULL AND NOT failed
      ) INTO present;
    END IF;
    PERFORM public.set_apub_queue_radix(radix_change.kind,radix_change.owner_id,
      radix_change.recipient_id,radix_change.slot,present);
  END LOOP;
  DELETE FROM public.apub_queue_radix_changes WHERE writer=NEW.writer;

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
INSERT INTO apub_queue_radix
SELECT 1,'',shard::text,''::bytea,0::bit(256) FROM generate_series(0,31) shard;
