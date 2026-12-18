use std::{env, fmt};

#[derive(Clone)]
pub struct OidcConfig {
    pub issuer: String,
    pub audience: String,
    pub jwks_url: Option<String>,
    /// E2EE の再認証（`X-Zoo-Reauth`）の ID トークンの `aud` として認めるクライアント ID の一覧
    /// （`OIDC_REAUTH_AUDIENCES`、カンマ区切り。Web、Android、TUI）。空なら再認証はすべて失敗する
    /// （起動は止めない。docs/e2ee.md の「クロス署名」）。
    pub reauth_audiences: Vec<String>,
}

impl fmt::Debug for OidcConfig {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("OidcConfig")
            .field("issuer", &self.issuer)
            .field("audience", &self.audience)
            .field("jwks_url", &self.jwks_url)
            .field("reauth_audiences", &self.reauth_audiences)
            .finish()
    }
}

/// 開発用の既定 CORS 許可オリジン
///
/// dev はフロント (`:5173`) からバックエンド (`:8000`) へのクロスオリジンになるため、
/// localhost / 127.0.0.1 の両表記を既定で許可する。本番は同一オリジン配信のため
/// 外部オリジンは不要で、`CORS_ALLOWED_ORIGINS` で明示的に上書きする。
pub(crate) const DEFAULT_CORS_ALLOWED_ORIGINS: &[&str] =
    &["http://localhost:5173", "http://127.0.0.1:5173"];

/// `CORS_ALLOWED_ORIGINS` (カンマ区切り) をパースする純粋関数
///
/// - 設定済みならカンマ区切りをパースする (空要素は無視、空文字なら空リスト)。
/// - 未設定なら dev 用の既定オリジンを返す。ただし `ENVIRONMENT=production` では
///   本番に dev オリジン (`localhost:5173` / `127.0.0.1:5173`) を残さないため
///   空リストを既定とする (本番は同一オリジン配信で外部オリジン不要)。
pub(crate) fn parse_cors_allowed_origins(raw: Option<&str>, environment: &str) -> Vec<String> {
    match raw {
        Some(value) => value
            .split(',')
            .map(str::trim)
            .filter(|origin| !origin.is_empty())
            .map(str::to_string)
            .collect(),
        None if environment == "production" => Vec::new(),
        None => DEFAULT_CORS_ALLOWED_ORIGINS
            .iter()
            .map(|origin| origin.to_string())
            .collect(),
    }
}

/// S3 公開エンドポイント環境変数（`S3_PUBLIC_ENDPOINT`）をパース・正規化する純粋関数
///
/// 未設定または空文字なら `None` を返す。
/// 指定されている場合は前後空白を除去し、末尾のスラッシュを削除して返す。
pub(crate) fn parse_public_endpoint(raw: Option<&str>) -> Option<String> {
    raw.map(str::trim)
        .filter(|v| !v.is_empty())
        .map(|v| v.trim_end_matches('/').to_string())
}

#[derive(Clone)]
pub struct S3Config {
    pub endpoint: String,
    pub bucket: String,
    pub region: String,
    pub access_key_id: String,
    pub secret_access_key: String,
    pub force_path_style: bool,
    pub home_image_legacy_writes_drained: bool,
    pub presigned_put_expiry_secs: u64,
    pub presigned_get_expiry_secs: u64,
    pub max_file_size: u64,
    pub public_endpoint: Option<String>,
}

impl fmt::Debug for S3Config {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("S3Config")
            .field("endpoint", &self.endpoint)
            .field("bucket", &self.bucket)
            .field("region", &self.region)
            .field("access_key_id", &"[REDACTED]")
            .field("secret_access_key", &"[REDACTED]")
            .field("force_path_style", &self.force_path_style)
            .field(
                "home_image_legacy_writes_drained",
                &self.home_image_legacy_writes_drained,
            )
            .field("presigned_put_expiry_secs", &self.presigned_put_expiry_secs)
            .field("presigned_get_expiry_secs", &self.presigned_get_expiry_secs)
            .field("max_file_size", &self.max_file_size)
            .field("public_endpoint", &self.public_endpoint)
            .finish()
    }
}

/// Slack 連携の設定 (#295 ZIP インポート)
#[derive(Clone)]
pub struct SlackConfig {
    /// 管理者がアップロードできるエクスポート ZIP の上限 (バイト)
    pub import_max_zip_size: u64,
    /// エクスポートに実体が含まれない添付ファイルを取得するためのトークン (`files:read`)
    pub import_bot_token: Option<String>,
    /// 添付ファイルの取得を許可する URL の接頭辞 (SSRF 対策。テストではモックに差し替える)
    pub files_base_url: String,
    /// ワークスペースで作った Slack アプリ (#291 アカウント連携)
    pub client_id: Option<String>,
    pub client_secret: Option<String>,
    /// 連携できる Slack ワークスペース。未設定なら制限しない。既存の連携にも適用する (`team_allowed`)
    pub team_id: Option<String>,
    /// Slack に登録するリダイレクト URL (バックエンドの `/api/slack/oauth/callback`)
    pub oauth_redirect_url: Option<String>,
    /// 連携後に戻るフロントエンドのオリジン。空なら同一オリジンの相対パスに戻す
    pub frontend_url: String,
    /// ユーザートークンの暗号化と state の署名に使う 32 バイトの鍵 (base64)
    pub token_encryption_key: Option<String>,
    /// Slack Web API の接頭辞 (テストではモックに差し替える)
    pub api_base_url: String,
    /// ZIP を展開のために一時保存するディレクトリ。読み取り専用のルートでは書き込める場所を指定する
    pub import_tmp_dir: std::path::PathBuf,
    /// Slack アプリの Signing Secret (#293 Events API の署名の検証)。未設定なら受信口は無効 (404)
    pub signing_secret: Option<String>,
    /// この Slack アプリの ID (`A…`)。任意。設定すると、このアプリが投稿したメッセージ (#294 のブリッジの投稿)
    /// を Slack から取り込まず (ループ防止)、別のアプリ宛てのイベントを無視する
    pub app_id: Option<String>,
}

impl Default for SlackConfig {
    fn default() -> Self {
        Self {
            import_max_zip_size: DEFAULT_SLACK_IMPORT_MAX_ZIP_SIZE,
            import_bot_token: None,
            files_base_url: DEFAULT_SLACK_FILES_BASE_URL.to_string(),
            client_id: None,
            client_secret: None,
            team_id: None,
            oauth_redirect_url: None,
            frontend_url: String::new(),
            token_encryption_key: None,
            api_base_url: DEFAULT_SLACK_API_BASE_URL.to_string(),
            import_tmp_dir: std::env::temp_dir(),
            signing_secret: None,
            app_id: None,
        }
    }
}

impl fmt::Debug for SlackConfig {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("SlackConfig")
            .field("import_max_zip_size", &self.import_max_zip_size)
            .field(
                "import_bot_token",
                &self.import_bot_token.as_ref().map(|_| "[REDACTED]"),
            )
            .field("files_base_url", &self.files_base_url)
            .field("client_id", &self.client_id)
            .field(
                "client_secret",
                &self.client_secret.as_ref().map(|_| "[REDACTED]"),
            )
            .field("team_id", &self.team_id)
            .field("oauth_redirect_url", &self.oauth_redirect_url)
            .field("frontend_url", &self.frontend_url)
            .field(
                "token_encryption_key",
                &self.token_encryption_key.as_ref().map(|_| "[REDACTED]"),
            )
            .field("api_base_url", &self.api_base_url)
            .field("import_tmp_dir", &self.import_tmp_dir)
            .field("app_id", &self.app_id)
            .field(
                "signing_secret",
                &self.signing_secret.as_ref().map(|_| "[REDACTED]"),
            )
            .finish()
    }
}

/// 単一 PUT で R2 / S3 にアップロードできる上限 (5 GiB)
pub(crate) const DEFAULT_SLACK_IMPORT_MAX_ZIP_SIZE: u64 = 5 * 1024 * 1024 * 1024;
pub(crate) const DEFAULT_SLACK_FILES_BASE_URL: &str = "https://files.slack.com/";
pub(crate) const DEFAULT_SLACK_API_BASE_URL: &str = "https://slack.com/api";

impl SlackConfig {
    /// 連携を使ってよい Slack ワークスペースか。`SLACK_TEAM_ID` が未設定なら制限しない。
    /// 連携したあとで設定を変えた場合も、既存の連携はこれで確かめる。
    pub fn team_allowed(&self, team: &str) -> bool {
        self.team_id.as_deref().is_none_or(|t| t == team)
    }

    /// アカウント連携に必要な設定がそろっているか
    pub fn oauth_enabled(&self) -> bool {
        self.client_id.is_some()
            && self.client_secret.is_some()
            && self.oauth_redirect_url.is_some()
            && self.encryption_key().is_some()
    }

    /// `SLACK_TOKEN_ENCRYPTION_KEY` を 32 バイトの鍵として読む
    pub fn encryption_key(&self) -> Option<[u8; 32]> {
        use base64::Engine;
        let raw = self.token_encryption_key.as_deref()?;
        base64::engine::general_purpose::STANDARD
            .decode(raw.trim())
            .ok()?
            .try_into()
            .ok()
    }

    /// Slack の Events API の受信口を使うか。Signing Secret があり、差分同期 (アカウント連携) も有効なとき
    pub fn events_enabled(&self) -> bool {
        self.signing_secret.is_some() && self.oauth_enabled()
    }

    /// `SLACK_API_BASE_URL` が正当な HTTP(S) URL であり、本番環境では HTTPS であることを検証する。
    pub fn validate_api_base_url(&self, environment: &str) -> Result<(), String> {
        let parsed = reqwest::Url::parse(&self.api_base_url)
            .map_err(|e| format!("SLACK_API_BASE_URL is not a valid URL: {e}"))?;
        if parsed.cannot_be_a_base() || parsed.query().is_some() || parsed.fragment().is_some() {
            return Err(
                "SLACK_API_BASE_URL must not include a query string or fragment".to_string(),
            );
        }
        match parsed.scheme() {
            "https" => Ok(()),
            "http" if environment != "production" => Ok(()),
            "http" => Err("SLACK_API_BASE_URL must use https in production".to_string()),
            scheme => Err(format!("SLACK_API_BASE_URL has invalid scheme: {scheme}")),
        }
    }

    fn validate(&self, environment: &str) -> Result<(), String> {
        self.validate_api_base_url(environment)?;
        // 受信口は、合図で差分同期を起こすだけ。連携の設定がないと同期が動かないので、設定ミスとして止める
        if self.signing_secret.is_some() && !self.oauth_enabled() {
            return Err(
                "SLACK_SIGNING_SECRET requires SLACK_CLIENT_ID, SLACK_CLIENT_SECRET, SLACK_OAUTH_REDIRECT_URL and a base64 32-byte SLACK_TOKEN_ENCRYPTION_KEY"
                    .to_string(),
            );
        }
        let any = self.client_id.is_some()
            || self.client_secret.is_some()
            || self.oauth_redirect_url.is_some()
            || self.token_encryption_key.is_some();
        if !any {
            return Ok(());
        }
        if !self.oauth_enabled() {
            return Err(
                "SLACK_CLIENT_ID, SLACK_CLIENT_SECRET, SLACK_OAUTH_REDIRECT_URL and a base64 32-byte SLACK_TOKEN_ENCRYPTION_KEY must be set together"
                    .to_string(),
            );
        }
        let redirect = self.oauth_redirect_url.as_deref().unwrap_or_default();
        let parsed = reqwest::Url::parse(redirect)
            .map_err(|e| format!("SLACK_OAUTH_REDIRECT_URL is not a valid URL: {e}"))?;
        if environment == "production" && parsed.scheme() != "https" {
            return Err("SLACK_OAUTH_REDIRECT_URL must use https in production".to_string());
        }
        Ok(())
    }

    fn from_env(worker: bool) -> Self {
        let import_max_zip_size = env::var("SLACK_IMPORT_MAX_ZIP_SIZE")
            .ok()
            .and_then(|v| v.parse().ok())
            .unwrap_or(DEFAULT_SLACK_IMPORT_MAX_ZIP_SIZE);
        let import_bot_token = env::var("SLACK_IMPORT_BOT_TOKEN")
            .ok()
            .filter(|v| !v.trim().is_empty());
        let files_base_url = env::var("SLACK_FILES_BASE_URL")
            .ok()
            .filter(|v| !v.trim().is_empty())
            .unwrap_or_else(|| DEFAULT_SLACK_FILES_BASE_URL.to_string());
        let optional = |name: &str| env::var(name).ok().filter(|v| !v.trim().is_empty());
        let import_tmp_dir = env::var("SLACK_IMPORT_TMP_DIR")
            .ok()
            .filter(|v| !v.trim().is_empty())
            .map(std::path::PathBuf::from)
            .unwrap_or_else(std::env::temp_dir);
        Self {
            import_max_zip_size,
            import_bot_token,
            files_base_url,
            client_id: (!worker).then(|| optional("SLACK_CLIENT_ID")).flatten(),
            client_secret: (!worker).then(|| optional("SLACK_CLIENT_SECRET")).flatten(),
            team_id: optional("SLACK_TEAM_ID"),
            oauth_redirect_url: (!worker)
                .then(|| optional("SLACK_OAUTH_REDIRECT_URL"))
                .flatten(),
            frontend_url: optional("SLACK_FRONTEND_URL")
                .map(|v| v.trim_end_matches('/').to_string())
                .unwrap_or_default(),
            token_encryption_key: optional("SLACK_TOKEN_ENCRYPTION_KEY"),
            api_base_url: optional("SLACK_API_BASE_URL")
                .map(|v| v.trim_end_matches('/').to_string())
                .unwrap_or_else(|| DEFAULT_SLACK_API_BASE_URL.to_string()),
            import_tmp_dir,
            signing_secret: (!worker)
                .then(|| optional("SLACK_SIGNING_SECRET"))
                .flatten()
                .map(|v| v.trim().to_string()),
            app_id: optional("SLACK_APP_ID").map(|v| v.trim().to_string()),
        }
    }
}

/// `WEBRTC_ICE_SERVERS_JSON` が未設定のときの STUN（Cloudflare。無料で、近くの拠点が答える）。
pub const DEFAULT_STUN_URL: &str = "stun:stun.cloudflare.com:3478";

const INVALID_WEB_ORIGIN: &str =
    "ZOO_WEB_BASE_URL must be an HTTPS origin without credentials, a path, a query, or a fragment";

fn parse_web_origin(raw: Option<&str>) -> Result<Option<String>, &'static str> {
    let Some(raw) = raw.map(str::trim).filter(|value| !value.is_empty()) else {
        return Ok(None);
    };
    let (scheme, authority) = raw.split_once("://").ok_or(INVALID_WEB_ORIGIN)?;
    if !scheme.eq_ignore_ascii_case("https")
        || authority.trim_end_matches('/').contains('/')
        || authority.contains('\\')
    {
        return Err(INVALID_WEB_ORIGIN);
    }
    let url = reqwest::Url::parse(raw).map_err(|_| INVALID_WEB_ORIGIN)?;
    (url.scheme() == "https"
        && url.has_host()
        && url.username().is_empty()
        && url.password().is_none()
        && url.path() == "/"
        && url.query().is_none()
        && url.fragment().is_none())
    .then(|| Some(url.origin().ascii_serialization()))
    .ok_or(INVALID_WEB_ORIGIN)
}

fn configured_web_origin() -> Option<String> {
    let result = match env::var("ZOO_WEB_BASE_URL") {
        Ok(value) => parse_web_origin(Some(&value)),
        Err(env::VarError::NotPresent) => Ok(None),
        Err(env::VarError::NotUnicode(_)) => Err(INVALID_WEB_ORIGIN),
    };
    match result {
        Ok(origin) => origin,
        Err(error) => {
            tracing::warn!("{error}; using the API origin for ZAP sharing");
            None
        }
    }
}

#[test]
fn zap_web_origin_requires_a_public_https_origin() {
    assert_eq!(
        parse_web_origin(Some("https://web.example.org:8443/"))
            .unwrap()
            .as_deref(),
        Some("https://web.example.org:8443")
    );
    for url in [
        "http://web.example.org",
        "https://user@web.example.org",
        "https://web.example.org/zap",
        "https://web.example.org/zap/..",
        "https://web.example.org\\zap\\..",
        "https://web.example.org/?next=other",
        "not a URL",
    ] {
        assert_eq!(
            parse_web_origin(Some(url)),
            Err(INVALID_WEB_ORIGIN),
            "{url}"
        );
    }
}

#[test]
fn zap_web_origin_may_be_unset_or_blank() {
    for raw in [None, Some(""), Some(" \t ")] {
        assert_eq!(parse_web_origin(raw), Ok(None));
    }
}

#[derive(Clone)]
pub struct Config {
    pub database_url: String,
    pub host: String,
    pub port: u16,
    pub electric_url: String,
    pub electric_secret: Option<String>,
    pub oidc: Option<OidcConfig>,
    pub dev_auth_enabled: bool,
    pub environment: String,
    pub cors_allowed_origins: Vec<String>,
    pub web_origin: Option<String>,
    pub webrtc_ice_servers_json: String,
    pub sip_encryption_key: Option<String>,
    pub phone_gateway: crate::phone_gateway::GatewayConfig,
    pub s3: S3Config,
    pub slack: SlackConfig,
    /// `encrypted: true` のチャンネルと DM の作成を受け付けるか（`E2EE_ENCRYPTED_CHANNELS_ENABLED`。既定は false）。
    /// false のあいだは 403 `E2EE_DISABLED`。#358 の拒否が入ってから true にする（docs/e2ee.md）。
    pub e2ee_encrypted_channels_enabled: bool,
    /// メッセージ翻訳サーバー（PLaMo 3 Translate を動かす llama.cpp server）の URL（`TRANSLATE_URL`）。
    /// 未設定なら翻訳 API（`POST /api/translate`）は 503 を返す。
    pub translate_url: Option<String>,
    /// 参加・退出・再Openの応答に載せる参加者一覧を、コミット後に読む時間の上限（ミリ秒）。超えたら、
    /// 一覧を省いて応答する（書き込みはコミット済み）。Web の POST の期限（10秒）より短くする。環境変数にはしない。
    pub thread_participants_read_timeout_ms: u64,
}

impl fmt::Debug for Config {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("Config")
            .field("host", &self.host)
            .field("port", &self.port)
            .field("electric_url", &self.electric_url)
            .field(
                "electric_secret",
                &self.electric_secret.as_ref().map(|_| "[REDACTED]"),
            )
            .field("database_url", &"[REDACTED]")
            .field("oidc", &self.oidc)
            .field("dev_auth_enabled", &self.dev_auth_enabled)
            .field("environment", &self.environment)
            .field("cors_allowed_origins", &self.cors_allowed_origins)
            .field("webrtc_ice_servers_json", &"[REDACTED]")
            .field(
                "sip_encryption_key",
                &self.sip_encryption_key.as_ref().map(|_| "[REDACTED]"),
            )
            .field("phone_gateway", &self.phone_gateway)
            .field("s3", &self.s3)
            .field("slack", &self.slack)
            .field(
                "e2ee_encrypted_channels_enabled",
                &self.e2ee_encrypted_channels_enabled,
            )
            .field("translate_url", &self.translate_url)
            .finish()
    }
}

fn non_empty(value: Option<&str>) -> Option<&str> {
    value.filter(|value| !value.is_empty())
}

/// OIDC 環境変数から `OidcConfig` を組み立てる純粋関数
///
/// 空文字は未設定として扱い、`OIDC_AUDIENCE` が空なら `OIDC_CLIENT_ID` に
/// フォールバックする。`OIDC_ISSUER` と audience の両方が揃わなければ `None`。
pub(crate) fn parse_oidc_config(
    issuer: Option<&str>,
    audience: Option<&str>,
    client_id: Option<&str>,
    jwks_url: Option<&str>,
) -> Option<OidcConfig> {
    let issuer = non_empty(issuer)?;
    let audience = non_empty(audience).or_else(|| non_empty(client_id))?;
    let jwks_url = non_empty(jwks_url).map(str::to_string);

    Some(OidcConfig {
        issuer: issuer.to_string(),
        audience: audience.to_string(),
        jwks_url,
        reauth_audiences: Vec::new(),
    })
}

/// `OIDC_REAUTH_AUDIENCES`（カンマ区切り）をパースする。空要素は無視する。
pub(crate) fn parse_reauth_audiences(value: Option<&str>) -> Vec<String> {
    value
        .unwrap_or_default()
        .split(',')
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .collect()
}

/// `DATABASE_URL`、なければ `POSTGRES_*` から接続 URL を組み立てる（dispatcher と共有）。
pub fn database_url_from_env() -> String {
    dotenvy::dotenv().ok();
    dotenvy::from_filename("../.env").ok();
    env::var("DATABASE_URL").unwrap_or_else(|_| {
        let user = env::var("POSTGRES_USER").unwrap_or_else(|_| "root".to_string());
        let password = env::var("POSTGRES_PASSWORD").unwrap_or_else(|_| "password".to_string());
        let host = env::var("POSTGRES_HOST").unwrap_or_else(|_| "localhost".to_string());
        let port = env::var("POSTGRES_PORT").unwrap_or_else(|_| "5432".to_string());
        let db = env::var("POSTGRES_DB").unwrap_or_else(|_| "zoo".to_string());
        format!("postgresql://{user}:{password}@{host}:{port}/{db}?sslmode=disable")
    })
}

/// `true` か `1` だけを有効とみなす（大文字と小文字は区別しない）。未設定や空、それ以外の値は無効。
pub fn parse_bool_flag(value: Option<&str>) -> bool {
    value.is_some_and(|v| {
        let v = v.trim();
        v.eq_ignore_ascii_case("true") || v == "1"
    })
}

impl S3Config {
    fn from_env() -> Self {
        let s3_endpoint =
            env::var("S3_ENDPOINT").unwrap_or_else(|_| "http://localhost:9000".to_string());
        let s3_bucket = env::var("S3_BUCKET").unwrap_or_else(|_| "zoo-attachments-dev".to_string());
        let s3_region = env::var("S3_REGION").unwrap_or_else(|_| "auto".to_string());
        let s3_access_key_id =
            env::var("S3_ACCESS_KEY_ID").unwrap_or_else(|_| "rustfsadmin".to_string());
        let s3_secret_access_key =
            env::var("S3_SECRET_ACCESS_KEY").unwrap_or_else(|_| "rustfsadmin".to_string());
        let s3_force_path_style = env::var("S3_FORCE_PATH_STYLE")
            .map(|v| v.to_lowercase() == "true" || v == "1")
            .unwrap_or(true);
        let presigned_put_expiry_secs = env::var("ATTACHMENT_PRESIGNED_PUT_EXPIRY_SECS")
            .ok()
            .and_then(|v| v.parse().ok())
            .unwrap_or(900);
        let presigned_get_expiry_secs = env::var("ATTACHMENT_PRESIGNED_GET_EXPIRY_SECS")
            .ok()
            .and_then(|v| v.parse().ok())
            .unwrap_or(300);
        let max_file_size = attachment_size_limit();
        let public_endpoint = parse_public_endpoint(env::var("S3_PUBLIC_ENDPOINT").ok().as_deref());

        Self {
            endpoint: s3_endpoint,
            bucket: s3_bucket,
            region: s3_region,
            access_key_id: s3_access_key_id,
            secret_access_key: s3_secret_access_key,
            force_path_style: s3_force_path_style,
            home_image_legacy_writes_drained: parse_bool_flag(
                env::var("HOME_IMAGE_LEGACY_WRITES_DRAINED").ok().as_deref(),
            ),
            presigned_put_expiry_secs,
            presigned_get_expiry_secs,
            max_file_size,
            public_endpoint,
        }
    }
    fn validate(&self, environment: &str) -> Result<(), String> {
        const MAX_PRESIGNED_EXPIRY_SECS: u64 = 604_800; // AWS SigV4 上限 (7 日)
        if !(1..=MAX_PRESIGNED_EXPIRY_SECS).contains(&self.presigned_put_expiry_secs) {
            return Err(format!(
                "ATTACHMENT_PRESIGNED_PUT_EXPIRY_SECS must be between 1 and {MAX_PRESIGNED_EXPIRY_SECS} seconds, got {}",
                self.presigned_put_expiry_secs
            ));
        }
        if !(1..=MAX_PRESIGNED_EXPIRY_SECS).contains(&self.presigned_get_expiry_secs) {
            return Err(format!(
                "ATTACHMENT_PRESIGNED_GET_EXPIRY_SECS must be between 1 and {MAX_PRESIGNED_EXPIRY_SECS} seconds, got {}",
                self.presigned_get_expiry_secs
            ));
        }

        if let Some(ref public_endpoint) = self.public_endpoint {
            let parsed = reqwest::Url::parse(public_endpoint)
                .map_err(|e| format!("S3_PUBLIC_ENDPOINT is not a valid URL: {e}"))?;
            if parsed.scheme() != "http" && parsed.scheme() != "https" {
                return Err("S3_PUBLIC_ENDPOINT scheme must be http or https".to_string());
            }
            if environment == "production" && parsed.scheme() != "https" {
                return Err("S3_PUBLIC_ENDPOINT must use https in production".to_string());
            }
            if parsed.host_str().is_none() {
                return Err("S3_PUBLIC_ENDPOINT must have a host".to_string());
            }
            if !parsed.username().is_empty() || parsed.password().is_some() {
                return Err("S3_PUBLIC_ENDPOINT must not contain userinfo".to_string());
            }
            if parsed.query().is_some() {
                return Err("S3_PUBLIC_ENDPOINT must not contain query parameters".to_string());
            }
            if parsed.fragment().is_some() {
                return Err("S3_PUBLIC_ENDPOINT must not contain a fragment".to_string());
            }
            if !self.force_path_style {
                return Err(
                    "S3_PUBLIC_ENDPOINT requires S3_FORCE_PATH_STYLE=true (path-style URLs)"
                        .to_string(),
                );
            }
        }

        if environment == "production" {
            // 本番環境における S3 / Cloudflare R2 設定の検証
            if self.endpoint.is_empty()
                || self.endpoint == "http://localhost:9000"
                || self.endpoint == "http://127.0.0.1:9000"
            {
                return Err(
                    "S3_ENDPOINT must be explicitly set to a production storage endpoint (e.g. Cloudflare R2) when ENVIRONMENT is 'production'"
                        .to_string(),
                );
            }
            if self.bucket.is_empty() || self.bucket == "zoo-attachments-dev" {
                return Err(
                    "S3_BUCKET must be explicitly set to a production bucket name when ENVIRONMENT is 'production'"
                        .to_string(),
                );
            }
            if self.access_key_id.is_empty() || self.access_key_id == "rustfsadmin" {
                return Err(
                    "S3_ACCESS_KEY_ID must be set and cannot use the development default 'rustfsadmin' when ENVIRONMENT is 'production'"
                        .to_string(),
                );
            }
            if self.secret_access_key.is_empty() || self.secret_access_key == "rustfsadmin" {
                return Err(
                    "S3_SECRET_ACCESS_KEY must be set and cannot use the development default 'rustfsadmin' when ENVIRONMENT is 'production'"
                        .to_string(),
                );
            }
        }
        Ok(())
    }
}

pub struct SlackWorkerConfig {
    pub database_url: String,
    pub s3: S3Config,
    pub slack: SlackConfig,
    pub dev_auth_enabled: bool,
}

pub struct SlackBackfillConfig {
    pub storage_scope: String,
    pub slack: SlackConfig,
    pub max_file_size: u64,
    pub environment: String,
}
impl SlackBackfillConfig {
    pub fn from_env() -> Self {
        Self {
            storage_scope: crate::slack::local::storage_scope(&S3Config::from_env()),
            slack: SlackConfig::from_env(true),
            max_file_size: attachment_size_limit(),
            environment: env::var("ENVIRONMENT").unwrap_or_else(|_| "development".into()),
        }
    }
}
fn attachment_size_limit() -> u64 {
    env::var("ATTACHMENT_MAX_FILE_SIZE")
        .ok()
        .and_then(|v| v.parse().ok())
        .unwrap_or(52428800)
}
impl SlackWorkerConfig {
    pub fn from_env() -> Result<Self, String> {
        let database_url = database_url_from_env();
        let environment = env::var("ENVIRONMENT").unwrap_or_else(|_| "development".into());
        let s3 = S3Config::from_env();
        s3.validate(&environment)?;
        let slack = SlackConfig::from_env(true);
        slack.validate_api_base_url(&environment)?;
        if slack.token_encryption_key.is_some() && slack.encryption_key().is_none() {
            return Err("SLACK_TOKEN_ENCRYPTION_KEY must be a base64 32-byte key".into());
        }
        let dev_auth_enabled = crate::auth::is_dev_auth_enabled_pure(
            env::var("DEV_AUTH_ENABLED").ok().as_deref(),
            Some(&environment),
            cfg!(test),
        );
        Ok(Self {
            database_url,
            s3,
            slack,
            dev_auth_enabled,
        })
    }
}

impl Config {
    pub fn from_env() -> Self {
        // .env または親ディレクトリの .env を読み込む
        dotenvy::dotenv().ok();
        dotenvy::from_filename("../.env").ok();

        let database_url = database_url_from_env();

        let host = env::var("HOST").unwrap_or_else(|_| "0.0.0.0".to_string());
        let port = env::var("PORT")
            .ok()
            .and_then(|p| p.parse().ok())
            .unwrap_or(8000);

        let electric_url = env::var("ELECTRIC_URL").unwrap_or_else(|_| {
            let host = env::var("ELECTRIC_HOST").unwrap_or_else(|_| "127.0.0.1".to_string());
            let port = env::var("ELECTRIC_PORT").unwrap_or_else(|_| "3000".to_string());
            format!("http://{host}:{port}")
        });

        let electric_secret = env::var("ELECTRIC_SECRET").ok().filter(|s| !s.is_empty());

        let oidc = parse_oidc_config(
            env::var("OIDC_ISSUER").ok().as_deref(),
            env::var("OIDC_AUDIENCE").ok().as_deref(),
            env::var("OIDC_CLIENT_ID").ok().as_deref(),
            env::var("OIDC_JWKS_URL").ok().as_deref(),
        )
        .map(|mut oidc| {
            oidc.reauth_audiences =
                parse_reauth_audiences(env::var("OIDC_REAUTH_AUDIENCES").ok().as_deref());
            if oidc.reauth_audiences.is_empty() {
                tracing::warn!(
                    "OIDC_REAUTH_AUDIENCES is not set; E2EE operations that need re-authentication will be rejected"
                );
            }
            oidc
        });

        let environment = env::var("ENVIRONMENT").unwrap_or_else(|_| "development".to_string());

        let cors_allowed_origins = parse_cors_allowed_origins(
            env::var("CORS_ALLOWED_ORIGINS").ok().as_deref(),
            &environment,
        );

        let dev_auth_env = env::var("DEV_AUTH_ENABLED").ok();
        #[cfg(test)]
        let is_test_build = true;
        #[cfg(not(test))]
        let is_test_build = false;

        let dev_auth_enabled = crate::auth::is_dev_auth_enabled_pure(
            dev_auth_env.as_deref(),
            Some(&environment),
            is_test_build,
        );

        let webrtc_ice_servers_json = env::var("WEBRTC_ICE_SERVERS_JSON")
            .ok()
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| format!(r#"[{{"urls":["{DEFAULT_STUN_URL}"]}}]"#));

        let s3 = S3Config::from_env();
        Self {
            database_url,
            host,
            port,
            electric_url,
            electric_secret,
            oidc,
            dev_auth_enabled,
            environment,
            cors_allowed_origins,
            web_origin: configured_web_origin(),
            webrtc_ice_servers_json,
            sip_encryption_key: env::var("SIP_ENCRYPTION_KEY")
                .ok()
                .filter(|s| !s.trim().is_empty()),
            phone_gateway: crate::phone_gateway::GatewayConfig::from_env(),
            s3,
            slack: SlackConfig::from_env(false),
            e2ee_encrypted_channels_enabled: parse_bool_flag(
                env::var("E2EE_ENCRYPTED_CHANNELS_ENABLED").ok().as_deref(),
            ),
            translate_url: env::var("TRANSLATE_URL")
                .ok()
                .map(|v| v.trim().to_string())
                .filter(|v| !v.is_empty()),
            thread_participants_read_timeout_ms:
                crate::routes::threads::THREAD_PARTICIPANTS_READ_TIMEOUT_MS,
        }
    }

    /// 設定値の整合性検証 (本番環境での OIDC 設定必須化および S3/R2 設定必須化など)
    pub fn validate(&self) -> Result<(), String> {
        crate::routes::sip::parse_key(self.sip_encryption_key.as_deref())?;
        self.phone_gateway.validate()?;
        if let Some(url) = &self.translate_url {
            crate::translate::validate_url(url)?;
        }
        if self.phone_gateway.enabled() && self.sip_encryption_key.is_none() {
            return Err("SIP_ENCRYPTION_KEY is required with SIP_GATEWAY_URL".into());
        }
        if self.environment == "production" && self.oidc.is_none() {
            return Err(
                "OIDC configuration (OIDC_ISSUER and OIDC_AUDIENCE) is required when ENVIRONMENT is 'production'".into(),
            );
        }

        self.s3.validate(&self.environment)?;
        if self.slack.import_max_zip_size == 0
            || self.slack.import_max_zip_size > DEFAULT_SLACK_IMPORT_MAX_ZIP_SIZE
        {
            return Err(format!(
                "SLACK_IMPORT_MAX_ZIP_SIZE must be between 1 and {DEFAULT_SLACK_IMPORT_MAX_ZIP_SIZE} bytes"
            ));
        }
        self.slack.validate(&self.environment)?;

        // WebRTC ICE サーバー設定の JSON 検証
        let parsed: serde_json::Value = serde_json::from_str(&self.webrtc_ice_servers_json)
            .map_err(|e| format!("Invalid JSON in WEBRTC_ICE_SERVERS_JSON: {e}"))?;
        let servers = parsed.as_array().ok_or_else(|| {
            "WEBRTC_ICE_SERVERS_JSON must be a JSON array of ICE servers".to_string()
        })?;

        for (i, server) in servers.iter().enumerate() {
            let obj = server.as_object().ok_or_else(|| {
                format!("WEBRTC_ICE_SERVERS_JSON element at index {i} must be an object")
            })?;

            let urls_val = obj.get("urls").ok_or_else(|| {
                format!("WEBRTC_ICE_SERVERS_JSON element at index {i} must have a 'urls' field")
            })?;

            let mut urls = Vec::new();
            if let Some(s) = urls_val.as_str() {
                urls.push(s);
            } else if let Some(arr) = urls_val.as_array() {
                if arr.is_empty() {
                    return Err(format!(
                        "WEBRTC_ICE_SERVERS_JSON element at index {i} 'urls' array cannot be empty"
                    ));
                }
                for (j, item) in arr.iter().enumerate() {
                    let s = item.as_str().ok_or_else(|| {
                        format!(
                            "WEBRTC_ICE_SERVERS_JSON element at index {i} 'urls' array item at index {j} must be a string"
                        )
                    })?;
                    urls.push(s);
                }
            } else {
                return Err(format!(
                    "WEBRTC_ICE_SERVERS_JSON element at index {i} 'urls' must be a string or array of strings"
                ));
            }

            for url in urls {
                let trimmed = url.trim();
                let lower = trimmed.to_ascii_lowercase();
                if !(lower.starts_with("stun:")
                    || lower.starts_with("stuns:")
                    || lower.starts_with("turn:")
                    || lower.starts_with("turns:"))
                {
                    return Err(format!(
                        "Invalid ICE server URL '{url}' at index {i}: scheme must be stun, stuns, turn, or turns"
                    ));
                }
            }

            if let Some(username) = obj.get("username")
                && !username.is_string()
            {
                return Err(format!(
                    "WEBRTC_ICE_SERVERS_JSON element at index {i} 'username' must be a string"
                ));
            }

            if let Some(credential) = obj.get("credential")
                && !credential.is_string()
            {
                return Err(format!(
                    "WEBRTC_ICE_SERVERS_JSON element at index {i} 'credential' must be a string"
                ));
            }
        }

        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_parse_bool_flag() {
        assert!(!parse_bool_flag(None));
        assert!(!parse_bool_flag(Some("")));
        assert!(!parse_bool_flag(Some("false")));
        assert!(!parse_bool_flag(Some("yes")));
        assert!(parse_bool_flag(Some("true")));
        assert!(parse_bool_flag(Some(" TRUE ")));
        assert!(parse_bool_flag(Some("1")));
    }

    #[test]
    fn slack_team_allowed_applies_only_when_set() {
        let mut slack = SlackConfig::default();
        assert!(slack.team_allowed("T1"));
        slack.team_id = Some("T1".into());
        assert!(slack.team_allowed("T1"));
        assert!(!slack.team_allowed("T2"));
    }

    #[test]
    fn slack_signing_secret_requires_the_oauth_settings() {
        let mut slack = SlackConfig::default();
        assert!(!slack.events_enabled());
        assert!(slack.validate("production").is_ok());
        slack.signing_secret = Some("s3cr3t-value".into());
        assert!(slack.validate("production").is_err());
        assert!(!slack.events_enabled());
        slack.client_id = Some("id".into());
        slack.client_secret = Some("secret".into());
        slack.oauth_redirect_url = Some("https://zoo.example/api/slack/oauth/callback".into());
        slack.token_encryption_key = Some("AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=".into());
        assert!(slack.validate("production").is_ok());
        assert!(slack.events_enabled());
        assert!(!format!("{slack:?}").contains("s3cr3t-value"));
    }

    fn dummy_s3_config() -> S3Config {
        S3Config {
            endpoint: "https://example.r2.cloudflarestorage.com".to_string(),
            bucket: "zoo-attachments-prod".to_string(),
            region: "auto".to_string(),
            access_key_id: "prod_key_id".to_string(),
            secret_access_key: "super_secret_s3_key".to_string(),
            force_path_style: false,
            home_image_legacy_writes_drained: false,
            presigned_put_expiry_secs: 900,
            presigned_get_expiry_secs: 300,
            max_file_size: 52428800,
            public_endpoint: None,
        }
    }

    #[test]
    fn test_config_debug_redacts_database_url() {
        let config = Config {
            database_url: "postgresql://user:super_secret_password@localhost:5432/zoo".to_string(),
            host: "127.0.0.1".to_string(),
            port: 8080,
            electric_url: "http://127.0.0.1:3000".to_string(),
            electric_secret: Some("secret123".to_string()),
            oidc: Some(OidcConfig {
                issuer: "https://idp.example.com".to_string(),
                audience: "zoo-client".to_string(),
                jwks_url: Some("https://idp.example.com/jwks".to_string()),
                reauth_audiences: Vec::new(),
            }),
            dev_auth_enabled: false,
            environment: "production".to_string(),
            cors_allowed_origins: vec!["https://zoo.example.com".to_string()],
            web_origin: None,
            webrtc_ice_servers_json: r#"[{"urls":["stun:stun.l.google.com:19302"]}]"#.to_string(),
            sip_encryption_key: None,
            phone_gateway: Default::default(),
            s3: dummy_s3_config(),
            slack: SlackConfig::default(),
            e2ee_encrypted_channels_enabled: false,
            translate_url: None,
            thread_participants_read_timeout_ms:
                crate::routes::threads::THREAD_PARTICIPANTS_READ_TIMEOUT_MS,
        };
        let debug_str = format!("{config:?}");
        assert!(!debug_str.contains("super_secret_password"));
        assert!(!debug_str.contains("secret123"));
        assert!(!debug_str.contains("super_secret_s3_key"));
        assert!(!debug_str.contains("prod_key_id"));
        assert!(!debug_str.contains("user:"));
        assert!(!debug_str.contains("stun:stun.l.google.com:19302"));
        assert!(debug_str.contains("[REDACTED]"));
        assert!(debug_str.contains("8080"));
        assert!(debug_str.contains("https://idp.example.com"));
    }

    #[test]
    fn test_config_validate_ice_servers() {
        let base_config = Config {
            database_url: "test".to_string(),
            host: "127.0.0.1".to_string(),
            port: 8080,
            electric_url: "test".to_string(),
            electric_secret: None,
            oidc: None,
            dev_auth_enabled: false,
            environment: "development".to_string(),
            cors_allowed_origins: vec![],
            web_origin: None,
            webrtc_ice_servers_json: r#"[{"urls":["stun:stun.l.google.com:19302"]}]"#.to_string(),
            sip_encryption_key: None,
            phone_gateway: Default::default(),
            s3: dummy_s3_config(),
            slack: SlackConfig::default(),
            e2ee_encrypted_channels_enabled: false,
            translate_url: None,
            thread_participants_read_timeout_ms:
                crate::routes::threads::THREAD_PARTICIPANTS_READ_TIMEOUT_MS,
        };

        // 有効な JSON 配列
        assert!(base_config.validate().is_ok());

        // 不正な JSON
        let invalid_json = Config {
            webrtc_ice_servers_json: "not valid json".to_string(),
            sip_encryption_key: None,
            phone_gateway: Default::default(),
            ..base_config.clone()
        };
        assert!(invalid_json.validate().is_err());

        // 配列でない JSON
        let not_array = Config {
            webrtc_ice_servers_json: r#"{"urls":["stun:stun.l.google.com:19302"]}"#.to_string(),
            sip_encryption_key: None,
            phone_gateway: Default::default(),
            ..base_config
        };
        assert!(not_array.validate().is_err());
    }

    #[test]
    fn test_config_validate_in_production() {
        // 本番環境で OIDC 設定なしはエラー
        let prod_no_oidc = Config {
            database_url: "test".to_string(),
            host: "127.0.0.1".to_string(),
            port: 8080,
            electric_url: "test".to_string(),
            electric_secret: None,
            oidc: None,
            dev_auth_enabled: false,
            environment: "production".to_string(),
            cors_allowed_origins: vec![],
            web_origin: None,
            webrtc_ice_servers_json: r#"[{"urls":["stun:stun.l.google.com:19302"]}]"#.to_string(),
            sip_encryption_key: None,
            phone_gateway: Default::default(),
            s3: dummy_s3_config(),
            slack: SlackConfig::default(),
            e2ee_encrypted_channels_enabled: false,
            translate_url: None,
            thread_participants_read_timeout_ms:
                crate::routes::threads::THREAD_PARTICIPANTS_READ_TIMEOUT_MS,
        };
        let mut missing = prod_no_oidc.clone();
        missing.s3.endpoint = "http://localhost:9000".into();
        assert!(
            missing
                .validate()
                .unwrap_err()
                .contains("OIDC configuration")
        );

        // 開発環境なら OIDC 設定なしでも OK
        let dev_no_oidc = Config {
            environment: "development".to_string(),
            ..prod_no_oidc.clone()
        };
        assert!(dev_no_oidc.validate().is_ok());

        // 本番環境でも OIDC 設定があれば OK
        let prod_with_oidc = Config {
            oidc: Some(OidcConfig {
                issuer: "https://idp.example.com".to_string(),
                audience: "zoo-client".to_string(),
                jwks_url: None,
                reauth_audiences: Vec::new(),
            }),
            ..prod_no_oidc
        };
        assert!(prod_with_oidc.validate().is_ok());
    }

    #[test]
    fn test_parse_reauth_audiences_splits_and_trims() {
        assert!(parse_reauth_audiences(None).is_empty());
        assert!(parse_reauth_audiences(Some(" , ")).is_empty());
        assert_eq!(
            parse_reauth_audiences(Some("web, android ,tui,")),
            vec!["web", "android", "tui"]
        );
    }

    #[test]
    fn test_parse_oidc_config_requires_issuer_and_audience() {
        assert!(parse_oidc_config(None, Some("zoo-client"), None, None).is_none());
        assert!(parse_oidc_config(Some("https://idp.example.com"), None, None, None).is_none());

        let oidc = parse_oidc_config(
            Some("https://idp.example.com"),
            Some("zoo-client"),
            None,
            Some("https://idp.example.com/jwks"),
        )
        .expect("issuer and audience should produce OIDC config");
        assert_eq!(oidc.issuer, "https://idp.example.com");
        assert_eq!(oidc.audience, "zoo-client");
        assert_eq!(
            oidc.jwks_url.as_deref(),
            Some("https://idp.example.com/jwks")
        );
    }

    #[test]
    fn test_parse_oidc_config_treats_empty_values_as_unset() {
        // 空文字は設定済みとして扱わない。
        assert!(parse_oidc_config(Some(""), Some("zoo-client"), None, None).is_none());
        assert!(parse_oidc_config(Some("https://idp.example.com"), Some(""), None, None).is_none());
        assert!(
            parse_oidc_config(Some(""), Some(""), Some(""), Some("")).is_none(),
            "all-empty OIDC variables must be treated as unset"
        );

        // 空の audience は client_id にフォールバックする。
        let oidc = parse_oidc_config(
            Some("https://idp.example.com"),
            Some(""),
            Some("zoo-client"),
            Some(""),
        )
        .expect("client_id should be used when audience is empty");
        assert_eq!(oidc.audience, "zoo-client");
        assert_eq!(oidc.jwks_url, None, "empty jwks_url must be unset");
    }

    #[test]
    fn test_production_validate_rejects_empty_oidc_values() {
        // compose が空文字を渡しても from_env と同じ組み立て結果になり、本番では起動できない。
        let mut config = Config {
            database_url: "test".to_string(),
            host: "127.0.0.1".to_string(),
            port: 8080,
            electric_url: "test".to_string(),
            electric_secret: None,
            oidc: parse_oidc_config(Some(""), Some(""), Some(""), Some("")),
            dev_auth_enabled: false,
            environment: "production".to_string(),
            cors_allowed_origins: vec![],
            web_origin: None,
            webrtc_ice_servers_json: r#"[{"urls":["stun:stun.l.google.com:19302"]}]"#.to_string(),
            sip_encryption_key: None,
            phone_gateway: Default::default(),
            s3: dummy_s3_config(),
            slack: SlackConfig::default(),
            e2ee_encrypted_channels_enabled: false,
            translate_url: None,
            thread_participants_read_timeout_ms:
                crate::routes::threads::THREAD_PARTICIPANTS_READ_TIMEOUT_MS,
        };
        config.s3.endpoint.clear();
        assert!(
            config
                .validate()
                .unwrap_err()
                .contains("OIDC configuration")
        );
    }

    #[test]
    fn test_production_validate_rejects_default_or_missing_s3_config() {
        let valid_oidc = parse_oidc_config(
            Some("https://idp.example.com"),
            Some("zoo-client"),
            None,
            Some("https://idp.example.com/jwks"),
        );

        // 1. 正常な本番設定 (OIDC あり、本番 R2 設定あり)
        let mut config = Config {
            database_url: "test".to_string(),
            host: "127.0.0.1".to_string(),
            port: 8080,
            electric_url: "test".to_string(),
            electric_secret: None,
            oidc: valid_oidc.clone(),
            dev_auth_enabled: false,
            environment: "production".to_string(),
            cors_allowed_origins: vec![],
            web_origin: None,
            webrtc_ice_servers_json: "[]".to_string(),
            sip_encryption_key: None,
            phone_gateway: Default::default(),
            s3: dummy_s3_config(),
            slack: SlackConfig::default(),
            e2ee_encrypted_channels_enabled: false,
            translate_url: None,
            thread_participants_read_timeout_ms:
                crate::routes::threads::THREAD_PARTICIPANTS_READ_TIMEOUT_MS,
        };
        assert!(config.validate().is_ok());

        // 2. 開発用 localhost endpoint のまま
        config.s3.endpoint = "http://localhost:9000".to_string();
        assert!(config.validate().is_err());

        // 3. 開発用バケット名のまま
        config.s3 = dummy_s3_config();
        config.s3.bucket = "zoo-attachments-dev".to_string();
        assert!(config.validate().is_err());

        // 4. 開発用デフォルトクレデンシャル (rustfsadmin) のまま
        config.s3 = dummy_s3_config();
        config.s3.access_key_id = "rustfsadmin".to_string();
        assert!(config.validate().is_err());

        config.s3 = dummy_s3_config();
        config.s3.secret_access_key = "rustfsadmin".to_string();
        assert!(config.validate().is_err());
    }

    #[test]
    fn test_validate_presigned_expiry_bounds() {
        let mut config = Config {
            database_url: "test".to_string(),
            host: "127.0.0.1".to_string(),
            port: 8080,
            electric_url: "test".to_string(),
            electric_secret: None,
            oidc: None,
            dev_auth_enabled: true,
            environment: "development".to_string(),
            cors_allowed_origins: vec![],
            web_origin: None,
            webrtc_ice_servers_json: "[]".to_string(),
            sip_encryption_key: None,
            phone_gateway: Default::default(),
            s3: dummy_s3_config(),
            slack: SlackConfig::default(),
            e2ee_encrypted_channels_enabled: false,
            translate_url: None,
            thread_participants_read_timeout_ms:
                crate::routes::threads::THREAD_PARTICIPANTS_READ_TIMEOUT_MS,
        };

        // 境界値 OK (1 秒、604,800 秒 = 7 日)
        config.s3.presigned_put_expiry_secs = 1;
        config.s3.presigned_get_expiry_secs = 604_800;
        assert!(config.validate().is_ok());

        config.s3.presigned_put_expiry_secs = 604_800;
        config.s3.presigned_get_expiry_secs = 1;
        assert!(config.validate().is_ok());

        // 範囲外 NG (0 秒、604,801 秒)
        config.s3.presigned_put_expiry_secs = 0;
        config.s3.presigned_get_expiry_secs = 300;
        assert!(config.validate().is_err());

        config.s3.presigned_put_expiry_secs = 604_801;
        config.s3.presigned_get_expiry_secs = 300;
        assert!(config.validate().is_err());

        config.s3.presigned_put_expiry_secs = 900;
        config.s3.presigned_get_expiry_secs = 0;
        assert!(config.validate().is_err());

        config.s3.presigned_put_expiry_secs = 900;
        config.s3.presigned_get_expiry_secs = 604_801;
        assert!(config.validate().is_err());
    }

    #[test]
    fn test_parse_cors_allowed_origins_defaults_to_dev() {
        // development で未設定なら dev オリジンを含む
        let origins = parse_cors_allowed_origins(None, "development");
        assert!(origins.contains(&"http://localhost:5173".to_string()));
        assert!(origins.contains(&"http://127.0.0.1:5173".to_string()));
        assert_eq!(origins.len(), DEFAULT_CORS_ALLOWED_ORIGINS.len());
    }

    #[test]
    fn test_webrtc_ice_servers_validation() {
        let create_config = |json: &str| Config {
            database_url: "test".to_string(),
            host: "127.0.0.1".to_string(),
            port: 8080,
            electric_url: "test".to_string(),
            electric_secret: None,
            oidc: None,
            dev_auth_enabled: true,
            environment: "development".to_string(),
            cors_allowed_origins: vec![],
            web_origin: None,
            webrtc_ice_servers_json: json.to_string(),
            sip_encryption_key: None,
            phone_gateway: Default::default(),
            s3: dummy_s3_config(),
            slack: SlackConfig::default(),
            e2ee_encrypted_channels_enabled: false,
            translate_url: None,
            thread_participants_read_timeout_ms:
                crate::routes::threads::THREAD_PARTICIPANTS_READ_TIMEOUT_MS,
        };

        // 正常系: 有効な STUN / TURN
        assert!(
            create_config(r#"[{"urls":"stun:stun.l.google.com:19302"}]"#)
                .validate()
                .is_ok()
        );
        assert!(
            create_config(
                r#"[{"urls":["stun:stun1.example.com", "turns:turn.example.com:5349"], "username":"user", "credential":"pwd"}]"#
            )
            .validate()
            .is_ok()
        );

        // 異常系: 配列でない
        assert!(
            create_config(r#"{"urls":"stun:example.com"}"#)
                .validate()
                .is_err()
        );
        // 異常系: オブジェクトでない
        assert!(create_config(r#"["stun:example.com"]"#).validate().is_err());
        // 異常系: urls がない
        assert!(create_config(r#"[{"username":"foo"}]"#).validate().is_err());
        // 異常系: urls が空配列
        assert!(create_config(r#"[{"urls":[]}]"#).validate().is_err());
        // 異常系: スキームが不正
        assert!(
            create_config(r#"[{"urls":"http://example.com"}]"#)
                .validate()
                .is_err()
        );
        // 異常系: username が文字列でない
        assert!(
            create_config(r#"[{"urls":"stun:example.com", "username": 123}]"#)
                .validate()
                .is_err()
        );
    }

    #[test]
    fn test_parse_cors_allowed_origins_defaults_empty_in_production() {
        // 本番で未設定なら dev オリジンを残さない (空リスト)
        assert!(parse_cors_allowed_origins(None, "production").is_empty());
    }

    #[test]
    fn test_parse_cors_allowed_origins_from_env() {
        // 設定済みなら環境に関わらずパースされる (本番でも明示オリジンは許可)
        let origins = parse_cors_allowed_origins(
            Some("https://zoo.example.com, https://app.example.com "),
            "production",
        );
        assert_eq!(
            origins,
            vec![
                "https://zoo.example.com".to_string(),
                "https://app.example.com".to_string(),
            ]
        );

        // カンマ区切り・前後空白を除去
        let origins = parse_cors_allowed_origins(
            Some("https://zoo.example.com, https://app.example.com "),
            "development",
        );
        assert_eq!(
            origins,
            vec![
                "https://zoo.example.com".to_string(),
                "https://app.example.com".to_string(),
            ]
        );

        // 空要素は無視
        let origins =
            parse_cors_allowed_origins(Some("https://zoo.example.com,, ,"), "development");
        assert_eq!(origins, vec!["https://zoo.example.com".to_string()]);

        // 空文字はクロスオリジン無効 (空リスト)
        assert!(parse_cors_allowed_origins(Some(""), "development").is_empty());
        assert!(parse_cors_allowed_origins(Some(""), "production").is_empty());
    }

    #[test]
    fn test_webrtc_ice_servers_default_and_debug() {
        let config = Config {
            database_url: "test".to_string(),
            host: "127.0.0.1".to_string(),
            port: 8080,
            electric_url: "test".to_string(),
            electric_secret: None,
            oidc: None,
            dev_auth_enabled: false,
            environment: "development".to_string(),
            cors_allowed_origins: vec![],
            web_origin: None,
            webrtc_ice_servers_json: r#"[{"urls":["stun:stun.l.google.com:19302"]}]"#.to_string(),
            sip_encryption_key: None,
            phone_gateway: Default::default(),
            s3: dummy_s3_config(),
            slack: SlackConfig::default(),
            e2ee_encrypted_channels_enabled: false,
            translate_url: None,
            thread_participants_read_timeout_ms:
                crate::routes::threads::THREAD_PARTICIPANTS_READ_TIMEOUT_MS,
        };
        let debug_str = format!("{config:?}");
        assert!(!debug_str.contains("stun:stun.l.google.com:19302"));
        assert!(debug_str.contains("[REDACTED]"));
    }

    #[test]
    fn test_parse_public_endpoint() {
        assert_eq!(parse_public_endpoint(None), None);
        assert_eq!(parse_public_endpoint(Some("")), None);
        assert_eq!(parse_public_endpoint(Some("   ")), None);

        // トリムおよび末尾スラッシュの除去
        assert_eq!(
            parse_public_endpoint(Some("https://attachments.zliusercontent.com")),
            Some("https://attachments.zliusercontent.com".to_string())
        );
        assert_eq!(
            parse_public_endpoint(Some("  https://attachments.zliusercontent.com/  ")),
            Some("https://attachments.zliusercontent.com".to_string())
        );
        assert_eq!(
            parse_public_endpoint(Some("https://attachments.zliusercontent.com///")),
            Some("https://attachments.zliusercontent.com".to_string())
        );
    }

    #[test]
    fn test_validate_public_endpoint() {
        let valid_oidc = Some(OidcConfig {
            issuer: "https://idm.example.com".to_string(),
            audience: "zoo_client".to_string(),
            jwks_url: None,
            reauth_audiences: Vec::new(),
        });

        let mut config = Config {
            database_url: "test".to_string(),
            host: "127.0.0.1".to_string(),
            port: 8080,
            electric_url: "test".to_string(),
            electric_secret: None,
            oidc: valid_oidc.clone(),
            dev_auth_enabled: false,
            environment: "development".to_string(),
            cors_allowed_origins: vec![],
            web_origin: None,
            webrtc_ice_servers_json: r#"[{"urls":["stun:stun.l.google.com:19302"]}]"#.to_string(),
            sip_encryption_key: None,
            phone_gateway: Default::default(),
            s3: dummy_s3_config(),
            slack: SlackConfig::default(),
            e2ee_encrypted_channels_enabled: false,
            translate_url: None,
            thread_participants_read_timeout_ms:
                crate::routes::threads::THREAD_PARTICIPANTS_READ_TIMEOUT_MS,
        };

        // None は OK
        config.s3.public_endpoint = None;
        assert!(config.validate().is_ok());

        // public_endpoint がある場合は force_path_style = true が必須
        config.s3.public_endpoint = Some("https://attachments.zliusercontent.com".to_string());
        config.s3.force_path_style = false;
        assert!(config.validate().is_err());

        config.s3.force_path_style = true;
        assert!(config.validate().is_ok());

        // dev では http / https 両方 OK
        config.s3.public_endpoint = Some("http://localhost:8787".to_string());
        assert!(config.validate().is_ok());

        config.s3.public_endpoint = Some("https://attachments.zliusercontent.com".to_string());
        assert!(config.validate().is_ok());

        // 不正な URL
        config.s3.public_endpoint = Some("not-a-url".to_string());
        assert!(config.validate().is_err());

        // 不正なスキーム (ftp://)
        config.s3.public_endpoint = Some("ftp://example.com".to_string());
        assert!(config.validate().is_err());

        // userinfo (ユーザー名・パスワード) の混入拒否
        config.s3.public_endpoint =
            Some("https://user:pass@attachments.zliusercontent.com".to_string());
        assert!(config.validate().is_err());

        // クエリパラメータの混入拒否
        config.s3.public_endpoint =
            Some("https://attachments.zliusercontent.com?foo=bar".to_string());
        assert!(config.validate().is_err());

        // フラグメントの混入拒否
        config.s3.public_endpoint =
            Some("https://attachments.zliusercontent.com#section".to_string());
        assert!(config.validate().is_err());

        // 本番環境 (production)
        config.environment = "production".to_string();
        config.s3.public_endpoint = Some("https://attachments.zliusercontent.com".to_string());
        assert!(config.validate().is_ok());

        // 本番環境での http は拒否
        config.s3.public_endpoint = Some("http://attachments.zliusercontent.com".to_string());
        assert!(config.validate().is_err());
    }

    #[test]
    fn test_validate_slack_api_base_url() {
        let mut config = Config {
            database_url: "test".to_string(),
            host: "127.0.0.1".to_string(),
            port: 8080,
            electric_url: "test".to_string(),
            electric_secret: None,
            oidc: Some(OidcConfig {
                issuer: "https://idm.example.com".to_string(),
                audience: "zoo_client".to_string(),
                jwks_url: None,
                reauth_audiences: Vec::new(),
            }),
            dev_auth_enabled: false,
            environment: "development".to_string(),
            cors_allowed_origins: vec![],
            web_origin: None,
            webrtc_ice_servers_json: r#"[{"urls":["stun:stun.l.google.com:19302"]}]"#.to_string(),
            sip_encryption_key: None,
            phone_gateway: Default::default(),
            s3: dummy_s3_config(),
            slack: SlackConfig::default(),
            e2ee_encrypted_channels_enabled: false,
            translate_url: None,
            thread_participants_read_timeout_ms:
                crate::routes::threads::THREAD_PARTICIPANTS_READ_TIMEOUT_MS,
        };

        config.slack.api_base_url = "http://127.0.0.1:8787".to_string();
        assert!(config.validate().is_ok());

        // 本番環境では OAuth 未設定でも HTTP の SLACK_API_BASE_URL を拒否する
        config.environment = "production".to_string();
        let err = config.validate().unwrap_err();
        assert!(
            err.contains("SLACK_API_BASE_URL"),
            "unexpected error: {err}"
        );

        config.slack.api_base_url = "https://slack.com/api".to_string();
        assert!(config.validate().is_ok());

        for bad in ["https://slack.com/api#ops", "https://slack.com/api?foo=bar"] {
            config.slack.api_base_url = bad.to_string();
            assert!(
                config.slack.validate_api_base_url("production").is_err(),
                "expected invalid SLACK_API_BASE_URL: {bad}"
            );
        }
    }
}
