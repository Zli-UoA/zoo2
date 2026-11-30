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
const MAX_ACTORS: usize = 512;
const COOLDOWN: Duration = Duration::from_secs(300);
const DEADLINE: Duration = Duration::from_secs(25);
static ACTIVE: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(4);
static RECENT: LazyLock<Mutex<HashMap<String, Instant>>> = LazyLock::new(Mutex::default);

pub(super) fn schedule(state: AppState, user: String, actor: &str, outbox: Option<Value>) {
    let Ok(slot) = ACTIVE.try_acquire() else {
        return;
    };
    let mut recent = RECENT.lock().expect("outbox cooldown lock");
    let now = Instant::now();
    recent.retain(|_, started| now.duration_since(*started) < COOLDOWN);
    if recent.contains_key(actor) {
        return;
    }
    if recent.len() == MAX_ACTORS
        && let Some(oldest) = recent.iter().min_by_key(|(_, started)| *started)
    {
        let oldest = oldest.0.clone();
        recent.remove(&oldest);
    }
    recent.insert(actor.to_owned(), now);
    drop(recent);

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
    let Some(outbox) = link_url(&outbox).filter(|url| same_origin(url, actor)) else {
        return Ok(());
    };
    let mut page =
        transport::fetch_json_limit(state, Some(user), outbox, MAX_COLLECTION_BYTES).await?;
    let mut seen_pages = HashSet::from([outbox.to_owned()]);
    let mut seen_notes = HashSet::new();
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
                if let Err(error) = import_note(state, user, actor, id).await {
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

async fn import_note(state: &AppState, user: &str, actor: &str, id: &str) -> Result<(), AppError> {
    // Dereference the exact ID. The collection alone does not prove who owns
    // a Note or that its current version is still public.
    let note = transport::fetch_json(state, Some(user), id).await?;
    if note["attributedTo"] == actor && inbox::audience(&note, "to").contains(&PUBLIC) {
        reposts::store_public_note(state, user, id, &note).await?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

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
