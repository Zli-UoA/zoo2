CREATE OR REPLACE FUNCTION apub_project_post_audience() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='UPDATE' AND NEW.updated_at>OLD.updated_at AND NEW.updated_at>NEW.origin_narrowed_at THEN
    NEW.origin_narrowed_at:=NULL;
  END IF;
  NEW.audience_hidden:=NEW.origin_verified AND NEW.visibility IN ('public','unlisted') AND (
    COALESCE(NEW.origin_narrowed_at>=NEW.updated_at,false)
    OR (COALESCE(NEW.origin_unlisted_at>NEW.updated_at,false)
      OR (NEW.visibility='public' AND COALESCE(NEW.origin_unlisted_at=NEW.updated_at,false))) OR EXISTS(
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
        OR (COALESCE(p.origin_unlisted_at>p.updated_at,false)
          OR (p.visibility='public' AND COALESCE(p.origin_unlisted_at=p.updated_at,false)))
        OR apub_quote_conflicts_with_post(p,NEW)
      );
  END IF;
  RETURN NULL;
END $$;


UPDATE apub_remote_posts SET audience_hidden=true
WHERE origin_verified AND visibility='unlisted' AND NOT audience_hidden AND origin_unlisted_at>updated_at;
