-- atlas:txmode none

BEGIN;
ALTER TABLE apub_remote_posts ADD COLUMN origin_narrowed_at timestamptz;
ALTER TABLE apub_remote_posts ADD COLUMN public_reply_initialized boolean NOT NULL DEFAULT false;
ALTER TABLE apub_remote_posts ADD COLUMN audience_hidden boolean NOT NULL DEFAULT false;
ALTER TABLE apub_remote_recipients ADD COLUMN public_reply boolean NOT NULL DEFAULT false;

CREATE TABLE apub_public_reply_counts (
  parent_id text NOT NULL,
  actor_id text NOT NULL,
  n bigint NOT NULL,
  PRIMARY KEY(parent_id,actor_id)
);
ALTER TABLE apub_reply_counts ADD COLUMN public_n bigint NOT NULL DEFAULT 0;

CREATE FUNCTION apub_project_post_audience() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='UPDATE' AND NEW.updated_at>OLD.updated_at AND NEW.updated_at>NEW.origin_narrowed_at THEN
    NEW.origin_narrowed_at:=NULL;
  END IF;
  NEW.public_reply_initialized:=true;
  NEW.audience_hidden:=NEW.origin_verified AND NEW.visibility='public' AND (
    COALESCE(NEW.origin_narrowed_at>=NEW.updated_at,false) OR EXISTS(
      SELECT 1 FROM apub_quote_originals q WHERE q.id=NEW.id AND q.actor_id=NEW.actor_id
        AND (q.updated_at>NEW.updated_at OR (q.updated_at=NEW.updated_at AND NOT q.superseded_by_public))
    )
  );
  RETURN NEW;
END $$;
CREATE TRIGGER apub_post_audience BEFORE INSERT OR UPDATE
  ON apub_remote_posts FOR EACH ROW EXECUTE FUNCTION apub_project_post_audience();

CREATE FUNCTION apub_sync_quote_audience() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='DELETE' THEN
    UPDATE apub_remote_posts SET audience_hidden=false WHERE id=OLD.id AND origin_verified AND visibility='public';
  ELSE
    UPDATE apub_remote_posts p SET audience_hidden=false WHERE p.id=NEW.id AND p.origin_verified AND p.visibility='public'
      AND p.audience_hidden IS DISTINCT FROM (
        COALESCE(p.origin_narrowed_at>=p.updated_at,false) OR (
          p.actor_id=NEW.actor_id AND (NEW.updated_at>p.updated_at OR (NEW.updated_at=p.updated_at AND NOT NEW.superseded_by_public))
        )
      );
  END IF;
  RETURN NULL;
END $$;
CREATE TRIGGER apub_quote_audience AFTER INSERT OR DELETE OR UPDATE OF actor_id,updated_at,superseded_by_public
  ON apub_quote_originals FOR EACH ROW EXECUTE FUNCTION apub_sync_quote_audience();

CREATE OR REPLACE FUNCTION set_apub_recipient_order() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE p apub_remote_posts%ROWTYPE;
BEGIN
  SELECT * INTO p FROM apub_remote_posts WHERE id=NEW.post_id FOR SHARE;
  IF p.parent_id IS NOT NULL THEN
    PERFORM pg_advisory_xact_lock(20880,(hashtextextended(p.parent_id,0) & 1023)::integer);
  END IF;
  NEW.parent_id:=p.parent_id;
  NEW.actor_id:=p.actor_id;
  NEW.published:=p.published;
  NEW.post_deleted:=p.deleted_at IS NOT NULL OR p.audience_hidden;
  NEW.public_reply:=p.origin_verified AND p.visibility='public' AND NOT NEW.post_deleted;
  NEW.reply_to_user:=EXISTS(SELECT 1 FROM home_posts WHERE id=p.parent_id AND user_id=NEW.user_id);
  RETURN NEW;
END $$;

CREATE OR REPLACE FUNCTION sync_apub_recipient_order() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE stripe integer; hidden boolean; is_public boolean;
BEGIN
  FOR stripe IN SELECT DISTINCT (hashtextextended(parent,0) & 1023)::integer
    FROM (VALUES(OLD.parent_id),(NEW.parent_id)) parents(parent) WHERE parent IS NOT NULL ORDER BY 1
  LOOP
    PERFORM pg_advisory_xact_lock(20880,stripe);
  END LOOP;
  hidden:=NEW.deleted_at IS NOT NULL OR NEW.audience_hidden;
  is_public:=NEW.origin_verified AND NEW.visibility='public' AND NOT hidden;
  UPDATE apub_remote_recipients r SET parent_id=NEW.parent_id,actor_id=NEW.actor_id,published=NEW.published,
    post_deleted=hidden,public_reply=is_public,
    reply_to_user=EXISTS(SELECT 1 FROM home_posts WHERE id=NEW.parent_id AND user_id=r.user_id)
  WHERE r.post_id=NEW.id AND (r.parent_id,r.actor_id,r.published,r.post_deleted,r.public_reply,r.reply_to_user) IS DISTINCT FROM
    (NEW.parent_id,NEW.actor_id,NEW.published,hidden,is_public,
      EXISTS(SELECT 1 FROM home_posts WHERE id=NEW.parent_id AND user_id=r.user_id));
  RETURN NULL;
END $$;
DROP TRIGGER apub_post_recipient_order ON apub_remote_posts;
CREATE TRIGGER apub_post_recipient_order AFTER UPDATE ON apub_remote_posts FOR EACH ROW
  WHEN ((OLD.actor_id,OLD.published,OLD.parent_id,OLD.deleted_at IS NOT NULL,OLD.audience_hidden,OLD.origin_verified,OLD.visibility,OLD.public_reply_initialized)
    IS DISTINCT FROM (NEW.actor_id,NEW.published,NEW.parent_id,NEW.deleted_at IS NOT NULL,NEW.audience_hidden,NEW.origin_verified,NEW.visibility,NEW.public_reply_initialized))
  EXECUTE FUNCTION sync_apub_recipient_order();

CREATE OR REPLACE FUNCTION maintain_apub_reply_counts() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE old_user text; old_parent text; old_actor text; old_public integer:=0;
        new_user text; new_parent text; new_actor text; new_public integer:=0; item record;
BEGIN
  IF TG_OP<>'INSERT' AND OLD.parent_id IS NOT NULL AND NOT OLD.post_deleted THEN
    old_user:=OLD.user_id; old_parent:=OLD.parent_id; old_actor:=OLD.actor_id; old_public:=OLD.public_reply::integer;
  END IF;
  IF TG_OP<>'DELETE' AND NEW.parent_id IS NOT NULL AND NOT NEW.post_deleted THEN
    new_user:=NEW.user_id; new_parent:=NEW.parent_id; new_actor:=NEW.actor_id; new_public:=NEW.public_reply::integer;
  END IF;
  IF (old_user,old_parent,old_actor,old_public) IS NOT DISTINCT FROM (new_user,new_parent,new_actor,new_public) THEN RETURN NULL; END IF;
  FOR item IN SELECT u,p,a,sum(delta)::bigint AS delta,sum(public_delta)::bigint AS public_delta FROM
    (VALUES(old_user,old_parent,old_actor,-1,-old_public),(new_user,new_parent,new_actor,1,new_public)) changes(u,p,a,delta,public_delta)
    WHERE u IS NOT NULL GROUP BY u,p,a ORDER BY u,p,a
  LOOP
    IF EXISTS(SELECT 1 FROM users WHERE id=item.u) THEN
      INSERT INTO apub_reply_counts(user_id,parent_id,actor_id,n,public_n) VALUES(item.u,item.p,item.a,item.delta,item.public_delta)
      ON CONFLICT(user_id,parent_id,actor_id) DO UPDATE
      SET n=apub_reply_counts.n+EXCLUDED.n,public_n=apub_reply_counts.public_n+EXCLUDED.public_n;
    END IF;
  END LOOP;
  RETURN NULL;
END $$;
DROP TRIGGER apub_reply_counts_change ON apub_remote_recipients;
CREATE TRIGGER apub_reply_counts_change AFTER INSERT OR DELETE OR UPDATE OF user_id,parent_id,actor_id,post_deleted,public_reply
  ON apub_remote_recipients FOR EACH ROW EXECUTE FUNCTION maintain_apub_reply_counts();

CREATE FUNCTION apub_count_public_replies() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE old_parent text; old_actor text; new_parent text; new_actor text; item record; stripe integer;
BEGIN
  IF TG_OP<>'INSERT' AND OLD.public_reply_initialized AND OLD.origin_verified AND OLD.visibility='public' AND OLD.deleted_at IS NULL AND NOT OLD.audience_hidden THEN
    old_parent:=OLD.parent_id; old_actor:=OLD.actor_id;
  END IF;
  IF TG_OP<>'DELETE' AND NEW.public_reply_initialized AND NEW.origin_verified AND NEW.visibility='public' AND NEW.deleted_at IS NULL AND NOT NEW.audience_hidden THEN
    new_parent:=NEW.parent_id; new_actor:=NEW.actor_id;
  END IF;
  IF (old_parent,old_actor) IS NOT DISTINCT FROM (new_parent,new_actor) THEN RETURN NULL; END IF;
  FOR stripe IN SELECT DISTINCT (hashtextextended(parent,0) & 1023)::integer
    FROM (VALUES(old_parent),(new_parent)) parents(parent) WHERE parent IS NOT NULL ORDER BY 1
  LOOP
    PERFORM pg_advisory_xact_lock(20880,stripe);
  END LOOP;
  FOR item IN SELECT p,a,sum(delta)::bigint AS delta FROM
    (VALUES(old_parent,old_actor,-1),(new_parent,new_actor,1)) changes(p,a,delta)
    WHERE p IS NOT NULL GROUP BY p,a HAVING sum(delta)<>0 ORDER BY p,a
  LOOP
    INSERT INTO apub_public_reply_counts(parent_id,actor_id,n) VALUES(item.p,item.a,item.delta)
    ON CONFLICT(parent_id,actor_id) DO UPDATE SET n=apub_public_reply_counts.n+EXCLUDED.n;
    DELETE FROM apub_public_reply_counts WHERE parent_id=item.p AND actor_id=item.a AND n=0;
  END LOOP;
  RETURN NULL;
END $$;
CREATE TRIGGER apub_post_public_counts AFTER INSERT OR DELETE OR UPDATE
  ON apub_remote_posts FOR EACH ROW EXECUTE FUNCTION apub_count_public_replies();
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
      WHERE p.id=ANY(batch) AND p.origin_verified AND p.visibility='public'
        AND NOT p.public_reply_initialized
      ORDER BY p.id FOR UPDATE OF p
    ) eligible;
    IF candidates IS NOT NULL THEN
      FOR stripe IN SELECT DISTINCT (hashtextextended(p.parent_id,0) & 1023)::integer
        FROM apub_remote_posts p WHERE p.id=ANY(candidates) AND p.parent_id IS NOT NULL ORDER BY 1
      LOOP
        PERFORM pg_advisory_xact_lock(20880,stripe);
      END LOOP;
      UPDATE apub_remote_posts p SET audience_hidden=false
      WHERE p.id=ANY(candidates) AND p.origin_verified AND p.visibility='public'
        AND NOT p.public_reply_initialized;
    END IF;
    COMMIT;
  END LOOP;
END $backfill$;
