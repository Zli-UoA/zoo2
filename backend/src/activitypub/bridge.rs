//! Only the API initializes CLIENT. A configured socket never falls back to local I/O.
use super::*;
use axum::{
    Json, Router,
    extract::State,
    http::{StatusCode, header},
    response::{IntoResponse, Response},
    routing::post,
};
use std::sync::OnceLock;

static CLIENT: OnceLock<reqwest::Client> = OnceLock::new();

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
    if let Some(path) = socket_path()? {
        anyhow::ensure!(
            dedicated,
            "FEDERATION_WORKER_SOCKET requires dedicated delivery"
        );
        #[cfg(not(unix))]
        anyhow::bail!("FEDERATION_WORKER_SOCKET requires Unix");
        #[cfg(unix)]
        CLIENT
            .set(client(path)?)
            .map_err(|_| anyhow::anyhow!("duplicate federation client"))?;
    }
    Ok(())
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

#[derive(serde::Serialize, serde::Deserialize)]
pub(super) enum Command {
    PublicKey(String),
    Get { user: Option<String>, url: String },
    Image { url: String, media: bool },
    Counts { id: String, author: String },
    Color(String),
}

pub(super) fn enabled() -> bool {
    CLIENT.get().is_some()
}
fn unavailable() -> AppError {
    AppError::BadGateway("Federation worker unavailable".into())
}
async fn send(client: &reqwest::Client, command: Command) -> Result<reqwest::Response, AppError> {
    client
        .post("http://localhost/federation")
        .json(&command)
        .send()
        .await
        .map_err(|_| unavailable())
}
pub(super) async fn call(command: Command) -> Result<reqwest::Response, AppError> {
    send(CLIENT.get().ok_or_else(unavailable)?, command).await
}
pub(super) async fn json<T: serde::de::DeserializeOwned>(command: Command) -> Result<T, AppError> {
    call(command)
        .await?
        .error_for_status()
        .map_err(|_| unavailable())?
        .json()
        .await
        .map_err(|_| unavailable())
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
    static CAPACITY: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(24);
    let _permit = CAPACITY
        .try_acquire()
        .map_err(|_| StatusCode::SERVICE_UNAVAILABLE)?;
    tokio::time::timeout(Duration::from_secs(21), execute(&db, command))
        .await
        .map_err(|_| StatusCode::GATEWAY_TIMEOUT)?
        .map_err(|error| match error {
            // A policy rejection is permanent. Returning 502 would make
            // Announce retry the same rejected destination three times.
            AppError::BadRequest(_) => StatusCode::BAD_REQUEST,
            _ => StatusCode::BAD_GATEWAY,
        })
}

async fn execute(db: &toasty::Db, command: Command) -> Result<Response, AppError> {
    Ok(match command {
        Command::PublicKey(user) => {
            let key = local_keys(db, &user).await?;
            Json(json!({"public_key":string(&key,"public_key")?})).into_response()
        }
        Command::Get { user, url } => {
            let url = reqwest::Url::parse(&url).map_err(|_| unavailable())?;
            let client = transport::safe_client(&url).await?;
            let mut upstream = transport::request_with_client(
                db,
                user.as_deref(),
                reqwest::Method::GET,
                &url,
                None,
                &client,
            )
            .await?;
            let mut result = Response::builder().status(upstream.status());
            if let Some(delay) = upstream.headers().get(header::RETRY_AFTER) {
                result = result.header(header::RETRY_AFTER, delay);
            }
            let mut bytes = Vec::new();
            if upstream.status().is_success() {
                while let Some(chunk) = upstream.chunk().await.map_err(|_| unavailable())? {
                    if bytes.len() + chunk.len() > 512 * 1024 {
                        return Err(unavailable());
                    }
                    bytes.extend_from_slice(&chunk);
                }
            }
            result
                .body(axum::body::Body::from(bytes))
                .map_err(internal)?
        }
        Command::Image { url, media } => {
            let url = reqwest::Url::parse(&url).map_err(|_| unavailable())?;
            match emoji::download_image(url, media).await {
                Ok((mime, bytes)) => ([(header::CONTENT_TYPE, mime)], bytes).into_response(),
                Err(AppError::Coded { .. }) => StatusCode::UNSUPPORTED_MEDIA_TYPE.into_response(),
                Err(e) => return Err(e),
            }
        }
        Command::Counts { id, author } => Json(
            remote_counts::fetch(&id, &author)
                .await
                .ok_or_else(unavailable)?,
        )
        .into_response(),
        Command::Color(host) => Json(
            instance_colors::lookup(instance_colors::origin(&host).ok_or_else(unavailable)?).await,
        )
        .into_response(),
    })
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;

    #[tokio::test]
    #[ignore = "requires migrated PostgreSQL"]
    async fn socket_returns_only_public_key_and_refuses_private_destinations() -> anyhow::Result<()>
    {
        let mut db = crate::db::init_db(&crate::config::database_url_from_env()).await?;
        let user = uuid::Uuid::new_v4().to_string();
        crate::auth::test_actor(&mut db, &user).await?;
        let path = std::path::PathBuf::from(format!("/tmp/zoo-{user}.sock"));
        let client = client(path.clone())?;
        assert!(
            send(&client, Command::PublicKey(user.clone()))
                .await
                .is_err()
        );
        let listener = tokio::net::UnixListener::bind(&path)?;
        let task = tokio::spawn(async move { axum::serve(listener, router(db)).await });
        let key: Value = send(&client, Command::PublicKey(user.clone()))
            .await?
            .json()
            .await?;
        assert_eq!(key.as_object().unwrap().len(), 1);
        assert!(string(&key, "public_key")?.contains("BEGIN PUBLIC KEY"));
        let url = "https://127.0.0.1/private".to_owned();
        for command in [
            Command::Get {
                user: Some(user),
                url: url.clone(),
            },
            Command::Image {
                url: url.clone(),
                media: true,
            },
            Command::Image {
                url: url.clone(),
                media: false,
            },
        ] {
            assert_eq!(
                send(&client, command).await?.status(),
                StatusCode::BAD_REQUEST
            );
        }
        assert_eq!(
            send(
                &client,
                Command::Counts {
                    id: url.clone(),
                    author: url
                }
            )
            .await?
            .status(),
            StatusCode::BAD_GATEWAY
        );
        task.abort();
        std::fs::remove_file(path)?;
        Ok(())
    }
}
