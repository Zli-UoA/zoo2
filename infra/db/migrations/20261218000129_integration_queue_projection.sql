SET LOCAL lock_timeout = '2s';

-- Exact scheduled counts using four-way prefixes of PostgreSQL timestamps.
CREATE FUNCTION public.integration_queue_tick(at_time timestamptz) RETURNS bigint
LANGUAGE sql IMMUTABLE STRICT SET search_path = pg_catalog AS $$
  SELECT CASE
    WHEN at_time = 'infinity' THEN NULL
    WHEN at_time = '-infinity' THEN 0
    ELSE ((extract(epoch FROM at_time) * 1000000 - 946684800000000)::bigint
          # '-9223372036854775808'::bigint)
  END
$$;

-- Trigger arguments are fixed by the schema owner. Reduce identical timestamps
-- before updating prefixes so a bulk completion changes a counter only once.
CREATE FUNCTION public.integration_queue_adjust() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE
  old_rows text;
  new_rows text;
  input_rows text;
BEGIN
  IF TG_OP <> 'INSERT' THEN
    old_rows := format(
      'SELECT public.integration_queue_tick(%I) AS tick, %s AS shard, -1 AS delta
       FROM queue_old WHERE queue_status_tracked AND (%s)',
      TG_ARGV[1], TG_ARGV[2], TG_ARGV[3]
    );
  END IF;
  IF TG_OP <> 'DELETE' THEN
    new_rows := format(
      'SELECT public.integration_queue_tick(%I) AS tick, %s AS shard, 1 AS delta
       FROM queue_new WHERE (%s)',
      TG_ARGV[1], TG_ARGV[2], TG_ARGV[3]
    );
  END IF;
  input_rows := concat_ws(' UNION ALL ', old_rows, new_rows);
  EXECUTE format($query$
    WITH changes AS MATERIALIZED (
      SELECT tick, shard, sum(delta) AS delta FROM (%s) AS input
      WHERE tick IS NOT NULL GROUP BY tick, shard HAVING sum(delta) <> 0
    )
    INSERT INTO %s AS counts (stride, prefix, shard, n0, n1, n2, n3)
    SELECT depth, prefix, shard, n0, n1, n2, n3
    FROM (
      SELECT depth, CASE WHEN depth = 62 THEN 0 ELSE tick >> (depth + 2) END AS prefix, shard,
        coalesce(sum(delta) FILTER (WHERE (tick >> depth & 3) = 0),0) AS n0,
        coalesce(sum(delta) FILTER (WHERE (tick >> depth & 3) = 1),0) AS n1,
        coalesce(sum(delta) FILTER (WHERE (tick >> depth & 3) = 2),0) AS n2,
        coalesce(sum(delta) FILTER (WHERE (tick >> depth & 3) = 3),0) AS n3
      FROM changes CROSS JOIN generate_series(0, 62, 2) AS depth
      GROUP BY depth, prefix, shard
    ) AS delta
    WHERE n0 <> 0 OR n1 <> 0 OR n2 <> 0 OR n3 <> 0
    ORDER BY depth, prefix, shard
    ON CONFLICT (stride, prefix, shard) DO UPDATE
      SET n0 = counts.n0 + excluded.n0,
          n1 = counts.n1 + excluded.n1,
          n2 = counts.n2 + excluded.n2,
          n3 = counts.n3 + excluded.n3
  $query$, input_rows, TG_ARGV[0]::regclass);
  RETURN NULL;
END
$$;

CREATE FUNCTION public.integration_queue_prepare_row() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
  NEW.queue_status_tracked := true;
  RETURN NEW;
END
$$;

CREATE FUNCTION public.integration_queue_clear() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
BEGIN
  EXECUTE format('TRUNCATE TABLE %s', TG_ARGV[0]::regclass);
  RETURN NULL;
END
$$;

-- Each prefix matches at most eight rows, one per shard. Read child
-- intervals strictly before the cutoff except at the inclusive leaf.
CREATE FUNCTION public.integration_queue_due(target regclass, cutoff timestamptz) RETURNS bigint
LANGUAGE plpgsql STABLE SET search_path = pg_catalog SET enable_seqscan = off AS $$
DECLARE
  total bigint;
BEGIN
  EXECUTE format($query$
    SELECT least(101, coalesce(sum(
      CASE WHEN cutoff.child >= 0 THEN counts.n0 ELSE 0 END +
      CASE WHEN cutoff.child >= 1 THEN counts.n1 ELSE 0 END +
      CASE WHEN cutoff.child >= 2 THEN counts.n2 ELSE 0 END +
      CASE WHEN cutoff.child >= 3 THEN counts.n3 ELSE 0 END
    ),0))
    FROM generate_series(0, 62, 2) AS depth
    CROSS JOIN LATERAL (
      SELECT CASE WHEN depth = 62 THEN 0 ELSE $1 >> (depth + 2) END AS prefix,
             ($1 >> depth & 3) - CASE WHEN depth = 0 THEN 0 ELSE 1 END AS child
    ) AS cutoff
    CROSS JOIN LATERAL (
      SELECT n0, n1, n2, n3 FROM %s
      WHERE stride = depth AND prefix = cutoff.prefix AND cutoff.child >= 0
      OFFSET 0
    ) AS counts
  $query$, target) INTO total USING public.integration_queue_tick(cutoff);
  RETURN total;
END
$$;

REVOKE ALL ON FUNCTION public.integration_queue_adjust() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.integration_queue_clear() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.integration_queue_due(regclass,timestamptz) FROM PUBLIC;


CREATE TABLE public.apub_delivery_due_counts (
  stride integer NOT NULL,
  prefix bigint NOT NULL,
  shard integer NOT NULL,
  n0 bigint NOT NULL,
  n1 bigint NOT NULL,
  n2 bigint NOT NULL,
  n3 bigint NOT NULL,
  PRIMARY KEY (stride, prefix, shard)
) WITH (fillfactor = 70);

ALTER TABLE public.apub_deliveries ADD COLUMN queue_status_tracked boolean NOT NULL DEFAULT false;

CREATE TRIGGER track_apub_delivery_due_counts BEFORE INSERT OR UPDATE ON public.apub_deliveries
  FOR EACH ROW EXECUTE FUNCTION public.integration_queue_prepare_row();
CREATE TRIGGER insert_apub_delivery_due_counts AFTER INSERT ON public.apub_deliveries
  REFERENCING NEW TABLE AS queue_new
  FOR EACH STATEMENT EXECUTE FUNCTION public.integration_queue_adjust('public.apub_delivery_due_counts', 'next_attempt_at', 'hashtextextended(id,0) & 7', 'delivered_at IS NULL AND NOT failed');
CREATE TRIGGER update_apub_delivery_due_counts AFTER UPDATE ON public.apub_deliveries
  REFERENCING OLD TABLE AS queue_old NEW TABLE AS queue_new
  FOR EACH STATEMENT EXECUTE FUNCTION public.integration_queue_adjust('public.apub_delivery_due_counts', 'next_attempt_at', 'hashtextextended(id,0) & 7', 'delivered_at IS NULL AND NOT failed');
CREATE TRIGGER delete_apub_delivery_due_counts AFTER DELETE ON public.apub_deliveries
  REFERENCING OLD TABLE AS queue_old
  FOR EACH STATEMENT EXECUTE FUNCTION public.integration_queue_adjust('public.apub_delivery_due_counts', 'next_attempt_at', 'hashtextextended(id,0) & 7', 'delivered_at IS NULL AND NOT failed');
CREATE TRIGGER clear_apub_delivery_due_counts AFTER TRUNCATE ON public.apub_deliveries
  FOR EACH STATEMENT EXECUTE FUNCTION public.integration_queue_clear('public.apub_delivery_due_counts');


CREATE TABLE public.apub_media_due_counts (
  stride integer NOT NULL,
  prefix bigint NOT NULL,
  shard integer NOT NULL,
  n0 bigint NOT NULL,
  n1 bigint NOT NULL,
  n2 bigint NOT NULL,
  n3 bigint NOT NULL,
  PRIMARY KEY (stride, prefix, shard)
) WITH (fillfactor = 70);

ALTER TABLE public.apub_media_blurhash_queue ADD COLUMN queue_status_tracked boolean NOT NULL DEFAULT false;

CREATE TRIGGER track_apub_media_due_counts BEFORE INSERT OR UPDATE ON public.apub_media_blurhash_queue
  FOR EACH ROW EXECUTE FUNCTION public.integration_queue_prepare_row();
CREATE TRIGGER insert_apub_media_due_counts AFTER INSERT ON public.apub_media_blurhash_queue
  REFERENCING NEW TABLE AS queue_new
  FOR EACH STATEMENT EXECUTE FUNCTION public.integration_queue_adjust('public.apub_media_due_counts', 'available_at', 'hashtextextended(post_id,0) & 7', 'true');
CREATE TRIGGER update_apub_media_due_counts AFTER UPDATE ON public.apub_media_blurhash_queue
  REFERENCING OLD TABLE AS queue_old NEW TABLE AS queue_new
  FOR EACH STATEMENT EXECUTE FUNCTION public.integration_queue_adjust('public.apub_media_due_counts', 'available_at', 'hashtextextended(post_id,0) & 7', 'true');
CREATE TRIGGER delete_apub_media_due_counts AFTER DELETE ON public.apub_media_blurhash_queue
  REFERENCING OLD TABLE AS queue_old
  FOR EACH STATEMENT EXECUTE FUNCTION public.integration_queue_adjust('public.apub_media_due_counts', 'available_at', 'hashtextextended(post_id,0) & 7', 'true');
CREATE TRIGGER clear_apub_media_due_counts AFTER TRUNCATE ON public.apub_media_blurhash_queue
  FOR EACH STATEMENT EXECUTE FUNCTION public.integration_queue_clear('public.apub_media_due_counts');


CREATE TABLE public.slack_zip_due_counts (
  stride integer NOT NULL,
  prefix bigint NOT NULL,
  shard integer NOT NULL,
  n0 bigint NOT NULL,
  n1 bigint NOT NULL,
  n2 bigint NOT NULL,
  n3 bigint NOT NULL,
  PRIMARY KEY (stride, prefix, shard)
) WITH (fillfactor = 70);

ALTER TABLE public.slack_import_jobs ADD COLUMN queue_status_tracked boolean NOT NULL DEFAULT false;

CREATE TRIGGER track_slack_zip_due_counts BEFORE INSERT OR UPDATE ON public.slack_import_jobs
  FOR EACH ROW EXECUTE FUNCTION public.integration_queue_prepare_row();
CREATE TRIGGER insert_slack_zip_due_counts AFTER INSERT ON public.slack_import_jobs
  REFERENCING NEW TABLE AS queue_new
  FOR EACH STATEMENT EXECUTE FUNCTION public.integration_queue_adjust('public.slack_zip_due_counts', 'available_at', 'hashtextextended(id,0) & 7', 'status IN (''analyzing'',''importing'',''fetching_files'')');
CREATE TRIGGER update_slack_zip_due_counts AFTER UPDATE ON public.slack_import_jobs
  REFERENCING OLD TABLE AS queue_old NEW TABLE AS queue_new
  FOR EACH STATEMENT EXECUTE FUNCTION public.integration_queue_adjust('public.slack_zip_due_counts', 'available_at', 'hashtextextended(id,0) & 7', 'status IN (''analyzing'',''importing'',''fetching_files'')');
CREATE TRIGGER delete_slack_zip_due_counts AFTER DELETE ON public.slack_import_jobs
  REFERENCING OLD TABLE AS queue_old
  FOR EACH STATEMENT EXECUTE FUNCTION public.integration_queue_adjust('public.slack_zip_due_counts', 'available_at', 'hashtextextended(id,0) & 7', 'status IN (''analyzing'',''importing'',''fetching_files'')');
CREATE TRIGGER clear_slack_zip_due_counts AFTER TRUNCATE ON public.slack_import_jobs
  FOR EACH STATEMENT EXECUTE FUNCTION public.integration_queue_clear('public.slack_zip_due_counts');


CREATE TABLE public.slack_sync_due_counts (
  stride integer NOT NULL,
  prefix bigint NOT NULL,
  shard integer NOT NULL,
  n0 bigint NOT NULL,
  n1 bigint NOT NULL,
  n2 bigint NOT NULL,
  n3 bigint NOT NULL,
  PRIMARY KEY (stride, prefix, shard)
) WITH (fillfactor = 70);

ALTER TABLE public.slack_channel_syncs ADD COLUMN queue_status_tracked boolean NOT NULL DEFAULT false;

CREATE TRIGGER track_slack_sync_due_counts BEFORE INSERT OR UPDATE ON public.slack_channel_syncs
  FOR EACH ROW EXECUTE FUNCTION public.integration_queue_prepare_row();
CREATE TRIGGER insert_slack_sync_due_counts AFTER INSERT ON public.slack_channel_syncs
  REFERENCING NEW TABLE AS queue_new
  FOR EACH STATEMENT EXECUTE FUNCTION public.integration_queue_adjust('public.slack_sync_due_counts', 'available_at', 'hashtextextended(concat_ws('':'',team_id,slack_channel_id),0) & 7', 'true');
CREATE TRIGGER update_slack_sync_due_counts AFTER UPDATE ON public.slack_channel_syncs
  REFERENCING OLD TABLE AS queue_old NEW TABLE AS queue_new
  FOR EACH STATEMENT EXECUTE FUNCTION public.integration_queue_adjust('public.slack_sync_due_counts', 'available_at', 'hashtextextended(concat_ws('':'',team_id,slack_channel_id),0) & 7', 'true');
CREATE TRIGGER delete_slack_sync_due_counts AFTER DELETE ON public.slack_channel_syncs
  REFERENCING OLD TABLE AS queue_old
  FOR EACH STATEMENT EXECUTE FUNCTION public.integration_queue_adjust('public.slack_sync_due_counts', 'available_at', 'hashtextextended(concat_ws('':'',team_id,slack_channel_id),0) & 7', 'true');
CREATE TRIGGER clear_slack_sync_due_counts AFTER TRUNCATE ON public.slack_channel_syncs
  FOR EACH STATEMENT EXECUTE FUNCTION public.integration_queue_clear('public.slack_sync_due_counts');


CREATE FUNCTION public.activitypub_queue_due() RETURNS text
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
  SELECT least(101, public.integration_queue_due('public.apub_delivery_due_counts', now())
    + public.integration_queue_due('public.apub_media_due_counts', now()))::text
$$;
REVOKE ALL ON FUNCTION public.activitypub_queue_due() FROM PUBLIC;
DO $$
BEGIN
  IF pg_catalog.to_regrole('zoo_public_api') IS NOT NULL THEN
    GRANT EXECUTE ON FUNCTION public.activitypub_queue_due() TO zoo_public_api;
  END IF;
END
$$;


CREATE FUNCTION public.slack_queue_due() RETURNS text
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
  SELECT least(101, public.integration_queue_due('public.slack_zip_due_counts', now())
    + public.integration_queue_due('public.slack_sync_due_counts', now()))::text
$$;
REVOKE ALL ON FUNCTION public.slack_queue_due() FROM PUBLIC;
DO $$
BEGIN
  IF pg_catalog.to_regrole('zoo_public_api') IS NOT NULL THEN
    GRANT EXECUTE ON FUNCTION public.slack_queue_due() TO zoo_public_api;
  END IF;
END
$$;
