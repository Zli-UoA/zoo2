use anyhow::{Context, ensure};
use futures_util::{StreamExt, stream::FuturesUnordered};
use std::{future::Future, net::SocketAddr, path::PathBuf, pin::Pin, sync::Arc, time::Duration};
use tokio::net::{TcpListener, TcpStream};
use tokio_rustls::{TlsAcceptor, server::TlsStream};

const URL: &str = "FEDERATION_WORKER_URL";
const BIND: &str = "FEDERATION_RPC_BIND";
const CA: &str = "FEDERATION_RPC_PEER_CA";
const CERT: &str = "FEDERATION_RPC_CERT";
const KEY: &str = "FEDERATION_RPC_KEY";

fn files(mode: &str, other_mode: &str) -> anyhow::Result<Option<[Vec<u8>; 3]>> {
    ensure!(
        std::env::var_os(other_mode).is_none(),
        "{other_mode} is invalid for this process"
    );
    if std::env::var_os(mode).is_none() {
        ensure!(
            [CA, CERT, KEY]
                .iter()
                .all(|key| std::env::var_os(key).is_none()),
            "{CA}, {CERT} and {KEY} require {mode}"
        );
        return Ok(None);
    }
    let read = |name| {
        let path =
            PathBuf::from(std::env::var_os(name).with_context(|| format!("{name} is required"))?);
        ensure!(path.is_absolute(), "{name} must be an absolute file path");
        std::fs::read(path).with_context(|| format!("cannot read {name}"))
    };
    Ok(Some([read(CA)?, read(CERT)?, read(KEY)?]))
}

pub fn client_from_env() -> anyhow::Result<Option<(reqwest::Client, reqwest::Url)>> {
    let Some([ca, cert, key]) = files(URL, BIND)? else {
        return Ok(None);
    };
    let origin =
        reqwest::Url::parse(&std::env::var(URL)?).map_err(|_| anyhow::anyhow!("invalid {URL}"))?;
    ensure!(
        origin.scheme() == "https"
            && origin.domain().is_some()
            && origin.path() == "/"
            && origin.username().is_empty()
            && origin.password().is_none()
            && origin.fragment().is_none()
            && origin.query().is_none(),
        "{URL} requires an HTTPS origin with a DNS hostname"
    );
    Ok(Some((client_builder(&ca, &cert, &key)?.build()?, origin)))
}

fn peer_ca(pem: &[u8]) -> anyhow::Result<rustls::pki_types::CertificateDer<'static>> {
    let mut pem = pem;
    let mut roots = rustls_pemfile::certs(&mut pem);
    let root = roots
        .next()
        .transpose()?
        .context("missing federation peer CA")?;
    ensure!(
        roots.next().is_none(),
        "{CA} requires exactly one generation-specific CA certificate"
    );
    Ok(root)
}

fn client_builder(ca: &[u8], cert: &[u8], key: &[u8]) -> anyhow::Result<reqwest::ClientBuilder> {
    let mut identity = cert.to_vec();
    identity.push(b'\n');
    identity.extend_from_slice(key);
    Ok(reqwest::Client::builder()
        .no_proxy()
        .tls_built_in_root_certs(false)
        .add_root_certificate(reqwest::Certificate::from_der(peer_ca(ca)?.as_ref())?)
        .identity(reqwest::Identity::from_pem(&identity)?)
        .redirect(reqwest::redirect::Policy::none())
        .retry(reqwest::retry::never())
        .pool_max_idle_per_host(8)
        .connect_timeout(Duration::from_secs(3))
        .timeout(Duration::from_secs(22)))
}

fn acceptor(ca: &[u8], cert: &[u8], key: &[u8]) -> anyhow::Result<TlsAcceptor> {
    let mut roots = rustls::RootCertStore::empty();
    roots.add(peer_ca(ca)?)?;
    let provider = Arc::new(rustls::crypto::ring::default_provider());
    let verifier = rustls::server::WebPkiClientVerifier::builder_with_provider(
        Arc::new(roots),
        provider.clone(),
    )
    .build()?;
    let mut config = rustls::ServerConfig::builder_with_provider(provider)
        .with_safe_default_protocol_versions()?
        .with_client_cert_verifier(verifier)
        .with_single_cert(
            rustls_pemfile::certs(&mut &*cert).collect::<Result<_, _>>()?,
            rustls_pemfile::private_key(&mut &*key)?.context("missing federation server key")?,
        )?;
    config.alpn_protocols = vec![b"h2".to_vec(), b"http/1.1".to_vec()];
    Ok(TlsAcceptor::from(Arc::new(config)))
}

pub async fn listener_from_env() -> anyhow::Result<Option<Listener>> {
    let Some([ca, cert, key]) = files(BIND, URL)? else {
        return Ok(None);
    };
    let addr: SocketAddr = std::env::var(BIND)?
        .parse()
        .context("invalid FEDERATION_RPC_BIND")?;
    ensure!(addr.port() != 0, "{BIND} requires a nonzero port");
    let acceptor = acceptor(&ca, &cert, &key)?;
    Ok(Some(Listener {
        tcp: TcpListener::bind(addr).await?,
        acceptor,
        pending: FuturesUnordered::new(),
    }))
}

type Handshake = Pin<Box<dyn Future<Output = Option<(TlsStream<TcpStream>, SocketAddr)>> + Send>>;

pub struct Listener {
    tcp: TcpListener,
    acceptor: TlsAcceptor,
    pending: FuturesUnordered<Handshake>,
}

impl axum::serve::Listener for Listener {
    type Io = TlsStream<TcpStream>;
    type Addr = SocketAddr;

    async fn accept(&mut self) -> (Self::Io, Self::Addr) {
        loop {
            tokio::select! {
                result = self.pending.next(), if !self.pending.is_empty() => {
                    if let Some(Some(connection)) = result {
                        return connection;
                    }
                }
                (tcp, addr) = axum::serve::Listener::accept(&mut self.tcp), if self.pending.len() < 32 => {
                    let acceptor = self.acceptor.clone();
                    self.pending.push(Box::pin(async move {
                        let io = tokio::time::timeout(Duration::from_secs(3), acceptor.accept(tcp))
                            .await.ok()?.ok()?;
                        Some((io, addr))
                    }));
                }
            }
        }
    }

    fn local_addr(&self) -> std::io::Result<Self::Addr> {
        self.tcp.local_addr()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use openssl::{
        asn1::{Asn1Integer, Asn1Time},
        bn::BigNum,
        hash::MessageDigest,
        pkey::{PKey, Private},
        rsa::Rsa,
        x509::{
            X509, X509Name,
            extension::{BasicConstraints, ExtendedKeyUsage, KeyUsage, SubjectAlternativeName},
        },
    };

    fn issue(issuer: Option<(&X509, &PKey<Private>)>, server: bool) -> (X509, PKey<Private>) {
        let key = PKey::from_rsa(Rsa::generate(2048).unwrap()).unwrap();
        let mut name = X509Name::builder().unwrap();
        name.append_entry_by_text("CN", "federation-test").unwrap();
        let name = name.build();
        let mut cert = X509::builder().unwrap();
        cert.set_version(2).unwrap();
        let serial = Asn1Integer::from_bn(
            &BigNum::from_u32(if issuer.is_none() {
                1
            } else if server {
                2
            } else {
                3
            })
            .unwrap(),
        )
        .unwrap();
        cert.set_serial_number(&serial).unwrap();
        cert.set_subject_name(&name).unwrap();
        cert.set_issuer_name(issuer.map_or(&*name, |(ca, _)| ca.subject_name()))
            .unwrap();
        cert.set_pubkey(&key).unwrap();
        cert.set_not_before(&Asn1Time::days_from_now(0).unwrap())
            .unwrap();
        cert.set_not_after(&Asn1Time::days_from_now(1).unwrap())
            .unwrap();
        if issuer.is_none() {
            cert.append_extension(BasicConstraints::new().critical().ca().build().unwrap())
                .unwrap();
            cert.append_extension(KeyUsage::new().key_cert_sign().build().unwrap())
                .unwrap();
        } else if server {
            cert.append_extension(ExtendedKeyUsage::new().server_auth().build().unwrap())
                .unwrap();
            let san = SubjectAlternativeName::new()
                .dns("localhost")
                .build(&cert.x509v3_context(None, None))
                .unwrap();
            cert.append_extension(san).unwrap();
        } else {
            cert.append_extension(ExtendedKeyUsage::new().client_auth().build().unwrap())
                .unwrap();
        }
        cert.sign(issuer.map_or(&key, |(_, key)| key), MessageDigest::sha256())
            .unwrap();
        (cert.build(), key)
    }

    #[tokio::test]
    async fn rpc_requires_a_client_certificate_from_its_peer_ca() -> anyhow::Result<()> {
        let (ca, ca_key) = issue(None, false);
        let (server, server_key) = issue(Some((&ca, &ca_key)), true);
        let (client, client_key) = issue(Some((&ca, &ca_key)), false);
        let (other_ca, other_key) = issue(None, false);
        let (untrusted, untrusted_key) = issue(Some((&other_ca, &other_key)), false);
        let ca_pem = ca.to_pem()?;
        let initial = acceptor(
            &ca_pem,
            &server.to_pem()?,
            &server_key.private_key_to_pem_pkcs8()?,
        )?;
        let tcp = TcpListener::bind("127.0.0.1:0").await?;
        let url = format!("https://localhost:{}/federation", tcp.local_addr()?.port());
        let listener = Listener {
            tcp,
            acceptor: initial,
            pending: FuturesUnordered::new(),
        };
        let router =
            axum::Router::new().route("/federation", axum::routing::post(|| async { "accepted" }));
        let server = tokio::spawn(async move { axum::serve(listener, router).await });
        let builder = || {
            Ok::<_, reqwest::Error>(
                reqwest::Client::builder()
                    .no_proxy()
                    .resolve("localhost", SocketAddr::from(([127, 0, 0, 1], 0)))
                    .timeout(Duration::from_secs(3))
                    .tls_built_in_root_certs(false)
                    .add_root_certificate(reqwest::Certificate::from_pem(&ca_pem)?),
            )
        };
        let identity = |cert: X509, key: PKey<Private>| -> anyhow::Result<_> {
            let mut pem = cert.to_pem()?;
            pem.extend(key.private_key_to_pem_pkcs8()?);
            Ok(reqwest::Identity::from_pem(&pem)?)
        };
        assert!(builder()?.build()?.post(&url).send().await.is_err());
        let unknown = builder()?
            .identity(identity(untrusted, untrusted_key)?)
            .build()?;
        assert!(unknown.post(&url).send().await.is_err());
        let trusted = builder()?.identity(identity(client, client_key)?).build()?;
        assert_eq!(trusted.post(&url).send().await?.text().await?, "accepted");
        let (replacement_client, replacement_key) = issue(Some((&ca, &ca_key)), false);
        let new_server_trust = client_builder(
            &other_ca.to_pem()?,
            &replacement_client.to_pem()?,
            &replacement_key.private_key_to_pem_pkcs8()?,
        )?
        .build()?;
        assert!(new_server_trust.post(&url).send().await.is_err());
        server.abort();
        // Restart the listener with a fresh client CA, while keeping the old leaf valid.
        let new_ca = other_ca.to_pem()?;
        let mut mixed = ca_pem.clone();
        mixed.extend_from_slice(&new_ca);
        assert!(peer_ca(&mixed).is_err());
        let (server_cert, server_key) = issue(Some((&ca, &ca_key)), true);
        let tls = acceptor(
            &new_ca,
            &server_cert.to_pem()?,
            &server_key.private_key_to_pem_pkcs8()?,
        )?;
        let tcp = TcpListener::bind("127.0.0.1:0").await?;
        let url = format!("https://localhost:{}/federation", tcp.local_addr()?.port());
        let listener = Listener {
            tcp,
            acceptor: tls,
            pending: FuturesUnordered::new(),
        };
        let router =
            axum::Router::new().route("/federation", axum::routing::post(|| async { "rotated" }));
        let server = tokio::spawn(async move { axum::serve(listener, router).await });
        assert!(trusted.post(&url).send().await.is_err());
        assert_eq!(unknown.post(&url).send().await?.text().await?, "rotated");
        server.abort();
        Ok(())
    }
}
