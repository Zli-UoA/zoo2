//! Zeee owns the contents of linked notes. Only Zoo authenticates channel writes.
pub mod oauth;
use std::{sync::Arc, time::Duration};

use axum::{
    Extension, Json,
    extract::{Path, State},
    http::StatusCode,
};
use futures_util::{StreamExt, stream};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use super::{NoteInput, NoteResponse, authorize, find, insert, note_path, validate};
use crate::{
    auth::AuthUser,
    config::Config,
    db::{get_current_txid, query},
    error::AppError,
    roles::ApiRole,
    routes::response::ApiResponse,
    state::AppState,
};

#[derive(Clone)]
pub struct Client {
    http: reqwest::Client,
    endpoint: Arc<str>,
    issuer: Arc<str>,
    client_id: Arc<str>,
    key: [u8; 32],
}

#[derive(Deserialize)]
struct Page {
    id: Uuid,
    title: String,
    markdown: String,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct Link {
    page_id: Uuid,
    pub(super) failed: bool,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Import {
    page_id: Uuid,
}

#[derive(Deserialize)]
pub(super) struct Unlink {
    version: i32,
}

#[derive(Clone, Deserialize, PartialEq)]
struct Identity {
    id: String,
    sub: String,
    revision: Option<String>,
}

fn account_required() -> AppError {
    account_error(false)
}

fn account_error(connected: bool) -> AppError {
    AppError::Coded {
        status: StatusCode::FORBIDDEN,
        code: "ZEEE_ACCOUNT_REQUIRED",
        message: "Sign in to Zeee with the same AuthZ account".into(),
        extra: serde_json::Map::from_iter([("connected".into(), connected.into())]),
    }
}

fn configured(client: Option<Extension<Client>>) -> Result<Client, AppError> {
    client
        .map(|Extension(client)| client)
        .ok_or_else(|| AppError::Coded {
            status: StatusCode::SERVICE_UNAVAILABLE,
            code: "ZEEE_READ_FAILED",
            message: "Zeee sync is not configured".into(),
            extra: Default::default(),
        })
}

async fn identity(
    tx: &mut toasty::Transaction<'_>,
    actor: &str,
    issuer: &str,
) -> Result<Identity, AppError> {
    let mut rows = query(
        tx,
        "SELECT json_build_object('id', id, 'sub', sub, 'revision', (SELECT revision FROM zeee_oauth_accounts WHERE identity_id=user_identities.id FOR NO KEY UPDATE))::text FROM user_identities \
         WHERE user_id = $1 AND iss = $2 LIMIT 2 FOR SHARE",
        &[actor, issuer],
    )
    .await?;
    if rows.len() != 1 {
        return Err(account_required());
    }
    serde_json::from_value(rows.remove(0)).map_err(|e| AppError::Internal(e.into()))
}

impl Client {
    pub(crate) async fn connected_revision(
        &self,
        tx: &mut toasty::Transaction<'_>,
        actor: &str,
    ) -> Result<Option<String>, AppError> {
        let rows = query(
            tx,
            "SELECT json_build_object('revision', a.revision)::text
             FROM user_identities i LEFT JOIN zeee_oauth_accounts a ON a.identity_id=i.id
             AND (a.credentials IS NOT NULL OR a.refreshing_until>now())
             WHERE i.user_id=$1 AND i.iss=$2 LIMIT 2",
            &[actor, &self.issuer],
        )
        .await?;
        Ok(match rows.as_slice() {
            [row] => row["revision"].as_str().map(str::to_owned),
            _ => None,
        })
    }

    pub fn from_env(config: &Config, role: ApiRole) -> anyhow::Result<Option<Self>> {
        use base64::{Engine, engine::general_purpose::STANDARD};
        let id = std::env::var("ZEEE_OAUTH_CLIENT_ID").unwrap_or_default();
        let raw = std::env::var("ZEEE_TOKEN_ENCRYPTION_KEY").unwrap_or_default();
        if (id.is_empty() && raw.is_empty()) || role == ApiRole::Preview {
            return Ok(None);
        }
        anyhow::ensure!(!id.trim().is_empty(), "ZEEE_OAUTH_CLIENT_ID is required");
        let key = STANDARD.decode(raw)?.try_into().map_err(|_| {
            anyhow::anyhow!("ZEEE_TOKEN_ENCRYPTION_KEY must be 32 base64-encoded bytes")
        })?;
        anyhow::ensure!(
            !config.dev_auth_enabled,
            "Zeee sync requires OIDC without development authentication"
        );
        let oidc = config
            .oidc
            .as_ref()
            .ok_or_else(|| anyhow::anyhow!("Zeee sync requires OIDC"))?;
        Self::new(
            "https://zeee.zli.works/api/zoo".into(),
            oidc.issuer.clone(),
            id,
            key,
        )
        .map(Some)
    }

    pub fn new(
        endpoint: String,
        issuer: String,
        client_id: String,
        key: [u8; 32],
    ) -> anyhow::Result<Self> {
        let url = reqwest::Url::parse(&issuer)?;
        let loopback = url.host_str().is_some_and(|host| {
            host == "localhost"
                || host
                    .trim_matches(['[', ']'])
                    .parse::<std::net::IpAddr>()
                    .is_ok_and(|ip| ip.is_loopback())
        });
        anyhow::ensure!(
            (url.scheme() == "https" || (url.scheme() == "http" && loopback))
                && url.username().is_empty()
                && url.password().is_none()
                && url.query().is_none()
                && url.fragment().is_none(),
            "Zeee requires an HTTPS OIDC_ISSUER (HTTP only on loopback)"
        );
        let http = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .timeout(Duration::from_secs(6))
            .build()?;
        Ok(Self {
            http,
            endpoint: endpoint.into(),
            issuer: issuer.into(),
            client_id: client_id.into(),
            key,
        })
    }

    async fn request<T: serde::de::DeserializeOwned>(
        &self,
        path: &str,
        owner: &Identity,
        body: serde_json::Value,
        db: &mut toasty::Db,
    ) -> Result<T, AppError> {
        let token = self.access(db, owner).await?;
        let unavailable = || AppError::BadGateway("Could not read the Zeee page".into());
        let mut response = self
            .http
            .post(format!("{}/{path}", self.endpoint))
            .bearer_auth(token)
            .json(&body)
            .send()
            .await
            .map_err(|_| unavailable())?;
        match response.status() {
            StatusCode::OK => {}
            StatusCode::UNAUTHORIZED | StatusCode::FORBIDDEN => return Err(account_error(true)),
            StatusCode::BAD_REQUEST if path == "pages" => {
                return Err(AppError::BadRequest("Invalid Zeee search or cursor".into()));
            }
            StatusCode::NOT_FOUND => return Err(AppError::NotFound("Zeee page not found".into())),
            _ => return Err(unavailable()),
        }
        let mut bytes = Vec::new();
        while let Some(chunk) = response.chunk().await.map_err(|_| unavailable())? {
            if bytes.len() + chunk.len() > 1_048_576 {
                return Err(AppError::BadRequest("Zeee page is too large".into()));
            }
            bytes.extend_from_slice(&chunk);
        }
        serde_json::from_slice(&bytes).map_err(|_| unavailable())
    }

    async fn read(
        &self,
        db: &mut toasty::Db,
        owner: &Identity,
        page_id: Uuid,
    ) -> Result<NoteInput, AppError> {
        let page: Page = self
            .request("page", owner, serde_json::json!({"page_id":page_id}), db)
            .await?;
        if page.id != page_id {
            return Err(AppError::BadGateway("Unexpected Zeee page".into()));
        }
        let input = NoteInput {
            title: page.title,
            content: page.markdown,
        };
        validate(&input)?;
        Ok(input)
    }
}

async fn authorize_link(
    tx: &mut toasty::Transaction<'_>,
    user: &str,
    channel: &str,
    issuer: &str,
) -> Result<Identity, AppError> {
    let target = authorize(tx, user, channel, true).await?;
    if target.is_dm || target.is_private {
        return Err(AppError::Forbidden(
            "Zeee sync requires a public channel".into(),
        ));
    }
    identity(tx, user, issuer).await
}

fn already_linked() -> AppError {
    AppError::Coded {
        status: StatusCode::CONFLICT,
        code: "ZEEE_ALREADY_LINKED",
        message: "Page is already linked in this channel".into(),
        extra: Default::default(),
    }
}

async fn ensure_not_linked(
    tx: &mut toasty::Transaction<'_>,
    channel: &str,
    page_id: Uuid,
    owner: &Identity,
) -> Result<(), AppError> {
    // Pending or disconnected accounts still follow the normal OAuth error path.
    let linked = query(
        tx,
        "SELECT 'true'::text FROM channel_note_zeee_links l
         JOIN channel_notes n ON n.id=l.note_id AND n.channel_id=l.channel_id
         WHERE l.channel_id=$1 AND l.page_id=$2::text::uuid AND n.deleted_at IS NULL
           AND EXISTS (SELECT FROM zeee_oauth_accounts WHERE identity_id=$3
                       AND (credentials IS NOT NULL OR refreshing_until>now()))",
        &[channel, &page_id.to_string(), &owner.id],
    )
    .await?;
    if !linked.is_empty() {
        return Err(already_linked());
    }
    Ok(())
}

pub(super) async fn import(
    State(state): State<AppState>,
    actor: AuthUser,
    client: Option<Extension<Client>>,
    Path(channel): Path<String>,
    Json(Import { page_id }): Json<Import>,
) -> Result<Json<ApiResponse<NoteResponse>>, AppError> {
    let client = configured(client)?;
    let mut db = state.db.clone();
    let mut tx = db.transaction().await?;
    let owner = authorize_link(&mut tx, &actor.id, &channel, &client.issuer).await?;
    // Preserve the conflict even if the source page is no longer available.
    ensure_not_linked(&mut tx, &channel, page_id, &owner).await?;
    tx.commit().await?;
    let input = client
        .read(&mut db, &owner, page_id)
        .await
        .map_err(|error| match error {
            AppError::BadGateway(message) => AppError::Coded {
                status: StatusCode::BAD_GATEWAY,
                code: "ZEEE_READ_FAILED",
                message,
                extra: Default::default(),
            },
            other => other,
        })?;

    // Never hold an authorization or note lock across the remote read.
    let mut tx = db.transaction().await?;
    if authorize_link(&mut tx, &actor.id, &channel, &client.issuer).await? != owner {
        return Err(account_required());
    }
    let mut note = match insert(&mut tx, &actor.id, &channel, input).await {
        Ok(note) => NoteResponse::from(note),
        Err(capacity @ AppError::Conflict(_)) => {
            // A concurrent import of this page may have taken the last slot
            // while we were reading Zeee. The channel write lock is held again.
            ensure_not_linked(&mut tx, &channel, page_id, &owner).await?;
            return Err(capacity);
        }
        Err(error) => return Err(error),
    };
    // Replace a legacy soft-deleted link atomically. Lock the old note against
    // restoration and discard the previous worker's claim and failure state.
    let rows = query(
        &mut tx,
        "INSERT INTO channel_note_zeee_links AS link
            (note_id, channel_id, page_id, identity_id, synced_version, next_sync_at)
         VALUES ($1, $2, $3::text::uuid, $4, 1, now() + interval '1 minute')
         ON CONFLICT (channel_id, page_id) DO UPDATE
         SET note_id=excluded.note_id, identity_id=excluded.identity_id,
             synced_version=excluded.synced_version, next_sync_at=excluded.next_sync_at,
             attempt=NULL, failed=false
         WHERE EXISTS (
             SELECT FROM channel_notes n
             WHERE n.id=link.note_id AND n.channel_id=link.channel_id
               AND n.deleted_at IS NOT NULL FOR NO KEY UPDATE
         )
         RETURNING 'true'::text",
        &[&note.id, &channel, &page_id.to_string(), &owner.id],
    )
    .await?;
    if rows.is_empty() {
        return Err(already_linked());
    }
    note.zeee = Some(Link {
        page_id,
        failed: false,
    });
    let txid = get_current_txid(&mut tx).await?;
    tx.commit().await?;
    Ok(Json(ApiResponse::new(note, txid)))
}

pub(super) async fn link(
    tx: &mut toasty::Transaction<'_>,
    id: &str,
) -> Result<Option<Link>, AppError> {
    query(
        tx,
        "SELECT json_build_object('page_id', page_id, 'failed', failed)::text \
        FROM channel_note_zeee_links WHERE note_id=$1",
        &[id],
    )
    .await?
    .pop()
    .map(serde_json::from_value)
    .transpose()
    .map_err(|e| AppError::Internal(e.into()))
}

pub(super) async fn unlink(
    State(state): State<AppState>,
    actor: AuthUser,
    Path((channel, id)): Path<(String, String)>,
    Json(input): Json<Unlink>,
) -> Result<Json<ApiResponse<NoteResponse>>, AppError> {
    note_path(&channel, &id)?;
    let mut db = state.db.clone();
    let mut tx = db.transaction().await?;
    authorize(&mut tx, &actor.id, &channel, true).await?;
    let removed = query(&mut tx,
        "DELETE FROM channel_note_zeee_links WHERE channel_id=$1 AND note_id=$2 RETURNING 'true'::text",
        &[&channel, &id]).await?;
    if removed.is_empty() {
        return Err(AppError::NotFound("Zeee link not found".into()));
    }
    let updated = query(
        &mut tx,
        "UPDATE channel_notes SET version=version+1, \
        updated_at=statement_timestamp() AT TIME ZONE 'UTC' WHERE channel_id=$1 AND id=$2 \
        AND version=$3::text::integer AND deleted_at IS NULL RETURNING 'true'::text",
        &[&channel, &id, &input.version.to_string()],
    )
    .await?;
    if updated.is_empty() {
        return Err(super::stale_or_missing(&mut tx, &channel, &id).await?);
    }
    let note = find(&mut tx, &channel, &id).await?;
    let txid = get_current_txid(&mut tx).await?;
    tx.commit().await?;
    Ok(Json(ApiResponse::new(NoteResponse::from(note), txid)))
}

#[derive(Deserialize)]
struct Job {
    note_id: String,
    channel_id: String,
    page_id: Uuid,
    identity_id: String,
    created_user_id: String,
    synced_version: i32,
}

// Limit the candidates before skipping locked rows. An expired attempt can be
// reclaimed after a crash, but its late response cannot overwrite a newer one.
// Advance the deadline even for legacy soft deletes so they cannot starve later
// batches. Only live notes enter the outbound request queue.
const CLAIM: &str = "
    WITH due AS MATERIALIZED (
        SELECT note_id FROM channel_note_zeee_links
        WHERE next_sync_at <= statement_timestamp() ORDER BY next_sync_at, note_id LIMIT 8
    ), locked AS MATERIALIZED (
        SELECT l.note_id, ch.deleted_at IS NOT NULL AS deleted, ch.is_private
        FROM due JOIN channel_note_zeee_links l USING (note_id)
        JOIN channels ch ON ch.id=l.channel_id
        WHERE l.next_sync_at <= statement_timestamp() FOR UPDATE OF l SKIP LOCKED
    ), claimed AS (
        UPDATE channel_note_zeee_links l
        SET attempt=CASE WHEN NOT (locked.deleted OR locked.is_private) THEN $1::text::uuid END,
            failed=l.failed OR locked.deleted OR locked.is_private,
            next_sync_at=CASE
                WHEN locked.deleted THEN 'infinity'::timestamptz
                WHEN locked.is_private THEN statement_timestamp() + interval '15 minutes'
                ELSE statement_timestamp() + interval '1 minute' END
        FROM locked WHERE l.note_id=locked.note_id
        RETURNING l.note_id, l.channel_id, l.page_id, l.identity_id, l.synced_version, l.attempt
    )
    SELECT CASE WHEN n.id IS NULL THEN 'null'
        ELSE (to_jsonb(c) || jsonb_build_object('created_user_id', n.created_user_id))::text END
    FROM claimed c LEFT JOIN channel_notes n ON n.id=c.note_id AND n.channel_id=c.channel_id
        AND c.attempt IS NOT NULL AND n.deleted_at IS NULL";

impl Client {
    pub async fn run(self, db: toasty::Db) {
        loop {
            match self.sync_due(&db).await {
                Ok(8) => continue,
                Ok(_) => {}
                Err(_) => tracing::warn!("Could not claim Zeee note updates"),
            }
            tokio::time::sleep(Duration::from_secs(5)).await;
        }
    }

    pub async fn sync_due(&self, db: &toasty::Db) -> Result<usize, AppError> {
        let mut db = db.clone();
        let attempt = Uuid::new_v4().to_string();
        let mut tx = db.transaction().await?;
        // A skipped row still consumed a slot. Count it so a full batch
        // immediately drains the next due links, without fetching its page.
        let jobs: Vec<Option<Job>> = query(&mut tx, CLAIM, &[&attempt])
            .await?
            .into_iter()
            .map(serde_json::from_value)
            .collect::<Result<_, _>>()
            .map_err(|e| AppError::Internal(e.into()))?;
        tx.commit().await?;
        let count = jobs.len();
        let attempt = attempt.as_str();
        stream::iter(jobs.into_iter().flatten())
            .for_each_concurrent(4, |job| {
                let mut db = db.clone();
                async move {
                    if self.refresh(&mut db, &job, attempt).await.is_err() {
                        // Keep the last good copy; the next claim retries the same page.
                        if toasty::sql::statement(
                            "UPDATE channel_note_zeee_links SET failed=true,
                             next_sync_at=statement_timestamp() + CASE WHEN failed
                                 THEN interval '15 minutes' ELSE interval '2 minutes' END
                             WHERE note_id=$1 AND attempt=$2::text::uuid",
                        )
                        .bind(job.note_id.as_str())
                        .bind(attempt)
                        .exec(&mut db)
                        .await
                        .is_err()
                        {
                            tracing::warn!("Could not record Zeee sync failure");
                        }
                    }
                }
            })
            .await;
        Ok(count)
    }

    async fn refresh(&self, db: &mut toasty::Db, job: &Job, attempt: &str) -> Result<(), AppError> {
        let mut tx = db.transaction().await?;
        let owner =
            authorize_link(&mut tx, &job.created_user_id, &job.channel_id, &self.issuer).await?;
        if job.identity_id != owner.id {
            return Err(account_required());
        }
        tx.commit().await?;
        let input = self.read(db, &owner, job.page_id).await?;
        let mut tx = db.transaction().await?;
        if authorize_link(&mut tx, &job.created_user_id, &job.channel_id, &self.issuer).await?
            != owner
        {
            return Err(account_required());
        }
        let current = query(
            &mut tx,
            "SELECT 'true'::text FROM channel_note_zeee_links \
             WHERE note_id=$1 AND attempt=$2::text::uuid FOR UPDATE",
            &[&job.note_id, attempt],
        )
        .await?;
        if current.is_empty() {
            return Ok(());
        }
        let note = find(&mut tx, &job.channel_id, &job.note_id).await?;
        if note.version != job.synced_version {
            // Older Zoo versions can still edit notes during a rolling deployment.
            return Err(AppError::Conflict("Local note changed".into()));
        }
        let title = input.title.trim();
        if note.title != title || note.content != input.content {
            let changed = query(
                &mut tx,
                "UPDATE channel_notes SET title=$1, content=$2, version=version+1, \
                 updated_at=statement_timestamp() AT TIME ZONE 'UTC' WHERE id=$3 \
                 AND version=$4::text::integer AND deleted_at IS NULL RETURNING 'true'::text",
                &[
                    title,
                    &input.content,
                    &job.note_id,
                    &note.version.to_string(),
                ],
            )
            .await?;
            if changed.is_empty() {
                return Err(AppError::Conflict("Local note changed".into()));
            }
            toasty::sql::statement("UPDATE channel_note_zeee_links SET synced_version=synced_version+1, failed=false WHERE note_id=$1")
                .bind(job.note_id.as_str()).exec(&mut tx).await?;
        } else {
            toasty::sql::statement(
                "UPDATE channel_note_zeee_links SET failed=false WHERE note_id=$1 AND failed",
            )
            .bind(job.note_id.as_str())
            .exec(&mut tx)
            .await?;
        }
        tx.commit().await?;
        Ok(())
    }
}

#[derive(Deserialize, Default)]
#[serde(default)]
pub(super) struct PageQuery {
    query: String,
    cursor: Option<String>,
}

#[derive(Deserialize, Serialize)]
struct Summary {
    id: Uuid,
    title: String,
    author: String,
    #[serde(skip_deserializing)]
    linked: bool,
}

#[derive(Deserialize, Serialize)]
pub(super) struct Catalogue {
    pages: Vec<Summary>,
    cursor: Option<String>,
}

pub(super) async fn pages(
    State(state): State<AppState>,
    actor: AuthUser,
    client: Option<Extension<Client>>,
    Path(channel): Path<String>,
    axum::extract::Query(input): axum::extract::Query<PageQuery>,
) -> Result<Json<ApiResponse<Catalogue>>, AppError> {
    let client = configured(client)?;
    if input.query.len() > 500 || input.cursor.as_ref().is_some_and(|c| c.len() > 8192) {
        return Err(AppError::BadRequest("Invalid Zeee search".into()));
    }
    let mut db = state.db.clone();
    let mut tx = db.transaction().await?;
    let owner = authorize_link(&mut tx, &actor.id, &channel, &client.issuer).await?;
    tx.commit().await?;
    let mut catalogue: Catalogue = client
        .request(
            "pages",
            &owner,
            serde_json::json!({"query":input.query,"cursor":input.cursor}),
            &mut db,
        )
        .await?;
    if catalogue.pages.len() > 25 {
        return Err(AppError::BadGateway("Invalid Zeee page count".into()));
    }
    let mut tx = db.transaction().await?;
    if authorize_link(&mut tx, &actor.id, &channel, &client.issuer).await? != owner {
        return Err(account_required());
    }
    // Only validated UUIDs enter this bound PostgreSQL array, at most 25 per request.
    let ids = catalogue
        .pages
        .iter()
        .map(|page| page.id.to_string())
        .collect::<Vec<_>>();
    let candidates = format!("{{{}}}", ids.join(","));
    let linked = query(
        &mut tx,
        "SELECT to_json(l.page_id)::text FROM channel_note_zeee_links l
         JOIN channel_notes n ON n.id=l.note_id AND n.channel_id=l.channel_id
         WHERE l.channel_id=$1 AND l.page_id=ANY($2::text::uuid[]) AND n.deleted_at IS NULL",
        &[&channel, &candidates],
    )
    .await?;
    for page in &mut catalogue.pages {
        let id = page.id.to_string();
        page.linked = linked.iter().any(|v| v.as_str() == Some(id.as_str()));
    }
    Ok(Json(ApiResponse::new(catalogue, None::<String>)))
}
