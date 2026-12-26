//! Approval and Like side effects share a transaction with their durable delivery and notification.
use super::*;
use serde::Deserialize;

fn activity_id() -> Result<String, AppError> {
    Ok(format!(
        "{}/api/activitypub/activities/{}",
        base_url()?,
        uuid::Uuid::new_v4()
    ))
}
#[derive(Deserialize)]
pub struct Decision {
    actor: String,
    activity_id: String,
    accept: bool,
}
pub async fn respond(state: Context, user: Viewer, body: Decision) -> Result<Value, AppError> {
    keys(&state, &user.id).await?;
    let mut db = state.db.clone();
    let mut tx = db.transaction().await?;
    let pending=one(&mut tx,"SELECT row_to_json(f)::text FROM apub_follows f WHERE user_id=$1 AND actor_id=$2 AND direction='incoming' AND activity_id=$3 AND NOT accepted FOR UPDATE", &[&user.id,&body.actor,&body.activity_id]).await?;
    let original: Value = pending["activity_json"].as_str().map(serde_json::from_str).transpose().map_err(internal)?
        .unwrap_or(json!({"type":"Follow","id":body.activity_id,"actor":body.actor,"object":actor_id(&user.id)?}));
    let response = json!({"@context":CONTEXT,"type":if body.accept{"Accept"}else{"Reject"},"id":activity_id()?,"actor":actor_id(&user.id)?,"object":original,"to":[body.actor]});
    queue(&mut tx, &user.id, &body.actor, &response).await?;
    if body.accept {
        toasty::sql::statement("UPDATE apub_follows SET accepted=true WHERE user_id=$1 AND actor_id=$2 AND direction='incoming'").bind(user.id.as_str()).bind(body.actor.as_str()).exec(&mut tx).await?;
    } else {
        toasty::sql::statement(
            "DELETE FROM apub_follows WHERE user_id=$1 AND actor_id=$2 AND direction='incoming'",
        )
        .bind(user.id.as_str())
        .bind(body.actor.as_str())
        .exec(&mut tx)
        .await?;
    }
    state
        .ports
        .mark_follow_request_read(&mut tx, &user.id, &body.activity_id)
        .await?;
    tx.commit().await?;
    Ok(json!({"ok":true}))
}
#[derive(Deserialize)]
pub struct Reaction {
    post_id: String,
    reaction: Option<String>,
    emoji_id: Option<String>,
}
// Resolve exclusively through the same audience checks as Home, including guest restrictions.
pub async fn target(state: &Context, user: &Viewer, id: &str) -> Result<Value, AppError> {
    let mut db = state.db.clone();
    let mut tx = db.transaction().await?;
    let guest = state.ports.is_guest(&mut tx, &user.id).await?;
    one(&mut tx,"SELECT json_build_object('id',p.id,'author',p.user_id,'apub',p.apub,'visibility',p.visibility,'remote',false,'channel_id',p.channel_id)::text FROM home_posts p LEFT JOIN channels c ON c.id=p.channel_id WHERE p.id=$1 AND p.deleted_at IS NULL AND (p.visibility IN ('local','public') OR p.user_id=$2 OR p.reply_user_id=$2) AND (p.channel_id IS NULL OR NOT c.is_private AND NOT c.is_dm AND c.deleted_at IS NULL) AND (NOT $3::boolean OR p.user_id=$2 OR p.reply_user_id=$2 OR EXISTS(SELECT 1 FROM channel_user WHERE channel_id=p.channel_id AND user_id=$2)) UNION ALL SELECT json_build_object('id',p.id,'author',p.actor_id,'apub',true,'visibility',p.visibility,'remote',true)::text FROM apub_remote_posts p JOIN apub_actors a ON a.id=p.actor_id WHERE p.id=$1 AND p.deleted_at IS NULL AND NOT a.blocked AND NOT p.audience_hidden AND ((p.origin_verified AND p.visibility='public') OR (EXISTS(SELECT 1 FROM apub_remote_recipients WHERE post_id=p.id AND user_id=$2) AND (EXISTS(SELECT 1 FROM apub_follows WHERE user_id=$2 AND actor_id=p.actor_id AND direction='outgoing' AND accepted) OR EXISTS(SELECT 1 FROM home_posts parent WHERE parent.id=p.parent_id AND parent.user_id=$2))) OR (p.visibility IN ('public','unlisted') AND EXISTS(SELECT 1 FROM apub_reposts r WHERE r.post_id=p.id AND ((r.user_id IS NOT NULL AND r.visibility IN ('public','local') AND (NOT $3::boolean OR r.user_id=$2)) OR (r.user_id IS NULL AND EXISTS(SELECT 1 FROM apub_repost_recipients WHERE activity_id=r.activity_id AND user_id=$2) AND EXISTS(SELECT 1 FROM apub_follows WHERE user_id=$2 AND actor_id=r.actor_id AND direction='outgoing' AND accepted))))))", &[id,&user.id,if guest{"true"}else{"false"}]).await
}
pub(super) async fn undo_reaction(
    ports: &dyn Notifications,
    tx: &mut toasty::Transaction<'_>,
    user: &str,
    row: &Value,
) -> Result<(), AppError> {
    let activity: Value = serde_json::from_str(string(row, "activity_json")?).map_err(internal)?;
    if activity["actor"]
        .as_str()
        .is_some_and(|v| v.starts_with("https://") || v.starts_with("http://"))
    {
        let author = activity["to"][0]
            .as_str()
            .ok_or_else(|| AppError::BadRequest("Missing reaction recipient".into()))?;
        queue(tx,user,author,&json!({"@context":CONTEXT,"id":activity_id()?,"type":"Undo","actor":activity["actor"],"object":activity,"to":[author]})).await?;
    }
    ports
        .mark_outgoing_reaction_read(tx, string(row, "activity_id")?)
        .await?;
    Ok(())
}
pub async fn like(state: Context, user: Viewer, body: Reaction) -> Result<Value, AppError> {
    let target = target(&state, &user, &body.post_id).await?;
    if target["channel_id"].is_string() {
        let mut reaction = body.reaction.as_deref().unwrap_or("❤️").to_owned();
        let mut remote_emoji = false;
        if reaction.starts_with(':')
            && let Some(image) = &body.emoji_id
        {
            let mut db = state.db.clone();
            let mut tx = db.transaction().await?;
            let registered = emoji::workspace_options(state.ports, &mut tx).await?;
            if !registered
                .iter()
                .any(|e| workspace_reaction_matches(e, image, &reaction))
            {
                let received = emoji::received_options(&mut tx, &body.post_id).await?;
                if !received
                    .iter()
                    .any(|e| e["image_id"] == image.as_str() && e["name"] == reaction)
                {
                    return Err(AppError::BadRequest(
                        "Unknown or unavailable custom emoji".into(),
                    ));
                }
                if let Some(local) = registered.iter().find(|e| e["image_id"] == image.as_str()) {
                    reaction = string(local, "name")?.to_owned();
                } else {
                    reaction = emoji::channel_reaction_key(image, &reaction).ok_or_else(|| {
                        AppError::BadRequest("Unknown or unavailable custom emoji".into())
                    })?;
                    remote_emoji = true;
                }
            }
        }
        state
            .reactions
            .as_ref()
            .ok_or_else(|| AppError::Internal(anyhow::anyhow!("Missing channel reaction adapter")))?
            .add_channel_reaction(user, body.post_id, reaction, remote_emoji)
            .await?;
        return Ok(json!({"ok":true}));
    }
    let remote = target["remote"] == true;
    let actor = if remote {
        keys(&state, &user.id).await?;
        actor_id(&user.id)?
    } else {
        format!("local:{}", user.id)
    };
    let mut db = state.db.clone();
    let mut tx = db.transaction().await?;
    let requested = body.reaction.as_deref().unwrap_or("❤️");
    // An explicit image ID identifies a custom/received image even when its
    // name happens to match a Kitchen shortcode.
    let mut selected = if body.emoji_id.is_none() {
        super::kitchen::emoji(state.ports, requested)
    } else {
        None
    };
    if selected.is_none() && requested.starts_with(':') {
        selected = emoji::workspace_options(state.ports, &mut tx)
            .await?
            .into_iter()
            .find(|e| {
                (e["name"] == requested
                    || e["aliases"].as_array().is_some_and(|aliases| {
                        aliases
                            .iter()
                            .any(|a| a.as_str() == Some(requested.trim_matches(':')))
                    }))
                    && body
                        .emoji_id
                        .as_ref()
                        .is_none_or(|id| e["image_id"] == id.as_str())
            });
        if selected.is_none()
            && let Some(image_id) = body.emoji_id.as_ref()
        {
            selected = emoji::received_options(&mut tx, &body.post_id)
                .await?
                .into_iter()
                .find(|e| e["name"] == requested && e["image_id"] == image_id.as_str());
        }
        if selected.is_none() {
            return Err(AppError::BadRequest(
                "Unknown or unavailable custom emoji".into(),
            ));
        }
    }
    // Resolve before taking the reaction lock and without holding a DB
    // connection. Keep the registered descriptor for selection and Undo.
    let resolved = if remote && let Some(url) = selected.as_ref().and_then(emoji::deferred_url) {
        drop(tx);
        let resolved = emoji::forwarded_image_url(state.ports, url).await?;
        tx = db.transaction().await?;
        Some(resolved)
    } else {
        None
    };
    let normalized = if let Some(e) = &selected {
        string(e, "name")?.to_owned()
    } else {
        emojis::get(requested)
            .filter(|_| requested.chars().count() <= 32)
            .ok_or_else(|| AppError::BadRequest("Invalid emoji".into()))?
            .as_str()
            .to_owned()
    };
    query(&mut tx,"SELECT '{}'::text FROM (SELECT pg_advisory_xact_lock(hashtextextended($1||':'||$2,0))) locked",&[&user.id,&body.post_id]).await?;
    let old=query(&mut tx,"SELECT row_to_json(r)::text FROM apub_reactions r WHERE post_id=$1 AND user_id=$2 FOR UPDATE",&[&body.post_id,&user.id]).await?;
    if let Some(old) = old.first() {
        if old["reaction"] == normalized && old["emoji"] == json!(selected) {
            return Ok(json!({"ok":true}));
        }
        undo_reaction(state.ports, &mut tx, &user.id, old).await?;
        toasty::sql::statement("DELETE FROM apub_reactions WHERE post_id=$1 AND user_id=$2")
            .bind(body.post_id.as_str())
            .bind(user.id.as_str())
            .exec(&mut tx)
            .await?;
    }
    let id = if remote {
        activity_id()?
    } else {
        uuid::Uuid::new_v4().to_string()
    };
    let mut activity = json!({"@context":[CONTEXT,{"Emoji":"http://joinmastodon.org/ns#Emoji","_misskey_reaction":"https://misskey-hub.net/ns#_misskey_reaction"}],"id":id,"type":"Like","actor":actor,"object":body.post_id,"content":normalized,"_misskey_reaction":normalized,"to":[target["author"]]});
    if let Some(e) = &selected {
        let mut tag = emoji::as_tag(e);
        if let Some(url) = resolved {
            tag["icon"]["url"] = json!(url);
        }
        if remote && let Some(name) = emoji::forwarded_reaction_name(e) {
            activity["content"] = json!(name);
            activity["_misskey_reaction"] = json!(name);
            tag["name"] = json!(name);
        }
        activity["tag"] = json!([tag]);
    }
    toasty::sql::statement("INSERT INTO apub_reactions(post_id,actor_id,user_id,activity_id,activity_json,reaction,emoji) VALUES($1,$2,$3,$4,$5,$6,$7::jsonb)").bind(body.post_id.as_str()).bind(actor).bind(user.id.as_str()).bind(id.as_str()).bind(activity.to_string()).bind(normalized.as_str()).bind(json!(selected).to_string()).exec(&mut tx).await?;
    if remote {
        queue(&mut tx, &user.id, string(&target, "author")?, &activity).await?;
    } else if target["author"] != user.id {
        state
            .ports
            .notify(
                &mut tx,
                string(&target, "author")?,
                string(&activity, "actor")?,
                &id,
                "like",
                &body.post_id,
            )
            .await?;
        state
            .ports
            .set_outgoing_reaction(&mut tx, &id, &normalized, &json!(selected))
            .await?;
    }
    tx.commit().await?;
    Ok(json!({"ok":true}))
}
fn workspace_reaction_matches(emoji: &Value, image_id: &str, reaction: &str) -> bool {
    emoji["image_id"] == image_id
        && super::channel_reactions::workspace_name_matches(emoji, reaction)
}

async fn owned_channel_reactions(
    tx: &mut toasty::Transaction<'_>,
    post_id: &str,
    user_id: &str,
) -> Result<Vec<String>, AppError> {
    let rows = query(
        tx,
        "SELECT to_json(emoji)::text FROM message_reactions WHERE message_id=$1 AND user_id=$2",
        &[post_id, user_id],
    )
    .await?;
    Ok(rows
        .into_iter()
        .filter_map(|row| row.as_str().map(str::to_owned))
        .collect())
}

pub async fn unlike(state: Context, user: Viewer, body: Reaction) -> Result<Value, AppError> {
    let mut db = state.db.clone();
    let mut tx = db.transaction().await?;
    let linked = query(
        &mut tx,
        "SELECT '{}'::text FROM home_posts WHERE id=$1 AND channel_id IS NOT NULL",
        &[&body.post_id],
    )
    .await?;
    if !linked.is_empty() {
        let (reactions, stored_keys) = if let Some(reaction) = &body.reaction {
            if let Some(image_id) = body.emoji_id.as_deref()
                && let Some(key) = emoji::channel_reaction_key(image_id, reaction)
            {
                let registered = emoji::workspace_options(state.ports, &mut tx).await?;
                if registered.iter().any(|e| e["image_id"] == image_id) {
                    // Home groups by image even across multiple registered
                    // names and older remote keys. Delete the stored keys.
                    let mut keys =
                        owned_channel_reactions(&mut tx, &body.post_id, &user.id).await?;
                    keys.retain(|key| {
                        super::channel_reactions::stored_reaction_image(&registered, key)
                            == Some(image_id)
                    });
                    (keys, true)
                } else {
                    (vec![key], true)
                }
            } else {
                (vec![reaction.clone()], false)
            }
        } else {
            (
                owned_channel_reactions(&mut tx, &body.post_id, &user.id).await?,
                true,
            )
        };
        drop(tx);
        for reaction in reactions {
            let result = state
                .reactions
                .as_ref()
                .ok_or_else(|| {
                    AppError::Internal(anyhow::anyhow!("Missing channel reaction adapter"))
                })?
                .delete_channel_reaction(user.clone(), body.post_id.clone(), reaction, stored_keys)
                .await;
            if let Err(e) = result
                && !matches!(e, AppError::NotFound(_))
            {
                return Err(e);
            }
        }
        return Ok(json!({"ok":true}));
    }
    drop(tx);
    // The owner can always retract their Like, even after unfollowing or a Note deletion.
    let mut db = state.db.clone();
    let mut tx = db.transaction().await?;
    let rows=query(&mut tx,"DELETE FROM apub_reactions WHERE post_id=$1 AND user_id=$2 RETURNING row_to_json(apub_reactions)::text",&[&body.post_id,&user.id]).await?;
    for row in rows {
        undo_reaction(state.ports, &mut tx, &user.id, &row).await?;
    }
    tx.commit().await?;
    Ok(json!({"ok":true}))
}
#[derive(Default, Deserialize)]
pub struct NotificationPage {
    before: Option<String>,
    #[serde(skip)]
    entries: Vec<String>,
}
#[derive(Deserialize)]
pub struct NotificationEntries {
    entries: Vec<String>,
}
pub async fn notification_entries(
    state: Context,
    user: Viewer,
    body: NotificationEntries,
) -> Result<Value, AppError> {
    if body.entries.is_empty()
        || body.entries.len() > 100
        || body
            .entries
            .iter()
            .any(|id| id.is_empty() || id.len() > 2048 || id.contains('\0'))
    {
        return Err(AppError::BadRequest("Invalid notification entries".into()));
    }
    notifications(
        state,
        user,
        NotificationPage {
            before: None,
            entries: body.entries,
        },
    )
    .await
}
pub async fn notifications(
    state: Context,
    user: Viewer,
    page: NotificationPage,
) -> Result<Value, AppError> {
    let mut db = state.db.clone();
    let mut tx = db.transaction().await?;
    toasty::sql::statement("SET LOCAL jit=off")
        .exec(&mut tx)
        .await?;
    let mut rows = query(
        &mut tx,
        include_str!("notification_page.sql"),
        &[
            &user.id,
            page.before.as_deref().unwrap_or(""),
            &json!(page.entries).to_string(),
        ],
    )
    .await?;
    let more = rows.len() > 100;
    rows.truncate(100);
    let next_cursor = if more {
        rows.last()
            .and_then(|v| v["id"].as_str())
            .map(str::to_owned)
    } else {
        None
    };
    let count=one(&mut tx,"SELECT json_build_object('count',count(*))::text FROM federated_notifications WHERE user_id=$1 AND NOT is_read",&[&user.id]).await?;
    remember_display_emojis(&mut tx, &rows).await?;
    tx.commit().await?;
    Ok(json!({"items":rows,"unread_count":count["count"],"next_cursor":next_cursor}))
}
#[derive(Deserialize)]
pub struct Read {
    id: Option<String>,
    ids: Option<Vec<String>>,
}
pub async fn read(state: Context, user: Viewer, body: Read) -> Result<Value, AppError> {
    if body.id.is_some() && body.ids.is_some()
        || body.ids.as_ref().is_some_and(|ids| ids.len() > 500)
    {
        return Err(AppError::BadRequest(
            "Invalid notification selection".into(),
        ));
    }
    let mut db = state.db.clone();
    let mut tx = db.transaction().await?;
    let selected = body
        .ids
        .or_else(|| body.id.filter(|id| !id.is_empty()).map(|id| vec![id]));
    state
        .ports
        .mark_read(&mut tx, &user.id, selected.as_deref())
        .await?;
    tx.commit().await?;
    Ok(json!({"ok":true}))
}
