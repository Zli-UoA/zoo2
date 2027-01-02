//! ZAP packages, releases, and consent under an authorized Zoo App installation.
mod error;
mod outbound;
mod rows;

use base64::{Engine, engine::general_purpose::STANDARD};
pub use error::Error;
pub use outbound::{
    Network, NetworkWithHeaders, RequestHeaders, Socket, Transport, network, network_with_headers,
    socket,
};
use rows::{one, query};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, HashSet};
use toasty::{Db, Transaction};

pub const MAX_REGISTRATION_BYTES: usize = 6 * 1024 * 1024;
const MAX_VERSIONS_PER_APP: i64 = 64;
const PAGE_SIZE: usize = 50;
#[derive(Deserialize, Default)]
pub struct Cursor {
    after: Option<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Registration {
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
pub struct Run {
    pub version: String,
    pub check: Option<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Version {
    pub version: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Stop {
    pub version_id: String,
    pub release_id: String,
}

fn invalid(message: &str) -> Error {
    Error::BadRequest(message.into())
}

fn unavailable() -> Error {
    Error::NotFound("ZAP app unavailable".into())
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

fn sha256_hex(bytes: &[u8]) -> String {
    Sha256::digest(bytes)
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

impl Package {
    fn validate(&self) -> Result<(), Error> {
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
            let digest = sha256_hex(&data);
            let _ = writeln!(index, "{path}\n{digest}");
        }
        bytes > 0 && bytes == m.bytes && sha256_hex(index.as_bytes()) == m.sha256
    }
}

impl Manifest {
    fn require_scope(&self, scope: &str) -> Result<(), Error> {
        if self.scopes.iter().any(|declared| declared == scope) {
            Ok(())
        } else {
            Err(Error::Forbidden("ZAP scope was not declared".into()))
        }
    }
}

fn page(mut rows: Vec<Value>, key: &str) -> (Vec<Value>, Option<String>) {
    let more = rows.len() > PAGE_SIZE;
    rows.truncate(PAGE_SIZE);
    let next = if more {
        rows.last()
            .and_then(|row| row[key].as_str())
            .map(str::to_owned)
    } else {
        None
    };
    (rows, next)
}

pub fn cursor(input: Cursor) -> Result<String, Error> {
    input.after.map_or_else(
        || Ok(String::new()),
        |after| {
            uuid::Uuid::parse_str(&after)
                .map(|id| id.to_string())
                .map_err(|_| invalid("Invalid cursor"))
        },
    )
}

pub async fn catalog(tx: &mut Transaction<'_>, after: &str, user: &str) -> Result<Value, Error> {
    let candidates = query(tx, "WITH candidates AS MATERIALIZED (
        SELECT app_id,version_id,installation_revision FROM zap_releases WHERE app_id>$1 ORDER BY app_id LIMIT 51
    ) SELECT json_build_object('id',c.app_id,'version',c.version_id,'name',a.name,'description',a.description,'icon_url',a.icon_url,
        'available',a.status='installed' AND COALESCE(i.active AND i.scopes::jsonb ? 'ui:write' AND i.revision=c.installation_revision,false),
        'consented',u.user_id IS NOT NULL)::text
    FROM candidates c INNER JOIN apps a ON a.id=c.app_id LEFT JOIN app_installations i ON i.app_id=c.app_id
    LEFT JOIN zap_consents u ON u.app_id=c.app_id AND u.version_id=c.version_id AND u.user_id=$2 ORDER BY c.app_id",
        &[after,user]).await?;
    let (mut items, next) = page(candidates, "id");
    items.retain(|row| row["available"] == true);
    Ok(json!({"items":items,"next":next}))
}

pub async fn detail(tx: &mut Transaction<'_>, app: &str, user: &str) -> Result<Value, Error> {
    one(tx, "SELECT json_build_object('id',a.id,'name',a.name,'description',a.description,'icon_url',a.icon_url,'version',r.version_id,'consented',c.user_id IS NOT NULL,
        'scopes',COALESCE(v.manifest, v.definition::jsonb -> 'manifest') -> 'scopes',
        'origins',COALESCE(v.manifest, v.definition::jsonb -> 'manifest') -> 'origins')::text
        FROM apps a JOIN app_installations i ON i.app_id=a.id JOIN zap_releases r ON r.app_id=a.id
        JOIN zap_versions v ON v.app_id=r.app_id AND v.id=r.version_id
        LEFT JOIN zap_consents c ON c.app_id=r.app_id AND c.version_id=r.version_id AND c.user_id=$2
        WHERE a.id=$1 AND a.status='installed' AND i.active AND i.scopes::jsonb ? 'ui:write' AND r.installation_revision=i.revision", &[app,user]).await
}

pub async fn versions(tx: &mut Transaction<'_>, app: &str, after: &str) -> Result<Value, Error> {
    let rows = query(
        tx,
        "SELECT json_build_object('id',v.id,'label',v.label,'status',v.status,
        'published',COALESCE(r.version_id=v.id AND a.status='installed' AND i.active
            AND i.scopes::jsonb ? 'ui:write' AND i.revision=r.installation_revision,false),
        'release_id',CASE WHEN r.version_id=v.id THEN r.release_id END)::text
        FROM zap_versions v
        JOIN apps a ON a.id=v.app_id
        LEFT JOIN app_installations i ON i.app_id=v.app_id
        LEFT JOIN zap_releases r ON r.app_id=v.app_id
        WHERE v.app_id=$1 AND v.id>$2 ORDER BY v.id LIMIT 51",
        &[app, after],
    )
    .await?;
    let (items, next) = page(rows, "id");
    Ok(json!({"items":items,"next":next}))
}

pub struct ValidatedRegistration {
    label: String,
    definition: String,
    manifest: String,
}

impl Registration {
    pub fn validate(self) -> Result<ValidatedRegistration, Error> {
        self.definition.validate()?;
        if self.label.contains('\0') {
            return Err(invalid("Version labels cannot contain NUL"));
        }
        if self.label.trim().is_empty() || self.label.chars().count() > 80 {
            return Err(invalid("Enter a version label of at most 80 characters"));
        }
        let manifest = serde_json::to_string(&self.definition.manifest)
            .map_err(|e| Error::Internal(e.into()))?;
        let definition =
            serde_json::to_string(&self.definition).map_err(|e| Error::Internal(e.into()))?;
        if definition.len() > MAX_REGISTRATION_BYTES {
            return Err(invalid("ZAP version exceeds its encoded size limit"));
        }
        Ok(ValidatedRegistration {
            label: self.label,
            definition,
            manifest,
        })
    }
}

pub async fn register(
    tx: &mut Transaction<'_>,
    app: &str,
    input: ValidatedRegistration,
) -> Result<String, Error> {
    // can_manage holds the App row lock until commit, including across replicas.
    let limit = MAX_VERSIONS_PER_APP.to_string();
    let full = one(
        tx,
        "SELECT to_json(count(*) >= $2::text::bigint)::text
         FROM (SELECT 1 FROM zap_versions WHERE app_id=$1 ORDER BY id LIMIT $2::text::bigint) versions",
        &[app, &limit],
    )
    .await?;
    if full
        .as_bool()
        .ok_or_else(|| Error::Internal(anyhow::anyhow!("Invalid ZAP version count result")))?
    {
        return Err(Error::Conflict(format!(
            "A ZAP App can store at most {MAX_VERSIONS_PER_APP} versions"
        )));
    }
    let id = uuid::Uuid::new_v4().to_string();
    toasty::sql::statement(
        "INSERT INTO zap_versions(app_id,id,label,definition,manifest) VALUES($1,$2,$3,$4,$5::text::jsonb)",
    )
    .bind(app)
    .bind(id.as_str())
    .bind(input.label)
    .bind(input.definition)
    .bind(input.manifest)
    .exec(tx)
    .await?;
    Ok(id)
}

pub async fn change(
    tx: &mut Transaction<'_>,
    app: &str,
    version: &str,
    operation: &str,
    installed: bool,
) -> Result<(), Error> {
    let row = one(tx, "SELECT json_build_object('status',status)::text FROM zap_versions WHERE app_id=$1 AND id=$2", &[app,version]).await?;
    let status = row["status"].as_str().unwrap_or_default();
    match (operation, status) {
        ("submit", "draft") => {
            toasty::sql::statement(
                "UPDATE zap_versions SET status='pending' WHERE app_id=$1 AND id=$2",
            )
            .bind(app)
            .bind(version)
            .exec(tx)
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
            .bind(app)
            .bind(version)
            .bind(next)
            .exec(tx)
            .await?;
        }
        ("publish", "approved") if installed => {
            let installation = one(tx, "SELECT json_build_object('revision',revision)::text FROM app_installations WHERE app_id=$1 AND active AND scopes::jsonb ? 'ui:write'", &[app]).await?;
            let revision = installation["revision"].as_i64().ok_or_else(unavailable)? as i32;
            toasty::sql::statement("INSERT INTO zap_releases(app_id,version_id,installation_revision) VALUES($1,$2,$3)
                ON CONFLICT(app_id) DO UPDATE SET version_id=EXCLUDED.version_id,installation_revision=EXCLUDED.installation_revision,release_id=EXCLUDED.release_id")
                .bind(app).bind(version).bind(revision).exec(tx).await?;
        }
        _ => {
            return Err(Error::Conflict(
                "ZAP version is not eligible for this operation".into(),
            ));
        }
    }
    Ok(())
}

pub async fn stop(tx: &mut Transaction<'_>, app: &str, input: &Stop) -> Result<(), Error> {
    let deleted = query(
        tx,
        "DELETE FROM zap_releases WHERE app_id=$1 AND version_id=$2 AND release_id::text=$3 RETURNING '{}'::text",
        &[app, &input.version_id, &input.release_id],
    )
    .await?;
    if deleted.is_empty() {
        return Err(Error::Conflict("ZAP publication changed".into()));
    }
    Ok(())
}

pub async fn review_manifest(
    tx: &mut Transaction<'_>,
    app: &str,
    version: &str,
) -> Result<Value, Error> {
    one(tx,
        "SELECT COALESCE(manifest, definition::jsonb -> 'manifest')::text FROM zap_versions WHERE app_id=$1 AND id=$2",
        &[app, version],
    ).await
}

fn decode<T: serde::de::DeserializeOwned>(row: &Value) -> Result<T, Error> {
    serde_json::from_str(row["definition"].as_str().ok_or_else(unavailable)?)
        .map_err(|e| Error::Internal(e.into()))
}

pub async fn preview(
    tx: &mut Transaction<'_>,
    app: &str,
    version: &str,
    web_origin: Option<&str>,
) -> Result<Value, Error> {
    let row = one(tx, "SELECT json_build_object('definition',definition)::text FROM zap_versions WHERE app_id=$1 AND id=$2", &[app,version]).await?;
    let package: Package = decode(&row)?;
    Ok(json!({ "package": package, "web_origin": web_origin }))
}

const LIVE_TABLES: &str = "FROM apps a JOIN app_installations i ON i.app_id=a.id
    JOIN zap_releases r ON r.app_id=a.id
    JOIN zap_versions v ON v.app_id=r.app_id AND v.id=r.version_id";
const LIVE: &str = "WHERE a.id=$1 AND r.version_id=$2 AND v.status='approved'
    AND a.status='installed' AND i.active AND i.scopes::jsonb ? 'ui:write'
    AND r.installation_revision=i.revision AND i.revision=a.revision";

pub async fn run(
    tx: &mut Transaction<'_>,
    app: &str,
    user: &str,
    input: Run,
    web_origin: Option<&str>,
) -> Result<Value, Error> {
    if let Some(scope) = input.check {
        let (manifest, _) = live_manifest(tx, app, user, &input.version).await?;
        if scope != "runtime" {
            manifest.require_scope(&scope)?;
        }
        return Ok(json!({}));
    }
    let (package, _): (Package, _) =
        live_version(tx, app, user, &input.version, VersionField::Bundle).await?;
    Ok(json!({ "package": package, "web_origin": web_origin }))
}

async fn live_manifest(
    tx: &mut Transaction<'_>,
    app: &str,
    user: &str,
    version: &str,
) -> Result<(Manifest, AuthorizationSnapshot), Error> {
    live_version(tx, app, user, version, VersionField::Manifest).await
}

enum VersionField {
    Bundle,
    Manifest,
}

async fn live_version<T: serde::de::DeserializeOwned>(
    tx: &mut Transaction<'_>,
    app: &str,
    user: &str,
    version: &str,
    field: VersionField,
) -> Result<(T, AuthorizationSnapshot), Error> {
    let projection = match field {
        VersionField::Bundle => "v.definition",
        VersionField::Manifest => "COALESCE(v.manifest, v.definition::jsonb -> 'manifest')::text",
    };
    let row = one(
        tx,
        &format!("SELECT json_build_object('definition',{projection},'release',r.release_id,'consent',c.xmin::text,'approval',extract(epoch from i.authorized_at)::text)::text {}", authorized()),
        &[app, version, user],
    ).await?;
    Ok((
        decode(&row)?,
        serde_json::from_value(row).map_err(|e| Error::Internal(e.into()))?,
    ))
}

// xmin is compared only within one bounded (10 s) request, never persisted or
// accepted from a client. Re-consenting must not revive a pending operation.
#[derive(Clone, Deserialize, serde::Serialize, PartialEq, Eq)]
pub struct AuthorizationSnapshot {
    release: String,
    consent: String,
    approval: String,
}

/// The host's account check, called in the same transaction as the ZAP lookup.
pub trait HumanAccounts<E> {
    fn require_human(
        &self,
        tx: &mut Transaction<'_>,
        user: &str,
    ) -> impl Future<Output = Result<(), E>> + Send;
}

/// A live release and consent for one user, with the manifest from that release.
pub struct OutboundAuthorization {
    db: Db,
    app: String,
    user: String,
    version: String,
    manifest: Manifest,
    snapshot: AuthorizationSnapshot,
}

fn authorized() -> String {
    format!(
        "{LIVE_TABLES} JOIN zap_consents c ON c.app_id=r.app_id AND c.version_id=r.version_id {LIVE} AND c.user_id=$3"
    )
}

async fn authorization_connection(db: &Db) -> Result<toasty::db::Connection, Error> {
    let start = std::time::Instant::now();
    let connection = db.connection().await?;
    tracing::debug!(target: "zap_timing", pool_acquire_us = start.elapsed().as_micros() as u64);
    Ok(connection)
}

impl OutboundAuthorization {
    pub async fn load<E: From<Error>>(
        db: &Db,
        accounts: &impl HumanAccounts<E>,
        app: &str,
        user: &str,
        version: &str,
    ) -> Result<Self, E> {
        let mut connection = authorization_connection(db).await?;
        let mut tx = connection.transaction().await.map_err(Error::from)?;
        accounts.require_human(&mut tx, user).await?;
        let (manifest, snapshot) = live_manifest(&mut tx, app, user, version).await?;
        Ok(Self {
            db: db.clone(),
            app: app.to_owned(),
            user: user.to_owned(),
            version: version.to_owned(),
            manifest,
            snapshot,
        })
    }

    pub fn snapshot(&self) -> AuthorizationSnapshot {
        self.snapshot.clone()
    }

    pub fn require_snapshot(&self, snapshot: &AuthorizationSnapshot) -> Result<(), Error> {
        if &self.snapshot == snapshot {
            Ok(())
        } else {
            Err(Error::NotFound("App resource not found".into()))
        }
    }

    fn network_manifest(&self, version: &str) -> Result<&Manifest, Error> {
        if self.version != version {
            return Err(Error::NotFound("App resource not found".into()));
        }
        self.manifest.require_scope("network")?;
        Ok(&self.manifest)
    }

    pub async fn recheck<E: From<Error>>(&self, accounts: &impl HumanAccounts<E>) -> Result<(), E> {
        let mut connection = authorization_connection(&self.db).await?;
        let mut tx = connection.transaction().await.map_err(Error::from)?;
        accounts.require_human(&mut tx, &self.user).await?;
        one(
            &mut tx,
            &format!(
                "SELECT '{{}}'::text {} AND r.release_id::text=$4 AND c.xmin::text=$5 AND extract(epoch from i.authorized_at)::text=$6",
                authorized()
            ),
            &[&self.app, &self.version, &self.user, &self.snapshot.release, &self.snapshot.consent, &self.snapshot.approval],
        )
        .await?;
        Ok(())
    }
}

pub async fn consent(
    tx: &mut Transaction<'_>,
    app: &str,
    user: &str,
    version: &str,
) -> Result<(), Error> {
    // Zoo App management locks the app before its installation. Use the same
    // order so consenting and republishing cannot lock the two in reverse.
    one(
        tx,
        "SELECT '{}'::text FROM apps WHERE id=$1 FOR SHARE",
        &[app],
    )
    .await?;
    one(
        tx,
        &format!("SELECT '{{}}'::text {LIVE_TABLES} {LIVE} FOR SHARE OF i,r"),
        &[app, version],
    )
    .await?;
    toasty::sql::statement("INSERT INTO zap_consents(app_id,version_id,user_id) VALUES($1,$2,$3) ON CONFLICT DO NOTHING")
        .bind(app).bind(version).bind(user).exec(tx).await?;
    Ok(())
}

pub async fn revoke(
    tx: &mut Transaction<'_>,
    app: &str,
    user: &str,
    version: &str,
) -> Result<(), Error> {
    toasty::sql::statement(
        "DELETE FROM zap_consents WHERE app_id=$1 AND version_id=$2 AND user_id=$3",
    )
    .bind(app)
    .bind(version)
    .bind(user)
    .exec(tx)
    .await?;
    Ok(())
}
