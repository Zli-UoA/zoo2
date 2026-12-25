use super::{resolve_public_https, safe_client};
use crate::error::AppError;
use citadel_zap::Transport;
use std::{
    net::SocketAddr,
    sync::{Arc, LazyLock},
};
use tokio::net::TcpStream;
use tokio_tungstenite::{MaybeTlsStream, WebSocketStream, tungstenite::protocol::WebSocketConfig};

static SOCKET_TLS: LazyLock<Result<Arc<rustls::ClientConfig>, rustls::Error>> =
    LazyLock::new(|| {
        let roots =
            rustls::RootCertStore::from_iter(webpki_roots::TLS_SERVER_ROOTS.iter().cloned());
        let config = rustls::ClientConfig::builder_with_provider(
            rustls::crypto::ring::default_provider().into(),
        )
        .with_safe_default_protocol_versions()?
        .with_root_certificates(roots)
        .with_no_client_auth();
        Ok(Arc::new(config))
    });

pub(crate) struct ZapTransport;

impl Transport<AppError> for ZapTransport {
    async fn safe_client(&self, url: &reqwest::Url) -> Result<reqwest::Client, AppError> {
        safe_client(url).await
    }

    async fn resolve(&self, host: &str) -> Result<Vec<SocketAddr>, AppError> {
        resolve_public_https(host).await
    }

    async fn connect(&self, addresses: &[SocketAddr]) -> Result<TcpStream, AppError> {
        TcpStream::connect(addresses)
            .await
            .map_err(|_| socket_gateway())
    }

    async fn open_socket(
        &self,
        target: &reqwest::Url,
        tcp: TcpStream,
        config: WebSocketConfig,
    ) -> Result<WebSocketStream<MaybeTlsStream<TcpStream>>, AppError> {
        let (socket, _) = tokio_tungstenite::client_async_tls_with_config(
            target.as_str(),
            tcp,
            Some(config),
            Some(tokio_tungstenite::Connector::Rustls(
                SOCKET_TLS.as_ref().map_err(|_| socket_gateway())?.clone(),
            )),
        )
        .await
        .map_err(|_| socket_gateway())?;
        Ok(socket)
    }
}

fn socket_gateway() -> AppError {
    AppError::BadGateway("ZAP upstream socket failed".into())
}

#[derive(serde::Serialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum ZapOperation<'a> {
    Network(&'a citadel_zap::Network),
    Socket(&'a citadel_zap::Socket),
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "snake_case")]
enum Operation {
    Network(citadel_zap::Network),
    Socket(citadel_zap::Socket),
}

#[derive(serde::Serialize, serde::Deserialize)]
struct ZapRequest<A, O> {
    app: A,
    user: A,
    snapshot: citadel_zap::AuthorizationSnapshot,
    operation: O,
}

pub(crate) async fn delegate_zap(
    app: &str,
    user: &str,
    authorization: &citadel_zap::OutboundAuthorization,
    operation: ZapOperation<'_>,
) -> Option<Result<serde_json::Value, AppError>> {
    let (client, origin) = crate::activitypub::bridge::remote()?;
    Some(
        async {
            let unavailable = || AppError::BadGateway("ZAP worker unavailable".into());
            let response = client
                .post(origin.join("zap").map_err(|_| unavailable())?)
                .timeout(std::time::Duration::from_secs(13))
                .json(&ZapRequest {
                    app,
                    user,
                    snapshot: authorization.snapshot(),
                    operation,
                })
                .send()
                .await
                .map_err(|_| unavailable())?;
            use axum::http::StatusCode;
            let status = response.status();
            if status == StatusCode::PAYLOAD_TOO_LARGE {
                return Err(AppError::BadRequest(
                    "Invalid ZAP request body or size".into(),
                ));
            }
            if status == StatusCode::TOO_MANY_REQUESTS {
                return Err(AppError::RateLimited);
            }
            if status.is_success() {
                return response.json().await.map_err(|_| unavailable());
            }
            #[derive(serde::Deserialize)]
            struct Failure {
                error: String,
            }
            let message = response
                .json::<Failure>()
                .await
                .map_err(|_| unavailable())?
                .error;
            Err(match status {
                StatusCode::BAD_REQUEST => AppError::BadRequest(message),
                StatusCode::FORBIDDEN => AppError::Forbidden(message),
                StatusCode::NOT_FOUND => AppError::NotFound(message),
                StatusCode::UNAUTHORIZED => AppError::Unauthorized(message),
                StatusCode::BAD_GATEWAY => AppError::BadGateway(message),
                _ => unavailable(),
            })
        }
        .await,
    )
}

pub(crate) fn zap_router(db: toasty::Db) -> axum::Router {
    axum::Router::new()
        .route("/zap", axum::routing::post(handle_zap))
        .layer(axum::extract::DefaultBodyLimit::max(400_000))
        .with_state(db)
}

async fn handle_zap(
    axum::extract::State(db): axum::extract::State<toasty::Db>,
    axum::Json(request): axum::Json<ZapRequest<String, Operation>>,
) -> Result<axum::Json<serde_json::Value>, AppError> {
    static REQUESTS: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(16);
    let _permit = REQUESTS.try_acquire().map_err(|_| AppError::RateLimited)?;
    let result = tokio::time::timeout(std::time::Duration::from_secs(11), async {
        let version = match &request.operation {
            Operation::Network(input) => &input.version,
            Operation::Socket(input) => &input.version,
        };
        let auth = citadel_zap::OutboundAuthorization::load(
            &db,
            &ZapTransport,
            &request.app,
            &request.user,
            version,
        )
        .await?;
        auth.require_snapshot(&request.snapshot)?;
        match request.operation {
            Operation::Network(input) => citadel_zap::network(&ZapTransport, auth, input).await,
            Operation::Socket(input) => citadel_zap::socket(&ZapTransport, auth, input).await,
        }
    })
    .await
    .map_err(|_| AppError::BadGateway("ZAP worker timed out".into()))??;
    Ok(axum::Json(result))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn socket_uses_an_explicit_tls_provider() {
        let config = SOCKET_TLS.as_ref().expect("valid TLS configuration");
        assert!(!config.crypto_provider().cipher_suites.is_empty());
    }
}
