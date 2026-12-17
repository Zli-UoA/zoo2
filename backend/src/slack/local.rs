//! API と専用ワーカーの同期処理。ソケットは同じ Pod の両プロセスだけが使える
//! ディレクトリに置く。公開 TCP リスナーには登録しない。
use super::{WorkerSource, WorkerState, api_import, import};
use crate::{error::AppError, state::AppState};
use axum::{Json, extract::State};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

#[derive(Serialize, Deserialize)]
pub(super) enum Command {
    List(String),
    Start(String, api_import::StartRequest),
    Verify(String, i64),
    Delete(String),
    HasBot,
    Notice(String, Value),
}

pub fn configured() -> bool {
    std::env::var_os("SLACK_WORKER_SOCKET").is_some()
}

async fn execute(
    State(s): State<WorkerState>,
    Json(cmd): Json<Command>,
) -> Result<Json<Value>, AppError> {
    match cmd {
        Command::List(id) => api_import::list_for(s, id).await,
        Command::Start(id, body) => api_import::start_for(s, id, body).await,
        Command::HasBot => Ok(Json(json!(s.config.slack.import_bot_token.is_some()))),
        Command::Verify(id, size) => {
            crate::storage::verify_uploaded_object(
                &s.s3_client,
                &s.config.s3.bucket,
                &zip(&id)?,
                size,
                import::ZIP_CONTENT_TYPE,
            )
            .await?;
            Ok(Json(Value::Null))
        }
        Command::Delete(id) => {
            crate::storage::delete_storage_object(&s.s3_client, &s.config.s3.bucket, &zip(&id)?)
                .await?;
            Ok(Json(Value::Null))
        }
        Command::Notice(team, body) => {
            super::migration_notice::deliver(&s.config.slack, &team, body).await;
            Ok(Json(Value::Null))
        }
    }
}

fn zip(id: &str) -> Result<String, AppError> {
    let id =
        uuid::Uuid::parse_str(id).map_err(|_| AppError::BadRequest("Invalid import ID".into()))?;
    Ok(format!("slack-imports/{id}/export.zip"))
}

pub(super) async fn call(s: &AppState, cmd: Command) -> Result<Json<Value>, AppError> {
    if !configured() {
        return execute(State(s.worker_state().into_owned()), Json(cmd)).await;
    }
    let unavailable = || AppError::ServiceUnavailable("Slack worker unavailable".into());
    let client = CLIENT.get().ok_or_else(unavailable)?;
    let response = client
        .post("http://localhost/command")
        .json(&cmd)
        .send()
        .await
        .map_err(|_| unavailable())?;
    let status = response.status();
    let value = response.json::<Value>().await.map_err(|_| unavailable())?;
    let error = value["error"]
        .as_str()
        .unwrap_or("Slack worker failed")
        .to_string();
    match status.as_u16() {
        200 => Ok(Json(value)),
        400 => Err(AppError::BadRequest(error)),
        403 => Err(AppError::Forbidden(error)),
        404 => Err(AppError::NotFound(error)),
        409 => Err(AppError::Conflict(error)),
        429 => Err(AppError::RateLimited),
        502 => Err(AppError::BadGateway(error)),
        _ => Err(unavailable()),
    }
}

static CLIENT: std::sync::OnceLock<reqwest::Client> = std::sync::OnceLock::new();

pub fn init_client() -> anyhow::Result<()> {
    if let Some(path) = std::env::var_os("SLACK_WORKER_SOCKET") {
        #[cfg(not(unix))]
        anyhow::bail!("SLACK_WORKER_SOCKET requires Unix");
        #[cfg(unix)]
        {
            let path = std::path::PathBuf::from(path);
            anyhow::ensure!(path.is_absolute(), "SLACK_WORKER_SOCKET must be absolute");
            let client = reqwest::Client::builder()
                .unix_socket(path)
                .no_proxy()
                .redirect(reqwest::redirect::Policy::none())
                .timeout(std::time::Duration::from_secs(120))
                .build()?;
            CLIENT
                .set(client)
                .map_err(|_| anyhow::anyhow!("Slack client already initialized"))?;
        }
    }
    Ok(())
}

#[cfg(unix)]
pub async fn serve(s: WorkerState) -> anyhow::Result<()> {
    use std::os::unix::fs::{FileTypeExt, PermissionsExt};
    let Some(path) = std::env::var_os("SLACK_WORKER_SOCKET") else {
        return Ok(());
    };
    let path = std::path::PathBuf::from(path);
    anyhow::ensure!(path.is_absolute(), "SLACK_WORKER_SOCKET must be absolute");
    let dir = path
        .parent()
        .ok_or_else(|| anyhow::anyhow!("Missing socket directory"))?;
    anyhow::ensure!(
        dir.metadata()?.permissions().mode() & 0o077 == 0,
        "Slack socket directory must be private (0700)"
    );
    if let Ok(meta) = path.symlink_metadata() {
        anyhow::ensure!(meta.file_type().is_socket(), "Not a socket");
        match tokio::net::UnixStream::connect(&path).await {
            Err(e) if e.kind() == std::io::ErrorKind::ConnectionRefused => {
                std::fs::remove_file(&path)?
            }
            _ => anyhow::bail!("Slack socket is already in use"),
        }
    }
    let listener = tokio::net::UnixListener::bind(path)?;
    let app = axum::Router::new()
        .route("/command", axum::routing::post(execute))
        .with_state(s);
    tokio::spawn(async move {
        if let Err(e) = axum::serve(listener, app).await {
            tracing::error!(error=%e,"Slack socket stopped");
        }
    });
    Ok(())
}
