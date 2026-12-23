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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn socket_uses_an_explicit_tls_provider() {
        let config = SOCKET_TLS.as_ref().expect("valid TLS configuration");
        assert!(!config.crypto_provider().cipher_suites.is_empty());
    }
}
