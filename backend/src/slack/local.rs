//! API と専用ワーカーの同期処理。ソケットは同じ Pod の両プロセスだけが使える
//! ディレクトリに置く。公開 TCP リスナーには登録しない。
use super::{WorkerSource, WorkerState, api_import, import};
use crate::{error::AppError, state::AppState};
use axum::{Json, extract::State};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

#[derive(Serialize, Deserialize)]
pub(super) enum Command {
    List(String, Option<String>),
    UserName(String, String, String),
    CheckPrivate(String, api_import::StartRequest, Option<String>),
    Verify(String, i64, String),
    Delete(String, String),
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
        Command::List(_, team) if team != s.config.slack.team_id => {
            Ok(api_import::unavailable(true, "team_mismatch"))
        }
        Command::CheckPrivate(_, _, team) if team != s.config.slack.team_id => {
            Err(AppError::Forbidden("team_mismatch".into()))
        }
        Command::UserName(_, _, base) if base != s.config.slack.api_base_url => {
            Err(AppError::Forbidden("slack_endpoint_mismatch".into()))
        }
        Command::UserName(token, user, _) => Ok(Json(json!(
            super::link::user_name(&s.config.slack.api_base_url, &token, &user).await
        ))),
        Command::List(id, _) => api_import::list_for(s, id).await,
        Command::CheckPrivate(id, body, _) => api_import::start_for(s, id, body).await,
        Command::HasBot => Ok(Json(json!(s.config.slack.import_bot_token.is_some()))),
        Command::Verify(_, _, scope) | Command::Delete(_, scope)
            if scope != storage_scope(&s.config.s3) =>
        {
            Err(AppError::Conflict("Slack ZIP storage mismatch".into()))
        }
        Command::Verify(id, size, _) => {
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
        Command::Delete(id, _) => {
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

// 資格情報を含めず、署名付き PUT と内部アクセスの宛先を両方比較する。
pub(super) fn storage_scope(s: &crate::config::S3Config) -> String {
    use sha2::{Digest, Sha256};
    let destination = json!([
        s.endpoint,
        s.public_endpoint,
        s.bucket,
        s.region,
        s.force_path_style
    ]);
    use base64::Engine;
    base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(Sha256::digest(destination.to_string()))
}

pub(super) fn zip(id: &str) -> Result<String, AppError> {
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

#[cfg(test)]
mod tests {
    use super::*;
    use wiremock::{Mock, MockServer, ResponseTemplate, matchers::path};
    #[tokio::test]
    #[ignore = "run explicitly with the isolated Slack worker database in CI"]
    async fn rejects_mismatched_team_before_calling_slack() -> anyhow::Result<()> {
        let mock = MockServer::start().await;
        let mut config = crate::config::Config::from_env();
        config.database_url = std::env::var("SLACK_IMPORT_TEST_DATABASE_URL")?;
        config.slack.api_base_url = mock.uri();
        config.slack.team_id = None;
        let db = crate::db::init_db(&config.database_url).await?;
        let mut worker = AppState::new(db, config).worker_state().into_owned();
        let mut other = worker.config.s3.clone();
        other.bucket.push_str("-other");
        let id = uuid::Uuid::new_v4().to_string();
        for cmd in [
            Command::Verify(id.clone(), 1, storage_scope(&other)),
            Command::Delete(id, storage_scope(&other)),
        ] {
            assert!(matches!(
                execute(State(worker.clone()), Json(cmd)).await,
                Err(AppError::Conflict(_))
            ));
        }
        for team in [None, Some("old".to_owned())] {
            worker.config.slack.team_id = team;
            let list = Command::List("user".into(), Some("new".into()));
            let listed = execute(State(worker.clone()), Json(list)).await?;
            assert_eq!(listed.0["reason"], "team_mismatch");
            let start = Command::CheckPrivate(
                "user".into(),
                serde_json::from_value(json!({"slack_channel_id":"C","name":"test"}))?,
                Some("new".into()),
            );
            assert!(matches!(
                execute(State(worker.clone()), Json(start)).await,
                Err(AppError::Forbidden(_))
            ));
        }
        assert!(mock.received_requests().await.unwrap().is_empty());
        Mock::given(path("/users.info"))
            .respond_with(
                ResponseTemplate::new(200)
                    .set_body_json(json!({"ok":true,"user":{"name":"alice"}})),
            )
            .expect(1)
            .mount(&mock)
            .await;
        assert!(matches!(
            execute(
                State(worker.clone()),
                Json(Command::UserName(
                    "dummy".into(),
                    "U".into(),
                    "https://example.invalid".into()
                ))
            )
            .await,
            Err(AppError::Forbidden(_))
        ));
        let base = worker.config.slack.api_base_url.clone();
        let result = execute(
            State(worker),
            Json(Command::UserName("dummy".into(), "U".into(), base)),
        )
        .await?;
        assert_eq!(result.0, "alice");
        Ok(())
    }
}
