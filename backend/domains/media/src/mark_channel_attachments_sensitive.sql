UPDATE attachments SET is_sensitive=true
WHERE channel_id BETWEEN $1 AND $1 AND NOT is_sensitive
