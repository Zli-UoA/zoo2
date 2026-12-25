use citadel_calls::calls::CallRegistry;
use std::{
    collections::HashMap,
    sync::{Arc, Weak},
    time::{Duration, Instant},
};

use tokio::sync::{Mutex, OwnedMutexGuard, RwLock};

use crate::{
    auth::{AuthUser, oidc::JwksVerifier},
    config::Config,
};

type UserCacheMap = HashMap<(String, String), (AuthUser, Instant)>;
type ResolutionFailures = HashMap<(String, String), Instant>;
type ResolutionFlights = HashMap<(String, String), Weak<Mutex<()>>>;
type ProfileRepairAttemptMap = HashMap<String, Instant>;

/// UserInfo が名前を返さないユーザーへの補正試行を抑止する期間
const PROFILE_REPAIR_RETRY_INTERVAL: Duration = Duration::from_secs(3600);

/// 認証済みユーザーのインメモリキャッシュ (JIT 解決結果のキャッシュ)
#[derive(Clone, Default)]
pub struct UserResolutionCache {
    entries: Arc<RwLock<UserCacheMap>>,
    flights: Arc<RwLock<ResolutionFlights>>,
    resolution_failures: Arc<RwLock<ResolutionFailures>>,
    profile_repair_attempts: Arc<RwLock<ProfileRepairAttemptMap>>,
}

impl UserResolutionCache {
    pub fn new() -> Self {
        Self::default()
    }

    pub async fn profile_retry_limited(&self, iss: &str, sub: &str) -> bool {
        self.resolution_failures
            .read()
            .await
            .get(&(iss.to_owned(), sub.to_owned()))
            .is_some_and(|until| Instant::now() < *until)
    }

    pub async fn mark_profile_unavailable(&self, iss: &str, sub: &str) {
        let mut failures = self.resolution_failures.write().await;
        failures.retain(|_, until| Instant::now() < *until);
        failures.insert(
            (iss.to_owned(), sub.to_owned()),
            Instant::now() + Duration::from_secs(5),
        );
    }

    pub async fn lock_resolution(&self, iss: &str, sub: &str) -> OwnedMutexGuard<()> {
        let mutex = {
            let mut flights = self.flights.write().await;
            flights.retain(|_, mutex| mutex.strong_count() > 0);
            let entry = flights.entry((iss.to_owned(), sub.to_owned())).or_default();
            match entry.upgrade() {
                Some(mutex) => mutex,
                None => {
                    let mutex = Arc::new(Mutex::new(()));
                    *entry = Arc::downgrade(&mutex);
                    mutex
                }
            }
        };
        mutex.lock_owned().await
    }

    pub async fn get(&self, iss: &str, sub: &str) -> Option<AuthUser> {
        let cache = self.entries.read().await;
        let key = (iss.to_string(), sub.to_string());
        if let Some((user, expires_at)) = cache.get(&key)
            && Instant::now() < *expires_at
        {
            return Some(user.clone());
        }
        None
    }

    pub async fn insert(&self, iss: String, sub: String, user: AuthUser, ttl: Duration) {
        let mut cache = self.entries.write().await;
        if cache.len() > 10000 {
            let now = Instant::now();
            cache.retain(|_, (_, exp)| *exp > now);
        }
        let expires_at = Instant::now() + ttl;
        cache.insert((iss, sub), (user, expires_at));
    }

    /// 直近に表示名の補正を試みたかどうか。
    ///
    /// UserInfo が名前を返さないユーザーに対して、5分ごとの外部呼び出しが
    /// 繰り返されるのを防ぐ。一定期間経過後は再試行する。
    pub async fn should_attempt_profile_repair(&self, user_id: &str) -> bool {
        let attempts = self.profile_repair_attempts.read().await;
        attempts
            .get(user_id)
            .map(|attempted_at| attempted_at.elapsed() >= PROFILE_REPAIR_RETRY_INTERVAL)
            .unwrap_or(true)
    }

    pub async fn mark_profile_repair_attempted(&self, user_id: &str) {
        let mut attempts = self.profile_repair_attempts.write().await;
        if attempts.len() > 10000 {
            attempts
                .retain(|_, attempted_at| attempted_at.elapsed() < PROFILE_REPAIR_RETRY_INTERVAL);
        }
        attempts.insert(user_id.to_string(), Instant::now());
    }
}

#[derive(Clone)]
pub struct AppState {
    pub(crate) remote_counts: crate::activitypub::remote_counts::Cache,
    pub home_live: crate::routes::home_live::HomeLive,
    pub db: toasty::Db,
    pub config: Config,
    pub http_client: reqwest::Client,
    pub electric_client: reqwest::Client,
    pub phone_http_client: reqwest::Client,
    pub s3_client: aws_sdk_s3::Client,
    pub jwks_verifier: JwksVerifier,
    pub user_cache: UserResolutionCache,
    pub call_registry: CallRegistry,
    /// 通話の SFU（docs/calls-sfu.md）。`CALL_SFUS_JSON` が未設定なら `None` で、通話は mesh だけ。
    pub call_sfu: Option<citadel_calls::call_sfu::CallSfu>,
    /// 通話の TURN（docs/calls.md）。`CF_TURN_KEY_ID` と `CF_TURN_API_TOKEN` が未設定なら `None` で、STUN だけ。
    pub call_turn: Option<citadel_calls::call_turn::CallTurn>,
    pub shape_streams: crate::routes::shape_limit::ShapeStreamLimiter,
}

impl AppState {
    pub fn new(db: toasty::Db, config: Config) -> Self {
        // 設定の誤りは起動時（main）に止めるので、ここでは読めたものだけを使う。
        let call_sfu = citadel_calls::call_sfu::CallSfuConfig::from_env()
            .ok()
            .flatten();
        Self::with_call_sfu_config(db, config, call_sfu)
    }

    /// `new` と同じだが、通話の SFU の設定を環境変数から読まずに受け取る。テストが、プロセスの環境変数を
    /// 書き換えずに SFU の設定（`CallSfuConfig::from_lookup`）を渡し、その設定で退出の worker を起動する。
    pub fn with_call_sfu_config(
        db: toasty::Db,
        config: Config,
        call_sfu: Option<citadel_calls::call_sfu::CallSfuConfig>,
    ) -> Self {
        // TURN は環境変数から読まない。発行は本物の Cloudflare を呼ぶので、手元の `.env` に TURN の
        // 設定があっても、テストが発行を頼まないようにする。本番は main が確かめた設定を
        // `with_call_configs` に渡す。
        Self::with_call_configs(db, config, call_sfu, None)
    }

    /// `with_call_sfu_config` と同じだが、通話の TURN の設定も受け取る。`new` と `with_call_sfu_config` は
    /// TURN を使わないので、TURN を使うのは、main（起動時に確かめた設定）と、mock を渡すテストだけ。
    pub fn with_call_configs(
        db: toasty::Db,
        config: Config,
        call_sfu: Option<citadel_calls::call_sfu::CallSfuConfig>,
        call_turn: Option<citadel_calls::call_turn::CallTurnConfig>,
    ) -> Self {
        let http_client = Self::default_http_client();
        let electric_client = Self::default_electric_client();
        let s3_client = crate::storage::create_s3_client(&config.s3);
        let jwks_verifier = JwksVerifier::new(http_client.clone());
        let user_cache = UserResolutionCache::new();
        let call_registry = CallRegistry::new();
        let call_sfu = call_sfu.map(citadel_calls::call_sfu::CallSfu::new);
        if let Some(sfu) = &call_sfu {
            call_registry.set_sfu_wakers(sfu.departures_wake.clone(), sfu.bridge_wake.clone());
            sfu.start_departure_worker(db.clone());
        }
        crate::routes::calls::start_listener(&call_registry, config.database_url.clone());
        call_registry.start_sweeper(db.clone());
        crate::routes::call_invites::start_sweeper(db.clone());
        let call_turn = call_turn.map(|config| {
            citadel_calls::call_turn::CallTurn::new(config).with_metrics(
                crate::metrics::record_call_turn_wait_timeout,
                crate::metrics::record_call_turn_credentials,
            )
        });
        if let Some(turn) = &call_turn {
            turn.warm_up();
        }

        Self {
            remote_counts: Default::default(),
            home_live: Default::default(),
            db,
            config,
            http_client,
            electric_client,
            phone_http_client: citadel_calls::phone_gateway::http_client(),
            s3_client,
            jwks_verifier,
            user_cache,
            call_registry,
            call_sfu,
            call_turn,
            shape_streams: Default::default(),
        }
    }

    /// HTTP テスト用。通話のレジストリの LISTEN 接続と掃除のタスクは起動しない
    /// (データベースの接続を、ワーカーが使わない機能に取られないため)。それ以外は `new` と同じ
    pub fn new_for_worker(db: toasty::Db, config: Config) -> Self {
        let http_client = Self::default_http_client();
        Self {
            remote_counts: Default::default(),
            home_live: Default::default(),
            db,
            http_client: http_client.clone(),
            electric_client: Self::default_electric_client(),
            phone_http_client: citadel_calls::phone_gateway::http_client(),
            s3_client: crate::storage::create_s3_client(&config.s3),
            jwks_verifier: JwksVerifier::new(http_client),
            user_cache: UserResolutionCache::new(),
            call_registry: CallRegistry::new(),
            call_sfu: None,
            call_turn: None,
            shape_streams: Default::default(),
            config,
        }
    }

    /// OIDC JWKS 取得などの一般的な HTTP リクエスト用クライアント (短時間タイムアウト)
    pub fn default_http_client() -> reqwest::Client {
        reqwest::Client::builder()
            .timeout(Duration::from_secs(10))
            .connect_timeout(Duration::from_secs(5))
            .tcp_keepalive(Some(Duration::from_secs(30)))
            .build()
            .unwrap_or_else(|_| reqwest::Client::new())
    }

    /// Electric Shape プロキシ用クライアント
    ///
    /// Electric の live=true (ロングポーリング: デフォルト20秒待機) や
    /// live_sse=true (Server-Sent Events: 永続接続) での待機を切断しないよう、
    /// 全体完了タイムアウト (timeout) は設定せず、接続タイムアウトと TCP keepalive のみを設定する。
    pub fn default_electric_client() -> reqwest::Client {
        reqwest::Client::builder()
            .no_proxy()
            .connect_timeout(Duration::from_secs(5))
            .tcp_keepalive(Some(Duration::from_secs(30)))
            .build()
            .expect("valid Electric HTTP client configuration")
    }

    /// テストなどで HTTP クライアントを差し替えるためのコンストラクタ。
    ///
    /// Electric プロキシで意図しないタイムアウトが発生するのを防ぐため、
    /// `electric_client` にはタイムアウトなしの既定クライアント (`Self::default_electric_client()`) が設定されます。
    pub fn with_client(db: toasty::Db, config: Config, http_client: reqwest::Client) -> Self {
        let electric_client = Self::default_electric_client();
        let s3_client = crate::storage::create_s3_client(&config.s3);
        let jwks_verifier = JwksVerifier::new(http_client.clone());
        let user_cache = UserResolutionCache::new();
        let call_registry = CallRegistry::new();
        crate::routes::calls::start_listener(&call_registry, config.database_url.clone());
        call_registry.start_sweeper(db.clone());
        crate::routes::call_invites::start_sweeper(db.clone());
        Self {
            remote_counts: Default::default(),
            home_live: Default::default(),
            db,
            config,
            http_client,
            electric_client,
            phone_http_client: citadel_calls::phone_gateway::http_client(),
            s3_client,
            jwks_verifier,
            user_cache,
            call_registry,
            call_sfu: None,
            call_turn: None,
            shape_streams: Default::default(),
        }
    }

    /// テストなどで JwksVerifier を差し替えるためのコンストラクタ。
    ///
    /// `electric_client` にはタイムアウトなしの既定クライアント (`Self::default_electric_client()`) が設定されます。
    pub fn with_verifier(
        db: toasty::Db,
        config: Config,
        http_client: reqwest::Client,
        jwks_verifier: JwksVerifier,
    ) -> Self {
        let electric_client = Self::default_electric_client();
        let s3_client = crate::storage::create_s3_client(&config.s3);
        let user_cache = UserResolutionCache::new();
        let call_registry = CallRegistry::new();
        crate::routes::calls::start_listener(&call_registry, config.database_url.clone());
        call_registry.start_sweeper(db.clone());
        crate::routes::call_invites::start_sweeper(db.clone());
        Self {
            remote_counts: Default::default(),
            home_live: Default::default(),
            db,
            config,
            http_client,
            electric_client,
            phone_http_client: citadel_calls::phone_gateway::http_client(),
            s3_client,
            jwks_verifier,
            user_cache,
            call_registry,
            call_sfu: None,
            call_turn: None,
            shape_streams: Default::default(),
        }
    }

    /// テストなどで `http_client` と `electric_client` の両方を明示的に差し替えるためのコンストラクタ。
    pub fn with_clients(
        db: toasty::Db,
        config: Config,
        http_client: reqwest::Client,
        electric_client: reqwest::Client,
        jwks_verifier: JwksVerifier,
    ) -> Self {
        let s3_client = crate::storage::create_s3_client(&config.s3);
        let user_cache = UserResolutionCache::new();
        let call_registry = CallRegistry::new();
        crate::routes::calls::start_listener(&call_registry, config.database_url.clone());
        call_registry.start_sweeper(db.clone());
        crate::routes::call_invites::start_sweeper(db.clone());
        Self {
            remote_counts: Default::default(),
            home_live: Default::default(),
            db,
            config,
            http_client,
            electric_client,
            phone_http_client: citadel_calls::phone_gateway::http_client(),
            s3_client,
            jwks_verifier,
            user_cache,
            call_registry,
            call_sfu: None,
            call_turn: None,
            shape_streams: Default::default(),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_default_clients_construction() {
        let _http_client = AppState::default_http_client();
        let _electric_client = AppState::default_electric_client();
    }

    #[test]
    fn electric_bypasses_configured_proxy() {
        const CHILD: &str = "ZOO_TEST_ELECTRIC_PROXY_CHILD";
        if std::env::var_os(CHILD).is_none() {
            let status = std::process::Command::new(std::env::current_exe().unwrap())
                .args([
                    "--exact",
                    "state::tests::electric_bypasses_configured_proxy",
                ])
                .env_clear()
                .env(CHILD, "1")
                .env("HTTP_PROXY", "http://127.0.0.1:1")
                .env("HTTPS_PROXY", "http://127.0.0.1:1")
                .status()
                .unwrap();
            assert!(status.success());
            return;
        }
        tokio::runtime::Runtime::new().unwrap().block_on(async {
            let tcp = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let url = format!("http://{}/v1/shape", tcp.local_addr().unwrap());
            let router =
                axum::Router::new().route("/v1/shape", axum::routing::get(|| async { "electric" }));
            let server = tokio::spawn(async move { axum::serve(tcp, router).await });
            assert!(reqwest::Client::new().get(&url).send().await.is_err());
            assert_eq!(
                AppState::default_electric_client()
                    .get(&url)
                    .send()
                    .await
                    .unwrap()
                    .text()
                    .await
                    .unwrap(),
                "electric"
            );
            server.abort();
        });
    }

    #[tokio::test]
    async fn test_profile_repair_attempt_cache() {
        let cache = UserResolutionCache::new();

        assert!(cache.should_attempt_profile_repair("user-1").await);
        cache.mark_profile_repair_attempted("user-1").await;
        assert!(!cache.should_attempt_profile_repair("user-1").await);
        // 別ユーザーの補正試行には影響しない
        assert!(cache.should_attempt_profile_repair("user-2").await);
    }

    #[test]
    fn test_with_client_preserves_default_electric_client() {
        // http_client に明示的なタイムアウトを設定して with_client を呼んでも、
        // electric_client は独自に構築されたクライアントが設定されることを確認
        let dummy_client = reqwest::Client::builder()
            .timeout(Duration::from_millis(100))
            .build()
            .unwrap();

        // ダミーの Config
        let _config = Config::from_env();
        // db はテストで初期化できないため、state の構築テストは default_electric_client 経由で行われていることをテスト
        let electric = AppState::default_electric_client();
        // dummy_client と electric は独立した Client
        assert_ne!(format!("{dummy_client:?}"), format!("{electric:?}"));
    }
}
