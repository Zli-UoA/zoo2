(p.origin_verified AND p.visibility='public' AND (
  ($7<>'' AND p.actor_id=$7) OR $6<>'' OR /* linked_remote_ids */ false
))
OR (
  EXISTS(SELECT 1 FROM apub_remote_recipients WHERE post_id=p.id AND user_id=$1 OFFSET 0)
  AND (
    p.actor_id IN (SELECT actor_id FROM apub_follows WHERE user_id=$1 AND direction='outgoing' AND accepted)
    OR EXISTS(SELECT 1 FROM home_posts parent WHERE parent.id=p.parent_id AND parent.user_id=$1 OFFSET 0)
  )
)
