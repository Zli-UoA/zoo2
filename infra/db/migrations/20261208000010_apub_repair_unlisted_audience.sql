-- atlas:txmode none

BEGIN;
ALTER TABLE apub_remote_posts ADD COLUMN origin_unlisted_at timestamptz;

CREATE FUNCTION apub_quote_conflicts_with_post(p apub_remote_posts, q apub_quote_originals)
RETURNS boolean LANGUAGE sql IMMUTABLE AS $$
  SELECT p.actor_id=q.actor_id AND (
    q.updated_at>p.updated_at OR (
      q.updated_at=p.updated_at AND NOT q.superseded_by_public
      AND NOT (
        p.visibility='unlisted' AND COALESCE(q.observed_audience='unlisted',false)
        AND (p.content,p.published,p.parent_id,p.emojis)
            IS NOT DISTINCT FROM (q.content,q.published,q.parent_id,q.emojis)
        AND ARRAY(SELECT item - 'blurhash' FROM jsonb_array_elements(p.media) WITH ORDINALITY AS m(item,ord) ORDER BY ord)
          = ARRAY(SELECT item - 'blurhash' FROM jsonb_array_elements(q.media) WITH ORDINALITY AS m(item,ord) ORDER BY ord)
      )
    )
  )
$$;

CREATE OR REPLACE FUNCTION apub_project_post_audience() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='UPDATE' AND NEW.updated_at>OLD.updated_at AND NEW.updated_at>NEW.origin_narrowed_at THEN
    NEW.origin_narrowed_at:=NULL;
  END IF;
  NEW.audience_hidden:=NEW.origin_verified AND NEW.visibility IN ('public','unlisted') AND (
    COALESCE(NEW.origin_narrowed_at>=NEW.updated_at,false)
    OR (NEW.visibility='public' AND COALESCE(NEW.origin_unlisted_at>=NEW.updated_at,false)) OR EXISTS(
      SELECT 1 FROM apub_quote_originals q WHERE q.id=NEW.id AND apub_quote_conflicts_with_post(NEW,q)
    )
  );
  RETURN NEW;
END $$;

CREATE OR REPLACE FUNCTION apub_sync_quote_audience() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='DELETE' THEN
    UPDATE apub_remote_posts SET audience_hidden=false
    WHERE id=OLD.id AND origin_verified AND visibility IN ('public','unlisted') AND audience_hidden;
  ELSE
    UPDATE apub_remote_posts p SET audience_hidden=false
    WHERE p.id=NEW.id AND p.origin_verified AND p.visibility IN ('public','unlisted')
      AND p.audience_hidden IS DISTINCT FROM (
        COALESCE(p.origin_narrowed_at>=p.updated_at,false)
        OR (p.visibility='public' AND COALESCE(p.origin_unlisted_at>=p.updated_at,false))
        OR apub_quote_conflicts_with_post(p,NEW)
      );
  END IF;
  RETURN NULL;
END $$;

DROP TRIGGER apub_post_audience ON apub_remote_posts;
CREATE TRIGGER apub_post_audience BEFORE INSERT OR UPDATE OF origin_verified,visibility,updated_at,origin_narrowed_at,origin_unlisted_at,audience_hidden,actor_id
  ON apub_remote_posts FOR EACH ROW EXECUTE FUNCTION apub_project_post_audience();

DROP TRIGGER apub_quote_audience ON apub_quote_originals;
CREATE TRIGGER apub_quote_audience AFTER INSERT OR DELETE OR UPDATE OF actor_id,updated_at,superseded_by_public,observed_audience,content,published,parent_id,emojis,media
  ON apub_quote_originals FOR EACH ROW EXECUTE FUNCTION apub_sync_quote_audience();

-- Reproject both missed origin restrictions and already-hidden matching edits.
-- The existing post trigger synchronizes recipient ordering and reply totals.
COMMIT;

-- Each transaction checks at most 128 post IDs. A restart safely resumes
-- by rechecking earlier batches; the UPDATE only touches stale projections.
DO $backfill$
DECLARE after_id text; batch text[]; candidates text[]; stripe integer;
BEGIN
  LOOP
    IF after_id IS NULL THEN
      SELECT array_agg(id ORDER BY id) INTO batch
      FROM (SELECT id FROM apub_remote_posts ORDER BY id LIMIT 128) page;
    ELSE
      SELECT array_agg(id ORDER BY id) INTO batch
      FROM (SELECT id FROM apub_remote_posts WHERE id>after_id ORDER BY id LIMIT 128) page;
    END IF;
    EXIT WHEN batch IS NULL;
    after_id:=batch[array_length(batch,1)];
    SELECT array_agg(id) INTO candidates
    FROM (
      SELECT p.id FROM apub_remote_posts p
      WHERE p.id=ANY(batch) AND p.origin_verified AND p.visibility='unlisted'
        AND p.audience_hidden IS DISTINCT FROM (
          COALESCE(p.origin_narrowed_at>=p.updated_at,false) OR EXISTS (
            SELECT 1 FROM apub_quote_originals q WHERE q.id=p.id AND apub_quote_conflicts_with_post(p,q)
          )
        )
      ORDER BY p.id FOR UPDATE OF p
    ) eligible;
    IF candidates IS NOT NULL THEN
      FOR stripe IN SELECT DISTINCT (hashtextextended(p.parent_id,0) & 1023)::integer
        FROM apub_remote_posts p WHERE p.id=ANY(candidates) AND p.parent_id IS NOT NULL ORDER BY 1
      LOOP
        PERFORM pg_advisory_xact_lock(20880,stripe);
      END LOOP;
      UPDATE apub_remote_posts p SET audience_hidden=false
      WHERE p.id=ANY(candidates) AND p.origin_verified AND p.visibility='unlisted'
        AND p.audience_hidden IS DISTINCT FROM (
          COALESCE(p.origin_narrowed_at>=p.updated_at,false) OR EXISTS(
            SELECT 1 FROM apub_quote_originals q WHERE q.id=p.id AND apub_quote_conflicts_with_post(p,q)
          )
        );
    END IF;
    COMMIT;
  END LOOP;
END $backfill$;
