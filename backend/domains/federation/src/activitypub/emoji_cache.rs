//! Bound upstream image traffic independently of the browser cache.
use super::*;
use std::{
    collections::HashMap,
    future::Future,
    net::IpAddr,
    sync::{Arc, LazyLock, Mutex, Weak},
    time::Instant,
};
#[derive(Clone)]
pub struct Image {
    pub mime: String,
    pub bytes: Vec<u8>,
    pub blurhash: Option<String>,
    pub resolved_url: Option<String>,
}
#[derive(Clone, Copy)]
enum Failure {
    BadRequest,
    NotFound,
    Unsupported,
    Upstream,
    RateLimited,
}

#[derive(Clone)]
struct Entry {
    value: Result<Image, Failure>,
    until: Instant,
}
testable! {
#[derive(Default)]
struct Cache {
    images: HashMap<String, Entry>,
    pending: HashMap<String, Weak<tokio::sync::Mutex<()>>>,
    clients: HashMap<Option<IpAddr>, (Instant, u32)>,
    global: Option<(Instant, u32)>,
}
}
impl Cache {
    fn cached(&mut self, id: &str, now: Instant) -> Option<Result<Image, Failure>> {
        self.images.retain(|_, v| v.until > now);
        self.images.get(id).map(|v| v.value.clone())
    }
    testable! {
    fn allow(&mut self, client: Option<IpAddr>, now: Instant) -> bool {
        self.clients
            .retain(|_, (start, _)| now.duration_since(*start) < Duration::from_secs(60));
        if self.clients.len() >= 1024 && !self.clients.contains_key(&client) {
            return false;
        }
        let bucket = self.clients.entry(client).or_insert((now, 0));
        if bucket.1 >= 240 {
            return false;
        }
        let total = self.global.get_or_insert((now, 0));
        if now.duration_since(total.0) >= Duration::from_secs(60) {
            *total = (now, 0);
        }
        if total.1 >= 960 {
            return false;
        }
        total.1 += 1;
        bucket.1 += 1;
        true
    }
    }
    fn insert(&mut self, id: String, value: Result<Image, Failure>, now: Instant) {
        let ttl = if matches!(value, Ok(_) | Err(Failure::NotFound)) {
            300
        } else {
            30
        };
        self.images.insert(
            id,
            Entry {
                value,
                until: now + Duration::from_secs(ttl),
            },
        );
        while self.images.len() > 128
            || self
                .images
                .values()
                .map(|v| v.value.as_ref().map_or(0, |image| image.bytes.len()))
                .sum::<usize>()
                > 32 * 1024 * 1024
        {
            let oldest = self
                .images
                .iter()
                .min_by_key(|(_, v)| v.until)
                .map(|(k, _)| k.clone());
            if let Some(key) = oldest {
                self.images.remove(&key);
            } else {
                break;
            }
        }
    }
}
static CACHE: LazyLock<Mutex<Cache>> = LazyLock::new(|| Mutex::new(Cache::default()));
static FETCHES: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(8);
fn result(value: Result<Image, Failure>) -> Result<Image, AppError> {
    value.map_err(|failure| match failure {
        Failure::BadRequest => AppError::BadRequest("Emoji image unavailable".into()),
        Failure::NotFound => AppError::NotFound("Emoji image unavailable".into()),
        Failure::Unsupported => emoji::unavailable_image("Emoji image unavailable"),
        Failure::Upstream => AppError::BadGateway("Emoji image unavailable".into()),
        Failure::RateLimited => AppError::RateLimited,
    })
}
pub async fn get<F, Fut>(id: &str, client: Option<IpAddr>, fetch: F) -> Result<Image, AppError>
where
    F: FnOnce() -> Fut,
    Fut: Future<Output = Result<Image, AppError>>,
{
    get_with_wait(id, client, Duration::from_secs(15), || async {
        fetch().await.map_err(FetchError::Cacheable)
    })
    .await
}

pub(super) enum FetchError {
    Cacheable(AppError),
    Uncached(AppError),
}

pub(super) async fn get_with_wait<F, Fut>(
    id: &str,
    client: Option<IpAddr>,
    wait: Duration,
    fetch: F,
) -> Result<Image, AppError>
where
    F: FnOnce() -> Fut,
    Fut: Future<Output = Result<Image, FetchError>>,
{
    // Serialize misses per cache key before reserving an upstream slot.
    // Cancellation drops the guard and lets the next waiter try again.
    let deadline = tokio::time::Instant::now() + wait;
    let gate = {
        let mut cache = CACHE.lock().unwrap();
        if let Some(value) = cache.cached(id, Instant::now()) {
            return result(value);
        }
        if let Some(gate) = cache.pending.get(id).and_then(Weak::upgrade) {
            gate
        } else {
            cache.pending.retain(|_, gate| gate.strong_count() > 0);
            let gate = Arc::new(tokio::sync::Mutex::new(()));
            cache.pending.insert(id.to_owned(), Arc::downgrade(&gate));
            gate
        }
    };
    let _guard = tokio::time::timeout_at(deadline, gate.lock())
        .await
        .map_err(|_| AppError::RateLimited)?;
    {
        let mut cache = CACHE.lock().unwrap();
        if let Some(value) = cache.cached(id, Instant::now()) {
            return result(value);
        }
        if !cache.allow(client, Instant::now()) {
            return Err(AppError::RateLimited);
        }
    }
    let _permit = tokio::time::timeout_at(deadline, FETCHES.acquire())
        .await
        .map_err(|_| AppError::RateLimited)?
        .map_err(|_| AppError::RateLimited)?;
    let fetched = match fetch().await {
        Err(FetchError::Uncached(error)) => return Err(error),
        Err(FetchError::Cacheable(error)) => Err(error),
        Ok(image) => Ok(image),
    };
    let value = fetched.map_err(|error| match error {
        AppError::BadRequest(_) | AppError::Forbidden(_) => Failure::BadRequest,
        AppError::NotFound(_) => Failure::NotFound,
        AppError::UnsupportedImage(_) => Failure::Unsupported,
        AppError::RateLimited => Failure::RateLimited,
        _ => Failure::Upstream,
    });
    CACHE
        .lock()
        .unwrap()
        .insert(id.to_owned(), value.clone(), Instant::now());
    result(value)
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn cache_expiry_negative_entries_capacity_and_client_budget() {
        let mut cache = Cache::default();
        let now = Instant::now();
        cache.insert("missing".into(), Err(Failure::NotFound), now);
        assert!(matches!(
            cache.cached("missing", now + Duration::from_secs(299)),
            Some(Err(Failure::NotFound))
        ));
        assert!(
            cache
                .cached("missing", now + Duration::from_secs(300))
                .is_none()
        );
        cache.insert("failure".into(), Err(Failure::Upstream), now);
        assert!(
            cache
                .cached("failure", now + Duration::from_secs(29))
                .unwrap()
                .is_err()
        );
        assert!(
            cache
                .cached("failure", now + Duration::from_secs(30))
                .is_none()
        );
        cache.insert(
            "image".into(),
            Ok(Image {
                mime: "image/png".into(),
                bytes: vec![0],
                blurhash: None,
                resolved_url: None,
            }),
            now,
        );
        assert!(
            cache
                .cached("image", now + Duration::from_secs(299))
                .unwrap()
                .is_ok()
        );
        assert!(
            cache
                .cached("image", now + Duration::from_secs(300))
                .is_none()
        );
        for _ in 0..240 {
            assert!(cache.allow(None, now));
        }
        assert!(!cache.allow(None, now));
        assert!(cache.allow(Some("203.0.113.1".parse().unwrap()), now));
        assert!(cache.allow(None, now + Duration::from_secs(60)));
        let mut budget = Cache::default();
        for suffix in 1..=4 {
            let ip = format!("203.0.113.{suffix}").parse().unwrap();
            for _ in 0..240 {
                assert!(budget.allow(Some(ip), now));
            }
        }
        assert!(!budget.allow(Some("203.0.113.5".parse().unwrap()), now));
        assert!(budget.allow(
            Some("203.0.113.5".parse().unwrap()),
            now + Duration::from_secs(60)
        ));
        for n in 0..129 {
            cache.insert(n.to_string(), Err(Failure::Upstream), now);
        }
        assert_eq!(cache.images.len(), 128);
        for n in 0..20 {
            cache.insert(
                n.to_string(),
                Ok(Image {
                    mime: "image/png".into(),
                    bytes: vec![0; 2 * 1024 * 1024],
                    blurhash: None,
                    resolved_url: None,
                }),
                now,
            );
        }
        assert!(
            cache
                .images
                .values()
                .map(|v| v.value.as_ref().map_or(0, |image| image.bytes.len()))
                .sum::<usize>()
                <= 32 * 1024 * 1024
        );
    }
    #[tokio::test]
    async fn concurrent_misses_share_one_slow_fetch() {
        let id = uuid::Uuid::new_v4().to_string();
        let calls = std::sync::atomic::AtomicUsize::new(0);
        let responses = futures_util::future::join_all((0..8).map(|_| {
            get(&id, None, || async {
                calls.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                tokio::task::yield_now().await;
                Ok(Image {
                    mime: "image/png".into(),
                    bytes: vec![7],
                    blurhash: None,
                    resolved_url: None,
                })
            })
        }))
        .await;
        assert_eq!(calls.into_inner(), 1);
        assert!(responses.into_iter().all(|r| r.unwrap().bytes == [7]));
    }

    #[tokio::test]
    async fn repeated_requests_reuse_success_and_failure() {
        for failure in [false, true] {
            let id = uuid::Uuid::new_v4().to_string();
            let first = get(&id, None, || async {
                if failure {
                    Err(AppError::BadGateway("peer down".into()))
                } else {
                    Ok(Image {
                        mime: "image/png".into(),
                        bytes: vec![7],
                        blurhash: None,
                        resolved_url: None,
                    })
                }
            })
            .await;
            let second = get(&id, None, || async {
                panic!("cached image fetched upstream twice")
            })
            .await;
            assert_eq!(first.is_ok(), second.is_ok());
        }
    }

    #[tokio::test]
    async fn worker_deadline_does_not_cache_a_public_image_failure() {
        let id = uuid::Uuid::new_v4().to_string();
        let expired = get_with_wait(&id, None, Duration::from_secs(1), || async {
            Err(FetchError::Uncached(AppError::BadGateway(
                "Worker deadline".into(),
            )))
        })
        .await;
        assert!(matches!(expired, Err(AppError::BadGateway(_))));
        let public = get(&id, None, || async {
            Ok(Image {
                mime: "image/png".into(),
                bytes: vec![7],
                blurhash: None,
                resolved_url: None,
            })
        })
        .await
        .unwrap();
        assert_eq!(public.bytes, [7]);
    }
}
