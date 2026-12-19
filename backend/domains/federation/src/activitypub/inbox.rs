use super::*;
use http::HeaderMap;
static INBOX_CONCURRENCY: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(16);

pub async fn receive(
    state: Context,
    user: String,
    target: &str,
    headers: HeaderMap,
    body: &[u8],
) -> Result<(), AppError> {
    let _permit = INBOX_CONCURRENCY
        .try_acquire()
        .map_err(|_| AppError::RateLimited)?;
    base_url()?;
    let activity: Value = serde_json::from_slice(body)
        .map_err(|_| AppError::BadRequest("Invalid activity".into()))?;
    let actor = string(&activity, "actor")?;
    let id = string(&activity, "id")?;
    if actor.len() > 2048 || id.len() > 2048 || !same_origin(id, actor) {
        return Err(AppError::BadRequest("Invalid activity identity".into()));
    }
    let mut db = state.db.clone();
    let mut tx = db.transaction().await?;
    one(
        &mut tx,
        "SELECT json_build_object('id',id)::text FROM users WHERE id=$1 AND NOT is_bot",
        &[&user],
    )
    .await?;
    drop(tx);
    transport::validate_envelope(&headers, target, body)?;
    let (remote, fetched) = load_remote_actor(&state, Some(&user), actor, false).await?;
    verify_and_store_actor(&state, &headers, target, body, &remote, fetched).await?;
    if activity["type"] == "Announce" {
        reposts::resolve_announce(&state, &user, &activity).await?;
    }
    receive_verified(&state, &user, &remote, &activity).await?;
    // The comment is committed. Optional fetches run separately from Inbox admission.
    if let Err(error) = quotes::schedule(state, user, activity).await {
        tracing::debug!(%error, "Quote preparation failed; keeping the original link");
    }
    Ok(())
}
testable! {
async fn verify_and_store_actor(
    state: &Context,
    headers: &HeaderMap,
    target: &str,
    body: &[u8],
    candidate: &Value,
    fetched: bool,
) -> Result<(), AppError> {
    transport::verify_headers(headers, target, body, candidate)?;
    if fetched {
        save_remote_actor(state, candidate).await?;
    }
    Ok(())
}
}
testable! {
fn object_id(v: &Value) -> Option<&str> {
    v.as_str().or_else(|| v["id"].as_str())
}
}
testable! {
fn note_parent<'a>(note: &'a Value, local_note_prefix: &str) -> Option<&'a str> {
    object_id(&note["inReplyTo"]).map(|uri| uri.strip_prefix(local_note_prefix).unwrap_or(uri))
}
}

#[doc(hidden)]

pub fn audience<'a>(v: &'a Value, key: &str) -> Vec<&'a str> {
    match &v[key] {
        Value::String(s) => vec![s],
        Value::Array(a) => a.iter().filter_map(Value::as_str).collect(),
        _ => vec![],
    }
}

testable! {
async fn receive_verified(
    state: &Context,
    user: &str,
    actor: &Value,
    activity: &Value,
) -> Result<(), AppError> {
    let origin_proof = note_identity::proof_for_activity(state, user, activity).await?;
    let actor_id = string(actor, "id")?;
    let local = super::actor_id(user)?;
    let id = string(activity, "id")?;
    let mut db = state.db.clone();
    let mut tx = db.transaction().await?;
    // Notes and reposts are shared across inbox recipients; serialize by the verified actor.
    query(&mut tx,"SELECT '{}'::text FROM (SELECT pg_advisory_xact_lock(hashtextextended('inbox-actor:' || $1,0))) locked", &[actor_id]).await?;
    // The receipt and all effects commit together. Replays cannot repeat delivery or resurrect posts.
    let inserted=query(&mut tx,"INSERT INTO apub_inbox_receipts(id,actor_id,user_id) VALUES($1,$2,$3) ON CONFLICT DO NOTHING RETURNING '{}'::text",&[id,actor_id,user]).await?;
    if inserted.is_empty() {
        return Ok(());
    }
    match string(activity, "type")? {
        "Follow" => {
            if object_id(&activity["object"]) != Some(local.as_str()) {
                return Err(AppError::BadRequest("Wrong follow target".into()));
            }
            let undone=query(&mut tx,"SELECT '{}'::text FROM apub_undone_activities WHERE activity_id=$1 AND actor_id=$2 AND user_id=$3", &[id,actor_id,user]).await?;
            if undone.is_empty() {
                let relation=one(&mut tx,"INSERT INTO apub_follows(user_id,actor_id,direction,activity_id,activity_json) VALUES($1,$2,'incoming',$3,$4) ON CONFLICT(user_id,actor_id,direction) DO UPDATE SET activity_id=EXCLUDED.activity_id,activity_json=EXCLUDED.activity_json RETURNING row_to_json(apub_follows)::text", &[user,actor_id,id,&activity.to_string()]).await?;
                if relation["accepted"] == true {
                    let accept = json!({"@context":CONTEXT,"id":format!("{}/api/activitypub/activities/{}",base_url()?,uuid::Uuid::new_v4()),"type":"Accept","actor":local,"object":activity,"to":[actor_id]});
                    queue(&mut tx, user, actor_id, &accept).await?;
                } else {
                    state
                        .ports
                        .notify(&mut tx, user, actor_id, id, "follow_request", "")
                        .await?;
                }
            }
        }
        "Accept" | "Reject" => {
            let followed = object_id(&activity["object"])
                .ok_or_else(|| AppError::BadRequest("Invalid follow response".into()))?;
            if activity["object"].is_object()
                && (activity["object"]["type"] != "Follow"
                    || object_id(&activity["object"]["actor"]) != Some(local.as_str())
                    || object_id(&activity["object"]["object"]) != Some(actor_id))
            {
                return Err(AppError::BadRequest("Invalid embedded Follow".into()));
            }
            if activity["type"] == "Accept" {
                let changed=query(&mut tx,"UPDATE apub_follows SET accepted=true WHERE user_id=$1 AND actor_id=$2 AND direction='outgoing' AND activity_id=$3 AND NOT accepted RETURNING '{}'::text",&[user,actor_id,followed]).await?;
                if !changed.is_empty() {
                    state
                        .ports
                        .notify(&mut tx, user, actor_id, id, "follow_accepted", "")
                        .await?;
                }
            } else {
                toasty::sql::statement("DELETE FROM apub_follows WHERE user_id=$1 AND actor_id=$2 AND direction='outgoing' AND activity_id=$3").bind(user).bind(actor_id).bind(followed).exec(&mut tx).await?;
            }
        }
        "Undo" => {
            let object = &activity["object"];
            let undone = object_id(object)
                .ok_or_else(|| AppError::BadRequest("Missing Undo object".into()))?;
            if undone.len() > 2048
                || !same_origin(undone, actor_id)
                || (object.is_object() && object_id(&object["actor"]) != Some(actor_id))
            {
                return Err(AppError::BadRequest(
                    "Undo actor does not own activity".into(),
                ));
            }
            toasty::sql::statement("INSERT INTO apub_undone_activities(activity_id,actor_id,user_id) VALUES($1,$2,$3) ON CONFLICT DO NOTHING").bind(undone).bind(actor_id).bind(user).exec(&mut tx).await?;
            toasty::sql::statement("DELETE FROM apub_follows WHERE user_id=$1 AND actor_id=$2 AND direction='incoming' AND activity_id=$3").bind(user).bind(actor_id).bind(undone).exec(&mut tx).await?;
            toasty::sql::statement("DELETE FROM apub_reactions r USING home_posts p WHERE r.activity_id=$1 AND r.actor_id=$2 AND r.user_id IS NULL AND r.post_id=p.id AND p.user_id=$3").bind(undone).bind(actor_id).bind(user).exec(&mut tx).await?;
            toasty::sql::statement(
                "DELETE FROM apub_reposts WHERE actor_id=$1 AND activity_id=$2 AND user_id IS NULL",
            )
            .bind(actor_id)
            .bind(undone)
            .exec(&mut tx)
            .await?;
            state
                .ports
                .mark_undone_activity_read(&mut tx, user, actor_id, undone)
                .await?;
        }
        "Like" => {
            let object = object_id(&activity["object"])
                .ok_or_else(|| AppError::BadRequest("Missing Like object".into()))?;
            let prefix = format!("{}/api/activitypub/notes/", base_url()?);
            let post = object
                .strip_prefix(&prefix)
                .filter(|id| !id.is_empty() && !id.contains(['/', '?', '#']))
                .ok_or_else(|| AppError::BadRequest("Unknown Like target".into()))?;
            one(&mut tx,"SELECT '{}'::text FROM home_posts p WHERE p.id=$1 AND p.user_id=$2 AND p.apub AND p.deleted_at IS NULL AND (p.visibility IN ('public','unlisted') OR p.reply_actor=$3 OR EXISTS(SELECT 1 FROM apub_follows WHERE user_id=$2 AND actor_id=$3 AND direction='incoming' AND accepted))", &[post,user,actor_id]).await?;
            let undone=query(&mut tx,"SELECT '{}'::text FROM apub_undone_activities WHERE activity_id=$1 AND actor_id=$2 AND user_id=$3", &[id,actor_id,user]).await?;
            if undone.is_empty() {
                let (reaction, reaction_emoji) =
                    emoji::received_reaction(&mut tx, post, activity, actor_id).await?;
                if let Some(e) = &reaction_emoji {
                    emoji::remember(&mut tx, std::slice::from_ref(e)).await?;
                }
                let inserted=query(&mut tx,"INSERT INTO apub_reactions(post_id,actor_id,activity_id,activity_json,reaction,emoji) VALUES($1,$2,$3,$4,$5,$6::jsonb) ON CONFLICT(post_id,actor_id) DO UPDATE SET activity_id=EXCLUDED.activity_id,activity_json=EXCLUDED.activity_json,reaction=EXCLUDED.reaction,emoji=EXCLUDED.emoji RETURNING json_build_object('inserted',xmax=0)::text", &[post,actor_id,id,&activity.to_string(),&reaction,&json!(reaction_emoji).to_string()]).await?;
                if inserted.first().is_some_and(|row| row["inserted"] == true) {
                    state
                        .ports
                        .notify(&mut tx, user, actor_id, id, "like", post)
                        .await?;
                    state
                        .ports
                        .set_received_reaction(&mut tx, id, &reaction, &json!(reaction_emoji), user)
                        .await?;
                }
            }
        }
        "Create" | "Update" => {
            let object = &activity["object"];
            let post_id = string(object, "id")?;
            if object["type"] != "Note"
                || object_id(&object["attributedTo"]) != Some(actor_id)
                || !same_origin(post_id, actor_id)
                || post_id.len() > 2048
            {
                return Err(AppError::BadRequest("Invalid note attribution".into()));
            }
            let prefix = format!("{}/api/activitypub/notes/", base_url()?);
            let parent_id = note_parent(object, &prefix);
            let parents = if let Some(parent) = parent_id {
                query(&mut tx,"SELECT row_to_json(p)::text FROM home_posts p WHERE p.id=$1 AND p.user_id=$2 AND p.apub AND p.deleted_at IS NULL AND (p.visibility IN ('public','unlisted') OR p.reply_actor=$3 OR EXISTS(SELECT 1 FROM apub_follows WHERE user_id=$2 AND actor_id=$3 AND direction='incoming' AND accepted))",&[parent,user,actor_id]).await?
            } else {
                vec![]
            };
            let followed=query(&mut tx,"SELECT '{}'::text FROM apub_follows WHERE user_id=$1 AND actor_id=$2 AND direction='outgoing' AND accepted",&[user,actor_id]).await?;
            if followed.is_empty() && parents.is_empty() {
                return Err(AppError::Forbidden(
                    "Actor is not followed and Note is not an authorized reply".into(),
                ));
            }
            let mut to = audience(object, "to");
            to.extend(audience(activity, "to"));
            let mut cc = audience(object, "cc");
            cc.extend(audience(activity, "cc"));
            let visibility = if to.contains(&PUBLIC) {
                "public"
            } else if cc.contains(&PUBLIC) {
                "unlisted"
            } else if to.contains(&string(actor, "followers_url")?)
                || cc.contains(&string(actor, "followers_url")?)
                || (!parents.is_empty()
                    && (to.contains(&local.as_str()) || cc.contains(&local.as_str())))
            {
                "followers"
            } else {
                return Err(AppError::BadRequest(
                    "Direct messages are not supported".into(),
                ));
            };
            if parents
                .first()
                .is_some_and(|p| p["visibility"] == "followers")
                && visibility != "followers"
            {
                return Err(AppError::BadRequest(
                    "Reply broadens private audience".into(),
                ));
            }
            let content = emoji::note_content(object)?;
            let quote_uri = emoji::note_quote_uri(object).map(|url| url.to_string());
            let published = object["published"]
                .as_str()
                .unwrap_or("")
                .parse::<jiff::Timestamp>()
                .map_err(|_| AppError::BadRequest("Invalid published date".into()))?;
            let updated = object["updated"]
                .as_str()
                .map(str::parse::<jiff::Timestamp>)
                .transpose()
                .map_err(|_| AppError::BadRequest("Invalid updated date".into()))?
                .unwrap_or(published);
            if updated > jiff::Timestamp::now() + jiff::SignedDuration::from_secs(300) {
                return Err(AppError::BadRequest("Future note timestamp".into()));
            }
            let media = emoji::note_media(state.ports, object);
            emoji::remember(&mut tx, &media).await?;
            let note_emojis = emoji::tags(&object["tag"]);
            emoji::remember(&mut tx, &note_emojis).await?;
            let origin_verified = note_identity::reconcile(
                state.ports,
                &mut tx,
                post_id,
                actor_id,
                origin_proof.as_ref(),
            )
            .await?;
            let write = if activity["type"] == "Create" || origin_proof.is_some() {
                query(&mut tx, "INSERT INTO apub_remote_posts(id,actor_id,content,visibility,published,updated_at,parent_id,emojis,origin_verified,media,quote_uri) SELECT $1,$2,$3,$4,$5::timestamptz,$6::timestamptz,NULLIF($7,''),$8::jsonb,$9::boolean,$10::jsonb,NULLIF($11,'') WHERE NOT EXISTS(SELECT 1 FROM apub_remote_tombstones WHERE id=$1 AND actor_id=$2) ON CONFLICT(id) DO UPDATE SET origin_verified=apub_remote_posts.origin_verified OR EXCLUDED.origin_verified WHERE apub_remote_posts.actor_id=EXCLUDED.actor_id RETURNING json_build_object('saved',xmax=0)::text", &[post_id, actor_id, &content, visibility, &published.to_string(), &updated.to_string(), parent_id.unwrap_or(""), &json!(note_emojis).to_string(), &origin_verified.to_string(), &json!(media).to_string(), quote_uri.as_deref().unwrap_or("")]).await?
            } else {
                query(&mut tx, "UPDATE apub_remote_posts SET content=$3,visibility=$4,updated_at=$5::timestamptz,parent_id=NULLIF($6,''),emojis=$7::jsonb,media=$8::jsonb,quote_uri=NULLIF($9,'') WHERE id=$1 AND actor_id=$2 AND deleted_at IS NULL AND updated_at<$5::timestamptz AND (origin_narrowed_at IS NULL OR origin_narrowed_at<$5::timestamptz) AND (origin_unlisted_at IS NULL OR origin_unlisted_at<$5::timestamptz OR ($4<>'public' AND origin_unlisted_at=$5::timestamptz)) RETURNING json_build_object('saved',true)::text", &[post_id, actor_id, &content, visibility, &updated.to_string(), parent_id.unwrap_or(""), &json!(note_emojis).to_string(), &json!(media).to_string(), quote_uri.as_deref().unwrap_or("")]).await?
            };
            if activity["type"] == "Update" {
                // The activity envelope can reach former recipients. The Note
                // itself is authoritative for quote access and republication.
                let note_to = audience(object, "to");
                let note_cc = audience(object, "cc");
                let followers = string(actor, "followers_url")?;
                let note_audience = if note_to.contains(&PUBLIC) {
                    "public"
                } else if note_cc.contains(&PUBLIC) {
                    "unlisted"
                } else if !followers.is_empty()
                    && (note_to.contains(&followers) || note_cc.contains(&followers))
                {
                    "followers"
                } else {
                    "direct"
                };
                toasty::sql::statement(
                    r#"
                    WITH inbox_match AS MATERIALIZED (
                      SELECT (p.visibility,p.content,p.published,p.parent_id,p.emojis)
                          IS NOT DISTINCT FROM ($4,$5,$6::timestamptz,NULLIF($7,''),$8::jsonb)
                        AND ARRAY(SELECT item - 'blurhash' FROM jsonb_array_elements(p.media) WITH ORDINALITY AS m(item,ord) ORDER BY ord)
                          = ARRAY(SELECT item - 'blurhash' FROM jsonb_array_elements($9::jsonb) WITH ORDINALITY AS m(item,ord) ORDER BY ord)
                        AS matches
                      FROM apub_remote_posts p
                      WHERE p.id=$1 AND p.actor_id=$2 AND p.deleted_at IS NULL AND p.updated_at=$3::timestamptz
                    )
                    INSERT INTO apub_quote_originals AS q
                      (id,actor_id,content,published,updated_at,parent_id,emojis,media,superseded,observed_audience)
                    SELECT $1,$2,$5,$6::timestamptz,$3::timestamptz,NULLIF($7,''),$8::jsonb,$9::jsonb,true,$4
                    WHERE NOT EXISTS(SELECT 1 FROM apub_remote_posts p WHERE p.id=$1 AND p.actor_id=$2
                          AND (p.deleted_at IS NOT NULL OR p.updated_at>$3::timestamptz OR p.origin_narrowed_at>=$3::timestamptz
                            OR p.origin_unlisted_at>$3::timestamptz
                            OR ($4='public' AND (p.origin_unlisted_at=$3::timestamptz OR (p.updated_at=$3::timestamptz AND p.visibility='unlisted')))))
                      AND NOT EXISTS(SELECT 1 FROM apub_remote_tombstones WHERE id=$1 AND actor_id=$2)
                      AND (EXISTS(SELECT 1 FROM apub_quote_originals WHERE id=$1 AND actor_id=$2)
                        OR NOT EXISTS(SELECT 1 FROM inbox_match WHERE matches))
                    ON CONFLICT(id) DO UPDATE SET
                      superseded=true,superseded_by_public=false,updated_at=EXCLUDED.updated_at,
                      content=EXCLUDED.content,published=EXCLUDED.published,parent_id=EXCLUDED.parent_id,
                      emojis=EXCLUDED.emojis,media=EXCLUDED.media,observed_audience=EXCLUDED.observed_audience
                    WHERE q.actor_id=EXCLUDED.actor_id AND (
                      q.updated_at<EXCLUDED.updated_at OR (
                        q.updated_at=EXCLUDED.updated_at
                        AND (q.superseded_by_public OR (NOT (COALESCE(q.observed_audience,'followers') IN ('followers','direct')
                          AND EXCLUDED.observed_audience IN ('public','unlisted'))
                        AND NOT (q.observed_audience IS NOT DISTINCT FROM 'direct' AND EXCLUDED.observed_audience='followers')))
                        AND (
                          (q.superseded_by_public AND NOT EXISTS(SELECT 1 FROM inbox_match WHERE matches))
                          OR (NOT q.superseded_by_public AND (
                            EXCLUDED.observed_audience IS DISTINCT FROM COALESCE(q.observed_audience,'followers')
                            OR (q.content,q.published,q.parent_id,q.emojis,q.media) IS DISTINCT FROM
                              (EXCLUDED.content,EXCLUDED.published,EXCLUDED.parent_id,EXCLUDED.emojis,EXCLUDED.media)
                          ))
                        )
                      )
                    )
                "#,
                )
                .bind(post_id)
                .bind(actor_id)
                .bind(updated.to_string())
                .bind(note_audience)
                .bind(content.as_str())
                .bind(published.to_string())
                .bind(parent_id.unwrap_or(""))
                .bind(json!(note_emojis).to_string())
                .bind(json!(media).to_string())
                .exec(&mut tx)
                .await?;
            }
            if activity["type"] == "Create" && !parents.is_empty() && !query(&mut tx,"SELECT '{}'::text FROM apub_remote_posts WHERE id=$1 AND actor_id=$2 AND deleted_at IS NULL",&[post_id,actor_id]).await?.is_empty() {
                state.ports.notify(&mut tx, user, actor_id, id, "reply", post_id).await?;
            }
            if write.first().is_some_and(|row| row["saved"] == true) {
                emoji::queue_media_blurhash(&mut tx, post_id, &media).await?;
            }
            // Per-recipient inboxes preserve audience isolation, even for followers-only notes.
            toasty::sql::statement("INSERT INTO apub_remote_recipients(post_id,user_id) SELECT id,$2 FROM apub_remote_posts WHERE id=$1 AND actor_id=$3 ON CONFLICT DO NOTHING").bind(post_id).bind(user).bind(actor_id).exec(&mut tx).await?;
        }
        "Announce" => {
            let original = object_id(&activity["object"])
                .ok_or_else(|| AppError::BadRequest("Missing Announce object".into()))?;
            let prefix = format!("{}/api/activitypub/notes/", base_url()?);
            let (post_id, target) = if let Some(post_id) = original.strip_prefix(&prefix) {
                let target = one(&mut tx,"SELECT json_build_object('author',p.user_id,'local',true)::text FROM home_posts p WHERE p.id=$1 AND p.apub AND p.deleted_at IS NULL AND p.visibility IN ('public','unlisted')",&[post_id]).await?;
                (post_id, target)
            } else {
                note_identity::lock(&mut tx, original).await?;
                let target = reposts::remote_repost_target(&mut tx, original, false)
                    .await?
                    .ok_or_else(|| AppError::NotFound("Public repost target".into()))?;
                (original, target)
            };
            let following=query(&mut tx,"SELECT '{}'::text FROM apub_follows WHERE user_id=$1 AND actor_id=$2 AND direction='outgoing' AND accepted",&[user,actor_id]).await?;
            if following.is_empty() && !(target["local"] == true && target["author"] == user) {
                return Err(AppError::Forbidden("Unsolicited Announce".into()));
            }
            let to = audience(activity, "to");
            let cc = audience(activity, "cc");
            let visibility = if to.contains(&PUBLIC) {
                "public"
            } else if cc.contains(&PUBLIC) {
                "unlisted"
            } else if to.contains(&string(actor, "followers_url")?)
                || cc.contains(&string(actor, "followers_url")?)
            {
                "followers"
            } else {
                return Err(AppError::BadRequest("Unsupported Announce audience".into()));
            };
            let undone=query(&mut tx,"SELECT '{}'::text FROM apub_undone_activities WHERE activity_id=$1 AND actor_id=$2",&[id,actor_id]).await?;
            if undone.is_empty() {
                toasty::sql::statement(
                    "DELETE FROM apub_reposts WHERE post_id=$1 AND actor_id=$2 AND activity_id<>$3",
                )
                .bind(post_id)
                .bind(actor_id)
                .bind(id)
                .exec(&mut tx)
                .await?;
                let inserted=query(&mut tx,"INSERT INTO apub_reposts(post_id,actor_id,activity_id,activity_json,visibility) VALUES($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING RETURNING '{}'::text",&[post_id,actor_id,id,&activity.to_string(),visibility]).await?;
                toasty::sql::statement("INSERT INTO apub_repost_recipients(activity_id,user_id) VALUES($1,$2) ON CONFLICT DO NOTHING").bind(id).bind(user).exec(&mut tx).await?;
                if !inserted.is_empty() && target["local"] == true && target["author"] == user {
                    state
                        .ports
                        .notify(&mut tx, user, actor_id, id, "repost", post_id)
                        .await?;
                }
            }
        }
        "Delete" => {
            let post = object_id(&activity["object"])
                .ok_or_else(|| AppError::BadRequest("Invalid delete object".into()))?;
            if !same_origin(post, actor_id) {
                return Err(AppError::BadRequest("Wrong delete origin".into()));
            }
            note_identity::lock(&mut tx, post).await?;
            toasty::sql::statement("INSERT INTO apub_remote_tombstones(id,actor_id) VALUES($1,$2) ON CONFLICT DO NOTHING").bind(post).bind(actor_id).exec(&mut tx).await?;
            toasty::sql::statement(
                "UPDATE apub_remote_posts SET deleted_at=now() WHERE id=$1 AND actor_id=$2",
            )
            .bind(post)
            .bind(actor_id)
            .exec(&mut tx)
            .await?;
        }
        _ => {}
    }
    tx.commit().await?;
    Ok(())
}
}
