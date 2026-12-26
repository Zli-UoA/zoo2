//! Misskey's Emoji tags and received reaction options. Images never bypass the server's DNS/SSRF policy.
use super::*;
use http::header;
use serde::Deserialize;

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
    let (_, url) = first_image(value)?;
    Some(image_descriptor(url))
}

fn image_descriptor(url: &str) -> Value {
    let image_id = openssl::sha::sha256(url.as_bytes())
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect::<String>();
    json!({"url":url,"image_id":image_id})
}
fn first_image(value: &Value) -> Option<(&Value, &str)> {
    let values = value
        .as_array()
        .map(Vec::as_slice)
        .unwrap_or_else(|| std::slice::from_ref(value));
    values.iter().take(8).find_map(|image| {
        let url = &image["url"];
        url.as_array()
            .map(Vec::as_slice)
            .unwrap_or_else(|| std::slice::from_ref(url))
            .iter()
            .take(8)
            .filter_map(|v| v.as_str().or_else(|| v["href"].as_str()))
            .find(|url| https(url))
            .map(|url| (image, url))
    })
}
testable! {
fn note_media(ports: &dyn Media, note: &Value) -> Vec<Value> {
    let mut images = media(ports, &note["attachment"]);
    if note["sensitive"] == true {
        for image in &mut images {
            image["is_sensitive"] = json!(true);
        }
    }
    images
}
}
fn needs_media_blurhash(item: &Value) -> bool {
    item["image_id"].is_string() && item["blurhash"].is_null()
}

testable! {
type ImageRetries = std::collections::BTreeMap<String, u64>;
}

testable! {
#[derive(Clone, Copy)]
enum ImageRetry {
    Capacity,
    Upstream,
}
}

testable! {
async fn fill_media_blurhashes(
    ports: &dyn Ports,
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
                || load_worker_image(ports, url),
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
}

testable! {
async fn queue_media_blurhash(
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
}

testable! {
async fn complete_next_media_blurhash(
    state: &Context,
    stop: Stop<'_>,
) -> Result<bool, AppError> {
    let mut db = state.db.clone();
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
        let (changed, retry_images, waits_for_capacity) = fill_media_blurhashes(
            state.ports,
            &mut media,
            job["image_retry_counts"].as_object(),
        )
        .await;
        retry = retry_images;
        limited = waits_for_capacity;
        enriched = changed.then(|| json!(media).to_string());
    }
    finish_media_blurhash(&mut db, job, &lease, enriched.as_deref(), &retry, limited).await?;
    Ok(true)
}
}

testable! {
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
}

testable! {
async fn store_blurhashes(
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
}

testable! {
fn media(ports: &dyn Media, value: &Value) -> Vec<Value> {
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
            if (!ports.is_inline_allowed_mime(mime) && !document) || mime == "image/avif" {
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
}
// BlurHash uses base83 and 1..=9 components on each axis (6..=166 bytes).
testable! {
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
testable! {
fn forwarded_reaction_name(value: &Value) -> Option<String> {
    let image_id = value["image_id"].as_str()?;
    (value["local"] != true && valid_image_id(image_id)).then(|| format!(":zoo_remote_{image_id}:"))
}
}

fn valid_image_id(image_id: &str) -> bool {
    image_id.len() == 64
        && image_id
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

testable! {
fn channel_reaction_key(image_id: &str, name: &str) -> Option<String> {
    (shortcode(name).is_some() && valid_image_id(image_id))
        .then(|| format!("apub:{image_id}:{name}"))
}
}

pub fn channel_reaction_parts(value: &str) -> Option<(&str, &str)> {
    let (image_id, name) = value.strip_prefix("apub:")?.split_once(':')?;
    channel_reaction_key(image_id, name)?;
    Some((image_id, name))
}

testable! {
fn tags(value: &Value) -> Vec<Value> {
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
            let (icon, url) = first_image(&tag["icon"])?;
            let mut descriptor = image_descriptor(url);
            descriptor["name"] = json!(name);
            descriptor["id"] = json!(tag["id"].as_str().filter(|v| https(v)));
            for key in ["width", "height"] {
                descriptor[key] = json!(icon[key].as_u64().filter(|v| *v > 0 && *v <= 65535));
            }
            Some(descriptor)
        })
        .collect()
}
}
testable! {
async fn remember(tx: &mut toasty::Transaction<'_>, emojis: &[Value]) -> Result<(), AppError> {
    register_images(tx, emojis).await?;
    toasty::sql::statement(
        "DELETE FROM apub_emoji_images WHERE last_seen_at<now()-interval '30 days' AND NOT EXISTS(SELECT 1 FROM apub_reactions r WHERE r.emoji->>'image_id'=apub_emoji_images.id)",
    )
    .exec(tx)
    .await?;
    Ok(())
}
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

testable! {
fn reaction(activity: &Value) -> Result<(String, Option<Value>), AppError> {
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

testable! {
fn as_tag(value: &Value) -> Value {
    json!({"id":value["id"],"type":"Emoji","name":value["name"],"icon":{"type":"Image","url":value["url"],"width":value["width"],"height":value["height"]}})
}
}
#[derive(Deserialize)]
pub struct Options {
    post_id: String,
}
pub async fn options(state: Context, user: Viewer, input: Options) -> Result<Value, AppError> {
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
    let mut values = workspace_options(state.ports, &mut tx).await?;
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
    Ok(json!({"software":"zoo","emojis":values}))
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

pub async fn workspace_options(
    ports: &dyn Media,
    tx: &mut toasty::Transaction<'_>,
) -> Result<Vec<Value>, AppError> {
    let rows = ports.workspace_emojis(tx).await?;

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

pub async fn serve_image(
    state: Context,
    id: String,
    peer: Option<std::net::IpAddr>,
    media: bool,
) -> Result<emoji_cache::Image, AppError> {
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
    emoji_cache::get(
        &format!("{}:{id}", if media { "media" } else { "emoji" }),
        peer,
        || load_image(state.ports, url, media),
    )
    .await
}
async fn load_image(
    ports: &dyn Ports,
    url: reqwest::Url,
    media: bool,
) -> Result<emoji_cache::Image, AppError> {
    let (mime, bytes) = if ports.bridge_enabled() {
        let response = ports
            .bridge_call(BridgeCommand::Image {
                url: url.to_string(),
                media,
            })
            .await?;
        read_image_bytes(response, media).await?
    } else {
        download_image(ports, url, media).await?
    };
    decode_image(ports, mime, bytes, media, false).await
}

pub async fn download_image(
    ports: &dyn Network,
    url: reqwest::Url,
    media: bool,
) -> Result<(String, Vec<u8>), AppError> {
    let response = ports
        .safe_client(&url)
        .await?
        .get(url)
        .header(header::ACCEPT, "image/*")
        .send()
        .await
        .map_err(|_| AppError::BadGateway("Emoji image request failed".into()))?;
    read_image_bytes(response, media).await
}

async fn load_worker_image(
    ports: &dyn Ports,
    url: reqwest::Url,
) -> Result<emoji_cache::Image, emoji_cache::FetchError> {
    use emoji_cache::FetchError;
    let (mime, bytes) =
        tokio::time::timeout(Duration::from_secs(5), download_image(ports, url, true))
            .await
            .map_err(|_| {
                FetchError::Uncached(AppError::BadGateway("Emoji image request timed out".into()))
            })?
            .map_err(FetchError::Cacheable)?;
    decode_image(ports, mime, bytes, true, true)
        .await
        .map_err(|error| {
            if matches!(error, AppError::RateLimited) {
                FetchError::Uncached(error)
            } else {
                FetchError::Cacheable(error)
            }
        })
}

testable! {
fn unavailable_image(message: &str) -> AppError {
    AppError::UnsupportedImage(message.to_owned())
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

#[cfg(feature = "test-support")]
pub async fn read_image(
    ports: &dyn Media,
    response: reqwest::Response,
    media: bool,
) -> Result<emoji_cache::Image, AppError> {
    let (mime, data) = read_image_bytes(response, media).await?;
    decode_image(ports, mime, data, media, false).await
}

testable! {
async fn decode_image(
    ports: &dyn Media,
    mime: String,
    mut data: Vec<u8>,
    media: bool,
    worker: bool,
) -> Result<emoji_cache::Image, AppError> {
    let blurhash = if media {
        let (returned_data, hash) = ports.image_blurhash(mime.clone(), data, worker).await?;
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

testable! {
fn note_quote_uri(note: &Value) -> Option<reqwest::Url> {
    ["quoteUrl", "quoteUri", "_misskey_quote", "quote"]
        .into_iter()
        .find_map(|key| note[key].as_str().and_then(quote_url))
}
}

testable! {
fn note_content(note: &Value) -> Result<String, AppError> {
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
}

// Keep only text and the context needed by the clients' MFM mention parsers.
// Tokenize before decoding entities so escaped markup never becomes a tag.
#[derive(Default)]
struct HtmlText {
    text: String,
    anchor: Option<(usize, reqwest::Url, bool)>,
    local_base: Option<String>,
    code_depth: usize,
    code_start: usize,
    preformatted: bool,
}

impl HtmlText {
    fn finish_code(&mut self) {
        let code = self.text.split_off(self.code_start);
        if self.preformatted || code.contains('\n') || code.contains('`') {
            if !self.text.is_empty() && !self.text.ends_with('\n') {
                self.text.push('\n');
            }
            if code.contains("```") {
                // MFM fences have a fixed length. Split literal closing tags across
                // adjacent plain spans so copying the displayed code stays lossless.
                self.text.push_str("<plain>");
                self.text
                    .push_str(&code.replace("</plain>", "<</plain><plain>/plain>"));
                self.text.push_str("</plain>\n");
            } else {
                self.text.push_str("```\n");
                self.text.push_str(&code);
                if !code.ends_with('\n') {
                    self.text.push('\n');
                }
                self.text.push_str("```\n");
            }
        } else {
            self.text.push('`');
            self.text.push_str(&code);
            self.text.push('`');
        }
    }

    fn finish_anchor(&mut self) {
        let Some((start, url, mention)) = self.anchor.take() else {
            return;
        };
        let Some(name) = self.text[start..].strip_prefix('@').filter(|name| {
            !name.is_empty()
                && name
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b))
        }) else {
            return;
        };
        let target = if !mention {
            // Keep ordinary links with a handle as their label out of mention resolution.
            url.to_string()
        } else if let Some(base) = self
            .local_base
            .as_deref()
            .filter(|base| **base == url.origin().ascii_serialization())
        {
            // Zoo profile routes use the actor's ID, never its preferred username.
            let id = url
                .path()
                .strip_prefix("/api/activitypub/users/")
                .or_else(|| url.path().strip_prefix("/public/users/"));
            if let Some(id) = id.filter(|id| !id.is_empty() && !id.contains('/')) {
                format!("{base}/public/users/{id}")
            } else {
                // No actor ID was supplied. Use the local account token.
                self.text.insert(start, ':');
                self.text.push(':');
                return;
            }
        } else {
            if let Some(host) = url.domain() {
                self.text.push('@');
                self.text.push_str(host);
            }
            return;
        };
        // A Zoo mention must not displace the article in the post's link preview.
        let prefix = if mention { "?" } else { "" };
        let link = format!(
            "{prefix}[@{name}]({})",
            target.replace('(', "%28").replace(')', "%29")
        );
        self.text.replace_range(start.., &link);
    }
}

struct HtmlSink(std::cell::RefCell<HtmlText>);

impl html5ever::tokenizer::TokenSink for HtmlSink {
    type Handle = ();

    fn process_token(
        &self,
        token: html5ever::tokenizer::Token,
        _: u64,
    ) -> html5ever::tokenizer::TokenSinkResult<()> {
        use html5ever::tokenizer::{CharacterTokens, EndTag, StartTag, TagToken, TokenSinkResult};
        let mut out = self.0.borrow_mut();
        match token {
            CharacterTokens(value) => out.text.push_str(&value),
            TagToken(tag) => {
                let attr = |name: &str| {
                    tag.attrs
                        .iter()
                        .find(|a| a.name.local.as_ref() == name)
                        .map(|a| a.value.as_ref())
                };
                match (tag.kind, tag.name.as_ref()) {
                    (StartTag, "br") | (EndTag, "p") => out.text.push('\n'),
                    (StartTag, "img") => out.text.push_str(attr("alt").unwrap_or_default()),
                    (StartTag, "code" | "pre") => {
                        if out.code_depth == 0 {
                            out.code_start = out.text.len();
                            out.preformatted = false;
                        }
                        out.preformatted |= tag.name.as_ref() == "pre";
                        out.code_depth += 1;
                    }
                    (EndTag, "code" | "pre") if out.code_depth > 0 => {
                        out.code_depth -= 1;
                        if out.code_depth == 0 {
                            out.finish_code();
                        }
                    }
                    (StartTag, "a") if out.code_depth == 0 => {
                        let mention = attr("class").is_some_and(|classes| {
                            classes
                                .split_ascii_whitespace()
                                .any(|class| class == "mention")
                        });
                        out.anchor = attr("href")
                            .filter(|v| https(v))
                            .and_then(|v| reqwest::Url::parse(v).ok())
                            .map(|url| (out.text.len(), url, mention));
                    }
                    (EndTag, "a") => out.finish_anchor(),
                    _ => {}
                }
            }
            _ => {}
        }
        TokenSinkResult::Continue
    }
}

testable! {
fn plain_content(raw: &str) -> String {
    html_content(raw, base_url().ok())
}
}

fn html_content(raw: &str, local_base: Option<String>) -> String {
    use html5ever::tokenizer::{BufferQueue, Tokenizer};
    let input = BufferQueue::default();
    input.push_back(raw.into());
    let tokenizer = Tokenizer::new(
        HtmlSink(
            HtmlText {
                local_base,
                ..Default::default()
            }
            .into(),
        ),
        Default::default(),
    );
    let _ = tokenizer.feed(&input);
    tokenizer.end();
    let mut out = tokenizer.sink.0.into_inner();
    if out.code_depth > 0 {
        out.finish_code();
    }
    out.text
}

#[cfg(test)]
mod avatar_tests {
    use super::*;
    #[test]
    fn html_mentions_keep_their_explicit_host_and_code_context() {
        let html = r#"<code>@alice</code> <a class="u-url mention" href="https://other.example/@alice">@<span>alice</span></a> @bob"#;
        assert_eq!(plain_content(html), "`@alice` @alice@other.example @bob");
        assert_eq!(
            plain_content(r#"<a href="javascript:alert(1)">@alice</a>"#),
            "@alice"
        );
    }

    #[test]
    fn multiline_code_and_pre_have_standalone_fences() {
        assert_eq!(
            plain_content("before<pre><code>@Override\nvoid f() {}</code></pre>after"),
            "before\n```\n@Override\nvoid f() {}\n```\nafter"
        );
        assert_eq!(plain_content("<code>@a<br>@b</code>"), "```\n@a\n@b\n```\n");
        assert_eq!(plain_content("<pre>@a</pre>"), "```\n@a\n```\n");
    }

    #[test]
    fn code_with_fences_keeps_copyable_text_without_ending_the_literal() {
        let html = r#"<pre>const s = "```"; @alice &lt;/plain&gt; @bob</pre>"#;
        let text = plain_content(html);
        assert_eq!(
            text,
            r#"<plain>const s = "```"; @alice <</plain><plain>/plain> @bob</plain>
"#
        );
    }

    #[test]
    fn ordinary_links_and_zoo_actors_do_not_become_remote_mentions() {
        let html = r#"<a href="https://github.com/alice">@alice</a> <a class="mention" href="https://zoo.example/api/activitypub/users/42">@alice</a> <a class="mention" href="https://zoo.example/@alice">@alice</a>"#;
        assert_eq!(
            html_content(html, Some("https://zoo.example".into())),
            "[@alice](https://github.com/alice) ?[@alice](https://zoo.example/public/users/42) :@alice:"
        );
    }

    #[test]
    fn actor_emoji_link_uses_the_same_proxy_as_a_string_url() {
        let url = "https://cdn.peer.example/cat.png";
        let emojis = tags(&json!({"type":"Emoji","name":"cat","icon":{"url":[
            {"type":"Link","href":"http://invalid.example/cat"},
            {"type":"Link","href":url}
        ]}}));
        assert_eq!(emojis.len(), 1);
        assert_eq!(emojis[0]["name"], ":cat:");
        assert_eq!(
            emojis[0]["image_id"],
            avatar(&json!({"url":url})).unwrap()["image_id"]
        );
    }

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
