//! Only the API initializes CLIENT. Configured delegation never falls back to local I/O.
pub(crate) mod tls;
use super::*;
use axum::{
    Json, Router,
    extract::State,
    http::{StatusCode, header},
    response::{IntoResponse, Response},
    routing::post,
};
use std::sync::OnceLock;

// A slow peer must not consume the permits used to accept local writes.
static FETCHES: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(24);
// Anonymous Actor reads can require RSA generation. Reserve separate capacity
// for writes even when every read permit is occupied.
static READ_KEYS: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(4);
static WRITE_KEYS: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(4);
const REJECTED: &str = "x-zoo-destination-rejected";
static CLIENT: OnceLock<(reqwest::Client, reqwest::Url)> = OnceLock::new();

pub fn socket_path() -> anyhow::Result<Option<std::path::PathBuf>> {
    let Some(path) = std::env::var_os("FEDERATION_WORKER_SOCKET") else {
        return Ok(None);
    };
    let path = std::path::PathBuf::from(path);
    anyhow::ensure!(
        path.is_absolute(),
        "FEDERATION_WORKER_SOCKET must be absolute"
    );
    Ok(Some(path))
}

pub fn configure_api(dedicated: bool) -> anyhow::Result<()> {
    let socket = socket_path()?;
    let remote = tls::client_from_env()?;
    anyhow::ensure!(
        socket.is_none() || remote.is_none(),
        "configure one federation bridge transport"
    );
    let connection = match (socket, remote) {
        (_, Some(remote)) => remote,
        (Some(path), None) => {
            #[cfg(not(unix))]
            anyhow::bail!("FEDERATION_WORKER_SOCKET requires Unix");
            #[cfg(unix)]
            (client(path)?, reqwest::Url::parse("http://localhost/")?)
        }
        (None, None) => return Ok(()),
    };
    anyhow::ensure!(dedicated, "federation bridge requires dedicated delivery");
    CLIENT
        .set(connection)
        .map_err(|_| anyhow::anyhow!("duplicate federation client"))
}

#[cfg(unix)]
fn client(path: std::path::PathBuf) -> anyhow::Result<reqwest::Client> {
    Ok(reqwest::Client::builder()
        .unix_socket(path)
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(22))
        .build()?)
}

pub(super) use citadel_federation::activitypub::BridgeCommand as Command;

pub(crate) fn remote() -> Option<&'static (reqwest::Client, reqwest::Url)> {
    CLIENT
        .get()
        .filter(|(_, origin)| origin.scheme() == "https")
}

pub(super) fn enabled() -> bool {
    CLIENT.get().is_some()
}
fn unavailable() -> AppError {
    AppError::BadGateway("Federation worker unavailable".into())
}
async fn send(
    client: &reqwest::Client,
    endpoint: reqwest::Url,
    command: Command,
) -> Result<reqwest::Response, AppError> {
    let response = client
        .post(endpoint)
        .json(&command)
        .send()
        .await
        .map_err(|_| unavailable())?;
    if response.status() == StatusCode::BAD_REQUEST && response.headers().contains_key(REJECTED) {
        return Err(AppError::BadRequest(
            "Invalid federation destination".into(),
        ));
    }
    Ok(response)
}
pub(super) async fn call(command: Command) -> Result<reqwest::Response, AppError> {
    let (client, origin) = CLIENT.get().ok_or_else(unavailable)?;
    send(
        client,
        origin.join("federation").map_err(|_| unavailable())?,
        command,
    )
    .await
}
pub fn router(db: toasty::Db) -> Router {
    Router::new()
        .route("/federation", post(handle))
        .layer(axum::extract::DefaultBodyLimit::max(64 * 1024))
        .with_state(db)
}

async fn handle(
    State(db): State<toasty::Db>,
    Json(command): Json<Command>,
) -> Result<Response, StatusCode> {
    let capacity = match &command {
        Command::ActorKey(_) => &READ_KEYS,
        Command::PublicKey(_) => &WRITE_KEYS,
        _ => &FETCHES,
    };
    run_bounded(capacity, execute(&db, command)).await
}

async fn run_bounded(
    capacity: &tokio::sync::Semaphore,
    operation: impl Future<Output = Result<Response, AppError>>,
) -> Result<Response, StatusCode> {
    let _permit = capacity
        .try_acquire()
        .map_err(|_| StatusCode::SERVICE_UNAVAILABLE)?;
    match tokio::time::timeout(Duration::from_secs(21), operation).await {
        Err(_) => Err(StatusCode::GATEWAY_TIMEOUT),
        Ok(Err(AppError::BadRequest(_))) => {
            Ok((StatusCode::BAD_REQUEST, [(REJECTED, "1")]).into_response())
        }
        Ok(Err(_)) => Err(StatusCode::BAD_GATEWAY),
        Ok(Ok(response)) => Ok(response),
    }
}

async fn execute(db: &toasty::Db, command: Command) -> Result<Response, AppError> {
    Ok(match command {
        Command::PublicKey(user) | Command::ActorKey(user) => {
            Json(citadel_federation::activitypub::local_public_key(db, &user).await?)
                .into_response()
        }
        Command::Get { user, url } => {
            let url = reqwest::Url::parse(&url).map_err(|_| unavailable())?;
            let upstream =
                transport::bridge_document(&worker_context(db), user.as_deref(), &url).await?;
            document(upstream).await?
        }
        Command::Image {
            url,
            media,
            misskey_local,
        } => {
            let url = reqwest::Url::parse(&url).map_err(|_| unavailable())?;
            match emoji::download_image(&WORKER, url, media, misskey_local).await {
                Ok((mime, bytes, resolved)) => {
                    let mut response = ([(header::CONTENT_TYPE, mime)], bytes).into_response();
                    if let Some(url) = resolved {
                        response.headers_mut().insert(
                            emoji::RESOLVED_IMAGE_HEADER,
                            url.parse().map_err(|_| unavailable())?,
                        );
                    }
                    response
                }
                Err(citadel_federation::Error::NotFound(_)) if misskey_local => {
                    StatusCode::NOT_FOUND.into_response()
                }
                Err(citadel_federation::Error::UnsupportedImage(_)) => {
                    StatusCode::UNSUPPORTED_MEDIA_TYPE.into_response()
                }
                Err(e) => return Err(e.into()),
            }
        }
        Command::Counts { id, author } => Json(
            remote_counts::fetch(&WORKER, &id, &author)
                .await
                .ok_or_else(unavailable)?,
        )
        .into_response(),
        Command::Color(host) => Json(
            instance_colors::lookup(
                &WORKER,
                instance_colors::origin(&host).ok_or_else(unavailable)?,
            )
            .await,
        )
        .into_response(),
    })
}

// Only forward Retry-After. A peer must never be able to set REJECTED.
async fn document(mut upstream: reqwest::Response) -> Result<Response, AppError> {
    let mut result = Response::builder().status(upstream.status());
    if let Some(delay) = upstream.headers().get(header::RETRY_AFTER) {
        result = result.header(header::RETRY_AFTER, delay);
    }
    let mut bytes = Vec::new();
    if upstream.status().is_success() {
        while let Some(chunk) = upstream.chunk().await.map_err(|_| unavailable())? {
            if bytes.len() + chunk.len() > 512 * 1024 {
                // A permanent size limit must not trigger Announce retries.
                return Ok(StatusCode::PAYLOAD_TOO_LARGE.into_response());
            }
            bytes.extend_from_slice(&chunk);
        }
    }
    result.body(axum::body::Body::from(bytes)).map_err(internal)
}

#[cfg(all(test, unix))]
#[path = "../../tests/federation/bridge.rs"]
mod tests;
