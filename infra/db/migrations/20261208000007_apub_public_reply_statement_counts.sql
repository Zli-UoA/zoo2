DROP TRIGGER apub_post_public_counts ON apub_remote_posts;
DROP FUNCTION apub_count_public_replies();

CREATE FUNCTION apub_count_public_reply_changes() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE changes text; item record;
BEGIN
  -- Transition tables collapse bulk changes before touching the same counter.
  IF TG_OP='INSERT' THEN
    changes:='SELECT parent_id,actor_id,1 AS delta FROM new_posts
      WHERE origin_verified AND visibility=''public'' AND deleted_at IS NULL AND NOT audience_hidden';
  ELSIF TG_OP='DELETE' THEN
    changes:='SELECT parent_id,actor_id,-1 AS delta FROM old_posts
      WHERE origin_verified AND visibility=''public'' AND deleted_at IS NULL AND NOT audience_hidden';
  ELSE
    changes:='SELECT parent_id,actor_id,1 AS delta FROM new_posts
      WHERE origin_verified AND visibility=''public'' AND deleted_at IS NULL AND NOT audience_hidden
      UNION ALL
      SELECT parent_id,actor_id,-1 AS delta FROM old_posts
      WHERE origin_verified AND visibility=''public'' AND deleted_at IS NULL AND NOT audience_hidden';
  END IF;
  FOR item IN EXECUTE 'SELECT parent_id,actor_id,sum(delta)::bigint AS delta
    FROM (' || changes || ') posts WHERE parent_id IS NOT NULL
    GROUP BY parent_id,actor_id HAVING sum(delta)<>0
    ORDER BY (hashtextextended(parent_id,0) & 1023),parent_id,actor_id'
  LOOP
    PERFORM pg_advisory_xact_lock(20880,(hashtextextended(item.parent_id,0) & 1023)::integer);
    INSERT INTO apub_public_reply_counts(parent_id,actor_id,n)
    VALUES(item.parent_id,item.actor_id,item.delta)
    ON CONFLICT(parent_id,actor_id) DO UPDATE SET n=apub_public_reply_counts.n+EXCLUDED.n;
    DELETE FROM apub_public_reply_counts
    WHERE parent_id=item.parent_id AND actor_id=item.actor_id AND n=0;
  END LOOP;
  RETURN NULL;
END $$;
CREATE TRIGGER apub_post_public_counts_insert AFTER INSERT ON apub_remote_posts
  REFERENCING NEW TABLE AS new_posts FOR EACH STATEMENT EXECUTE FUNCTION apub_count_public_reply_changes();
CREATE TRIGGER apub_post_public_counts_update AFTER UPDATE ON apub_remote_posts
  REFERENCING OLD TABLE AS old_posts NEW TABLE AS new_posts
  FOR EACH STATEMENT EXECUTE FUNCTION apub_count_public_reply_changes();
CREATE TRIGGER apub_post_public_counts_delete AFTER DELETE ON apub_remote_posts
  REFERENCING OLD TABLE AS old_posts FOR EACH STATEMENT EXECUTE FUNCTION apub_count_public_reply_changes();

DROP TRIGGER apub_post_audience ON apub_remote_posts;
CREATE OR REPLACE FUNCTION apub_project_post_audience() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='UPDATE' AND NEW.updated_at>OLD.updated_at AND NEW.updated_at>NEW.origin_narrowed_at THEN
    NEW.origin_narrowed_at:=NULL;
  END IF;
  NEW.audience_hidden:=NEW.origin_verified AND NEW.visibility='public' AND (
    COALESCE(NEW.origin_narrowed_at>=NEW.updated_at,false) OR EXISTS(
      SELECT 1 FROM apub_quote_originals q WHERE q.id=NEW.id AND q.actor_id=NEW.actor_id
        AND (q.updated_at>NEW.updated_at OR (q.updated_at=NEW.updated_at AND NOT q.superseded_by_public))
    )
  );
  RETURN NEW;
END $$;
CREATE TRIGGER apub_post_audience BEFORE INSERT OR UPDATE OF origin_verified,visibility,updated_at,origin_narrowed_at,audience_hidden,actor_id
  ON apub_remote_posts FOR EACH ROW EXECUTE FUNCTION apub_project_post_audience();

DROP TRIGGER apub_post_recipient_order ON apub_remote_posts;
CREATE TRIGGER apub_post_recipient_order AFTER UPDATE ON apub_remote_posts FOR EACH ROW
  WHEN ((OLD.actor_id,OLD.published,OLD.parent_id,OLD.deleted_at IS NOT NULL,OLD.audience_hidden,OLD.origin_verified,OLD.visibility)
    IS DISTINCT FROM (NEW.actor_id,NEW.published,NEW.parent_id,NEW.deleted_at IS NOT NULL,NEW.audience_hidden,NEW.origin_verified,NEW.visibility))
  EXECUTE FUNCTION sync_apub_recipient_order();

ALTER TABLE apub_remote_posts DROP COLUMN public_reply_initialized;
