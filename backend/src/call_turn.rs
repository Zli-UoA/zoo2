//! 通話の TURN（Cloudflare Realtime TURN。docs/calls.md の「STUN と TURN」）。
//!
//! P2P mesh の通話は、STUN だけでは対称 NAT や UDP を止める網の人がつながらない。そこで、
//! `CF_TURN_KEY_ID` と `CF_TURN_API_TOKEN` があれば、Cloudflare の API で期限付きの TURN の認証情報を作り、
//! 入室した人の `room_state` の `ice_servers` に入れる。
//!
//! - 入室のたびに Cloudflare を呼ぶと入室が遅くなるので、認証情報はプロセスのメモリーに置いて使い回す。
//!   期限の半分を過ぎたら裏で作り直し、期限が近いもの（[`MIN_REMAINING`] 未満）は配らない。
//! - 手持ちがなく、作るのにも失敗したら（[`FETCH_TIMEOUT`] を超えたときも）、STUN だけで続ける。
//! - 期限が切れると、使っている中継は切れる（Cloudflare の仕様）。そのため期限は長めにし（[`CREDENTIAL_TTL`]）、
//!   配るものは少なくとも [`MIN_REMAINING`] の残りがあるものに限る。

use std::{
    sync::Arc,
    time::{Duration, Instant},
};

use serde::Deserialize;
use serde_json::Value;
use tokio::sync::{Mutex, RwLock};

/// Cloudflare Realtime TURN の API。
pub const DEFAULT_CF_TURN_API_BASE: &str = "https://rtc.live.cloudflare.com/v1";

/// 作る認証情報の期限。
pub const CREDENTIAL_TTL: Duration = Duration::from_secs(24 * 60 * 60);
/// 期限の残りがこれ未満のものは、新しく入室する人に配らない（通話の途中で中継が切れないように）。
pub const MIN_REMAINING: Duration = Duration::from_secs(12 * 60 * 60);
/// 入室の応答を待たせる上限。これを超えたら STUN だけで続ける。
pub const FETCH_TIMEOUT: Duration = Duration::from_millis(1500);
/// 失敗したあと、次に作り直しを試すまでの間隔（Cloudflare が落ちているときに、入室のたびに待たせない）。
const RETRY_AFTER_FAILURE: Duration = Duration::from_secs(30);

/// TURN の設定。`CF_TURN_KEY_ID` と `CF_TURN_API_TOKEN` は、両方そろったときだけ有効。
#[derive(Clone)]
pub struct CallTurnConfig {
    pub key_id: String,
    pub api_token: String,
    pub api_base: String,
}

impl std::fmt::Debug for CallTurnConfig {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("CallTurnConfig")
            .field("key_id", &self.key_id)
            .field("api_token", &"[REDACTED]")
            .field("api_base", &self.api_base)
            .finish()
    }
}

impl CallTurnConfig {
    pub fn from_env() -> Result<Option<Self>, String> {
        Self::from_lookup(|name| std::env::var(name).ok())
    }

    /// 環境変数の読み方を差し替えられる版（テスト用）。空文字は未設定として扱う。
    pub fn from_lookup(lookup: impl Fn(&str) -> Option<String>) -> Result<Option<Self>, String> {
        let get = |name: &str| {
            lookup(name)
                .map(|v| v.trim().to_string())
                .filter(|v| !v.is_empty())
        };
        let key_id = get("CF_TURN_KEY_ID");
        let api_token = get("CF_TURN_API_TOKEN");
        let api_base = get("CF_TURN_API_BASE");
        let (key_id, api_token) = match (key_id, api_token) {
            (None, None) => {
                if api_base.is_some() {
                    return Err(
                        "CF_TURN_API_BASE is set but CF_TURN_KEY_ID and CF_TURN_API_TOKEN are not"
                            .into(),
                    );
                }
                return Ok(None);
            }
            (Some(k), Some(t)) => (k, t),
            (Some(_), None) => {
                return Err("CF_TURN_KEY_ID is set but CF_TURN_API_TOKEN is not".into());
            }
            (None, Some(_)) => {
                return Err("CF_TURN_API_TOKEN is set but CF_TURN_KEY_ID is not".into());
            }
        };
        // key_id は URL のパスに入るので、Cloudflare の ID の形（英数字）に限る。
        if !key_id.chars().all(|c| c.is_ascii_alphanumeric()) {
            return Err("CF_TURN_KEY_ID must be alphanumeric".into());
        }
        let api_base = api_base
            .unwrap_or_else(|| DEFAULT_CF_TURN_API_BASE.to_string())
            .trim_end_matches('/')
            .to_string();
        require_https_or_loopback(&api_base)?;
        Ok(Some(Self {
            key_id,
            api_token,
            api_base,
        }))
    }
}

/// Bearer の送り先。https を必須にし、平文の http はループバック（テストの mock）だけ許す。
fn require_https_or_loopback(url: &str) -> Result<(), String> {
    let parsed =
        reqwest::Url::parse(url).map_err(|e| format!("Invalid URL in CF_TURN_API_BASE: {e}"))?;
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err("CF_TURN_API_BASE must not contain userinfo".into());
    }
    let host = parsed
        .host_str()
        .filter(|h| !h.is_empty())
        .ok_or_else(|| "CF_TURN_API_BASE must have a host".to_string())?;
    let host = host
        .strip_prefix('[')
        .and_then(|h| h.strip_suffix(']'))
        .unwrap_or(host);
    let loopback = host.eq_ignore_ascii_case("localhost")
        || host
            .parse::<std::net::IpAddr>()
            .is_ok_and(|ip| ip.to_canonical().is_loopback());
    match parsed.scheme() {
        "https" => Ok(()),
        "http" if loopback => Ok(()),
        _ => Err(
            "CF_TURN_API_BASE must start with https:// (http:// is allowed only for loopback)"
                .into(),
        ),
    }
}

#[derive(Clone)]
struct Cached {
    ice_servers: Value,
    created_at: Instant,
}

#[derive(Default)]
struct CacheState {
    current: Option<Cached>,
    last_failure: Option<Instant>,
}

/// 認証情報を作って使い回す。`Clone` しても、手持ちの認証情報は共有する。
#[derive(Clone)]
pub struct CallTurn {
    config: CallTurnConfig,
    http: reqwest::Client,
    state: Arc<RwLock<CacheState>>,
    /// 作り直しを同時に 1 つだけにする。
    refreshing: Arc<Mutex<()>>,
    ttl: Duration,
    min_remaining: Duration,
}

#[derive(Deserialize)]
struct GenerateResponse {
    #[serde(rename = "iceServers")]
    ice_servers: Vec<Value>,
}

impl CallTurn {
    pub fn new(config: CallTurnConfig) -> Self {
        let http = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .connect_timeout(Duration::from_secs(5))
            .timeout(Duration::from_secs(10))
            .build()
            .expect("reqwest client");
        Self {
            config,
            http,
            state: Arc::new(RwLock::new(CacheState::default())),
            refreshing: Arc::new(Mutex::new(())),
            ttl: CREDENTIAL_TTL,
            min_remaining: MIN_REMAINING,
        }
    }

    /// テスト用：期限と、配る下限を差し替える。
    #[doc(hidden)]
    pub fn with_ttl(mut self, ttl: Duration, min_remaining: Duration) -> Self {
        self.ttl = ttl;
        self.min_remaining = min_remaining;
        self
    }

    /// 入室した人に配る ICE サーバー（STUN と TURN）。作れないときは `None`（呼び出し側は STUN だけにする）。
    pub async fn ice_servers(&self) -> Option<Value> {
        let usable_for = self.ttl.saturating_sub(self.min_remaining);
        {
            let state = self.state.read().await;
            if let Some(cached) = &state.current {
                let age = cached.created_at.elapsed();
                if age < usable_for {
                    // 期限の半分を過ぎたら、手持ちを配りつつ裏で作り直す。
                    if age >= self.ttl / 2 {
                        self.spawn_refresh();
                    }
                    return Some(cached.ice_servers.clone());
                }
            }
            if state
                .last_failure
                .is_some_and(|t| t.elapsed() < RETRY_AFTER_FAILURE)
            {
                return None;
            }
        }
        // 配れる手持ちがない。入室を長く待たせないよう、上限を付けて作る。
        match tokio::time::timeout(FETCH_TIMEOUT, self.refresh()).await {
            Ok(result) => result,
            Err(_) => {
                tracing::warn!("Timed out generating TURN credentials; continuing with STUN only");
                crate::metrics::record_call_turn_credentials("timeout");
                // 作り直しは裏で続いている（`refresh` は取り消されても次の呼び出しでやり直す）。
                self.spawn_refresh();
                None
            }
        }
    }

    /// 起動直後の最初の入室を待たせないよう、裏で先に作っておく。
    pub fn warm_up(&self) {
        self.spawn_refresh();
    }

    fn spawn_refresh(&self) {
        let this = self.clone();
        tokio::spawn(async move {
            this.refresh().await;
        });
    }

    /// 認証情報を作り直す。ほかの作り直しが進んでいれば、その結果を待って使う。
    async fn refresh(&self) -> Option<Value> {
        let _guard = self.refreshing.lock().await;
        let usable_for = self.ttl.saturating_sub(self.min_remaining);
        {
            // 待っている間に、ほかの作り直しが終わっていれば、それを使う。
            let state = self.state.read().await;
            if let Some(cached) = &state.current
                && cached.created_at.elapsed() < (self.ttl / 2).min(usable_for)
            {
                return Some(cached.ice_servers.clone());
            }
        }
        let created_at = Instant::now();
        match self.generate().await {
            Ok(ice_servers) => {
                crate::metrics::record_call_turn_credentials("ok");
                let mut state = self.state.write().await;
                state.current = Some(Cached {
                    ice_servers: ice_servers.clone(),
                    created_at,
                });
                state.last_failure = None;
                Some(ice_servers)
            }
            Err(e) => {
                tracing::warn!(error = %e, "Failed to generate TURN credentials; continuing with STUN only");
                crate::metrics::record_call_turn_credentials("error");
                let mut state = self.state.write().await;
                state.last_failure = Some(Instant::now());
                // 手持ちがまだ配れるなら、それを使い続ける。
                state
                    .current
                    .as_ref()
                    .filter(|c| c.created_at.elapsed() < usable_for)
                    .map(|c| c.ice_servers.clone())
            }
        }
    }

    async fn generate(&self) -> Result<Value, String> {
        let url = format!(
            "{}/turn/keys/{}/credentials/generate-ice-servers",
            self.config.api_base, self.config.key_id
        );
        let response = self
            .http
            .post(url)
            .bearer_auth(&self.config.api_token)
            .json(&serde_json::json!({ "ttl": self.ttl.as_secs() }))
            .send()
            .await
            .map_err(|e| format!("request failed: {}", e.without_url()))?;
        let status = response.status();
        if !status.is_success() {
            return Err(format!("Cloudflare returned {status}"));
        }
        let body: GenerateResponse = response
            .json()
            .await
            .map_err(|e| format!("invalid response: {}", e.without_url()))?;
        let servers = sanitize_ice_servers(body.ice_servers);
        if servers.is_empty() {
            return Err("response has no usable ICE servers".into());
        }
        Ok(Value::Array(servers))
    }
}

/// Cloudflare の応答から、ブラウザで使えない URL（ブラウザが塞ぐポート 53）を除き、形の崩れたものを捨てる。
/// trickle ICE でも、塞がれた URL は候補の集め終わりを遅らせるだけなので、最初から渡さない。
pub fn sanitize_ice_servers(servers: Vec<Value>) -> Vec<Value> {
    servers
        .into_iter()
        .filter_map(|server| {
            let Value::Object(mut obj) = server else {
                return None;
            };
            let urls: Vec<String> = match obj.get("urls")? {
                Value::String(u) => vec![u.clone()],
                Value::Array(list) => list
                    .iter()
                    .filter_map(|u| u.as_str().map(str::to_string))
                    .collect(),
                _ => return None,
            };
            let urls: Vec<Value> = urls
                .into_iter()
                .filter(|u| is_ice_url(u) && !uses_port_53(u))
                .map(Value::String)
                .collect();
            if urls.is_empty() {
                return None;
            }
            obj.insert("urls".into(), Value::Array(urls));
            // username と credential 以外（Cloudflare が将来足す項目）は渡さない。
            obj.retain(|k, v| match k.as_str() {
                "urls" => true,
                "username" | "credential" => v.is_string(),
                _ => false,
            });
            Some(Value::Object(obj))
        })
        .collect()
}

fn is_ice_url(url: &str) -> bool {
    let lower = url.to_ascii_lowercase();
    lower.starts_with("stun:")
        || lower.starts_with("stuns:")
        || lower.starts_with("turn:")
        || lower.starts_with("turns:")
}

/// `turn:host:53?transport=udp` のように、ポートが 53 の URL か。
fn uses_port_53(url: &str) -> bool {
    let without_query = url.split('?').next().unwrap_or(url);
    without_query
        .rsplit_once(':')
        .is_some_and(|(_, port)| port == "53")
}

#[cfg(test)]
mod tests {
    use super::*;

    fn lookup(pairs: &[(&str, &str)]) -> impl Fn(&str) -> Option<String> {
        let pairs: Vec<(String, String)> = pairs
            .iter()
            .map(|(k, v)| (k.to_string(), v.to_string()))
            .collect();
        move |name| {
            pairs
                .iter()
                .find(|(k, _)| k == name)
                .map(|(_, v)| v.clone())
        }
    }

    #[test]
    fn config_is_disabled_when_unset_or_empty() {
        assert!(CallTurnConfig::from_lookup(lookup(&[])).unwrap().is_none());
        assert!(
            CallTurnConfig::from_lookup(lookup(&[
                ("CF_TURN_KEY_ID", ""),
                ("CF_TURN_API_TOKEN", "  ")
            ]))
            .unwrap()
            .is_none()
        );
    }

    #[test]
    fn config_rejects_partial_settings() {
        assert!(CallTurnConfig::from_lookup(lookup(&[("CF_TURN_KEY_ID", "abc")])).is_err());
        assert!(CallTurnConfig::from_lookup(lookup(&[("CF_TURN_API_TOKEN", "t")])).is_err());
        assert!(
            CallTurnConfig::from_lookup(lookup(&[("CF_TURN_API_BASE", "https://x.example")]))
                .is_err()
        );
    }

    #[test]
    fn config_validates_key_id_and_base() {
        let ok = CallTurnConfig::from_lookup(lookup(&[
            ("CF_TURN_KEY_ID", "abc123"),
            ("CF_TURN_API_TOKEN", "token"),
        ]))
        .unwrap()
        .unwrap();
        assert_eq!(ok.api_base, DEFAULT_CF_TURN_API_BASE);
        assert!(!format!("{ok:?}").contains("token\""));

        assert!(
            CallTurnConfig::from_lookup(lookup(&[
                ("CF_TURN_KEY_ID", "../x"),
                ("CF_TURN_API_TOKEN", "token"),
            ]))
            .is_err()
        );
        assert!(
            CallTurnConfig::from_lookup(lookup(&[
                ("CF_TURN_KEY_ID", "abc"),
                ("CF_TURN_API_TOKEN", "token"),
                ("CF_TURN_API_BASE", "http://example.com"),
            ]))
            .is_err()
        );
        assert!(
            CallTurnConfig::from_lookup(lookup(&[
                ("CF_TURN_KEY_ID", "abc"),
                ("CF_TURN_API_TOKEN", "token"),
                ("CF_TURN_API_BASE", "http://127.0.0.1:9/"),
            ]))
            .is_ok()
        );
    }

    #[test]
    fn sanitize_drops_port_53_and_unknown_fields() {
        let input = serde_json::json!([
            {"urls": ["stun:stun.cloudflare.com:3478", "stun:stun.cloudflare.com:53"]},
            {
                "urls": [
                    "turn:turn.cloudflare.com:3478?transport=udp",
                    "turn:turn.cloudflare.com:53?transport=udp",
                    "turns:turn.cloudflare.com:443?transport=tcp"
                ],
                "username": "u",
                "credential": "c",
                "extra": 1
            },
            {"urls": ["turn:turn.cloudflare.com:53?transport=udp"], "username": "u", "credential": "c"},
            {"urls": ["https://not-ice.example"]},
            "garbage"
        ]);
        let Value::Array(list) = input else {
            unreachable!()
        };
        let out = sanitize_ice_servers(list);
        assert_eq!(
            Value::Array(out),
            serde_json::json!([
                {"urls": ["stun:stun.cloudflare.com:3478"]},
                {
                    "urls": [
                        "turn:turn.cloudflare.com:3478?transport=udp",
                        "turns:turn.cloudflare.com:443?transport=tcp"
                    ],
                    "username": "u",
                    "credential": "c"
                }
            ])
        );
    }
}
