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
        crate::resource_rows::fetch(tx, "UPDATE users SET display_name=COALESCE($2::jsonb->>'display_name',display_name),status_text=COALESCE($2::jsonb->>'status_text',status_text),status_emoji=COALESCE($2::jsonb->>'status_emoji',status_emoji),status_expires_at=CASE WHEN $2::jsonb->>'status_expires_at' IS NOT NULL THEN NULLIF($2::jsonb->>'status_expires_at','')::timestamptz ELSE status_expires_at END,profile_fields=CASE WHEN $2::jsonb->'fields'<>'null'::jsonb THEN ($2::jsonb->'fields')::text ELSE profile_fields END,updated_at=CURRENT_TIMESTAMP WHERE id=$1 RETURNING json_build_object('id',id,'status_text',status_text,'status_emoji',status_emoji,'fields',profile_fields::jsonb)::text", &[user_id, patch]).await
    }

    pub async fn update_event_preferences(
        tx: &mut toasty::Transaction<'_>,
        user_id: &str,
        patch: &str,
    ) -> Result<(), toasty::Error> {
        toasty::sql::statement("INSERT INTO user_event_settings(user_id) VALUES($1) ON CONFLICT(user_id) DO UPDATE SET user_id=EXCLUDED.user_id").bind(user_id).exec(tx).await?;
        toasty::sql::statement("UPDATE user_event_settings SET preferences=CASE WHEN $2::jsonb->'preferences'<>'null'::jsonb THEN ($2::jsonb->'preferences')::text ELSE preferences END,presence_override=COALESCE($2::jsonb->>'presence',presence_override),presence=CASE WHEN $2::jsonb->>'presence'='away' THEN 'away' WHEN $2::jsonb->>'presence'='auto' THEN CASE WHEN active_until>now() THEN 'active' ELSE 'away' END ELSE presence END,dnd_until=CASE WHEN $2::jsonb->>'dnd_until' IS NOT NULL THEN NULLIF($2::jsonb->>'dnd_until','')::timestamptz ELSE dnd_until END WHERE user_id=$1").bind(user_id).bind(patch).exec(tx).await?;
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
    pub async fn expire_presence_and_status(
        tx: &mut toasty::Transaction<'_>,
    ) -> Result<(), toasty::Error> {
        toasty::sql::statement("UPDATE user_event_settings SET presence='away' WHERE presence='active' AND active_until<=now()").exec(tx).await?;
        toasty::sql::statement(
            "UPDATE user_event_settings SET dnd_until=NULL WHERE dnd_until<=now()",
        )
        .exec(tx)
        .await?;
        toasty::sql::statement("UPDATE users SET status_text='',status_emoji='',status_expires_at=NULL WHERE status_expires_at<=now()").exec(tx).await?;
        Ok(())
    }
}
