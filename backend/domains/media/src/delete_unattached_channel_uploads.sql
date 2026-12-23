DELETE FROM attachments
WHERE channel_id BETWEEN $1 AND $1 AND message_id IS NULL
RETURNING storage_key
