use super::{Error, HumanAccounts, OutboundAuthorization, https_url, invalid};
use futures_util::{SinkExt, Stream, StreamExt};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    future::Future,
    net::SocketAddr,
    sync::{LazyLock, Mutex},
};
use tokio_tungstenite::tungstenite::{Error as SocketError, Message, protocol::WebSocketConfig};

type WebSocket =
    tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>;

/// Connect using the hosting application's outbound transport policy.
/// Implementations must validate outbound destinations for SSRF and connect only to public addresses.
pub trait Transport<E> {
    fn safe_client(
        &self,
        url: &reqwest::Url,
    ) -> impl Future<Output = Result<reqwest::Client, E>> + Send;
    fn resolve(&self, host: &str) -> impl Future<Output = Result<Vec<SocketAddr>, E>> + Send;
    fn connect(
        &self,
        addresses: &[SocketAddr],
    ) -> impl Future<Output = Result<tokio::net::TcpStream, E>> + Send;
    fn open_socket(
        &self,
        target: &reqwest::Url,
        tcp: tokio::net::TcpStream,
        config: WebSocketConfig,
    ) -> impl Future<Output = Result<WebSocket, E>> + Send;
}

static OUTBOUND: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(16);
static OUTBOUND_COUNTS: LazyLock<Mutex<OutboundCounts>> = LazyLock::new(Mutex::default);

#[derive(Default)]
struct OutboundCounts {
    users: HashMap<String, usize>,
    apps: HashMap<String, usize>,
}

struct OutboundSlot<'a> {
    user: &'a str,
    app: &'a str,
    _global: tokio::sync::SemaphorePermit<'static>,
}

fn outbound_slot<'a>(user: &'a str, app: &'a str) -> Result<OutboundSlot<'a>, Error> {
    let global = OUTBOUND.try_acquire().map_err(|_| Error::RateLimited)?;
    let mut counts = OUTBOUND_COUNTS
        .lock()
        .unwrap_or_else(|error| error.into_inner());
    if counts.users.get(user).copied().unwrap_or(0) >= 4
        || counts.apps.get(app).copied().unwrap_or(0) >= 4
    {
        return Err(Error::RateLimited);
    }
    *counts.users.entry(user.to_owned()).or_default() += 1;
    *counts.apps.entry(app.to_owned()).or_default() += 1;
    Ok(OutboundSlot {
        user,
        app,
        _global: global,
    })
}

impl Drop for OutboundSlot<'_> {
    fn drop(&mut self) {
        fn release(counts: &mut HashMap<String, usize>, key: &str) {
            if let Some(count) = counts.get_mut(key) {
                *count -= 1;
                if *count == 0 {
                    counts.remove(key);
                }
            }
        }
        let mut counts = OUTBOUND_COUNTS
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        release(&mut counts.users, self.user);
        release(&mut counts.apps, self.app);
    }
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Network {
    pub version: String,
    url: String,
    method: String,
    body: Option<String>,
    content_type: Option<String>,
}

pub async fn network<E: From<Error>>(
    transport: &(impl Transport<E> + HumanAccounts<E>),
    authorization: OutboundAuthorization,
    input: Network,
) -> Result<Value, E> {
    use base64::{Engine, engine::general_purpose::STANDARD};
    use std::time::Duration;

    const MAX_BYTES: usize = 256 * 1024;
    let manifest = authorization.network_manifest(&input.version)?;
    let url = https_url(&input.url)
        .filter(|_| input.url.len() <= 2048)
        .ok_or_else(|| invalid("An HTTPS URL on port 443 is required"))?;
    if !manifest
        .origins
        .contains(&url.origin().ascii_serialization())
    {
        return Err(Error::Forbidden("ZAP destination was not approved".into()).into());
    }
    let method = match input.method.as_str() {
        "GET" => reqwest::Method::GET,
        "POST" => reqwest::Method::POST,
        "PUT" => reqwest::Method::PUT,
        "PATCH" => reqwest::Method::PATCH,
        "DELETE" => reqwest::Method::DELETE,
        _ => return Err(invalid("Unsupported request method").into()),
    };
    let content_type = match input.content_type.as_deref() {
        Some(
            value @ ("application/json"
            | "application/octet-stream"
            | "text/plain"
            | "image/png"
            | "image/jpeg"
            | "image/webp"),
        ) => value,
        None => "application/octet-stream",
        _ => return Err(invalid("Unsupported request content type").into()),
    };
    let body = input
        .body
        .map(|encoded| {
            STANDARD
                .decode(encoded)
                .ok()
                .filter(|body| body.len() <= MAX_BYTES)
                .ok_or_else(|| invalid("Invalid request body or size"))
        })
        .transpose()?;
    if method == reqwest::Method::GET && body.is_some() {
        return Err(invalid("GET does not accept a body").into());
    }
    let _slot = outbound_slot(&authorization.user, &authorization.app)?;
    let response = tokio::time::timeout(Duration::from_secs(10), async {
        let client = transport.safe_client(&url).await?;
        let mut request = client.request(method, url);
        if let Some(body) = body {
            request = request.header("content-type", content_type).body(body);
        }
        let upstream = || Error::BadGateway("ZAP upstream request failed".into());
        authorization.recheck(transport).await?;
        let mut reply = request.send().await.map_err(|_| upstream())?;
        if reply.status().is_redirection() {
            return Err(Error::BadGateway("ZAP redirects are disabled".into()).into());
        }
        let status = reply.status().as_u16();
        let content_type = reply.headers().get("content-type")
            .and_then(|value| value.to_str().ok()).unwrap_or("").to_owned();
        let mut bytes = Vec::new();
        while let Some(chunk) = reply.chunk().await.map_err(|_| upstream())? {
            if bytes.len() + chunk.len() > MAX_BYTES {
                return Err(Error::BadGateway("ZAP response exceeds 256 KiB".into()).into());
            }
            bytes.extend_from_slice(&chunk);
        }
        authorization.recheck(transport).await?;
        Ok::<_, E>(json!({ "status": status, "contentType": content_type, "body": STANDARD.encode(bytes) }))
    }).await.map_err(|_| Error::BadGateway("ZAP upstream request timed out".into()))??;
    Ok(response)
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Socket {
    pub version: String,
    url: String,
    #[serde(default)]
    messages: Vec<String>,
    receive: usize,
}

fn socket_url(value: &str, origins: &[String]) -> Result<reqwest::Url, Error> {
    let mut target = value
        .strip_prefix("wss://")
        .filter(|_| value.len() <= 2048)
        .and_then(|rest| https_url(&format!("https://{rest}")))
        .ok_or_else(|| invalid("A WSS URL on port 443 is required"))?;
    if !origins.contains(&target.origin().ascii_serialization()) {
        return Err(Error::Forbidden("ZAP destination was not approved".into()));
    }
    target
        .set_scheme("wss")
        .map_err(|_| invalid("Invalid WSS URL"))?;
    Ok(target)
}

pub async fn socket<E: From<Error>>(
    transport: &(impl Transport<E> + HumanAccounts<E>),
    authorization: OutboundAuthorization,
    input: Socket,
) -> Result<Value, E> {
    use std::time::Duration;

    const FRAME_BYTES: usize = 32 * 1024;
    // Leave room for the URL and RPC envelope within the mobile bridge's 400,000 bytes.
    const MESSAGE_LIST_BYTES: usize = 384_000;
    let manifest = authorization.network_manifest(&input.version)?;
    let target = socket_url(&input.url, &manifest.origins)?;
    if !(1..=8).contains(&input.receive)
        || input.messages.len() > 8
        || input.messages.iter().any(|text| text.len() > FRAME_BYTES)
        || serde_json::to_vec(&input.messages)
            .map_err(|_| invalid("Invalid ZAP socket messages"))?
            .len()
            > MESSAGE_LIST_BYTES
    {
        return Err(invalid("ZAP socket message limit exceeded").into());
    }
    let _slot = outbound_slot(&authorization.user, &authorization.app)?;
    let result = tokio::time::timeout(Duration::from_secs(10), async {
        let host = target
            .domain()
            .ok_or_else(|| invalid("A DNS hostname is required"))?;
        let addresses = transport.resolve(host).await?;
        let gateway = || Error::BadGateway("ZAP upstream socket failed".into());
        authorization.recheck(transport).await?;
        let tcp = transport.connect(&addresses).await?;
        let config = WebSocketConfig::default()
            .max_message_size(Some(FRAME_BYTES))
            .max_frame_size(Some(FRAME_BYTES));
        authorization.recheck(transport).await?;
        let mut socket = transport.open_socket(&target, tcp, config).await?;
        for text in input.messages {
            authorization.recheck(transport).await?;
            socket
                .send(Message::Text(text.into()))
                .await
                .map_err(|_| gateway())?;
        }
        let messages = receive_messages(&mut socket, input.receive)
            .await
            .map_err(|_| gateway())?;
        let _ = socket.close(None).await;
        authorization.recheck(transport).await?;
        Ok::<_, E>(json!({ "messages": messages }))
    })
    .await
    .map_err(|_| Error::BadGateway("ZAP upstream socket timed out".into()))??;
    Ok(result)
}

async fn receive_messages(
    socket: &mut (impl Stream<Item = Result<Message, SocketError>> + Unpin),
    mut remaining: usize,
) -> Result<Vec<String>, SocketError> {
    let mut messages = Vec::with_capacity(remaining);
    while remaining > 0 {
        match socket.next().await.transpose()? {
            Some(Message::Text(text)) => messages.push(text.to_string()),
            Some(Message::Binary(_)) => {} // Counts toward the limit but has no text to return.
            Some(Message::Close(_)) | None => break,
            Some(_) => continue,
        }
        remaining -= 1;
    }
    Ok(messages)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn socket_handshake_uses_the_approved_normalized_url() {
        let origins = ["https://example.org".to_owned()];
        let target = socket_url("wss://EXAMPLE.org:443/a/../b?q=x%2By", &origins).unwrap();
        assert_eq!(target.as_str(), "wss://example.org/b?q=x%2By");
        assert!(socket_url("wss://other.example.org/", &origins).is_err());
        assert!(socket_url("wss://example.org:8443/", &origins).is_err());
    }

    #[tokio::test]
    async fn socket_counts_binary_and_text_but_skips_control_frames() {
        let mut socket = futures_util::stream::iter([
            Ok(Message::Ping(Default::default())),
            Ok(Message::text("one")),
            Ok(Message::Pong(Default::default())),
            Ok(Message::binary(vec![1])),
            Ok(Message::text("three")),
        ]);
        assert_eq!(receive_messages(&mut socket, 2).await.unwrap(), ["one"]);
        assert_eq!(
            socket.next().await.unwrap().unwrap(),
            Message::text("three")
        );

        let mut binary = futures_util::stream::iter((0..9).map(|i| Ok(Message::binary(vec![i]))));
        assert!(receive_messages(&mut binary, 8).await.unwrap().is_empty());
        assert_eq!(
            binary.next().await.unwrap().unwrap(),
            Message::binary(vec![8])
        );
    }

    #[test]
    fn outbound_slots_bound_each_user_and_each_app() {
        let slots: Vec<_> = ["one", "two", "three", "four"]
            .into_iter()
            .map(|app| outbound_slot("single-user", app).unwrap())
            .collect();
        assert!(matches!(
            outbound_slot("single-user", "five"),
            Err(Error::RateLimited)
        ));
        let app_slots: Vec<_> = ["one", "two", "three", "four"]
            .into_iter()
            .map(|user| outbound_slot(user, "single-app").unwrap())
            .collect();
        assert!(matches!(
            outbound_slot("five", "single-app"),
            Err(Error::RateLimited)
        ));
        drop(slots);
        drop(app_slots);
        assert!(outbound_slot("single-user", "single-app").is_ok());
    }
}
