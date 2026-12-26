//! Per-user federation display names; local chat names remain independent.
use super::*;
use serde::Deserialize;

#[derive(Deserialize)]
pub struct ProfileInput {
    display_name: String,
    #[serde(default)]
    summary: String,
}
fn display_name(value: &str) -> Result<&str, AppError> {
    let value = value.trim();
    if value.chars().count() > 100 || value.chars().any(char::is_control) {
        return Err(AppError::BadRequest(
            "ActivityPub display name must be at most 100 characters without control characters"
                .into(),
        ));
    }
    Ok(value)
}
pub async fn read(state: Context, user: Viewer) -> Result<Value, AppError> {
    let mut db = state.db.clone();
    let mut tx = db.transaction().await?;
    let mut profile = one(&mut tx,"SELECT json_build_object('display_name',COALESCE(p.display_name,''),'default_display_name',u.display_name,'summary',COALESCE(p.summary,''))::text FROM users u LEFT JOIN apub_profiles p ON p.user_id=u.id WHERE u.id=$1",&[&user.id]).await?;
    profile["federation_enabled"] = Value::Bool(base_url().is_ok());
    Ok(profile)
}
pub async fn update(state: Context, user: Viewer, input: ProfileInput) -> Result<Value, AppError> {
    let name = display_name(&input.display_name)?;
    if input.summary.chars().count() > 1000 || input.summary.contains('\0') {
        return Err(AppError::BadRequest(
            "Bio must be at most 1000 characters".into(),
        ));
    }
    let mut db = state.db.clone();
    let mut tx = db.transaction().await?;
    toasty::sql::statement("INSERT INTO apub_profiles(user_id,display_name,summary) VALUES($1,NULLIF($2,''),$3) ON CONFLICT(user_id) DO UPDATE SET display_name=EXCLUDED.display_name,summary=EXCLUDED.summary")
        .bind(user.id.as_str()).bind(name).bind(input.summary.as_str()).exec(&mut tx).await?;
    toasty::sql::statement("SELECT enqueue_apub_actor_update($1)")
        .bind(user.id.as_str())
        .exec(&mut tx)
        .await?;
    tx.commit().await?;
    read(state, user).await
}

testable! {
// Expand a coalesced Actor change into the existing ordered delivery queue.
// Generate keys before locking the pending row so a small DB pool can progress.
async fn queue_next_update(state: &Context, stop: Stop<'_>) -> Result<bool, AppError> {
    let mut db = state.db.clone();
    let mut tx = db.transaction().await?;
    let candidates = query(&mut tx,
        "SELECT json_build_object('id',user_id)::text FROM apub_actor_updates ORDER BY queued_at,user_id LIMIT 1", &[]).await?;
    tx.commit().await?;
    if stopping(stop) {
        return Ok(false);
    }
    let Some(candidate) = candidates.first() else {
        return Ok(false);
    };
    let user = string(candidate, "id")?;
    let key = if let Some(rx) = stop {
        let mut rx = rx.clone();
        tokio::select! {
            biased;
            _ = rx.changed() => return Ok(false),
            key = keys(state, user) => key?,
        }
    } else {
        keys(state, user).await?
    };
    let mut tx = db.transaction().await?;
    let pending = query(
        &mut tx,
        "SELECT '{}'::text FROM apub_actor_updates WHERE user_id=$1 FOR UPDATE SKIP LOCKED",
        &[user],
    )
    .await?;
    if stopping(stop) || pending.is_empty() {
        return Ok(false);
    }
    let mut account = actors::local_user_in(&mut tx, user).await?;
    actors::add_name_emojis(&mut tx, &mut account, false).await?;
    let actor = actor_id(user)?;
    let followers = query(&mut tx,"SELECT json_build_object('id',f.actor_id)::text FROM apub_follows f JOIN apub_actors a ON a.id=f.actor_id WHERE f.user_id=$1 AND f.direction='incoming' AND f.accepted AND NOT a.blocked",&[user]).await?;
    let activity = json!({"@context":CONTEXT,"id":format!("{}/api/activitypub/activities/{}",base_url()?,uuid::Uuid::new_v4()),"type":"Update","actor":actor,"object":actors::actor_value(&account,&key,&actor),"to":[format!("{actor}/followers")]});
    for follower in followers {
        if stopping(stop) {
            return Ok(false);
        }
        queue(&mut tx, user, string(&follower, "id")?, &activity).await?;
    }
    toasty::sql::statement("DELETE FROM apub_actor_updates WHERE user_id=$1")
        .bind(user)
        .exec(&mut tx)
        .await?;
    commit_claim(tx, stop).await
}
}

// Keep the existing bounded, plain-text profile contract for all clients.
pub(super) fn remote_summary(doc: &Value) -> String {
    let mut summary = emoji::plain_content(doc["summary"].as_str().unwrap_or(""));
    let fields = &doc["attachment"];
    for field in fields
        .as_array()
        .map(Vec::as_slice)
        .unwrap_or_else(|| std::slice::from_ref(fields))
        .iter()
        .take(16)
    {
        if field["type"] != "PropertyValue" {
            continue;
        }
        if let (Some(name), Some(value)) = (field["name"].as_str(), field["value"].as_str()) {
            if !summary.is_empty() && !summary.ends_with('\n') {
                summary.push('\n');
            }
            summary.push_str(emoji::plain_content(name).trim());
            summary.push_str(": ");
            summary.push_str(emoji::plain_content(value).trim());
        }
    }
    bounded_summary(summary)
}

// Keep the delimiters produced by finish_code paired even at the profile limit.
fn bounded_summary(mut text: String) -> String {
    const LIMIT: usize = 1000;
    let Some((end, _)) = text.char_indices().nth(LIMIT) else {
        return text;
    };
    let mut cursor = 0;
    while cursor < end {
        let rest = &text[cursor..];
        let (open, close) = if rest.starts_with("```\n") {
            ("```\n", "\n```")
        } else if rest.starts_with("<plain>") {
            ("<plain>", "</plain>")
        } else {
            cursor += rest.chars().next().unwrap().len_utf8();
            continue;
        };
        let body = cursor + open.len();
        if let Some(offset) = text.get(body..end).and_then(|s| s.find(close)) {
            cursor = body + offset + close.len();
            continue;
        }
        // Both closing markers are ASCII. Reserve their full character count.
        let cut = text[..end]
            .char_indices()
            .rev()
            .nth(close.len() - 1)
            .unwrap()
            .0;
        if cut <= body {
            text.truncate(cursor);
        } else {
            text.truncate(cut);
            text.push_str(close);
        }
        return text;
    }
    text.truncate(end);
    text
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn remote_fields_keep_emoji_and_mentions_without_external_html() {
        let actor = json!({"summary":"<p>:cat:</p>", "attachment":[
            {"type":"PropertyValue","name":"<b>Team</b>","value":"@alice <img alt=\":cat:\" src=\"https://other.example/cat\">"},
            {"type":"Image","name":"not a field","value":"skip"}
        ]});
        assert_eq!(remote_summary(&actor), ":cat:\nTeam: @alice :cat:");
    }

    #[test]
    fn long_profile_code_stays_literal_within_the_character_limit() {
        let actor = json!({"summary":format!("紹介<pre>@alice {}</pre>", "猫".repeat(1000))});
        let summary = remote_summary(&actor);
        assert_eq!(summary.chars().count(), 1000);
        assert!(summary.starts_with("紹介\n```\n@alice "));
        assert!(summary.ends_with("\n```"));

        let literal = json!({"summary":format!("<pre>``` @bob {}</pre>", "猫".repeat(1000))});
        let summary = remote_summary(&literal);
        assert_eq!(summary.chars().count(), 1000);
        assert!(summary.starts_with("<plain>``` @bob "));
        assert!(summary.ends_with("</plain>"));
    }

    #[test]
    fn names_trim_reset_and_validate_unicode_length() {
        assert_eq!(display_name("  APub名  ").unwrap(), "APub名");
        assert_eq!(display_name("　 ").unwrap(), "");
        assert!(display_name(&"猫".repeat(100)).is_ok());
        assert!(display_name(&"猫".repeat(101)).is_err());
        assert!(display_name("bad\nname").is_err());
    }
}

#[derive(Deserialize)]
pub struct AccountQuery {
    actor: String,
}
pub async fn account(state: Context, user: Viewer, input: AccountQuery) -> Result<Value, AppError> {
    let local_prefix = base_url()
        .ok()
        .map(|base| format!("{base}/api/activitypub/users/"));
    let id = local_prefix
        .as_ref()
        .and_then(|prefix| input.actor.strip_prefix(prefix))
        .unwrap_or(&input.actor);
    if id.starts_with("https://") {
        // Viewing a known account must not wait on its server whenever the
        // actor cache's short signing-key TTL expires. Inbox/key resolution
        // retains its refresh policy; only unknown profile reads need a fetch.
        let cached = {
            let mut db = state.db.clone();
            let mut tx = db.transaction().await?;
            query(
                &mut tx,
                "SELECT row_to_json(a)::text FROM apub_actors a WHERE id=$1",
                &[id],
            )
            .await?
            .into_iter()
            .next()
        };
        let mut discovered_outbox = None;
        let remote = match cached {
            Some(actor) if actor["blocked"] == true => {
                return Err(AppError::Forbidden("Actor is blocked".into()));
            }
            Some(actor) => actor,
            None => {
                let (mut actor, fetched) =
                    load_remote_actor(&state, Some(&user.id), id, false).await?;
                if fetched {
                    discovered_outbox = Some(actor["outbox"].take());
                    save_remote_actor(&state, &actor).await?
                } else {
                    actor
                }
            }
        };
        let mut db = state.db.clone();
        let mut tx = db.transaction().await?;
        if remote["avatar"].is_object() {
            emoji::remember(&mut tx, &[remote["avatar"].clone()]).await?;
        }
        emoji::remember(
            &mut tx,
            remote["emojis"]
                .as_array()
                .map(Vec::as_slice)
                .unwrap_or_default(),
        )
        .await?;
        let follow = query(&mut tx,"SELECT json_build_object('accepted',accepted)::text FROM apub_follows WHERE user_id=$1 AND actor_id=$2 AND direction='outgoing'",&[&user.id,id]).await?;
        tx.commit().await?;
        outbox::schedule(state, user.id, id, discovered_outbox);
        return Ok(
            json!({"id":id,"user_name":remote["user_name"],"display_name":remote["display_name"],"summary":remote["summary"],"avatar":remote["avatar"],"emojis":remote["emojis"],"remote":true,"url":id,"following":follow.first().map(|v|v["accepted"].clone())}),
        );
    }
    let mut db = state.db.clone();
    let mut tx = db.transaction().await?;
    let mut local = actors::local_user_in(&mut tx, id.trim_start_matches("local:")).await?;
    actors::add_name_emojis(&mut tx, &mut local, true).await?;
    Ok(
        json!({"id":id.trim_start_matches("local:"),"user_name":local["user_name"],"display_name":local["display_name"],"summary":local["summary"],"avatar_url":local["avatar_url"],"remote":false,"emojis":local["emojis"],"url":actor_id(id).ok()}),
    )
}
