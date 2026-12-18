use crate::models::{
    Attachment, Channel, ChannelNote, ChannelUser, ChannelWebhook, Message, MessageReaction,
    Notification, Role, User, UserIdentity, UserRole,
};

mod worker;
pub use worker::init_worker_db;

pub async fn init_db(database_url: &str) -> Result<toasty::Db, toasty::Error> {
    init_db_with_pool(database_url, configured_max_pool_size()).await
}

/// 配送プールの1接続を起動時にサンプリングする。計測の失敗で配送を止めない。
async fn log_worker_work_mem(db: &mut toasty::Db, worker: &'static str) {
    use toasty::stmt::Value;

    let query = toasty::sql::query("SELECT pg_catalog.current_setting('work_mem')").exec(db);
    if let Ok(Ok(rows)) = tokio::time::timeout(std::time::Duration::from_secs(1), query).await
        && let Some(Value::Record(row)) = rows.first()
        && let [Value::String(work_mem)] = row.fields.as_slice()
    {
        tracing::info!(worker, %work_mem, "Delivery pool work_mem");
    } else {
        tracing::warn!(worker, "Could not read delivery pool work_mem");
    }
}

/// 環境変数 `DB_MAX_POOL_SIZE` から決めた接続プールの上限。
///
/// 競合テストは `init_db_with_pool` にこの値以上を渡し、環境の設定で
/// 同時接続が足りなくならないようにする。
pub fn configured_max_pool_size() -> usize {
    max_pool_size(std::env::var("DB_MAX_POOL_SIZE").ok())
}

/// Create a pool with an explicit size. Integration tests use this when they
/// hold one connection with a blocked transaction while concurrent API requests
/// need their own: the environment's `DB_MAX_POOL_SIZE` must not decide whether
/// the test can run.
pub async fn init_db_with_pool(
    database_url: &str,
    pool_size: usize,
) -> Result<toasty::Db, toasty::Error> {
    tracing::info!("Connecting to PostgreSQL via Toasty ORM...");

    let db = db_builder(pool_size).connect(database_url).await?;

    tracing::info!("Successfully connected to PostgreSQL database");
    Ok(db)
}

fn db_builder(pool_size: usize) -> toasty::db::Builder {
    let mut builder = toasty::Db::builder();
    builder.models(toasty::models!(
        User,
        UserIdentity,
        Channel,
        ChannelWebhook,
        ChannelNote,
        Message,
        MessageReaction,
        Notification,
        crate::models::PushSubscription,
        crate::models::ApnsSubscription,
        crate::models::ApnsRevocation,
        ChannelUser,
        Role,
        UserRole,
        Attachment
    ));
    builder.max_pool_size(pool_size.max(1));
    builder
}

/// DB 接続プールの上限の既定値。
///
/// ドライバの既定は「論理 CPU 数 × 2」で、CPU の limit が無い Pod ではノードの CPU 数で決まる。
/// CPU の多いノードでは、必要以上の接続を開いたままにして DB のメモリを圧迫する。
/// 接続数は DB 側の大きさで決まるべき値なので、固定にする。
pub const DEFAULT_MAX_POOL_SIZE: usize = 10;

/// `DB_MAX_POOL_SIZE` の値からプールの上限を決める。未設定・空なら既定値、不正な値は警告を出して既定値。
fn max_pool_size(value: Option<String>) -> usize {
    match value.map(|v| v.trim().to_owned()) {
        Some(v) if !v.is_empty() => match v.parse::<usize>() {
            Ok(n) if n > 0 => n,
            // 書き間違いを黙って既定値にしない。
            _ => {
                tracing::warn!(
                    value = v,
                    default = DEFAULT_MAX_POOL_SIZE,
                    "Invalid DB_MAX_POOL_SIZE; using the default"
                );
                DEFAULT_MAX_POOL_SIZE
            }
        },
        _ => DEFAULT_MAX_POOL_SIZE,
    }
}

/// 同一トランザクション内で pg_current_xact_id()::xid::text を実行し、txid を取得する
pub async fn get_current_txid(
    tx: &mut toasty::Transaction<'_>,
) -> Result<String, crate::error::AppError> {
    let rows = toasty::sql::query("SELECT pg_current_xact_id()::xid::text AS txid")
        .exec(tx)
        .await
        .map_err(crate::error::AppError::from)?;

    for row in rows {
        if let toasty::stmt::Value::Record(rec) = row
            && let Some(toasty::stmt::Value::String(txid)) = rec.fields.into_iter().next()
        {
            return Ok(txid);
        }
    }

    Err(crate::error::AppError::Internal(anyhow::anyhow!(
        "Failed to retrieve txid from transaction"
    )))
}

#[derive(Debug)]
struct NoCertificateVerification(std::sync::Arc<rustls::crypto::CryptoProvider>);

impl rustls::client::danger::ServerCertVerifier for NoCertificateVerification {
    fn verify_server_cert(
        &self,
        _end_entity: &rustls::pki_types::CertificateDer<'_>,
        _intermediates: &[rustls::pki_types::CertificateDer<'_>],
        _server_name: &rustls::pki_types::ServerName<'_>,
        _ocsp_response: &[u8],
        _now: rustls::pki_types::UnixTime,
    ) -> Result<rustls::client::danger::ServerCertVerified, rustls::Error> {
        Ok(rustls::client::danger::ServerCertVerified::assertion())
    }

    fn verify_tls12_signature(
        &self,
        message: &[u8],
        cert: &rustls::pki_types::CertificateDer<'_>,
        dss: &rustls::DigitallySignedStruct,
    ) -> Result<rustls::client::danger::HandshakeSignatureValid, rustls::Error> {
        rustls::crypto::verify_tls12_signature(
            message,
            cert,
            dss,
            &self.0.signature_verification_algorithms,
        )
    }

    fn verify_tls13_signature(
        &self,
        message: &[u8],
        cert: &rustls::pki_types::CertificateDer<'_>,
        dss: &rustls::DigitallySignedStruct,
    ) -> Result<rustls::client::danger::HandshakeSignatureValid, rustls::Error> {
        rustls::crypto::verify_tls13_signature(
            message,
            cert,
            dss,
            &self.0.signature_verification_algorithms,
        )
    }

    fn supported_verify_schemes(&self) -> Vec<rustls::SignatureScheme> {
        self.0.signature_verification_algorithms.supported_schemes()
    }
}

fn make_rustls_connect() -> Result<tokio_postgres_rustls::MakeRustlsConnect, anyhow::Error> {
    let provider = match rustls::crypto::CryptoProvider::get_default() {
        Some(p) => p.clone(),
        None => {
            let provider = rustls::crypto::ring::default_provider();
            let _ = provider.install_default();
            rustls::crypto::CryptoProvider::get_default()
                .expect("ring crypto provider installed")
                .clone()
        }
    };

    let client_config = rustls::ClientConfig::builder_with_provider(provider.clone())
        .with_safe_default_protocol_versions()
        .map_err(|e| anyhow::anyhow!("Failed to build TLS client config: {e}"))?
        .dangerous()
        .with_custom_certificate_verifier(std::sync::Arc::new(NoCertificateVerification(provider)))
        .with_no_client_auth();

    Ok(tokio_postgres_rustls::MakeRustlsConnect::new(client_config))
}

fn spawn_connection<T>(
    mut connection: tokio_postgres::Connection<tokio_postgres::Socket, T>,
    tx: tokio::sync::mpsc::Sender<tokio_postgres::Notification>,
) -> tokio::task::JoinHandle<()>
where
    T: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin + Send + 'static,
{
    tokio::spawn(async move {
        while let Some(res) = futures_util::future::poll_fn(|cx| connection.poll_message(cx)).await
        {
            match res {
                Ok(tokio_postgres::AsyncMessage::Notification(notification)) => {
                    if tx.send(notification).await.is_err() {
                        break;
                    }
                }
                Ok(_) => {}
                Err(e) => {
                    tracing::warn!("PostgreSQL notification stream error: {e}");
                    break;
                }
            }
        }
    })
}

pub struct PgNotificationListener {
    pub client: tokio_postgres::Client,
    pub notifications: tokio::sync::mpsc::Receiver<tokio_postgres::Notification>,
    task: tokio::task::JoinHandle<()>,
}

impl Drop for PgNotificationListener {
    fn drop(&mut self) {
        self.task.abort();
    }
}

pub async fn connect_raw_listener(
    database_url: &str,
) -> Result<PgNotificationListener, anyhow::Error> {
    let config = database_url
        .parse::<tokio_postgres::Config>()
        .map_err(|e| anyhow::anyhow!("Failed to parse database URL: {e}"))?;

    let (tx, rx) = tokio::sync::mpsc::channel(256);

    let (client, task) = match config.get_ssl_mode() {
        tokio_postgres::config::SslMode::Disable => {
            let (client, connection) = config
                .connect(tokio_postgres::NoTls)
                .await
                .map_err(|e| anyhow::anyhow!("Failed to connect to PostgreSQL (NoTls): {e}"))?;
            let task = spawn_connection(connection, tx);
            (client, task)
        }
        tokio_postgres::config::SslMode::Require => {
            let tls = make_rustls_connect()?;
            let (client, connection) = config
                .connect(tls)
                .await
                .map_err(|e| anyhow::anyhow!("Failed to connect to PostgreSQL (TLS): {e}"))?;
            let task = spawn_connection(connection, tx);
            (client, task)
        }
        tokio_postgres::config::SslMode::Prefer => {
            let tls = make_rustls_connect()?;
            match config.connect(tls).await {
                Ok((client, connection)) => {
                    let task = spawn_connection(connection, tx);
                    (client, task)
                }
                Err(tls_err) => {
                    tracing::debug!(
                        "TLS connection preferred but failed ({tls_err}), falling back to NoTls"
                    );
                    let (client, connection) = config
                        .connect(tokio_postgres::NoTls)
                        .await
                        .map_err(|e| anyhow::anyhow!("Failed to connect to PostgreSQL (fallback NoTls): {e} (TLS err: {tls_err})"))?;
                    let task = spawn_connection(connection, tx);
                    (client, task)
                }
            }
        }
        _ => {
            let tls = make_rustls_connect()?;
            let (client, connection) = config
                .connect(tls)
                .await
                .map_err(|e| anyhow::anyhow!("Failed to connect to PostgreSQL (TLS): {e}"))?;
            let task = spawn_connection(connection, tx);
            (client, task)
        }
    };

    Ok(PgNotificationListener {
        client,
        notifications: rx,
        task,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_make_rustls_connect_builds_successfully() {
        let tls = make_rustls_connect();
        assert!(tls.is_ok());
    }

    #[test]
    fn test_parse_sslmode_detection() {
        let url_disable = "postgresql://user:pass@localhost:5432/db?sslmode=disable";
        let cfg_disable = url_disable.parse::<tokio_postgres::Config>().unwrap();
        assert_eq!(
            cfg_disable.get_ssl_mode(),
            tokio_postgres::config::SslMode::Disable
        );

        let url_require = "postgresql://user:pass@zoo2-db-primary:5432/zoo2?sslmode=require";
        let cfg_require = url_require.parse::<tokio_postgres::Config>().unwrap();
        assert_eq!(
            cfg_require.get_ssl_mode(),
            tokio_postgres::config::SslMode::Require
        );

        let url_default = "postgresql://user:pass@localhost:5432/db";
        let cfg_default = url_default.parse::<tokio_postgres::Config>().unwrap();
        assert_eq!(
            cfg_default.get_ssl_mode(),
            tokio_postgres::config::SslMode::Prefer
        );
    }

    #[test]
    fn max_pool_size_defaults_to_a_fixed_value() {
        assert_eq!(super::max_pool_size(None), super::DEFAULT_MAX_POOL_SIZE);
        assert_eq!(
            super::max_pool_size(Some(String::new())),
            super::DEFAULT_MAX_POOL_SIZE
        );
        assert_eq!(super::max_pool_size(Some(" 6 ".into())), 6);
        // 不正な値は既定値にする（ドライバの CPU 数 × 2 には戻さない）。
        assert_eq!(
            super::max_pool_size(Some("0".into())),
            super::DEFAULT_MAX_POOL_SIZE
        );
        assert_eq!(
            super::max_pool_size(Some("abc".into())),
            super::DEFAULT_MAX_POOL_SIZE
        );
    }
}
