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

UPDATE apub_remote_posts p SET audience_hidden=true
FROM apub_quote_originals q
WHERE p.id=q.id AND p.actor_id=q.actor_id AND p.origin_verified AND p.visibility='unlisted'
  AND NOT p.audience_hidden
  AND (q.updated_at>p.updated_at OR (q.updated_at=p.updated_at AND NOT q.superseded_by_public));
