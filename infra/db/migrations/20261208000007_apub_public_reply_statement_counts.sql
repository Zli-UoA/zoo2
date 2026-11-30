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
