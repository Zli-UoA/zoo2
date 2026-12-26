-- A closed one-owner range keeps the unread index usable even when the generic
-- equality estimate assumes that each owner holds half the table. Materialize
-- locked TIDs before updating so a hash join cannot rescan unrelated owners.
WITH locked AS MATERIALIZED (
    SELECT ctid FROM notification_events
    WHERE user_id BETWEEN $1 AND $1 AND NOT is_read
      AND ($2 = '' OR source = $2) AND ($3 = '' OR channel_id = $3)
    ORDER BY id FOR UPDATE
)
UPDATE notification_events e SET is_read = true
WHERE e.ctid = ANY(ARRAY(SELECT ctid FROM locked))
RETURNING e.source, e.id
