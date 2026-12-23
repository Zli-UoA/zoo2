use std::fmt;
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

    pub fn validate(&self, environment: &str) -> Result<(), String> {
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
}

#[derive(Clone)]
pub struct S3Config {
    pub endpoint: String,
    pub public_endpoint: Option<String>,
    pub bucket: String,
    pub region: String,
    pub force_path_style: bool,
    pub presigned_put_expiry_secs: u64,
    pub max_file_size: u64,
}

pub struct SlackBackfillConfig {
    pub storage_scope: String,
    pub slack: SlackConfig,
    pub max_file_size: u64,
    pub environment: String,
}
