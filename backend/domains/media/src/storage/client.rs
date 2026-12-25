use aws_credential_types::Credentials;
use aws_sdk_s3::Client;
use aws_sdk_s3::config::Region;

use aws_smithy_http_client::{Builder, Connector, proxy::ProxyConfig, tls};
use std::sync::OnceLock;

static HTTPS_PROXY: OnceLock<ProxyConfig> = OnceLock::new();

/// Match the backend's reqwest clients while preserving S3 endpoint/SigV4 identity.
pub fn configure_https_proxy() -> anyhow::Result<()> {
    let proxy = match std::env::var("HTTPS_PROXY") {
        Err(std::env::VarError::NotPresent) => std::env::var("https_proxy"),
        other => other,
    };
    let url = match proxy {
        Ok(url) => url,
        Err(std::env::VarError::NotPresent) => return Ok(()),
        Err(error) => return Err(error.into()),
    };
    let Some(url) = normalize_proxy_url(&url) else {
        return Ok(());
    };
    let parsed =
        reqwest::Url::parse(url.as_ref()).map_err(|_| anyhow::anyhow!("invalid HTTPS_PROXY"))?;
    anyhow::ensure!(
        matches!(parsed.scheme(), "http" | "https")
            && parsed.host_str().is_some()
            && parsed.path() == "/"
            && parsed.query().is_none()
            && parsed.fragment().is_none(),
        "HTTPS_PROXY requires an HTTP(S) proxy origin"
    );
    let mut config =
        ProxyConfig::https(url.into_owned()).map_err(|_| anyhow::anyhow!("invalid HTTPS_PROXY"))?;
    if let Ok(bypass) = std::env::var("NO_PROXY").or_else(|_| std::env::var("no_proxy")) {
        config = config.no_proxy(bypass);
    }
    HTTPS_PROXY
        .set(config)
        .map_err(|_| anyhow::anyhow!("S3 HTTPS proxy already configured"))
}

fn normalize_proxy_url(value: &str) -> Option<std::borrow::Cow<'_, str>> {
    let value = value.trim();
    if value.is_empty() {
        None
    } else if value.contains("://") {
        Some(value.into())
    } else {
        Some(format!("http://{value}").into())
    }
}

pub struct ClientConfig<'a> {
    pub endpoint: &'a str,
    pub region: &'a str,
    pub access_key_id: &'a str,
    pub secret_access_key: &'a str,
    pub force_path_style: bool,
}

/// S3Config から S3 クライアントを初期化する
pub fn create_s3_client(config: ClientConfig<'_>) -> Client {
    create_s3_client_with_proxy(config, HTTPS_PROXY.get())
}

fn create_s3_client_with_proxy(config: ClientConfig<'_>, proxy: Option<&ProxyConfig>) -> Client {
    let credentials = Credentials::new(
        config.access_key_id,
        config.secret_access_key,
        None,
        None,
        "static",
    );
    let region = Region::new(config.region.to_owned());
    let mut s3_config = aws_sdk_s3::config::Builder::new()
        .behavior_version(aws_sdk_s3::config::BehaviorVersion::latest())
        .credentials_provider(credentials)
        .region(region)
        .endpoint_url(config.endpoint)
        .force_path_style(config.force_path_style);
    if let Some(proxy) = proxy.cloned() {
        let http = Builder::new().build_with_connector_fn(move |settings, _| {
            Connector::builder()
                .proxy_config(proxy.clone())
                .connector_settings(settings.cloned().unwrap_or_default())
                .tls_provider(tls::Provider::Rustls(
                    tls::rustls_provider::CryptoMode::Ring,
                ))
                .build()
        });
        s3_config = s3_config.http_client(http);
    }
    Client::from_conf(s3_config.build())
}

/// 指定した S3 バケットが存在しない場合に作成する (主に開発・テスト用)
pub async fn ensure_bucket_exists(client: &Client, bucket: &str) {
    if client.head_bucket().bucket(bucket).send().await.is_err() {
        let _ = client.create_bucket().bucket(bucket).send().await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{
        io::{BufRead, BufReader, Write},
        net::TcpListener,
        time::Duration,
    };

    #[test]
    fn https_proxy_accepts_empty_and_schemeless_configuration() {
        assert_eq!(normalize_proxy_url(" "), None);
        assert_eq!(
            normalize_proxy_url("proxy:8080").as_deref(),
            Some("http://proxy:8080")
        );
        assert_eq!(
            normalize_proxy_url("https://proxy:8443").as_deref(),
            Some("https://proxy:8443")
        );
    }

    #[tokio::test]
    async fn s3_uses_connect_without_replacing_the_storage_origin() -> anyhow::Result<()> {
        let listener = TcpListener::bind("127.0.0.1:0")?;
        let config = ProxyConfig::https(format!("http://{}", listener.local_addr()?))?;
        let proxy = std::thread::spawn(move || {
            let (mut connection, _) = listener.accept().unwrap();
            connection
                .set_read_timeout(Some(Duration::from_secs(5)))
                .unwrap();
            let mut reader = BufReader::new(&mut connection);
            let mut line = String::new();
            reader.read_line(&mut line).unwrap();
            assert_eq!(line.trim_end(), "CONNECT storage.example:443 HTTP/1.1");
            loop {
                line.clear();
                if reader.read_line(&mut line).unwrap() == 0 || line == "\r\n" {
                    break;
                }
            }
            connection
                .write_all(b"HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n")
                .unwrap();
        });
        let client = create_s3_client_with_proxy(
            ClientConfig {
                endpoint: "https://storage.example",
                region: "auto",
                access_key_id: "test",
                secret_access_key: "test",
                force_path_style: true,
            },
            Some(&config),
        );
        let result = tokio::time::timeout(
            Duration::from_secs(5),
            client
                .head_bucket()
                .bucket("example")
                .customize()
                .config_override(
                    aws_sdk_s3::config::Builder::new()
                        .retry_config(aws_sdk_s3::config::retry::RetryConfig::disabled()),
                )
                .send(),
        )
        .await?;
        assert!(result.is_err());
        proxy.join().unwrap();
        Ok(())
    }
}
