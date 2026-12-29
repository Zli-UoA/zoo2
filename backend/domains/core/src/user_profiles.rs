pub use repository::{
    expire_presence_and_status, record_activity, set_guest_kind, update_event_preferences,
    update_profile,
};

mod repository {
    pub async fn update_profile(
        tx: &mut toasty::Transaction<'_>,
        user_id: &str,
        patch: &str,
    ) -> Result<Option<serde_json::Value>, crate::resource_rows::Error> {
        crate::resource_rows::fetch(tx, "UPDATE users SET display_name=COALESCE($2::jsonb->>'display_name',display_name),status_text=COALESCE($2::jsonb->>'status_text',status_text),status_emoji=COALESCE($2::jsonb->>'status_emoji',status_emoji),status_expires_at=CASE WHEN $2::jsonb->>'status_expires_at' IS NOT NULL THEN NULLIF($2::jsonb->>'status_expires_at','')::timestamptz ELSE status_expires_at END,profile_fields=CASE WHEN $2::jsonb->'fields'<>'null'::jsonb THEN ($2::jsonb->'fields')::text ELSE profile_fields END,profile_rev=profile_rev+1,updated_at=CURRENT_TIMESTAMP WHERE id=$1 RETURNING json_build_object('id',id,'status_text',status_text,'status_emoji',status_emoji,'fields',profile_fields::jsonb)::text", &[user_id, patch]).await
    }

    pub async fn update_event_preferences(
        tx: &mut toasty::Transaction<'_>,
        user_id: &str,
        patch: &str,
    ) -> Result<(), toasty::Error> {
        toasty::sql::statement("INSERT INTO user_event_settings(user_id) VALUES($1) ON CONFLICT(user_id) DO UPDATE SET user_id=EXCLUDED.user_id").bind(user_id).exec(tx).await?;
        toasty::sql::statement("UPDATE user_event_settings SET preferences=CASE WHEN $2::jsonb->'preferences'<>'null'::jsonb THEN ($2::jsonb->'preferences')::text ELSE preferences END,presence_override=COALESCE($2::jsonb->>'presence',presence_override),presence=CASE WHEN $2::jsonb->>'presence'='away' THEN 'away' WHEN $2::jsonb->>'presence'='auto' THEN CASE WHEN active_until>now() THEN 'active' ELSE 'away' END ELSE presence END,dnd_until=CASE WHEN $2::jsonb->>'dnd_until' IS NOT NULL THEN NULLIF($2::jsonb->>'dnd_until','')::timestamptz ELSE dnd_until END WHERE user_id=$1").bind(user_id).bind(patch).exec(tx).await?;
        // Presence and pause are part of the own profile that clients order by `profile_rev`
        // (docs/user-status.md), so changing them is a new revision, once per save: a save that
        // also wrote the user's columns (`rev_taken`) already took it. Other preferences are not.
        toasty::sql::statement("UPDATE users SET profile_rev=profile_rev+1 WHERE id=$1 AND ($2::jsonb->>'presence' IS NOT NULL OR $2::jsonb->>'dnd_until' IS NOT NULL) AND NOT COALESCE(($2::jsonb->>'rev_taken')::boolean,false)").bind(user_id).bind(patch).exec(tx).await?;
        Ok(())
    }

    /// Extend activity by `seconds` from now. Another device's later deadline is kept.
    pub async fn record_activity(
        tx: &mut toasty::Transaction<'_>,
        user_id: &str,
        seconds: u32,
    ) -> Result<Option<serde_json::Value>, crate::resource_rows::Error> {
        crate::resource_rows::fetch(tx, "INSERT INTO user_event_settings(user_id,presence,active_until) VALUES($1,'active',now()+make_interval(secs=>$2::int)) ON CONFLICT(user_id) DO UPDATE SET active_until=GREATEST(user_event_settings.active_until,EXCLUDED.active_until),presence=CASE WHEN user_event_settings.presence_override='away' THEN 'away' ELSE 'active' END RETURNING json_build_object('presence',presence)::text", &[user_id, &seconds.to_string()]).await
    }

    pub async fn set_guest_kind(
        tx: &mut toasty::Transaction<'_>,
        user_id: &str,
        kind: &str,
    ) -> Result<Option<serde_json::Value>, crate::resource_rows::Error> {
        crate::resource_rows::fetch(tx, "UPDATE users SET guest_kind=$2 WHERE id=$1 AND NOT is_bot RETURNING json_build_object('id',id,'guest_kind',guest_kind)::text", &[user_id, kind]).await
    }
    /// One batch of clock-driven expiry: at most `limit` expired active presences, notification
    /// pauses and statuses each, oldest deadline first through the partial expiry indexes.
    /// Rows locked by a concurrent heartbeat or save are skipped (they are being rewritten anyway)
    /// and taken by a later batch. Every changed row fires the App event triggers (about 30 ms a
    /// row with a busy App), so the caller commits each batch on its own to keep the row locks
    /// short, and repeats while this returns true (some kind filled its batch).
    pub async fn expire_presence_and_status(
        tx: &mut toasty::Transaction<'_>,
        limit: u32,
    ) -> Result<bool, crate::resource_rows::Error> {
        let batch = limit.to_string();
        let mut more = false;
        // Each kind reads at most 4 x `limit` expired rows in deadline order, locks up to
        // `limit` of those not in use, and changes them. Rows in use (a heartbeat or save holding
        // them) are skipped without waiting and stay first in line for the next tick, so the scan
        // stays bounded however many rows are locked. `FOR NO KEY UPDATE` does not block the
        // `FOR KEY SHARE` of foreign keys (posting a message checks its author in `users`).
        for sql in [
            "WITH candidates AS MATERIALIZED (SELECT user_id FROM user_event_settings WHERE presence='active' AND active_until IS NOT NULL AND active_until<=now() ORDER BY active_until LIMIT $1::int*4), picked AS (SELECT user_id FROM user_event_settings WHERE user_id IN (SELECT user_id FROM candidates) AND presence='active' AND active_until IS NOT NULL AND active_until<=now() ORDER BY active_until LIMIT $1::int FOR NO KEY UPDATE SKIP LOCKED), done AS (UPDATE user_event_settings SET presence='away' WHERE user_id IN (SELECT user_id FROM picked) AND presence='active' AND active_until IS NOT NULL AND active_until<=now() RETURNING 1) SELECT json_build_object('n',count(*))::text FROM done",
            "WITH candidates AS MATERIALIZED (SELECT user_id FROM user_event_settings WHERE dnd_until IS NOT NULL AND dnd_until<=now() ORDER BY dnd_until LIMIT $1::int*4), picked AS (SELECT user_id FROM user_event_settings WHERE user_id IN (SELECT user_id FROM candidates) AND dnd_until IS NOT NULL AND dnd_until<=now() ORDER BY dnd_until LIMIT $1::int FOR NO KEY UPDATE SKIP LOCKED), done AS (UPDATE user_event_settings SET dnd_until=NULL WHERE user_id IN (SELECT user_id FROM picked) AND dnd_until IS NOT NULL AND dnd_until<=now() RETURNING 1) SELECT json_build_object('n',count(*))::text FROM done",
            "WITH candidates AS MATERIALIZED (SELECT id FROM users WHERE status_expires_at IS NOT NULL AND status_expires_at<=now() ORDER BY status_expires_at LIMIT $1::int*4), picked AS (SELECT id FROM users WHERE id IN (SELECT id FROM candidates) AND status_expires_at IS NOT NULL AND status_expires_at<=now() ORDER BY status_expires_at LIMIT $1::int FOR NO KEY UPDATE SKIP LOCKED), done AS (UPDATE users SET status_text='',status_emoji='',status_expires_at=NULL WHERE id IN (SELECT id FROM picked) AND status_expires_at IS NOT NULL AND status_expires_at<=now() RETURNING 1) SELECT json_build_object('n',count(*))::text FROM done",
        ] {
            let done = crate::resource_rows::fetch(tx, sql, &[&batch])
                .await?
                .and_then(|row| row["n"].as_u64())
                .unwrap_or(0);
            more |= done >= u64::from(limit);
        }
        Ok(more)
    }
}
