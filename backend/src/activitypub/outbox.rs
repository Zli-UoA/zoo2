//! Bounded, on-demand history discovery for remote profile views.
use super::*;
use futures_util::{StreamExt, stream};
use std::{
    collections::{HashMap, HashSet},
    sync::{LazyLock, Mutex},
    time::Instant,
};

const MAX_PAGES: usize = 2;
const MAX_NOTES: usize = 24;
const MAX_COLLECTION_BYTES: usize = 512 * 1024;
const MAX_COOLDOWN_ENTRIES: usize = 512;
const COOLDOWN: Duration = Duration::from_secs(300);
const DEADLINE: Duration = Duration::from_secs(25);
static ACTIVE: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(4);
static RECENT: LazyLock<Mutex<HashMap<String, Instant>>> = LazyLock::new(Mutex::default);

pub(super) fn schedule(state: AppState, user: String, actor: &str, outbox: Option<Value>) {
    let Ok(slot) = ACTIVE.try_acquire() else {
        return;
    };
    if !claim(format!("actor:{actor}")) {
        return;
    }

    let actor = actor.to_owned();
    tokio::spawn(async move {
        let _slot = slot;
        if let Ok(Err(error)) =
            tokio::time::timeout(DEADLINE, backfill(&state, &user, &actor, outbox)).await
        {
            tracing::debug!(%error, "ActivityPub outbox unavailable");
        }
    });
}

fn claim(key: String) -> bool {
    let mut recent = RECENT.lock().expect("outbox cooldown lock");
    let now = Instant::now();
    recent.retain(|_, started| now.duration_since(*started) < COOLDOWN);
    if recent.contains_key(&key) {
        return false;
    }
    if recent.len() == MAX_COOLDOWN_ENTRIES
        && let Some(oldest) = recent.iter().min_by_key(|(_, started)| *started)
    {
        let oldest = oldest.0.clone();
        recent.remove(&oldest);
    }
    recent.insert(key, now);
    true
}

pub(crate) fn schedule_visible_recheck(state: AppState, user: String, rows: &[Value]) {
    let Ok(slot) = ACTIVE.try_acquire() else {
        return;
    };
    let ids: Vec<_> = rows
        .iter()
        .filter(|row| row["remote"] == true && row["visibility"] == "public")
        .filter_map(|row| row["id"].as_str())
        .filter(|id| claim(format!("note:{id}")))
        .take(MAX_NOTES)
        .collect();
    if ids.is_empty() {
        return;
    }
    let ids = json!(ids).to_string();
    tokio::spawn(async move {
        let _slot = slot;
        if let Ok(Err(error)) = tokio::time::timeout(DEADLINE, async {
            let mut db = state.db.clone();
            let mut tx = db.transaction().await?;
            let posts = query(&mut tx, "
                SELECT json_build_object('id',p.id,'actor',p.actor_id,'updated_at',p.updated_at)::text
                FROM jsonb_array_elements_text($1::jsonb) ids(id)
                CROSS JOIN LATERAL (
                    SELECT * FROM apub_remote_posts p WHERE p.id=ids.id AND p.origin_verified
                        AND p.visibility='public' AND p.deleted_at IS NULL OFFSET 0
                ) p
                JOIN apub_actors a ON a.id=p.actor_id AND NOT a.blocked", &[&ids]).await?;
            tx.commit().await?;
            recheck_cached(&state, &user, &posts).await;
            Ok::<_, AppError>(())
        }).await {
            tracing::debug!(%error, "ActivityPub visible Note recheck failed");
        }
    });
}

async fn backfill(
    state: &AppState,
    user: &str,
    actor: &str,
    outbox: Option<Value>,
) -> Result<(), AppError> {
    let outbox = match outbox {
        Some(outbox) => outbox,
        None => {
            let (mut doc, _) = load_remote_actor(state, Some(user), actor, true).await?;
            let outbox = doc["outbox"].take();
            if !outbox.is_null() {
                save_remote_actor(state, &doc).await?;
            }
            outbox
        }
    };
    let cached = cached_public_notes(state, actor).await?;
    let mut seen_notes = HashSet::new();
    let versions: HashMap<_, _> = cached
        .iter()
        .filter_map(|post| Some((post["id"].as_str()?, post["updated_at"].as_str()?)))
        .collect();
    let result = crawl(state, user, actor, &outbox, &mut seen_notes, &versions).await;
    // An ID absent from the current outbox may have fallen off its first pages.
    // Recheck a bounded window at the origin before retiring any cached Note.
    let missing: Vec<_> = cached
        .into_iter()
        .filter(|post| {
            post["id"]
                .as_str()
                .is_some_and(|id| !seen_notes.contains(id) && claim(format!("note:{id}")))
        })
        .collect();
    recheck_cached(state, user, &missing).await;
    result
}

async fn crawl(
    state: &AppState,
    user: &str,
    actor: &str,
    outbox: &Value,
    seen_notes: &mut HashSet<String>,
    versions: &HashMap<&str, &str>,
) -> Result<(), AppError> {
    let Some(outbox) = link_url(outbox).filter(|url| same_origin(url, actor)) else {
        return Ok(());
    };
    let mut page =
        transport::fetch_json_limit(state, Some(user), outbox, MAX_COLLECTION_BYTES).await?;
    let mut seen_pages = HashSet::from([outbox.to_owned()]);
    for index in 0..MAX_PAGES {
        // A collection can contain items directly or point to its first page.
        if index == 0
            && let Some(first) = page.get("first")
        {
            page = read_page(state, user, actor, first.clone(), &mut seen_pages)
                .await?
                .unwrap_or(page);
        }
        let remaining = MAX_NOTES - seen_notes.len();
        let notes = page["orderedItems"]
            .as_array()
            .or_else(|| page["items"].as_array())
            .into_iter()
            .flatten()
            .filter_map(|entry| note_id(entry, actor))
            .filter(|id| seen_notes.insert((*id).to_owned()))
            .take(remaining)
            .collect::<Vec<_>>();
        stream::iter(notes)
            .for_each_concurrent(4, |id| async move {
                if let Err(error) =
                    import_note(state, user, actor, id, versions.get(id).copied()).await
                {
                    tracing::debug!(%error, "ActivityPub outbox Note skipped");
                }
            })
            .await;
        if seen_notes.len() >= MAX_NOTES || index + 1 == MAX_PAGES {
            break;
        }
        let Some(next) =
            read_page(state, user, actor, page["next"].clone(), &mut seen_pages).await?
        else {
            break;
        };
        page = next;
    }
    Ok(())
}

async fn read_page(
    state: &AppState,
    user: &str,
    actor: &str,
    link: Value,
    seen: &mut HashSet<String>,
) -> Result<Option<Value>, AppError> {
    if let Some(url) = link_url(&link) {
        if !same_origin(url, actor) || !seen.insert(url.to_owned()) {
            return Ok(None);
        }
        if !link["orderedItems"].is_array() && !link["items"].is_array() {
            return transport::fetch_json_limit(state, Some(user), url, MAX_COLLECTION_BYTES)
                .await
                .map(Some);
        }
    }
    Ok(link.is_object().then_some(link))
}

fn link_url(value: &Value) -> Option<&str> {
    value
        .as_str()
        .or_else(|| value["href"].as_str())
        .or_else(|| value["id"].as_str())
}

fn note_id<'a>(entry: &'a Value, actor: &str) -> Option<&'a str> {
    let note = match entry["type"].as_str() {
        Some("Create") if entry["actor"] == actor => &entry["object"],
        Some("Note") | None => entry,
        _ => return None,
    };
    note.as_str()
        .or_else(|| note["id"].as_str())
        .filter(|url| url.len() <= 2048 && same_origin(url, actor))
}

async fn import_note(
    state: &AppState,
    user: &str,
    actor: &str,
    id: &str,
    version: Option<&str>,
) -> Result<(), AppError> {
    let response = transport::request(state, Some(user), reqwest::Method::GET, id, None).await?;
    if response.status() == reqwest::StatusCode::GONE {
        if let Some(version) = version {
            retire_cached(state, actor, id, version).await?;
        }
        return Ok(());
    }
    let document = transport::read_json(response, 256 * 1024).await?;
    if document["type"] == "Create" {
        if let Some(object) = referenced_note(&document, actor, id) {
            // Only one additional request. A chain of activities is not a Note.
            let note = transport::fetch_json(state, Some(user), object).await?;
            return store_if_public(state, user, actor, object, &note).await;
        }
        return Ok(());
    }
    store_if_public(state, user, actor, id, &document).await
}

fn referenced_note<'a>(activity: &'a Value, actor: &str, id: &str) -> Option<&'a str> {
    (activity["type"] == "Create" && activity["id"] == id)
        .then(|| note_id(activity, actor))
        .flatten()
        .filter(|object| *object != id)
}

async fn store_if_public(
    state: &AppState,
    user: &str,
    actor: &str,
    id: &str,
    note: &Value,
) -> Result<(), AppError> {
    if note["type"] == "Note"
        && note["attributedTo"] == actor
        && inbox::audience(note, "to").contains(&PUBLIC)
    {
        reposts::store_public_note(state, user, id, note).await?;
    }
    Ok(())
}

async fn cached_public_notes(state: &AppState, actor: &str) -> Result<Vec<Value>, AppError> {
    let mut db = state.db.clone();
    let mut tx = db.transaction().await?;
    let posts = query(
        &mut tx,
        "SELECT json_build_object('id',id,'actor',actor_id,'updated_at',updated_at)::text FROM apub_remote_posts
         WHERE actor_id=$1 AND origin_verified AND visibility='public' AND deleted_at IS NULL
         ORDER BY published DESC,id DESC LIMIT $2::integer",
        &[actor, &MAX_NOTES.to_string()],
    )
    .await?;
    tx.commit().await?;
    Ok(posts)
}

async fn recheck_cached(state: &AppState, user: &str, posts: &[Value]) {
    stream::iter(posts.iter().filter_map(|post| {
        let id = post["id"].as_str()?;
        let actor = post["actor"].as_str()?;
        let version = post["updated_at"].as_str()?;
        same_origin(id, actor).then_some((id, actor, version))
    }))
    .for_each_concurrent(4, |(id, actor, version)| async move {
        let result = async {
            let response =
                transport::request(state, Some(user), reqwest::Method::GET, id, None).await?;
            if response.status() == reqwest::StatusCode::GONE {
                retire_cached(state, actor, id, version).await?;
            }
            Ok::<_, AppError>(())
        }
        .await;
        if let Err(error) = result {
            tracing::debug!(%error, "ActivityPub cached Note recheck failed");
        }
    })
    .await;
}

async fn retire_cached(
    state: &AppState,
    actor: &str,
    id: &str,
    version: &str,
) -> Result<(), AppError> {
    let mut db = state.db.clone();
    let mut tx = db.transaction().await?;
    note_identity::lock(&mut tx, id).await?;
    query(
        &mut tx,
        r#"
        WITH retired AS (
          UPDATE apub_remote_posts SET deleted_at=now()
          WHERE id=$1 AND actor_id=$2 AND origin_verified AND visibility='public' AND deleted_at IS NULL
            AND updated_at=$3::timestamptz
          RETURNING id,actor_id
        )
        INSERT INTO apub_remote_tombstones(id,actor_id)
        SELECT id,actor_id FROM retired ON CONFLICT DO NOTHING RETURNING '{}'::text
    "#,
        &[id, actor, version],
    )
    .await?;
    tx.commit().await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    #[ignore = "requires a migrated PostgreSQL database"]
    async fn gone_recheck_retires_only_the_observed_version() -> anyhow::Result<()> {
        let config = crate::config::Config::from_env();
        let mut db = crate::db::init_db(&config.database_url).await?;
        let actor = format!("https://{}.test/actor", uuid::Uuid::new_v4());
        let id = format!("{actor}/posts/1");
        toasty::sql::statement("INSERT INTO apub_actors(id,inbox,followers_url,user_name,display_name,key_id,public_key) VALUES($1,$1,$1,'remote','Remote',$1,'dummy')")
            .bind(actor.as_str()).exec(&mut db).await?;
        toasty::sql::statement("INSERT INTO apub_remote_posts(id,actor_id,content,visibility,published,updated_at,origin_verified) VALUES($1,$2,'history','public','2026-01-01','2026-01-02',true)")
            .bind(id.as_str()).bind(actor.as_str()).exec(&mut db).await?;
        let state = AppState::new(db, config);
        retire_cached(&state, &actor, &id, "2026-01-01T00:00:00Z").await?;
        assert_eq!(cached_public_notes(&state, &actor).await?.len(), 1);
        retire_cached(&state, &actor, &id, "2026-01-02T00:00:00Z").await?;
        assert!(cached_public_notes(&state, &actor).await?.is_empty());
        let mut db = state.db.clone();
        let mut tx = db.transaction().await?;
        one(
            &mut tx,
            "SELECT '{}'::text FROM apub_remote_tombstones WHERE id=$1 AND actor_id=$2",
            &[&id, &actor],
        )
        .await?;
        Ok(())
    }

    #[test]
    fn resolves_only_the_requested_create_and_its_own_origin() {
        let actor = "https://remote.example/users/alice";
        let activity = "https://remote.example/activities/1";
        let id = "https://remote.example/notes/1";
        let mut document = json!({"id":activity,"type":"Create","actor":actor,"object":id});
        assert_eq!(referenced_note(&document, actor, activity), Some(id));
        assert_eq!(referenced_note(&document, actor, id), None);
        document["object"] = json!("https://elsewhere.example/notes/1");
        assert_eq!(referenced_note(&document, actor, activity), None);
        document["actor"] = json!("https://remote.example/users/bob");
        document["object"] = json!(id);
        assert_eq!(referenced_note(&document, actor, activity), None);
    }

    #[test]
    fn selects_only_same_origin_note_candidates() {
        let actor = "https://remote.example/users/alice";
        let id = "https://remote.example/notes/1";
        assert_eq!(
            note_id(
                &json!({"type":"Create","actor":actor,"object":{"id":id}}),
                actor
            ),
            Some(id)
        );
        assert_eq!(note_id(&json!(id), actor), Some(id));
        assert_eq!(
            note_id(&json!({"type":"Announce","actor":actor,"object":id}), actor),
            None
        );
        assert_eq!(
            note_id(&json!({"type":"Create","actor":"other","object":id}), actor),
            None
        );
        assert_eq!(
            note_id(&json!("https://another.example/notes/1"), actor),
            None
        );
    }
}
