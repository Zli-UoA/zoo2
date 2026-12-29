pub use repository::{
    expire_presence_and_status, record_activity, set_guest_kind, update_event_preferences,
    update_profile, update_time_zone,
};

mod repository {
    /// Where each kind of expiry goes on: the (deadline, key) of the last row handled or scanned.
    /// Per process; each backend keeps its own, and SKIP LOCKED keeps them apart.
    static EXPIRY_CURSORS: std::sync::Mutex<[Option<(String, String)>; 3]> =
        std::sync::Mutex::new([None, None, None]);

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
        // `dnd_resumed_at` belongs to the latest pause: a new pause clears it, and ending a pause
        // that is still running (resuming early) records the server's time. That time is taken
        // once, after the row locks (the user row by the caller, this row by the INSERT above), so
        // a save that waited past the deadline does not count as resuming early. A pause that runs out
        // on its own leaves it null, and so does resuming when no pause is running.
        toasty::sql::statement("UPDATE user_event_settings SET preferences=CASE WHEN $2::jsonb->'preferences'<>'null'::jsonb THEN ($2::jsonb->'preferences')::text ELSE preferences END,presence_override=COALESCE($2::jsonb->>'presence',presence_override),presence=CASE WHEN $2::jsonb->>'presence'='away' THEN 'away' WHEN $2::jsonb->>'presence'='auto' THEN CASE WHEN active_until>now() THEN 'active' ELSE 'away' END ELSE presence END,dnd_until=CASE WHEN $2::jsonb->>'dnd_until' IS NOT NULL THEN NULLIF($2::jsonb->>'dnd_until','')::timestamptz ELSE dnd_until END,dnd_resumed_at=CASE WHEN $2::jsonb->>'dnd_until' IS NULL THEN dnd_resumed_at WHEN NULLIF($2::jsonb->>'dnd_until','')::timestamptz>c.at THEN NULL WHEN dnd_until>c.at THEN c.at ELSE dnd_resumed_at END FROM (SELECT clock_timestamp() AS at) c WHERE user_id=$1").bind(user_id).bind(patch).exec(tx).await?;
        // Presence and pause are part of the own profile that clients order by `profile_rev`
        // (docs/user-status.md), so changing them is a new revision, once per save: a save that
        // also wrote the user's columns (`rev_taken`) already took it. Other preferences are not.
        toasty::sql::statement("UPDATE users SET profile_rev=profile_rev+1 WHERE id=$1 AND ($2::jsonb->>'presence' IS NOT NULL OR $2::jsonb->>'dnd_until' IS NOT NULL) AND NOT COALESCE(($2::jsonb->>'rev_taken')::boolean,false)").bind(user_id).bind(patch).exec(tx).await?;
        Ok(())
    }

    /// Save the own time zone (an IANA name the caller validated). `automatic` Some switches the
    /// mode and saves the name with it. None is an automatic detection: it is applied only while
    /// the mode is automatic (no row is automatic), so a late detection never overwrites a name
    /// chosen by hand. One primary-key probe and at most one row written; an unchanged detection
    /// writes nothing. `users` is not touched, so the roster Shape and `profile_rev` stay as they
    /// are. Returns whether a row was written.
    pub async fn update_time_zone(
        tx: &mut toasty::Transaction<'_>,
        user_id: &str,
        time_zone: &str,
        automatic: Option<bool>,
    ) -> Result<bool, crate::resource_rows::Error> {
        let automatic = automatic.map(|a| a.to_string()).unwrap_or_default();
        let row = crate::resource_rows::fetch(tx, "WITH saved AS (INSERT INTO user_time_zones(user_id,time_zone,automatic) VALUES($1,$2,COALESCE(NULLIF($3,'')::boolean,true)) ON CONFLICT(user_id) DO UPDATE SET time_zone=EXCLUDED.time_zone,automatic=EXCLUDED.automatic,updated_at=now() WHERE NULLIF($3,'') IS NOT NULL AND (user_time_zones.time_zone,user_time_zones.automatic) IS DISTINCT FROM (EXCLUDED.time_zone,EXCLUDED.automatic) OR NULLIF($3,'') IS NULL AND user_time_zones.automatic AND user_time_zones.time_zone<>EXCLUDED.time_zone RETURNING 1) SELECT json_build_object('n',(SELECT count(*) FROM saved))::text", &[user_id, time_zone, &automatic]).await?;
        Ok(row.is_some_and(|r| r["n"].as_u64().unwrap_or(0) > 0))
    }

    /// Extend activity by `seconds` from now. Another device's later deadline is kept. The answer
    /// keeps `presence` as before: `away` only while away is set by hand (on any device), else
    /// `active`. `effective_presence` is the presence as readers see it once the row is written:
    /// a short extension that ran out while the save waited for the row lock is `away` there
    /// (automatic, not manual; the deadline itself is not moved).
    pub async fn record_activity(
        tx: &mut toasty::Transaction<'_>,
        user_id: &str,
        seconds: u32,
    ) -> Result<Option<serde_json::Value>, crate::resource_rows::Error> {
        crate::resource_rows::fetch(tx, "INSERT INTO user_event_settings(user_id,presence,active_until) VALUES($1,'active',now()+make_interval(secs=>$2::int)) ON CONFLICT(user_id) DO UPDATE SET active_until=GREATEST(user_event_settings.active_until,EXCLUDED.active_until),presence=CASE WHEN user_event_settings.presence_override='away' THEN 'away' ELSE 'active' END RETURNING json_build_object('presence',presence,'effective_presence',CASE WHEN presence='active' AND active_until<=clock_timestamp() THEN 'away' ELSE presence END)::text", &[user_id, &seconds.to_string()]).await
    }

    pub async fn set_guest_kind(
        tx: &mut toasty::Transaction<'_>,
        user_id: &str,
        kind: &str,
    ) -> Result<Option<serde_json::Value>, crate::resource_rows::Error> {
        crate::resource_rows::fetch(tx, "UPDATE users SET guest_kind=$2 WHERE id=$1 AND NOT is_bot RETURNING json_build_object('id',id,'guest_kind',guest_kind)::text", &[user_id, kind]).await
    }
    /// One batch of clock-driven expiry: at most `limit` expired active presences, notification
    /// pauses and statuses each, in (deadline, key) order through the partial expiry indexes.
    /// Every changed row fires the App event triggers (30-70 ms a row with a busy App), so the
    /// caller commits each batch on its own to keep the row locks short, and repeats while this
    /// returns true.
    ///
    /// Each kind reads at most 4 x `limit` expired rows after its cursor, locks up to `limit` of
    /// those not in use and changes them, so the scan stays bounded however many rows are locked.
    /// Rows in use (a heartbeat or save holding them) are skipped without waiting. The cursor then
    /// moves past what was handled or scanned, so rows behind a run of locked rows still expire;
    /// when a scan reaches the end the next tick starts over, which takes the skipped rows again.
    /// `FOR NO KEY UPDATE` does not block the `FOR KEY SHARE` of foreign keys (posting a message
    /// checks its author in `users`).
    pub async fn expire_presence_and_status(
        tx: &mut toasty::Transaction<'_>,
        limit: u32,
    ) -> Result<bool, crate::resource_rows::Error> {
        // Separate statements for the first read and for going on from a cursor, so that the
        // cursor's row comparison is always an index condition (also in a generic plan).
        const FIRST: [&str; 3] = [
            "WITH candidates AS MATERIALIZED (SELECT user_id AS key,active_until AS deadline FROM user_event_settings WHERE presence='active' AND active_until IS NOT NULL AND active_until<=now() ORDER BY active_until,user_id LIMIT $1::int*4), picked AS (SELECT user_id AS key,active_until AS deadline FROM user_event_settings WHERE user_id IN (SELECT key FROM candidates) AND presence='active' AND active_until IS NOT NULL AND active_until<=now() ORDER BY active_until,user_id LIMIT $1::int FOR NO KEY UPDATE SKIP LOCKED), done AS (UPDATE user_event_settings SET presence='away' WHERE user_id IN (SELECT key FROM picked) AND presence='active' AND active_until IS NOT NULL AND active_until<=now() RETURNING 1) SELECT json_build_object('n',(SELECT count(*) FROM done),'scanned',(SELECT count(*) FROM candidates),'last_picked',(SELECT json_build_array(deadline::text,key) FROM picked ORDER BY deadline DESC,key DESC LIMIT 1),'last_scanned',(SELECT json_build_array(deadline::text,key) FROM candidates ORDER BY deadline DESC,key DESC LIMIT 1))::text",
            "WITH candidates AS MATERIALIZED (SELECT user_id AS key,dnd_until AS deadline FROM user_event_settings WHERE dnd_until IS NOT NULL AND dnd_until<=now() ORDER BY dnd_until,user_id LIMIT $1::int*4), picked AS (SELECT user_id AS key,dnd_until AS deadline FROM user_event_settings WHERE user_id IN (SELECT key FROM candidates) AND dnd_until IS NOT NULL AND dnd_until<=now() ORDER BY dnd_until,user_id LIMIT $1::int FOR NO KEY UPDATE SKIP LOCKED), done AS (UPDATE user_event_settings SET dnd_until=NULL WHERE user_id IN (SELECT key FROM picked) AND dnd_until IS NOT NULL AND dnd_until<=now() RETURNING 1) SELECT json_build_object('n',(SELECT count(*) FROM done),'scanned',(SELECT count(*) FROM candidates),'last_picked',(SELECT json_build_array(deadline::text,key) FROM picked ORDER BY deadline DESC,key DESC LIMIT 1),'last_scanned',(SELECT json_build_array(deadline::text,key) FROM candidates ORDER BY deadline DESC,key DESC LIMIT 1))::text",
            "WITH candidates AS MATERIALIZED (SELECT id AS key,status_expires_at AS deadline FROM users WHERE status_expires_at IS NOT NULL AND status_expires_at<=now() ORDER BY status_expires_at,id LIMIT $1::int*4), picked AS (SELECT id AS key,status_expires_at AS deadline FROM users WHERE id IN (SELECT key FROM candidates) AND status_expires_at IS NOT NULL AND status_expires_at<=now() ORDER BY status_expires_at,id LIMIT $1::int FOR NO KEY UPDATE SKIP LOCKED), done AS (UPDATE users SET status_text='',status_emoji='',status_expires_at=NULL WHERE id IN (SELECT key FROM picked) AND status_expires_at IS NOT NULL AND status_expires_at<=now() RETURNING 1) SELECT json_build_object('n',(SELECT count(*) FROM done),'scanned',(SELECT count(*) FROM candidates),'last_picked',(SELECT json_build_array(deadline::text,key) FROM picked ORDER BY deadline DESC,key DESC LIMIT 1),'last_scanned',(SELECT json_build_array(deadline::text,key) FROM candidates ORDER BY deadline DESC,key DESC LIMIT 1))::text",
        ];
        const AFTER: [&str; 3] = [
            "WITH candidates AS MATERIALIZED (SELECT user_id AS key,active_until AS deadline FROM user_event_settings WHERE presence='active' AND active_until IS NOT NULL AND active_until<=now() AND (active_until,user_id)>($2::timestamptz,$3) ORDER BY active_until,user_id LIMIT $1::int*4), picked AS (SELECT user_id AS key,active_until AS deadline FROM user_event_settings WHERE user_id IN (SELECT key FROM candidates) AND presence='active' AND active_until IS NOT NULL AND active_until<=now() ORDER BY active_until,user_id LIMIT $1::int FOR NO KEY UPDATE SKIP LOCKED), done AS (UPDATE user_event_settings SET presence='away' WHERE user_id IN (SELECT key FROM picked) AND presence='active' AND active_until IS NOT NULL AND active_until<=now() RETURNING 1) SELECT json_build_object('n',(SELECT count(*) FROM done),'scanned',(SELECT count(*) FROM candidates),'last_picked',(SELECT json_build_array(deadline::text,key) FROM picked ORDER BY deadline DESC,key DESC LIMIT 1),'last_scanned',(SELECT json_build_array(deadline::text,key) FROM candidates ORDER BY deadline DESC,key DESC LIMIT 1))::text",
            "WITH candidates AS MATERIALIZED (SELECT user_id AS key,dnd_until AS deadline FROM user_event_settings WHERE dnd_until IS NOT NULL AND dnd_until<=now() AND (dnd_until,user_id)>($2::timestamptz,$3) ORDER BY dnd_until,user_id LIMIT $1::int*4), picked AS (SELECT user_id AS key,dnd_until AS deadline FROM user_event_settings WHERE user_id IN (SELECT key FROM candidates) AND dnd_until IS NOT NULL AND dnd_until<=now() ORDER BY dnd_until,user_id LIMIT $1::int FOR NO KEY UPDATE SKIP LOCKED), done AS (UPDATE user_event_settings SET dnd_until=NULL WHERE user_id IN (SELECT key FROM picked) AND dnd_until IS NOT NULL AND dnd_until<=now() RETURNING 1) SELECT json_build_object('n',(SELECT count(*) FROM done),'scanned',(SELECT count(*) FROM candidates),'last_picked',(SELECT json_build_array(deadline::text,key) FROM picked ORDER BY deadline DESC,key DESC LIMIT 1),'last_scanned',(SELECT json_build_array(deadline::text,key) FROM candidates ORDER BY deadline DESC,key DESC LIMIT 1))::text",
            "WITH candidates AS MATERIALIZED (SELECT id AS key,status_expires_at AS deadline FROM users WHERE status_expires_at IS NOT NULL AND status_expires_at<=now() AND (status_expires_at,id)>($2::timestamptz,$3) ORDER BY status_expires_at,id LIMIT $1::int*4), picked AS (SELECT id AS key,status_expires_at AS deadline FROM users WHERE id IN (SELECT key FROM candidates) AND status_expires_at IS NOT NULL AND status_expires_at<=now() ORDER BY status_expires_at,id LIMIT $1::int FOR NO KEY UPDATE SKIP LOCKED), done AS (UPDATE users SET status_text='',status_emoji='',status_expires_at=NULL WHERE id IN (SELECT key FROM picked) AND status_expires_at IS NOT NULL AND status_expires_at<=now() RETURNING 1) SELECT json_build_object('n',(SELECT count(*) FROM done),'scanned',(SELECT count(*) FROM candidates),'last_picked',(SELECT json_build_array(deadline::text,key) FROM picked ORDER BY deadline DESC,key DESC LIMIT 1),'last_scanned',(SELECT json_build_array(deadline::text,key) FROM candidates ORDER BY deadline DESC,key DESC LIMIT 1))::text",
        ];
        let batch = limit.to_string();
        let mut more = false;
        for kind in 0..3 {
            let cursor = EXPIRY_CURSORS.lock().unwrap()[kind].clone();
            let row = match &cursor {
                None => crate::resource_rows::fetch(tx, FIRST[kind], &[&batch]).await?,
                Some((after, key)) => {
                    crate::resource_rows::fetch(tx, AFTER[kind], &[&batch, after, key]).await?
                }
            }
            .unwrap_or_default();
            let count = |name: &str| row[name].as_u64().unwrap_or(0);
            let position = |name: &str| {
                row[name].as_array().and_then(|pair| {
                    Some((
                        pair.first()?.as_str()?.to_owned(),
                        pair.get(1)?.as_str()?.to_owned(),
                    ))
                })
            };
            let next = if count("n") >= u64::from(limit) {
                // Full batch: go on after the last changed row (skipped rows before it come back
                // when the cursor starts over).
                more = true;
                position("last_picked")
            } else if count("scanned") >= u64::from(limit) * 4 {
                // Everything not in use among the candidates is done; go on after them.
                more = true;
                position("last_scanned")
            } else {
                // The scan reached the end: the next tick starts over and takes the rows skipped
                // before (not this one, so rows that stay locked are not scanned in a loop).
                None
            };
            EXPIRY_CURSORS.lock().unwrap()[kind] = next;
        }
        Ok(more)
    }
}
