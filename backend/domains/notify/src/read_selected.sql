-- Lock one primary-key match at a time, in the same order as read_all.
-- Keep ownership as a filter. With a rare owner, equality can otherwise make
-- the planner scan the entire owner index once per requested ID.
WITH locked AS MATERIALIZED (
    SELECT target.ctid
    FROM (SELECT DISTINCT value FROM jsonb_array_elements_text($2::jsonb) ORDER BY value) ids
    CROSS JOIN LATERAL (
        SELECT e.ctid FROM notification_events e
        WHERE e.id = ids.value AND e.user_id IS NOT DISTINCT FROM $1 AND NOT e.is_read
          AND ($3 = '' OR e.source = $3) AND ($4 = '' OR e.channel_id = $4)
        FOR UPDATE
    ) target
)
UPDATE notification_events e SET is_read = true
FROM locked WHERE e.ctid = locked.ctid
RETURNING e.source, e.id
