//! Misskey's Emoji tags and received reaction options. Images never bypass the server's DNS/SSRF policy.
use super::*;
use crate::auth::AuthUser;
use axum::{
    Json, Router,
    extract::{Path, Query, State},
    http::header,
    response::{IntoResponse, Response},
    routing::get,
};
use serde::Deserialize;

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/api/activitypub/reaction-options", get(options))
        .route("/api/activitypub/emoji-images/{id}", get(image))
        .route("/api/activitypub/media-images/{id}", get(media_image))
}
fn https(value: &str) -> bool {
    reqwest::Url::parse(value).is_ok_and(|u| {
        u.scheme() == "https"
            && u.host_str().is_some()
            && u.username().is_empty()
            && u.password().is_none()
            && u.port_or_known_default() == Some(443)
            && value.len() <= 2048
    })
}
// Actor icons share the bounded, DNS-pinned image proxy/cache used by custom emoji.
pub(super) fn avatar(value: &Value) -> Option<Value> {
    let image = first_image(value)?;
    let url = image["url"].as_str()?;
    let image_id = openssl::sha::sha256(url.as_bytes())
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect::<String>();
    Some(json!({"url":url,"image_id":image_id}))
}
fn first_image(value: &Value) -> Option<&Value> {
    let values = value
        .as_array()
        .map(Vec::as_slice)
        .unwrap_or_else(|| std::slice::from_ref(value));
    values
        .iter()
        .take(8)
        .find(|image| image["url"].as_str().is_some_and(https))
}
pub(super) fn note_media(note: &Value) -> Vec<Value> {
    let mut images = media(&note["attachment"]);
    if note["sensitive"] == true {
        for image in &mut images {
            image["is_sensitive"] = json!(true);
        }
    }
    images
}
fn needs_media_blurhash(item: &Value) -> bool {
    item["image_id"].is_string() && item["blurhash"].is_null()
}

type ImageRetries = std::collections::BTreeMap<String, u64>;

#[derive(Clone, Copy)]
enum ImageRetry {
    Capacity,
    Upstream,
}

async fn fill_media_blurhashes(
    media: &mut [Value],
    previous: Option<&serde_json::Map<String, Value>>,
) -> (bool, ImageRetries, bool) {
    let mut images = std::collections::BTreeMap::new();
    for item in media.iter().filter(|item| needs_media_blurhash(item)) {
        if let (Some(id), Some(url)) = (item["image_id"].as_str(), item["url"].as_str())
            && previous.is_none_or(|images| images.contains_key(id))
        {
            images.insert(id.to_owned(), url.to_owned());
        }
    }
    let hashes = futures_util::future::join_all(images.into_iter().map(|(id, url)| async move {
        let hash = if let Ok(url) = reqwest::Url::parse(&url) {
            match emoji_cache::get_with_wait(
                &format!("media:{id}"),
                None,
                Duration::from_secs(1),
                || load_worker_image(url),
            )
            .await
            {
                Ok(image) => Ok(image.blurhash),
                Err(AppError::RateLimited) => Err(ImageRetry::Capacity),
                Err(
                    AppError::BadGateway(_)
                    | AppError::ServiceUnavailable(_)
                    | AppError::Internal(_),
                ) => Err(ImageRetry::Upstream),
                Err(_) => Ok(None),
            }
        } else {
            Ok(None)
        };
        (id, hash)
    }))
    .await
    .into_iter()
    .collect::<std::collections::BTreeMap<_, _>>();
    let mut changed = false;
    for item in media.iter_mut().filter(|item| needs_media_blurhash(item)) {
        if let Some(hash) = item["image_id"]
            .as_str()
            .and_then(|id| hashes.get(id))
            .and_then(|result| result.as_ref().ok())
            .and_then(Option::as_deref)
        {
            item["blurhash"] = json!(hash);
            changed = true;
        }
    }
    let limited = hashes
        .values()
        .any(|value| matches!(value, Err(ImageRetry::Capacity)));
    let retry = hashes
        .into_iter()
        .filter_map(|(id, result)| {
            let error = result.err()?;
            let tries = previous
                .and_then(|images| images.get(&id))
                .and_then(Value::as_u64)
                .unwrap_or(0)
                + u64::from(matches!(error, ImageRetry::Upstream));
            (tries < 3).then_some((id, tries))
        })
        .collect();
    (changed, retry, limited)
}

pub(super) async fn queue_media_blurhash(
    tx: &mut toasty::Transaction<'_>,
    post_id: &str,
    media: &[Value],
) -> Result<(), AppError> {
    if media.iter().any(needs_media_blurhash) {
        toasty::sql::statement(
            "INSERT INTO apub_media_blurhash_queue(post_id) VALUES($1)
             ON CONFLICT(post_id) DO UPDATE SET available_at=now(), lease_id=NULL, image_retry_counts=NULL",
        )
        .bind(post_id)
        .exec(tx)
        .await?;
    }
    Ok(())
}

pub(super) async fn complete_next_media_blurhash(
    state: &impl FederationStore,
    stop: Stop<'_>,
) -> Result<bool, AppError> {
    let mut db = state.store().clone();
    let lease = uuid::Uuid::new_v4().to_string();
    let mut tx = db.transaction().await?;
    if stopping(stop) {
        return Ok(false);
    }
    let rows = query(
        &mut tx,
        "WITH claimed AS (
             UPDATE apub_media_blurhash_queue SET available_at=now()+interval '30 seconds', lease_id=$1
             WHERE schedule_order=(SELECT next_apub_media_order())
             RETURNING post_id,schedule_order,image_retry_counts
         )
         SELECT json_build_object('id',p.id,'actor_id',p.actor_id,'updated_at',p.updated_at,
             'active',p.deleted_at IS NULL AND NOT a.blocked,'media',p.media,
             'image_retry_counts',claimed.image_retry_counts,'schedule_order',claimed.schedule_order::text)::text
         FROM claimed JOIN apub_remote_posts p ON p.id=claimed.post_id
         JOIN apub_actors a ON a.id=p.actor_id",
        &[&lease],
    )
    .await?;
    if !commit_claim(tx, stop).await? {
        return Ok(false);
    }
    let Some(job) = rows.first() else {
        return Ok(false);
    };
    let mut enriched = None;
    let mut retry = ImageRetries::new();
    let mut limited = false;
    if job["active"] == true
        && let Some(items) = job["media"].as_array()
    {
        let mut media = items.clone();
        let (changed, retry_images, waits_for_capacity) =
            fill_media_blurhashes(&mut media, job["image_retry_counts"].as_object()).await;
        retry = retry_images;
        limited = waits_for_capacity;
        enriched = changed.then(|| json!(media).to_string());
    }
    finish_media_blurhash(&mut db, job, &lease, enriched.as_deref(), &retry, limited).await?;
    Ok(true)
}

async fn finish_media_blurhash(
    db: &mut toasty::Db,
    job: &Value,
    lease: &str,
    enriched: Option<&str>,
    retry: &ImageRetries,
    limited: bool,
) -> Result<(), AppError> {
    let post_id = string(job, "id")?;
    let schedule_order = string(job, "schedule_order")?;
    let mut tx = db.transaction().await?;
    // Inbound delivery locks the post before its queue entry. Use the same order here.
    let versions = query(
        &mut tx,
        "SELECT json_build_object('actor_id',p.actor_id,'updated_at',p.updated_at,'media',p.media,
           'active',p.deleted_at IS NULL AND NOT a.blocked)::text
         FROM apub_remote_posts p JOIN apub_actors a ON a.id=p.actor_id
         WHERE p.id=$1 FOR UPDATE OF p",
        &[post_id],
    )
    .await?;
    let owned = query(
        &mut tx,
        "SELECT '{}'::text FROM apub_media_blurhash_queue
         WHERE schedule_order=$1::bigint AND lease_id=$2 FOR UPDATE",
        &[schedule_order, lease],
    )
    .await?;
    if owned.is_empty() {
        return Ok(());
    }
    let current = versions.first().filter(|row| row["active"] == true);
    let same_version = current.is_some_and(|row| {
        job["active"] == true
            && row["actor_id"] == job["actor_id"]
            && row["updated_at"] == job["updated_at"]
            && row["media"] == job["media"]
    });
    if same_version && let Some(enriched) = enriched {
        let updated = string(job, "updated_at")?
            .parse::<jiff::Timestamp>()
            .map_err(internal)?;
        store_blurhashes(
            &mut tx,
            post_id,
            string(job, "actor_id")?,
            updated,
            &job["media"].to_string(),
            enriched,
        )
        .await?;
    }
    let retry_current = same_version && !retry.is_empty();
    let retry_new_version = !same_version
        && current
            .and_then(|row| row["media"].as_array())
            .is_some_and(|media| media.iter().any(needs_media_blurhash));
    if retry_current {
        let delay = if limited {
            60
        } else if retry.values().any(|tries| *tries >= 2) {
            120
        } else {
            30
        };
        toasty::sql::statement(
            "UPDATE apub_media_blurhash_queue SET lease_id=NULL, image_retry_counts=$3::jsonb,
             available_at=now()+$4::integer*interval '1 second'
             WHERE schedule_order=$1::bigint AND lease_id=$2",
        )
        .bind(schedule_order)
        .bind(lease)
        .bind(json!(retry).to_string())
        .bind(delay.to_string())
        .exec(&mut tx)
        .await?;
    } else if retry_new_version {
        toasty::sql::statement(
            "UPDATE apub_media_blurhash_queue SET lease_id=NULL,image_retry_counts=NULL,
             available_at=now() WHERE schedule_order=$1::bigint AND lease_id=$2",
        )
        .bind(schedule_order)
        .bind(lease)
        .exec(&mut tx)
        .await?;
    } else {
        toasty::sql::statement(
            "DELETE FROM apub_media_blurhash_queue WHERE schedule_order=$1::bigint AND lease_id=$2",
        )
        .bind(schedule_order)
        .bind(lease)
        .exec(&mut tx)
        .await?;
    }
    tx.commit().await?;
    Ok(())
}

pub(super) async fn store_blurhashes(
    db: &mut impl toasty::db::Executor,
    post_id: &str,
    actor_id: &str,
    updated: jiff::Timestamp,
    original: &str,
    enriched: &str,
) -> Result<(), toasty::Error> {
    // The primary key limits this write to one row. Check both the timestamp
    // and attachment snapshot because a canonical refresh can reuse the timestamp.
    toasty::sql::statement(
        "UPDATE apub_remote_posts SET media=$5::jsonb WHERE id=$1 AND actor_id=$2
         AND updated_at=$3::timestamptz AND deleted_at IS NULL AND media=$4::jsonb",
    )
    .bind(post_id)
    .bind(actor_id)
    .bind(updated.to_string())
    .bind(original)
    .bind(enriched)
    .exec(db)
    .await?;
    Ok(())
}

pub(super) fn media(value: &Value) -> Vec<Value> {
    let values = value
        .as_array()
        .map(Vec::as_slice)
        .unwrap_or_else(|| std::slice::from_ref(value));
    values
        .iter()
        .take(10)
        .filter_map(|item| {
            let mime = item["mediaType"]
                .as_str()
                .unwrap_or("")
                .split(';')
                .next()
                .unwrap_or("")
                .trim()
                .to_ascii_lowercase();
            let mime = mime.as_str();
            let document = mime.starts_with("text/")
                || mime.starts_with("application/vnd.openxmlformats-officedocument.")
                || mime.starts_with("application/vnd.oasis.opendocument.")
                || matches!(
                    mime,
                    "message/rfc822"
                        | "application/vnd.ms-outlook"
                        | "application/zip"
                        | "application/x-zip-compressed"
                        | "application/json"
                        | "application/xml"
                );
            if (!crate::storage::is_inline_allowed_mime(mime) && !document) || mime == "image/avif"
            {
                return None;
            }
            let mut image = avatar(item)?;
            // Only raster images use the size-limited image proxy. Other media are
            // played directly by the browser and must not enter the image registry.
            if !mime.starts_with("image/") {
                image.as_object_mut()?.remove("image_id");
            }
            image["media_type"] = json!(mime);
            image["is_sensitive"] = json!(item["sensitive"] == true);
            image["name"] = json!(
                item["name"]
                    .as_str()
                    .unwrap_or("")
                    .chars()
                    .take(1000)
                    .collect::<String>()
            );
            for key in ["width", "height"] {
                if let Some(size) = item[key]
                    .as_u64()
                    .filter(|n| *n > 0 && *n <= i32::MAX as u64)
                {
                    image[key] = json!(size);
                }
            }
            if let Some(hash) = item["blurhash"]
                .as_str()
                .filter(|hash| valid_blurhash(hash))
            {
                image["blurhash"] = json!(hash);
            }
            Some(image)
        })
        .collect()
}
// BlurHash uses base83 and 1..=9 components on each axis (6..=166 bytes).
fn valid_blurhash(hash: &str) -> bool {
    const BASE83: &[u8] =
        b"0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz#$%*+,-.:;=?@[]^_{|}~";
    let bytes = hash.as_bytes();
    if !(6..=166).contains(&bytes.len()) || !bytes.iter().all(|b| BASE83.contains(b)) {
        return false;
    }
    let size = BASE83.iter().position(|b| *b == bytes[0]).unwrap();
    size <= 80 && bytes.len() == 4 + 2 * (size % 9 + 1) * (size / 9 + 1)
}

fn shortcode(value: &str) -> Option<(&str, Option<&str>)> {
    static NAME: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| {
        regex::Regex::new(r"^:([A-Za-z0-9_+\-]{1,100})(?:@([A-Za-z0-9.\-]{1,253}))?:$").unwrap()
    });
    let captures = NAME.captures(value)?;
    Some((
        captures.get(1)?.as_str(),
        captures.get(2).map(|m| m.as_str()),
    ))
}

// Misskey imports reaction Emoji tags into the sender's namespace. Reserve a
// name longer than the workspace's 64-character limit for forwarded images.
pub(super) fn forwarded_reaction_name(value: &Value) -> Option<String> {
    let image_id = value["image_id"].as_str()?;
    (value["local"] != true && valid_image_id(image_id)).then(|| format!(":zoo_remote_{image_id}:"))
}

fn valid_image_id(image_id: &str) -> bool {
    image_id.len() == 64
        && image_id
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

pub(super) fn channel_reaction_key(image_id: &str, name: &str) -> Option<String> {
    (shortcode(name).is_some() && valid_image_id(image_id))
        .then(|| format!("apub:{image_id}:{name}"))
}

pub(crate) fn channel_reaction_parts(value: &str) -> Option<(&str, &str)> {
    let (image_id, name) = value.strip_prefix("apub:")?.split_once(':')?;
    channel_reaction_key(image_id, name)?;
    Some((image_id, name))
}

pub(super) fn tags(value: &Value) -> Vec<Value> {
    let values: &[Value] = match value {
        Value::Array(v) => v,
        Value::Object(_) => std::slice::from_ref(value),
        _ => &[],
    };
    values
        .iter()
        .take(128)
        .filter_map(|tag| {
            if tag["type"] != "Emoji" {
                return None;
            }
            let name = tag["name"].as_str()?;
            let name = if name.starts_with(':') || name.ends_with(':') {
                name.to_owned()
            } else {
                format!(":{name}:")
            };
            shortcode(&name)?;
            let icon = first_image(&tag["icon"])?;
            let mut descriptor = avatar(icon)?;
            descriptor["name"] = json!(name);
            descriptor["id"] = json!(tag["id"].as_str().filter(|v| https(v)));
            for key in ["width", "height"] {
                descriptor[key] = json!(icon[key].as_u64().filter(|v| *v > 0 && *v <= 65535));
            }
            Some(descriptor)
        })
        .collect()
}
pub(super) async fn remember(
    tx: &mut toasty::Transaction<'_>,
    emojis: &[Value],
) -> Result<(), AppError> {
    register_images(tx, emojis).await?;
    toasty::sql::statement(
        "DELETE FROM apub_emoji_images WHERE last_seen_at<now()-interval '30 days' AND NOT EXISTS(SELECT 1 FROM apub_reactions r WHERE r.emoji->>'image_id'=apub_emoji_images.id)",
    )
    .exec(tx)
    .await?;
    Ok(())
}
pub(super) async fn register_images(
    tx: &mut toasty::Transaction<'_>,
    emojis: &[Value],
) -> Result<(), AppError> {
    // Local images use their direct URL, never the remote proxy registry.
    // Validate at this shared sink as well as excluding local feed descriptors.
    let emojis: Vec<_> = emojis
        .iter()
        .filter(|emoji| {
            emoji["local"] != true
                && emoji["image_id"].as_str().is_some_and(|id| {
                    id.len() == 64
                        && id
                            .bytes()
                            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
                })
                && emoji["url"].as_str().is_some_and(https)
        })
        .collect();
    toasty::sql::statement("INSERT INTO apub_emoji_images(id,url) SELECT DISTINCT e->>'image_id',e->>'url' FROM jsonb_array_elements($1::jsonb) e ON CONFLICT(id) DO UPDATE SET last_seen_at=now() WHERE apub_emoji_images.last_seen_at<now()-interval '1 day'").bind(json!(emojis).to_string()).exec(&mut *tx).await?;
    Ok(())
}

pub(super) fn reaction(activity: &Value) -> Result<(String, Option<Value>), AppError> {
    let explicit = activity["_misskey_reaction"].is_string();
    let value = activity["_misskey_reaction"]
        .as_str()
        .or_else(|| activity["content"].as_str())
        .unwrap_or("❤");
    if !explicit && !value.starts_with(':') && emojis::get(value).is_none() {
        return Ok(("❤️".into(), None));
    }
    if value.starts_with(':') {
        let invalid_tag =
            || AppError::BadRequest("Custom reaction requires a valid Emoji tag".into());
        let (bare, host) = shortcode(value).ok_or_else(invalid_tag)?;
        let tags = tags(&activity["tag"]);
        let bare_name = format!(":{bare}:");
        let mut matches = tags.iter().filter(|tag| tag["name"] == bare_name);
        let tag = tags
            .iter()
            .find(|tag| tag["name"] == value)
            .or_else(|| {
                host?;
                let first = matches.next()?;
                // Misskey can qualify the Like while sending the unqualified name in its tag.
                matches
                    .all(|other| other["image_id"] == first["image_id"])
                    .then_some(first)
            })
            .ok_or_else(invalid_tag)?;
        Ok((string(tag, "name")?.to_owned(), Some(tag.clone())))
    } else if value.chars().count() <= 32 && emojis::get(value).is_some() {
        Ok((emojis::get(value).unwrap().as_str().to_owned(), None))
    } else {
        Err(AppError::BadRequest("Invalid emoji reaction".into()))
    }
}
// A relay may send a qualified Like without a tag. Reuse an emoji already
// received on this post when its ActivityPub ID identifies that same instance.
pub(super) async fn received_reaction(
    tx: &mut toasty::Transaction<'_>,
    post_id: &str,
    activity: &Value,
    sender: &str,
) -> Result<(String, Option<Value>), AppError> {
    let value = activity["_misskey_reaction"]
        .as_str()
        .or_else(|| activity["content"].as_str());
    let result = reaction(activity);
    if let Ok((_, Some(tag))) = &result
        && let Some((_, Some(host))) = value.and_then(shortcode)
    {
        let sender = reqwest::Url::parse(sender).ok();
        let tag_id = tag["id"]
            .as_str()
            .and_then(|id| reqwest::Url::parse(id).ok());
        let sender_host = sender.as_ref().and_then(reqwest::Url::host_str);
        let claimed_host = if host == "." { sender_host } else { Some(host) };
        let exact = tag["name"].as_str() == value;
        let id_host = tag_id.as_ref().and_then(reqwest::Url::host_str);
        let matches_host =
            |actual: &str| claimed_host.is_some_and(|host| host.eq_ignore_ascii_case(actual));
        // Exact attached names can omit the ID. A bare tag without an ID
        // can only infer its namespace from the authenticated sender.
        if !id_host
            .map(matches_host)
            .unwrap_or_else(|| exact || sender_host.is_some_and(matches_host))
        {
            return Err(AppError::BadRequest(
                "Reaction emoji instance does not match its tag".into(),
            ));
        }
    }
    if result.is_ok() || !matches!(&activity["tag"], Value::Null) && activity["tag"] != json!([]) {
        return result;
    }
    let Some((bare, Some(host))) = value
        .and_then(shortcode)
        .filter(|(_, host)| *host != Some("."))
    else {
        return result;
    };
    let bare_name = format!(":{bare}:");
    let options = received_options(tx, post_id).await?;
    let mut matches = options.into_iter().filter(|e| {
        (e["name"] == bare_name || e["name"].as_str() == value)
            && e["id"]
                .as_str()
                .and_then(|id| reqwest::Url::parse(id).ok())
                .and_then(|id| id.host_str().map(str::to_owned))
                .is_some_and(|origin| origin.eq_ignore_ascii_case(host))
    });
    if let Some(first) = matches.next()
        && matches.all(|other| other["image_id"] == first["image_id"])
    {
        return Ok((string(&first, "name")?.to_owned(), Some(first)));
    }
    result
}

pub(super) fn as_tag(value: &Value) -> Value {
    json!({"id":value["id"],"type":"Emoji","name":value["name"],"icon":{"type":"Image","url":value["url"],"width":value["width"],"height":value["height"]}})
}
#[derive(Deserialize)]
struct Options {
    post_id: String,
}
async fn options(
    State(state): State<AppState>,
    user: AuthUser,
    Query(input): Query<Options>,
) -> Result<Json<Value>, AppError> {
    let target = interactions::target(&state, &user, &input.post_id).await?;
    let mut db = state.db.clone();
    let mut tx = db.transaction().await?;
    if target["remote"] == true
        && target["visibility"] == "public"
        && query(
            &mut tx,
            "SELECT '{}'::text FROM apub_post_reaction_emojis WHERE post_id=$1",
            &[&input.post_id],
        )
        .await?
        .is_empty()
    {
        drop(tx);
        super::remote_counts::ensure_reaction_options(
            &state,
            &input.post_id,
            string(&target, "author")?,
        )
        .await;
        tx = db.transaction().await?;
    }
    let mut values = workspace_options(&mut tx).await?;
    let received = received_options(&mut tx, &input.post_id).await?;
    if !received.is_empty() {
        register_images(&mut tx, &received).await?;
    }
    tx.commit().await?;
    for descriptor in received {
        if !values
            .iter()
            .any(|e| e["image_id"] == descriptor["image_id"] && e["name"] == descriptor["name"])
        {
            values.push(descriptor);
        }
    }
    Ok(Json(json!({"software":"zoo","emojis":values})))
}

// Only descriptors already received on this authorized target; never fetch a catalog.
pub(super) async fn received_options(
    tx: &mut toasty::Transaction<'_>,
    post_id: &str,
) -> Result<Vec<Value>, AppError> {
    query(tx, "SELECT e::text FROM apub_remote_posts p CROSS JOIN LATERAL jsonb_array_elements(p.emojis) e WHERE p.id=$1 AND jsonb_typeof(e)='object'
        UNION SELECT e::text FROM apub_post_reaction_emojis c JOIN apub_remote_posts p ON p.id=c.post_id AND p.visibility='public'
          CROSS JOIN LATERAL jsonb_array_elements(c.emojis) e WHERE c.post_id=$1
        UNION SELECT r.emoji::text FROM apub_reactions r WHERE r.post_id=$1 AND jsonb_typeof(r.emoji)='object'
          AND NOT EXISTS (SELECT 1 FROM apub_actors a WHERE a.id=r.actor_id AND a.blocked)
        UNION SELECT jsonb_build_object('name',substring(t.reaction FROM 71),'url',i.url,'image_id',i.id)::text
          FROM home_reaction_totals t JOIN apub_emoji_images i ON i.id=substring(t.reaction FROM 6 FOR 64)
          WHERE t.post_id=$1 AND t.source_kind=2 AND t.n>0 AND t.reaction LIKE 'apub:%'", &[post_id]).await
}

pub(super) fn workspace_emojis_in_text(options: &[Value], text: &str) -> Vec<Value> {
    let mut emojis = vec![];
    for emoji in options {
        if emoji["name"]
            .as_str()
            .is_some_and(|name| text.contains(name))
        {
            emojis.push(emoji.clone());
        }
        if let Some(aliases) = emoji["aliases"].as_array() {
            for alias in aliases.iter().filter_map(Value::as_str) {
                if !alias.bytes().all(|c| {
                    c.is_ascii_lowercase() || c.is_ascii_digit() || matches!(c, b'_' | b'-')
                }) {
                    continue;
                }
                let name = format!(":{alias}:");
                if text.contains(&name) {
                    let mut tag = emoji.clone();
                    tag["name"] = json!(name);
                    emojis.push(tag);
                }
            }
        }
    }
    emojis
}

pub(super) async fn workspace_name_emojis(
    tx: &mut toasty::Transaction<'_>,
    text: &str,
) -> Result<Vec<Value>, AppError> {
    static CODE: std::sync::LazyLock<regex::Regex> =
        std::sync::LazyLock::new(|| regex::Regex::new(r":[a-z0-9_-]+:").unwrap());
    let names: std::collections::BTreeSet<_> = CODE
        .find_iter(text)
        .take(128)
        .map(|m| m.as_str().trim_matches(':'))
        .collect();
    if names.is_empty() {
        return Ok(vec![]);
    }
    let rows = query(
        tx,
        "WITH names AS MATERIALIZED (SELECT jsonb_array_elements_text($1::jsonb) AS name),
        candidates AS MATERIALIZED (
          SELECT * FROM display_workspace_emojis e
          WHERE e.name IN (SELECT name FROM names) OR e.aliases ?| ARRAY(SELECT name FROM names)
        )
        SELECT DISTINCT ON (code.name) (to_jsonb(e)||jsonb_build_object('name',code.name))::text
        FROM names code JOIN candidates e ON e.name=code.name OR e.aliases ? code.name
        ORDER BY code.name,(e.name=code.name) DESC,e.name",
        &[&json!(names).to_string()],
    )
    .await?;
    rows.iter().map(workspace_descriptor).collect()
}

pub(crate) async fn workspace_options(
    tx: &mut toasty::Transaction<'_>,
) -> Result<Vec<Value>, AppError> {
    let rows = query(
        tx,
        "SELECT row_to_json(e)::text FROM display_workspace_emojis e ORDER BY name",
        &[],
    )
    .await?;

    rows.iter().map(workspace_descriptor).collect()
}

fn workspace_descriptor(e: &Value) -> Result<Value, AppError> {
    let url = string(e, "url")?;
    let url = if url.starts_with('/') {
        format!("{}{url}", base_url().unwrap_or_default())
    } else {
        url.to_owned()
    };
    let image_id = openssl::sha::sha256(url.as_bytes())
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect::<String>();
    Ok(
        json!({"name":format!(":{}:",string(e,"name")?),"url":url,"id":url,"image_id":image_id,"local":true,"category":e["category"],"aliases":e["aliases"],"width":e["width"],"height":e["height"]}),
    )
}

async fn image(
    State(state): State<AppState>,
    Path(id): Path<String>,
    request: axum::extract::Request,
) -> Result<Response, AppError> {
    serve_image(state, id, request, false).await
}
async fn media_image(
    State(state): State<AppState>,
    Path(id): Path<String>,
    request: axum::extract::Request,
) -> Result<Response, AppError> {
    serve_image(state, id, request, true).await
}
async fn serve_image(
    state: AppState,
    id: String,
    request: axum::extract::Request,
    media: bool,
) -> Result<Response, AppError> {
    let peer = request
        .extensions()
        .get::<axum::extract::ConnectInfo<std::net::SocketAddr>>()
        .map(|v| v.0.ip());
    let peer = client_ip::resolve(
        peer,
        request.headers(),
        matches!(
            std::env::var("ACTIVITYPUB_CLOUDFLARE_TUNNEL").as_deref(),
            Ok("true" | "1")
        ),
    )?;
    let mut db = state.db.clone();
    let mut tx = db.transaction().await?;
    let image = one(
        &mut tx,
        "SELECT json_build_object('url',url)::text FROM apub_emoji_images WHERE id=$1",
        &[&id],
    )
    .await?;
    drop(tx);
    let url = reqwest::Url::parse(string(&image, "url")?).map_err(internal)?;
    let cached = match emoji_cache::get(
        &format!("{}:{id}", if media { "media" } else { "emoji" }),
        peer,
        || load_image(url, media),
    )
    .await
    {
        Err(AppError::RateLimited) => {
            return Ok((
                axum::http::StatusCode::TOO_MANY_REQUESTS,
                [
                    (header::RETRY_AFTER, "60"),
                    (header::CACHE_CONTROL, "no-store"),
                ],
                Json(json!({"error":"Rate limit exceeded"})),
            )
                .into_response());
        }
        result => result?,
    };
    Ok(([(header::CONTENT_TYPE,cached.mime.as_str()),(header::CACHE_CONTROL,"public, max-age=300"),(header::X_CONTENT_TYPE_OPTIONS,"nosniff"),(header::CONTENT_SECURITY_POLICY,"sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src data:; frame-ancestors 'none'")],cached.bytes).into_response())
}
async fn load_image(url: reqwest::Url, media: bool) -> Result<emoji_cache::Image, AppError> {
    let (mime, bytes) = if bridge::enabled() {
        let response = bridge::call(bridge::Command::Image {
            url: url.to_string(),
            media,
        })
        .await?;
        read_image_bytes(response, media).await?
    } else {
        download_image(url, media).await?
    };
    decode_image(mime, bytes, media, false).await
}

pub(super) async fn download_image(
    url: reqwest::Url,
    media: bool,
) -> Result<(String, Vec<u8>), AppError> {
    let response = transport::safe_client(&url)
        .await?
        .get(url)
        .header(header::ACCEPT, "image/*")
        .send()
        .await
        .map_err(|_| AppError::BadGateway("Emoji image request failed".into()))?;
    read_image_bytes(response, media).await
}

async fn load_worker_image(
    url: reqwest::Url,
) -> Result<emoji_cache::Image, emoji_cache::FetchError> {
    use emoji_cache::FetchError;
    let (mime, bytes) = tokio::time::timeout(Duration::from_secs(5), download_image(url, true))
        .await
        .map_err(|_| {
            FetchError::Uncached(AppError::BadGateway("Emoji image request timed out".into()))
        })?
        .map_err(FetchError::Cacheable)?;
    decode_image(mime, bytes, true, true)
        .await
        .map_err(|error| {
            if matches!(error, AppError::RateLimited) {
                FetchError::Uncached(error)
            } else {
                FetchError::Cacheable(error)
            }
        })
}

pub(super) fn unavailable_image(message: &str) -> AppError {
    AppError::Coded {
        status: axum::http::StatusCode::BAD_GATEWAY,
        code: "unsupported_federated_image",
        message: message.to_owned(),
        extra: Default::default(),
    }
}

async fn read_image_bytes(
    mut response: reqwest::Response,
    media: bool,
) -> Result<(String, Vec<u8>), AppError> {
    let status = response.status();
    if !status.is_success() {
        return Err(
            if status.is_server_error() || matches!(status.as_u16(), 408 | 429) {
                AppError::BadGateway("Emoji image unavailable".into())
            } else {
                unavailable_image("Emoji image unavailable")
            },
        );
    }
    let mime = response
        .headers()
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .split(';')
        .next()
        .unwrap_or("")
        .to_owned();
    if !matches!(
        mime.as_str(),
        "image/png" | "image/jpeg" | "image/gif" | "image/webp" | "image/avif" | "image/svg+xml"
    ) {
        return Err(unavailable_image("Unsupported emoji image"));
    }
    let mut data = vec![];
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|_| AppError::BadGateway("Emoji image transfer failed".into()))?
    {
        // Emoji retain their 2 MiB limit; photos use 8 MiB. The shared cache is 32 MiB.
        if data.len() + chunk.len() > (if media { 8 } else { 2 }) * 1024 * 1024 {
            return Err(unavailable_image("Emoji image too large"));
        }
        data.extend_from_slice(&chunk);
    }
    Ok((mime, data))
}

#[cfg(test)]
async fn read_image(
    response: reqwest::Response,
    media: bool,
) -> Result<emoji_cache::Image, AppError> {
    let (mime, data) = read_image_bytes(response, media).await?;
    decode_image(mime, data, media, false).await
}

async fn decode_image(
    mime: String,
    mut data: Vec<u8>,
    media: bool,
    worker: bool,
) -> Result<emoji_cache::Image, AppError> {
    let blurhash = if media {
        let kind = mime.clone();
        let decoders = &citadel_media::home_images::DECODERS;
        let permit = if worker {
            decoders.try_acquire().map_err(|_| AppError::RateLimited)?
        } else {
            decoders
                .acquire()
                .await
                .map_err(|_| AppError::RateLimited)?
        };
        let (returned_data, hash) = tokio::task::spawn_blocking(move || {
            // Keep the permit in the blocking task if the HTTP request is cancelled.
            let _permit = permit;
            let hash = citadel_media::home_images::image_blurhash(&kind, &data);
            (data, hash)
        })
        .await
        .map_err(|e| AppError::Internal(e.into()))?;
        data = returned_data;
        Some(hash.ok_or_else(|| unavailable_image("Invalid image dimensions or pixels"))?)
    } else {
        None
    };
    Ok(emoji_cache::Image {
        mime,
        bytes: data,
        blurhash,
    })
}

// Quote labels use the parsed serialization so Unicode formatting characters cannot
// change the visible destination. Image URL handling intentionally keeps its existing policy.
fn quote_url(value: &str) -> Option<reqwest::Url> {
    if value.len() > 2048
        || value
            .chars()
            .any(|c| c.is_whitespace() || c.is_control() || matches!(c, '<' | '>'))
    {
        return None;
    }
    let url = reqwest::Url::parse(value).ok()?;
    (url.scheme() == "https"
        && url.host_str().is_some()
        && url.username().is_empty()
        && url.password().is_none()
        && url.port_or_known_default() == Some(443)
        && url.as_str().len() <= 2048)
        .then_some(url)
}

pub(super) fn note_quote_uri(note: &Value) -> Option<reqwest::Url> {
    ["quoteUrl", "quoteUri", "_misskey_quote", "quote"]
        .into_iter()
        .find_map(|key| note[key].as_str().and_then(quote_url))
}

pub(super) fn note_content(note: &Value) -> Result<String, AppError> {
    // Keep the URL in the content for clients that do not render quote cards.
    let quote = note_quote_uri(note);
    let html = match note["content"].as_str() {
        Some(content) => content,
        None if quote.is_some() && note["content"].is_null() => "",
        _ => return Err(AppError::BadRequest("Missing content".into())),
    };
    let source = (note["source"]["mediaType"] == "text/x.misskeymarkdown")
        .then(|| note["source"]["content"].as_str())
        .flatten()
        .or_else(|| note["_misskey_content"].as_str());
    if html.len() > 128 * 1024 || source.is_some_and(|value| value.len() > 128 * 1024) {
        return Err(AppError::BadRequest("Note too large".into()));
    }
    let mut content = source
        .map(str::to_owned)
        .unwrap_or_else(|| plain_content(html));
    if let Some(quote) = quote {
        let quote = quote.as_str();
        let link = format!("<{quote}>");
        let already_linked = content
            .split_whitespace()
            .any(|word| word == quote || word == link);
        if !already_linked {
            if !content.is_empty() {
                content.push_str("\n\n");
            }
            content.push_str(&link);
        }
    }
    Ok(content)
}

pub(super) fn plain_content(raw: &str) -> String {
    let alt = regex::Regex::new(r#"(?is)<img\b[^>]*\balt=["']([^"']*)["'][^>]*>"#)
        .unwrap()
        .replace_all(raw, "$1");
    let lines = regex::Regex::new("(?i)<br\\s*/?>|</p>")
        .unwrap()
        .replace_all(&alt, "\n");
    let plain = regex::Regex::new("<[^>]*>")
        .unwrap()
        .replace_all(&lines, "");
    html_escape::decode_html_entities(&plain).into_owned()
}

#[cfg(test)]
mod avatar_tests {
    use super::*;
    #[test]
    fn actor_icons_use_registered_https_image_ids() {
        let icon = json!({"type":"Image","url":"https://cdn.peer.example/avatar.png"});
        let value = avatar(&icon).unwrap();
        assert_eq!(value["url"], icon["url"]);
        assert_eq!(value["image_id"].as_str().unwrap().len(), 64);
        assert_eq!(avatar(&json!([icon])), Some(value));
        for url in [
            "http://peer.example/icon.png",
            "data:image/png;base64,eA==",
            "javascript:alert(1)",
            "https://user:password@peer.example/icon.png",
            "https://peer.example:8443/icon.png",
        ] {
            assert!(avatar(&json!({"url":url})).is_none());
        }
        assert!(avatar(&Value::Null).is_none());
    }
}

#[cfg(test)]
mod media_proxy_tests {
    use super::*;

    #[tokio::test]
    async fn worker_classifies_a_busy_decoder_as_local_capacity() {
        let slots = citadel_media::home_images::DECODERS
            .acquire_many(2)
            .await
            .unwrap();
        let result = decode_image("image/png".into(), png(0), true, true).await;
        drop(slots);
        assert!(matches!(result, Err(AppError::RateLimited)));
    }

    async fn payload(
        bytes: Vec<u8>,
        mime: &str,
        media: bool,
    ) -> Result<emoji_cache::Image, AppError> {
        let upstream = wiremock::MockServer::start().await;
        wiremock::Mock::given(wiremock::matchers::method("GET"))
            .respond_with(
                wiremock::ResponseTemplate::new(200)
                    .set_body_bytes(bytes)
                    .insert_header("content-type", mime),
            )
            .mount(&upstream)
            .await;
        // Exercise the production response reader; only this test bypasses public HTTPS DNS.
        let response = reqwest::get(upstream.uri()).await.unwrap();
        read_image(response, media).await
    }

    #[tokio::test]
    async fn only_temporary_upstream_failures_are_retryable() {
        let upstream = wiremock::MockServer::start().await;
        for status in [404, 429, 503] {
            wiremock::Mock::given(wiremock::matchers::path(format!("/{status}")))
                .respond_with(wiremock::ResponseTemplate::new(status))
                .mount(&upstream)
                .await;
            let url = format!("{}/{status}", upstream.uri());
            let key = uuid::Uuid::new_v4().to_string();
            let first = emoji_cache::get(&key, None, || async {
                read_image(reqwest::get(&url).await.unwrap(), true).await
            })
            .await;
            let cached = emoji_cache::get(&key, None, || async {
                panic!("cached error was unexpectedly fetched again")
            })
            .await;
            for result in [first, cached] {
                assert_eq!(
                    matches!(result, Err(AppError::BadGateway(_))),
                    status != 404
                );
            }
        }
        assert!(matches!(
            payload(vec![], "video/mp4", true).await,
            Err(AppError::Coded {
                code: "unsupported_federated_image",
                ..
            })
        ));
    }

    fn png(size: usize) -> Vec<u8> {
        let mut bytes = std::io::Cursor::new(Vec::new());
        image::DynamicImage::new_rgb8(2, 2)
            .write_to(&mut bytes, image::ImageFormat::Png)
            .unwrap();
        let mut bytes = bytes.into_inner();
        bytes.resize(size.max(bytes.len()), 0);
        bytes
    }

    #[tokio::test]
    async fn received_media_uses_generated_blurhash_only_when_missing() {
        let image = payload(png(0), "image/png", true).await.unwrap();
        let generated = image.blurhash.clone().unwrap();
        assert!(valid_blurhash(&generated));
        let original = "LEHV6nWB2yk8pyo0adR*.7kCMdnj";
        let url = "https://example.test/received-media-blurhash.png";
        let missing = json!({"mediaType":"image/png","url":url});
        let mut media = note_media(&json!({"attachment":[
            missing,
            {"mediaType":"image/png","url":url,"blurhash":original},
            {"mediaType":"video/mp4","url":"https://example.test/movie.mp4"},
        ]}));
        let key = format!("media:{}", media[0]["image_id"].as_str().unwrap());
        emoji_cache::get(&key, None, || async { Ok(image) })
            .await
            .unwrap();

        assert_eq!(
            fill_media_blurhashes(&mut media, None).await,
            (true, ImageRetries::new(), false)
        );

        assert_eq!(media[0]["blurhash"], generated);
        assert_eq!(media[1]["blurhash"], original);
        assert!(media[2]["blurhash"].is_null());
    }

    #[tokio::test]
    async fn blurhash_retry_keeps_only_the_temporarily_failed_image_ids() {
        let mut media = note_media(&json!({"attachment":[
            {"mediaType":"image/png","url":"https://example.test/permanent-blurhash.png"},
            {"mediaType":"image/png","url":"https://example.test/temporary-blurhash.png"},
        ]}));
        let permanent = media[0]["image_id"].as_str().unwrap().to_owned();
        let temporary = media[1]["image_id"].as_str().unwrap().to_owned();
        let _ = emoji_cache::get(&format!("media:{permanent}"), None, || async {
            Err(unavailable_image("Unsupported image"))
        })
        .await;
        let _ = emoji_cache::get(&format!("media:{temporary}"), None, || async {
            Err(AppError::BadGateway("Temporary image failure".into()))
        })
        .await;

        assert_eq!(
            fill_media_blurhashes(&mut media, None).await,
            (false, ImageRetries::from([(temporary.clone(), 1)]), false)
        );
        assert_eq!(
            fill_media_blurhashes(
                &mut media,
                Some(json!({(permanent): 0}).as_object().unwrap())
            )
            .await,
            (false, ImageRetries::new(), false)
        );

        let mut rate_limited = note_media(&json!({"attachment": [
            {"mediaType":"image/png","url":"https://example.test/limited-blurhash.png"},
        ]}));
        let limited_id = rate_limited[0]["image_id"].as_str().unwrap().to_owned();
        let _ = emoji_cache::get(&format!("media:{limited_id}"), None, || async {
            Err(AppError::RateLimited)
        })
        .await;
        assert_eq!(
            fill_media_blurhashes(&mut rate_limited, None).await,
            (false, ImageRetries::from([(limited_id.clone(), 0)]), true)
        );
        media.push(rate_limited.remove(0));
        let previous = json!({(temporary): 2, (limited_id.clone()): 0});
        assert_eq!(
            fill_media_blurhashes(&mut media, previous.as_object()).await,
            (false, ImageRetries::from([(limited_id, 0)]), true)
        );
    }

    #[tokio::test]
    #[ignore = "requires PostgreSQL with ActivityPub tables"]
    async fn delayed_blurhash_write_keeps_a_newer_attachment_version() -> anyhow::Result<()> {
        let mut db = crate::db::init_db(&std::env::var("DATABASE_URL")?).await?;
        let actor = format!("https://example.test/users/{}", uuid::Uuid::new_v4());
        let note = format!("https://example.test/notes/{}", uuid::Uuid::new_v4());
        let old: jiff::Timestamp = "2026-01-01T00:00:00Z".parse()?;
        let new: jiff::Timestamp = "2026-01-02T00:00:00Z".parse()?;
        let original = r#"[{"url":"https://example.test/photo.png"}]"#;
        let replacement = r#"[{"url":"https://example.test/replacement.png"}]"#;
        let enriched = r#"[{"url":"https://example.test/photo.png","blurhash":"000000"}]"#;
        toasty::sql::statement("INSERT INTO apub_actors(id,inbox,followers_url,user_name,display_name,key_id,public_key) VALUES($1,$1,$1,'peer','Peer',$1,'test')")
            .bind(actor.as_str()).exec(&mut db).await?;
        toasty::sql::statement("INSERT INTO apub_remote_posts(id,actor_id,content,visibility,published,updated_at,media) VALUES($1,$2,'original','public',$3::timestamptz,$3::timestamptz,$4::jsonb)")
            .bind(note.as_str()).bind(actor.as_str()).bind(old.to_string()).bind(original).exec(&mut db).await?;

        // Exercise the two ways a newer delivery can replace the saved version.
        toasty::sql::statement(
            "UPDATE apub_remote_posts SET content='updated',updated_at=$2::timestamptz WHERE id=$1",
        )
        .bind(note.as_str())
        .bind(new.to_string())
        .exec(&mut db)
        .await?;
        store_blurhashes(&mut db, &note, &actor, old, original, enriched).await?;
        let mut tx = db.transaction().await?;
        let row = one(
            &mut tx,
            "SELECT json_build_object('media',media)::text FROM apub_remote_posts WHERE id=$1",
            &[&note],
        )
        .await?;
        assert_eq!(row["media"], serde_json::from_str::<Value>(original)?);
        tx.commit().await?;

        toasty::sql::statement("UPDATE apub_remote_posts SET media=$2::jsonb WHERE id=$1")
            .bind(note.as_str())
            .bind(replacement)
            .exec(&mut db)
            .await?;
        store_blurhashes(&mut db, &note, &actor, new, original, enriched).await?;

        let mut tx = db.transaction().await?;
        let row = one(&mut tx, "SELECT json_build_object('content',content,'media',media)::text FROM apub_remote_posts WHERE id=$1", &[&note]).await?;
        assert_eq!(row["content"], "updated");
        assert_eq!(row["media"], serde_json::from_str::<Value>(replacement)?);
        let mut job = one(
            &mut tx,
            "SELECT json_build_object('id',id,'actor_id',actor_id,'updated_at',updated_at,
              'media',media,'active',true)::text FROM apub_remote_posts WHERE id=$1",
            &[&note],
        )
        .await?;
        tx.commit().await?;
        let mut tx = db.transaction().await?;
        job["schedule_order"] = one(
            &mut tx,
            "INSERT INTO apub_media_blurhash_queue(post_id,lease_id) VALUES($1,'current-lease')
             RETURNING to_json(schedule_order::text)::text",
            &[&note],
        )
        .await?;
        tx.commit().await?;
        let replacement_hash =
            r#"[{"url":"https://example.test/replacement.png","blurhash":"000000"}]"#;
        finish_media_blurhash(
            &mut db,
            &job,
            "expired-lease",
            Some(replacement_hash),
            &ImageRetries::new(),
            false,
        )
        .await?;
        let mut tx = db.transaction().await?;
        let unchanged = one(&mut tx,
            "SELECT json_build_object('media',p.media,'lease',q.lease_id)::text FROM apub_remote_posts p
             JOIN apub_media_blurhash_queue q ON q.post_id=p.id WHERE p.id=$1", &[&note]).await?;
        assert_eq!(unchanged["media"], job["media"]);
        assert_eq!(unchanged["lease"], "current-lease");
        tx.commit().await?;
        finish_media_blurhash(
            &mut db,
            &job,
            "current-lease",
            Some(replacement_hash),
            &ImageRetries::new(),
            false,
        )
        .await?;
        let mut tx = db.transaction().await?;
        let completed = one(&mut tx,
            "SELECT json_build_object('media',p.media,'queued',q.post_id IS NOT NULL)::text FROM apub_remote_posts p
             LEFT JOIN apub_media_blurhash_queue q ON q.post_id=p.id WHERE p.id=$1", &[&note]).await?;
        assert_eq!(
            completed["media"],
            serde_json::from_str::<Value>(replacement_hash)?
        );
        assert_eq!(completed["queued"], false);
        let mut limited_job = job.clone();
        limited_job["media"] = completed["media"].clone();
        tx.commit().await?;
        let mut tx = db.transaction().await?;
        limited_job["schedule_order"] = one(
            &mut tx,
            "INSERT INTO apub_media_blurhash_queue(post_id,lease_id) VALUES($1,'limited-lease')
             RETURNING to_json(schedule_order::text)::text",
            &[&note],
        )
        .await?;
        tx.commit().await?;
        finish_media_blurhash(
            &mut db,
            &limited_job,
            "limited-lease",
            None,
            &ImageRetries::from([("limited-image".into(), 0)]),
            true,
        )
        .await?;
        let mut tx = db.transaction().await?;
        let deferred = one(
            &mut tx,
            "SELECT json_build_object('retry',image_retry_counts,
              'deferred',lease_id IS NULL AND available_at>now())::text
             FROM apub_media_blurhash_queue WHERE post_id=$1",
            &[&note],
        )
        .await?;
        assert_eq!(deferred["retry"], json!({"limited-image":0}));
        assert_eq!(deferred["deferred"], true);
        Ok(())
    }

    #[tokio::test]
    async fn photo_and_emoji_transfer_limits_and_raster_validation() {
        assert!(
            payload(png(2 * 1024 * 1024), "image/png", false)
                .await
                .is_ok()
        );
        assert!(
            payload(png(2 * 1024 * 1024 + 1), "image/png", false)
                .await
                .is_err()
        );
        assert!(
            payload(png(8 * 1024 * 1024), "image/png", true)
                .await
                .is_ok()
        );
        assert!(
            payload(png(8 * 1024 * 1024 + 1), "image/png", true)
                .await
                .is_err()
        );
        assert!(
            payload(b"not a PNG".to_vec(), "image/png", true)
                .await
                .is_err()
        );
        assert!(payload(png(0), "image/jpeg", true).await.is_err());
        assert!(
            payload(b"<svg/>".to_vec(), "image/svg+xml", true)
                .await
                .is_err()
        );
    }
}

#[cfg(test)]
mod media_metadata_tests {
    use super::*;

    #[test]
    fn preserves_passive_media_without_registering_them_as_images() {
        for mime in [
            "application/pdf",
            "video/mp4",
            "audio/mpeg",
            "message/rfc822",
            "text/plain",
            "application/zip",
            "application/x-zip-compressed",
        ] {
            let received = media(&json!({"url":"https://peer.example/file", "mediaType":mime}));
            assert_eq!(received.len(), 1);
            assert_eq!(received[0]["media_type"], mime);
            assert!(received[0].get("image_id").is_none());
        }
        for mime in [
            "image/svg+xml",
            "application/javascript",
            "application/x-msdownload",
        ] {
            assert!(
                media(&json!({"url":"https://peer.example/file", "mediaType":mime})).is_empty()
            );
        }
        assert!(
            media(&json!({"url":"http://peer.example/file", "mediaType":"video/mp4"})).is_empty()
        );
    }

    #[test]
    fn preserves_federated_metadata_and_ignores_invalid_optional_values() {
        let hash = "LEHV6nWB2yk8pyo0adR*.7kCMdnj";
        let mut attachment = json!({"type":"Document","url":"https://peer.example/photo.png",
            "mediaType":"image/png","width":640,"height":480,"blurhash":hash});
        let received = media(&attachment);
        assert_eq!(received[0]["width"], 640);
        assert_eq!(received[0]["height"], 480);
        assert_eq!(received[0]["blurhash"], hash);
        for invalid in [
            json!("bad"),
            json!("0000000"),
            json!("00000!"),
            json!("~00000"),
            json!("é00000"),
            json!(42),
        ] {
            attachment["blurhash"] = invalid;
            attachment["width"] = json!(-1);
            attachment["height"] = json!(2147483648_u64);
            let received = media(&attachment);
            assert_eq!(received.len(), 1);
            for key in ["blurhash", "width", "height"] {
                assert!(received[0].get(key).is_none());
            }
        }
        for key in ["blurhash", "width", "height"] {
            attachment.as_object_mut().unwrap().remove(key);
        }
        assert_eq!(media(&attachment).len(), 1);
        let wrapped = json!([attachment]);
        assert_eq!(media(&wrapped).len(), 1);
    }
}
