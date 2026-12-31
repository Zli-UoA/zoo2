pub(super) const READ: &str =
    "SELECT keywords::text FROM user_notification_keywords WHERE user_id=$1";
pub(super) const LOCK: &str = "SELECT '{}'::text FROM users WHERE id=$1 AND NOT is_deactivated AND NOT is_bot FOR NO KEY UPDATE";
pub(super) const SAVE: &str =
    "INSERT INTO user_notification_keywords (user_id,keywords) VALUES ($1,$2::jsonb)
    ON CONFLICT (user_id) DO UPDATE SET keywords=EXCLUDED.keywords";
pub(super) const DELETE: &str = "DELETE FROM user_notification_keywords WHERE user_id=$1";

// Keep the channel's eligible IDs on the outside of the join, even in a generic plan.
// Each lookup is unique. No scan of other accounts, messages or channels.
pub(super) const CANDIDATES: &str =
    "SELECT json_build_object('user_id',ids.id,'keywords',k.keywords)::text
    FROM jsonb_array_elements_text($1::jsonb) AS ids(id)
    CROSS JOIN LATERAL (
        SELECT keywords FROM user_notification_keywords WHERE user_id=ids.id LIMIT 1
    ) k";
