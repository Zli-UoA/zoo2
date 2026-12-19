//! HTTP and Zoo App authorization for ZAP.
use super::{audit, can_manage, can_view, human};
use crate::{auth::AuthUser, error::AppError, outbound_http::ZapTransport, state::AppState};
use axum::{
    Json, Router,
    extract::{DefaultBodyLimit, Path, Query, State},
    middleware,
    routing::{get, post},
};
use citadel_zap::{
    self as zap, Authorization, Cursor, MAX_REGISTRATION_BYTES, Network, Registration, Run, Socket,
    Stop, Version,
};
use serde_json::{Value, json};

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/api/zap", get(catalog))
        .route("/api/zap/{app}", get(detail))
        .route(
            "/api/zap/{app}/versions",
            get(versions)
                .merge(post(register).layer(DefaultBodyLimit::max(MAX_REGISTRATION_BYTES))),
        )
        .route("/api/zap/{app}/versions/{version}/preview", post(preview))
        .route(
            "/api/zap/{app}/versions/{version}/manifest",
            get(review_manifest),
        )
        .route(
            "/api/zap/{app}/versions/{version}/{operation}",
            post(change),
        )
        .route("/api/zap/{app}/stop", post(stop))
        .route("/api/zap/{app}/run", post(run))
        .route("/api/zap/{app}/request", post(network))
        .route("/api/zap/{app}/socket", post(socket))
        .route("/api/zap/{app}/consent", post(consent).delete(revoke))
        .route_layer(middleware::from_fn(
            |req: axum::extract::Request, next: middleware::Next| async move {
                let mut response = next.run(req).await;
                response.headers_mut().insert(
                    axum::http::header::CACHE_CONTROL,
                    axum::http::HeaderValue::from_static("no-store"),
                );
                response
            },
        ))
}

fn require_existing_app(app: &Value) -> Result<(), AppError> {
    if !app["deleted_at"].is_null() {
        return Err(AppError::NotFound("ZAP app unavailable".into()));
    }
    Ok(())
}

// Keep reads and the administrator stop endpoint available for legacy releases.
fn require_editable_app(app: &Value) -> Result<(), AppError> {
    require_existing_app(app)?;
    super::management::standard_app_is_read_only(app)
}

async fn catalog(
    State(s): State<AppState>,
    actor: AuthUser,
    Query(input): Query<Cursor>,
) -> Result<Json<Value>, AppError> {
    let after = zap::cursor(input)?;
    let mut db = s.db.clone();
    let mut tx = db.transaction().await?;
    human(&mut tx, &actor).await?;
    Ok(Json(zap::catalog(&mut tx, &after, &actor.id).await?))
}

async fn detail(
    State(s): State<AppState>,
    actor: AuthUser,
    Path(app): Path<String>,
) -> Result<Json<Value>, AppError> {
    let mut db = s.db.clone();
    let mut tx = db.transaction().await?;
    human(&mut tx, &actor).await?;
    Ok(Json(zap::detail(&mut tx, &app, &actor.id).await?))
}

async fn versions(
    State(s): State<AppState>,
    actor: AuthUser,
    Path(app): Path<String>,
    Query(input): Query<Cursor>,
) -> Result<Json<Value>, AppError> {
    let after = zap::cursor(input)?;
    let mut db = s.db.clone();
    let mut tx = db.transaction().await?;
    require_existing_app(&can_view(&mut tx, &s, &actor, &app).await?)?;
    Ok(Json(zap::versions(&mut tx, &app, &after).await?))
}

async fn register(
    State(s): State<AppState>,
    actor: AuthUser,
    Path(app): Path<String>,
    Json(input): Json<Registration>,
) -> Result<Json<Value>, AppError> {
    let input = input.validate()?;
    let mut db = s.db.clone();
    let mut tx = db.transaction().await?;
    require_editable_app(&can_manage(&mut tx, &s, &actor, &app).await?)?;
    let id = zap::register(&mut tx, &app, input).await?;
    human(&mut tx, &actor).await?;
    audit(&mut tx, &app, &actor.id, &format!("zap.register:{id}")).await?;
    tx.commit().await?;
    Ok(Json(json!({ "id": id })))
}

async fn admin(
    tx: &mut toasty::Transaction<'_>,
    s: &AppState,
    actor: &AuthUser,
) -> Result<(), AppError> {
    if !crate::auth::rbac::is_workspace_admin(tx, &actor.id, s.config.dev_auth_enabled).await? {
        return Err(AppError::Forbidden(
            "Administrator approval required".into(),
        ));
    }
    Ok(())
}

async fn change(
    State(s): State<AppState>,
    actor: AuthUser,
    Path((app, version, operation)): Path<(String, String, String)>,
) -> Result<Json<Value>, AppError> {
    let mut db = s.db.clone();
    let mut tx = db.transaction().await?;
    let zoo_app = can_manage(&mut tx, &s, &actor, &app).await?;
    require_editable_app(&zoo_app)?;
    if operation != "submit" {
        admin(&mut tx, &s, &actor).await?;
    }
    zap::change(
        &mut tx,
        &app,
        &version,
        &operation,
        zoo_app["status"] == "installed",
    )
    .await?;
    human(&mut tx, &actor).await?;
    audit(
        &mut tx,
        &app,
        &actor.id,
        &format!("zap.{operation}:{version}"),
    )
    .await?;
    tx.commit().await?;
    Ok(Json(json!({})))
}

async fn stop(
    State(s): State<AppState>,
    actor: AuthUser,
    Path(app): Path<String>,
    Json(input): Json<Stop>,
) -> Result<Json<Value>, AppError> {
    let mut db = s.db.clone();
    let mut tx = db.transaction().await?;
    require_existing_app(&can_manage(&mut tx, &s, &actor, &app).await?)?;
    admin(&mut tx, &s, &actor).await?;
    zap::stop(&mut tx, &app, &input).await?;
    human(&mut tx, &actor).await?;
    audit(
        &mut tx,
        &app,
        &actor.id,
        &format!("zap.stop:{}", input.version_id),
    )
    .await?;
    tx.commit().await?;
    Ok(Json(json!({})))
}

async fn review_manifest(
    State(s): State<AppState>,
    actor: AuthUser,
    Path((app, version)): Path<(String, String)>,
) -> Result<Json<Value>, AppError> {
    let mut db = s.db.clone();
    let mut tx = db.transaction().await?;
    require_existing_app(&can_view(&mut tx, &s, &actor, &app).await?)?;
    Ok(Json(zap::review_manifest(&mut tx, &app, &version).await?))
}

async fn preview(
    State(s): State<AppState>,
    actor: AuthUser,
    Path((app, version)): Path<(String, String)>,
) -> Result<Json<Value>, AppError> {
    let mut db = s.db.clone();
    let mut tx = db.transaction().await?;
    require_existing_app(&can_view(&mut tx, &s, &actor, &app).await?)?;
    Ok(Json(
        zap::preview(&mut tx, &app, &version, s.config.web_origin.as_deref()).await?,
    ))
}

async fn run(
    State(s): State<AppState>,
    actor: AuthUser,
    Path(app): Path<String>,
    Json(input): Json<Run>,
) -> Result<Json<Value>, AppError> {
    let mut db = s.db.clone();
    let mut tx = db.transaction().await?;
    human(&mut tx, &actor).await?;
    Ok(Json(
        zap::run(
            &mut tx,
            &app,
            &actor.id,
            input,
            s.config.web_origin.as_deref(),
        )
        .await?,
    ))
}

async fn live_manifest(
    s: &AppState,
    actor: &AuthUser,
    app: &str,
    version: &str,
) -> Result<(zap::Manifest, Authorization), AppError> {
    let mut db = s.db.clone();
    let mut tx = db.transaction().await?;
    human(&mut tx, actor).await?;
    Ok(zap::live_manifest(&mut tx, app, &actor.id, version).await?)
}

async fn recheck(
    s: &AppState,
    actor: &AuthUser,
    app: &str,
    version: &str,
    authorization: &Authorization,
) -> Result<(), AppError> {
    let mut db = s.db.clone();
    let mut tx = db.transaction().await?;
    human(&mut tx, actor).await?;
    Ok(authorization
        .recheck(&mut tx, app, &actor.id, version)
        .await?)
}

async fn network(
    State(s): State<AppState>,
    actor: AuthUser,
    Path(app): Path<String>,
    Json(input): Json<Network>,
) -> Result<Json<Value>, AppError> {
    let (manifest, authorization) = live_manifest(&s, &actor, &app, &input.version).await?;
    let version = input.version.clone();
    let result = zap::network(&ZapTransport, &actor.id, &app, manifest, input, || {
        recheck(&s, &actor, &app, &version, &authorization)
    })
    .await?;
    Ok(Json(result))
}

async fn socket(
    State(s): State<AppState>,
    actor: AuthUser,
    Path(app): Path<String>,
    Json(input): Json<Socket>,
) -> Result<Json<Value>, AppError> {
    let (manifest, authorization) = live_manifest(&s, &actor, &app, &input.version).await?;
    let version = input.version.clone();
    let result = zap::socket(&ZapTransport, &actor.id, &app, manifest, input, || {
        recheck(&s, &actor, &app, &version, &authorization)
    })
    .await?;
    Ok(Json(result))
}

async fn consent(
    State(s): State<AppState>,
    actor: AuthUser,
    Path(app): Path<String>,
    Json(input): Json<Version>,
) -> Result<Json<Value>, AppError> {
    let mut db = s.db.clone();
    let mut tx = db.transaction().await?;
    human(&mut tx, &actor).await?;
    zap::consent(&mut tx, &app, &actor.id, &input.version).await?;
    human(&mut tx, &actor).await?;
    tx.commit().await?;
    Ok(Json(json!({})))
}

async fn revoke(
    State(s): State<AppState>,
    actor: AuthUser,
    Path(app): Path<String>,
    Json(input): Json<Version>,
) -> Result<Json<Value>, AppError> {
    let mut db = s.db.clone();
    let mut tx = db.transaction().await?;
    human(&mut tx, &actor).await?;
    zap::revoke(&mut tx, &app, &actor.id, &input.version).await?;
    tx.commit().await?;
    Ok(Json(json!({})))
}

#[cfg(test)]
#[path = "../../tests/fixtures/zap_revocation.rs"]
mod tests;
