//! Slack と旧クライアントの転送元。チャンネル ID のない参照を画面単位でまとめる。
use super::app::AppEvent;
use crate::{
    api::ApiClient,
    electric::rows::{FromRow, Message},
};
use serde_json::Value;
use std::{
    collections::{HashMap, HashSet},
    sync::Arc,
    time::{Duration, Instant},
};
use tokio::{sync::mpsc, task::JoinHandle};
use zoo2_client_core::links::{LinkTarget, LinkedFetch};

pub fn sources(message: &Message) -> impl Iterator<Item = &str> {
    message
        .forwarded_message_ids
        .as_ref()
        .filter(|_| {
            message.deleted_at.is_none() && message.ciphertext.is_none() && message.epoch.is_none()
        })
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .map(str::trim)
        .filter(|id| uuid::Uuid::parse_str(id).is_ok())
        .take(5)
}

#[derive(Debug)]
pub struct Source {
    pub fetch: LinkedFetch,
    pub attachments: usize,
    pub nested: bool,
}

impl Source {
    pub fn decode(value: &Value) -> Self {
        let fetch = match value["status"].as_str() {
            Some("ok") => value
                .as_object()
                .and_then(|row| Message::from_row(row).ok())
                .map_or(LinkedFetch::Failed, |row| LinkedFetch::Found(Box::new(row))),
            Some("deleted" | "unavailable") => LinkedFetch::Missing,
            _ => LinkedFetch::Failed,
        };
        Self {
            fetch,
            attachments: value["attachments"].as_array().map_or(0, Vec::len),
            nested: value["has_forwards"] == true,
        }
    }

    pub fn target(&self) -> Option<LinkTarget> {
        let LinkedFetch::Found(row) = &self.fetch else {
            return None;
        };
        Some(LinkTarget {
            channel_id: row.channel_id.clone(),
            message_id: Some(row.id.clone()),
            thread_id: row.parent_id.clone(),
        })
    }
}

#[derive(Default)]
pub struct Cache {
    pub visible: HashSet<String>,
    entries: HashMap<String, (Instant, Source)>,
    pending: Option<JoinHandle<()>>,
    generation: u64,
}

impl Cache {
    pub fn get(&self, id: &str, now: Instant) -> Option<&Source> {
        self.entries
            .get(id)
            .filter(|(expiry, _)| *expiry > now)
            .map(|(_, source)| source)
    }

    pub fn clear(&mut self) {
        if let Some(task) = self.pending.take() {
            task.abort();
        }
        self.generation += 1;
        self.entries.clear();
        self.visible.clear();
    }

    pub fn apply(&mut self, generation: u64, items: Vec<(String, Source)>, now: Instant) {
        if self.generation != generation {
            return;
        }
        self.pending = None;
        for (id, source) in items {
            if self.visible.contains(&id) {
                let ttl = if matches!(source.fetch, LinkedFetch::Found(_)) {
                    60
                } else {
                    30
                };
                self.entries
                    .insert(id, (now + Duration::from_secs(ttl), source));
            }
        }
    }

    /// 表示範囲が変わっても要求を重ねない。タイムアウト・期限切れで再確認し、
    /// 表示範囲外・フォーカス喪失・アカウントの破棄で止める。
    pub fn sync(&mut self, api: &ApiClient, tx: &mpsc::UnboundedSender<AppEvent>, now: Instant) {
        self.entries
            .retain(|id, (expiry, _)| *expiry > now && self.visible.contains(id));
        if self.visible.is_empty() {
            if self.pending.is_some() {
                self.clear();
            }
            return;
        }
        if self.pending.is_some() {
            return;
        }
        let ids: Vec<_> = self
            .visible
            .iter()
            .filter(|id| !self.entries.contains_key(*id))
            .take(100)
            .cloned()
            .collect();
        if ids.is_empty() {
            return;
        }
        let (api, tx, generation) = (api.clone(), tx.clone(), self.generation);
        self.pending = Some(tokio::spawn(async move {
            let items = api.resolve_forwards(&ids).await.unwrap_or_default();
            let resolved = ids
                .into_iter()
                .map(|id| {
                    let source = Source::decode(items.get(&id).unwrap_or(&Value::Null));
                    (id, source)
                })
                .collect();
            let _ = tx.send(AppEvent::Forwards(generation, resolved));
        }));
    }
}

impl Drop for Cache {
    fn drop(&mut self) {
        self.clear();
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Destination {
    pub id: String,
    pub label: String,
    search: String,
}

impl Destination {
    pub fn new(id: String, label: String) -> Self {
        Self {
            id,
            search: label.to_lowercase(),
            label,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Form {
    pub source: LinkTarget,
    pub query: String,
    pub index: usize,
    // キー操作で Mode を複製しても、候補と検索結果は共有する。
    destinations: Arc<[Destination]>,
    matches: Arc<[usize]>,
    pub destination: Option<String>,
    pub comment: String,
    pub request_id: String,
    pub sending: bool,
}

impl Form {
    pub fn new(message: &Message, destinations: Vec<Destination>) -> Self {
        Self {
            source: LinkTarget {
                channel_id: message.channel_id.clone(),
                message_id: Some(message.id.clone()),
                thread_id: message.parent_id.clone(),
            },
            query: String::new(),
            index: 0,
            matches: (0..destinations.len()).collect(),
            destinations: destinations.into(),
            destination: None,
            comment: String::new(),
            request_id: uuid::Uuid::new_v4().to_string(),
            sending: false,
        }
    }

    pub fn results(&self) -> impl ExactSizeIterator<Item = &Destination> {
        self.matches.iter().map(|&i| &self.destinations[i])
    }

    pub fn selected(&self) -> Option<&Destination> {
        self.matches.get(self.index).map(|&i| &self.destinations[i])
    }

    pub fn update_destinations(&mut self, destinations: Vec<Destination>) {
        let selected = self
            .destination
            .clone()
            .or_else(|| self.selected().map(|d| d.id.clone()));
        self.destinations = destinations.into();
        self.filter();
        // 同期で並びが変わっても、選択中の宛先を別のチャンネルにすり替えない。
        let index = self
            .results()
            .position(|d| Some(&d.id) == selected.as_ref());
        self.index = index.unwrap_or(0);
    }

    fn filter(&mut self) {
        let query = self.query.trim().to_lowercase();
        self.matches = self
            .destinations
            .iter()
            .enumerate()
            .filter_map(|(i, d)| d.search.contains(&query).then_some(i))
            .collect();
    }

    pub fn content(&self, base: &str) -> Option<String> {
        let mut url = reqwest::Url::parse(base).ok()?.join("/channels/").ok()?;
        if !url.username().is_empty() || url.password().is_some() {
            return None;
        }
        url.path_segments_mut()
            .ok()?
            .pop_if_empty()
            .push(&self.source.channel_id);
        if let Some(root) = &self.source.thread_id {
            url.query_pairs_mut().append_pair("thread", root);
        }
        url.query_pairs_mut()
            .append_pair("message", self.source.message_id.as_deref()?);
        let mut body = url.to_string();
        let comment = self.comment.trim();
        if !comment.is_empty() {
            body.push('\n');
            body.push_str(comment);
        }
        Some(body)
    }

    pub fn warm_mention_mark(&self) -> Option<char> {
        self.destination.as_ref()?;
        let line = self.comment.rsplit('\n').next()?;
        crate::mentions::warm_mention_mark(line, line.chars().count())
    }

    pub fn edit(&mut self, text: Option<&str>) {
        let field = if self.destination.is_some() {
            self.request_id = uuid::Uuid::new_v4().to_string();
            &mut self.comment
        } else {
            self.index = 0;
            &mut self.query
        };
        if let Some(text) = text {
            field.extend(
                text.chars()
                    .filter(|c| !c.is_control() || (self.destination.is_some() && *c == '\n')),
            );
        } else {
            field.pop();
        }
        if self.destination.is_none() {
            self.filter();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::http::Credentials;
    use serde_json::json;
    use wiremock::{
        Mock, MockServer, ResponseTemplate,
        matchers::{method, path},
    };

    #[tokio::test]
    async fn in_flight_batch_is_shared_and_only_visible_results_are_kept() {
        let server = MockServer::start().await;
        Mock::given(method("POST")).and(path("/api/messages/forwards/resolve"))
            .respond_with(ResponseTemplate::new(200).set_delay(Duration::from_millis(20))
                .set_body_json(json!({"data":{"items":{"a":{"status":"deleted"},"b":{"status":"unavailable"}}}})))
            .expect(1).mount(&server).await;
        let api = ApiClient::new(
            reqwest::Client::new(),
            &server.uri(),
            Credentials::Dev("u1".into()),
        );
        let (tx, mut rx) = mpsc::unbounded_channel();
        let mut cache = Cache::default();
        let now = Instant::now();
        cache.visible.extend(["a".into(), "a".into(), "b".into()]);
        cache.sync(&api, &tx, now);
        cache.visible.remove("a");
        cache.sync(&api, &tx, now);
        let Some(AppEvent::Forwards(generation, items)) = rx.recv().await else {
            panic!("転送元の応答")
        };
        assert_eq!(items.len(), 2);
        cache.apply(generation, items, now);
        assert!(cache.get("a", now).is_none());
        assert!(matches!(
            cache.get("b", now).unwrap().fetch,
            LinkedFetch::Missing
        ));
        assert!(cache.get("b", now + Duration::from_secs(30)).is_none());
        cache.sync(&api, &tx, now);
        assert!(cache.pending.is_none());
    }
}
