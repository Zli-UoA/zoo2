CREATE OR REPLACE FUNCTION apub_project_post_audience() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='UPDATE' AND NEW.updated_at>OLD.updated_at AND NEW.updated_at>NEW.origin_narrowed_at THEN
    NEW.origin_narrowed_at:=NULL;
  END IF;
  NEW.audience_hidden:=NEW.origin_verified AND (
    (NEW.visibility IN ('public','unlisted') AND COALESCE(NEW.origin_narrowed_at>=NEW.updated_at,false)) OR (NEW.visibility='public' AND EXISTS(
      SELECT 1 FROM apub_quote_originals q WHERE q.id=NEW.id AND q.actor_id=NEW.actor_id
        AND (q.updated_at>NEW.updated_at OR (q.updated_at=NEW.updated_at AND NOT q.superseded_by_public))
    ))
  );
  RETURN NEW;
END $$;
