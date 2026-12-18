//! ZAP runs versioned native WebView bundles under a Zoo App installation.
use super::{audit, can_manage, can_view, hash, human, one, query};
use crate::{auth::AuthUser, error::AppError, state::AppState};
use axum::{
    Json, Router,
    extract::{DefaultBodyLimit, Path, Query, State},
    middleware,
    routing::{get, post},
};
use base64::{Engine, engine::general_purpose::STANDARD};
use futures_util::{SinkExt, Stream, StreamExt};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, HashMap, HashSet},
    sync::{Arc, LazyLock, Mutex},
};
use tokio_tungstenite::tungstenite::{Error as SocketError, Message, protocol::WebSocketConfig};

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

const MAX_REGISTRATION_BYTES: usize = 6 * 1024 * 1024;
const MAX_VERSIONS_PER_APP: i64 = 64;
const PAGE_SIZE: usize = 50;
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

fn outbound_slot<'a>(user: &'a str, app: &'a str) -> Result<OutboundSlot<'a>, AppError> {
    let global = OUTBOUND.try_acquire().map_err(|_| AppError::RateLimited)?;
    let mut counts = OUTBOUND_COUNTS
        .lock()
        .unwrap_or_else(|error| error.into_inner());
    if counts.users.get(user).copied().unwrap_or(0) >= 4
        || counts.apps.get(app).copied().unwrap_or(0) >= 4
    {
        return Err(AppError::RateLimited);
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

#[derive(Deserialize, Default)]
struct Cursor {
    after: Option<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Registration {
    label: String,
    definition: Package,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Package {
    manifest: Manifest,
    files: BTreeMap<String, String>,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Manifest {
    api: u8,
    entry: String,
    #[serde(default)]
    scopes: Vec<String>,
    #[serde(default)]
    origins: Vec<String>,
    sha256: String,
    bytes: usize,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Run {
    version: String,
    check: Option<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Version {
    version: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Stop {
    version_id: String,
    release_id: String,
}

fn invalid(message: &str) -> AppError {
    AppError::BadRequest(message.into())
}

fn unavailable() -> AppError {
    AppError::NotFound("ZAP app unavailable".into())
}

fn require_existing_app(app: &Value) -> Result<(), AppError> {
    if !app["deleted_at"].is_null() {
        return Err(unavailable());
    }
    Ok(())
}

// Keep reads and the administrator stop endpoint available for legacy releases.
fn require_editable_app(app: &Value) -> Result<(), AppError> {
    require_existing_app(app)?;
    super::management::standard_app_is_read_only(app)
}

fn identifier(value: &str) -> bool {
    (1..=64).contains(&value.len())
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
}

fn https_url(value: &str) -> Option<reqwest::Url> {
    let url = reqwest::Url::parse(value).ok()?;
    let host = url.domain()?;
    (url.scheme() == "https"
        && url.port().is_none()
        && url.username().is_empty()
        && url.password().is_none()
        && url.fragment().is_none()
        && host.contains('.')
        && !host.ends_with('.'))
    .then_some(url)
}

impl Package {
    fn validate(&self) -> Result<(), AppError> {
        let m = &self.manifest;
        let scopes: HashSet<_> = m.scopes.iter().collect();
        if m.api != 2
            || !self.valid_bundle()
            || scopes.len() != m.scopes.len()
            || m.scopes.iter().any(|scope| {
                !matches!(
                    scope.as_str(),
                    "network"
                        | "profile"
                        | "clipboard"
                        | "location"
                        | "media"
                        | "share"
                        | "notify"
                        | "login"
                )
            })
            || m.origins.len() > 8
            || (!m.origins.is_empty() && !m.scopes.iter().any(|scope| scope == "network"))
            || m.origins.iter().collect::<HashSet<_>>().len() != m.origins.len()
            || m.origins.iter().any(|origin| {
                https_url(origin).is_none_or(|url| url.origin().ascii_serialization() != *origin)
            })
        {
            return Err(invalid("Invalid ZAP package manifest or script integrity"));
        }
        Ok(())
    }

    fn valid_bundle(&self) -> bool {
        let m = &self.manifest;
        if !(1..=256).contains(&self.files.len())
            || !m.entry.ends_with(".html")
            || !self.files.contains_key(&m.entry)
        {
            return false;
        }
        let mut bytes = 0;
        let mut index = String::new();
        for (path, data) in &self.files {
            if path.len() > 240
                || !path
                    .split('/')
                    .all(|part| identifier(part) && !matches!(part, "." | ".."))
                || !path.rsplit_once('.').is_some_and(|(_, ext)| {
                    matches!(
                        ext,
                        "html"
                            | "css"
                            | "js"
                            | "mjs"
                            | "json"
                            | "svg"
                            | "png"
                            | "jpg"
                            | "jpeg"
                            | "webp"
                            | "gif"
                            | "avif"
                            | "woff"
                            | "woff2"
                            | "ttf"
                            | "mp3"
                            | "mp4"
                            | "wasm"
                    )
                })
            {
                return false;
            }
            let Ok(data) = STANDARD.decode(data) else {
                return false;
            };
            if path == &m.entry && data.is_empty() {
                return false;
            }
            bytes += data.len();
            if bytes > 4 * 1024 * 1024 {
                return false;
            }
            use std::fmt::Write;
            let digest = Sha256::digest(&data)
                .iter()
                .map(|byte| format!("{byte:02x}"))
                .collect::<String>();
            let _ = writeln!(index, "{path}\n{digest}");
        }
        bytes > 0 && bytes == m.bytes && hash(&index) == m.sha256
    }
}

impl Manifest {
    fn require_scope(&self, scope: &str) -> Result<(), AppError> {
        if self.scopes.iter().any(|declared| declared == scope) {
            Ok(())
        } else {
            Err(AppError::Forbidden("ZAP scope was not declared".into()))
        }
    }
}

fn page(mut rows: Vec<Value>, key: &str) -> Value {
    let more = rows.len() > PAGE_SIZE;
    rows.truncate(PAGE_SIZE);
    let next = if more {
        rows.last()
            .and_then(|row| row[key].as_str())
            .map(str::to_owned)
    } else {
        None
    };
    json!({ "items": rows, "next": next })
}

fn cursor(input: Cursor) -> Result<String, AppError> {
    input.after.map_or_else(
        || Ok(String::new()),
        |after| {
            uuid::Uuid::parse_str(&after)
                .map(|id| id.to_string())
                .map_err(|_| invalid("Invalid cursor"))
        },
    )
}

async fn catalog(
    State(s): State<AppState>,
    actor: AuthUser,
    Query(input): Query<Cursor>,
) -> Result<Json<Value>, AppError> {
    let after = cursor(input)?;
    let mut db = s.db.clone();
    let mut tx = db.transaction().await?;
    human(&mut tx, &actor).await?;
    let candidates = query(&mut tx, "WITH candidates AS MATERIALIZED (
        SELECT app_id,version_id,installation_revision FROM zap_releases WHERE app_id>$1 ORDER BY app_id LIMIT 51
    ) SELECT json_build_object('id',c.app_id,'version',c.version_id,'name',a.name,'description',a.description,'icon_url',a.icon_url,
        'available',a.status='installed' AND COALESCE(i.active AND i.scopes::jsonb ? 'ui:write' AND i.revision=c.installation_revision,false),
        'consented',u.user_id IS NOT NULL)::text
    FROM candidates c INNER JOIN apps a ON a.id=c.app_id LEFT JOIN app_installations i ON i.app_id=c.app_id
    LEFT JOIN zap_consents u ON u.app_id=c.app_id AND u.version_id=c.version_id AND u.user_id=$2 ORDER BY c.app_id",
        &[&after,&actor.id]).await?;
    let result = page(candidates, "id");
    let items = result["items"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|row| row["available"] == true)
        .collect::<Vec<_>>();
    Ok(Json(json!({"items":items,"next":result["next"]})))
}

async fn detail(
    State(s): State<AppState>,
    actor: AuthUser,
    Path(app): Path<String>,
) -> Result<Json<Value>, AppError> {
    let mut db = s.db.clone();
    let mut tx = db.transaction().await?;
    human(&mut tx, &actor).await?;
    Ok(Json(one(&mut tx, "SELECT json_build_object('id',a.id,'name',a.name,'description',a.description,'icon_url',a.icon_url,'version',r.version_id,'consented',c.user_id IS NOT NULL,
        'scopes',COALESCE(v.manifest, v.definition::jsonb -> 'manifest') -> 'scopes',
        'origins',COALESCE(v.manifest, v.definition::jsonb -> 'manifest') -> 'origins')::text
        FROM apps a JOIN app_installations i ON i.app_id=a.id JOIN zap_releases r ON r.app_id=a.id
        JOIN zap_versions v ON v.app_id=r.app_id AND v.id=r.version_id
        LEFT JOIN zap_consents c ON c.app_id=r.app_id AND c.version_id=r.version_id AND c.user_id=$2
        WHERE a.id=$1 AND a.status='installed' AND i.active AND i.scopes::jsonb ? 'ui:write' AND r.installation_revision=i.revision", &[&app,&actor.id]).await?))
}

async fn versions(
    State(s): State<AppState>,
    actor: AuthUser,
    Path(app): Path<String>,
    Query(input): Query<Cursor>,
) -> Result<Json<Value>, AppError> {
    let after = cursor(input)?;
    let mut db = s.db.clone();
    let mut tx = db.transaction().await?;
    require_existing_app(&can_view(&mut tx, &s, &actor, &app).await?)?;
    let rows = query(
        &mut tx,
        "SELECT json_build_object('id',v.id,'label',v.label,'status',v.status,
        'published',COALESCE(r.version_id=v.id AND a.status='installed' AND i.active
            AND i.scopes::jsonb ? 'ui:write' AND i.revision=r.installation_revision,false),
        'release_id',CASE WHEN r.version_id=v.id THEN r.release_id END)::text
        FROM zap_versions v
        JOIN apps a ON a.id=v.app_id
        LEFT JOIN app_installations i ON i.app_id=v.app_id
        LEFT JOIN zap_releases r ON r.app_id=v.app_id
        WHERE v.app_id=$1 AND v.id>$2 ORDER BY v.id LIMIT 51",
        &[&app, &after],
    )
    .await?;
    Ok(Json(page(rows, "id")))
}

async fn register(
    State(s): State<AppState>,
    actor: AuthUser,
    Path(app): Path<String>,
    Json(input): Json<Registration>,
) -> Result<Json<Value>, AppError> {
    input.definition.validate()?;
    if input.label.contains('\0') {
        return Err(invalid("Version labels cannot contain NUL"));
    }
    if input.label.trim().is_empty() || input.label.chars().count() > 80 {
        return Err(invalid("Enter a version label of at most 80 characters"));
    }
    let manifest = serde_json::to_string(&input.definition.manifest)
        .map_err(|e| AppError::Internal(e.into()))?;
    let definition =
        serde_json::to_string(&input.definition).map_err(|e| AppError::Internal(e.into()))?;
    if definition.len() > MAX_REGISTRATION_BYTES {
        return Err(invalid("ZAP version exceeds its encoded size limit"));
    }
    let mut db = s.db.clone();
    let mut tx = db.transaction().await?;
    require_editable_app(&can_manage(&mut tx, &s, &actor, &app).await?)?;
    // can_manage holds the App row lock until commit, including across replicas.
    let limit = MAX_VERSIONS_PER_APP.to_string();
    let full = one(
        &mut tx,
        "SELECT to_json(count(*) >= $2::text::bigint)::text
         FROM (SELECT 1 FROM zap_versions WHERE app_id=$1 ORDER BY id LIMIT $2::text::bigint) versions",
        &[&app, &limit],
    )
    .await?;
    if full
        .as_bool()
        .ok_or_else(|| AppError::Internal(anyhow::anyhow!("Invalid ZAP version count result")))?
    {
        return Err(AppError::Conflict(format!(
            "A ZAP App can store at most {MAX_VERSIONS_PER_APP} versions"
        )));
    }
    let id = uuid::Uuid::new_v4().to_string();
    toasty::sql::statement(
        "INSERT INTO zap_versions(app_id,id,label,definition,manifest) VALUES($1,$2,$3,$4,$5::text::jsonb)",
    )
    .bind(&app)
    .bind(id.as_str())
    .bind(input.label)
    .bind(definition)
    .bind(manifest)
    .exec(&mut tx)
    .await?;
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
    let row = one(&mut tx, "SELECT json_build_object('status',status)::text FROM zap_versions WHERE app_id=$1 AND id=$2", &[&app,&version]).await?;
    let status = row["status"].as_str().unwrap_or_default();
    match (operation.as_str(), status) {
        ("submit", "draft") => {
            toasty::sql::statement(
                "UPDATE zap_versions SET status='pending' WHERE app_id=$1 AND id=$2",
            )
            .bind(&app)
            .bind(&version)
            .exec(&mut tx)
            .await?;
        }
        ("approve" | "reject", "pending") => {
            let next = if operation == "approve" {
                "approved"
            } else {
                "rejected"
            };
            toasty::sql::statement(
                "UPDATE zap_versions SET status=$3,reviewed_at=now() WHERE app_id=$1 AND id=$2",
            )
            .bind(&app)
            .bind(&version)
            .bind(next)
            .exec(&mut tx)
            .await?;
        }
        ("publish", "approved") if zoo_app["status"] == "installed" => {
            let installation = one(&mut tx, "SELECT json_build_object('revision',revision)::text FROM app_installations WHERE app_id=$1 AND active AND scopes::jsonb ? 'ui:write'", &[&app]).await?;
            let revision = installation["revision"].as_i64().ok_or_else(unavailable)? as i32;
            toasty::sql::statement("INSERT INTO zap_releases(app_id,version_id,installation_revision) VALUES($1,$2,$3)
                ON CONFLICT(app_id) DO UPDATE SET version_id=EXCLUDED.version_id,installation_revision=EXCLUDED.installation_revision,release_id=EXCLUDED.release_id")
                .bind(&app).bind(&version).bind(revision).exec(&mut tx).await?;
        }
        _ => {
            return Err(AppError::Conflict(
                "ZAP version is not eligible for this operation".into(),
            ));
        }
    }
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
    let deleted = query(
        &mut tx,
        "DELETE FROM zap_releases WHERE app_id=$1 AND version_id=$2 AND release_id::text=$3 RETURNING '{}'::text",
        &[&app, &input.version_id, &input.release_id],
    )
    .await?;
    if deleted.is_empty() {
        return Err(AppError::Conflict("ZAP publication changed".into()));
    }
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
    Ok(Json(one(&mut tx,
        "SELECT COALESCE(manifest, definition::jsonb -> 'manifest')::text FROM zap_versions WHERE app_id=$1 AND id=$2",
        &[&app, &version],
    ).await?))
}

fn decode<T: serde::de::DeserializeOwned>(row: &Value) -> Result<T, AppError> {
    serde_json::from_str(row["definition"].as_str().ok_or_else(unavailable)?)
        .map_err(|e| AppError::Internal(e.into()))
}

async fn preview(
    State(s): State<AppState>,
    actor: AuthUser,
    Path((app, version)): Path<(String, String)>,
) -> Result<Json<Value>, AppError> {
    let mut db = s.db.clone();
    let mut tx = db.transaction().await?;
    require_existing_app(&can_view(&mut tx, &s, &actor, &app).await?)?;
    let row = one(&mut tx, "SELECT json_build_object('definition',definition)::text FROM zap_versions WHERE app_id=$1 AND id=$2", &[&app,&version]).await?;
    let package: Package = decode(&row)?;
    Ok(Json(
        json!({ "package": package, "web_origin": s.config.web_origin }),
    ))
}

const LIVE_TABLES: &str = "FROM apps a JOIN app_installations i ON i.app_id=a.id
    JOIN zap_releases r ON r.app_id=a.id
    JOIN zap_versions v ON v.app_id=r.app_id AND v.id=r.version_id";
const LIVE: &str = "WHERE a.id=$1 AND r.version_id=$2 AND v.status='approved'
    AND a.status='installed' AND i.active AND i.scopes::jsonb ? 'ui:write'
    AND r.installation_revision=i.revision AND i.revision=a.revision";

async fn run(
    State(s): State<AppState>,
    actor: AuthUser,
    Path(app): Path<String>,
    Json(input): Json<Run>,
) -> Result<Json<Value>, AppError> {
    if let Some(scope) = input.check {
        let manifest: Manifest =
            live_version(&s, &actor, &app, &input.version, VersionField::Manifest)
                .await?
                .0;
        if scope != "runtime" {
            manifest.require_scope(&scope)?;
        }
        return Ok(Json(json!({})));
    }
    let package: Package = live_version(&s, &actor, &app, &input.version, VersionField::Bundle)
        .await?
        .0;
    Ok(Json(
        json!({ "package": package, "web_origin": s.config.web_origin }),
    ))
}

enum VersionField {
    Bundle,
    Manifest,
}

async fn live_version<T: serde::de::DeserializeOwned>(
    s: &AppState,
    actor: &AuthUser,
    app: &str,
    version: &str,
    field: VersionField,
) -> Result<(T, Authorization), AppError> {
    let mut db = s.db.clone();
    let mut tx = db.transaction().await?;
    human(&mut tx, actor).await?;
    let projection = match field {
        VersionField::Bundle => "v.definition",
        VersionField::Manifest => "COALESCE(v.manifest, v.definition::jsonb -> 'manifest')::text",
    };
    let row = one(
        &mut tx,
        &format!("SELECT json_build_object('definition',{projection},'release',r.release_id,'consent',c.xmin::text,'approval',extract(epoch from i.authorized_at)::text)::text {}", authorized()),
        &[app, version, &actor.id],
    ).await?;
    Ok((
        decode(&row)?,
        serde_json::from_value(row).map_err(|e| AppError::Internal(e.into()))?,
    ))
}

// xmin is compared only within one bounded (10 s) request, never persisted or
// accepted from a client. Re-consenting must not revive a pending operation.
#[derive(Deserialize)]
struct Authorization {
    release: String,
    consent: String,
    approval: String,
}

fn authorized() -> String {
    format!(
        "{LIVE_TABLES} JOIN zap_consents c ON c.app_id=r.app_id AND c.version_id=r.version_id {LIVE} AND c.user_id=$3"
    )
}

impl Authorization {
    async fn recheck(
        &self,
        s: &AppState,
        actor: &AuthUser,
        app: &str,
        version: &str,
    ) -> Result<(), AppError> {
        let mut db = s.db.clone();
        let mut tx = db.transaction().await?;
        human(&mut tx, actor).await?;
        one(
            &mut tx,
            &format!(
                "SELECT '{{}}'::text {} AND r.release_id::text=$4 AND c.xmin::text=$5 AND extract(epoch from i.authorized_at)::text=$6",
                authorized()
            ),
            &[app, version, &actor.id, &self.release, &self.consent,&self.approval],
        )
        .await?;
        Ok(())
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Network {
    version: String,
    url: String,
    method: String,
    body: Option<String>,
    content_type: Option<String>,
}

async fn network(
    State(s): State<AppState>,
    actor: AuthUser,
    Path(app): Path<String>,
    Json(input): Json<Network>,
) -> Result<Json<Value>, AppError> {
    use base64::{Engine, engine::general_purpose::STANDARD};
    use std::time::Duration;

    const MAX_BYTES: usize = 256 * 1024;
    let (manifest, authorization): (Manifest, _) =
        live_version(&s, &actor, &app, &input.version, VersionField::Manifest).await?;
    manifest.require_scope("network")?;
    let url = https_url(&input.url)
        .filter(|_| input.url.len() <= 2048)
        .ok_or_else(|| invalid("An HTTPS URL on port 443 is required"))?;
    if !manifest
        .origins
        .contains(&url.origin().ascii_serialization())
    {
        return Err(AppError::Forbidden(
            "ZAP destination was not approved".into(),
        ));
    }
    let method = match input.method.as_str() {
        "GET" => reqwest::Method::GET,
        "POST" => reqwest::Method::POST,
        "PUT" => reqwest::Method::PUT,
        "PATCH" => reqwest::Method::PATCH,
        "DELETE" => reqwest::Method::DELETE,
        _ => return Err(invalid("Unsupported request method")),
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
        _ => return Err(invalid("Unsupported request content type")),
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
        return Err(invalid("GET does not accept a body"));
    }
    let recheck = || authorization.recheck(&s, &actor, &app, &input.version);
    let _slot = outbound_slot(&actor.id, &app)?;
    let response = tokio::time::timeout(Duration::from_secs(10), async {
        let client = crate::activitypub::transport::safe_client(&url).await?;
        let mut request = client.request(method, url);
        if let Some(body) = body {
            request = request.header("content-type", content_type).body(body);
        }
        let upstream = || AppError::BadGateway("ZAP upstream request failed".into());
        recheck().await?;
        let mut reply = request.send().await.map_err(|_| upstream())?;
        if reply.status().is_redirection() {
            return Err(AppError::BadGateway("ZAP redirects are disabled".into()));
        }
        let status = reply.status().as_u16();
        let content_type = reply.headers().get("content-type")
            .and_then(|value| value.to_str().ok()).unwrap_or("").to_owned();
        let mut bytes = Vec::new();
        while let Some(chunk) = reply.chunk().await.map_err(|_| upstream())? {
            if bytes.len() + chunk.len() > MAX_BYTES {
                return Err(AppError::BadGateway("ZAP response exceeds 256 KiB".into()));
            }
            bytes.extend_from_slice(&chunk);
        }
        recheck().await?;
        Ok(Json(json!({ "status": status, "contentType": content_type, "body": STANDARD.encode(bytes) })))
    }).await.map_err(|_| AppError::BadGateway("ZAP upstream request timed out".into()))??;
    Ok(response)
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Socket {
    version: String,
    url: String,
    #[serde(default)]
    messages: Vec<String>,
    receive: usize,
}

fn socket_url(value: &str, origins: &[String]) -> Result<reqwest::Url, AppError> {
    let mut target = value
        .strip_prefix("wss://")
        .filter(|_| value.len() <= 2048)
        .and_then(|rest| https_url(&format!("https://{rest}")))
        .ok_or_else(|| invalid("A WSS URL on port 443 is required"))?;
    if !origins.contains(&target.origin().ascii_serialization()) {
        return Err(AppError::Forbidden(
            "ZAP destination was not approved".into(),
        ));
    }
    target
        .set_scheme("wss")
        .map_err(|_| invalid("Invalid WSS URL"))?;
    Ok(target)
}

async fn socket(
    State(s): State<AppState>,
    actor: AuthUser,
    Path(app): Path<String>,
    Json(input): Json<Socket>,
) -> Result<Json<Value>, AppError> {
    use std::time::Duration;

    const FRAME_BYTES: usize = 32 * 1024;
    // Leave room for the URL and RPC envelope within the mobile bridge's 400,000 bytes.
    const MESSAGE_LIST_BYTES: usize = 384_000;
    let (manifest, authorization): (Manifest, _) =
        live_version(&s, &actor, &app, &input.version, VersionField::Manifest).await?;
    manifest.require_scope("network")?;
    let target = socket_url(&input.url, &manifest.origins)?;
    if !(1..=8).contains(&input.receive)
        || input.messages.len() > 8
        || input.messages.iter().any(|text| text.len() > FRAME_BYTES)
        || serde_json::to_vec(&input.messages)
            .map_err(|_| invalid("Invalid ZAP socket messages"))?
            .len()
            > MESSAGE_LIST_BYTES
    {
        return Err(invalid("ZAP socket message limit exceeded"));
    }
    let recheck = || authorization.recheck(&s, &actor, &app, &input.version);
    let _slot = outbound_slot(&actor.id, &app)?;
    let result = tokio::time::timeout(Duration::from_secs(10), async {
        let host = target
            .domain()
            .ok_or_else(|| invalid("A DNS hostname is required"))?;
        let addresses = crate::activitypub::transport::resolve_public_https(host).await?;
        let gateway = || AppError::BadGateway("ZAP upstream socket failed".into());
        recheck().await?;
        let tcp = tokio::net::TcpStream::connect(addresses.as_slice())
            .await
            .map_err(|_| gateway())?;
        let config = WebSocketConfig::default()
            .max_message_size(Some(FRAME_BYTES))
            .max_frame_size(Some(FRAME_BYTES));
        recheck().await?;
        let (mut socket, _) = tokio_tungstenite::client_async_tls_with_config(
            target.as_str(),
            tcp,
            Some(config),
            Some(tokio_tungstenite::Connector::Rustls(
                SOCKET_TLS.as_ref().map_err(|_| gateway())?.clone(),
            )),
        )
        .await
        .map_err(|_| gateway())?;
        for text in input.messages {
            recheck().await?;
            socket
                .send(Message::Text(text.into()))
                .await
                .map_err(|_| gateway())?;
        }
        let messages = receive_messages(&mut socket, input.receive)
            .await
            .map_err(|_| gateway())?;
        let _ = socket.close(None).await;
        recheck().await?;
        Ok::<_, AppError>(Json(json!({ "messages": messages })))
    })
    .await
    .map_err(|_| AppError::BadGateway("ZAP upstream socket timed out".into()))??;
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

async fn consent(
    State(s): State<AppState>,
    actor: AuthUser,
    Path(app): Path<String>,
    Json(input): Json<Version>,
) -> Result<Json<Value>, AppError> {
    let mut db = s.db.clone();
    let mut tx = db.transaction().await?;
    human(&mut tx, &actor).await?;
    // Zoo App management locks the app before its installation. Use the same
    // order so consenting and republishing cannot lock the two in reverse.
    one(
        &mut tx,
        "SELECT '{}'::text FROM apps WHERE id=$1 FOR SHARE",
        &[&app],
    )
    .await?;
    one(
        &mut tx,
        &format!("SELECT '{{}}'::text {LIVE_TABLES} {LIVE} FOR SHARE OF i,r"),
        &[&app, &input.version],
    )
    .await?;
    toasty::sql::statement("INSERT INTO zap_consents(app_id,version_id,user_id) VALUES($1,$2,$3) ON CONFLICT DO NOTHING")
        .bind(app).bind(input.version).bind(&actor.id).exec(&mut tx).await?;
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
    toasty::sql::statement(
        "DELETE FROM zap_consents WHERE app_id=$1 AND version_id=$2 AND user_id=$3",
    )
    .bind(app)
    .bind(input.version)
    .bind(actor.id)
    .exec(&mut tx)
    .await?;
    tx.commit().await?;
    Ok(Json(json!({})))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    #[ignore = "requires migrated PostgreSQL"]
    async fn pending_operation_cannot_cross_reconsent_or_republication() -> anyhow::Result<()> {
        let config = crate::config::Config::from_env();
        let mut db = crate::db::init_db(&config.database_url).await?;
        let state = AppState::new(db.clone(), config);
        let id = uuid::Uuid::new_v4().to_string();
        let user = AuthUser {
            id: id.clone(),
            user_name: id.clone(),
            display_name: id.clone(),
        };
        crate::auth::test_actor(&mut db, &id).await?;
        let mut tx = db.transaction().await?;
        super::super::test_ui_installation(&mut tx, &id).await?;
        for sql in [
            "INSERT INTO zap_versions(app_id,id,label,definition,status) VALUES($1,$1,$1,'{}','approved')",
            "INSERT INTO zap_releases(app_id,version_id,installation_revision) VALUES($1,$1,1)",
            "INSERT INTO zap_consents(app_id,version_id,user_id) VALUES($1,$1,$1)",
        ] {
            toasty::sql::statement(sql)
                .bind(id.as_str())
                .exec(&mut tx)
                .await?;
        }
        tx.commit().await?;
        let authorize = || live_version::<Value>(&state, &user, &id, &id, VersionField::Bundle);
        let (_, old) = authorize().await?;
        old.recheck(&state, &user, &id, &id).await?;
        toasty::sql::statement("DELETE FROM zap_consents WHERE app_id=$1")
            .bind(id.as_str())
            .exec(&mut db)
            .await?;
        assert!(matches!(
            old.recheck(&state, &user, &id, &id).await,
            Err(AppError::NotFound(_))
        ));
        toasty::sql::statement(
            "INSERT INTO zap_consents(app_id,version_id,user_id) VALUES($1,$1,$1)",
        )
        .bind(id.as_str())
        .exec(&mut db)
        .await?;
        let (_, current) = authorize().await?;
        assert!(matches!(
            old.recheck(&state, &user, &id, &id).await,
            Err(AppError::NotFound(_))
        ));
        current.recheck(&state, &user, &id, &id).await?;
        toasty::sql::statement(
            "UPDATE zap_releases SET release_id=gen_random_uuid() WHERE app_id=$1",
        )
        .bind(id.as_str())
        .exec(&mut db)
        .await?;
        assert!(matches!(
            current.recheck(&state, &user, &id, &id).await,
            Err(AppError::NotFound(_))
        ));
        let (_, before_disable) = authorize().await?;
        super::super::test_reapprove(&mut db, &id).await?;
        assert!(matches!(
            before_disable.recheck(&state, &user, &id, &id).await,
            Err(AppError::NotFound(_))
        ));
        authorize().await?;
        Ok(())
    }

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
    fn socket_uses_an_explicit_tls_provider() {
        let config = SOCKET_TLS.as_ref().expect("valid TLS configuration");
        assert!(!config.crypto_provider().cipher_suites.is_empty());
    }

    #[test]
    fn outbound_slots_bound_each_user_and_each_app() {
        let slots: Vec<_> = ["one", "two", "three", "four"]
            .into_iter()
            .map(|app| outbound_slot("single-user", app).unwrap())
            .collect();
        assert!(matches!(
            outbound_slot("single-user", "five"),
            Err(AppError::RateLimited)
        ));
        let app_slots: Vec<_> = ["one", "two", "three", "four"]
            .into_iter()
            .map(|user| outbound_slot(user, "single-app").unwrap())
            .collect();
        assert!(matches!(
            outbound_slot("five", "single-app"),
            Err(AppError::RateLimited)
        ));
        drop(slots);
        drop(app_slots);
        assert!(outbound_slot("single-user", "single-app").is_ok());
    }
}
