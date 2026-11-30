-- atlas:txmode none

BEGIN;
CREATE OR REPLACE FUNCTION apub_project_post_audience() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='UPDATE' AND NEW.updated_at>OLD.updated_at AND NEW.updated_at>NEW.origin_narrowed_at THEN
    NEW.origin_narrowed_at:=NULL;
  END IF;
  NEW.audience_hidden:=NEW.origin_verified AND NEW.visibility IN ('public','unlisted') AND (
    COALESCE(NEW.origin_narrowed_at>=NEW.updated_at,false) OR EXISTS(
      SELECT 1 FROM apub_quote_originals q WHERE q.id=NEW.id AND q.actor_id=NEW.actor_id
        AND (q.updated_at>NEW.updated_at OR (q.updated_at=NEW.updated_at AND NOT q.superseded_by_public))
    )
  );
  RETURN NEW;
END $$;

CREATE OR REPLACE FUNCTION apub_sync_quote_audience() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='DELETE' THEN
    UPDATE apub_remote_posts SET audience_hidden=false WHERE id=OLD.id AND origin_verified AND visibility IN ('public','unlisted');
  ELSE
    UPDATE apub_remote_posts p SET audience_hidden=false WHERE p.id=NEW.id AND p.origin_verified AND p.visibility IN ('public','unlisted')
      AND p.audience_hidden IS DISTINCT FROM (
        COALESCE(p.origin_narrowed_at>=p.updated_at,false) OR (
          p.actor_id=NEW.actor_id AND (NEW.updated_at>p.updated_at OR (NEW.updated_at=p.updated_at AND NOT NEW.superseded_by_public))
        )
      );
  END IF;
  RETURN NULL;
END $$;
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
      WHERE p.id=ANY(batch) AND p.origin_verified AND p.visibility='unlisted' AND NOT p.audience_hidden
        AND EXISTS (
          SELECT 1 FROM apub_quote_originals q
          WHERE q.id=p.id AND q.actor_id=p.actor_id
            AND (q.updated_at>p.updated_at OR (q.updated_at=p.updated_at AND NOT q.superseded_by_public))
        )
      ORDER BY p.id FOR UPDATE OF p
    ) eligible;
    IF candidates IS NOT NULL THEN
      FOR stripe IN SELECT DISTINCT (hashtextextended(p.parent_id,0) & 1023)::integer
        FROM apub_remote_posts p WHERE p.id=ANY(candidates) AND p.parent_id IS NOT NULL ORDER BY 1
      LOOP
        PERFORM pg_advisory_xact_lock(20880,stripe);
      END LOOP;
      UPDATE apub_remote_posts p SET audience_hidden=true
      FROM apub_quote_originals q
      WHERE p.id=ANY(candidates) AND p.id=q.id AND p.actor_id=q.actor_id AND p.origin_verified AND p.visibility='unlisted'
        AND NOT p.audience_hidden
        AND (q.updated_at>p.updated_at OR (q.updated_at=p.updated_at AND NOT q.superseded_by_public));
    END IF;
    COMMIT;
  END LOOP;
END $backfill$;
