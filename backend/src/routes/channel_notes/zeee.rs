//! Zeee owns the contents of linked notes. Only Zoo authenticates channel writes.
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
    token: Arc<str>,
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

impl Client {
    pub fn from_env(config: &Config, role: ApiRole) -> anyhow::Result<Option<Self>> {
        if role == ApiRole::Preview {
            return Ok(None);
        }
        let token = match std::env::var("ZEEE_SYNC_TOKEN") {
            Err(std::env::VarError::NotPresent) => return Ok(None),
            Err(_) => anyhow::bail!("Invalid ZEEE_SYNC_TOKEN"),
            Ok(value) if value.is_empty() => return Ok(None),
            Ok(value) => value,
        };
        anyhow::ensure!(
            !config.dev_auth_enabled,
            "ZEEE_SYNC_TOKEN cannot be used with development authentication"
        );
        Self::new("https://zeee.zli.works/api/zoo".into(), token).map(Some)
    }

    pub fn new(endpoint: String, token: String) -> anyhow::Result<Self> {
        anyhow::ensure!(
            (43..=128).contains(&token.len())
                && token
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_')),
            "Invalid ZEEE_SYNC_TOKEN"
        );
        let url = reqwest::Url::parse(&endpoint)?;
        let loopback = url.host_str().is_some_and(|host| {
            host == "localhost"
                || host
                    .trim_matches(['[', ']'])
                    .parse::<std::net::IpAddr>()
                    .is_ok_and(|ip| ip.is_loopback())
        });
        anyhow::ensure!(
            (url.scheme() == "https" || (url.scheme() == "http" && loopback))
                && url.has_host()
                && !endpoint.contains('@')
                && url.username().is_empty()
                && url.password().is_none()
                && url.query().is_none()
                && url.fragment().is_none(),
            "Zeee requires an HTTPS endpoint (HTTP only on loopback)"
        );
        let http = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .timeout(Duration::from_secs(6))
            .build()?;
        Ok(Self {
            http,
            endpoint: endpoint.into(),
            token: token.into(),
        })
    }

    async fn request<T: serde::de::DeserializeOwned>(
        &self,
        path: &str,
        body: serde_json::Value,
    ) -> Result<T, AppError> {
        let unavailable = || AppError::BadGateway("Could not read the Zeee page".into());
        let mut response = self
            .http
            .post(format!("{}/{path}", self.endpoint))
            .bearer_auth(&*self.token)
            .json(&body)
            .send()
            .await
            .map_err(|_| unavailable())?;
        match response.status() {
            StatusCode::OK => {}
            StatusCode::UNAUTHORIZED | StatusCode::FORBIDDEN => {
                tracing::warn!(
                    status = response.status().as_u16(),
                    "Zeee rejected service credentials"
                );
                return Err(unavailable());
            }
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

    async fn read(&self, page_id: Uuid) -> Result<NoteInput, AppError> {
        let page: Page = self
            .request("page", serde_json::json!({"page_id":page_id}))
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
) -> Result<(), AppError> {
    let (target, guest) = authorize(tx, user, channel, true).await?;
    if target.is_dm || target.is_private || guest {
        return Err(AppError::Forbidden(
            "Zeee sync requires a public channel".into(),
        ));
    }
    Ok(())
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
) -> Result<(), AppError> {
    let linked = query(
        tx,
        "SELECT 'true'::text FROM channel_note_zeee_links l
         JOIN channel_notes n ON n.id=l.note_id AND n.channel_id=l.channel_id
         WHERE l.channel_id=$1 AND l.page_id=$2::text::uuid AND n.deleted_at IS NULL",
        &[channel, &page_id.to_string()],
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
    authorize_link(&mut tx, &actor.id, &channel).await?;
    // Preserve the conflict even if the source page is no longer available.
    ensure_not_linked(&mut tx, &channel, page_id).await?;
    tx.commit().await?;
    let input = client.read(page_id).await.map_err(|error| match error {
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
    authorize_link(&mut tx, &actor.id, &channel).await?;
    let mut note = match insert(&mut tx, &actor.id, &channel, input).await {
        Ok(note) => NoteResponse::from(note),
        Err(capacity @ AppError::Conflict(_)) => {
            // A concurrent import of this page may have taken the last slot
            // while we were reading Zeee. The channel write lock is held again.
            ensure_not_linked(&mut tx, &channel, page_id).await?;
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
         VALUES ($1, $2, $3::text::uuid, NULL, 1, now() + interval '1 minute')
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
        &[&note.id, &channel, &page_id.to_string()],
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
        SELECT l.note_id, ch.deleted_at IS NOT NULL AS deleted,
               ch.is_private OR ch.archive_at IS NOT NULL OR ch.is_dm OR ch.encrypted AS paused
        FROM due JOIN channel_note_zeee_links l USING (note_id)
        JOIN channels ch ON ch.id=l.channel_id
        WHERE l.next_sync_at <= statement_timestamp() FOR UPDATE OF l SKIP LOCKED
    ), claimed AS (
        UPDATE channel_note_zeee_links l
        SET attempt=CASE WHEN NOT (locked.deleted OR locked.paused) THEN $1::text::uuid END,
            failed=l.failed OR locked.deleted,
            next_sync_at=CASE
                WHEN locked.deleted THEN 'infinity'::timestamptz
                WHEN locked.paused THEN statement_timestamp() + interval '15 minutes'
                ELSE statement_timestamp() + interval '1 minute' END
        FROM locked WHERE l.note_id=locked.note_id
        RETURNING l.note_id, l.channel_id, l.page_id, l.synced_version, l.attempt
    )
    SELECT CASE WHEN n.id IS NULL THEN 'null'
        ELSE to_jsonb(c)::text END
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
                        tracing::warn!("Could not persist Zeee sync result");
                        // The failed transaction cannot record its own retry. Recheck
                        // channel state and keep the attempt guard on the new write.
                        let retry: Result<(), AppError> = async {
                            let mut tx = db.transaction().await?;
                            if Self::active(&mut tx, &job, attempt).await? {
                                Self::record_failure(tx, &job, attempt).await?;
                            } else {
                                tx.commit().await?;
                            }
                            Ok(())
                        }
                        .await;
                        if retry.is_err() {
                            tracing::warn!("Could not schedule Zeee sync retry");
                        }
                    }
                }
            })
            .await;
        Ok(count)
    }

    // Lock the channel before the link. Never hold either lock during HTTP.
    async fn active(
        tx: &mut toasty::Transaction<'_>,
        job: &Job,
        attempt: &str,
    ) -> Result<bool, AppError> {
        let rows = query(
            tx,
            "SELECT json_build_object('deleted',deleted_at IS NOT NULL,
                'paused',is_private OR archive_at IS NOT NULL OR is_dm OR encrypted)::text
             FROM channels WHERE id=$1 FOR SHARE",
            &[&job.channel_id],
        )
        .await?;
        let sql = match rows.first() {
            Some(row) if row["deleted"] == false && row["paused"] == false => return Ok(true),
            Some(row) if row["deleted"] == false => {
                "UPDATE channel_note_zeee_links SET attempt=NULL,
                next_sync_at=statement_timestamp() + interval '15 minutes'
                WHERE note_id=$1 AND attempt=$2::text::uuid"
            }
            _ => {
                "UPDATE channel_note_zeee_links SET attempt=NULL, failed=true,
                next_sync_at='infinity' WHERE note_id=$1 AND attempt=$2::text::uuid"
            }
        };
        toasty::sql::statement(sql)
            .bind(job.note_id.as_str())
            .bind(attempt)
            .exec(&mut *tx)
            .await?;
        Ok(false)
    }

    async fn record_failure(
        mut tx: toasty::Transaction<'_>,
        job: &Job,
        attempt: &str,
    ) -> Result<(), AppError> {
        toasty::sql::statement(
            "UPDATE channel_note_zeee_links SET failed=true,
                next_sync_at=statement_timestamp() + CASE WHEN failed
                THEN interval '15 minutes' ELSE interval '2 minutes' END
                WHERE note_id=$1 AND attempt=$2::text::uuid",
        )
        .bind(job.note_id.as_str())
        .bind(attempt)
        .exec(&mut tx)
        .await?;
        tx.commit().await?;
        Ok(())
    }

    async fn refresh(&self, db: &mut toasty::Db, job: &Job, attempt: &str) -> Result<(), AppError> {
        let mut tx = db.transaction().await?;
        let active = Self::active(&mut tx, job, attempt).await?;
        tx.commit().await?;
        if !active {
            return Ok(());
        }

        let fetched = self.read(job.page_id).await;
        let mut tx = db.transaction().await?;
        if !Self::active(&mut tx, job, attempt).await? {
            tx.commit().await?;
            return Ok(());
        }
        let Ok(input) = fetched else {
            return Self::record_failure(tx, job, attempt).await;
        };
        super::lock_notes(&mut tx, &job.channel_id).await?;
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
            return Self::record_failure(tx, job, attempt).await;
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
                return Self::record_failure(tx, job, attempt).await;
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
    authorize_link(&mut tx, &actor.id, &channel).await?;
    tx.commit().await?;
    let mut catalogue: Catalogue = client
        .request(
            "pages",
            serde_json::json!({"query":input.query,"cursor":input.cursor}),
        )
        .await?;
    if catalogue.pages.len() > 25 {
        return Err(AppError::BadGateway("Invalid Zeee page count".into()));
    }
    let mut tx = db.transaction().await?;
    authorize_link(&mut tx, &actor.id, &channel).await?;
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
