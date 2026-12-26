//! Public origin totals supplement activities received by this server.
use super::{
    AppError, BridgeCommand, Context, Network, PUBLIC, bridge_json, emoji, inbox::object_id,
    same_origin, transport,
};
use serde_json::{Value, json};
use std::{
    collections::{BTreeMap, HashMap},
    future::Future,
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};
use tokio::sync::{Semaphore, SemaphorePermit, watch};

const WAIT_BUDGET: Duration = Duration::from_millis(1500);
const TTL: Duration = Duration::from_secs(300);
const CACHE_LIMIT: usize = 2048;
const RESPONSE_LIMIT: usize = 256 * 1024;
static REQUESTS: Semaphore = Semaphore::const_new(12);

#[derive(Clone, Debug, Default, PartialEq, serde::Serialize, serde::Deserialize)]
pub struct Counts {
    reposts: Option<u64>,
    likes: Option<u64>,
    reactions: BTreeMap<String, u64>,
    reaction_emojis: BTreeMap<String, Value>,
}

type ResultReceiver = watch::Receiver<Option<Arc<Counts>>>;

#[derive(Clone, Default)]
pub struct Cache(Arc<Mutex<HashMap<String, Entry>>>);

struct Entry {
    expires: Instant,
    counts: Option<Arc<Counts>>,
    pending: Option<ResultReceiver>,
}

impl Cache {
    fn lookup(
        &self,
        id: &str,
        fetch: impl Future<Output = Option<Option<Counts>>> + Send + 'static,
    ) -> (Option<Arc<Counts>>, Option<ResultReceiver>) {
        let (cached, pending, _) = self.lookup_with_permit(id, fetch, None);
        (cached, pending)
    }

    fn lookup_with_permit(
        &self,
        id: &str,
        fetch: impl Future<Output = Option<Option<Counts>>> + Send + 'static,
        permit: Option<SemaphorePermit<'static>>,
    ) -> (Option<Arc<Counts>>, Option<ResultReceiver>, bool) {
        let mut entries = self.0.lock().expect("remote counts cache");
        let now = Instant::now();
        if let Some(entry) = entries.get(id)
            && (entry.pending.is_some() || entry.expires > now)
        {
            return (entry.counts.clone(), entry.pending.clone(), false);
        }
        let stale = entries.get(id).and_then(|entry| entry.counts.clone());
        let Some(permit) = permit.or_else(|| REQUESTS.try_acquire().ok()) else {
            return (stale, None, true);
        };
        if !entries.contains_key(id)
            && entries.len() >= CACHE_LIMIT
            && let Some(oldest) = entries
                .iter()
                .filter(|(_, entry)| entry.pending.is_none())
                .min_by_key(|(_, entry)| entry.expires)
                .map(|(id, _)| id.clone())
        {
            entries.remove(&oldest);
        }
        let (sender, receiver) = watch::channel(stale.clone());
        entries.insert(
            id.to_owned(),
            Entry {
                expires: now,
                counts: stale.clone(),
                pending: Some(receiver.clone()),
            },
        );
        let cache = self.clone();
        let id = id.to_owned();
        tokio::spawn(async move {
            let _permit = permit;
            let counts = tokio::time::timeout(Duration::from_secs(12), fetch)
                .await
                .ok()
                .flatten();
            let mut entries = cache.0.lock().expect("remote counts cache");
            if let Some(entry) = entries.get_mut(&id) {
                if let Some(counts) = counts {
                    entry.counts = counts.map(Arc::new);
                }
                entry.expires = Instant::now() + TTL;
                entry.pending = None;
                sender.send_replace(entry.counts.clone());
            }
        });
        (stale, Some(receiver), false)
    }
}

// An explicit picker request can hydrate a note skipped by Home's nonblocking
// budget. Publishing still commits the descriptors before they can be selected.
pub(super) async fn ensure_reaction_options(state: &Context, id: &str, author: &str) {
    if !same_origin(id, author) {
        return;
    }
    let fetch = || {
        let mut db = state.db.clone();
        let id = id.to_owned();
        let author = author.to_owned();
        let ports = state.ports;
        async move { fetch_and_register(ports, &mut db, &id, &author).await }
    };
    let (_, mut pending, saturated) = state.remote_counts.lookup_with_permit(id, fetch(), None);
    if saturated && let Ok(Ok(permit)) = tokio::time::timeout(WAIT_BUDGET, REQUESTS.acquire()).await
    {
        pending = state
            .remote_counts
            .lookup_with_permit(id, fetch(), Some(permit))
            .1;
    }
    if let Some(mut pending) = pending {
        let _ = tokio::time::timeout(Duration::from_secs(12), pending.changed()).await;
    }
}

pub async fn decorate(state: &Context, rows: &mut [Value]) {
    let mut lookups = HashMap::new();
    for row in rows.iter() {
        if row["remote"] != true || row["visibility"] != "public" {
            continue;
        }
        let (Some(id), Some(author)) = (row["id"].as_str(), row["user_id"].as_str()) else {
            continue;
        };
        if same_origin(id, author) {
            lookups.entry(id.to_owned()).or_insert_with(|| {
                let mut db = state.db.clone();
                let post = id.to_owned();
                let author = author.to_owned();
                let ports = state.ports;
                state.remote_counts.lookup(id, async move {
                    fetch_and_register(ports, &mut db, &post, &author).await
                })
            });
        }
    }
    // Cold requests get a short shared budget. Slow federation cannot delay the
    // database, hold a Home query slot, or cancel the refresh for another request.
    let _ = tokio::time::timeout(
        WAIT_BUDGET,
        futures_util::future::join_all(lookups.values_mut().filter_map(|(stale, flight)| {
            let flight = flight.as_mut().filter(|_| stale.is_none())?;
            Some(async move {
                let _ = flight.changed().await;
            })
        })),
    )
    .await;
    let local_origin = super::base_url()
        .ok()
        .and_then(|url| reqwest::Url::parse(&url).ok());
    let local_host = local_origin.as_ref().and_then(reqwest::Url::host_str);
    for row in rows {
        if row["remote"] == true
            && row["visibility"] == "public"
            && let Some((stale, flight)) = row["id"].as_str().and_then(|id| lookups.get(id))
        {
            let counts = flight
                .as_ref()
                .map_or_else(|| stale.clone(), |flight| flight.borrow().clone());
            if let Some(counts) = counts {
                merge(row, &counts, local_host);
            }
        }
        if let Some(reactions) = row.get_mut("reactions").and_then(Value::as_array_mut) {
            for group in reactions.iter_mut().filter_map(Value::as_object_mut) {
                group.remove("local_actor");
            }
        }
    }
}

async fn fetch_and_register(
    ports: &dyn Network,
    db: &mut toasty::Db,
    id: &str,
    author: &str,
) -> Option<Option<Counts>> {
    let mut counts = if ports.bridge_enabled() {
        bridge_json(
            ports,
            BridgeCommand::Counts {
                id: id.to_owned(),
                author: author.to_owned(),
            },
        )
        .await
        .ok()?
    } else {
        fetch(ports, id, author).await?
    };
    let images: Vec<_> = counts
        .iter()
        .flat_map(|counts| &counts.reaction_emojis)
        .map(|(key, emoji)| advertised_descriptor(key, id, emoji))
        .collect();
    let saved = async {
        let mut tx = db.transaction().await?;
        if images.is_empty() {
            toasty::sql::statement("DELETE FROM apub_post_reaction_emojis WHERE post_id=$1")
                .bind(id)
                .exec(&mut tx)
                .await?;
        } else {
            emoji::register_images(&mut tx, &images).await?;
            toasty::sql::statement(
                "INSERT INTO apub_post_reaction_emojis(post_id,emojis) VALUES($1,$2::jsonb)
                ON CONFLICT(post_id) DO UPDATE SET emojis=EXCLUDED.emojis
                WHERE apub_post_reaction_emojis.emojis IS DISTINCT FROM EXCLUDED.emojis",
            )
            .bind(id)
            .bind(json!(images).to_string())
            .exec(&mut tx)
            .await?;
        }
        tx.commit().await?;
        Ok::<_, AppError>(())
    }
    .await;
    if saved.is_err()
        && let Some(counts) = &mut counts
    {
        counts.reaction_emojis.clear();
    }
    Some(counts)
}

// Outer None is a failed observation. Inner None confirms the origin no longer lists the post publicly.
pub async fn fetch(ports: &dyn Network, id: &str, author: &str) -> Option<Option<Counts>> {
    let url = reqwest::Url::parse(id).ok()?;
    let client = ports.safe_client(&url).await.ok()?;
    if let Some(note_id) = misskey_note_id(&url) {
        let endpoint = url.join("/api/notes/show").ok()?;
        if let Ok(response) = client
            .post(endpoint)
            .json(&json!({"noteId": note_id}))
            .send()
            .await
            && let Ok(note) = transport::read_json(response, RESPONSE_LIMIT).await
            && misskey_identity(&note, note_id, id)
        {
            return Some((note["visibility"] == "public").then(|| misskey_counts(&url, &note)));
        }
    }
    if let Some(status_id) = mastodon_status_id(&url) {
        let endpoint = url.join(&format!("/api/v1/statuses/{status_id}")).ok()?;
        if let Some(status) = get_json(&client, endpoint, "application/json").await
            && status["id"] == status_id
            && status["uri"] == id
        {
            return Some(mastodon_counts(&status, status_id, id));
        }
    }
    let response = client
        .get(url.clone())
        .header("Accept", super::CONTENT_TYPE)
        .send()
        .await
        .ok()?;
    if matches!(
        response.status(),
        reqwest::StatusCode::GONE | reqwest::StatusCode::NOT_FOUND
    ) {
        return Some(None);
    }
    let note = transport::read_json(response, RESPONSE_LIMIT).await.ok()?;
    if note["type"] == "Tombstone" && note["id"] == id {
        return Some(None);
    }
    if note["type"] != "Note"
        || note["id"] != id
        || object_id(&note["attributedTo"]) != Some(author)
    {
        return None;
    }
    if !(note["to"] == PUBLIC
        || note["to"]
            .as_array()
            .is_some_and(|values| values.iter().any(|v| v == PUBLIC)))
    {
        return Some(None);
    }
    let (reposts, likes) = tokio::join!(
        collection_total(&client, &url, &note["shares"]),
        collection_total(&client, &url, &note["likes"]),
    );
    Some(Some(Counts {
        reposts,
        likes,
        ..Counts::default()
    }))
}

fn misskey_note_id(url: &reqwest::Url) -> Option<&str> {
    let id = url.path().strip_prefix("/notes/")?;
    (url.query().is_none()
        && !id.is_empty()
        && id.len() <= 64
        && id.bytes().all(|b| b.is_ascii_alphanumeric()))
    .then_some(id)
}

fn misskey_identity(note: &Value, note_id: &str, uri: &str) -> bool {
    note["id"] == note_id
        && note["user"].is_object()
        && note["user"]["host"].is_null()
        && (note["uri"].is_null() || note["uri"] == uri)
}

fn misskey_counts(origin: &reqwest::Url, note: &Value) -> Counts {
    let mut counts = Counts {
        reposts: count(&note["renoteCount"]),
        likes: count(&note["reactionCount"]),
        ..Counts::default()
    };
    if let Some(reactions) = note["reactions"].as_object() {
        let derive_likes = counts.likes.is_none();
        if derive_likes {
            counts.likes = Some(reactions.values().filter_map(count).sum::<u64>());
        }
        for (reaction, value) in reactions.iter().take(128) {
            if let Some(n) = count(value).filter(|n| *n > 0)
                && let Some(key) = reaction_key(reaction, origin.host_str())
            {
                if let Some(image) = misskey_reaction_emoji(origin, note, &key) {
                    counts.reaction_emojis.insert(key.clone(), image);
                }
                let total = counts.reactions.entry(key).or_default();
                if derive_likes
                    && reaction.starts_with(':')
                    && let Some(likes) = &mut counts.likes
                {
                    // The derived total initially counted both spellings.
                    *likes -= (*total).min(n);
                }
                *total = (*total).max(n);
            }
        }
    }
    counts
}

fn misskey_reaction_emoji(origin: &reqwest::Url, note: &Value, reaction: &str) -> Option<Value> {
    let (name, host) = emoji::shortcode(reaction)?;
    let key = reaction.trim_matches(':');
    let urls = &note["reactionEmojis"];
    let origin_host = origin.host_str()?;
    let local_name = host
        .is_none_or(|h| h.eq_ignore_ascii_case(origin_host))
        .then_some(name);
    let lookup = |key: &str| {
        urls[key]
            .as_str()
            .or_else(|| urls[format!(":{key}:")].as_str())
    };
    let qualified = format!(
        "{name}@{}",
        host.unwrap_or(origin_host).to_ascii_lowercase()
    );
    let advertised = lookup(key)
        .or_else(|| lookup(&qualified))
        .or_else(|| local_name.and_then(|n| lookup(&format!("{n}@.")).or_else(|| lookup(n))))
        .or_else(|| note["emojis"][key].as_str())
        .or_else(|| note["emojis"][&qualified].as_str())
        .or_else(|| local_name.and_then(|n| note["emojis"][n].as_str()));
    // Misskey omits its own emoji from reactionEmojis. Only the verified
    // note origin can supply a missing image, never a host from a shortcode.
    let url = match advertised {
        Some(url) => url,
        None => return emoji::misskey_image(origin, local_name?),
    };
    emoji::tags(&json!({"type":"Emoji","name":format!(":{name}:"),"icon":{"url":url}})).pop()
}

fn mastodon_status_id(url: &reqwest::Url) -> Option<&str> {
    let mut segments = url.path_segments()?;
    if url.query().is_some()
        || segments.next()? != "users"
        || segments.next()?.is_empty()
        || segments.next()? != "statuses"
    {
        return None;
    }
    let id = segments.next()?;
    (segments.next().is_none()
        && !id.is_empty()
        && id.len() <= 32
        && id.bytes().all(|b| b.is_ascii_digit()))
    .then_some(id)
}

fn mastodon_counts(status: &Value, status_id: &str, uri: &str) -> Option<Counts> {
    if status["id"] != status_id || status["uri"] != uri || status["visibility"] != "public" {
        return None;
    }
    Some(Counts {
        reposts: count(&status["reblogs_count"]),
        likes: count(&status["favourites_count"]),
        ..Counts::default()
    })
}

async fn get(client: &reqwest::Client, url: reqwest::Url) -> Option<Value> {
    get_json(client, url, super::CONTENT_TYPE).await
}

async fn get_json(client: &reqwest::Client, url: reqwest::Url, accept: &str) -> Option<Value> {
    let response = client.get(url).header("Accept", accept).send().await.ok()?;
    transport::read_json(response, RESPONSE_LIMIT).await.ok()
}

async fn collection_total(
    client: &reqwest::Client,
    note: &reqwest::Url,
    collection: &Value,
) -> Option<u64> {
    if let Some(total) = count(&collection["totalItems"]) {
        return Some(total);
    }
    let link =
        reqwest::Url::parse(collection.as_str().or_else(|| collection["id"].as_str())?).ok()?;
    if link.origin() != note.origin()
        || !link.username().is_empty()
        || link.password().is_some()
        || link.fragment().is_some()
        || &link == note
    {
        return None;
    }
    let collection = get(client, link).await?;
    count(&collection["totalItems"])
}

fn count(value: &Value) -> Option<u64> {
    value.as_u64().filter(|n| *n <= i32::MAX as u64)
}

fn reaction_key(reaction: &str, origin: Option<&str>) -> Option<String> {
    if reaction.len() > 200 {
        return None;
    }
    if reaction.starts_with(':') {
        let (name, host) = emoji::shortcode(reaction)?;
        return Some(match host {
            Some(h) if h != "." && !origin.is_some_and(|o| o.eq_ignore_ascii_case(h)) => {
                reaction.to_owned()
            }
            _ => format!(":{name}:"),
        });
    }
    emojis::get(reaction).map(|emoji| emoji.as_str().to_owned())
}

fn qualified_reaction_name(key: &str, post_id: &str) -> String {
    let bare = key.trim_matches(':');
    if bare.contains('@') {
        key.to_owned()
    } else if let Some(host) = url_host(post_id) {
        format!(":{bare}@{host}:")
    } else {
        key.to_owned()
    }
}

fn advertised_descriptor(key: &str, post_id: &str, emoji: &Value) -> Value {
    let mut descriptor = emoji.clone();
    descriptor["name"] = json!(qualified_reaction_name(key, post_id));
    descriptor
}

fn merge(row: &mut Value, counts: &Counts, local_host: Option<&str>) {
    if counts == &Counts::default() {
        return;
    }
    if let Some(reposts) = counts.reposts {
        row["reposts"] = json!(reposts.max(row["reposts"].as_u64().unwrap_or(0)));
    }
    let post_id = row["id"].as_str().unwrap_or_default();
    let origin = reqwest::Url::parse(post_id).ok();
    let mut reactions = row["reactions"].as_array().cloned().unwrap_or_default();
    let existing_groups = reactions.len();
    let mut candidates = Vec::new();
    let mut remote_groups = Vec::new();
    for (key, total) in &counts.reactions {
        let custom = key.starts_with(':');
        let (name, host) = if custom {
            let bare = key.trim_matches(':');
            let (name, domain) = bare
                .split_once('@')
                .map_or((bare, None), |(name, domain)| (name, Some(domain)));
            (
                format!(":{name}:"),
                domain.or_else(|| origin.as_ref().and_then(reqwest::Url::host_str)),
            )
        } else {
            (key.clone(), None)
        };
        let qualified = custom.then(|| qualified_reaction_name(key, post_id));
        let image = counts.reaction_emojis.get(key);
        let image_id = image.and_then(|emoji| emoji["image_id"].as_str());
        let matching_local_reaction = custom && host.is_some() && host == local_host;
        let is_local_candidate =
            |group: &Value| group["reaction"] == name && group["local_actor"] == true;
        let unique_local_candidate = matching_local_reaction
            && reactions[..existing_groups]
                .iter()
                .filter(|group| is_local_candidate(group))
                .take(2)
                .count()
                == 1;
        let remote_index = remote_groups.len();
        candidates.extend(reactions.iter().enumerate().filter_map(|(index, group)| {
            if matching_local_reaction
                && group["local_actor"] == true
                && emoji::forwarded_reaction_name(&group["emoji"]).as_deref() == Some(name.as_str())
            {
                return Some((-1, remote_index, index));
            }
            if group["reaction"] != name {
                let same_image = image_id.is_some_and(|id| group["emoji"]["image_id"] == id);
                return (qualified.as_deref() == group["reaction"].as_str() && same_image)
                    .then_some((0, remote_index, index));
            }
            if !custom {
                return Some((0, remote_index, index));
            }
            let emoji = &group["emoji"];
            let authority = emoji_authority(emoji, local_host);
            if authority
                .as_deref()
                .is_some_and(|authority| host == Some(authority))
            {
                return Some((0, remote_index, index));
            }
            let same_image = image_id.is_some_and(|id| emoji["image_id"] == id);
            if matching_local_reaction && is_local_candidate(group) {
                return if same_image {
                    Some((1, remote_index, index))
                } else {
                    unique_local_candidate.then_some((2, remote_index, index))
                };
            }
            if authority.is_some() {
                return None;
            }
            if same_image {
                return Some((1, remote_index, index));
            }
            let image_host = emoji["url"].as_str().and_then(url_host);
            (host.is_some() && image_host.as_deref() == host).then_some((3, remote_index, index))
        }));
        remote_groups.push((qualified.unwrap_or(name), image, *total));
    }
    // Assign exact matches first, and keep each local group available to only
    // one remote reaction key. A fallback cannot consume an exact match.
    candidates.sort_unstable();
    let mut matched = vec![None; remote_groups.len()];
    let mut assigned = vec![false; existing_groups];
    for (priority, remote_index, local_index) in candidates {
        if matched[remote_index].is_none() && !assigned[local_index] {
            matched[remote_index] = Some((priority, local_index));
            assigned[local_index] = true;
        }
    }
    for ((name, image, total), matching_group) in remote_groups.into_iter().zip(matched) {
        let custom = name.starts_with(':');
        if let Some((priority, index)) = matching_group {
            let group = &mut reactions[index];
            if priority == -1 {
                group["wire_reaction"] = json!(name);
            }
            group["count"] = json!(total.max(group["count"].as_u64().unwrap_or(0)));
        } else if !custom || image.is_some() {
            let image = image.cloned().map(|mut descriptor| {
                descriptor["name"] = json!(name);
                descriptor
            });
            reactions.push(json!({
                "reaction": name, "emoji": image, "count": total, "selected": false
            }));
        }
    }
    if let Some(likes) = counts.likes {
        row["likes"] = json!(likes.max(row["likes"].as_u64().unwrap_or(0)));
    }
    row["reactions"] = json!(reactions);
}

fn emoji_authority(emoji: &Value, local_host: Option<&str>) -> Option<String> {
    if emoji["local"] == true {
        return local_host.map(str::to_owned);
    }
    emoji["id"].as_str().and_then(url_host)
}

fn url_host(url: &str) -> Option<String> {
    reqwest::Url::parse(url).ok()?.host_str().map(str::to_owned)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn example_counts(note: &Value) -> Counts {
        misskey_counts(
            &reqwest::Url::parse("https://example.com/notes/abc").unwrap(),
            note,
        )
    }

    static REQUEST_TEST_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

    #[tokio::test(start_paused = true)]
    async fn cache_shares_slow_fetches_and_uses_the_completed_result_until_expiry() {
        let _lock = REQUEST_TEST_LOCK.lock().await;
        let cache = Cache::default();
        let (finish, response) = tokio::sync::oneshot::channel();
        let (cached, pending) = cache.lookup("post", async { response.await.unwrap() });
        assert!(cached.is_none());
        let mut first = pending.unwrap();
        let (_, pending) = cache.lookup("post", async { panic!("duplicate fetch") });
        let mut second = pending.unwrap();

        assert!(
            tokio::time::timeout(WAIT_BUDGET, first.changed())
                .await
                .is_err()
        );
        assert!(first.borrow().is_none());
        finish
            .send(Some(Some(Counts {
                reposts: Some(7),
                ..Counts::default()
            })))
            .unwrap();
        first.changed().await.unwrap();
        second.changed().await.unwrap();
        assert_eq!(second.borrow().as_ref().unwrap().reposts, Some(7));
        let (cached, pending) = cache.lookup("post", async { panic!("cache is still fresh") });
        assert_eq!(cached.unwrap().reposts, Some(7));
        assert!(pending.is_none());

        cache.0.lock().unwrap().get_mut("post").unwrap().expires = Instant::now();
        let (_, retry) = cache.lookup("post", async { None });
        let mut retry = retry.unwrap();
        retry.changed().await.unwrap();
        assert_eq!(retry.borrow().as_ref().unwrap().reposts, Some(7));

        cache.0.lock().unwrap().get_mut("post").unwrap().expires = Instant::now();
        let (_, deleted) = cache.lookup("post", async { Some(None) });
        let mut deleted = deleted.unwrap();
        deleted.changed().await.unwrap();
        assert!(deleted.borrow().is_none());
        let (cached, pending) = cache.lookup("post", async { panic!("deletion is cached") });
        assert!(cached.is_none() && pending.is_none());
    }

    #[test]
    fn origin_totals_keep_local_actions_without_double_counting() {
        let mut post = json!({"id":"https://example.com/notes/abc", "reposts": 2, "reposted": true, "likes": 4, "reactions": [
            {"reaction":"👍","count":3,"selected":true},
            {"reaction":":cat:","count":1,"selected":false,"emoji":{"id":"https://example.com/emoji/cat"}},
            {"reaction":":cat:","count":1,"selected":true,"emoji":{"local":true}}
        ]});
        let counts = example_counts(&json!({
            "id":"abc","user":{"host":null},"visibility":"public","renoteCount":8,
            "reactions":{"👍":5,":cat@.:":2,":dog@.:":3,"❤️":4,":cat@zoo.example:":2}
        }));
        merge(&mut post, &counts, Some("zoo.example"));
        assert_eq!(post["reposts"], 8);
        assert_eq!(post["reposted"], true);
        assert_eq!(post["reactions"][0]["count"], 5);
        assert_eq!(post["reactions"][0]["selected"], true);
        assert_eq!(post["reactions"][1]["count"], 2);
        assert_eq!(post["reactions"][2]["count"], 2);
        assert_eq!(post["reactions"][2]["selected"], true);
        assert_eq!(post["reactions"][3]["reaction"], ":dog@example.com:");
        assert_eq!(post["reactions"][4]["reaction"], "❤️");
        assert_eq!(post["reactions"].as_array().unwrap().len(), 5);
        assert_eq!(post["likes"], 16);
    }

    #[test]
    fn mastodon_totals_require_the_original_public_status() {
        let uri = "https://example.com/users/alice/statuses/123";
        let url = reqwest::Url::parse(uri).unwrap();
        assert_eq!(mastodon_status_id(&url), Some("123"));
        let mut status = json!({
            "id":"123","uri":uri,"visibility":"public","reblogs_count":7,"favourites_count":12
        });
        let counts = mastodon_counts(&status, "123", uri).unwrap();
        assert_eq!(counts.reposts, Some(7));
        assert_eq!(counts.likes, Some(12));
        status["uri"] = json!("https://other.example/users/alice/statuses/123");
        assert!(mastodon_counts(&status, "123", uri).is_none());
    }

    #[test]
    fn custom_reactions_with_advertised_images_can_be_reused() {
        let counts = example_counts(&json!({
            "reactions":{":cat@.:":3,":invalid@.:":2},
            "reactionEmojis":{"cat@example.com":"https://example.com/cat.png","invalid":"http://example.com/invalid.png"}
        }));
        let mut post = json!({"id":"https://example.com/notes/abc"});
        merge(&mut post, &counts, None);
        let groups = post["reactions"].as_array().unwrap();
        assert_eq!(groups.len(), 1);
        assert_eq!(groups[0]["reaction"], ":cat@example.com:");
        assert_eq!(groups[0]["count"], 3);
        assert_eq!(groups[0]["emoji"]["name"], ":cat@example.com:");
        assert_eq!(groups[0]["emoji"]["url"], "https://example.com/cat.png");
        assert_eq!(groups[0]["emoji"]["image_id"].as_str().unwrap().len(), 64);
        assert_eq!(post["likes"], 5);
    }

    #[test]
    fn remote_note_keeps_origin_and_third_party_reactions_separate() {
        let note = json!({
            "reactions":{":cat@.:":3,":cat@other.example:":2,":cat@unknown.example:":1},
            "reactionEmojis":{"cat@other.example":"https://cdn.example/other.png"}
        });
        let mut post = json!({"id":"https://peer.example/notes/abc"});
        let counts = misskey_counts(
            &reqwest::Url::parse(post["id"].as_str().unwrap()).unwrap(),
            &note,
        );
        merge(&mut post, &counts, None);
        let groups = post["reactions"].as_array().unwrap();
        assert_eq!(groups.len(), 2);
        assert_eq!(groups[0]["reaction"], ":cat@peer.example:");
        assert_eq!(
            groups[0]["emoji"]["url"],
            "https://peer.example/emoji/cat.webp"
        );
        assert_eq!(groups[0]["emoji"]["image_id"].as_str().unwrap().len(), 64);
        assert_eq!(groups[1]["reaction"], ":cat@other.example:");
        assert_eq!(groups[1]["emoji"]["url"], "https://cdn.example/other.png");
        assert_eq!(post["likes"], 6);
    }

    #[test]
    fn origin_aliases_share_one_reaction_and_image_before_merge() {
        let counts = example_counts(&json!({
            "reactions":{":cat@.:":3, ":cat@example.com:":2, ":cat:":1, ":cat@EXAMPLE.COM:":3}
        }));
        let mut post = json!({"id":"https://example.com/notes/abc"});
        merge(&mut post, &counts, None);
        let groups = post["reactions"].as_array().unwrap();
        assert_eq!(groups.len(), 1);
        assert_eq!(groups[0]["reaction"], ":cat@example.com:");
        assert_eq!(groups[0]["count"], 3);
        assert_eq!(post["likes"], 3);
        assert_eq!(counts.reaction_emojis.len(), 1);
    }

    #[test]
    fn advertised_image_id_matches_existing_emoji_hosted_on_a_cdn() {
        let counts = example_counts(&json!({
            "reactions":{":cat@.:":3},
            "reactionEmojis":{"cat@.":"https://cdn.example.com/cat.png"}
        }));
        let mut post = json!({
            "id":"https://example.com/notes/abc",
            "reactions":[{"reaction":":cat:","emoji":counts.reaction_emojis[":cat:"],
                "count":1,"selected":true}]
        });
        merge(&mut post, &counts, None);
        let groups = post["reactions"].as_array().unwrap();
        assert_eq!(groups.len(), 1);
        assert_eq!(groups[0]["count"], 3);
        assert_eq!(groups[0]["selected"], true);
    }

    #[test]
    fn different_emoji_authorities_can_share_an_image() {
        let counts = example_counts(&json!({
            "reactions":{":cat@b.example:":3},
            "reactionEmojis":{"cat@b.example":"https://cdn.example.com/cat.png"}
        }));
        let mut known = counts.reaction_emojis[":cat@b.example:"].clone();
        known["id"] = json!("https://a.example/emoji/cat");
        let mut post = json!({
            "id":"https://example.com/notes/abc",
            "reactions":[{"reaction":":cat:","emoji":known,"count":1,"selected":true}]
        });
        merge(&mut post, &counts, None);
        assert_eq!(post["reactions"][0]["count"], 1);
        assert_eq!(post["reactions"][1]["reaction"], ":cat@b.example:");
        assert_eq!(post["reactions"][1]["count"], 3);
    }

    #[test]
    fn same_origin_emoji_stays_grouped_when_its_image_url_changes() {
        let counts = example_counts(&json!({
            "reactions":{":cat@.:":3},
            "reactionEmojis":{"cat@.":"https://example.com/cat-v2.png"}
        }));
        let mut post = json!({
            "id":"https://example.com/notes/abc",
            "reactions":[{"reaction":":cat:","emoji":{"url":"https://example.com/cat-v1.png"},
                "count":1,"selected":true}]
        });
        merge(&mut post, &counts, None);
        let groups = post["reactions"].as_array().unwrap();
        assert_eq!(groups.len(), 1);
        assert_eq!(groups[0]["count"], 3);
        assert_eq!(groups[0]["selected"], true);
    }

    #[test]
    fn zoo_reactions_using_received_emoji_match_the_zoo_origin() {
        let counts = example_counts(&json!({
            "reactions":{":cat@zoo.example:":3},
            "reactionEmojis":{"cat@zoo.example":"https://cdn.example.com/cat.png"}
        }));
        let mut post = json!({
            "id":"https://example.com/notes/abc",
            "reactions":[{"reaction":":cat:","emoji":{"id":"https://example.com/emojis/cat"},
                "local_actor":true,"count":1,"selected":false}]
        });
        merge(&mut post, &counts, Some("zoo.example"));
        let groups = post["reactions"].as_array().unwrap();
        assert_eq!(groups.len(), 1);
        assert_eq!(groups[0]["count"], 3);
        assert_eq!(groups[0]["selected"], false);
    }

    #[tokio::test]
    async fn the_picker_distinguishes_a_fresh_result_from_a_refresh_skipped_at_capacity() {
        let _lock = REQUEST_TEST_LOCK.lock().await;
        let _slots = REQUESTS.acquire_many(12).await.unwrap();
        let cache = Cache::default();
        let id = "https://peer.example/notes/stale";
        cache.0.lock().unwrap().insert(
            id.into(),
            Entry {
                expires: Instant::now() - TTL,
                counts: Some(Arc::new(Counts::default())),
                pending: None,
            },
        );
        let (cached, pending, saturated) =
            cache.lookup_with_permit(id, std::future::pending(), None);
        assert!(cached.is_some());
        assert!(pending.is_none());
        assert!(saturated);

        cache.0.lock().unwrap().get_mut(id).unwrap().expires = Instant::now() + TTL;
        let (_, pending, saturated) = cache.lookup_with_permit(id, std::future::pending(), None);
        assert!(pending.is_none());
        assert!(!saturated);
    }

    #[test]
    fn forwarded_reaction_identity_wins_over_the_original_remote_name() {
        let url = "https://peer.example/party.png";
        let image_id = emoji::avatar(&json!({"url":url})).unwrap()["image_id"].clone();
        let wire_name = format!(":zoo_remote_{}@zoo.example:", image_id.as_str().unwrap());
        let counts = example_counts(&json!({
            "reactions":{":party@.:":3,(&wire_name):1},
            "reactionEmojis":{"party@.":url}
        }));
        let mut post = json!({
            "id":"https://peer.example/notes/abc",
            "reactions":[{"reaction":":party@peer.example:","emoji":{"name":":party@peer.example:","image_id":image_id},
                "local_actor":true,"count":1,"selected":true}]
        });
        merge(&mut post, &counts, Some("zoo.example"));
        let groups = post["reactions"].as_array().unwrap();
        assert_eq!(groups.len(), 2);
        assert_eq!(groups[0]["reaction"], ":party@peer.example:");
        assert_eq!(groups[0]["wire_reaction"], wire_name);
        assert_eq!(groups[0]["count"], 1);
        assert_eq!(groups[0]["selected"], true);
        assert_eq!(groups[1]["reaction"], ":party@peer.example:");
        assert_eq!(groups[1]["count"], 3);
        assert_eq!(groups[1]["selected"], false);
    }

    #[test]
    fn exact_authority_keeps_its_group_when_zoo_uses_the_same_shortcode() {
        let counts = example_counts(&json!({
            "reactions":{":cat@.:":3,":cat@zoo.example:":2},
            "reactionEmojis":{
                "cat@.":"https://example.com/cat.png",
                "cat@zoo.example":"https://cdn.example.com/cat.png"
            }
        }));
        let mut post = json!({
            "id":"https://example.com/notes/abc",
            "reactions":[{"reaction":":cat:","emoji":{"id":"https://example.com/emojis/cat"},
                "local_actor":true,"count":1,"selected":true}]
        });
        merge(&mut post, &counts, Some("zoo.example"));
        let groups = post["reactions"].as_array().unwrap();
        assert_eq!(groups.len(), 2);
        assert_eq!(groups[0]["count"], 3);
        assert_eq!(groups[0]["selected"], true);
        assert_eq!(groups[1]["reaction"], ":cat@zoo.example:");
        assert_eq!(groups[1]["count"], 2);
    }

    #[test]
    fn reaction_totals_are_independent_of_the_display_groups() {
        let mut post = json!({"likes":1,"reactions":[{"reaction":"👍","count":1}]});
        merge(
            &mut post,
            &example_counts(&json!({"reactions":{"❤️":1}})),
            None,
        );
        assert_eq!(post["likes"], 1);

        let reactions: serde_json::Map<String, Value> = (0..129)
            .map(|id| (format!(":emoji{id}:"), json!(1)))
            .collect();
        let counts = example_counts(&json!({"reactions":reactions}));
        assert_eq!(counts.likes, Some(129));
        assert_eq!(counts.reactions.len(), 128);
    }
}
