//! 通話の TURN（Cloudflare Realtime TURN。docs/calls.md の「STUN と TURN」）。
//!
//! P2P mesh の通話は、STUN だけでは対称 NAT や UDP を止める網の人がつながらない。そこで、
//! `CF_TURN_KEY_ID` と `CF_TURN_API_TOKEN` があれば、Cloudflare の API で期限付きの TURN の認証情報を作り、
//! 入室した人の `room_state` の `ice_servers` に入れる。
//!
//! - 入室のたびに Cloudflare を呼ぶと入室が遅くなるので、認証情報はプロセスのメモリーに置いて使い回す。
//!   期限が近いもの（残り [`MIN_REMAINING`] 未満）は配らず、配れる期間の半分を過ぎたら裏で作り直す。
//! - 作り直しは別のタスクで 1 つだけ進め、同時に入室した人はその結果を共有する。入室の処理は
//!   [`FETCH_TIMEOUT`] だけ待ち、間に合わなければ TURN なしで続ける（作り直しは裏で続き、次の入室から配る）。
//! - 作るのに失敗したら、[`RETRY_AFTER_FAILURE`] の間は作り直さず、TURN なしで続ける。
//! - 期限が切れると、使っている中継は切れる（Cloudflare の仕様）。そのため期限は長めにし（[`CREDENTIAL_TTL`]）、
//!   配るものは少なくとも [`MIN_REMAINING`] の残りがあるものに限る。

use std::{
    sync::Arc,
    time::{Duration, Instant},
};

use serde::Deserialize;
use serde_json::Value;
use std::sync::atomic::{AtomicBool, Ordering};
use tokio::sync::{RwLock, watch};

/// Cloudflare Realtime TURN の API。
pub const DEFAULT_CF_TURN_API_BASE: &str = "https://rtc.live.cloudflare.com/v1";

/// 作る認証情報の期限。
pub const CREDENTIAL_TTL: Duration = Duration::from_secs(24 * 60 * 60);
/// 期限の残りがこれ未満のものは、新しく入室する人に配らない（通話の途中で中継が切れないように）。
pub const MIN_REMAINING: Duration = Duration::from_secs(12 * 60 * 60);
/// 入室の応答を待たせる上限。これを超えたら STUN だけで続ける。
pub const FETCH_TIMEOUT: Duration = Duration::from_millis(1500);
/// 失敗したあと、次に作り直しを試すまでの間隔（Cloudflare が落ちているときに、入室のたびに待たせない）。
pub const RETRY_AFTER_FAILURE: Duration = Duration::from_secs(30);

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

/// 認証情報を作って使い回す。`Clone` しても、手持ちの認証情報と進行中の作り直しは共有する。
#[derive(Clone)]
pub struct CallTurn {
    config: CallTurnConfig,
    http: reqwest::Client,
    state: Arc<RwLock<CacheState>>,
    /// 作り直しを同時に 1 つだけにする（進行中なら、新しく始めずにその結果を待つ）。
    refreshing: Arc<AtomicBool>,
    /// 作り直しが終わるたびに増える。入室の処理は、これの変化を上限付きで待つ。
    refreshed: Arc<watch::Sender<u64>>,
    ttl: Duration,
    min_remaining: Duration,
}

#[derive(Deserialize)]
struct GenerateResponse {
    #[serde(rename = "iceServers")]
    ice_servers: Vec<Value>,
}

/// 作り直しのタスクが終わる（panic を含む）ときに、進行中の印を下ろして待っている人に知らせる。
struct RefreshDone(CallTurn);

impl Drop for RefreshDone {
    fn drop(&mut self) {
        self.0.refreshing.store(false, Ordering::Release);
        self.0.refreshed.send_modify(|n| *n = n.wrapping_add(1));
    }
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
            refreshing: Arc::new(AtomicBool::new(false)),
            refreshed: Arc::new(watch::Sender::new(0)),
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

    /// 配ってよい期間（作ってから）。これを過ぎたものは配らない。
    fn usable_for(&self) -> Duration {
        self.ttl.saturating_sub(self.min_remaining)
    }

    /// 作り直しを始める時刻（作ってから）。配れなくなる前に作り終えるよう、配れる期間の半分にする。
    fn refresh_after(&self) -> Duration {
        self.usable_for() / 2
    }

    /// 配れる手持ち。`refresh` が真なら、作り直しの時刻を過ぎたものについて裏で作り直しを始める。
    async fn usable_cached(&self, refresh: bool) -> Option<Value> {
        let state = self.state.read().await;
        let cached = state.current.as_ref()?;
        let age = cached.created_at.elapsed();
        if age >= self.usable_for() {
            return None;
        }
        if refresh && age >= self.refresh_after() {
            self.spawn_refresh();
        }
        Some(cached.ice_servers.clone())
    }

    async fn in_backoff(&self) -> bool {
        self.state
            .read()
            .await
            .last_failure
            .is_some_and(|t| t.elapsed() < RETRY_AFTER_FAILURE)
    }

    /// 入室した人に配る ICE サーバー（STUN と TURN）。作れないときは `None`（呼び出し側は設定の ICE だけにする）。
    pub async fn ice_servers(&self) -> Option<Value> {
        if let Some(servers) = self.usable_cached(true).await {
            return Some(servers);
        }
        if self.in_backoff().await {
            return None;
        }
        // 配れる手持ちがない。作り直し（進行中ならそれ）の終わりを、上限を付けて待つ。
        // 作り直しは別のタスクで進むので、ここで待つのをやめても取り消されない。
        let mut done = self.refreshed.subscribe();
        self.spawn_refresh();
        match tokio::time::timeout(FETCH_TIMEOUT, done.changed()).await {
            Ok(_) => self.usable_cached(false).await,
            Err(_) => {
                tracing::warn!("Timed out generating TURN credentials; continuing without TURN");
                crate::metrics::record_call_turn_wait_timeout();
                None
            }
        }
    }

    /// 起動直後の最初の入室を待たせないよう、裏で先に作っておく。
    pub fn warm_up(&self) {
        self.spawn_refresh();
    }

    /// 作り直しを裏で始める。すでに進行中なら何もしない。
    fn spawn_refresh(&self) {
        if self
            .refreshing
            .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
            .is_err()
        {
            return;
        }
        let this = self.clone();
        tokio::spawn(async move {
            let _done = RefreshDone(this.clone());
            this.refresh().await;
        });
    }

    /// 認証情報を作り直す。`spawn_refresh` からだけ呼ぶ（同時に 1 つ）。
    async fn refresh(&self) {
        {
            // 発行の直前に、失敗後の待機中でないか、作り直す必要がまだあるかを確かめる。
            let state = self.state.read().await;
            if state
                .last_failure
                .is_some_and(|t| t.elapsed() < RETRY_AFTER_FAILURE)
            {
                return;
            }
            if let Some(cached) = &state.current
                && cached.created_at.elapsed() < self.refresh_after()
            {
                return;
            }
        }
        let created_at = Instant::now();
        match self.generate().await {
            Ok(ice_servers) => {
                crate::metrics::record_call_turn_credentials("ok");
                let mut state = self.state.write().await;
                state.current = Some(Cached {
                    ice_servers,
                    created_at,
                });
                state.last_failure = None;
            }
            Err(e) => {
                tracing::warn!(error = %e, "Failed to generate TURN credentials; continuing without TURN");
                crate::metrics::record_call_turn_credentials("error");
                // 手持ちがまだ配れるなら、それを使い続ける。
                self.state.write().await.last_failure = Some(Instant::now());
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
        if !servers.iter().any(has_turn_url) {
            return Err("response has no usable TURN servers".into());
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
            // TURN は username と credential が組で要る（欠けた TURN をブラウザに渡すと、
            // RTCPeerConnection の生成そのものが失敗する）。欠けていれば TURN の URL を捨てる。
            let has_credentials = ["username", "credential"].iter().all(|k| {
                obj.get(*k)
                    .and_then(Value::as_str)
                    .is_some_and(|v| !v.is_empty())
            });
            let urls: Vec<Value> = urls
                .into_iter()
                .filter(|u| is_ice_url(u) && !uses_port_53(u))
                .filter(|u| has_credentials || !is_turn_url(u))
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

fn is_turn_url(url: &str) -> bool {
    let lower = url.to_ascii_lowercase();
    lower.starts_with("turn:") || lower.starts_with("turns:")
}

fn has_turn_url(server: &Value) -> bool {
    server["urls"]
        .as_array()
        .is_some_and(|urls| urls.iter().filter_map(Value::as_str).any(is_turn_url))
}

/// `stun:host[:port]`・`turn:host[:port][?transport=udp|tcp]` の形か（RFC 7064・7065）。
/// ホストが空のものなど、形の崩れた URL を 1 つでもブラウザに渡すと、`RTCPeerConnection` の生成そのものが
/// 失敗し、直接つながる相手とも話せなくなるので、ここで捨てる。
fn is_ice_url(url: &str) -> bool {
    let Some((scheme, rest)) = url.split_once(':') else {
        return false;
    };
    let scheme = scheme.to_ascii_lowercase();
    let turn = match scheme.as_str() {
        "stun" | "stuns" => false,
        "turn" | "turns" => true,
        _ => return false,
    };
    let (authority, query) = match rest.split_once('?') {
        Some((a, q)) => (a, Some(q)),
        None => (rest, None),
    };
    if let Some(query) = query {
        // STUN にクエリはない。TURN は transport だけ。
        let transport = query.to_ascii_lowercase();
        if !turn || !matches!(transport.as_str(), "transport=udp" | "transport=tcp") {
            return false;
        }
    }
    let (host, port): (&str, Option<&str>) = if let Some(after) = authority.strip_prefix('[') {
        // IPv6 のリテラル
        let Some((addr, tail)) = after.split_once(']') else {
            return false;
        };
        if addr.parse::<std::net::Ipv6Addr>().is_err() {
            return false;
        }
        match tail {
            "" => (addr, None),
            _ => match tail.strip_prefix(':') {
                Some(port) => (addr, Some(port)),
                None => return false,
            },
        }
    } else {
        let (host, port) = match authority.split_once(':') {
            Some((h, p)) => (h, Some(p)),
            None => (authority, None),
        };
        let valid_label = |label: &str| {
            !label.is_empty()
                && !label.starts_with('-')
                && !label.ends_with('-')
                && label.chars().all(|c| c.is_ascii_alphanumeric() || c == '-')
        };
        // 完全修飾の末尾の `.`（`turn.cloudflare.com.`）は 1 つだけ許す。途中の空のラベルは許さない。
        let name = host.strip_suffix('.').unwrap_or(host);
        if name.is_empty() || name.len() > 253 || !name.split('.').all(valid_label) {
            return false;
        }
        (host, port)
    };
    if host.is_empty() {
        return false;
    }
    port.is_none_or(|p| {
        !p.is_empty()
            && p.chars().all(|c| c.is_ascii_digit())
            && p.parse::<u16>().is_ok_and(|n| n > 0)
    })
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
            {"urls": ["turn:no-credential.example:3478"], "username": "u"},
            {"urls": ["turn:", "turns:?transport=tcp", "turn::3478", "turn:bad host:3478", "turn:ok.example:99999", "turn:ok.example:3478?foo=bar", "stun:ok.example:3478?transport=udp"], "username": "u", "credential": "c"},
            {"urls": ["stun:mixed.example:3478", "turn:mixed.example:3478"], "credential": "c"},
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
                },
                {"urls": ["stun:mixed.example:3478"], "credential": "c"}
            ])
        );
    }

    #[test]
    fn ice_url_requires_host_and_valid_port() {
        for ok in [
            "stun:stun.cloudflare.com:3478",
            "stun:stun.cloudflare.com",
            "turn:turn.cloudflare.com:3478?transport=udp",
            "TURNS:turn.cloudflare.com:443?transport=tcp",
            "turn:[2606:4700::1]:3478",
            "turn:192.0.2.1:80?transport=tcp",
            "turn:turn.cloudflare.com.:3478?transport=udp",
            "stun:stun.cloudflare.com.",
        ] {
            assert!(is_ice_url(ok), "{ok}");
        }
        for bad in [
            "turn:",
            "turns:?transport=tcp",
            "turn::3478",
            "turn:host:",
            "turn:host:0",
            "turn:host:65536",
            "turn:bad host:3478",
            "turn:-bad.example",
            "turn:a..b",
            "turn:.",
            "turn:host..:3478",
            "turn:.host:3478",
            "turn:[not-ipv6]:3478",
            "turn:host:3478?transport=sctp",
            "stun:host:3478?transport=udp",
            "https://not-ice.example",
        ] {
            assert!(!is_ice_url(bad), "{bad}");
        }
    }

    #[test]
    fn malformed_turn_alone_is_not_usable() {
        let out = sanitize_ice_servers(vec![
            serde_json::json!({"urls": ["stun:stun.cloudflare.com:3478"]}),
            serde_json::json!({"urls": ["turn:"], "username": "u", "credential": "c"}),
        ]);
        assert!(!out.iter().any(has_turn_url));
        assert_eq!(
            Value::Array(out),
            serde_json::json!([{"urls": ["stun:stun.cloudflare.com:3478"]}])
        );
    }
}
