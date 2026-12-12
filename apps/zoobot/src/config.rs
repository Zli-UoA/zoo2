//! 環境変数の読み取り。
//!
//! 必須の Secret を後から足しても起動できなくならないよう、接続の設定（`ZOO_URL`・`DATABASE_URL`・
//! `ZOOBOT_TOKEN_ENCRYPTION_KEY`）が 1 つも無ければ、ヘルスとメトリクスだけで動く（Zoo には接続しない）。
//! 一部だけあるときは、設定の誤りとして起動時にエラーにする。bootstrap の資格情報（2 つ）も同じ。

use std::collections::HashMap;
use std::net::SocketAddr;
use std::time::Duration;
use thiserror::Error;

pub const ZOO_URL: &str = "ZOO_URL";
pub const DATABASE_URL: &str = "DATABASE_URL";
pub const TOKEN_ENCRYPTION_KEY: &str = "ZOOBOT_TOKEN_ENCRYPTION_KEY";
pub const BOOTSTRAP_ACCESS_TOKEN: &str = "ZOOBOT_BOOTSTRAP_ACCESS_TOKEN";
pub const BOOTSTRAP_REFRESH_TOKEN: &str = "ZOOBOT_BOOTSTRAP_REFRESH_TOKEN";
pub const HTTP_ADDR: &str = "ZOOBOT_HTTP_ADDR";
pub const SHUTDOWN_GRACE_SECONDS: &str = "ZOOBOT_SHUTDOWN_GRACE_SECONDS";
pub const CREDENTIAL_CHECK_SECONDS: &str = "ZOOBOT_CREDENTIAL_CHECK_SECONDS";
pub const LOG_FORMAT: &str = "LOG_FORMAT";
pub const DEFAULT_TIME_ZONE: &str = "ZOOBOT_DEFAULT_TIME_ZONE";
pub const PUBLIC_URL: &str = "ZOOBOT_PUBLIC_URL";

const DEFAULT_HTTP_ADDR: &str = "0.0.0.0:8080";
const DEFAULT_SHUTDOWN_GRACE: Duration = Duration::from_secs(20);
const DEFAULT_UNSAVED_RETRY: Duration = Duration::from_secs(30);
/// 資格情報の確認（`GET /auth`）の間隔。アクセストークンは 1 時間なので、確認のついでに更新され、
/// 更新トークン（30 日）も入れ替わり続ける。
const DEFAULT_CREDENTIAL_CHECK: Duration = Duration::from_secs(600);

#[derive(Debug, Error, PartialEq, Eq)]
pub enum ConfigError {
    #[error(
        "{TOKEN_ENCRYPTION_KEY}, {ZOO_URL} and {DATABASE_URL} must be set together (missing: {0})"
    )]
    Partial(String),
    #[error(
        "{BOOTSTRAP_ACCESS_TOKEN} and {BOOTSTRAP_REFRESH_TOKEN} must be set together (missing: {0})"
    )]
    PartialBootstrap(&'static str),
    #[error(
        "{BOOTSTRAP_ACCESS_TOKEN} and {BOOTSTRAP_REFRESH_TOKEN} require {ZOO_URL}, {DATABASE_URL} and {TOKEN_ENCRYPTION_KEY}"
    )]
    BootstrapWithoutConnection,
    #[error("{TOKEN_ENCRYPTION_KEY} must be a base64-encoded 32-byte key")]
    InvalidKey,
    #[error("{ZOO_URL} must be an http(s) origin")]
    InvalidZooUrl,
    #[error("{0} is invalid")]
    Invalid(&'static str),
}

/// bootstrap の資格情報（管理者が「トークンを発行」で作り、Secret に入れたもの）。
#[derive(Clone, PartialEq, Eq)]
pub struct Bootstrap {
    pub access_token: String,
    pub refresh_token: String,
}

impl std::fmt::Debug for Bootstrap {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("Bootstrap(<redacted>)")
    }
}

/// Zoo への接続の設定。
#[derive(Clone, PartialEq, Eq)]
pub struct Connection {
    pub zoo_url: String,
    pub database_url: String,
    pub encryption_key: [u8; 32],
    pub bootstrap: Option<Bootstrap>,
}

impl std::fmt::Debug for Connection {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Connection")
            .field("zoo_url", &self.zoo_url)
            .field("bootstrap", &self.bootstrap.is_some())
            .finish_non_exhaustive()
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Config {
    /// `None` なら Zoo に接続しない（ヘルスとメトリクスだけ）。
    pub connection: Option<Connection>,
    pub http_addr: SocketAddr,
    pub shutdown_grace: Duration,
    pub credential_check: Duration,
    /// Zoo で更新したが DB に保存できなかった資格情報の、保存をやり直す間隔（環境変数では変えない。
    /// テストで短くする）。
    pub unsaved_retry: Duration,
    pub json_logs: bool,
    /// クライアントからタイムゾーンが届かないときに使う IANA 名（既定 `Asia/Tokyo`）。
    pub default_time_zone: String,
    /// Zoo の公開 URL（リマインダーのメッセージへのリンクを絶対 URL にする）。無ければ相対パス。
    pub public_url: Option<String>,
}

impl Config {
    pub fn from_env() -> Result<Self, ConfigError> {
        Self::from_map(&std::env::vars().collect())
    }

    /// 空の値は未設定とみなす（Kubernetes で空の Secret のキーを渡したときも未設定と同じ扱い）。
    pub fn from_map(env: &HashMap<String, String>) -> Result<Self, ConfigError> {
        let get = |name: &str| {
            env.get(name)
                .map(|value| value.trim())
                .filter(|value| !value.is_empty())
                .map(str::to_owned)
        };
        let zoo_url = get(ZOO_URL);
        let database_url = get(DATABASE_URL);
        let key = get(TOKEN_ENCRYPTION_KEY);
        let access = get(BOOTSTRAP_ACCESS_TOKEN);
        let refresh = get(BOOTSTRAP_REFRESH_TOKEN);

        let bootstrap = match (access, refresh) {
            (Some(access_token), Some(refresh_token)) => Some(Bootstrap {
                access_token,
                refresh_token,
            }),
            (None, None) => None,
            (Some(_), None) => return Err(ConfigError::PartialBootstrap(BOOTSTRAP_REFRESH_TOKEN)),
            (None, Some(_)) => return Err(ConfigError::PartialBootstrap(BOOTSTRAP_ACCESS_TOKEN)),
        };

        let connection = match (zoo_url, database_url, key) {
            (None, None, None) => {
                if bootstrap.is_some() {
                    return Err(ConfigError::BootstrapWithoutConnection);
                }
                None
            }
            (Some(zoo_url), Some(database_url), Some(key)) => Some(Connection {
                zoo_url: parse_zoo_url(&zoo_url)?,
                database_url,
                encryption_key: parse_key(&key)?,
                bootstrap,
            }),
            (zoo_url, database_url, key) => {
                let missing: Vec<_> = [
                    (zoo_url.is_none(), ZOO_URL),
                    (database_url.is_none(), DATABASE_URL),
                    (key.is_none(), TOKEN_ENCRYPTION_KEY),
                ]
                .into_iter()
                .filter_map(|(missing, name)| missing.then_some(name))
                .collect();
                return Err(ConfigError::Partial(missing.join(", ")));
            }
        };

        let http_addr = get(HTTP_ADDR)
            .unwrap_or_else(|| DEFAULT_HTTP_ADDR.to_owned())
            .parse()
            .map_err(|_| ConfigError::Invalid(HTTP_ADDR))?;
        let seconds = |name: &'static str, default: Duration| -> Result<Duration, ConfigError> {
            match get(name) {
                None => Ok(default),
                Some(value) => value
                    .parse::<u64>()
                    .ok()
                    .filter(|seconds| *seconds > 0)
                    .map(Duration::from_secs)
                    .ok_or(ConfigError::Invalid(name)),
            }
        };
        let default_time_zone =
            get(DEFAULT_TIME_ZONE).unwrap_or_else(|| crate::schedule::DEFAULT_TIME_ZONE.to_owned());
        if jiff::tz::TimeZone::get(&default_time_zone).is_err() {
            return Err(ConfigError::Invalid(DEFAULT_TIME_ZONE));
        }
        let public_url = match get(PUBLIC_URL) {
            Some(url) => Some(parse_public_url(&url)?),
            None => None,
        };
        Ok(Self {
            connection,
            http_addr,
            shutdown_grace: seconds(SHUTDOWN_GRACE_SECONDS, DEFAULT_SHUTDOWN_GRACE)?,
            credential_check: seconds(CREDENTIAL_CHECK_SECONDS, DEFAULT_CREDENTIAL_CHECK)?,
            unsaved_retry: DEFAULT_UNSAVED_RETRY,
            json_logs: get(LOG_FORMAT).is_some_and(|format| format.eq_ignore_ascii_case("json")),
            default_time_zone,
            public_url,
        })
    }
}

fn parse_key(raw: &str) -> Result<[u8; 32], ConfigError> {
    use base64::Engine;
    base64::engine::general_purpose::STANDARD
        .decode(raw)
        .ok()
        .and_then(|bytes| bytes.try_into().ok())
        .ok_or(ConfigError::InvalidKey)
}

fn parse_public_url(raw: &str) -> Result<String, ConfigError> {
    let trimmed = raw.trim_end_matches('/');
    let valid = trimmed.starts_with("https://") || trimmed.starts_with("http://");
    if valid && !trimmed.contains(['?', '#', ' ']) {
        Ok(trimmed.to_owned())
    } else {
        Err(ConfigError::Invalid(PUBLIC_URL))
    }
}

fn parse_zoo_url(raw: &str) -> Result<String, ConfigError> {
    let trimmed = raw.trim_end_matches('/');
    let valid = (trimmed.starts_with("http://") || trimmed.starts_with("https://"))
        && !trimmed.contains(['?', '#']);
    if valid {
        Ok(trimmed.to_owned())
    } else {
        Err(ConfigError::InvalidZooUrl)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const KEY: &str = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=";

    fn env(pairs: &[(&str, &str)]) -> HashMap<String, String> {
        pairs
            .iter()
            .map(|(k, v)| ((*k).to_owned(), (*v).to_owned()))
            .collect()
    }

    fn connected() -> Vec<(&'static str, &'static str)> {
        vec![
            (ZOO_URL, "https://zoo.example/"),
            (DATABASE_URL, "postgres://zoobot@db/zoobot"),
            (TOKEN_ENCRYPTION_KEY, KEY),
        ]
    }

    #[test]
    fn starts_without_a_connection_when_nothing_is_set() {
        let config = Config::from_map(&env(&[])).unwrap();
        assert_eq!(config.connection, None);
        assert_eq!(config.http_addr, "0.0.0.0:8080".parse().unwrap());
        assert_eq!(config.shutdown_grace, Duration::from_secs(20));
        assert!(!config.json_logs);
    }

    #[test]
    fn empty_values_count_as_unset() {
        let config = Config::from_map(&env(&[
            (ZOO_URL, ""),
            (DATABASE_URL, " "),
            (BOOTSTRAP_ACCESS_TOKEN, ""),
        ]))
        .unwrap();
        assert_eq!(config.connection, None);
    }

    #[test]
    fn rejects_a_partial_connection() {
        let error = Config::from_map(&env(&[(ZOO_URL, "https://zoo.example")])).unwrap_err();
        assert_eq!(
            error,
            ConfigError::Partial(format!("{DATABASE_URL}, {TOKEN_ENCRYPTION_KEY}"))
        );
    }

    #[test]
    fn rejects_a_partial_bootstrap_and_a_bootstrap_without_a_connection() {
        let mut pairs = connected();
        pairs.push((BOOTSTRAP_ACCESS_TOKEN, "zoo_at_x"));
        assert_eq!(
            Config::from_map(&env(&pairs)).unwrap_err(),
            ConfigError::PartialBootstrap(BOOTSTRAP_REFRESH_TOKEN)
        );
        assert_eq!(
            Config::from_map(&env(&[
                (BOOTSTRAP_ACCESS_TOKEN, "zoo_at_x"),
                (BOOTSTRAP_REFRESH_TOKEN, "zoo_rt_x"),
            ]))
            .unwrap_err(),
            ConfigError::BootstrapWithoutConnection
        );
    }

    #[test]
    fn reads_a_full_connection() {
        let mut pairs = connected();
        pairs.extend([
            (BOOTSTRAP_ACCESS_TOKEN, "zoo_at_x"),
            (BOOTSTRAP_REFRESH_TOKEN, "zoo_rt_x"),
            (HTTP_ADDR, "127.0.0.1:9000"),
            (LOG_FORMAT, "json"),
        ]);
        let config = Config::from_map(&env(&pairs)).unwrap();
        let connection = config.connection.unwrap();
        assert_eq!(connection.zoo_url, "https://zoo.example");
        assert_eq!(connection.encryption_key, [0; 32]);
        assert_eq!(connection.bootstrap.unwrap().refresh_token, "zoo_rt_x");
        assert_eq!(config.http_addr, "127.0.0.1:9000".parse().unwrap());
        assert!(config.json_logs);
    }

    #[test]
    fn rejects_invalid_values_without_echoing_secrets() {
        let mut pairs = connected();
        pairs[2] = (TOKEN_ENCRYPTION_KEY, "c2hvcnQ=");
        let error = Config::from_map(&env(&pairs)).unwrap_err();
        assert_eq!(error, ConfigError::InvalidKey);
        assert!(!error.to_string().contains("c2hvcnQ"));

        let mut pairs = connected();
        pairs[0] = (ZOO_URL, "zoo.example");
        assert_eq!(
            Config::from_map(&env(&pairs)).unwrap_err(),
            ConfigError::InvalidZooUrl
        );

        let mut pairs = connected();
        pairs.push((SHUTDOWN_GRACE_SECONDS, "0"));
        assert_eq!(
            Config::from_map(&env(&pairs)).unwrap_err(),
            ConfigError::Invalid(SHUTDOWN_GRACE_SECONDS)
        );
    }

    #[test]
    fn reads_the_reminder_settings() {
        let config = Config::from_map(&env(&[])).unwrap();
        assert_eq!(config.default_time_zone, "Asia/Tokyo");
        assert_eq!(config.public_url, None);
        let config = Config::from_map(&env(&[
            (DEFAULT_TIME_ZONE, "America/New_York"),
            (PUBLIC_URL, "https://zoo.example/"),
        ]))
        .unwrap();
        assert_eq!(config.default_time_zone, "America/New_York");
        assert_eq!(config.public_url.as_deref(), Some("https://zoo.example"));
        assert_eq!(
            Config::from_map(&env(&[(DEFAULT_TIME_ZONE, "Mars/Base")])).unwrap_err(),
            ConfigError::Invalid(DEFAULT_TIME_ZONE)
        );
        assert_eq!(
            Config::from_map(&env(&[(PUBLIC_URL, "zoo.example")])).unwrap_err(),
            ConfigError::Invalid(PUBLIC_URL)
        );
    }

    #[test]
    fn debug_output_masks_secrets() {
        let mut pairs = connected();
        pairs.extend([
            (BOOTSTRAP_ACCESS_TOKEN, "zoo_at_secret"),
            (BOOTSTRAP_REFRESH_TOKEN, "zoo_rt_secret"),
        ]);
        let config = Config::from_map(&env(&pairs)).unwrap();
        let debug = format!("{config:?}");
        assert!(!debug.contains("secret"));
        assert!(!debug.contains("postgres://"));
    }
}
