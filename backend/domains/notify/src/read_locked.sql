-- A separate READ COMMITTED statement sees versions committed while FOR UPDATE
-- waited. These physical addresses are valid only while this transaction holds the locks.
UPDATE notification_events SET is_read = true
WHERE ctid = ANY(ARRAY(SELECT unnest($1::text::tid[])))
RETURNING source, id, in_app_only
