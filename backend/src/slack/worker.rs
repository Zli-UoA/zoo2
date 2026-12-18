//! Slack 取り込みジョブのワーカー。
//!
//! 本番は複数台で動くため、`apps::delivery` と同じく `FOR UPDATE SKIP LOCKED` とリースで
//! 1 ジョブを 1 台だけが進める。処理中はリースを延長し続け、止まったらリース切れ後に
//! 別の台が同じ段階をやり直す。書き込みは決定的 ID と `ON CONFLICT DO NOTHING` で冪等。

use std::{
    collections::{HashMap, HashSet},
    path::{Path, PathBuf},
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
    time::Duration,
};

use serde::Deserialize;
use serde_json::json;

use super::{
    convert::{Resolver, mrkdwn_to_mfm, reaction_emoji},
    export::{ExportArchive, SlackChannel, SlackFile, SlackMessage, SlackUser},
    import::{Mapping, MappingAction},
};
use crate::{
    apps::{one, query},
    auth::{sanitize_for_display_name, sanitize_for_user_name},
    error::AppError,
    slack::WorkerState,
    storage::delete_storage_object,
    validation::{MAX_CHANNEL_DESCRIPTION_LENGTH, validate_channel_name},
};

/// これを超えて失敗したジョブは `failed` にする
const MAX_ATTEMPTS: i64 = 5;
/// リースを失ったとき (別の台が同じジョブを処理している) のエラー。一意制約違反の Conflict と区別する
const LEASE_LOST: &str = "Slack import lease was lost";
const LEASE_SQL: &str = "interval '2 minutes'";
const HEARTBEAT: Duration = Duration::from_secs(30);
/// 終了の合図で手放したジョブを、別のワーカーが取れるようになるまでの間隔 (終了処理中の古い台が取り直さないため)
/// 手放すときに、データベースを待つ最長の時間 (超えたら、リースが切れるのを待つ)
const RELEASE_TIMEOUT: Duration = Duration::from_secs(5);
const HANDOFF_DELAY_SQL: &str = "interval '30 seconds'";
/// 添付 1 件あたりの取得失敗の上限
const MAX_FILE_ATTEMPTS: i64 = 3;
/// 429 の `Retry-After` の上限 (秒)
const MAX_RETRY_AFTER_SECS: u64 = 300;
/// 行単位の取得 (ジョブに紐づかない添付) のリース。1 件の最悪時間 (120 秒 × 最大 4 リクエスト + 保存) より長くする
const FILE_LEASE_SQL: &str = "interval '10 minutes'";
/// 行単位の取得で、取る行がないときに待つ時間
const FILE_IDLE: Duration = Duration::from_secs(30);

/// Lock the importer before any target-channel row is updated when this job can create a
/// channel. `create_channel` inserts the importer into `channel_user`, whose trigger locks users.
async fn lock_creator_for_channel_creation(
    tx: &mut toasty::Transaction<'_>,
    mappings: &[Mapping],
    creator: &str,
) -> Result<(), AppError> {
    if mappings
        .iter()
        .any(|mapping| matches!(mapping.action, MappingAction::Create { .. }))
    {
        crate::routes::e2ee_channels::lock_membership_users(tx, &[creator]).await?;
    }
    Ok(())
}

/// 終了の合図 (SIGTERM など)。`true` になったら、新しいジョブを取らず、処理中の段階を捨ててジョブを手放す。
pub type Stop = tokio::sync::watch::Receiver<bool>;

/// 合図が来るまで待つ。送り手が先に落ちた (合図が来ない) ときは、永久に待つ
async fn stopped(stop: &mut Stop) {
    loop {
        if *stop.borrow() {
            return;
        }
        if stop.changed().await.is_err() {
            std::future::pending::<()>().await;
        }
    }
}

/// 終了の合図を受けたら、処理中のジョブを手放す。リースが切れるのを待たずに、別のワーカーが再開できる。
/// `attempts` は、デプロイによる中断で上限に近づかないよう 1 戻す (取得のときに増えた分)。
/// 古い台が、まだ終了処理中に取り直さないよう、少し先から取れるようにする。
/// トークンが違う (リースを奪われた) ときは何もしない。手放したら true
pub async fn release_job(
    s: &impl super::WorkerSource,
    id: &str,
    token: &str,
) -> Result<bool, AppError> {
    let s = &*s.worker_state();
    let mut db = s.db.clone();
    let mut tx = db.transaction().await?;
    let rows = query(
        &mut tx,
        &format!(
            "UPDATE {jobs} SET attempts=GREATEST(attempts-1,0),handoffs=handoffs+1,\
             lease_until=NULL,lease_token=NULL,available_at=now()+{HANDOFF_DELAY_SQL},updated_at=now() \
             WHERE id=$1 AND lease_token=$2 \
             RETURNING json_build_object('id',id)::text", jobs=if crate::core_import::restricted() {"slack_private.runnable_jobs"} else {"slack_import_jobs"}
        ),
        &[id, token],
    )
    .await?;
    tx.commit().await?;
    Ok(!rows.is_empty())
}

pub async fn worker(s: WorkerState) {
    // 合図を送らない (止まらない) ワーカー。送り手をここで持ち続ける
    let (_keep, stop) = tokio::sync::watch::channel(false);
    worker_until(s, stop).await;
}

/// `stop` が `true` になるまで動くワーカー。合図を受けたら、処理中のジョブを手放して戻る
pub async fn worker_until(s: WorkerState, mut stop: Stop) {
    // 前のプロセスが取り込みの途中で止まると、ZIP が残る（Kubernetes の emptyDir は
    // コンテナの再起動では消えない）。残ったままだと、取り直したジョブの ZIP と合わせて
    // 容量の上限を超えることがあるので、始める前に片付ける。
    let dir = s.config.slack.import_tmp_dir.clone();
    match blocking(move || remove_orphan_zips(&dir).map_err(|e| AppError::Internal(e.into()))).await
    {
        Ok(0) => {}
        Ok(removed) => tracing::info!(removed, "Removed leftover Slack import ZIPs"),
        Err(e) => tracing::warn!(error = %e, "Failed to clean up leftover Slack import ZIPs"),
    }
    // ジョブに紐づかない添付 (差分同期の添付など) の取得。ジョブの処理は長くかかるので、別のタスクで動かす。
    // Slack の認証設定がなくても削除予約だけは処理する。
    let mut files = Some(tokio::spawn(orphan_files_worker(s.clone(), stop.clone())));
    let finish = |files: Option<tokio::task::JoinHandle<()>>| async move {
        if let Some(files) = files {
            let _ = tokio::time::timeout(RELEASE_TIMEOUT, files).await;
        }
    };
    let mut ticks = tokio::time::interval(Duration::from_secs(2));
    let mut passes = 0u32;
    loop {
        tokio::select! {
            _ = ticks.tick() => {}
            _ = stopped(&mut stop) => return finish(files.take()).await,
        }
        // 添付の取得が (panic などで) 終わったら、このワーカーも終わる。呼び出し側が再起動する
        if files.as_ref().is_some_and(|f| f.is_finished()) {
            tracing::error!("The Slack file worker stopped unexpectedly");
            return;
        }
        // 起動直後と通常は約 30 秒ごと。障害が続く場合も一度に扱う件数を制限する。
        if passes.is_multiple_of(15)
            && let Err(e) = retry_cleanup(&s).await
        {
            tracing::warn!(error = %e, "Slack cleanup retry failed");
        }
        passes = passes.wrapping_add(1);
        match run_once_until(&s, &mut stop).await {
            Ok(Step::Stopped) => return finish(files.take()).await,
            Ok(_) => {}
            Err(e) => tracing::warn!(error = %e, "Slack import worker failed"),
        }
        if passes.is_multiple_of(1800)
            && let Err(e) = cleanup(&s).await
        {
            tracing::warn!(error = %e, "Slack import cleanup failed");
        }
    }
}

#[derive(Debug, Deserialize)]
struct Job {
    id: String,
    status: String,
    storage_key: String,
    file_size: i64,
    team_id: Option<String>,
    mappings: Option<String>,
    created_by: String,
    attempts: i64,
    token: String,
}

/// `run_once_until` の結果
pub enum Step {
    /// 実行できるジョブがなかった
    Idle,
    /// ジョブを 1 段階進めた (失敗して、やり直しを待つ場合も含む)
    Ran,
    /// 終了の合図を受けて、ジョブを手放した (手放すジョブがなくても、合図を受けたときは、これを返す)
    Stopped,
}

/// 実行できるジョブを 1 件取り、1 段階進める。ジョブがあれば true。
pub async fn run_once(s: &impl super::WorkerSource) -> Result<bool, AppError> {
    let s = &*s.worker_state();
    let (_keep, mut stop) = tokio::sync::watch::channel(false);
    Ok(matches!(run_once_until(s, &mut stop).await?, Step::Ran))
}

/// `run_once` と同じだが、`stop` が `true` になったら、段階を捨ててジョブを手放す。
/// 段階は、トランザクションごとに完結し、冪等なので、途中で捨ててよい (書き込み中のトランザクションは、
/// 捨てるとロールバックされる)。ZIP の取得・展開のような、止められない処理も、ここで待たずに捨てる。
pub async fn run_once_until(
    s: &impl super::WorkerSource,
    stop: &mut Stop,
) -> Result<Step, AppError> {
    run_selected(s, stop, None).await
}

/// 指定したジョブだけを一段階進める。別のジョブのリースは取得しない。
pub async fn run_job_once(s: &impl super::WorkerSource, id: &str) -> Result<bool, AppError> {
    let (_keep, mut stop) = tokio::sync::watch::channel(false);
    Ok(matches!(
        run_selected(s, &mut stop, Some(id)).await?,
        Step::Ran
    ))
}

async fn run_selected(
    s: &impl super::WorkerSource,
    stop: &mut Stop,
    id: Option<&str>,
) -> Result<Step, AppError> {
    let s = &*s.worker_state();
    if *stop.borrow() {
        return Ok(Step::Stopped);
    }
    let Some(job) = claim(s, id).await? else {
        return Ok(Step::Idle);
    };
    let lease = Lease::start(s.clone(), job.id.clone(), job.token.clone());
    let step_name = job.status.clone();
    let span = tracing::info_span!(
        "slack_import_step",
        import_id = %job.id,
        step = %step_name,
        attempt = job.attempts
    );
    let started = std::time::Instant::now();
    span.in_scope(|| {
        tracing::info!(import_id = %job.id, status = %step_name, attempt = job.attempts, "Slack import step started");
    });

    use tracing::Instrument;
    let step = async {
        match step_name.as_str() {
            "analyzing" => analyze(s, &job, &lease).await,
            "importing" => import(s, &job, &lease).await,
            "fetching_files" => fetch_files(s, &job, &lease).await,
            _ => Ok(()),
        }
    }
    .instrument(span.clone());
    let result = tokio::select! {
        result = step => result,
        _ = stopped(stop) => {
            // 段階の future はここで捨てられる (トランザクションはロールバックされる)
            drop(lease);
            match tokio::time::timeout(RELEASE_TIMEOUT, release_job(s, &job.id, &job.token)).await {
                Ok(Ok(true)) => span.in_scope(|| tracing::info!(import_id = %job.id, "Released the Slack import job for shutdown")),
                Ok(Ok(false)) => span.in_scope(|| tracing::warn!(import_id = %job.id, "Slack import lease was already lost at shutdown")),
                Ok(Err(e)) => span.in_scope(|| tracing::warn!(import_id = %job.id, error = %e, "Failed to release the Slack import job; the lease will expire")),
                Err(_) => span.in_scope(|| tracing::warn!(import_id = %job.id, "Timed out releasing the Slack import job; the lease will expire")),
            }
            crate::metrics::record_slack_import_step(&step_name, "stopped", started.elapsed().as_secs_f64());
            return Ok(Step::Stopped);
        }
    };
    drop(lease);
    if let Err(e) = result {
        span.in_scope(
            || tracing::warn!(import_id = %job.id, error = %e, "Slack import step failed"),
        );
        crate::metrics::record_slack_import_step(
            &step_name,
            "err",
            started.elapsed().as_secs_f64(),
        );
        fail(s, &job, &e).await?;
    } else {
        crate::metrics::record_slack_import_step(&step_name, "ok", started.elapsed().as_secs_f64());
    }
    Ok(Step::Ran)
}

async fn claim(s: &WorkerState, id: Option<&str>) -> Result<Option<Job>, AppError> {
    let mut db = s.db.clone();
    let mut tx = db.transaction().await?;
    let token = format!(
        "zip-v2:{}:{}",
        super::local::storage_scope(&s.config.s3),
        uuid::Uuid::new_v4()
    );
    // 処理中にプロセスが落ちると fail() を通らないので、試行回数の上限はここでも見る
    let exhausted = if id.is_some() {
        Vec::new()
    } else {
        query(
            &mut tx,
            super::exhaust_jobs(crate::core_import::restricted()),
            &[&MAX_ATTEMPTS.to_string()],
        )
        .await?
    };
    let mut params = vec![token.as_str()];
    let filter = if let Some(id) = id {
        params.push(id);
        "AND id=$2"
    } else {
        ""
    };
    let rows = query(
        &mut tx,
        &format!(
            "WITH c AS (SELECT id FROM slack_import_jobs \
             WHERE status IN ('analyzing','importing','fetching_files') {filter} AND available_at<=now() AND (storage_scope IS NULL OR storage_scope=split_part($1,':',2)) \
             AND (lease_until IS NULL OR lease_until<now()) AND attempts<{MAX_ATTEMPTS} \
             ORDER BY created_at,id FOR UPDATE SKIP LOCKED LIMIT 1) \
             UPDATE {jobs} j SET attempts=j.attempts+1,lease_until=now()+{LEASE_SQL},\
             lease_token=$1,updated_at=now() FROM c WHERE j.id=c.id \
             RETURNING json_build_object('id',j.id,'status',j.status,'storage_key',j.storage_key,'file_size',j.file_size,\
             'team_id',j.team_id,'mappings',j.mappings,'created_by',j.created_by,\
             'attempts',j.attempts,'token',j.lease_token)::text", jobs=if crate::core_import::restricted() {"slack_private.runnable_jobs"} else {"slack_import_jobs"}
        ),
        &params,
    )
    .await?;
    tx.commit().await?;
    for job in exhausted {
        discard_zip(s, &job).await;
    }
    rows.into_iter()
        .next()
        .map(|v| serde_json::from_value(v).map_err(|e| AppError::Internal(e.into())))
        .transpose()
}

/// リースの延長を続け、奪われたら処理を止めるための目印
struct Lease {
    lost: Arc<AtomicBool>,
    handle: tokio::task::JoinHandle<()>,
}

impl Lease {
    fn start(s: WorkerState, id: String, token: String) -> Self {
        let lost = Arc::new(AtomicBool::new(false));
        let flag = lost.clone();
        let handle = tokio::spawn(async move {
            let mut ticks = tokio::time::interval(HEARTBEAT);
            ticks.tick().await;
            loop {
                ticks.tick().await;
                match extend_lease(&s, &id, &token).await {
                    Ok(true) => {}
                    Ok(false) => {
                        flag.store(true, Ordering::SeqCst);
                        return;
                    }
                    Err(e) => {
                        tracing::warn!(import_id = %id, error = %e, "Failed to extend Slack import lease")
                    }
                }
            }
        });
        Self { lost, handle }
    }

    fn check(&self) -> Result<(), AppError> {
        if self.lost.load(Ordering::SeqCst) {
            return Err(AppError::Conflict(LEASE_LOST.into()));
        }
        Ok(())
    }
}

impl Drop for Lease {
    fn drop(&mut self) {
        self.handle.abort();
    }
}

async fn extend_lease(s: &WorkerState, id: &str, token: &str) -> Result<bool, AppError> {
    let mut db = s.db.clone();
    let mut tx = db.transaction().await?;
    let rows = query(
        &mut tx,
        &format!(
            "UPDATE {jobs} SET lease_until=now()+{LEASE_SQL} WHERE id=$1 AND lease_token=$2 \
             RETURNING json_build_object('id',id)::text",
            jobs = if crate::core_import::restricted() {
                "slack_private.runnable_jobs"
            } else {
                "slack_import_jobs"
            }
        ),
        &[id, token],
    )
    .await?;
    tx.commit().await?;
    Ok(!rows.is_empty())
}

pub(super) async fn exec(
    tx: &mut toasty::Transaction<'_>,
    sql: &str,
    params: &[&str],
) -> Result<(), AppError> {
    let mut statement = toasty::sql::statement(sql);
    for value in params {
        statement = statement.bind(*value);
    }
    statement.exec(tx).await?;
    Ok(())
}

/// 取り込みで生じる行をアプリへ大量配送しないよう、このトランザクションのイベントを止める
pub(super) async fn suppress_app_events(tx: &mut toasty::Transaction<'_>) -> Result<(), AppError> {
    one(
        tx,
        "SELECT json_build_object('ok',set_config('zoo.suppress_app_events','on',true))::text",
        &[],
    )
    .await?;
    Ok(())
}

async fn fail(s: &WorkerState, job: &Job, error: &AppError) -> Result<(), AppError> {
    // ZIP の中身の不備はやり直しても直らない
    let permanent = matches!(error, AppError::BadRequest(_));
    let lost = matches!(error, AppError::Conflict(message) if message == LEASE_LOST);
    if lost {
        return Ok(());
    }
    let mut db = s.db.clone();
    let mut tx = db.transaction().await?;
    let failed = query(
        &mut tx,
        super::fail_job(crate::core_import::restricted()),
        &[
            &job.id,
            &job.token,
            &error.to_string(),
            if permanent { "true" } else { "false" },
            &MAX_ATTEMPTS.to_string(),
        ],
    )
    .await?;
    tx.commit().await?;
    // 解析に失敗したエクスポートは使えないので ZIP を消す (取り込みのジョブは ZIP を共有しているので消さない)
    for row in failed.iter().filter(|r| r["failed"] == true) {
        discard_zip(s, row).await;
    }
    Ok(())
}

/// ストレージに置いた ZIP を消す (失敗しても取り込みの結果には影響しない)
async fn discard_zip(s: &WorkerState, row: &serde_json::Value) -> bool {
    if row["scope"]
        .as_str()
        .is_none_or(|scope| scope != super::local::storage_scope(&s.config.s3))
    {
        tracing::warn!("Slack ZIP storage mismatch; leaving deletion pending");
        return false;
    }
    let Some(id) = row["id"].as_str() else {
        return false;
    };
    let Ok(key) = super::local::zip(id) else {
        return false;
    };
    if row["key"].as_str() != Some(&key) || key != format!("slack-imports/{id}/export.zip") {
        return false;
    }
    if let Err(e) = delete_storage_object(&s.s3_client, &s.config.s3.bucket, &key).await {
        tracing::warn!(key, error = %e, "Failed to delete a Slack export");
        return false;
    }
    true
}

/// 新しいエクスポートが解析済みになった古いエクスポートを片付け、ZIP を消す。
/// 取り込み中のジョブが使っているものは、終わってから片付ける。
pub async fn retire_superseded(s: &impl super::WorkerSource) -> Result<(), AppError> {
    let s = &*s.worker_state();
    let mut db = s.db.clone();
    let mut tx = db.transaction().await?;
    // 先に行をロックして、取り込みの開始 (import::create_run) と入れ違わないようにする
    let candidates = query(
        &mut tx,
        "SELECT json_build_object('id',o.id)::text FROM slack_import_jobs o \
         WHERE o.source_id IS NULL AND o.status='ready' AND EXISTS(SELECT 1 FROM slack_import_jobs n \
         WHERE n.source_id IS NULL AND n.status='ready' AND n.team_id=o.team_id AND (n.created_at,n.id)>(o.created_at,o.id)) \
         FOR UPDATE OF o SKIP LOCKED",
        &[],
    )
    .await?;
    let mut keys = Vec::new();
    for candidate in candidates {
        keys.extend(
            query(
                &mut tx,
                super::retire_export(crate::core_import::restricted()),
                &[candidate["id"].as_str().unwrap_or_default()],
            )
            .await?,
        );
    }
    tx.commit().await?;
    for row in keys {
        discard_zip(s, &row).await;
    }
    Ok(())
}

// ソケットの停止中に取り消した ZIP を先に消す。遅着 PUT 用の storage_key と updated_at は残す。
async fn retry_cleanup(s: &WorkerState) -> Result<(), AppError> {
    let mut db = s.db.clone();
    let mut tx = db.transaction().await?;
    let scope = super::local::storage_scope(&s.config.s3);
    let exports = query(&mut tx, include_str!("retry_zip.sql"), &[&scope]).await?;
    tx.commit().await?;
    for row in exports {
        if discard_zip(s, &row).await {
            let mut tx = db.transaction().await?;
            exec(
                &mut tx,
                "UPDATE slack_import_jobs SET error=NULL WHERE id=$1 AND status='cancelled'
                AND source_id IS NULL AND error='ZIP deletion pending' AND storage_scope=$2",
                &[row["id"].as_str().unwrap(), &scope],
            )
            .await?;
            tx.commit().await?;
        }
    }

    // DELETE 確定後の PUT は、完了時の DB 障害やプロセス終了で通知が失われる。
    // 退役済みキーを少数ずつ再確認し、実体があれば通常のリース・参照照合に戻す。
    let mut tx = db.transaction().await?;
    let retired = query(&mut tx, include_str!("retired_uploads.sql"), &[&scope]).await?;
    tx.commit().await?;
    for row in retired {
        let field = |k: &str| row[k].as_str().unwrap();
        let team = field("team");
        let file = field("file");
        let message = field("message");
        let key = field("key");
        let id = super::attachment_id(team, &format!("{file}:{message}"));
        if key != format!("attachments/{}/{id}", field("channel")) {
            continue;
        }
        let present = match s
            .s3_client
            .head_object()
            .bucket(&s.config.s3.bucket)
            .key(key)
            .send()
            .await
        {
            Ok(_) => "true",
            Err(e) if e.as_service_error().is_some_and(|err| err.is_not_found()) => "false",
            Err(e) => {
                tracing::warn!(error=%e,"Failed to check retired Slack upload");
                continue;
            }
        };
        // HEAD 済みの同じ世代だけ再登録または次回確認を 1 時間後に延ばす。
        let result: Result<(), AppError> = async {
            let mut tx = db.transaction().await?;
            exec(
                &mut tx,
                include_str!("recover_upload.sql"),
                &[
                    team,
                    file,
                    message,
                    key,
                    field("generation"),
                    present,
                    &scope,
                ],
            )
            .await?;
            tx.commit().await?;
            Ok(())
        }
        .await;
        if let Err(e) = result {
            tracing::warn!(error=%e,"Failed to reschedule retired Slack upload");
        }
    }
    Ok(())
}

/// アップロードされないまま残ったジョブを取り消し、置きかけの ZIP を消す
pub async fn cleanup(s: &impl super::WorkerSource) -> Result<(), AppError> {
    let s = &*s.worker_state();
    retry_cleanup(s).await?;
    retire_superseded(s).await?;
    let mut db = s.db.clone();
    let mut tx = db.transaction().await?;
    let stale = query(
        &mut tx,
        super::cancel_stale(crate::core_import::restricted()),
        &[],
    )
    .await?;
    // アップロード中に取り消したエクスポートは、取り消した後でブラウザからの PUT が終わって
    // ZIP が残ることがある。署名付き URL の期限と、それまでに始まった PUT が終わる分 (1 日) を待ってから、
    // もう一度だけ消す (消したら storage_key を空にして、次からは対象にしない)
    let late = query(
        &mut tx,
        "SELECT json_build_object('id',id,'scope',storage_scope,'key',storage_key)::text FROM slack_import_jobs \
         WHERE source_id IS NULL AND status IN ('cancelled','failed') AND storage_key='slack-imports/'||id||'/export.zip' \
         AND storage_scope=$2 AND updated_at<now()-make_interval(secs=>$1::double precision) FOR UPDATE SKIP LOCKED",
        &[&(s.config.s3.presigned_put_expiry_secs + LATE_UPLOAD_GRACE_SECS).to_string(),&super::local::storage_scope(&s.config.s3)],
    )
    .await?;
    tx.commit().await?;
    for row in stale {
        discard_zip(s, &row).await;
    }
    for batch in late.chunks(100) {
        let mut removed = Vec::new();
        for row in batch {
            if discard_zip(s, row).await {
                removed.push(row["id"].clone());
            }
        }
        if !removed.is_empty() {
            let mut tx = db.transaction().await?;
            exec(
                &mut tx,
                super::zip_removed(crate::core_import::restricted()),
                &[
                    &serde_json::Value::Array(removed).to_string(),
                    &super::local::storage_scope(&s.config.s3),
                ],
            )
            .await?;
            tx.commit().await?;
        }
    }
    Ok(())
}

/// 取り消したエクスポートの ZIP を、署名付き URL の期限からさらにこれだけ待ってから消し直す
const LATE_UPLOAD_GRACE_SECS: u64 = 24 * 60 * 60;

async fn blocking<T: Send + 'static>(
    work: impl FnOnce() -> Result<T, AppError> + Send + 'static,
) -> Result<T, AppError> {
    tokio::task::spawn_blocking(work)
        .await
        .map_err(|e| AppError::Internal(e.into()))?
}

const TEMP_ZIP_PREFIX: &str = "zoo-slack-import-";
const TEMP_ZIP_SUFFIX: &str = ".zip";

/// ストレージから落とした ZIP の一時ファイル。破棄時に消す。
///
/// 使っている間はファイルに排他ロック（flock）をかけておく。ロックはプロセスが
/// 終わると OS が外すので、ロックを取れるファイルは持ち主が止まった残りだと分かる。
struct TempZip {
    path: PathBuf,
    _lock: std::fs::File,
}

impl TempZip {
    /// ロックをかけた空のファイルを作り、書き込み用のハンドルと一緒に返す
    fn create(dir: &Path) -> std::io::Result<(Self, std::fs::File)> {
        let path = dir.join(format!(
            "{TEMP_ZIP_PREFIX}{}{TEMP_ZIP_SUFFIX}",
            uuid::Uuid::new_v4()
        ));
        // Slack の過去ログを含むので、同じホストのほかのユーザーから読めないようにする
        let mut options = std::fs::OpenOptions::new();
        options.read(true).write(true).create_new(true);
        #[cfg(unix)]
        std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
        let file = options.open(&path)?;
        if let Err(e) = file.try_lock() {
            let _ = std::fs::remove_file(&path);
            return Err(std::io::Error::other(e));
        }
        // 複製したハンドルは同じロックを共有するので、書き込み側を閉じてもロックは残る
        let writer = file.try_clone()?;
        Ok((Self { path, _lock: file }, writer))
    }
}

impl Drop for TempZip {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.path);
    }
}

/// `dir` に残っている一時 ZIP のうち、どのプロセスも使っていないものを消す。
/// 既定の一時ディレクトリはほかのプロセスと共有することがあるので、ロックが取れた
/// （持ち主のプロセスが終わっている）ファイルだけを消す。消した数を返す。
fn remove_orphan_zips(dir: &Path) -> std::io::Result<usize> {
    let entries = match std::fs::read_dir(dir) {
        Ok(entries) => entries,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(0),
        Err(e) => return Err(e),
    };
    let mut removed = 0;
    for entry in entries {
        let entry = entry?;
        let name = entry.file_name();
        let Some(name) = name.to_str() else { continue };
        if !name.starts_with(TEMP_ZIP_PREFIX) || !name.ends_with(TEMP_ZIP_SUFFIX) {
            continue;
        }
        if !entry.file_type()?.is_file() {
            continue;
        }
        let Ok(file) = std::fs::File::open(entry.path()) else {
            continue;
        };
        if file.try_lock().is_ok() {
            std::fs::remove_file(entry.path())?;
            removed += 1;
        }
    }
    Ok(removed)
}

async fn download(s: &WorkerState, key: &str, expected: i64) -> Result<TempZip, AppError> {
    let dir = s.config.slack.import_tmp_dir.clone();
    let (tmp, writer) = blocking(move || {
        TempZip::create(&dir).map_err(|e| {
            AppError::Internal(anyhow::anyhow!(
                "Failed to create the Slack export in SLACK_IMPORT_TMP_DIR ({}): {e}",
                dir.display()
            ))
        })
    })
    .await?;
    let object = s
        .s3_client
        .get_object()
        .bucket(&s.config.s3.bucket)
        .key(key)
        .send()
        .await
        .map_err(|e| AppError::Internal(anyhow::anyhow!("Failed to read the Slack export: {e}")))?;
    if expected <= 0
        || expected as u64 > s.config.slack.import_max_zip_size
        || object.content_length() != Some(expected)
    {
        return Err(AppError::BadRequest("Slack export size changed".into()));
    }
    let mut reader = object.body.into_async_read();
    let mut file = tokio::fs::File::from_std(writer);
    tokio::io::copy(&mut reader, &mut file)
        .await
        .map_err(|e| AppError::Internal(e.into()))?;
    file.sync_all()
        .await
        .map_err(|e| AppError::Internal(e.into()))?;
    Ok(tmp)
}

// ---------------------------------------------------------------------------
// 解析
// ---------------------------------------------------------------------------

async fn analyze(s: &WorkerState, job: &Job, lease: &Lease) -> Result<(), AppError> {
    let tmp = download(s, &job.storage_key, job.file_size).await?;
    lease.check()?;
    let path = tmp.path.clone();
    let (team, channels, user_count) =
        tokio::task::spawn_blocking(move || ExportArchive::open(&path)?.summarize())
            .await
            .map_err(|e| AppError::Internal(e.into()))??;
    lease.check()?;

    let mut db = s.db.clone();
    let mut tx = db.transaction().await?;
    let mut entries = Vec::with_capacity(channels.len());
    let mut total = 0u64;
    for channel in channels {
        total += channel.message_count;
        entries.push(serde_json::to_value(&channel).map_err(|e| AppError::Internal(e.into()))?);
    }
    // 以前の取り込み先や名前の衝突は、取り込むときの状態で決まるので読み出し時に足す (import::annotate_channels)
    let analysis = json!({ "count_version": 1, "team_id": team, "user_count": user_count, "channels": entries });
    if query(
        &mut tx,
        super::finish_analysis(crate::core_import::restricted()),
        &[
            &job.id,
            &job.token,
            &team,
            &analysis.to_string(),
            &total.to_string(),
        ],
    )
    .await?
    .is_empty()
    {
        return Err(AppError::Conflict(LEASE_LOST.into()));
    }
    tx.commit().await?;
    // 同じワークスペースの古いエクスポートは置き換える
    retire_superseded(s).await
}

// ---------------------------------------------------------------------------
// 取り込み
// ---------------------------------------------------------------------------

#[derive(Clone)]
pub(super) struct ZooUser {
    pub(super) id: String,
    pub(super) user_name: String,
}

pub(super) struct Context {
    pub(super) team: String,
    pub(super) users: HashMap<String, ZooUser>,
    pub(super) profiles: HashMap<String, SlackUser>,
    /// ZIP 内の全選択チャンネルから先に集めた、profileのないユーザーの表示名候補。
    pub(super) fallback_names: HashMap<String, String>,
    pub(super) channel_names: HashMap<String, String>,
    pub(super) files: FilePolicy,
    /// この Slack アプリの ID (`SLACK_APP_ID`)。このアプリが投稿したメッセージは取り込まない
    pub(super) app_id: Option<String>,
}

/// 添付ファイルを取得して添付にできるかを、取り込みの時点で判定する (`fetch_one` と同じ条件)
pub(super) struct FilePolicy {
    pub(super) scope: String,
    /// 添付を取得するトークンがあるか
    pub(super) token: bool,
    pub(super) max_size: u64,
    pub(super) base_url: String,
}

impl FilePolicy {
    pub(super) fn new(s: &impl super::WorkerSource) -> Self {
        let s = &*s.worker_state();
        Self {
            scope: super::local::storage_scope(&s.config.s3),
            token: s.config.slack.import_bot_token.is_some(),
            max_size: s.config.s3.max_file_size,
            base_url: s.config.slack.files_base_url.clone(),
        }
    }

    /// 添付として取得するファイルか。取り込めないファイル (外部サービスの共有など)、トークンがなくて保留する
    /// ファイル、サイズ・形式・URL で取得をスキップするファイルは偽
    pub(super) fn will_fetch(&self, file: &super::export::SlackFile) -> bool {
        self.token && self.can_download(file)
    }

    fn can_download(&self, file: &SlackFile) -> bool {
        let mimetype = file
            .mimetype
            .as_deref()
            .filter(|m| !m.is_empty())
            .unwrap_or("application/octet-stream");
        file.is_importable()
            && allowed_file_url(
                file.url_private_download.as_deref().unwrap_or_default(),
                &self.base_url,
            )
            && file.size.unwrap_or(0).max(0) as u64 <= self.max_size
            && crate::routes::attachments::validate_upload_mime(mimetype).is_ok()
    }
}

impl Resolver for Context {
    fn user_name(&self, slack_user_id: &str) -> Option<String> {
        self.users.get(slack_user_id).map(|u| u.user_name.clone())
    }
    fn channel_name(&self, slack_channel_id: &str) -> Option<String> {
        self.channel_names.get(slack_channel_id).cloned()
    }
}

impl Context {
    /// Slack ユーザー (または bot) に対応する zoo ユーザーを返す。なければプレースホルダを作る。
    pub(super) async fn user(
        &mut self,
        tx: &mut toasty::Transaction<'_>,
        slack_id: &str,
        fallback_name: Option<&str>,
    ) -> Result<ZooUser, AppError> {
        if let Some(user) = self.users.get(slack_id) {
            return Ok(user.clone());
        }
        let profile = self.profiles.get(slack_id).cloned();
        // ZIP全体の候補は日付ファイル単位の候補より優先する。これで最初のmentionや
        // channel membership作成前に名前が確定し、後の日付で本文参照先が変わらない。
        let fallback_name = self
            .fallback_names
            .get(slack_id)
            .map(String::as_str)
            .or(fallback_name);
        let user = ensure_user(tx, &self.team, slack_id, profile.as_ref(), fallback_name).await?;
        self.users.insert(slack_id.to_string(), user.clone());
        Ok(user)
    }
}

/// Resolve every Slack member before channel membership is written. New
/// placeholders use deterministic IDs, so concurrent imports must create them
/// in that same ID order even when the archive lists members differently.
///
/// Locking contract: when this returns, the transaction holds the link lock plus
/// a `users` row lock (`FOR NO KEY UPDATE`) for every resolved or created member
/// Zoo ID, taken once in sorted ID order. Callers that then write channel
/// membership or re-read member state must rely on these locks instead of
/// calling `lock_membership_users` again (a redundant per-member round-trip).
pub(super) async fn channel_users(
    ctx: &mut Context,
    tx: &mut toasty::Transaction<'_>,
    members: &[String],
) -> Result<Vec<ZooUser>, AppError> {
    channel_users_with_additional_users(ctx, tx, members, &[]).await
}

/// Resolve members while acquiring any additional actor rows in the same sorted user lock set.
/// Callers that later create a channel must include its creator here, because the creator may
/// not be present in Slack's current membership list.
///
/// Locking contract: when this returns, the transaction holds the link lock, a
/// per-placeholder advisory lock, and a `users` row lock (`FOR NO KEY UPDATE`)
/// for every resolved or created member Zoo ID **and every additional actor ID**,
/// taken once in sorted ID order. Callers must not re-lock those rows with
/// `lock_membership_users`, and must re-read actor state (e.g. the creator's
/// guest kind) only after this returns, because that read is stable only once
/// the users rows are locked.
pub(super) async fn channel_users_with_additional_users(
    ctx: &mut Context,
    tx: &mut toasty::Transaction<'_>,
    members: &[String],
    additional_user_ids: &[&str],
) -> Result<Vec<ZooUser>, AppError> {
    if members.is_empty() && additional_user_ids.is_empty() {
        return Ok(Vec::new());
    }
    // Serialize mapping reads with link/reconcile. Otherwise an import can resolve a
    // placeholder, let link move its memberships, then insert the stale placeholder ID.
    super::link::lock_links(tx).await?;
    resolve_users_in_id_order_with_additional_users(
        ctx,
        tx,
        members,
        &HashMap::new(),
        additional_user_ids,
    )
    .await
}

/// Resolve a batch using the same deterministic placeholder locks for API and
/// ZIP import paths. Callers that write channel membership use channel_users
/// so mapping reads also serialize with link/reconcile.
async fn resolve_users_in_id_order_with_fallbacks(
    ctx: &mut Context,
    tx: &mut toasty::Transaction<'_>,
    members: &[String],
    fallbacks: &HashMap<String, String>,
) -> Result<Vec<ZooUser>, AppError> {
    resolve_users_in_id_order_with_additional_users(ctx, tx, members, fallbacks, &[]).await
}

async fn resolve_users_in_id_order_with_additional_users(
    ctx: &mut Context,
    tx: &mut toasty::Transaction<'_>,
    members: &[String],
    fallbacks: &HashMap<String, String>,
    additional_user_ids: &[&str],
) -> Result<Vec<ZooUser>, AppError> {
    let mut ordered: Vec<(String, &str)> = members
        .iter()
        .map(|slack_id| (super::user_id(&ctx.team, slack_id), slack_id.as_str()))
        .collect();
    ordered.sort_unstable_by(|left, right| left.0.cmp(&right.0));
    ordered.dedup_by(|left, right| left.0 == right.0);
    // A missing users row cannot be row-locked. Serialize placeholder creation
    // by its deterministic ID before the INSERT ... ON CONFLICT path; competing
    // channel imports then observe the first transaction's committed mapping.
    for (id, _) in &ordered {
        let lock_key = format!("slack-import-user:{id}");
        one(
            tx,
            "SELECT json_build_object('locked',pg_advisory_xact_lock(hashtextextended($1,0)) IS NULL)::text",
            &[&lock_key],
        )
        .await?;
    }
    // Resolve the persisted mapping before changing any user row. `ensure_user` may update a
    // generic placeholder's display name; acquire every mapped Zoo user row first, in the same
    // order as E2EE membership transitions, so that update cannot take a high-ID placeholder
    // before the lower-ID real participant.
    let slack_ids: Vec<&str> = ordered.iter().map(|(_, slack_id)| *slack_id).collect();
    let mut mapped_users: HashMap<String, String> = HashMap::new();
    if !slack_ids.is_empty() {
        let rows = query(
            tx,
            "SELECT json_build_object('slack_user_id',slack_user_id,'id',user_id)::text \
             FROM slack_users s WHERE team_id=$1 \
             AND EXISTS(SELECT FROM slack_user_links l WHERE l.user_id=s.user_id AND l.team_id=s.team_id AND l.slack_user_id=s.slack_user_id) \
             AND slack_user_id IN (SELECT jsonb_array_elements_text($2::jsonb))",
            &[&ctx.team, &json!(slack_ids).to_string()],
        )
        .await?;
        for row in rows {
            if let (Some(slack_id), Some(id)) = (row["slack_user_id"].as_str(), row["id"].as_str())
            {
                mapped_users.insert(slack_id.to_string(), id.to_string());
            }
        }
    }
    let mut user_ids: Vec<String> = ordered
        .iter()
        .map(|(placeholder_id, slack_id)| {
            mapped_users
                .get(*slack_id)
                .cloned()
                .unwrap_or_else(|| placeholder_id.clone())
        })
        .collect();
    user_ids.extend(additional_user_ids.iter().map(|id| (*id).to_owned()));
    let user_refs: Vec<&str> = user_ids.iter().map(String::as_str).collect();
    crate::routes::e2ee_channels::lock_membership_users(tx, &user_refs).await?;

    for (_, slack_id) in ordered {
        // Context survives across the ZIP's per-channel and per-day transactions. Re-read
        // slack_users under the link lock so a Slack link committed between transactions
        // replaces an earlier cached placeholder before this transaction writes content.
        ctx.users.remove(slack_id);
        ctx.user(tx, slack_id, fallbacks.get(slack_id).map(String::as_str))
            .await?;
    }
    members
        .iter()
        .map(|slack_id| {
            ctx.users.get(slack_id).cloned().ok_or_else(|| {
                AppError::Internal(anyhow::anyhow!("Slack import user was not resolved"))
            })
        })
        .collect()
}

/// How a later archive entry refreshes an existing unlinked placeholder's
/// stored `users`/`slack_users` values.
struct PlaceholderRefresh<'a> {
    /// `slack_users.name`
    handle: &'a str,
    /// `users.display_name` (sanitized)
    display: String,
    /// `slack_users.real_name`
    real_name: &'a str,
    /// `users.avatar_url` (kept as the stored value when the entry has no image)
    avatar: &'a str,
    /// `users.is_bot` (sticky: a sparse entry cannot demote an imported bot)
    is_bot: bool,
    /// `slack_users.profile_source`
    profile_source: &'a str,
}

/// An unlinked placeholder row's stored values that a later archive entry may
/// refresh (read from `users`/`slack_users` before the merge).
struct StoredPlaceholder<'a> {
    slack_id: &'a str,
    name: &'a str,
    display_name: &'a str,
    real_name: &'a str,
    avatar_url: &'a str,
    is_bot: bool,
    profile_source: &'a str,
}

fn profile_display_name(profile: Option<&SlackUser>) -> Option<&str> {
    profile.and_then(|p| {
        [
            p.profile.display_name.as_str(),
            p.profile.real_name.as_str(),
            p.real_name.as_str(),
            p.name.as_str(),
        ]
        .into_iter()
        .find(|value| !value.trim().is_empty())
    })
}

/// What a later archive entry (or a `users.info` profile) contributes to name
/// fields: any non-empty `name` / `display_name` / `real_name`. An avatar-only
/// or bot-flag-only entry contributes no name and must not let a message
/// `fallback_name` overwrite a `"profile"`-sourced row's stored names.
fn profile_contributes_name(profile: Option<&SlackUser>) -> bool {
    profile.is_some_and(|p| {
        !p.name.trim().is_empty()
            || !p.profile.display_name.trim().is_empty()
            || !p.profile.real_name.trim().is_empty()
            || !p.real_name.trim().is_empty()
    })
}

/// What a later archive entry (or a `users.info` profile) contributes at the
/// identity level: any non-empty `name` / `display_name` / `real_name` / avatar.
/// A sparse entry (`{"id":"U1"}` with everything blank) contributes nothing.
fn profile_contributes_identity(profile: Option<&SlackUser>) -> bool {
    profile_contributes_name(profile)
        || profile.is_some_and(|p| p.profile.image_72.starts_with("https://"))
}

/// Whether a profile contributes anything at all: identity fields or the bot
/// flag. This is what allows a refresh: a sparse entry must not, by itself,
/// let a message `fallback_name` overwrite a stored placeholder.
fn profile_contributes(profile: Option<&SlackUser>) -> bool {
    profile_contributes_identity(profile) || profile.is_some_and(|p| p.is_bot)
}

/// The `profile_source` recorded when a placeholder is first created: only a
/// profile that actually supplied a name counts as `"profile"`. An avatar-only
/// entry still saves `avatar_url`, but its name comes from the fallback (or the
/// Slack ID when even that is absent), so the next ZIP entry with a public
/// `username` may still fill the name in.
fn initial_profile_source(
    profile: Option<&SlackUser>,
    fallback_name: Option<&str>,
) -> &'static str {
    if profile_contributes_name(profile) {
        "profile"
    } else if fallback_name.is_some() {
        "fallback"
    } else {
        "unknown"
    }
}

/// Merge a later `users.json` profile (or message fallback name) into an
/// existing unlinked placeholder row. Later entries can be sparse (only `id`,
/// with blank `name`/`real_name`/`display_name`/`image_72`): blank fields are
/// deserialization defaults, not data, so each field keeps its stored value
/// unless the profile or fallback really provides a non-empty replacement.
/// Real non-empty profile fields still replace earlier fallback/generic values.
fn merged_placeholder_refresh<'a>(
    stored: &StoredPlaceholder<'a>,
    profile: Option<&'a SlackUser>,
    fallback_name: Option<&'a str>,
) -> PlaceholderRefresh<'a> {
    // The same candidate order as `SlackUser::display_name`, but strict: an
    // entry whose fields are all blank contributes no display name at all
    // (`display_name()` would fall back to the raw Slack ID instead).
    let profile_display = profile_display_name(profile);
    let profile_name = profile
        .map(|p| p.name.as_str())
        .filter(|name| !name.trim().is_empty());
    let profile_real_name = profile
        .map(|p| p.real_name.as_str())
        .filter(|name| !name.trim().is_empty());
    let profile_avatar = profile
        .map(|p| p.profile.image_72.as_str())
        .filter(|url| url.starts_with("https://"));
    let is_bot =
        stored.is_bot || profile.is_some_and(|p| p.is_bot) || stored.slack_id.starts_with('B');
    // A `"profile"`-sourced row keeps its workspace-wide identity: a message fallback
    // must never supply its handle or display name, whether the later profile entry is
    // sparse or only partially populated. Handle and display are chosen separately so
    // that a new display name does not drag an unrelated fallback into the handle.
    let name_fallback = if stored.profile_source == "profile" {
        None
    } else {
        fallback_name
    };
    let handle = profile_name
        .or(name_fallback)
        .filter(|name| !name.is_empty())
        .unwrap_or(if stored.name.is_empty() {
            stored.slack_id
        } else {
            stored.name
        });
    let display = match profile_display.or(name_fallback) {
        Some(candidate) => sanitize_for_display_name(candidate, handle),
        None => stored.display_name.to_string(),
    };
    let real_name = profile_real_name.unwrap_or(stored.real_name);
    let avatar = profile_avatar.unwrap_or(stored.avatar_url);
    let profile_source = if stored.profile_source == "profile" || profile_contributes_name(profile)
    {
        "profile"
    } else if fallback_name.is_some() {
        "fallback"
    } else {
        // The entry provides nothing: keep whatever the row already says.
        stored.profile_source
    };
    PlaceholderRefresh {
        handle,
        display,
        real_name,
        avatar,
        is_bot,
        profile_source,
    }
}

async fn ensure_user(
    tx: &mut toasty::Transaction<'_>,
    team: &str,
    slack_id: &str,
    profile: Option<&SlackUser>,
    fallback_name: Option<&str>,
) -> Result<ZooUser, AppError> {
    let fallback_name = fallback_name.filter(|name| !name.is_empty());
    // 解除後も slack_users は再連携用に残る。現在の本人連携がないときは決定的な ID を使う。
    let id = super::user_id(team, slack_id);
    if let Some(found) = query(
        tx,
        "SELECT json_build_object('id',u.id,'user_name',u.user_name,'linked',s.linked,'name',s.name,'real_name',s.real_name,'profile_source',s.profile_source,'display_name',u.display_name,'is_bot',u.is_bot,'avatar_url',u.avatar_url)::text FROM slack_users s \
         JOIN users u ON u.id=s.user_id WHERE s.team_id=$1 AND s.slack_user_id=$2 \
         AND ((u.id=$3 AND u.guest_kind='deactivated') OR (NOT u.is_deactivated AND EXISTS( \
           SELECT FROM slack_user_links l WHERE l.team_id=$1 AND l.slack_user_id=$2 AND l.user_id=u.id)))",
        &[team, slack_id, &id],
    )
    .await?
    .into_iter()
    .next()
    {
        // A placeholder username can already be referenced by imported message bodies.
        // Keep it stable across later ZIP imports: the mention token has no stored identity,
        // so rewriting it after the token becomes reusable could alter an unrelated user's
        // mention. Preserve the later fallback in display_name and Slack metadata.
        let source = found["profile_source"].as_str().unwrap_or("unknown");
        let stored_display_name = found["display_name"].as_str().unwrap_or_default();
        let generic_legacy_row = source == "unknown"
            && found["name"].as_str() == Some(slack_id)
            && (stored_display_name.trim().is_empty() || stored_display_name == slack_id)
            && found["real_name"]
                .as_str()
                .unwrap_or_default()
                .trim()
                .is_empty();
        // A sparse entry (blank name/display/real_name/avatar, not even the bot
        // flag) must not, by itself, let a message fallback overwrite a stored
        // placeholder. Only a profile that really contributes something does.
        let should_refresh = profile_contributes(profile)
            || (fallback_name.is_some() && (source == "fallback" || generic_legacy_row));
        if found["linked"] == false && should_refresh {
            let id = found["id"].as_str().unwrap_or_default();
            let stored = StoredPlaceholder {
                slack_id,
                name: found["name"].as_str().unwrap_or_default(),
                display_name: stored_display_name,
                real_name: found["real_name"].as_str().unwrap_or_default(),
                avatar_url: found["avatar_url"].as_str().unwrap_or_default(),
                is_bot: found["is_bot"].as_bool().unwrap_or(false),
                profile_source: source,
            };
            let merged = merged_placeholder_refresh(&stored, profile, fallback_name);
            // ZIP 取り込みと差分同期は同じプロフィールで何度も解決し直すため、値が同じときは
            // UPDATE を省く。無条件の UPDATE はファイル数×人数分の不要な行バージョンと
            // WAL を作り、内容の変わらない配信も発生させる。空のプロフィールで何も置き換わら
            // ないときも、ここで全項目の UPDATE が起きない。
            if found["display_name"].as_str() != Some(merged.display.as_str())
                || found["is_bot"].as_bool() != Some(merged.is_bot)
                || found["avatar_url"].as_str().unwrap_or_default() != merged.avatar
            {
                exec(
                    tx,
                    crate::core_import::profile(),
                    &[
                        id,
                        &merged.display,
                        if merged.is_bot { "true" } else { "false" },
                        merged.avatar,
                        team,
                        slack_id,
                    ],
                )
                .await?;
            }
            if found["name"].as_str() != Some(merged.handle)
                || found["real_name"].as_str().unwrap_or_default() != merged.real_name
                || found["profile_source"].as_str() != Some(merged.profile_source)
            {
                exec(
                    tx,
                    "UPDATE slack_users SET name=$3,real_name=$4,profile_source=$5 WHERE team_id=$1 AND slack_user_id=$2 AND NOT linked",
                    &[team, slack_id, merged.handle, merged.real_name, merged.profile_source],
                )
                .await?;
            }
            return Ok(ZooUser {
                id: id.to_string(),
                user_name: found["user_name"].as_str().unwrap_or_default().to_string(),
            });
        }
        return Ok(ZooUser {
            id: found["id"].as_str().unwrap_or_default().to_string(),
            user_name: found["user_name"].as_str().unwrap_or_default().to_string(),
        });
    }

    let handle = profile
        .map(|p| p.name.as_str())
        .filter(|n| !n.trim().is_empty())
        .or(fallback_name)
        .unwrap_or(slack_id);
    let display = profile_display_name(profile)
        .or(fallback_name)
        .unwrap_or(slack_id);
    let display = sanitize_for_display_name(display, handle);
    let is_bot = profile.map(|p| p.is_bot).unwrap_or(false) || slack_id.starts_with('B');
    let avatar = profile
        .map(|p| p.profile.image_72.as_str())
        .filter(|u| u.starts_with("https://"))
        .unwrap_or("");

    // 実在の Zoo のユーザー名を先に取らないよう、プレースホルダには slack- を付ける
    let base = sanitize_for_user_name(
        &format!("slack-{}", sanitize_for_user_name(handle, &id)),
        &id,
    );
    let suffix = id.replace('-', "");
    let mut user_name = None;
    for candidate in std::iter::once(base.clone())
        .chain((0..4).map(|i| format!("{base}_{}", &suffix[i * 6..i * 6 + 6])))
    {
        let candidate: String = candidate.chars().take(80).collect();
        let taken = !query(
            tx,
            "SELECT json_build_object('id',id)::text FROM users WHERE user_name=$1",
            &[&candidate],
        )
        .await?
        .is_empty();
        if !taken {
            user_name = Some(candidate);
            break;
        }
    }
    let user_name = user_name.unwrap_or_else(|| format!("slack_{suffix}"));

    // ログインできず、メンバー一覧にも出ないよう無効化したユーザーとして作る
    exec(
        tx,
        crate::core_import::placeholder(),
        &[
            &id,
            &user_name,
            &display,
            if is_bot { "true" } else { "false" },
            avatar,
            team,
            slack_id,
        ],
    )
    .await?;
    // 空白だけの `real_name` は、値がないのと同じに扱う。そのまま保存すると、
    // 後から公開チャンネルの `username` が届いても「実名あり」と誤認して置き換えられない。
    let real_name = profile.map(|p| p.real_name.as_str()).unwrap_or("");
    let real_name = if real_name.trim().is_empty() {
        ""
    } else {
        real_name
    };
    // `profile_source` records what actually supplied the name/fields. A sparse
    // profile (blank name/display/real_name/avatar — even with `is_bot`) did not
    // supply them, so the row keeps the fallback or `"unknown"` instead.
    exec(
        tx,
        "INSERT INTO slack_users(team_id,slack_user_id,user_id,linked,name,real_name,profile_source) \
         VALUES($1,$2,$3,false,$4,$5,$6) ON CONFLICT (team_id,slack_user_id) DO NOTHING",
        &[
            team,
            slack_id,
            &id,
            handle,
            real_name,
            initial_profile_source(profile, fallback_name),
        ],
    )
    .await?;
    // 過去の本人対応は上書きしない。再連携が先に確定した場合だけ本人を優先する。
    let row = one(
        tx,
        "SELECT json_build_object('id',u.id,'user_name',u.user_name)::text FROM users u \
         WHERE u.id=COALESCE((SELECT l.user_id FROM slack_user_links l JOIN users linked ON linked.id=l.user_id \
           JOIN slack_users s ON s.user_id=l.user_id AND s.team_id=l.team_id AND s.slack_user_id=l.slack_user_id \
           WHERE l.team_id=$1 AND l.slack_user_id=$2 AND NOT linked.is_deactivated),$3) \
         AND (u.id<>$3 OR u.guest_kind='deactivated')",
        &[team, slack_id, &id],
    )
    .await?;
    Ok(ZooUser {
        id: row["id"].as_str().unwrap_or_default().to_string(),
        user_name: row["user_name"].as_str().unwrap_or_default().to_string(),
    })
}

/// 前の試行の再開位置 (チャンネルごとに、取り込んだ最後の日付ファイル名) と、処理済みの件数。
/// 記録がなければ、最初からなので、件数も 0
async fn load_progress(
    db: &mut toasty::Db,
    id: &str,
) -> Result<(HashMap<String, String>, u64, u64), AppError> {
    let mut tx = db.transaction().await?;
    let row = one(
        &mut tx,
        "SELECT json_build_object('progress',import_progress,'processed',processed_messages,'total',total_messages)::text \
         FROM slack_import_jobs WHERE id=$1",
        &[id],
    )
    .await?;
    tx.commit().await?;
    let progress: HashMap<String, String> = row["progress"]
        .as_str()
        .and_then(|v| serde_json::from_str(v).ok())
        .unwrap_or_default();
    let processed = if progress.is_empty() {
        0
    } else {
        row["processed"].as_u64().unwrap_or(0)
    };
    Ok((
        progress,
        processed,
        row["total"].as_u64().unwrap_or_default(),
    ))
}

async fn import(s: &WorkerState, job: &Job, lease: &Lease) -> Result<(), AppError> {
    let team = job
        .team_id
        .clone()
        .ok_or_else(|| AppError::BadRequest("The export has not been analyzed".into()))?;
    let mappings: Vec<Mapping> = serde_json::from_str(job.mappings.as_deref().unwrap_or("[]"))
        .map_err(|e| AppError::BadRequest(format!("Invalid mappings: {e}")))?;
    let tmp = download(s, &job.storage_key, job.file_size).await?;
    lease.check()?;
    // ZIP の展開と JSON の解析は重いので、async のワーカースレッドを止めないよう別スレッドで行う
    let path = tmp.path.clone();
    let (mut archive, slack_users, slack_channels) = blocking(move || {
        let mut archive = ExportArchive::open(&path)?;
        let users = archive.users()?;
        let channels = archive.channels()?;
        Ok((archive, users, channels))
    })
    .await?;
    let slack_channels: HashMap<String, SlackChannel> = slack_channels
        .into_iter()
        .map(|c| (c.id.clone(), c))
        .collect();

    let mut ctx = Context {
        team: team.clone(),
        users: HashMap::new(),
        profiles: slack_users
            .iter()
            .map(|u| (u.id.clone(), u.clone()))
            .collect(),
        fallback_names: HashMap::new(),
        channel_names: HashMap::new(),
        files: FilePolicy::new(s),
        app_id: s.config.slack.app_id.clone(),
    };
    let mut db = s.db.clone();
    let admin = {
        let mut tx = db.transaction().await?;
        let admin = crate::auth::rbac::is_workspace_admin(
            &mut tx,
            &job.created_by,
            s.config.dev_auth_enabled,
        )
        .await?;
        tx.commit().await?;
        admin
    };
    // 取り込みを始められるのは管理者だけ。ユーザーが自分で取り込む方式 (ZIP) をやめたので、管理者でない人が
    // 作ったジョブ (廃止前に作られて残っているもの、管理者でなくなった人のもの) は、権限の確認なしでは実行せず失敗にする
    if !admin {
        return Err(AppError::BadRequest(
            "Only workspace admins can import from Slack".into(),
        ));
    }

    // プレースホルダは、選んだチャンネルのメンバー・投稿者・リアクション・メンションに出る人だけを作る
    // (users.json の全員を作ると、大きいワークスペースで users の同期量が増えるため)

    // 取り込み先チャンネルを決める
    let mut targets = Vec::new();
    {
        let mut tx = db.transaction().await?;
        suppress_app_events(&mut tx).await?;
        // 別のジョブが同じ Slack チャンネルを並行して別の取り込み先へ入れないよう、
        // 確認と登録を Slack チャンネル単位で排他する。デッドロックしないよう ID の順に取る。
        let mut locked: Vec<&str> = mappings
            .iter()
            .filter(|m| !matches!(m.action, MappingAction::Skip))
            .map(|m| m.slack_channel_id.as_str())
            .collect();
        locked.sort_unstable();
        locked.dedup();
        for slack_channel in locked {
            one(
                &mut tx,
                "SELECT json_build_object('locked',pg_advisory_xact_lock(hashtextextended($1,0)) IS NULL)::text",
                &[&format!("slack-channel:{team}:{slack_channel}")],
            )
            .await?;
        }
        // A created channel inserts the importing administrator into channel_user. The
        // membership trigger locks users, so lock the administrator before this transaction
        // updates any existing target channel. Otherwise a note writer can hold users FOR SHARE
        // while waiting for that channel, and this import can hold the channel while waiting for
        // the administrator's users row.
        lock_creator_for_channel_creation(&mut tx, &mappings, &job.created_by).await?;
        // 以前の取り込みで入れたチャンネルへの <#C…> も、取り込み先の今の名前に変換する。
        // 今回選んだチャンネルは、下の対応付けで上書きする。非公開の取り込み先は、参加していない人にも
        // 見える本文へ今の名前を書かないよう、Slack の本文にある名前のままにする。
        for row in query(
            &mut tx,
            "SELECT json_build_object('slack',s.slack_channel_id,'name',c.channel_name)::text \
             FROM slack_channels s JOIN channels c ON c.id=s.channel_id \
             WHERE s.team_id=$1 AND c.deleted_at IS NULL AND NOT c.is_private",
            &[&team],
        )
        .await?
        {
            if let (Some(slack), Some(name)) = (row["slack"].as_str(), row["name"].as_str()) {
                ctx.channel_names
                    .insert(slack.to_string(), name.to_string());
            }
        }
        for mapping in &mappings {
            let Some(channel) = slack_channels.get(&mapping.slack_channel_id) else {
                continue;
            };
            // 開始後に別のジョブが同じチャンネルを取り込んだ場合も、取り込み先はずらさない
            super::import::ensure_same_target(&mut tx, &team, mapping)
                .await
                .map_err(|e| AppError::BadRequest(e.to_string()))?;
            // 以前の取り込みで作ったチャンネルや既存のチャンネルに入れるなら、開始後に外されていないか確かめる
            let reused = match &mapping.action {
                MappingAction::Skip => continue,
                MappingAction::Existing { channel_id } => Some(channel_id.clone()),
                MappingAction::Create { .. } => {
                    let own = super::channel_id(&team, &channel.id);
                    let exists = !query(
                        &mut tx,
                        "SELECT json_build_object('id',id)::text FROM channels WHERE id=$1",
                        &[&own],
                    )
                    .await?
                    .is_empty();
                    exists.then_some(own)
                }
            };
            if let Some(channel_id) = &reused {
                ensure_plaintext_allowed(&mut tx, channel_id).await?;
            } else if matches!(mapping.action, MappingAction::Create { .. })
                && crate::apps::events::guest(&mut tx, &job.created_by).await?
            {
                // 開始した後でゲストになった場合も、通常のチャンネル作成と同じく新しいチャンネルは作らない
                return Err(AppError::BadRequest(format!(
                    "Guests cannot create channels by importing from Slack ({})",
                    channel.id
                )));
            }
            let (target, private) = match &mapping.action {
                MappingAction::Skip => continue,
                MappingAction::Create {
                    name, is_private, ..
                } => {
                    // 非公開チャンネルは常に非公開で作る (start で拒否済みだが、古いジョブにも備える)。
                    // 以前作ったチャンネルを使うときは、その実際の公開・非公開を返す
                    let private = channel.is_private || is_private.unwrap_or(false);
                    create_channel(
                        &mut tx,
                        &team,
                        channel,
                        name,
                        private,
                        &job.created_by,
                        Some((&job.id, &job.token)),
                    )
                    .await?
                }
                MappingAction::Existing { channel_id } => {
                    let found = one(
                        &mut tx,
                        "SELECT json_build_object('id',id,'name',channel_name,'is_private',is_private)::text \
                         FROM channels WHERE id=$1 AND NOT is_dm AND deleted_at IS NULL",
                        &[channel_id],
                    )
                    .await
                    .map_err(|_| {
                        AppError::BadRequest(format!("Channel {channel_id} no longer exists"))
                    })?;
                    if channel.is_private && found["is_private"] != true {
                        return Err(AppError::BadRequest(format!(
                            "Private Slack channel {} must be imported into a private channel",
                            channel.id
                        )));
                    }
                    (
                        (
                            channel_id.clone(),
                            found["name"].as_str().unwrap_or_default().to_string(),
                        ),
                        found["is_private"] == true,
                    )
                }
            };
            if query(
                &mut tx,
                super::register_zip(crate::core_import::restricted()),
                &[&team, &channel.id, &target.0, &job.id, &job.token],
            )
            .await?
            .is_empty()
            {
                return Err(AppError::Conflict(
                    "Slack import target or lease changed".into(),
                ));
            }
            if !private {
                ctx.channel_names
                    .insert(channel.id.clone(), target.1.clone());
            }
            let create = matches!(mapping.action, MappingAction::Create { .. });
            // 取り込み先 (新しく作ったチャンネルも、既存のチャンネルも) に、Slack から取り込んだ印と、取り込みの種類を付ける。
            // 種類は最初の取り込みのものを残す (以前の取り込みで作ったチャンネルへの再取り込みは created のまま)。
            // 最後に取り込んだ日時は、このチャンネルの取り込みが終わったときに更新する (下)
            exec(
                &mut tx,
                crate::core_import::mark_channel(),
                &[&target.0, if create { "created" } else { "existing" }],
            )
            .await?;
            // 取り込みが終わったあとにアーカイブするか (Slack でアーカイブ済みのチャンネルか、管理者の指定)
            let archive = matches!(mapping.action, MappingAction::Create { archive: true, .. });
            targets.push((channel.clone(), target.0, archive));
        }
        check_zip_lease(&mut tx, job).await?;
        tx.commit().await?;
    }

    // 日付ごとにtransactionを分ける前に、選択したZIP範囲のusername fallbackを解決する。
    // アーカイブ全体は保持せず、1日分ずつ解析する。
    let fallback_channels: Vec<SlackChannel> = targets
        .iter()
        .map(|(channel, _, _)| channel.clone())
        .collect();
    let app_id = ctx.app_id.clone();
    let fallback_team = team.clone();
    let (returned, fallback_names) = blocking(move || {
        let mut archive = archive;
        let fallback_names = collect_archive_fallback_names(
            &mut archive,
            &fallback_channels,
            &fallback_team,
            app_id.as_deref(),
        )?;
        Ok((archive, fallback_names))
    })
    .await?;
    archive = returned;
    ctx.fallback_names = fallback_names;

    // 前の試行が、日付ファイルまで取り込んで止まったなら、その続きから始める。日付ファイルは、取り込みの
    // トランザクションごとに、この記録と同時にコミットするので、記録にある分は、取り込み済み。
    // 記録がない (古いジョブや最初の試行) ときは、処理済みの件数も数え直す
    let (mut progress, mut processed, total) = load_progress(&mut db, &job.id).await?;
    // 版のない既存ジョブは旧解析と ID 対応後の解析が混在する。予定件数は書き換えない。
    // 空文字は Slack 会話 ID にならない。最初の日付と同時に集計条件を保存し、
    // 旧ワーカーの進捗を破棄するのは互換処理を始める一度だけにする。
    let unversioned = mappings.first().is_some_and(|m| m.count_version.is_none());
    let mut legacy = unversioned && progress.get("").is_some_and(|v| v == "legacy-v1");
    if unversioned && !legacy && !progress.get("").is_some_and(|v| v == "current-v1") {
        let selected: Vec<_> = targets.iter().map(|(c, _, _)| c.clone()).collect();
        let team = team.clone();
        let (returned, old, current) = blocking(move || {
            let mut archive = archive;
            let mut old = 0;
            let mut current = 0;
            for channel in selected {
                for entry in archive.day_files(&channel) {
                    for m in archive.messages(&entry)? {
                        if m.is_importable_for_team(Some(&team)) {
                            old += 1;
                            current += 1;
                        } else if m.is_zip_candidate(&team) {
                            current += 1;
                        }
                    }
                }
            }
            Ok((archive, old, current))
        })
        .await?;
        archive = returned;
        if total != current {
            if total != old {
                return Err(AppError::Conflict("Slack ZIP message count changed".into()));
            }
            // 旧版が飛ばした編集や、新版で過大計上した日も同じ ID で再適用する。
            legacy = true;
            progress.clear();
            processed = 0;
        }
        progress.insert(
            String::new(),
            if legacy { "legacy-v1" } else { "current-v1" }.into(),
        );
    }
    for (channel, channel_id, _) in &targets {
        lease.check()?;
        {
            let mut tx = db.transaction().await?;
            suppress_app_events(&mut tx).await?;
            lock_zip_target_advisory(&mut tx, &team, &channel.id).await?;
            // channel_users returns with every imported member's users row already
            // locked in stable ID order, so there is no separate membership lock pass.
            // The Slack-target advisory lock is already held. Keep users -> channel row order
            // consistent with encryption conversion and Channel Notes: checking the target
            // (`ensure_zip_target_allowed`) takes SHARE on channels; the membership
            // trigger and note writers can hold users while waiting for that channel row,
            // so the users locks must already be taken before this check.
            let imported_users = channel_users(&mut ctx, &mut tx, &channel.members).await?;
            // メンバーを足す直前にも、実行者がまだ取り込み先にメンバーを足せるか確かめる
            ensure_zip_target_allowed(
                &mut tx,
                &team,
                &channel.id,
                channel_id,
                channel.is_private,
                &job.id,
                &job.token,
            )
            .await?;
            for user in &imported_users {
                // 連携したゲストは、管理者が決めたチャンネルにだけ参加する (取り込みでは足さない)。
                // 未連携のプレースホルダ (guest_kind='deactivated' で is_guest も立つ) は、連携時に
                // 本人へ移せるよう参加情報を残す。
                exec(
                    &mut tx,
                    crate::core_import::join_member(),
                    &[&user.id, channel_id, &team, &channel.id],
                )
                .await?;
            }
            check_zip_lease(&mut tx, job).await?;
            tx.commit().await?;
        }

        let done = progress.get(&channel.id).cloned();
        for entry in archive.day_files(channel) {
            // 日付ファイルは、名前の昇順に処理する。取り込み済みの分は飛ばす
            if done.as_deref().is_some_and(|done| entry.as_str() <= done) {
                continue;
            }
            lease.check()?;
            let (returned, messages) = blocking({
                let entry = entry.clone();
                move || {
                    let mut archive = archive;
                    let messages = archive.messages(&entry)?;
                    Ok((archive, messages))
                }
            })
            .await?;
            archive = returned;
            let mut tx = db.transaction().await?;
            suppress_app_events(&mut tx).await?;
            let importable_messages: Vec<&SlackMessage> = messages
                .iter()
                .filter(|message| message.is_zip_candidate(&team))
                .collect();
            lock_zip_target_advisory(&mut tx, &team, &channel.id).await?;
            resolve_message_users(
                &mut tx,
                &mut ctx,
                &channel.id,
                channel.is_private,
                &importable_messages,
            )
            .await?;
            // 保存のトランザクションで 1 回だけ、削除済みの親への返信を許可する
            // (このあとの投稿ループの `insert_message` が、返信の挿入と既存返信の
            // スレッドへの再接続の両方を行う)。
            allow_deleted_thread_parent(&mut tx).await?;
            // Keep the stable Slack-channel lock before user rows and the target channel.
            // Revalidate the mapping and privacy/deletion/encryption state in every save
            // transaction so a mid-import visibility change cannot leak private history.
            ensure_zip_target_allowed(
                &mut tx,
                &team,
                &channel.id,
                channel_id,
                channel.is_private,
                &job.id,
                &job.token,
            )
            .await?;
            // 編集・削除の履歴を含むエクスポートの記録 (`message_changed` / `message_deleted`) は、投稿として取り込まない。
            // 以前の取り込みで、これらを投稿として入れてしまった分 (編集した日時の重複した投稿、編集してから削除した
            // 投稿の本文) と、削除された元の投稿 (記録はエクスポートに残らない) は、ここで論理削除する。
            // 保存済みの ZIP から再取り込みするだけで片づく (存在しなければ何もしない)
            //
            // - 削除された元の投稿の普通の記録 (`ts` が `original.ts` / `original_ts` と同じ) が同じファイルにあれば、
            //   先に INSERT してから、最後に論理削除する。初回の取り込みと再取り込みで結果が同じになり、その投稿への
            //   返信は、削除された親のスレッドに残る (取り込まないと、返信の親が見つからず、チャンネル直下に出てしまう)。
            // - イベントの `ts` と同じ `ts` の本物の投稿が同じファイルにあれば、その投稿は消さない (ID が同じになるため)。
            let deleted_originals: std::collections::HashSet<&str> = messages
                .iter()
                .filter_map(|m| m.deleted_original_ts())
                .collect();
            let real_ts: std::collections::HashSet<&str> =
                importable_messages.iter().map(|m| m.ts.as_str()).collect();
            apply_batch(
                &mut tx,
                &mut ctx,
                &channel.id,
                channel_id,
                &job.id,
                false,
                &importable_messages,
            )
            .await?;
            // 添付 ID だけの編集は照合件数には含めるが、差分同期の起点にはしない。
            // 保存を見送った投稿の URL を初回同期で取得できるよう、従来の対象だけで進める。
            let last_ts = importable_messages
                .iter()
                .rfind(|m| m.is_importable_for_team(Some(&team)))
                .map(|message| message.ts.as_str());
            processed += if legacy {
                importable_messages
                    .iter()
                    .filter(|m| m.is_importable_for_team(Some(&team)))
                    .count()
            } else {
                importable_messages.len()
            } as u64;
            // 削除する行は、決定的な ID の行のうち、作成日時が Slack の投稿時刻と同じ行だけ (`id_taken_by_other` と同じ判定)
            let mut stale: Vec<serde_json::Value> = Vec::new();
            for event in messages.iter().filter(|m| m.is_history_event()) {
                // `ts` が元の投稿の `ts` と同じ形式の記録は、本物の投稿の ID と同じになるので消さない
                if crate::slack::is_valid_ts(&event.ts)
                    && !real_ts.contains(event.ts.as_str())
                    && event.original_message_ts() != Some(event.ts.as_str())
                {
                    stale.push(serde_json::json!({"id": super::message_id(&team, &channel.id, &event.ts), "ts": event.ts}));
                }
            }
            for original in deleted_originals
                .iter()
                .filter(|ts| crate::slack::is_valid_ts(ts))
            {
                stale.push(serde_json::json!({"id": super::message_id(&team, &channel.id, original), "ts": original}));
            }
            if !stale.is_empty() {
                exec(
                    &mut tx,
                    crate::core_import::remove_history(),
                    &[
                        &serde_json::json!(stale).to_string(),
                        channel_id,
                        &team,
                        &channel.id,
                    ],
                )
                .await?;
            }
            if let Some(ts) = last_ts {
                exec(
                    &mut tx,
                    "UPDATE slack_channels SET last_ts=$3,updated_at=now() WHERE team_id=$1 AND slack_channel_id=$2 \
                     AND (last_ts IS NULL OR last_ts::numeric<$3::numeric)",
                    &[&team, &channel.id, ts],
                )
                .await?;
            }
            // 取り込んだ日付ファイルの記録は、投稿と同じトランザクションでコミットする (再開位置)
            progress.insert(channel.id.clone(), entry);
            // 行のロックを待っている間にリースを奪われていたら、この日の投稿を 1 件も
            // コミットしない。`run_once_until` は `LEASE_LOST` を失敗として記録しない。
            let progress_rows = query(
                &mut tx,
                "UPDATE slack_import_jobs SET processed_messages=$3::bigint,import_progress=$4,updated_at=now() \
                 WHERE id=$1 AND lease_token=$2 AND lease_until>clock_timestamp() \
                 RETURNING json_build_object('ok',true)::text",
                &[
                    &job.id,
                    &job.token,
                    &processed.to_string(),
                    &serde_json::to_string(&progress).map_err(|e| AppError::Internal(e.into()))?,
                ],
            )
            .await?;
            if progress_rows.is_empty() {
                let _ = tx.rollback().await;
                return Err(AppError::Conflict(LEASE_LOST.into()));
            }
            check_zip_lease(&mut tx, job).await?;
            tx.commit().await?;
        }
    }
    // 全対象の処理件数が API で確定した件数と一致してから、完了日時と既読を一緒に保存する。
    for (channel, channel_id, _) in &targets {
        lease.check()?;
        // 既存メンバーに過去ログが未読として大量に出ないよう、既読位置を取り込んだ過去ログの最新まで進める。
        // Core が保存した取り込み投稿のうち現在までの最新を使い、それより新しい通常の投稿の未読は残す。
        let mut tx = db.transaction().await?;
        suppress_app_events(&mut tx).await?;
        exec(
            &mut tx,
            crate::core_import::read_zip(),
            &[channel_id, &team, &channel.id],
        )
        .await?;
        // このチャンネルの取り込みが終わった日時 (UTC。`timestamp` の列はほかの列と同じく UTC で持つ)
        if query(
            &mut tx,
            crate::core_import::finish_zip(),
            &[channel_id, &team, &channel.id, &job.id, &job.token],
        )
        .await?
        .is_empty()
        {
            return Err(AppError::Conflict(
                "Slack ZIP target, progress or lease changed".into(),
            ));
        }
        tx.commit().await?;
    }

    // 取り込みで作ったチャンネルの所有者を、Slack で作った人 (未連携ならプレースホルダ) にする。
    // 投稿者・メンバーのプレースホルダができた後に行う
    let mut tx = db.transaction().await?;
    super::owner::apply(&mut tx, &team, "").await?;
    tx.commit().await?;
    // 取り込み中に連携した人の分も含め、連携済みの人の投稿をプレースホルダから本人へ移す
    super::link::drain_team(&mut db, &team).await?;

    // 添付の取得へ進む。トークンがなければ保留のまま完了にする。
    let mut tx = db.transaction().await?;
    let pending = one(
        &mut tx,
        "SELECT json_build_object('count',count(*))::text FROM slack_files WHERE job_id=$1",
        &[&job.id],
    )
    .await?["count"]
        .as_i64()
        .unwrap_or(0);
    let next = if pending > 0 && s.config.slack.import_bot_token.is_some() {
        "fetching_files"
    } else {
        "completed"
    };
    // Slack でアーカイブ済みのチャンネルと、管理者がアーカイブを指定したチャンネルは、作った取り込み先も最後に
    // まとめてアーカイブする。途中でアーカイブすると、再開したときに取り込み先の確認 (`ensure_plaintext_allowed`) で止まるため。
    // アーカイブした公開チャンネルは、作った人を加えて所有者にする (`owner`)。上の所有者の確認はアーカイブの前なので、
    // アーカイブと同じトランザクションで (ジョブの完了と一緒に) もう一度そろえる
    let archive: Vec<(&str, &str)> = targets
        .iter()
        .filter(|(_, _, archive)| *archive)
        .map(|(channel, channel_id, _)| (channel.id.as_str(), channel_id.as_str()))
        .collect();
    if !archive.is_empty() {
        super::owner::archive_and_apply(&mut tx, &team, &archive, &job.id, &job.token).await?;
    }
    // リースを持っているときだけ完了にする。アーカイブと所有者の変更 (ロック待ちが入る) の間にリースが切れて、
    // ほかのワーカーがジョブを取り直していたら、チャンネルの変更ごとロールバックする (進捗の更新と同じ)
    let completed = query(
        &mut tx,
        super::finish_import(crate::core_import::restricted()),
        &[
            &job.id,
            &job.token,
            next,
            &processed.to_string(),
            &pending.to_string(),
        ],
    )
    .await?;
    if completed.is_empty() {
        let _ = tx.rollback().await;
        return Err(AppError::Conflict(LEASE_LOST.into()));
    }
    tx.commit().await?;
    // ZIP はエクスポートとして残し、管理者が消すか新しい ZIP に置き換わるまで使う
    Ok(())
}

/// 開始のあとに暗号化チャンネルになった場合 (#367) も、ジョブの実行時に書き込みを止める (#358)。
/// チャンネルの行を `FOR KEY SHARE` で読むので、暗号化への切り替え (行を `FOR UPDATE` でロックする) と直列になり、
/// 同じトランザクションのあとの書き込みが、切り替えのあとに平文を入れることはない
pub(super) async fn ensure_plaintext_allowed(
    tx: &mut toasty::Transaction<'_>,
    channel_id: &str,
) -> Result<(), AppError> {
    if crate::routes::e2ee_channels::lock_encryption(tx, channel_id).await? {
        return Err(crate::routes::e2ee_channels::plaintext_forbidden());
    }
    Ok(())
}

/// Serialize each ZIP data transaction with remapping of this Slack channel.
/// The lock order is Slack-channel advisory lock -> users -> target channel.
pub(super) async fn lock_zip_target_advisory(
    tx: &mut toasty::Transaction<'_>,
    team: &str,
    slack_channel_id: &str,
) -> Result<(), AppError> {
    one(
        tx,
        "SELECT json_build_object('locked',pg_advisory_xact_lock(hashtextextended($1,0)) IS NULL)::text",
        &[&format!("slack-channel:{team}:{slack_channel_id}")],
    )
    .await?;
    Ok(())
}

// 宛先などのロック待ちが終わってから、ジョブ行を固定して期限を確認する。
async fn check_zip_lease(tx: &mut toasty::Transaction<'_>, job: &Job) -> Result<(), AppError> {
    if query(
        tx,
        include_str!("check_zip_lease.sql"),
        &[&job.id, &job.token],
    )
    .await?
    .is_empty()
    {
        return Err(AppError::Conflict(LEASE_LOST.into()));
    }
    Ok(())
}

/// Lock and revalidate the ZIP's selected destination at the point each data
/// transaction is saved. Call after membership users are locked.
async fn ensure_zip_target_allowed(
    tx: &mut toasty::Transaction<'_>,
    team: &str,
    slack_channel_id: &str,
    channel_id: &str,
    slack_private: bool,
    job: &str,
    token: &str,
) -> Result<(), AppError> {
    let mapping = query(
        tx,
        "SELECT json_build_object('channel_id',channel_id)::text FROM slack_channels WHERE team_id=$1 AND slack_channel_id=$2 FOR SHARE",
        &[team, slack_channel_id],
    )
    .await?
    .into_iter()
    .next();
    if mapping.as_ref().and_then(|row| row["channel_id"].as_str()) != Some(channel_id) {
        return Err(AppError::Conflict(format!(
            "Slack channel {slack_channel_id} no longer maps to the selected Zoo channel"
        )));
    }

    let target = query(
        tx,
        crate::core_import::pin_zip(),
        &[channel_id, team, slack_channel_id, job, token],
    )
    .await?
    .into_iter()
    .next()
    .ok_or_else(|| AppError::BadRequest(format!("Channel {channel_id} no longer exists")))?;
    if target["deleted"] == true {
        return Err(AppError::BadRequest(format!(
            "Channel {channel_id} no longer exists"
        )));
    }
    let Some(approved) = target["approved"].as_bool() else {
        return Err(AppError::Conflict(
            "Slack import approval or lease changed".into(),
        ));
    };
    if (slack_private || approved) && target["private"] != true {
        return Err(AppError::BadRequest(format!(
            "Private Slack channel {slack_channel_id} must be imported into a private channel"
        )));
    }
    if target["private"] != approved {
        return Err(AppError::BadRequest(
            "Slack import visibility changed".into(),
        ));
    }
    if target["encrypted"] == true {
        return Err(crate::routes::e2ee_channels::plaintext_forbidden());
    }
    Ok(())
}

pub(super) async fn create_channel(
    tx: &mut toasty::Transaction<'_>,
    team: &str,
    channel: &SlackChannel,
    name: &str,
    is_private: bool,
    admin: &str,
    job: Option<(&str, &str)>,
) -> Result<((String, String), bool), AppError> {
    let (job_id, token) = job.unwrap_or_default();
    validate_channel_name(name)?;
    let id = super::channel_id(team, &channel.id);
    let description: String = channel
        .purpose
        .value
        .chars()
        .take(MAX_CHANNEL_DESCRIPTION_LENGTH)
        .collect();
    let taken = query(
        tx,
        "SELECT json_build_object('id',id)::text FROM channels WHERE channel_name=$1 AND id<>$2",
        &[name, &id],
    )
    .await?;
    if !taken.is_empty() {
        return Err(AppError::BadRequest(format!(
            "Channel name '{name}' is already taken"
        )));
    }
    let created = channel.created.max(0).to_string();
    let args: [&str; 10] = [
        &id,
        name,
        &description,
        admin,
        if is_private { "true" } else { "false" },
        &created,
        team,
        &channel.id,
        job_id,
        token,
    ];
    let inserted = query(tx, crate::core_import::create_channel(), &args).await?;
    if job_id.is_empty() && !inserted.is_empty() {
        if query(tx,"INSERT INTO slack_channels(team_id,slack_channel_id,channel_id,last_ts,creator_slack_user_id)
         SELECT $1,$2,$3,'0',slack_user_id FROM slack_user_links WHERE user_id=$4 AND team_id=$1 AND slack_user_id=$5 FOR SHARE RETURNING '{}'::text",
         &[team,&channel.id,&id,admin,&channel.creator]).await?.is_empty(){return Err(AppError::Conflict("Slack link changed".into()));}
    }
    // 決定的な ID のチャンネルがすでにあるのに、この Slack チャンネルの取り込み先として記録されていなければ、
    // 取り込みで作ったものではない (`POST /api/channels` は任意の ID を受け付ける)。他人のチャンネルを再利用して
    // 履歴を流し込まないよう、名前を出さずに断る。存在の確認と INSERT を別の文にすると、その間に作られた
    // チャンネルを見逃すので、INSERT 自身の結果 (実際に作れたか) で判定する
    if inserted.is_empty()
        && query(
            tx,
            "SELECT json_build_object('ok',true)::text FROM slack_channels \
             WHERE team_id=$1 AND slack_channel_id=$2 AND channel_id=$3",
            &[team, &channel.id, &id],
        )
        .await?
        .is_empty()
    {
        // 上の名前の確認のあと、INSERT までの間に同じ名前のチャンネルが作られた (名前の UNIQUE との競合)。
        // DB のエラーでジョブを失敗させず、名前が使われていることを伝える。ジョブの中では、名前の確認と同じく
        // `BadRequest` にする (API の事前確認 `import.rs` は 409 を返すが、ジョブでは `BadRequest` だけが
        // 再試行しない恒久的な失敗になる。`Conflict` はリースの喪失にも使うので避ける)
        if !query(
            tx,
            "SELECT json_build_object('id',id)::text FROM channels WHERE channel_name=$1 AND id<>$2",
            &[name, &id],
        )
        .await?
        .is_empty()
        {
            return Err(AppError::BadRequest(format!(
                "Channel name '{name}' is already taken"
            )));
        }
        if query(tx, "SELECT '{}'::text FROM channels WHERE id=$1", &[&id])
            .await?
            .is_empty()
        {
            return Err(AppError::Conflict(LEASE_LOST.into()));
        }
        return Err(AppError::BadRequest(format!(
            "Slack channel {} cannot be imported into a new channel because a channel with the same ID already exists",
            channel.id
        )));
    }
    // 作成した管理者もメンバーに入れる (zoo でチャンネルを作ったときと同じ)
    exec(tx, crate::core_import::join_creator(), &[admin, &id]).await?;
    let row = one(
        tx,
        "SELECT json_build_object('name',channel_name,'is_private',is_private)::text FROM channels WHERE id=$1",
        &[&id],
    )
    .await?;
    // 以前公開で取り込んだチャンネルが残っていたら、非公開の履歴は入れない
    if is_private && row["is_private"] != true {
        return Err(AppError::BadRequest(format!(
            "Slack channel {} was imported into a public channel; it cannot be imported as private",
            channel.id
        )));
    }
    Ok((
        (id, row["name"].as_str().unwrap_or(name).to_string()),
        row["is_private"] == true,
    ))
}

/// 投稿のリアクションを入れる (すでにあるものは変えない)。投稿が zoo になければ何もしない
pub(super) async fn insert_reactions(
    slack_channel: &str,
    tx: &mut toasty::Transaction<'_>,
    ctx: &mut Context,
    id: &str,
    message: &SlackMessage,
) -> Result<(), AppError> {
    for reaction in &message.reactions {
        let Some(emoji) = reaction_emoji(&reaction.name) else {
            continue;
        };
        for slack_user in &reaction.users {
            let reactor = ctx.user(tx, slack_user, None).await?;
            exec(
                tx,
                crate::core_import::react(),
                &[
                    &super::reaction_id(id, &reactor.id, &emoji),
                    id,
                    &reactor.id,
                    &emoji,
                    &message.ts,
                    &ctx.team,
                    slack_user,
                    slack_channel,
                ],
            )
            .await?;
        }
    }
    Ok(())
}

/// Resolve all users touched by a ZIP message batch in one stable order before
/// any message, mention, or reaction is inserted. The ZIP importer processes a
/// day file in one transaction; resolving IDs one at a time lets two imports
/// create the same placeholders in opposite orders and deadlock.
///
/// `suppress_message_fallbacks` keeps message-derived fallbacks
/// (`username`/`bot_profile.name`) out of the resolution: those names would
/// otherwise become the workspace-wide placeholder display name and could leak
/// into public channels that mention the same Slack user. The ZIP importer
/// passes the archive's channel privacy flag (a private channel's fallbacks
/// must never reach the workspace-wide names that public mentions also resolve
/// against); the API sync (`sync::store`) always passes `true` because
/// `conversations.history` / `conversations.replies` pages do not carry the
/// channel's visibility at page-fetch time (see `sync::store`).
pub(super) async fn resolve_message_users(
    tx: &mut toasty::Transaction<'_>,
    ctx: &mut Context,
    slack_channel: &str,
    suppress_message_fallbacks: bool,
    messages: &[&SlackMessage],
) -> Result<(), AppError> {
    // Serialize the mapping snapshot and profile writes with link/reconcile. This
    // must precede user-row locks: linking takes slack_users before users.
    super::link::lock_links(tx).await?;
    let mut members = Vec::new();
    let mut fallbacks: HashMap<String, (u8, String)> = HashMap::new();
    let candidates: Vec<&SlackMessage> = messages
        .iter()
        .copied()
        .filter(|message| !(ctx.app_id.is_some() && message.app_id == ctx.app_id))
        .collect();
    let ts_list: Vec<&str> = candidates
        .iter()
        .map(|message| message.ts.as_str())
        .collect();
    let mapped_messages = mapped_many(tx, &ctx.team, slack_channel, &ts_list).await?;
    for message in candidates {
        if mapped_messages
            .get(&message.ts)
            .is_some_and(|(_, origin)| origin == "zoo")
        {
            continue;
        }
        let author = message.author().unwrap_or_default();
        members.push(author.to_string());
        // An archive profile takes precedence in ensure_user. When it is absent, preserve
        // the same fallback order used by insert_message: username, then bot_profile.name.
        // Suppressed fallbacks never contribute: a name gleaned from a channel whose
        // visibility the page fetch could not confirm must not reach the
        // workspace-wide placeholder names that public mentions also resolve against.
        if !suppress_message_fallbacks
            && let Some((priority, name)) = message_fallback_name(message)
        {
            let replace = fallbacks
                .get(author)
                .is_none_or(|(existing_priority, _)| priority < *existing_priority);
            if replace {
                fallbacks.insert(author.to_string(), (priority, name.to_string()));
            }
        }
        members.extend(super::convert::mentioned_users(&message.text));
        for reaction in &message.reactions {
            if super::convert::reaction_emoji(&reaction.name).is_some() {
                members.extend(reaction.users.iter().cloned());
            }
        }
    }
    let fallbacks = fallbacks
        .into_iter()
        .map(|(user, (_, fallback))| (user, fallback))
        .collect();
    resolve_users_in_id_order_with_fallbacks(ctx, tx, &members, &fallbacks).await?;
    Ok(())
}

/// Pre-resolve a specific set of Slack users (with optional author fallbacks)
/// under the link and user-row locks before any `channels` row lock is taken.
pub(super) async fn resolve_users(
    tx: &mut toasty::Transaction<'_>,
    ctx: &mut Context,
    slack_ids: &[String],
    fallbacks: &HashMap<String, String>,
) -> Result<(), AppError> {
    if slack_ids.is_empty() {
        return Ok(());
    }
    // Serialize mapping reads and profile updates with link/reconcile before
    // taking any user-row locks (linking takes slack_users before users).
    super::link::lock_links(tx).await?;
    resolve_users_in_id_order_with_fallbacks(ctx, tx, slack_ids, fallbacks).await?;
    Ok(())
}

/// Collect final fallback names before any ZIP user placeholder or message is written.
///
/// Only public channels contribute: a name gleaned from private-channel messages (a bot's
/// `username`/`bot_profile.name` that only posts there) must never populate the
/// workspace-wide placeholder display name, nor leak into another channel's mentions or
/// placeholder updates. Workspace-wide `users.json` profiles are unaffected — they are
/// explicit archive data, not message-derived fallbacks.
fn collect_archive_fallback_names<R: std::io::Read + std::io::Seek>(
    archive: &mut ExportArchive<R>,
    channels: &[SlackChannel],
    team: &str,
    app_id: Option<&str>,
) -> Result<HashMap<String, String>, AppError> {
    let mut fallbacks: HashMap<String, (u8, String)> = HashMap::new();
    for channel in channels {
        if channel.is_private {
            continue;
        }
        for entry in archive.day_files(channel) {
            for message in archive.messages(&entry)? {
                if !message.is_zip_candidate(team)
                    || message
                        .app_id
                        .as_deref()
                        .is_some_and(|message_app| Some(message_app) == app_id)
                {
                    continue;
                }
                let Some(author) = message.author() else {
                    continue;
                };
                let Some((priority, name)) = message_fallback_name(&message) else {
                    continue;
                };
                let replace = fallbacks
                    .get(author)
                    .is_none_or(|(existing_priority, _)| priority < *existing_priority);
                if replace {
                    fallbacks.insert(author.to_string(), (priority, name.to_string()));
                }
            }
        }
    }
    Ok(fallbacks
        .into_iter()
        .map(|(user, (_, name))| (user, name))
        .collect())
}

pub(super) fn message_fallback_name(message: &SlackMessage) -> Option<(u8, &str)> {
    message
        .username
        .as_deref()
        .filter(|name| !name.is_empty())
        .map(|name| (0, name))
        .or_else(|| {
            message
                .bot_profile
                .as_ref()
                .map(|profile| profile.name.as_str())
                .filter(|name| !name.is_empty())
                .map(|name| (1, name))
        })
}

/// 投稿の表示用の内容。取り込み (`insert_message`) と、編集の反映 (`sync` のヒント) で共有する
pub(super) struct Rendered {
    pub(super) content: String,
    /// 部品の木の JSON (`messages.components`。なければ空)
    pub(super) components: String,
    /// 投稿者の本文と区別するため、実際に名前を補ったファイルだけを記録する。
    pub(super) filled: serde_json::Map<String, serde_json::Value>,
    has_attachment: bool,
    queued: HashMap<String, (SlackFile, bool)>,
}

/// 投稿の本文とカードを作る。メンションされた人のプレースホルダも作る
pub(super) async fn render_message(
    tx: &mut toasty::Transaction<'_>,
    ctx: &mut Context,
    message: &SlackMessage,
    id: &str,
    slack_channel: &str,
) -> Result<Rendered, AppError> {
    // メンションされた人のプレースホルダを先に作り、本文の <@U…> を解決できるようにする
    for mentioned in super::convert::mentioned_users(&message.text) {
        ctx.user(tx, &mentioned, None).await?;
    }
    let content = mrkdwn_to_mfm(&message.text, &*ctx);
    let doc = message.components(&*ctx);
    let components = doc.as_ref().map(|d| d.to_json()).unwrap_or_default();
    // 本文が部品にしかない bot 投稿は、部品の文字を本文にも入れる (通知・一覧・旧クライアント用)。
    // 部品にできなかったときも、fallback などの文字列を残して投稿が欠けないようにする。
    let mut content = if content.trim().is_empty() {
        doc.as_ref()
            .map(|d| d.fallback_text(crate::validation::MAX_MESSAGE_CONTENT_LENGTH))
            .unwrap_or_default()
    } else {
        content
    };
    if content.trim().is_empty() {
        content = super::convert::truncate_content(message.attachments_text());
    }
    // 本文のないファイルだけの投稿は、添付として取得しないファイルの名前を本文に残す。取り込めないファイル
    // (外部サービスの共有・削除済みなど) や、取得をスキップ (サイズ・形式) または保留 (トークンなし) する
    // ファイルだけの投稿が空にならないようにする。取得する添付は添付として表示するので、名前は入れない
    // 補った名前の行は `slack_files.in_content` に覚える (投稿者が書いた本文と区別して、後から更新するため)
    let mut queued = HashMap::new();
    let mut done = HashMap::new();
    let mut filled = serde_json::Map::new();
    if !message.files.is_empty() {
        // 取得確定と同じ順で投稿、添付をロックする。新規投稿には取得行がない。
        let existing = query(tx, crate::core_import::pin_message(), &[id]).await?;
        let rows = if existing.is_empty() {
            Vec::new()
        } else {
            query(
                tx,
                crate::core_import::queued_files(),
                &[&ctx.team, id, slack_channel],
            )
            .await?
        };
        for row in rows {
            if row["done"] == true {
                let file_id = row["id"].as_str().unwrap_or_default();
                done.insert(file_id.to_owned(), row["attached"] == true);
                continue;
            }
            let retry = row["slack_channel_id"].is_null() || row["retry"] == true;
            let stored: SlackFile =
                serde_json::from_value(row).map_err(|e| AppError::Internal(e.into()))?;
            queued.insert(stored.id.clone(), (stored, retry));
        }
        if content.trim().is_empty() {
            let include =
                |file: &SlackFile| !done.contains_key(&file.id) && !ctx.files.will_fetch(file);
            // 新版で URL が欠けても、旧版から待機中の添付は後で取得できる。
            // 本文と同じ名前を ID ごとに覚え、切り詰めで欠けた行は対象にしない。
            let mut names = Vec::new();
            for file in message.files.iter().filter(|f| include(f)) {
                if let Some(name) = file.display_name() {
                    names.push((file, attachment_name(name)));
                }
            }
            content = super::convert::truncate_content(
                names
                    .iter()
                    .map(|(_, name)| name.as_str())
                    .collect::<Vec<_>>()
                    .join("\n"),
            );
            for ((file, name), line) in names.into_iter().zip(content.split('\n')) {
                if name == line && !name.is_empty() && !file.id.is_empty() {
                    filled.insert(file.id.clone(), json!(name));
                }
            }
        }
    }
    Ok(Rendered {
        has_attachment: message
            .files
            .iter()
            .any(|f| !f.id.is_empty() && f.is_visible_file() && done.get(&f.id) == Some(&true)),
        content,
        components,
        filled,
        queued,
    })
}

/// `mapped` を投稿の `ts` 集合で一括取得する。プリ解決のたびに投稿数分の
/// DB 往復を発行しないため、取り込みの事前解決で使う。
async fn mapped_many(
    tx: &mut toasty::Transaction<'_>,
    team: &str,
    slack_channel: &str,
    ts: &[&str],
) -> Result<HashMap<String, (String, String)>, AppError> {
    if ts.is_empty() {
        return Ok(HashMap::new());
    }
    let rows = query(
        tx,
        "SELECT json_build_object('ts',ts,'id',message_id,'origin',origin)::text \
         FROM slack_message_map WHERE team_id=$1 AND slack_channel_id=$2 \
         AND ts IN (SELECT jsonb_array_elements_text($3::jsonb))",
        &[team, slack_channel, &json!(ts).to_string()],
    )
    .await?;
    let mut mappings = HashMap::new();
    for row in rows {
        if let (Some(ts), Some(id), Some(origin)) = (
            row["ts"].as_str(),
            row["id"].as_str(),
            row["origin"].as_str(),
        ) {
            mappings.insert(ts.to_string(), (id.to_string(), origin.to_string()));
        }
    }
    Ok(mappings)
}

/// Slack の `ts` に結び付いた Zoo のメッセージ (`slack_message_map`)。(メッセージ ID, 出どころ `zoo` / `slack`)
pub(super) async fn mapped(
    tx: &mut toasty::Transaction<'_>,
    team: &str,
    slack_channel: &str,
    ts: &str,
) -> Result<Option<(String, String)>, AppError> {
    let rows = query(
        tx,
        "SELECT json_build_object('id',message_id,'origin',origin)::text FROM slack_message_map \
         WHERE team_id=$1 AND slack_channel_id=$2 AND ts=$3",
        &[team, slack_channel, ts],
    )
    .await?;
    Ok(rows.first().and_then(|r| {
        Some((
            r["id"].as_str()?.to_string(),
            r["origin"].as_str()?.to_string(),
        ))
    }))
}

/// 決定的な ID の行が、取り込みで作った行ではないか。取り込みで作った行は、取り込み先のチャンネルにあり、
/// 作成日時が Slack の投稿時刻と同じ (API で作る投稿の作成日時はサーバーが決めるので、これと一致させられない)。
pub(super) async fn id_taken_by_other(
    tx: &mut toasty::Transaction<'_>,
    id: &str,
    channel_id: &str,
    ts: &str,
) -> Result<bool, AppError> {
    Ok(!query(
        tx,
        "SELECT json_build_object('id',id)::text FROM messages WHERE id=$1 \
         AND (channel_id<>$2 OR created_at<>(to_timestamp($3::numeric) AT TIME ZONE 'UTC')::timestamp(3))",
        &[id, channel_id, ts],
    )
    .await?
    .is_empty())
}

/// 取り込みの間だけ、削除済みの親への返信を許可する (`zoo.slack_import` の設定)。
/// スレッド化のトリガーは通常、削除済みの親への返信を拒否する。取り込みでは、ZIP の日付ファイルが
/// 区切られたせいで返信だけが先に入ることや、削除済みの親があとから見つかることがあるため、
/// 保存のトランザクションごとに 1 回だけ許可を与える (`set_config` の `true` はトランザクション
/// 内だけなので、コミット・ロールバックで自動的に戻る)。投稿 1 件ごとに呼ぶと同じトランザクションで
/// 何度も同じ設定文が走るので、返信の挿入と既存返信のスレッドへの再接続を含む保存トランザクションの
/// 呼び出し元 (ZIP の日付トランザクション・`sync::store`・`hints::apply`) が 1 回だけ呼ぶこと。
pub(super) async fn allow_deleted_thread_parent(
    tx: &mut toasty::Transaction<'_>,
) -> Result<(), AppError> {
    one(
        tx,
        "SELECT json_build_object('ok',set_config('zoo.slack_import','on',true))::text",
        &[],
    )
    .await?;
    Ok(())
}

fn slack_ts_candidates(ts: &str) -> Vec<String> {
    let mut out = vec![ts.to_string()];
    if let Some((secs, frac)) = ts.split_once('.') {
        let stripped = frac.trim_end_matches('0');
        let trimmed = if stripped.is_empty() {
            format!("{secs}.0")
        } else {
            format!("{secs}.{stripped}")
        };
        if !out.contains(&trimmed) {
            out.push(trimmed);
        }
        if stripped.is_empty() {
            let bare = secs.to_string();
            if !out.contains(&bare) {
                out.push(bare);
            }
        }
    }
    out
}

/// 投稿に含まれる Slack 転送・引用（`is_share` / `is_msg_unfurl`）を Zoo のメッセージ UUID に解決する。
/// `slack_message_map` に一致する行があればその ID を優先し、なければ決定的な ID を計算して返す。
/// `reserve_unmapped` が真のときは未取り込みの決定的 ID をアドバイザリロック下で `slack_forward_targets` に予約して
/// 事前作成なりすましを防ぎ、既に Slack 由来でない別投稿（チャネルや作成時刻が不一致）が占有している ID は除外する。
pub(super) async fn resolve_forwarded_ids(
    tx: &mut toasty::Transaction<'_>,
    team: &str,
    message: &SlackMessage,
    reserve_unmapped: bool,
) -> Result<Vec<String>, AppError> {
    let refs = message.forwarded_refs(Some(team));
    if refs.is_empty() {
        return Ok(Vec::new());
    }
    let map_candidates: Vec<serde_json::Value> = refs
        .iter()
        .flat_map(|r| {
            slack_ts_candidates(&r.ts).into_iter().map(move |cand_ts| {
                serde_json::json!({
                    "slack_channel_id": r.slack_channel_id,
                    "req_ts": r.ts,
                    "cand_ts": cand_ts,
                })
            })
        })
        .collect();
    let input =
        serde_json::to_string(&map_candidates).map_err(|err| AppError::Internal(err.into()))?;
    let rows = query(
        tx,
        "SELECT json_build_object('slack_channel_id',m.slack_channel_id,'req_ts',r.req_ts,'matched_ts',m.ts,'message_id',m.message_id)::text \
         FROM slack_message_map m \
         JOIN jsonb_to_recordset($2::jsonb) AS r(slack_channel_id text, req_ts text, cand_ts text) \
           ON m.slack_channel_id=r.slack_channel_id AND m.ts=r.cand_ts \
         WHERE m.team_id=$1",
        &[team, &input],
    )
    .await?;
    let mut mapped_ids: HashMap<(String, String), String> = HashMap::with_capacity(rows.len());
    for row in rows {
        if let (Some(ch), Some(req_ts), Some(matched_ts), Some(id)) = (
            row["slack_channel_id"].as_str(),
            row["req_ts"].as_str(),
            row["matched_ts"].as_str(),
            row["message_id"].as_str(),
        ) {
            let key = (ch.to_string(), req_ts.to_string());
            if matched_ts == req_ts || !mapped_ids.contains_key(&key) {
                mapped_ids.insert(key, id.to_string());
            }
        }
    }

    let unmapped_refs: Vec<_> = refs
        .iter()
        .filter(|r| !mapped_ids.contains_key(&(r.slack_channel_id.clone(), r.ts.clone())))
        .collect();
    let mut resolved_derived: HashMap<(String, String), String> = HashMap::new();
    if !unmapped_refs.is_empty() {
        let mut derived_candidates: Vec<serde_json::Value> = Vec::new();
        let mut lock_ids: Vec<String> = Vec::new();
        for r in &unmapped_refs {
            for cand_ts in slack_ts_candidates(&r.ts) {
                let derived = super::message_id(team, &r.slack_channel_id, &cand_ts);
                lock_ids.push(derived.clone());
                derived_candidates.push(serde_json::json!({
                    "slack_channel_id": r.slack_channel_id,
                    "req_ts": r.ts,
                    "ts": cand_ts,
                    "is_primary": cand_ts == r.ts,
                    "message_id": derived,
                }));
            }
        }
        if reserve_unmapped {
            super::lock_message_id_reservation(tx, &lock_ids).await?;
        }
        let derived_json = serde_json::to_string(&derived_candidates)
            .map_err(|err| AppError::Internal(err.into()))?;
        let status_rows = query(
            tx,
            "SELECT json_build_object(\
                'message_id', r.message_id,\
                'slack_channel_id', r.slack_channel_id,\
                'req_ts', r.req_ts,\
                'ts', r.ts,\
                'is_primary', r.is_primary,\
                'exists', m.id IS NOT NULL,\
                'valid', (\
                    m.id IS NOT NULL \
                    AND m.created_at = (to_timestamp(r.ts::numeric) AT TIME ZONE 'UTC')::timestamp(3) \
                    AND (sc.channel_id IS NULL OR m.channel_id = sc.channel_id)\
                )\
             )::text \
             FROM jsonb_to_recordset($2::jsonb) AS r(slack_channel_id text, req_ts text, ts text, is_primary boolean, message_id text) \
             LEFT JOIN messages m ON m.id = r.message_id \
             LEFT JOIN slack_channels sc ON sc.team_id = $1 AND sc.slack_channel_id = r.slack_channel_id",
            &[team, &derived_json],
        )
        .await?;

        #[derive(Clone)]
        struct DerivedStatus {
            message_id: String,
            ts: String,
            is_primary: bool,
            exists: bool,
            valid: bool,
        }
        let mut by_ref: HashMap<(String, String), Vec<DerivedStatus>> = HashMap::new();
        for row in status_rows {
            if let (Some(ch), Some(req_ts), Some(ts), Some(msg_id)) = (
                row["slack_channel_id"].as_str(),
                row["req_ts"].as_str(),
                row["ts"].as_str(),
                row["message_id"].as_str(),
            ) {
                by_ref
                    .entry((ch.to_string(), req_ts.to_string()))
                    .or_default()
                    .push(DerivedStatus {
                        message_id: msg_id.to_string(),
                        ts: ts.to_string(),
                        is_primary: row["is_primary"] == true,
                        exists: row["exists"] == true,
                        valid: row["valid"] == true,
                    });
            }
        }
        let mut reserve_rows: Vec<serde_json::Value> = Vec::new();
        for r in &unmapped_refs {
            let key = (r.slack_channel_id.clone(), r.ts.clone());
            let Some(cands) = by_ref.get(&key) else {
                continue;
            };
            let primary = cands.iter().find(|c| c.is_primary);
            if let Some(existing_valid) = cands.iter().find(|c| c.valid) {
                resolved_derived.insert(key, existing_valid.message_id.clone());
                continue;
            }
            let Some(primary) = primary else {
                continue;
            };
            if primary.exists {
                // 既に別投稿（事前作成されたなりすまし等）に占有されている決定的 ID は紐付けない
                tracing::warn!(
                    message_id = %primary.message_id,
                    team,
                    "Skipped Slack forward reference whose deterministic ID is occupied by a non-matching message"
                );
                continue;
            }
            if reserve_unmapped {
                reserve_rows.push(serde_json::json!({
                    "message_id": primary.message_id,
                    "slack_channel_id": r.slack_channel_id,
                    "ts": primary.ts,
                }));
            }
            resolved_derived.insert(key, primary.message_id.clone());
        }
        if reserve_unmapped && !reserve_rows.is_empty() {
            let reserve_json = serde_json::to_string(&reserve_rows)
                .map_err(|err| AppError::Internal(err.into()))?;
            exec(
                tx,
                "INSERT INTO slack_forward_targets(message_id, team_id, slack_channel_id, ts) \
                 SELECT r.message_id, $1, r.slack_channel_id, r.ts \
                 FROM jsonb_to_recordset($2::jsonb) AS r(message_id text, slack_channel_id text, ts text) \
                 ON CONFLICT (message_id) DO NOTHING",
                &[team, &reserve_json],
            )
            .await?;
        }
    }

    let mut resolved = Vec::with_capacity(refs.len());
    let mut seen = std::collections::HashSet::with_capacity(refs.len());
    for r in refs {
        let key = (r.slack_channel_id.clone(), r.ts.clone());
        let Some(id) = mapped_ids
            .get(&key)
            .or_else(|| resolved_derived.get(&key))
            .cloned()
        else {
            continue;
        };
        if seen.insert(id.clone()) {
            resolved.push(id);
            if resolved.len() >= crate::routes::forwards::MAX_FORWARDED_MESSAGES_PER_MESSAGE {
                break;
            }
        }
    }
    Ok(resolved)
}

#[cfg(test)]
fn merge_message_parts(first: &mut SlackMessage, next: &SlackMessage, policy: &FilePolicy) {
    merge_page_parts(first, &[next], policy);
}

/// 添付 ID の照合だけで選ばれた編集より、従来の条件で取り込める最初の記録を優先する。
/// 同版の全記録が照合候補なら、取得済み添付の説明を消せるよう先頭を残す。
fn merge_zip_parts(
    first: &mut SlackMessage,
    rest: &[&SlackMessage],
    team: &str,
    policy: &FilePolicy,
) {
    if !first.is_importable_for_team(Some(team))
        && let Some(index) = rest
            .iter()
            .position(|m| m.is_importable_for_team(Some(team)))
    {
        let candidate = std::mem::replace(first, rest[index].clone());
        let mut others = Vec::with_capacity(rest.len());
        others.push(&candidate);
        others.extend_from_slice(&rest[..index]);
        others.extend_from_slice(&rest[index + 1..]);
        merge_page_parts(first, &others, policy);
    } else {
        merge_page_parts(first, rest, policy);
    }
}

#[test]
fn zip_uses_the_first_regular_record_with_its_components_and_forwards() {
    let policy = FilePolicy {
        scope: "test".into(),
        token: false,
        max_size: 100,
        base_url: String::new(),
    };
    let record = |mut row: serde_json::Value| {
        row["ts"] = json!("1704070000.000002");
        row["edited"] = json!({"ts":"1704070001.000002"});
        row["user"] = json!("U");
        serde_json::from_value::<SlackMessage>(row).unwrap()
    };
    let candidate = record(json!({"files":[{"id":"F"}],"thread_ts":"1704070000.000001"}));
    let later = record(json!({"text":"later"}));
    for regular in [
        record(json!({"blocks":[{"type":"section","text":{"type":"plain_text","text":"資料"}}]})),
        record(
            json!({"attachments":[{"is_share":true,"channel_id":"C","ts":"1704070000.000001"}]}),
        ),
    ] {
        assert!(regular.is_importable_for_team(Some("T")));
        let mut first = candidate.clone();
        merge_zip_parts(&mut first, &[&candidate, &regular, &later], "T", &policy);
        assert!(first.text.is_empty());
        assert_eq!(first.blocks, regular.blocks);
        assert_eq!(first.attachments, regular.attachments);
        assert_eq!(first.thread_ts, candidate.thread_ts);
        assert_eq!(first.files.len(), 1);
        assert_eq!(first.files[0].id, "F");
    }
}

fn merge_page_parts(first: &mut SlackMessage, rest: &[&SlackMessage], policy: &FilePolicy) {
    let mut replies: HashSet<_> = first.replies.iter().map(|r| r.ts.clone()).collect();
    let mut files: HashMap<_, _> = first
        .files
        .iter()
        .enumerate()
        .map(|(i, f)| (f.id.clone(), i))
        .collect();
    first.merge_forwards(rest);
    let mut seen: HashSet<_> = HashSet::new();
    for reaction in &mut first.reactions {
        reaction
            .users
            .retain(|user| seen.insert((reaction.name.clone(), user.clone())));
    }
    for next in rest {
        if first.parent_ts().is_none() && next.parent_ts().is_some() {
            first.thread_ts.clone_from(&next.thread_ts);
        }
        for reply in &next.replies {
            if replies.insert(reply.ts.clone()) {
                first.replies.push(reply.clone());
            }
        }
        for reaction in &next.reactions {
            let mut added = reaction.clone();
            added
                .users
                .retain(|user| seen.insert((added.name.clone(), user.clone())));
            if !added.users.is_empty() {
                first.reactions.push(added);
            }
        }

        for file in &next.files {
            let Some(&index) = files.get(&file.id) else {
                files.insert(file.id.clone(), first.files.len());
                first.files.push(file.clone());
                continue;
            };
            let current = &mut first.files[index];
            // 取得可能な方を土台にし、片方の不正な値で他の有効な補完まで失わない。
            if policy.can_download(current) {
                fill_file_metadata(current, file, policy);
            } else if policy.can_download(file) {
                let mut complete = file.clone();
                fill_file_metadata(&mut complete, current, policy);
                *current = complete;
            } else {
                // URL がなくても、空の本文を補う表示名は残す。
                fill_file_name(current, file);
            }
        }
    }
}

fn fill_file_name(current: &mut SlackFile, extra: &SlackFile) {
    if !current.is_visible_file()
        || !extra.is_visible_file()
        || current.id.trim().is_empty()
        || current.display_name().is_some()
    {
        return;
    }
    // 空白だけの name は title を隠す。解析済み ZIP の件数を変えず、統合時だけ補う。
    current.name = [
        current.title.as_deref(),
        extra.name.as_deref(),
        extra.title.as_deref(),
    ]
    .into_iter()
    .flatten()
    .map(str::trim)
    .find(|name| !name.is_empty())
    .map(str::to_owned);
}

fn fill_file_metadata(current: &mut SlackFile, extra: &SlackFile, policy: &FilePolicy) {
    fill_file_name(current, extra);
    if current.size.is_none() && extra.size.is_some() {
        current.size = extra.size;
        if !policy.can_download(current) {
            current.size = None;
        }
    }
    if current.mimetype.is_none() && extra.mimetype.is_some() {
        current.mimetype.clone_from(&extra.mimetype);
        if !policy.can_download(current) {
            current.mimetype = None;
        }
    }
}

#[test]
fn duplicate_files_keep_visible_names_without_granting_downloads() {
    let message =
        |file| serde_json::from_value::<SlackMessage>(json!({"ts":"2","files":[file]})).unwrap();
    let bare = message(json!({"id":"F"}));
    for token in [false, true] {
        let policy = FilePolicy {
            scope: "test".into(),
            token,
            max_size: 100,
            base_url: "https://files.slack.com".into(),
        };
        for (file, expected) in [
            (
                json!({"id":"F","name":" report.pdf ","title":"other"}),
                Some("report.pdf"),
            ),
            (
                json!({"id":"F","name":" ","title":" report.pdf "}),
                Some("report.pdf"),
            ),
            (json!({"id":"F","name":" ","title":" "}), None),
            (
                json!({"id":"F","title":"report.pdf","url_private_download":"https://example.org/file"}),
                Some("report.pdf"),
            ),
        ] {
            let named = message(file);
            for (mut first, next) in [(bare.clone(), &named), (named.clone(), &bare)] {
                let original = first.files[0].url_private_download.clone();
                merge_page_parts(&mut first, &[next, next], &policy);
                assert_eq!(first.files.len(), 1);
                assert_eq!(first.files[0].display_name(), expected);
                assert_eq!(first.files[0].url_private_download, original);
                assert!(!policy.can_download(&first.files[0]));
            }
        }
        for mode in ["tombstone", "external", "hidden_by_limit"] {
            let mut first = bare.clone();
            merge_message_parts(
                &mut first,
                &message(json!({"id":"F","mode":mode,"name":"hidden"})),
                &policy,
            );
            assert_eq!(first.files[0].display_name(), None);
        }
        let mut first = bare.clone();
        merge_message_parts(
            &mut first,
            &message(json!({"id":"other","name":"other.pdf"})),
            &policy,
        );
        assert_eq!(first.files[0].display_name(), None);
        assert_eq!(first.files[1].display_name(), Some("other.pdf"));
    }
}

#[test]
fn duplicate_files_only_fill_downloadable_metadata() {
    let policy = FilePolicy {
        scope: "test".into(),
        token: true,
        max_size: 100,
        base_url: "https://files.slack.com".into(),
    };
    let message = |file| {
        serde_json::from_value::<SlackMessage>(serde_json::json!({"ts":"2","files":[file]}))
            .unwrap()
    };
    let good = message(
        serde_json::json!({"id":"F","url_private_download":"https://files.slack.com/file"}),
    );
    for (size, mime) in [
        (101, "text/plain"),
        (64, "application/x-executable"),
        (101, "application/x-executable"),
        (64, "text/plain"),
    ] {
        let partial =
            message(serde_json::json!({"id":"F","name":"report.pdf","size":size,"mimetype":mime}));
        for (mut first, next) in [(partial.clone(), &good), (good.clone(), &partial)] {
            for _ in 0..2 {
                merge_message_parts(&mut first, next, &policy);
                assert_eq!(first.files.len(), 1);
                let f = &first.files[0];
                assert!(policy.will_fetch(f));
                assert_eq!(f.display_name(), Some("report.pdf"));
                assert_eq!(f.size, (size <= 100).then_some(size));
                assert_eq!(
                    f.mimetype.as_deref(),
                    (mime == "text/plain").then_some(mime)
                );
            }
        }
    }
}

#[test]
fn many_duplicate_rows_merge_once_in_input_order() {
    let mut first: SlackMessage = serde_json::from_value(json!({"ts":"2","text":"first"})).unwrap();
    let rows: Vec<SlackMessage> = (0..1000)
        .map(|i| {
            serde_json::from_value(json!({"ts":"2","text":"other",
        "files":[{"id":format!("F{i}")}],"replies":[{"ts":i.to_string()}],
        "attachments":[{"is_share":true,"channel_id":"C1","ts":format!("170407{i:04}.000001")}],
        "reactions":[{"name":"eyes","users":[format!("U{i}")]}]}))
            .unwrap()
        })
        .collect();
    merge_page_parts(
        &mut first,
        &rows.iter().chain(&rows).collect::<Vec<_>>(),
        &FilePolicy {
            scope: "test".into(),
            token: false,
            max_size: 100,
            base_url: String::new(),
        },
    );
    assert_eq!(
        (
            first.replies.len(),
            first.reactions.len(),
            first.files.len(),
            first.attachments.len()
        ),
        (1000, 1000, 1000, 1000)
    );
    assert_eq!(first.files[999].id, "F999");
}

#[test]
fn duplicate_revision_keeps_late_thread_and_files() {
    let mut first: SlackMessage = serde_json::from_value(
        serde_json::json!({"ts":"2","text":"first","reactions":[{"name":"eyes","users":["U"]}]}),
    )
    .unwrap();
    let next = serde_json::from_value(
        serde_json::json!({"ts":"2","thread_ts":"1","replies":[{"ts":"3"}],"files":[{"id":"F"}],"reactions":[{"name":"eyes","users":["U","V","V"]},{"name":"heart","users":["U"]}]}),
    )
    .unwrap();
    for _ in 0..2 {
        merge_message_parts(
            &mut first,
            &next,
            &FilePolicy {
                scope: "test".into(),
                token: false,
                max_size: 100,
                base_url: "https://files.slack.com".into(),
            },
        );
    }
    assert_eq!(first.parent_ts(), Some("1"));
    for (current, expected) in [("", "1"), ("invalid", "1"), ("2", "1"), ("0.9", "0.9")] {
        first.thread_ts = Some(current.into());
        merge_message_parts(
            &mut first,
            &next,
            &FilePolicy {
                scope: "test".into(),
                token: false,
                max_size: 100,
                base_url: String::new(),
            },
        );
        assert_eq!(first.parent_ts(), Some(expected));
    }
    assert_eq!(first.replies.len(), 1);
    assert_eq!(first.files.len(), 1);
    let pairs: Vec<_> = first
        .reactions
        .iter()
        .flat_map(|r| r.users.iter().map(|u| (r.name.as_str(), u.as_str())))
        .collect();
    assert_eq!(pairs, [("eyes", "U"), ("eyes", "V"), ("heart", "U")]);
    assert_eq!(first.text, "first");
}

fn attachment_name(name: &str) -> String {
    name.chars().filter(|c| !c.is_control()).take(255).collect()
}

/// 新版の保存と同じトランザクションで、本文に補った名前だけを記録する。
pub(super) async fn refresh_names(
    tx: &mut toasty::Transaction<'_>,
    ctx: &Context,
    id: &str,
    filled_files: &serde_json::Map<String, serde_json::Value>,
) -> Result<(), AppError> {
    exec(
        tx,
        super::refresh_names(crate::core_import::restricted()),
        &[&ctx.team, id, &json!(filled_files).to_string()],
    )
    .await
}

pub(super) async fn apply_batch(
    tx: &mut toasty::Transaction<'_>,
    ctx: &mut Context,
    conversation: &str,
    channel: &str,
    job: &str,
    live: bool,
    messages: &[&SlackMessage],
) -> Result<(), AppError> {
    let team = ctx.team.clone();
    let app_id = ctx.app_id.clone();
    let page: Vec<_> = crate::core_import::batch(
        messages
            .iter()
            .copied()
            .filter(|m| app_id.is_none() || m.app_id != app_id),
        |m| crate::core_import::Revision {
            team: &team,
            conversation,
            ts: &m.ts,
            revision: m.edited.as_ref().map_or(&m.ts, |e| &e.ts),
        },
        |first, rest| {
            if job.is_empty() {
                merge_page_parts(first, rest, &ctx.files);
            } else {
                merge_zip_parts(first, rest, &team, &ctx.files);
            }
        },
    );
    for message in &page {
        insert_message(tx, ctx, conversation, channel, job, live, message).await?;
    }
    Ok(())
}

/// `live_replies`: 直近の返信を、zoo の返信と同じライブの投稿として扱うか (スレッドの再Open・退出済みの
/// 投稿者の再参加)。差分同期・イベントの取り込みは真。ZIP・API の履歴の取り込み (取り込みジョブ、API の
/// 初回の全履歴の同期) は偽で、直近の返信でも履歴として入れるだけにする
pub(super) async fn insert_message(
    tx: &mut toasty::Transaction<'_>,
    ctx: &mut Context,
    slack_channel: &str,
    channel_id: &str,
    job_id: &str,
    live_replies: bool,
    message: &SlackMessage,
) -> Result<(), AppError> {
    // ループ防止: このアプリが投稿したメッセージ (#294 のブリッジが Zoo から Slack へ出したもの) は、取り込まない
    if ctx.app_id.is_some() && message.app_id == ctx.app_id {
        return Ok(());
    }
    // `slack_message_map` に行があれば、その Zoo のメッセージを使う。Zoo で作った投稿 (`zoo`) は、Slack から取り込まない
    let own = mapped(tx, &ctx.team, slack_channel, &message.ts).await?;
    if own.as_ref().is_some_and(|(_, origin)| origin == "zoo") {
        return Ok(());
    }
    // 対応付けた Zoo のメッセージが、いまの取り込み先とは別のチャンネルにあるなら、触らない。
    // Slack チャンネルの対応先を付け替えたあとに、古い対応先の投稿へリアクションや添付を足さない
    if let Some((mapped_id, _)) = own.as_ref() {
        let other = query(
            tx,
            "SELECT json_build_object('other',channel_id<>$2)::text FROM messages WHERE id=$1",
            &[mapped_id.as_str(), channel_id],
        )
        .await?;
        if other.first().is_some_and(|row| row["other"] == true) {
            tracing::warn!(
                message_id = %mapped_id,
                slack_channel,
                ts = %message.ts,
                channel_id,
                "A Slack message was not applied because its mapped message is in another channel"
            );
            return Ok(());
        }
    }
    let author = message.author().unwrap_or_default();
    let fallback = message
        .username
        .as_deref()
        .or(message.bot_profile.as_ref().map(|b| b.name.as_str()))
        .filter(|n| !n.is_empty());
    let user = ctx.user(tx, author, fallback).await?;
    let derived = own.is_none();
    let id = own
        .map(|(id, _)| id)
        .unwrap_or_else(|| super::message_id(&ctx.team, slack_channel, &message.ts));
    // 決定的な ID の行がすでにあるのに、別のチャンネルの行か、Slack の投稿時刻と違う時刻の行なら、取り込みで作った行
    // ではない (同じ ID を先に使われた)。その行には、投稿もリアクションも添付も結び付けず、この投稿を飛ばす
    if derived && id_taken_by_other(tx, &id, channel_id, &message.ts).await? {
        tracing::warn!(
            message_id = %id,
            slack_channel,
            ts = %message.ts,
            "A Slack message was not imported because its ID is already used by another message"
        );
        return Ok(());
    }
    // スレッドの親が Zoo で作った投稿 (`slack_message_map`) なら、その Zoo のメッセージが親になる。
    // 決定的な ID の親は、Slack の投稿時刻の行だけを親にする (`parent_ts`)
    let mut parent_ts = "";
    let parent = match message.parent_ts() {
        Some(ts) => match mapped(tx, &ctx.team, slack_channel, ts).await? {
            Some((id, origin)) => {
                // 対応先を付け替えたあとに、古い対応先の投稿を親にしない (親なしとして取り込む)
                let in_channel = !query(
                    tx,
                    "SELECT json_build_object('ok',true)::text FROM messages WHERE id=$1 AND channel_id=$2",
                    &[id.as_str(), channel_id],
                )
                .await?
                .is_empty();
                if in_channel {
                    if origin == "slack" {
                        parent_ts = ts;
                    }
                    id
                } else {
                    parent_ts = ts;
                    super::message_id(&ctx.team, slack_channel, ts)
                }
            }
            None => {
                parent_ts = ts;
                super::message_id(&ctx.team, slack_channel, ts)
            }
        },
        None => String::new(),
    };
    let edited = message
        .edited
        .as_ref()
        .map(|e| e.ts.as_str())
        .filter(|ts| super::is_valid_ts(ts))
        .unwrap_or("");
    let Rendered {
        has_attachment,
        content,
        components,
        filled,
        queued,
    } = render_message(tx, ctx, message, &id, slack_channel).await?;
    // 削除済みの親への返信の許可 (`zoo.slack_import`) は、この保存トランザクションの呼び出し元が
    // トランザクションごとに 1 回 `allow_deleted_thread_parent` で与えておく。ここでは投稿ごとに
    // `set_config` しない (同じトランザクションで何度も同じ設定文が走るのを避けるため)。
    let forwarded_ids = resolve_forwarded_ids(tx, &ctx.team, message, true).await?;
    let forwarded_json = if forwarded_ids.is_empty() {
        String::new()
    } else {
        serde_json::to_string(&forwarded_ids).map_err(|err| AppError::Internal(err.into()))?
    };
    // コメントなし転送ですべての転送参照が除外された場合（別投稿による ID 占有など）は空の投稿を保存しない
    if forwarded_ids.is_empty()
        && content.trim().is_empty()
        && components.is_empty()
        && !has_attachment
        && !message.files.iter().any(SlackFile::is_importable)
    {
        return Ok(());
    }
    // 差分同期・イベントで取り込む直近の返信は、zoo の返信と同じライブの投稿として、アーカイブ済みのスレッドを
    // 再Openし、退出済みの投稿者を再参加させる (DB トリガー `update_thread_activity`)。ZIP・API の履歴の取り込み
    // (`live_replies` が偽) と、期間より古い返信は、立てない。フラグ (`zoo.thread_live_import`) は、下の INSERT 文が
    // 先頭の CTE で、この返信の値 (`on` / `off`) を毎回決め直す。別の文・往復は増えず、同じトランザクションの
    // 次の返信に値を引き継ぐことも起きない。同じ投稿IDの再送は、INSERT されないのでトリガーが動かず、何も変わらない
    let live = live_replies && !parent.is_empty() && {
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_secs())
            .unwrap_or_default();
        super::is_live_reply_ts(&message.ts, now)
    };
    // 期間を区切った ZIP では返信だけが先に入ることがある。後から親を取り込んだら、返信をスレッドに戻す。
    // 既存返信はON CONFLICTでも更新しない。BEFORE INSERTで削除済みの親を
    // 再検証しないよう、主キーで先に除外する。新規返信の制約はそのまま通す。
    let updated = query(
        tx,
        crate::core_import::apply_message(),
        &[
            &id,
            &user.id,
            channel_id,
            &content,
            &message.ts,
            edited,
            &parent,
            &components,
            parent_ts,
            // 決定的な ID の行は、作成日時が同じ行だけを更新する (Zoo の投稿との対応 `slack_message_map` がある行は除く)
            if derived { "1" } else { "" },
            // ライブの返信として扱うか (`zoo.thread_live_import`)。毎回、この文で決める
            if live { "on" } else { "off" },
            &forwarded_json,
            &ctx.team,
            slack_channel,
            author,
        ],
    )
    .await?;
    // 確認と INSERT の間に、別の行が同じ ID で確定していた場合も、その行には何も結び付けない
    // 解決後に連携解除などで Core が拒否した場合、進捗だけを確定させない。
    let saved = one(
        tx,
        crate::core_import::saved_message(),
        &[&id, channel_id, &message.ts, &ctx.team, slack_channel],
    )
    .await?;
    if derived && saved["other"] == true {
        tracing::warn!(
            message_id = %id,
            slack_channel,
            ts = %message.ts,
            "A Slack message was not imported because its ID is already used by another message"
        );
        return Ok(());
    }
    // 親だけを後から取り込んだときも、先に入っていた返信をスレッドに戻す
    // 旧行は Core が ID・日時・現在の対応を照合できた場合だけ返信を戻す。他の補完はしない。
    if (saved["verified"] == true || saved["legacy"] == true)
        && parent.is_empty()
        && !message.replies.is_empty()
    {
        let replies: Vec<serde_json::Value> = message
            .replies
            .iter()
            .filter(|r| r.ts != message.ts && super::is_valid_ts(&r.ts))
            .map(|r| serde_json::json!({"id": super::message_id(&ctx.team, slack_channel, &r.ts), "ts": r.ts}))
            .collect();
        exec(
            tx,
            crate::core_import::restore_replies(),
            &[
                &id,
                channel_id,
                &serde_json::to_string(&replies).unwrap_or_default(),
                &ctx.team,
                slack_channel,
                &message.ts,
            ],
        )
        .await?;
    }

    if saved["verified"] != true {
        return Ok(());
    }
    // 新版を保存したときだけ、外された添付も含めて補完印を更新する。
    if updated.first().is_some_and(|row| row["edited"] == true) {
        refresh_names(tx, ctx, &id, &filled).await?;
    }
    // 既に取り込み済みのメッセージ（スレッド返信を含む）に forwarded_message_ids が未設定なら補完する（updated_at / revision は変えない）
    if !forwarded_json.is_empty() {
        exec(
            tx,
            crate::core_import::forwards(),
            &[
                &id,
                &forwarded_json,
                channel_id,
                if derived { message.ts.as_str() } else { "" },
                if edited.is_empty() {
                    &message.ts
                } else {
                    edited
                },
                &ctx.team,
                slack_channel,
            ],
        )
        .await?;
    }
    // 差分同期・イベントで取り込んだ投稿は、`slack_message_map` に `slack` で残す (直近 24 時間の再確認が、
    // Slack から消えた投稿を見つけるのに使う。ZIP の取り込みは、件数が多いので残さない。古い行は掃除が消す)
    // スレッドの返信 (`thread_ts` が自分の `ts` と違う) は残さない。履歴 (`conversations.history`) は返信を返さないので、
    // 再確認が「消えた」と誤って判定する。親を Zoo で結び付けられたか (`parent_id`) とは別に、Slack での種類で決める
    if job_id.is_empty() && message.parent_ts().is_none() {
        exec(
            tx,
            super::record_map(crate::core_import::restricted()),
            &[&ctx.team, slack_channel, &message.ts, &id],
        )
        .await?;
    }

    insert_reactions(slack_channel, tx, ctx, &id, message).await?;

    // URL がまだないときも、補った行の由来を skipped として保存する。
    // 同版の再送で取得先を補う際は、この記録だけを信用する。
    for file in message.files.iter().filter(|f| {
        f.is_importable()
            || (!updated.is_empty()
                && filled.contains_key(&f.id)
                && !queued.contains_key(&f.id)
                && f.url_private_download
                    .as_deref()
                    .unwrap_or_default()
                    .is_empty()
                && !matches!(
                    f.mode.as_deref(),
                    Some("external" | "tombstone" | "hidden_by_limit")
                ))
    }) {
        // トークンの有無とは独立に判定する。同版・旧版では取得できる既存情報を優先する。
        let replace = ctx.files.can_download(file)
            && queued.get(&file.id).is_some_and(|(old, retry)| {
                *retry || !updated.is_empty() || !ctx.files.can_download(old)
            });
        let url = file.url_private_download.as_deref().unwrap_or_default();
        let name = attachment_name(file.display_name().unwrap_or(&file.id));
        let mimetype = file
            .mimetype
            .as_deref()
            .filter(|m| !m.is_empty())
            .unwrap_or("application/octet-stream");
        exec(
            tx,
            super::enqueue_file(crate::core_import::restricted()),
            &[
                &ctx.team,
                &file.id,
                job_id,
                &id,
                channel_id,
                &user.id,
                &name,
                mimetype,
                &file.size.unwrap_or(0).max(0).to_string(),
                url,
                if !updated.is_empty() && filled.contains_key(&file.id) {
                    "true"
                } else {
                    "false"
                },
                slack_channel,
                if replace { "true" } else { "false" },
                &ctx.files.scope,
            ],
        )
        .await?;
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// 添付ファイルの取得
// ---------------------------------------------------------------------------

#[derive(Debug, Deserialize)]
struct PendingFile {
    // 遅着 PUT の再清掃は、元の取得で処理済み件数に含まれている。
    #[serde(default)]
    counted: bool,
    team_id: String,
    slack_file_id: String,
    message_id: String,
    channel_id: String,
    uploader_id: String,
    name: String,
    mimetype: String,
    size: i64,
    url: Option<String>,
    attempts: i64,
    /// 取得時点のジョブ。再取り込みでの付け替えを検出する。
    #[serde(default)]
    job_id: Option<String>,
    /// 行のリースの持ち主。ジョブの取得も同じ条件で確定する。
    #[serde(default)]
    lease_token: String,
}

enum FileOutcome {
    Done(String, Option<usize>),
    Skipped(String),
    /// Slack が 429 を返した。試行回数に数えず、この秒数だけ待って取り直す (行単位の取得だけが扱う)
    RetryLater(u64),
    /// どのトークンでも、Slack がログイン画面を返した (権限がない)。取り直しても変わらない
    Denied,
}

/// 添付の取得に使うクライアント。リダイレクトは `get_following_redirects` が 1 回ずつ確かめるので、自動では追従しない
fn file_client() -> Result<reqwest::Client, AppError> {
    reqwest::Client::builder()
        .timeout(Duration::from_secs(120))
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(|e| AppError::Internal(e.into()))
}

/// 取得の結果 (`done` / `skipped`) に合わせて、投稿の本文のファイル名を更新する。ジョブの取得と、行単位の取得で共通。
/// 呼び出し側が、`slack_files` の状態を更新したあとの同じトランザクションで呼ぶ
async fn record_file_result(
    tx: &mut toasty::Transaction<'_>,
    file: &PendingFile,
    status: &str,
    error: &str,
) -> Result<(), AppError> {
    if matches!(
        error,
        "Encrypted channel" | "Message deleted" | "Unverified message" | "Upload retired"
    ) {
        return Ok(());
    }
    // 暗号化に切り替えたチャンネル (#367) の取り込み済みの投稿は、本文を変えない (DB のトリガーも、切り替える前の
    // 平文の行に新しい本文を入れることを拒否する)。
    // 本文のファイル名は、取り込み時に補った行だけを `slack_files.in_content` で覚えて更新する。
    // 投稿者が書いた本文 (ファイル名と同じ文字列でも) には触れない。取り込み本体と同じく、過去ログの更新を
    // App へ配信しない
    if status == "skipped" {
        // 実際のサイズが上限を超えたなど、取得してからスキップした添付は、本文が空 (または補った名前だけ)
        // の投稿に限り、その名前を本文に足す。添付だけの投稿が空にならないようにする
        suppress_app_events(tx).await?;
        let added = query(
            tx,
            crate::core_import::add_name(),
            &[&file.team_id, &file.message_id, &file.slack_file_id],
        )
        .await?;
        if !added.is_empty() {
            exec(
                tx,
                "UPDATE slack_files SET in_content=true WHERE team_id=$1 AND slack_file_id=$3 AND message_id=$2",
                &[&file.team_id, &file.message_id, &file.slack_file_id],
            )
            .await?;
        }
    }
    if status == "done" {
        // 取り込み時に補ったファイル名 (トークンなし・サイズ・URL など) は、後から取得できたら添付と
        // 二重に出ないよう本文から外す。同名の添付が複数あっても、外すのは 1 行だけにする
        // (取得できなかった側の名前を本文に残す)
        suppress_app_events(tx).await?;
        exec(
            tx,
            crate::core_import::remove_name(),
            &[&file.team_id, &file.message_id, &file.slack_file_id],
        )
        .await?;
        exec(
            tx,
            "UPDATE slack_files SET in_content=false WHERE team_id=$1 AND slack_file_id=$3 AND message_id=$2",
            &[&file.team_id, &file.message_id, &file.slack_file_id],
        )
        .await?;
    }
    Ok(())
}

async fn fetch_files(s: &WorkerState, job: &Job, lease: &Lease) -> Result<(), AppError> {
    let mut db = s.db.clone();
    let scope = super::local::storage_scope(&s.config.s3);
    let mut tx = db.transaction().await?;
    super::import::check_file_storage(&mut tx, &job.id, &scope).await?;
    tx.commit().await?;
    if let Some(token) = s.config.slack.import_bot_token.as_deref() {
        let client = file_client()?;
        loop {
            lease.check()?;
            let mut tx = db.transaction().await?;
            let batch = query(
                &mut tx,
                "SELECT json_build_object('team_id',team_id,'slack_file_id',slack_file_id,\
                 'message_id',message_id,'channel_id',channel_id,'uploader_id',uploader_id,'name',name,\
                 'mimetype',mimetype,'size',size,'url',url_private_download,'attempts',attempts)::text \
                 FROM slack_files WHERE job_id=$1 AND status='pending' AND (upload_scope=$2 OR (upload_scope IS NULL AND upload_key IS NULL AND NOT cleanup_started)) \
                 AND (lease_until IS NULL OR lease_until<now()) ORDER BY created_at,slack_file_id,message_id LIMIT 20",
                &[&job.id,&scope],
            )
            .await?;
            tx.commit().await?;
            if batch.is_empty() {
                break;
            }
            for value in batch {
                lease.check()?;
                let mut file: PendingFile =
                    serde_json::from_value(value).map_err(|e| AppError::Internal(e.into()))?;
                // 行単位の取得と同じリースを取ってから取得する。行単位の取得が取っている行は、取らない
                // (同じファイルを並行して取得して、結果を取り違えないため。取れなかった行は、次の選び直しから外れる)
                let lease_token = file_lease(s);
                let mut tx = db.transaction().await?;
                let claimed = query(
                    &mut tx,
                    &format!(
                        "UPDATE slack_files SET lease_token=$4,lease_until=now()+{FILE_LEASE_SQL} \
                         WHERE team_id=$1 AND slack_file_id=$2 AND message_id=$3 AND job_id=$5 AND status='pending' AND (upload_scope=$6 OR (upload_scope IS NULL AND upload_key IS NULL AND NOT cleanup_started)) \
                         AND (lease_until IS NULL OR lease_until<now()) \
                         RETURNING json_build_object('ok',true)::text"
                    ),
                    &[
                        &file.team_id,
                        &file.slack_file_id,
                        &file.message_id,
                        &lease_token,
                        &job.id,
                        &scope,
                    ],
                )
                .await?;
                tx.commit().await?;
                if claimed.is_empty() {
                    continue;
                }
                file.lease_token = lease_token;
                file.job_id = Some(job.id.clone());
                let outcome = fetch_one(s, &client, &[token.to_string()], &file).await;
                let mut tx = db.transaction().await?;
                // 投稿の編集 (messages → slack_files の順) と同じ順にロックして、行き違いのデッドロックを避ける
                query(
                    &mut tx,
                    crate::core_import::pin_message(),
                    &[&file.message_id],
                )
                .await?;
                // 429 を待って取り直すのは行単位の取得だけ。ジョブの取得は、これまでどおり失敗として数える
                let outcome = match outcome {
                    Ok(FileOutcome::RetryLater(_)) => Err(AppError::BadGateway(
                        "Slack file download returned 429 Too Many Requests".into(),
                    )),
                    // 従来と同じ文言にする (再取得の SQL が、この文言で行を選ぶ)
                    Ok(FileOutcome::Denied) => Err(AppError::BadGateway(
                        "Slack file download failed: redirected to a URL that is not allowed"
                            .into(),
                    )),
                    other => other,
                };
                let (status, attachment, error) = match outcome {
                    Ok(FileOutcome::Done(attachment, size)) => {
                        match commit_attachment(&mut tx, &file, &attachment, size).await? {
                            AttachmentResult::Saved => ("done", attachment, String::new()),
                            AttachmentResult::Skipped(reason) => {
                                ("skipped", String::new(), reason.to_string())
                            }
                            AttachmentResult::Delete(key, reason) => {
                                tx.commit().await?;
                                delete_upload(s, &key).await?;
                                tx = db.transaction().await?;
                                lock_file_result(&mut tx, &file).await?;
                                ("skipped", String::new(), reason.to_owned())
                            }
                        }
                    }
                    Ok(FileOutcome::Skipped(reason)) => ("skipped", String::new(), reason),
                    Ok(FileOutcome::RetryLater(_) | FileOutcome::Denied) => {
                        unreachable!("mapped to an error above")
                    }
                    Err(e) if file.attempts + 1 >= MAX_FILE_ATTEMPTS => {
                        ("failed", String::new(), e.to_string())
                    }
                    Err(e) => ("pending", String::new(), e.to_string()),
                };
                // 取得中に再取り込みが行を別のジョブへ移していたら (試行回数も戻っている)、古い結果は書かない。
                // 添付は決定的 ID で作るので、ここで書かなくても新しいジョブの取得と重複しない。
                let updated = query(
                    &mut tx,
                    "UPDATE slack_files SET status=$3,attachment_id=NULLIF($4,''),error=NULLIF($5,''),\
                     upload_key=CASE WHEN $3='done' OR ($3='skipped' AND $5 IN ('Encrypted channel','Message deleted','Unverified message') AND NOT cleanup_started) THEN NULL ELSE upload_key END,\
                     lease_token=NULL,lease_until=NULL,\
                     attempts=attempts+CASE WHEN $3 IN ('pending','failed') THEN 1 ELSE 0 END,updated_at=now() \
                     WHERE team_id=$1 AND slack_file_id=$2 AND message_id=$6 AND job_id=$7 AND status='pending' \
                     AND lease_token=$8 AND lease_until>clock_timestamp() AND (upload_scope=$9 OR (upload_scope IS NULL AND upload_key IS NULL)) \
                     RETURNING json_build_object('counted',cleanup_counted)::text",
                    &[
                        &file.team_id,
                        &file.slack_file_id,
                        status,
                        &attachment,
                        &error,
                        &file.message_id,
                        &job.id,
                        &file.lease_token,
                        &scope,
                    ],
                )
                .await?;
                if updated.is_empty() {
                    tx.rollback().await?;
                    continue;
                }
                record_file_result(&mut tx, &file, status, &error).await?;
                exec(
                    &mut tx,
                    // 全件を数え直さず、処理済みになった分だけ進める
                    "UPDATE slack_import_jobs SET processed_files=processed_files+CASE WHEN $3='pending' THEN 0 ELSE 1 END,\
                     updated_at=now() WHERE id=$1 AND lease_token=$2",
                    &[&job.id, &job.token, if updated[0]["counted"]==true {"pending"} else {status}],
                )
                .await?;
                tx.commit().await?;
            }
        }
    }
    // 取得中に連携した人の添付も本人へ移す
    if let Some(team) = job.team_id.as_deref() {
        super::link::drain_team(&mut db, team).await?;
    }
    let mut tx = db.transaction().await?;
    if query(
        &mut tx,
        // 行単位の取得が先に取った行 (書き込みを飛ばした行) があっても合うよう、完了時に数え直す
        super::finish_files(crate::core_import::restricted()),
        &[&job.id, &job.token],
    )
    .await?
    .is_empty()
    {
        return Err(AppError::Conflict(LEASE_LOST.into()));
    }
    tx.commit().await?;
    Ok(())
}

// ---------------------------------------------------------------------------
// 添付ファイルの行単位の取得 (ジョブに紐づかない添付)
// ---------------------------------------------------------------------------
//
// 差分同期で取り込んだ投稿の添付 (`job_id` なし) や、取り消された・失敗した・トークンなしで完了したジョブの
// 添付は、ジョブの取得 (`fetch_files`) では取得されない。`slack_files` の行ごとにリースを取って、1 件ずつ取得する。
// 取得そのもの (`fetch_one`) と結果の書き込み (`record_file_result`) は、ジョブの取得と同じ。
// 進行中のジョブ (`analyzing`/`importing`/`fetching_files`) や、まだ始まっていないジョブの行は、ジョブの取得に任せる。

/// 行単位の取得を動かすか。Bot トークンがあるか、連携したユーザーのトークンを復号できる (OAuth と暗号化キー) とき
fn downloads_enabled(s: &WorkerState) -> bool {
    s.config.slack.import_bot_token.is_some() || user_tokens_enabled(s)
}

fn user_tokens_enabled(s: &WorkerState) -> bool {
    s.config.slack.encryption_key().is_some()
}

/// 候補のユーザーがいないとき (まだ再連携が進んでいない)、行を戻して次に試すまで待つ秒数
const NO_USER_TOKEN_WAIT_SECS: u64 = 3 * 3600;
const DENIED_NOTE: &str = "Slack file is not visible to any linked user or the bot";
const NO_USER_TOKEN_NOTE: &str = "no linked user with files:read yet";

/// 1 行の取得に使うトークン (ユーザー → Bot の順)。値は復号したもので、ログやエラーに出さない
struct FileTokens {
    tokens: Vec<String>,
    /// ユーザーのトークンを使える行か。連携が増えれば取れる見込みがあるのは、この行だけ
    eligible: bool,
    /// 同じワークスペースに、`files:read` を持つ連携が 1 人でもいるか (使える行だけ調べる)。
    /// いなければ、再連携が進むまで待つ。いるのに、この行のトークンがない (メンバーが連携していない) なら、待たない
    workspace_has_links: bool,
    /// 復号できなかった連携があった (キーの不一致など)。ユーザーのトークンを試せていないので、権限なしとは確定しない
    decrypt_failed: bool,
}

/// 行の URL が、この行のファイルのものか。ユーザーのトークンは、このパスにだけ付けて送る。
/// ZIP の URL は管理者が上げたものなので、別のワークスペース・別のファイルの URL にユーザーの権限を使わない
fn is_own_file_url(url: &str, team: &str, file_id: &str) -> bool {
    reqwest::Url::parse(url)
        .map(|u| {
            u.path()
                .starts_with(&format!("/files-pri/{team}-{file_id}/"))
        })
        .unwrap_or(false)
}

/// 行の取得に使うトークンを集める。ユーザーのトークンは、差分同期の行 (`job_id` なし) だけに使う。
/// ZIP の取り込みの行は、ファイル ID と URL を ZIP の提供者が決めるので、ユーザーの権限で取らせない (Bot だけ)。
/// ユーザーは、同じワークスペースの連携のうち、`files:read` を持つ人。
/// 非公開チャンネルは、そのメンバーだけ。前回その Slack チャンネルを読めた人、メンバー、新しい連携の順。
/// 人数では切らない (先頭の人が見えなくても、残りの人で取れるように)。
async fn file_tokens(s: &WorkerState, file: &PendingFile) -> Result<FileTokens, AppError> {
    let mut tokens = Vec::new();
    let own_url = file.job_id.is_none()
        && file.url.as_deref().is_some_and(|u| {
            allowed_file_url(u, &s.config.slack.files_base_url)
                && is_own_file_url(u, &file.team_id, &file.slack_file_id)
        });
    let key = s.config.slack.encryption_key();
    let eligible = own_url && s.config.slack.team_allowed(&file.team_id) && key.is_some();
    // 連携の有無は、候補より先に調べる (あとで連携が増えても、待つ側に倒れるだけで、権限なしと確定しない)
    let mut workspace_has_links = false;
    if eligible {
        let mut db = s.db.clone();
        let mut tx = db.transaction().await?;
        workspace_has_links = !query(
            &mut tx,
            "SELECT json_build_object('ok',true)::text FROM slack_user_links l WHERE l.team_id=$1 \
             AND 'files:read'=ANY(string_to_array(replace(l.scopes,' ',''),',')) LIMIT 1",
            &[&file.team_id],
        )
        .await?
        .is_empty();
        tx.commit().await?;
    }
    let mut decrypt_failed = false;
    if eligible && let Some(key) = key {
        let mut db = s.db.clone();
        let mut tx = db.transaction().await?;
        let rows = query(
            &mut tx,
            "SELECT json_build_object('user_id',l.user_id,'token',l.access_token_enc)::text \
             FROM slack_user_links l JOIN channels ch ON ch.id=$2 \
             WHERE l.team_id=$1 AND 'files:read'=ANY(string_to_array(replace(l.scopes,' ',''),',')) \
             AND (NOT ch.is_private OR EXISTS(SELECT 1 FROM channel_user cu \
                  WHERE cu.channel_id=ch.id AND cu.user_id=l.user_id)) \
             ORDER BY EXISTS(SELECT 1 FROM slack_channels sc \
                  JOIN slack_channel_syncs sy ON sy.team_id=sc.team_id AND sy.slack_channel_id=sc.slack_channel_id \
                  WHERE sc.team_id=$1 AND sc.channel_id=$2 AND sy.token_user_id=l.user_id) DESC,\
             EXISTS(SELECT 1 FROM channel_user cu WHERE cu.channel_id=ch.id AND cu.user_id=l.user_id) DESC,\
             l.updated_at DESC,l.user_id",
            &[&file.team_id, &file.channel_id],
        )
        .await?;
        tx.commit().await?;
        for row in rows {
            let (Some(user), Some(enc)) = (row["user_id"].as_str(), row["token"].as_str()) else {
                continue;
            };
            match super::crypto::decrypt(&key, enc) {
                Ok(token) => tokens.push(token),
                Err(_) => {
                    decrypt_failed = true;
                    tracing::warn!(user_id = %user, "Failed to decrypt a Slack token");
                }
            }
        }
    }
    if let Some(bot) = s.config.slack.import_bot_token.as_deref() {
        tokens.push(bot.to_string());
    }
    Ok(FileTokens {
        tokens,
        eligible,
        workspace_has_links,
        decrypt_failed,
    })
}

/// 行単位の取得と削除予約の処理。認証設定がなければ Slack クライアントを作らない。
/// `stop` が `true` になったら、取りかけの行を手放して戻る
pub async fn orphan_files_worker(s: WorkerState, mut stop: Stop) {
    let client = match downloads_enabled(&s).then(file_client).transpose() {
        Ok(client) => client,
        Err(e) => {
            tracing::error!(error = %e, "Failed to build the Slack file client");
            return;
        }
    };
    loop {
        let wait = match orphan_files_step(&s, client.as_ref(), &mut stop, "").await {
            // 次の行をすぐ取る。Slack に続けて要求しすぎないよう、少しだけ間を置く
            Ok(FileStep::Done | FileStep::LeaseLost) => Duration::from_millis(200),
            Ok(FileStep::Idle) => FILE_IDLE,
            Ok(FileStep::Wait(secs)) => Duration::from_secs(secs),
            Ok(FileStep::Stopped) => return,
            Err(e) => {
                tracing::warn!(error = %e, "Slack file worker failed");
                Duration::from_secs(10)
            }
        };
        tokio::select! {
            _ = tokio::time::sleep(wait) => {}
            _ = stopped(&mut stop) => return,
        }
    }
}

/// 行単位の取得を 1 件だけ進める (テスト用)。`team` が空でなければ、そのワークスペースの行だけを取る。
/// 取る行がなかったら `false`
pub async fn orphan_files_once(s: &impl super::WorkerSource, team: &str) -> Result<bool, AppError> {
    let s = &*s.worker_state();
    let client = downloads_enabled(s).then(file_client).transpose()?;
    // 合図を送らない (止まらない) 取得。送り手をここで持ち続ける
    let (_keep, mut stop) = tokio::sync::watch::channel(false);
    Ok(!matches!(
        orphan_files_step(s, client.as_ref(), &mut stop, team).await?,
        FileStep::Idle
    ))
}

pub enum FileStep {
    /// 結果を書けるリースが既に別の試行に移った。
    LeaseLost,
    /// 1 件を処理した
    Done,
    /// 取る行がなかった
    Idle,
    /// Slack が 429 を返した。この秒数だけ待つ
    Wait(u64),
    /// 終了の合図を受けて、取りかけの行を手放した
    Stopped,
}

/// 取得を繰り返し失敗した (リースが切れても結果を書けなかった) 行を `failed` にする。
/// 取り直すたびに試行回数が増えるので、落ちる行を永久に取り直さない
async fn fail_exhausted_files(s: &WorkerState, team: &str) -> Result<(), AppError> {
    let mut db = s.db.clone();
    let mut tx = db.transaction().await?;
    let limit = MAX_FILE_ATTEMPTS.to_string();
    exec(
        &mut tx,
        include_str!("reap_files.sql"),
        &[team, &limit, &super::local::storage_scope(&s.config.s3)],
    )
    .await?;
    tx.commit().await?;
    Ok(())
}

fn file_lease(s: &WorkerState) -> String {
    format!(
        "file-v1:{}:{}",
        super::local::storage_scope(&s.config.s3),
        uuid::Uuid::new_v4()
    )
}

async fn claim_file(
    s: &WorkerState,
    team: &str,
    token: &str,
    bot: bool,
) -> Result<Option<PendingFile>, AppError> {
    let mut db = s.db.clone();
    let mut tx = db.transaction().await?;
    // Bot トークンがなければ、差分同期の行 (`job_id` なし) だけを取る。ジョブの行は、ユーザーのトークンでは取らない
    // (Bot を設定するまで、未取得のまま残す)。
    let verified = if crate::core_import::restricted() {
        "slack_private.upload_verified(m.id,f.team_id,f.slack_channel_id,f.channel_id)"
    } else {
        "m.import_team_id=f.team_id AND m.import_channel_id=f.slack_channel_id \
         AND EXISTS(SELECT FROM slack_channels sc WHERE sc.team_id=f.team_id AND sc.slack_channel_id=f.slack_channel_id AND sc.channel_id=f.channel_id) \
         AND NOT EXISTS(SELECT FROM slack_message_map z WHERE z.message_id=m.id AND z.origin='zoo')"
    };
    // 削除予約は対応が復旧しても取り消さない。取得上限に達してもリース切れ後に DELETE を再試行する。
    // ジョブの行はロックしない (ハートビートと競合しないよう、`FOR UPDATE OF f`)
    // 現在の保存先と、キーをまだ持たない旧行から各 1 件だけを取り、古い方を処理する。
    let rows = query(
        &mut tx,
        &format!(
            "WITH c AS (SELECT candidate.* FROM (VALUES ($5::text),('')) AS stores(scope) \
             CROSS JOIN LATERAL (SELECT f.team_id,f.slack_file_id,f.message_id,f.created_at FROM slack_files f \
             JOIN channels ch ON ch.id=f.channel_id \
             CROSS JOIN LATERAL (SELECT ch.encrypted OR ch.deleted_at IS NOT NULL OR (f.upload_key IS NOT NULL AND (f.cleanup_started OR NOT EXISTS(\
               SELECT FROM messages m WHERE m.id=f.message_id AND m.channel_id=f.channel_id AND m.deleted_at IS NULL AND {verified} OFFSET 0))) AS blocked OFFSET 0) guard \
             WHERE ($1='' OR f.team_id=$1) \
             AND COALESCE(f.upload_scope,'')=stores.scope AND (f.upload_scope=$5 OR (f.upload_scope IS NULL AND f.upload_key IS NULL AND NOT f.cleanup_started)) \
             AND (f.status='pending' OR (f.upload_key IS NOT NULL AND NOT f.cleanup_started AND f.status IN ('failed','skipped'))) \
             AND ((f.status='pending' AND f.attempts<$3::integer AND NOT ch.encrypted) \
             OR (guard.blocked AND f.upload_key IS NOT NULL)) \
             AND (f.lease_until IS NULL OR f.lease_until<now()) \
             AND (ch.deleted_at IS NULL OR f.upload_key IS NOT NULL) \
             AND ($4::boolean OR f.job_id IS NULL OR guard.blocked) \
             AND (f.job_id IS NULL OR EXISTS(SELECT 1 FROM slack_import_jobs j WHERE j.id=f.job_id \
                  AND (j.storage_scope IS NULL OR j.storage_scope=$5) AND j.status IN ('completed','failed','cancelled'))) \
             ORDER BY f.created_at,f.slack_file_id,f.message_id LIMIT 1 FOR UPDATE OF f SKIP LOCKED) candidate \
             ORDER BY candidate.created_at,candidate.slack_file_id,candidate.message_id LIMIT 1) \
             UPDATE slack_files f SET cleanup_counted=f.cleanup_counted OR f.status<>'pending',status='pending',lease_token=$2,lease_until=now()+{FILE_LEASE_SQL},attempts=f.attempts+1,updated_at=now() \
             FROM c WHERE f.team_id=c.team_id AND f.slack_file_id=c.slack_file_id AND f.message_id=c.message_id \
             RETURNING json_build_object('team_id',f.team_id,'slack_file_id',f.slack_file_id,\
             'message_id',f.message_id,'channel_id',f.channel_id,'uploader_id',f.uploader_id,'name',f.name,\
             'mimetype',f.mimetype,'size',f.size,'url',f.url_private_download,'attempts',f.attempts,\
             'job_id',f.job_id,'counted',f.cleanup_counted,'lease_token',f.lease_token)::text"
        ),
        &[
            team,
            token,
            &MAX_FILE_ATTEMPTS.to_string(),
            if bot { "true" } else { "false" },
            &super::local::storage_scope(&s.config.s3),
        ],
    )
    .await?;
    tx.commit().await?;
    rows.into_iter()
        .next()
        .map(|value| serde_json::from_value(value).map_err(|e| AppError::Internal(e.into())))
        .transpose()
}

/// 取った行を手放す。停止・429・結果を書けなかったときに、リースの持ち主だけが戻す。
/// `retry` は取得を試行に数えない (取るときに増やした分を戻す)。`secs` だけ待ってから、次に取れるようにする
async fn release_file(
    s: &WorkerState,
    file: &PendingFile,
    retry: bool,
    secs: u64,
    note: &str,
) -> Result<(), AppError> {
    let mut db = s.db.clone();
    let mut tx = db.transaction().await?;
    exec(
        &mut tx,
        "UPDATE slack_files SET lease_token=NULL,\
         lease_until=CASE WHEN $5::bigint=0 THEN NULL ELSE now()+make_interval(secs=>$5::bigint) END,\
         attempts=GREATEST(attempts-CASE WHEN $4::boolean THEN 1 ELSE 0 END,0),\
         error=COALESCE(NULLIF($7,''),error),updated_at=now() \
         WHERE team_id=$1 AND slack_file_id=$2 AND message_id=$3 AND lease_token=$6 AND status='pending'",
        &[
            &file.team_id,
            &file.slack_file_id,
            &file.message_id,
            if retry { "true" } else { "false" },
            &secs.to_string(),
            &file.lease_token,
            note,
        ],
    )
    .await?;
    tx.commit().await?;
    Ok(())
}

async fn orphan_files_step(
    s: &WorkerState,
    client: Option<&reqwest::Client>,
    stop: &mut Stop,
    team: &str,
) -> Result<FileStep, AppError> {
    if *stop.borrow() {
        return Ok(FileStep::Stopped);
    }
    let Some(client) = client else {
        // 通常の行の試行回数や期限切れ判定には触れない。削除は通常と同じリースと参照の照合を通す。
        let mut db = s.db.clone();
        let mut tx = db.transaction().await?;
        let token = file_lease(s);
        let base = include_str!("claim_cleanup.sql");
        let claim = if team.is_empty() {
            base.to_owned()
        } else {
            base.replace("/*team*/", "team_id BETWEEN $1 AND $1 AND")
                .replace(
                    "lease_until NULLS FIRST,team_id",
                    "team_id,lease_until NULLS FIRST",
                )
        };
        let rows = query(
            &mut tx,
            &claim,
            &[team, &token, &super::local::storage_scope(&s.config.s3)],
        )
        .await?;
        tx.commit().await?;
        let Some(row) = rows.into_iter().next() else {
            return Ok(FileStep::Idle);
        };
        let file: PendingFile =
            serde_json::from_value(row).map_err(|e| AppError::Internal(e.into()))?;
        let attachment = super::attachment_id(
            &file.team_id,
            &format!("{}:{}", file.slack_file_id, file.message_id),
        );
        return finish_file(s, &file, "done", &attachment, "", None).await;
    };
    fail_exhausted_files(s, team).await?;
    let lease_token = file_lease(s);
    let Some(file) = claim_file(
        s,
        team,
        &lease_token,
        s.config.slack.import_bot_token.is_some(),
    )
    .await?
    else {
        return Ok(FileStep::Idle);
    };
    let tokens = file_tokens(s, &file).await?;
    // 取得の途中で合図を受けたら、取得を捨てて行を手放す (添付は決定的 ID で作るので、取り直しても重複しない)
    let outcome = tokio::select! {
        outcome = fetch_one(s, client, &tokens.tokens, &file) => outcome,
        _ = stopped(stop) => {
            release_file(s, &file, true, 0, "").await?;
            return Ok(FileStep::Stopped);
        }
    };
    let mut stored_size = None;
    let (status, attachment, error) = match outcome {
        Ok(FileOutcome::RetryLater(secs)) => {
            release_file(s, &file, true, secs, "").await?;
            tracing::info!(secs, "Slack file download rate limited");
            return Ok(FileStep::Wait(secs));
        }
        Ok(FileOutcome::Done(attachment, size)) => {
            stored_size = size;
            ("done", attachment, String::new())
        }
        Ok(FileOutcome::Skipped(reason)) => ("skipped", String::new(), reason),
        // どのトークンにも見えなかった。ユーザーのトークンを使える行で、ワークスペースに `files:read` を持つ連携がまだ
        // 1 人もいないなら (再連携が進むまで)、試行に数えず待つ。連携がある (ユーザーも試した、またはこのチャンネルの
        // メンバーが連携していない)、またはユーザーのトークンを使えない行は、取り直しても変わらないので、
        // すぐ `failed` にする
        Ok(FileOutcome::Denied) if tokens.eligible && !tokens.workspace_has_links => {
            release_file(s, &file, true, NO_USER_TOKEN_WAIT_SECS, NO_USER_TOKEN_NOTE).await?;
            return Ok(FileStep::Done);
        }
        // 復号できない連携があると、ユーザーのトークンを試せていない。権限なしとは確定せず、通常の取り直しにする
        Ok(FileOutcome::Denied) if tokens.decrypt_failed && file.attempts < MAX_FILE_ATTEMPTS => (
            "pending",
            String::new(),
            "a linked user's Slack token could not be decrypted".to_string(),
        ),
        Ok(FileOutcome::Denied) => ("failed", String::new(), DENIED_NOTE.to_string()),
        // 取るときに試行回数を増やしてあるので、`attempts` は今回を含む
        Err(e) if file.attempts >= MAX_FILE_ATTEMPTS => ("failed", String::new(), e.to_string()),
        Err(e) => ("pending", String::new(), e.to_string()),
    };
    finish_file(s, &file, status, &attachment, &error, stored_size).await
}

async fn finish_file(
    s: &WorkerState,
    file: &PendingFile,
    status: &str,
    attachment: &str,
    error: &str,
    stored_size: Option<usize>,
) -> Result<FileStep, AppError> {
    // 結果の書き込みで失敗しても、試行に数えず、行を手放して取り直す
    match write_file_result(s, file, status, attachment, error, stored_size).await {
        Ok(false) => Ok(FileStep::LeaseLost),
        Ok(true) => {
            if status == "failed" {
                tracing::warn!(
                    slack_file_id = %file.slack_file_id,
                    channel = %file.channel_id,
                    error = %error,
                    "Giving up on a Slack file"
                );
            }
            Ok(FileStep::Done)
        }
        Err(e) => {
            if let Err(release) = release_file(s, file, downloads_enabled(s), 60, "").await {
                tracing::warn!(error = %release, "Failed to release a Slack file");
            }
            Err(e)
        }
    }
}

async fn write_file_result(
    s: &WorkerState,
    file: &PendingFile,
    status: &str,
    attachment: &str,
    error: &str,
    stored_size: Option<usize>,
) -> Result<bool, AppError> {
    let mut db = s.db.clone();
    let mut tx = db.transaction().await?;
    lock_file_result(&mut tx, file).await?;
    let (status, attachment, error) = if status == "done" {
        match commit_attachment(&mut tx, file, attachment, stored_size).await? {
            AttachmentResult::Saved => (status, attachment, error),
            AttachmentResult::Skipped(reason) => ("skipped", "", reason),
            AttachmentResult::Delete(key, reason) => {
                tx.commit().await?;
                delete_upload(s, &key).await?;
                tx = db.transaction().await?;
                lock_file_result(&mut tx, file).await?;
                ("skipped", "", reason)
            }
        }
    } else {
        (status, attachment, error)
    };
    // 取得中に再取り込みが行を別のジョブへ移していたら (リースも消える)、古い結果は書かない。
    // 失敗して再試行するときは、リースの期限を「次に試す時刻」にして、短い間に使い切らないようにする
    let updated = query(
        &mut tx,
        "UPDATE slack_files SET status=$4,attachment_id=NULLIF($5,''),error=NULLIF($6,''),\
         upload_key=CASE WHEN $4='done' OR ($4='skipped' AND $6 IN ('Encrypted channel','Message deleted','Unverified message') AND NOT cleanup_started) THEN NULL ELSE upload_key END,lease_token=NULL,\
         lease_until=CASE WHEN $4='pending' THEN now()+make_interval(mins=>(attempts*10)::integer) END,\
         updated_at=now() \
         WHERE team_id=$1 AND slack_file_id=$2 AND message_id=$3 AND lease_token=$7 AND lease_until>clock_timestamp() AND status='pending' \
         AND job_id IS NOT DISTINCT FROM NULLIF($8,'') AND (upload_scope=$9 OR (upload_scope IS NULL AND upload_key IS NULL)) \
         RETURNING json_build_object('ok',true)::text",
        &[
            &file.team_id,
            &file.slack_file_id,
            &file.message_id,
            status,
            attachment,
            error,
            &file.lease_token,
            file.job_id.as_deref().unwrap_or(""),
            &super::local::storage_scope(&s.config.s3),
        ],
    )
    .await?;
    if updated.is_empty() {
        tx.rollback().await?;
        return Ok(false);
    }
    record_file_result(&mut tx, file, status, error).await?;
    if status != "pending"
        && !file.counted
        && let Some(job_id) = file.job_id.as_deref()
    {
        exec(&mut tx, include_str!("increment_files.sql"), &[job_id]).await?;
    }
    tx.commit().await?;
    Ok(true)
}

/// 取得を許可した URL (`SLACK_FILES_BASE_URL` の下) へのリダイレクトだけを、最大 3 回まで追従して取得する。
/// `Authorization` (Bot トークン) は、最初の URL と同じオリジン (scheme・ホスト・ポート) にだけ付ける。
/// クライアントは自動の追従をしない (`Policy::none`) ので、ここで 1 回ずつ確かめる
///
/// Slack のドメイン (`*.slack.com`、許可した URL のホストを除く) へのリダイレクトは、ログイン画面に飛ばされた
/// (このトークンには、ファイルが見えない) ことのサインなので、`None` を返す。ほかの許可外 URL は、エラーにする。
/// 許可は広げない (`Authorization` は許可した URL にだけ送る)
async fn get_following_redirects(
    client: &reqwest::Client,
    url: &str,
    token: &str,
    base: &str,
) -> Result<Option<reqwest::Response>, AppError> {
    let failed =
        |detail: String| AppError::BadGateway(format!("Slack file download failed: {detail}"));
    let origin = reqwest::Url::parse(url).map_err(|e| failed(e.to_string()))?;
    let mut current = origin.clone();
    for _ in 0..=3 {
        let mut request = client.get(current.clone());
        if current.origin() == origin.origin() {
            request = request.bearer_auth(token);
        }
        let response = request.send().await.map_err(|e| failed(e.to_string()))?;
        if !response.status().is_redirection() {
            return Ok(Some(response));
        }
        let location = response
            .headers()
            .get(reqwest::header::LOCATION)
            .and_then(|v| v.to_str().ok())
            .ok_or_else(|| failed("a redirect without a location".into()))?;
        let next = current.join(location).map_err(|e| failed(e.to_string()))?;
        if !allowed_file_url(next.as_str(), base) {
            if is_login_redirect(&next, base) {
                return Ok(None);
            }
            // リダイレクト先の URL は、元の URL を含むことがあるので、エラーには入れない
            return Err(failed("redirected to a URL that is not allowed".into()));
        }
        current = next;
    }
    Err(failed("too many redirects".into()))
}

fn is_login_redirect(next: &reqwest::Url, base: &str) -> bool {
    let base_host = reqwest::Url::parse(base)
        .ok()
        .and_then(|b| b.host_str().map(str::to_ascii_lowercase));
    next.scheme() == "https"
        && next.host_str().is_some_and(|h| {
            let h = h.to_ascii_lowercase();
            h.ends_with(".slack.com") && Some(&h) != base_host.as_ref()
        })
}

/// 本文を `max` バイトまで読む。累計が上限を超えたら、残りを読まずに `None` を返す
async fn read_limited<S, B, E>(mut stream: S, max: u64) -> Result<Option<Vec<u8>>, E>
where
    S: futures_util::Stream<Item = Result<B, E>> + Unpin,
    B: AsRef<[u8]>,
{
    let mut buffer = Vec::new();
    while let Some(chunk) = futures_util::StreamExt::next(&mut stream).await {
        let chunk = chunk?;
        let chunk = chunk.as_ref();
        if (buffer.len() + chunk.len()) as u64 > max {
            return Ok(None);
        }
        buffer.extend_from_slice(chunk);
    }
    Ok(Some(buffer))
}

/// 添付を取得してよい URL か (`SLACK_FILES_BASE_URL` の下か)。Bot トークンを付けて送るので、
/// 文字列の前方一致ではなく、scheme・ホスト・ポートを URL として比べ、パスはディレクトリ単位で比べる
/// (`https://files.slack.com` と設定しても `https://files.slack.com.evil.example/` は通さない)。
fn allowed_file_url(url: &str, base: &str) -> bool {
    let (Ok(url), Ok(base)) = (reqwest::Url::parse(url), reqwest::Url::parse(base)) else {
        return false;
    };
    let mut prefix = base.path().to_string();
    if !prefix.ends_with('/') {
        prefix.push('/');
    }
    url.scheme() == base.scheme()
        && url.host_str().is_some()
        && url.host_str() == base.host_str()
        && url.port_or_known_default() == base.port_or_known_default()
        && url.username().is_empty()
        && url.password().is_none()
        && url.path().starts_with(&prefix)
}

/// 取得中の行のリースを延ばす (リースの持ち主だけ)
async fn renew_file_lease(s: &WorkerState, file: &PendingFile) -> Result<(), AppError> {
    let mut db = s.db.clone();
    let mut tx = db.transaction().await?;
    exec(
        &mut tx,
        &format!(
            "UPDATE slack_files SET lease_until=now()+{FILE_LEASE_SQL} \
             WHERE team_id=$1 AND slack_file_id=$2 AND message_id=$3 AND lease_token=$4 AND status='pending'"
        ),
        &[
            &file.team_id,
            &file.slack_file_id,
            &file.message_id,
            &file.lease_token,
        ],
    )
    .await?;
    tx.commit().await?;
    Ok(())
}

/// `tokens` を前から順に試して、最初に取れたものを使う。トークンごとに、ログイン画面 (権限なし) は次へ進み、
/// 一時的な失敗 (5xx・通信) も次へ進む (全部だめなら、その失敗を返す)。429 は、残りを試さずに待つ。
/// 全部が権限なしなら `Denied`。ユーザーのトークンは、呼び出し側が、その行のファイルの URL のときだけ渡す
async fn fetch_one(
    s: &WorkerState,
    client: &reqwest::Client,
    tokens: &[String],
    file: &PendingFile,
) -> Result<FileOutcome, AppError> {
    // 同じファイルを共有するメッセージごとに添付を作る
    let attachment = super::attachment_id(
        &file.team_id,
        &format!("{}:{}", file.slack_file_id, file.message_id),
    );
    let key = format!("attachments/{}/{attachment}", file.channel_id);
    // 削除の再試行では Slack の URL や取得権限に依存しない。
    {
        let mut db = s.db.clone();
        let mut tx = db.transaction().await?;
        let Some(row) = pin_upload(&mut tx, file, &attachment).await? else {
            return Ok(FileOutcome::Skipped("Lease lost".into()));
        };
        tx.commit().await?;
        if upload_blocked(&row) {
            return Ok(FileOutcome::Done(attachment, None));
        }
    }
    let Some(url) = file
        .url
        .as_deref()
        .filter(|u| allowed_file_url(u, &s.config.slack.files_base_url))
    else {
        return Ok(FileOutcome::Skipped("Unsupported file URL".into()));
    };
    let max = s.config.s3.max_file_size;
    if file.size as u64 > max {
        return Ok(FileOutcome::Skipped(format!("File exceeds {max} bytes")));
    }
    if crate::routes::attachments::validate_upload_mime(&file.mimetype).is_err() {
        return Ok(FileOutcome::Skipped("Unsupported content type".into()));
    }
    let mut transient = None;
    let mut found = None;
    for (i, token) in tokens.iter().enumerate() {
        // トークンを順に試すと、リース (10 分) を超えうるので、次のトークンの前に延ばす
        if i > 0 {
            renew_file_lease(s, file).await?;
        }
        let response =
            match get_following_redirects(client, url, token, &s.config.slack.files_base_url).await
            {
                Ok(Some(response)) => response,
                Ok(None) => continue,
                Err(e) => {
                    transient = Some(e);
                    continue;
                }
            };
        if response.status() == reqwest::StatusCode::TOO_MANY_REQUESTS {
            let secs = response
                .headers()
                .get(reqwest::header::RETRY_AFTER)
                .and_then(|v| v.to_str().ok())
                .and_then(|v| v.trim().parse::<u64>().ok())
                .unwrap_or(60)
                .clamp(1, MAX_RETRY_AFTER_SECS);
            return Ok(FileOutcome::RetryLater(secs));
        }
        if !response.status().is_success() {
            transient = Some(AppError::BadGateway(format!(
                "Slack file download returned {}",
                response.status()
            )));
            continue;
        }
        // トークンの権限が足りないと、Slack はログイン画面の HTML を返す
        let is_html = response
            .headers()
            .get(reqwest::header::CONTENT_TYPE)
            .and_then(|v| v.to_str().ok())
            .is_some_and(|v| v.starts_with("text/html") && !file.mimetype.starts_with("text/html"));
        if is_html {
            continue;
        }
        found = Some(response);
        break;
    }
    let Some(response) = found else {
        // 一時的な失敗が 1 つでもあれば、取り直す。全部が権限なしのときだけ、確定させる
        return match transient {
            Some(e) => Err(e),
            None => Ok(FileOutcome::Denied),
        };
    };
    if response.content_length().is_some_and(|len| len > max) {
        return Ok(FileOutcome::Skipped(format!("File exceeds {max} bytes")));
    }
    // サイズが記録されていない・Content-Length がない応答でも、上限を超える分をメモリに読み込まないよう、
    // チャンク単位で読み、累計が上限を超えた時点で中断する
    let Some(buffer) = read_limited(response.bytes_stream(), max)
        .await
        .map_err(|e| AppError::BadGateway(format!("Slack file download failed: {e}")))?
    else {
        return Ok(FileOutcome::Skipped(format!("File exceeds {max} bytes")));
    };

    // PUT の前に未確定状態を残す。削除に失敗しても、暗号化後にこの行だけを取り直せる。
    let mut db = s.db.clone();
    let mut tx = db.transaction().await?;
    let Some(row) = pin_upload(&mut tx, file, &attachment).await? else {
        return Ok(FileOutcome::Skipped("Lease lost".into()));
    };
    if row["registered"] == true || upload_blocked(&row) || row["referenced"] == true {
        tx.commit().await?;
        return Ok(FileOutcome::Done(attachment, None));
    }
    let scope = super::local::storage_scope(&s.config.s3);
    if query(
        &mut tx,
        super::reserve_upload(crate::core_import::restricted()),
        &[
            &file.team_id,
            &file.slack_file_id,
            &file.message_id,
            &file.lease_token,
            &key,
            &scope,
        ],
    )
    .await?
    .is_empty()
    {
        return Err(AppError::Conflict("Slack upload reservation lost".into()));
    }
    tx.commit().await?;
    let size = buffer.len();
    let put = s
        .s3_client
        .put_object()
        .bucket(&s.config.s3.bucket)
        .key(&key)
        .content_type(&file.mimetype)
        .body(buffer.into())
        .send()
        .await;
    // PUT 中に別のリースが削除を予約したら、先に DELETE が完了していても
    // 清掃をやり直す。進行中の古い DELETE の確定もトークンで拒否される。
    let mut tx = db.transaction().await?;
    exec(
        &mut tx,
        include_str!("late_put.sql"),
        &[
            &file.team_id,
            &file.slack_file_id,
            &file.message_id,
            &key,
            &file.lease_token,
            &scope,
        ],
    )
    .await?;
    tx.commit().await?;
    put.map_err(|e| AppError::Internal(anyhow::anyhow!("Failed to store Slack file: {e}")))?;

    Ok(FileOutcome::Done(attachment, Some(size)))
}

fn upload_blocked(row: &serde_json::Value) -> bool {
    row["encrypted"] == true
        || row["deleted"] == true
        || row["unverified"] == true
        || row["retired"] == true
}

async fn pin_upload(
    tx: &mut toasty::Transaction<'_>,
    file: &PendingFile,
    attachment: &str,
) -> Result<Option<serde_json::Value>, AppError> {
    Ok(query(
        tx,
        crate::core_import::pin_upload(),
        &[
            &file.team_id,
            &file.slack_file_id,
            &file.message_id,
            &file.channel_id,
            attachment,
            &file.lease_token,
        ],
    )
    .await?
    .into_iter()
    .next())
}

async fn lock_file_result(
    tx: &mut toasty::Transaction<'_>,
    file: &PendingFile,
) -> Result<(), AppError> {
    // `insert_message` と同じ順 (messages → slack_files) にロックして、同期との行き違いのデッドロックを避ける
    query(tx, crate::core_import::pin_message(), &[&file.message_id]).await?;
    // 結果と同時に処理済み件数を加算する。同時に書く行の結果を
    // 取りこぼさないよう、ジョブの行を先にロックする (messages → ジョブ → slack_files の順)
    if let Some(job_id) = file.job_id.as_deref() {
        query(
            tx,
            "SELECT json_build_object('ok',true)::text FROM slack_import_jobs WHERE id=$1 FOR UPDATE",
            &[job_id],
        )
        .await?;
    }
    Ok(())
}

fn blocked_reason(row: &serde_json::Value) -> &'static str {
    if row["deleted"] == true {
        "Message deleted"
    } else if row["unverified"] == true {
        "Unverified message"
    } else if row["encrypted"] == true {
        "Encrypted channel"
    } else {
        "Upload retired"
    }
}

enum AttachmentResult {
    Saved,
    Skipped(&'static str),
    Delete(String, &'static str),
}

async fn delete_upload(s: &WorkerState, key: &str) -> Result<(), AppError> {
    s.s3_client
        .delete_object()
        .bucket(&s.config.s3.bucket)
        .key(key)
        .send()
        .await
        .map_err(|e| {
            AppError::Internal(anyhow::anyhow!(
                "Failed to remove unregistered Slack file: {e}"
            ))
        })?;
    Ok(())
}

// 外部通信は呼び出し側が予約のコミット後に行う。削除後もキーは再利用しない。
async fn commit_attachment(
    tx: &mut toasty::Transaction<'_>,
    file: &PendingFile,
    attachment: &str,
    size: Option<usize>,
) -> Result<AttachmentResult, AppError> {
    let key = format!("attachments/{}/{attachment}", file.channel_id);
    let Some(mut row) = pin_upload(tx, file, attachment).await? else {
        return Ok(AttachmentResult::Skipped("Lease lost"));
    };
    if upload_blocked(&row) && row["uploaded"] == true {
        // 同じ取得行をロックする登録トリガーのコミットを待った場合は、新しいスナップショットで参照を確認する。
        let Some(current) = pin_upload(tx, file, attachment).await? else {
            return Ok(AttachmentResult::Skipped("Lease lost"));
        };
        row = current;
        if row["registered"] != true && row["referenced"] != true {
            let reserved = query(
                tx,
                "UPDATE slack_files SET cleanup_started=true \
                 WHERE team_id=$1 AND slack_file_id=$2 AND message_id=$3 AND lease_token=$4 \
                 AND lease_until>clock_timestamp() AND upload_key=$5 AND job_id IS NOT DISTINCT FROM NULLIF($6,'') \
                 RETURNING '{}'::text",
                &[&file.team_id,&file.slack_file_id,&file.message_id,&file.lease_token,&key,file.job_id.as_deref().unwrap_or("")],
            ).await?;
            if !reserved.is_empty() {
                return Ok(AttachmentResult::Delete(key, blocked_reason(&row)));
            }
        }
    }
    if row["registered"] == true {
        return Ok(AttachmentResult::Saved);
    }
    if upload_blocked(&row) {
        return Ok(AttachmentResult::Skipped(blocked_reason(&row)));
    }
    let Some(size) = size else {
        return Ok(AttachmentResult::Skipped("Storage key already in use"));
    };
    let saved = query(
        tx,
        crate::core_import::attach(),
        &[
            attachment,
            &file.message_id,
            &file.uploader_id,
            &file.channel_id,
            &file.name,
            &size.to_string(),
            &file.mimetype,
            &key,
            &file.team_id,
            &file.slack_file_id,
            &file.lease_token,
            file.job_id.as_deref().unwrap_or(""),
        ],
    )
    .await?;
    Ok(if saved.is_empty() {
        AttachmentResult::Skipped("Message unavailable or lease lost")
    } else {
        AttachmentResult::Saved
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Cursor;

    /// Combine a test result with its fixture-cleanup result: the test failure is
    /// preserved (never masked by a cleanup error), and a cleanup failure is
    /// reported alongside or instead of success.
    fn finish_with_cleanup(
        test_result: anyhow::Result<()>,
        cleanup_result: anyhow::Result<()>,
    ) -> anyhow::Result<()> {
        match (test_result, cleanup_result) {
            (Ok(()), Ok(())) => Ok(()),
            (Err(test), Ok(())) => Err(test),
            (Ok(()), Err(cleanup)) => Err(anyhow::anyhow!(
                "test succeeded, but cleanup failed: {cleanup:#}"
            )),
            (Err(test), Err(cleanup)) => Err(anyhow::anyhow!(
                "test failed: {test:#}; cleanup also failed: {cleanup:#}"
            )),
        }
    }

    /// Lock observation must not borrow connections from the app DB pool: the
    /// task under test can hold pool connections while waiting on row locks,
    /// and a pool-bound observer could then starve on the same pool instead of
    /// reporting the wait. Connect independently, outside the pool.
    async fn observe_connect(database_url: &str) -> anyhow::Result<tokio_postgres::Client> {
        let (client, driver) = tokio::time::timeout(
            Duration::from_secs(5),
            tokio_postgres::connect(database_url, tokio_postgres::NoTls),
        )
        .await??;
        tokio::spawn(driver);
        Ok(client)
    }

    /// Wait (bounded per poll) until some session blocks on a lock held by
    /// `pid`. Returns false when the rounds are exhausted.
    async fn wait_blocked_on(
        observer: &tokio_postgres::Client,
        pid: i32,
        rounds: usize,
    ) -> anyhow::Result<bool> {
        for _ in 0..rounds {
            let waiting: bool = tokio::time::timeout(
                Duration::from_secs(5),
                observer.query_one(
                    "SELECT EXISTS (SELECT 1 FROM pg_stat_activity \
                     WHERE wait_event_type='Lock' AND $1=ANY(pg_blocking_pids(pid)))",
                    &[&pid],
                ),
            )
            .await??
            .get(0);
            if waiting {
                return Ok(true);
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        Ok(false)
    }

    /// A best-effort, time-bounded dump of the current lock waiters for test
    /// failure messages.
    async fn dump_lock_waiters(observer: &tokio_postgres::Client) -> String {
        match tokio::time::timeout(
            Duration::from_secs(5),
            observer.query(
                "SELECT format('%s|%s|%s|%s', pid, coalesce(wait_event_type,''), \
                 coalesce(wait_event,''), left(coalesce(query,''),120)) \
                 FROM pg_stat_activity WHERE wait_event_type='Lock'",
                &[],
            ),
        )
        .await
        {
            Ok(Ok(rows)) => rows
                .iter()
                .map(|row| row.get::<_, String>(0))
                .collect::<Vec<_>>()
                .join(" | "),
            _ => "pg_stat_activity lock waiters unavailable".into(),
        }
    }

    #[ignore = "requires an explicitly configured disposable SLACK_IMPORT_TEST_DATABASE_URL"]
    #[tokio::test]
    async fn later_profile_replaces_fallback_metadata_without_changing_mentions()
    -> anyhow::Result<()> {
        dotenvy::dotenv().ok();
        dotenvy::from_filename("../.env").ok();
        let database_url = std::env::var("SLACK_IMPORT_TEST_DATABASE_URL")?;
        let (guard, driver) = tokio_postgres::connect(&database_url, tokio_postgres::NoTls).await?;
        tokio::spawn(driver);
        let database: String = guard
            .query_one("SELECT current_database()", &[])
            .await?
            .get(0);
        anyhow::ensure!(
            database.contains("test") || database.contains("rereview"),
            "refusing non-test database `{database}`"
        );
        let db = crate::db::init_db(&database_url).await?;
        let team = format!("TPROFILE{}", uuid::Uuid::new_v4().simple());
        let slack_id = format!(
            "U{}",
            uuid::Uuid::new_v4()
                .simple()
                .to_string()
                .to_ascii_uppercase()
        );
        let user_id = super::super::user_id(&team, &slack_id);
        let linked_slack_id = format!(
            "L{}",
            uuid::Uuid::new_v4()
                .simple()
                .to_string()
                .to_ascii_uppercase()
        );
        let linked_user_id = uuid::Uuid::new_v4().to_string();
        {
            let mut setup_db = db.clone();
            let mut setup = setup_db.transaction().await?;
            exec(
                &mut setup,
                "INSERT INTO users(id,user_name,display_name,avatar_url) VALUES($1,$2,'Linked original','https://avatars.example/original.png')",
                &[&linked_user_id, &format!("profile_linked_{}", uuid::Uuid::new_v4().simple())],
            ).await?;
            exec(
                &mut setup,
                "INSERT INTO slack_users(team_id,slack_user_id,user_id,linked,name,real_name) VALUES($1,$2,$3,true,'linked-original','Linked Original')",
                &[&team, &linked_slack_id, &linked_user_id],
            ).await?;
            exec(&mut setup,"INSERT INTO slack_user_links(team_id,slack_user_id,user_id,access_token_enc) VALUES($1,$2,$3,'dummy')",&[&team, &linked_slack_id, &linked_user_id]).await?;
            setup.commit().await?;
        }
        let result: anyhow::Result<()> = async {
            let mut ctx = Context {
                team: team.clone(), users: HashMap::new(), profiles: HashMap::new(),
                fallback_names: HashMap::from([(slack_id.clone(), "deploybot".into())]),
                channel_names: HashMap::new(),
                files: FilePolicy { scope: "test".into(), token: false, max_size: 0, base_url: String::new() },
                app_id: None,
            };
            let first = {
                let mut task_db = db.clone();
                let mut tx = task_db.transaction().await?;
                let users = channel_users(&mut ctx, &mut tx, std::slice::from_ref(&slack_id)).await?;
                tx.commit().await?;
                users[0].clone()
            };
            let mention_user_name = first.user_name.clone();
            ctx.profiles.insert(slack_id.clone(), serde_json::from_value(json!({
                "id": slack_id, "name": "alice", "real_name": "Alice Example",
                "profile": {"display_name": "Alice", "image_72": "https://avatars.example/alice.png"}
            }))?);
            ctx.profiles.insert(linked_slack_id.clone(), serde_json::from_value(json!({
                "id": linked_slack_id, "name": "changed-linked", "real_name": "Changed Linked",
                "profile": {"display_name": "Changed Linked", "image_72": "https://avatars.example/changed.png"}
            }))?);
            let second = {
                let mut task_db = db.clone();
                let mut tx = task_db.transaction().await?;
                let users = channel_users(&mut ctx, &mut tx, &[slack_id.clone(), linked_slack_id.clone()]).await?;
                tx.commit().await?;
                users[0].clone()
            };
            anyhow::ensure!(second.user_name == mention_user_name, "profile refresh changed the mention username");
            let mut verify_db = db.clone();
            let mut tx = verify_db.transaction().await?;
            let row = query(&mut tx, "SELECT json_build_object('display_name',u.display_name,'avatar_url',u.avatar_url,'name',s.name,'real_name',s.real_name,'profile_source',s.profile_source)::text FROM users u JOIN slack_users s ON s.user_id=u.id WHERE u.id=$1", &[&user_id]).await?;
            let linked = query(&mut tx, "SELECT json_build_object('display_name',u.display_name,'avatar_url',u.avatar_url,'name',s.name,'real_name',s.real_name,'linked',s.linked)::text FROM users u JOIN slack_users s ON s.user_id=u.id WHERE u.id=$1", &[&linked_user_id]).await?;
            tx.commit().await?;
            anyhow::ensure!(row.len() == 1, "placeholder disappeared");
            anyhow::ensure!(row[0]["display_name"] == "Alice", "profile display name was not applied: {}", row[0]);
            anyhow::ensure!(row[0]["avatar_url"] == "https://avatars.example/alice.png", "profile avatar was not applied: {}", row[0]);
            anyhow::ensure!(row[0]["name"] == "alice" && row[0]["real_name"] == "Alice Example", "Slack profile metadata was not applied: {}", row[0]);
            anyhow::ensure!(linked.len() == 1 && linked[0]["linked"] == true && linked[0]["display_name"] == "Linked original" && linked[0]["avatar_url"] == "https://avatars.example/original.png" && linked[0]["name"] == "linked-original" && linked[0]["real_name"] == "Linked Original", "profile refresh changed the linked Zoo account: {linked:?}");
            Ok(())
        }.await;
        let mut cleanup_db = db.clone();
        let mut cleanup = cleanup_db.transaction().await?;
        exec(&mut cleanup, "DELETE FROM users WHERE id=$1", &[&user_id]).await?;
        exec(
            &mut cleanup,
            "DELETE FROM users WHERE id=$1",
            &[&linked_user_id],
        )
        .await?;
        cleanup.commit().await?;
        result
    }

    #[ignore = "requires an explicitly configured disposable SLACK_IMPORT_TEST_DATABASE_URL"]
    #[tokio::test]
    async fn channel_user_name_refresh_locks_real_and_placeholder_users_before_update()
    -> anyhow::Result<()> {
        dotenvy::dotenv().ok();
        dotenvy::from_filename("../.env").ok();
        let database_url = std::env::var("SLACK_IMPORT_TEST_DATABASE_URL")?;
        let (guard, guard_driver) =
            tokio_postgres::connect(&database_url, tokio_postgres::NoTls).await?;
        tokio::spawn(guard_driver);
        let database: String = guard
            .query_one("SELECT current_database()", &[])
            .await?
            .get(0);
        anyhow::ensure!(
            database.contains("test") || database.contains("rereview"),
            "refusing non-test database `{database}`"
        );
        let db = crate::db::init_db(&database_url).await?;
        let team = format!("TLOCK{}", uuid::Uuid::new_v4().simple());
        let candidate_a = "U-LOCK-A";
        let candidate_b = "U-LOCK-B";
        let placeholder_a = super::super::user_id(&team, candidate_a);
        let placeholder_b = super::super::user_id(&team, candidate_b);
        let (generic_slack, generic_id, linked_slack) = if placeholder_a < placeholder_b {
            (candidate_a, placeholder_a, candidate_b)
        } else {
            (candidate_b, placeholder_b, candidate_a)
        };
        let low_user = loop {
            let random = uuid::Uuid::new_v4().to_string();
            let candidate = format!("00000000-{}", &random[9..]);
            if candidate < generic_id {
                break candidate;
            }
        };
        let username = format!("lock_test_{}", uuid::Uuid::new_v4().simple());
        {
            let mut fixture_db = db.clone();
            let mut tx = fixture_db.transaction().await?;
            exec(
                &mut tx,
                "INSERT INTO users(id,user_name,display_name) VALUES($1,$2,'Low ID real user')",
                &[&low_user, &username],
            )
            .await?;
            exec(
                &mut tx,
                "INSERT INTO users(id,user_name,display_name,guest_kind) VALUES($1,$2,'Generic placeholder','deactivated')",
                &[&generic_id, &format!("slack_generic_{}", uuid::Uuid::new_v4().simple())],
            )
            .await?;
            exec(
                &mut tx,
                "INSERT INTO slack_users(team_id,slack_user_id,user_id,linked,name,real_name) VALUES($1,$2,$3,false,$2,'')",
                &[&team, generic_slack, &generic_id],
            )
            .await?;
            exec(
                &mut tx,
                "INSERT INTO slack_users(team_id,slack_user_id,user_id,linked,name,real_name) VALUES($1,$2,$3,true,'linked','Linked Full Name')",
                &[&team, linked_slack, &low_user],
            )
            .await?;
            exec(&mut tx,"INSERT INTO slack_user_links(team_id,slack_user_id,user_id,access_token_enc) VALUES($1,$2,$3,'dummy')",&[&team, linked_slack, &low_user]).await?;
            tx.commit().await?;
        }

        // Model E2EE conversion holding the lower-ID real participant, then requesting
        // the higher-ID placeholder while the import resolves and refreshes the generic name.
        let (e2ee_connection, e2ee_driver) =
            tokio_postgres::connect(&database_url, tokio_postgres::NoTls).await?;
        tokio::spawn(e2ee_driver);
        let e2ee_pid: i32 = e2ee_connection
            .query_one("SELECT pg_backend_pid()", &[])
            .await?
            .get(0);
        let (e2ee_locked_tx, e2ee_locked_rx) = tokio::sync::oneshot::channel();
        let (release_e2ee_tx, release_e2ee_rx) = tokio::sync::oneshot::channel();
        let low_for_e2ee = low_user.clone();
        let generic_for_e2ee = generic_id.clone();
        let e2ee = tokio::spawn(async move {
            let mut connection = e2ee_connection;
            let tx = connection.transaction().await?;
            tx.query_one(
                "SELECT id FROM users WHERE id=$1 FOR NO KEY UPDATE",
                &[&low_for_e2ee],
            )
            .await?;
            let _ = e2ee_locked_tx.send(());
            release_e2ee_rx
                .await
                .map_err(|_| anyhow::anyhow!("E2EE release signal dropped"))?;
            tx.query_one(
                "SELECT id FROM users WHERE id=$1 FOR NO KEY UPDATE",
                &[&generic_for_e2ee],
            )
            .await?;
            tx.commit().await?;
            Ok::<(), anyhow::Error>(())
        });
        e2ee_locked_rx.await?;

        let import_db = db.clone();
        let team_for_import = team.clone();
        let (pid_tx, pid_rx) = tokio::sync::oneshot::channel();
        let import = tokio::spawn(async move {
            let mut import_db = import_db;
            let mut tx = import_db.transaction().await?;
            let pid: i32 = query(
                &mut tx,
                "SELECT json_build_object('pid',pg_backend_pid())::text",
                &[],
            )
            .await?[0]["pid"]
                .as_i64()
                .unwrap() as i32;
            let _ = pid_tx.send(pid);
            let mut ctx = Context {
                team: team_for_import,
                users: HashMap::new(),
                profiles: HashMap::new(),
                fallback_names: HashMap::from([(
                    generic_slack.to_string(),
                    "late-name".to_string(),
                )]),
                channel_names: HashMap::new(),
                files: FilePolicy {
                    scope: "test".into(),
                    token: false,
                    max_size: 0,
                    base_url: String::new(),
                },
                app_id: None,
            };
            let members = vec![generic_slack.to_string(), linked_slack.to_string()];
            let resolved = channel_users(&mut ctx, &mut tx, &members).await?;
            let ids: Vec<&str> = resolved.iter().map(|user| user.id.as_str()).collect();
            crate::routes::e2ee_channels::lock_membership_users(&mut tx, &ids).await?;
            tx.commit().await?;
            Ok::<(), anyhow::Error>(())
        });
        let import_pid = pid_rx.await?;
        let (observer, observer_driver) =
            tokio_postgres::connect(&database_url, tokio_postgres::NoTls).await?;
        tokio::spawn(observer_driver);
        tokio::time::timeout(std::time::Duration::from_secs(10), async {
            loop {
                let waiting: bool = observer
                    .query_one(
                        "SELECT EXISTS (SELECT 1 FROM pg_stat_activity WHERE pid=$1 AND wait_event_type='Lock' AND $2=ANY(pg_blocking_pids(pid)))",
                        &[&import_pid, &e2ee_pid],
                    )
                    .await?
                    .get(0);
                if waiting {
                    break;
                }
                tokio::time::sleep(std::time::Duration::from_millis(20)).await;
            }
            Ok::<(), tokio_postgres::Error>(())
        })
        .await??;

        let _ = release_e2ee_tx.send(());
        let (import_result, e2ee_result) =
            tokio::time::timeout(std::time::Duration::from_secs(10), async {
                tokio::join!(import, e2ee)
            })
            .await
            .map_err(|_| anyhow::anyhow!("user lock-order reproduction timed out"))?;

        // This dedicated database contains only disposable test data; clean it even if one
        // side of the reproduction reports PostgreSQL's deadlock error.
        let mut cleanup_db = db.clone();
        let mut cleanup = cleanup_db.transaction().await?;
        exec(
            &mut cleanup,
            "DELETE FROM slack_users WHERE team_id=$1",
            &[&team],
        )
        .await?;
        exec(
            &mut cleanup,
            "DELETE FROM users WHERE id IN ($1,$2)",
            &[&low_user, &generic_id],
        )
        .await?;
        cleanup.commit().await?;
        import_result.map_err(|error| anyhow::anyhow!("import task panicked: {error}"))??;
        e2ee_result.map_err(|error| anyhow::anyhow!("E2EE task panicked: {error}"))??;
        Ok(())
    }

    #[ignore = "requires an explicitly configured disposable SLACK_IMPORT_TEST_DATABASE_URL"]
    #[tokio::test]
    async fn zip_username_from_later_day_keeps_earlier_mentions_resolvable_after_link()
    -> anyhow::Result<()> {
        dotenvy::dotenv().ok();
        dotenvy::from_filename("../.env").ok();
        let database_url = std::env::var("SLACK_IMPORT_TEST_DATABASE_URL")?;
        let (guard, driver) = tokio_postgres::connect(&database_url, tokio_postgres::NoTls).await?;
        tokio::spawn(driver);
        let database: String = guard
            .query_one("SELECT current_database()", &[])
            .await?
            .get(0);
        anyhow::ensure!(
            database.contains("test") || database.contains("rereview"),
            "refusing non-test database"
        );
        let mut db = crate::db::init_db(&database_url).await?;
        let team = format!("T{}", uuid::Uuid::new_v4().simple());
        let channel_slack_id = format!("C{}", uuid::Uuid::new_v4().simple());
        let slack_user = format!(
            "U{}",
            uuid::Uuid::new_v4()
                .simple()
                .to_string()
                .to_ascii_uppercase()
        );
        let channel_id = uuid::Uuid::new_v4().to_string();
        let zoo_channel_name = format!("mention_link_{}", uuid::Uuid::new_v4().simple());
        let linked_user = uuid::Uuid::new_v4().to_string();
        let linked_name = format!("linked_{}", uuid::Uuid::new_v4().simple());
        let zip = super::super::export::tests::build_zip(
            "",
            &[
                (
                    "users.json",
                    serde_json::json!([{"id":"U-SEED","team_id":team,"name":"seed"}]),
                ),
                (
                    "channels.json",
                    serde_json::json!([{"id":channel_slack_id,"name":"mentions","members":[slack_user]}]),
                ),
                (
                    "mentions/2024-01-01.json",
                    serde_json::json!([
                        {"ts":"1704070000.000100","user":"U-OTHER","text":format!("hello <@{slack_user}>")}
                    ]),
                ),
                (
                    "mentions/2024-01-02.json",
                    serde_json::json!([
                        {"ts":"1704156400.000100","user":slack_user,"bot_profile":{"name":"lower-priority"},"text":"fallback only"},
                        {"ts":"1704156401.000100","user":slack_user,"username":"target-name","text":"later post"}
                    ]),
                ),
            ],
        );
        let zip_path = std::env::temp_dir().join(format!(
            "zoo-slack-mention-link-{}.zip",
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::write(&zip_path, zip)?;
        let mut archive = ExportArchive::open(&zip_path)?;
        let profiles = archive
            .users()?
            .into_iter()
            .map(|user| (user.id.clone(), user))
            .collect();
        let channel = archive.channels()?.into_iter().next().unwrap();
        let entries = archive.day_files(&channel);
        anyhow::ensure!(
            entries.len() == 2
                && entries[0].ends_with("2024-01-01.json")
                && entries[1].ends_with("2024-01-02.json"),
            "expected separate ordered day files"
        );
        let fallback_names = collect_archive_fallback_names(
            &mut archive,
            std::slice::from_ref(&channel),
            &team,
            None,
        )?;
        let day_one = archive.messages(&entries[0])?;
        let day_two = archive.messages(&entries[1])?;
        std::fs::remove_file(&zip_path)?;
        let mut ctx = Context {
            team: team.clone(),
            users: HashMap::new(),
            profiles,
            fallback_names,
            channel_names: HashMap::new(),
            files: FilePolicy {
                scope: "test".into(),
                token: false,
                max_size: 0,
                base_url: String::new(),
            },
            app_id: None,
        };
        let mention_id = super::super::message_id(&team, &channel.id, &day_one[0].ts);
        let placeholder = super::super::user_id(&team, &slack_user);
        {
            let mut tx = db.transaction().await?;
            exec(
                &mut tx,
                "INSERT INTO users(id,user_name,display_name) VALUES($1,$2,'Linked account')",
                &[&linked_user, &linked_name],
            )
            .await?;
            exec(&mut tx, "INSERT INTO channels(id,channel_name,created_user_id,is_private) VALUES($1,$2,$3,false)", &[&channel_id, &zoo_channel_name, &linked_user]).await?;
            exec(
                &mut tx,
                "INSERT INTO slack_channels(team_id,slack_channel_id,channel_id) VALUES($1,$2,$3)",
                &[&team, &channel.id, &channel_id],
            )
            .await?;
            let refs: Vec<&SlackMessage> = day_one.iter().collect();
            resolve_message_users(&mut tx, &mut ctx, &channel.id, channel.is_private, &refs)
                .await?;
            insert_message(
                &mut tx,
                &mut ctx,
                &channel.id,
                &channel_id,
                "",
                false,
                &day_one[0],
            )
            .await?;
            tx.commit().await?;
        }
        // The day-one mention must already use the priority candidate from the
        // public day-two `username`, not the Slack ID, before any later import
        // can change the placeholder.
        let day_one_saved = query(
            &mut db.transaction().await?,
            "SELECT json_build_object('content',m.content,'user_name',u.user_name,'handle',s.name)::text \
             FROM messages m JOIN users u ON u.id=$2 JOIN slack_users s ON s.user_id=u.id WHERE m.id=$1",
            &[&mention_id, &placeholder],
        )
        .await?;
        anyhow::ensure!(
            !day_one_saved.is_empty(),
            "day-one mention must resolve to the placeholder user"
        );
        let day_one_content = day_one_saved[0]["content"].as_str().unwrap();
        let day_one_name = day_one_saved[0]["user_name"].as_str().unwrap();
        anyhow::ensure!(
            day_one_saved[0]["handle"].as_str() == Some("target-name"),
            "day-one placeholder handle must come from the priority username; row={:?}",
            day_one_saved[0]
        );
        anyhow::ensure!(
            day_one_name.contains("target-name"),
            "day-one placeholder user_name must derive from target-name, not the Slack ID: {day_one_name}"
        );
        anyhow::ensure!(
            day_one_content.contains(&format!("@{day_one_name}")),
            "day-one mention must use the priority candidate name; content={day_one_content}, user_name={day_one_name}"
        );
        {
            let mut tx = db.transaction().await?;
            let refs: Vec<&SlackMessage> = day_two.iter().collect();
            resolve_message_users(&mut tx, &mut ctx, &channel.id, channel.is_private, &refs)
                .await?;
            for message in &day_two {
                insert_message(
                    &mut tx,
                    &mut ctx,
                    &channel.id,
                    &channel_id,
                    "",
                    false,
                    message,
                )
                .await?;
            }
            tx.commit().await?;
        }
        let before_link = query(&mut db.transaction().await?, "SELECT json_build_object('content',m.content,'user_name',u.user_name)::text FROM messages m JOIN users u ON u.id=$2 WHERE m.id=$1", &[&mention_id, &placeholder]).await?;
        let content = before_link[0]["content"].as_str().unwrap();
        let final_name = before_link[0]["user_name"].as_str().unwrap();
        anyhow::ensure!(
            content.contains(&format!("@{final_name}")),
            "earlier mention must use the final pre-link name; content={content}, user_name={final_name}"
        );
        {
            let mut tx = db.transaction().await?;
            exec(&mut tx,"INSERT INTO slack_user_links(team_id,slack_user_id,user_id,access_token_enc) VALUES($1,$2,$3,'dummy')",&[&team, &slack_user, &linked_user]).await?;
            super::super::link::reassign(&mut tx, &team, &slack_user, "target-name", &linked_user)
                .await?;
            tx.commit().await?;
        }
        let linked = query(
            &mut db.transaction().await?,
            "SELECT json_build_object('content',content)::text FROM messages WHERE id=$1",
            &[&mention_id],
        )
        .await?;
        anyhow::ensure!(
            linked[0]["content"]
                .as_str()
                .unwrap()
                .contains(&format!("@{linked_name}")),
            "actual link must rewrite the imported mention to the linked account name"
        );
        Ok(())
    }

    #[ignore = "requires an explicitly configured disposable SLACK_IMPORT_TEST_DATABASE_URL"]
    #[tokio::test]
    async fn separate_zip_import_keeps_existing_placeholder_mentions_resolvable_after_link()
    -> anyhow::Result<()> {
        dotenvy::dotenv().ok();
        dotenvy::from_filename("../.env").ok();
        let database_url = std::env::var("SLACK_IMPORT_TEST_DATABASE_URL")?;
        let (guard, driver) = tokio_postgres::connect(&database_url, tokio_postgres::NoTls).await?;
        tokio::spawn(driver);
        let database: String = guard
            .query_one("SELECT current_database()", &[])
            .await?
            .get(0);
        anyhow::ensure!(
            database.contains("test") || database.contains("rereview"),
            "refusing non-test database"
        );
        let mut db = crate::db::init_db(&database_url).await?;
        let team = format!("T{}", uuid::Uuid::new_v4().simple());
        let slack_channel = format!("C{}", uuid::Uuid::new_v4().simple());
        let slack_user = format!(
            "U{}",
            uuid::Uuid::new_v4()
                .simple()
                .to_string()
                .to_ascii_uppercase()
        );
        let channel_id = uuid::Uuid::new_v4().to_string();
        let linked_user = uuid::Uuid::new_v4().to_string();
        let linked_name = format!("linked_{}", uuid::Uuid::new_v4().simple());
        let channel_name = format!("zip_reimport_{}", uuid::Uuid::new_v4().simple());
        let placeholder = super::super::user_id(&team, &slack_user);
        let test_result: anyhow::Result<()> = async {
            let first_zip = super::super::export::tests::build_zip(
            "",
            &[
                (
                    "users.json",
                    serde_json::json!([{"id":"U-SEED","team_id":team,"name":"seed"}]),
                ),
                (
                    "channels.json",
                    serde_json::json!([{"id":slack_channel,"name":"mentions","members":[slack_user]}]),
                ),
                (
                    "mentions/2024-01-01.json",
                    serde_json::json!([
                        {"ts":"1704070000.000100","user":"U-OTHER","text":format!("hello <@{slack_user}>")}
                    ]),
                ),
            ],
        );
        let second_zip = super::super::export::tests::build_zip(
            "",
            &[
                (
                    "users.json",
                    serde_json::json!([
                        {"id":"U-SEED","team_id":team,"name":"seed"},
                        {"id":slack_user,"team_id":team,"name":"profile-handle","real_name":"Profile Full Name","profile":{"display_name":"Profile Display"}}
                    ]),
                ),
                (
                    "channels.json",
                    serde_json::json!([{"id":slack_channel,"name":"mentions","members":[slack_user]}]),
                ),
                (
                    "mentions/2024-01-02.json",
                    serde_json::json!([
                        {"ts":"1704156400.000100","user":slack_user,"username":"target-name","text":"later post"}
                    ]),
                ),
            ],
        );
        type ParsedZip = (
            HashMap<String, SlackUser>,
            SlackChannel,
            Vec<SlackMessage>,
            HashMap<String, String>,
        );
        let parse_zip = |bytes: Vec<u8>| -> anyhow::Result<ParsedZip> {
            let mut archive = ExportArchive::new(Cursor::new(bytes))?;
            let profiles = archive
                .users()?
                .into_iter()
                .map(|u| (u.id.clone(), u))
                .collect();
            let channel = archive.channels()?.into_iter().next().unwrap();
            let entries = archive.day_files(&channel);
            let messages = archive.messages(&entries[0])?;
            let fallback_names =
                collect_archive_fallback_names(&mut archive, std::slice::from_ref(&channel), &team, None)?;
            Ok((profiles, channel, messages, fallback_names))
        };
        let (profiles1, channel, first_messages, fallbacks1) = parse_zip(first_zip)?;
        let (profiles2, _, second_messages, fallbacks2) = parse_zip(second_zip)?;
        let make_context = |profiles, fallback_names| Context {
            team: team.clone(),
            users: HashMap::new(),
            profiles,
            fallback_names,
            channel_names: HashMap::new(),
            files: FilePolicy { scope: "test".into(),
                token: false,
                max_size: 0,
                base_url: String::new(),
            },
            app_id: None,
        };
        let mut ctx1 = make_context(profiles1, fallbacks1);
        let mention_id = super::super::message_id(&team, &channel.id, &first_messages[0].ts);
        {
            let mut tx = db.transaction().await?;
            exec(
                &mut tx,
                "INSERT INTO users(id,user_name,display_name) VALUES($1,$2,'Linked account')",
                &[&linked_user, &linked_name],
            )
            .await?;
            exec(&mut tx, "INSERT INTO channels(id,channel_name,created_user_id,is_private) VALUES($1,$2,$3,false)", &[&channel_id, &channel_name, &linked_user]).await?;
            // insert_message records the Slack timestamp in slack_message_map, whose
            // channel foreign key requires the corresponding Slack channel mapping.
            exec(
                &mut tx,
                "INSERT INTO slack_channels(team_id,slack_channel_id,channel_id) VALUES($1,$2,$3)",
                &[&team, &channel.id, &channel_id],
            )
            .await?;
            let members = channel.members.clone();
            channel_users(&mut ctx1, &mut tx, &members).await?;
            let refs: Vec<&SlackMessage> = first_messages.iter().collect();
            resolve_message_users(&mut tx, &mut ctx1, &channel.id, channel.is_private, &refs)
                .await?;
            insert_message(
                &mut tx,
                &mut ctx1,
                &channel.id,
                &channel_id,
                "",
                false,
                &first_messages[0],
            )
            .await?;
            tx.commit().await?;
        }
        let old_name = query(
            &mut db.transaction().await?,
            "SELECT json_build_object('name',user_name)::text FROM users WHERE id=$1",
            &[&placeholder],
        )
        .await?[0]["name"]
            .as_str()
            .unwrap()
            .to_owned();
        let mut ctx2 = make_context(profiles2, fallbacks2);
        {
            let mut tx = db.transaction().await?;
            let refs: Vec<&SlackMessage> = second_messages.iter().collect();
            resolve_message_users(&mut tx, &mut ctx2, &channel.id, channel.is_private, &refs)
                .await?;
            insert_message(
                &mut tx,
                &mut ctx2,
                &channel.id,
                &channel_id,
                "",
                false,
                &second_messages[0],
            )
            .await?;
            tx.commit().await?;
        }
        let current_name = query(
            &mut db.transaction().await?,
            "SELECT json_build_object('name',user_name,'display',display_name)::text FROM users WHERE id=$1",
            &[&placeholder],
        )
        .await?[0]["name"]
            .as_str()
            .unwrap()
            .to_owned();
        anyhow::ensure!(
            current_name == old_name,
            "later ZIP fallback must not change a username referenced in earlier content"
        );
        let display_name = query(
            &mut db.transaction().await?,
            "SELECT json_build_object('display',display_name)::text FROM users WHERE id=$1",
            &[&placeholder],
        )
        .await?[0]["display"]
            .as_str()
            .unwrap()
            .to_owned();
        anyhow::ensure!(
            display_name == "Profile Display",
            "later ZIP profile must take precedence for generic placeholder display name"
        );
        let slack_name = query(
            &mut db.transaction().await?,
            "SELECT json_build_object('name',name)::text FROM slack_users WHERE team_id=$1 AND slack_user_id=$2",
            &[&team, &slack_user],
        )
        .await?[0]["name"]
            .as_str()
            .unwrap()
            .to_owned();
        anyhow::ensure!(
            slack_name == "profile-handle",
            "later ZIP profile must take precedence for generic placeholder Slack name"
        );
        {
            let mut tx = db.transaction().await?;
            exec(&mut tx,"INSERT INTO slack_user_links(team_id,slack_user_id,user_id,access_token_enc) VALUES($1,$2,$3,'dummy')",&[&team, &slack_user, &linked_user]).await?;
            super::super::link::reassign(&mut tx, &team, &slack_user, "target-name", &linked_user)
                .await?;
            tx.commit().await?;
        }
        let content = query(
            &mut db.transaction().await?,
            "SELECT json_build_object('content',content)::text FROM messages WHERE id=$1",
            &[&mention_id],
        )
        .await?[0]["content"]
            .as_str()
            .unwrap()
            .to_owned();
        anyhow::ensure!(
            content.contains(&format!("@{linked_name}")),
            "link must rewrite old placeholder mention: {content}"
        );
        anyhow::ensure!(
            !content.contains(&format!("@{old_name}")),
            "old placeholder mention must not remain: {content}"
        );
        Ok(())
        }
        .await;
        // Clean up only the IDs this test run created (messages and their
        // slack_message_map rows, memberships, the Slack channel mapping, Slack
        // user rows, the Zoo channel, and the three users), on both the success
        // and the failure path. Cleanup errors are reported but never mask the
        // test result.
        let cleanup_result: anyhow::Result<()> = async {
            let mut cleanup_db = db.clone();
            let mut tx = cleanup_db.transaction().await?;
            // Remove message_map rows through their message FK before dropping the
            // Slack channel mapping and its backing Zoo channel.
            exec(
                &mut tx,
                "DELETE FROM messages WHERE channel_id=$1",
                &[&channel_id],
            )
            .await?;
            exec(
                &mut tx,
                "DELETE FROM channel_user WHERE channel_id=$1",
                &[&channel_id],
            )
            .await?;
            exec(
                &mut tx,
                "DELETE FROM slack_channels WHERE team_id=$1 AND slack_channel_id=$2",
                &[&team, &slack_channel],
            )
            .await?;
            exec(&mut tx, "DELETE FROM channels WHERE id=$1", &[&channel_id]).await?;
            exec(
                &mut tx,
                "DELETE FROM slack_users WHERE team_id=$1",
                &[&team],
            )
            .await?;
            exec(
                &mut tx,
                "DELETE FROM users WHERE id IN ($1,$2,$3)",
                &[
                    &linked_user,
                    &placeholder,
                    &super::super::user_id(&team, "U-OTHER"),
                ],
            )
            .await?;
            tx.commit().await?;
            Ok(())
        }
        .await;
        finish_with_cleanup(test_result, cleanup_result)
    }

    #[ignore = "requires an explicitly configured disposable SLACK_IMPORT_TEST_DATABASE_URL"]
    #[tokio::test]
    async fn zip_user_resolution_refreshes_linked_mapping_between_transactions()
    -> anyhow::Result<()> {
        dotenvy::dotenv().ok();
        dotenvy::from_filename("../.env").ok();
        let database_url = std::env::var("SLACK_IMPORT_TEST_DATABASE_URL")?;
        let (guard, driver) = tokio_postgres::connect(&database_url, tokio_postgres::NoTls).await?;
        tokio::spawn(driver);
        let database: String = guard
            .query_one("SELECT current_database()", &[])
            .await?
            .get(0);
        anyhow::ensure!(
            database.contains("test") || database.contains("rereview"),
            "refusing non-test database"
        );
        let mut db = crate::db::init_db(&database_url).await?;
        let team = format!("TLINK{}", uuid::Uuid::new_v4().simple());
        let slack_id = format!("U{}", uuid::Uuid::new_v4().simple());
        let placeholder = super::super::user_id(&team, &slack_id);
        let channel_id = uuid::Uuid::new_v4().to_string();
        let real_user = uuid::Uuid::new_v4().to_string();
        let test_result: anyhow::Result<()> = async {
        let zip = super::super::export::tests::build_zip(
            "",
            &[
                (
                    "users.json",
                    serde_json::json!([{"id":"U-SEED","team_id":team,"name":"seed"}]),
                ),
                (
                    "channels.json",
                    serde_json::json!([{"id":"C-LINK","name":"linked","members":[slack_id]}]),
                ),
                (
                    "linked/2024-01-01.json",
                    serde_json::json!([{"ts":"1704070000.000100","user":slack_id,"username":"link-name","text":"day file"}]),
                ),
            ],
        );
        let zip_path = std::env::temp_dir().join(format!(
            "zoo-slack-link-test-{}.zip",
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::write(&zip_path, &zip)?;
        let mut archive = ExportArchive::open(&zip_path)?;
        let profiles = archive
            .users()?
            .into_iter()
            .map(|user| (user.id.clone(), user))
            .collect();
        let channel = archive.channels()?.into_iter().next().unwrap();
        let entry = archive.day_files(&channel).into_iter().next().unwrap();
        let messages = archive.messages(&entry)?;
        std::fs::remove_file(&zip_path)?;
        let mut ctx = Context {
            team: team.clone(),
            users: HashMap::new(),
            profiles,
            fallback_names: HashMap::new(),
            channel_names: HashMap::new(),
            files: FilePolicy { scope: "test".into(),
                token: false,
                max_size: 0,
                base_url: String::new(),
            },
            app_id: None,
        };
        {
            let mut tx = db.transaction().await?;
            exec(
                &mut tx,
                "INSERT INTO users(id,user_name,display_name) VALUES($1,$2,'Linked user')",
                &[
                    &real_user,
                    &format!("linked_{}", uuid::Uuid::new_v4().simple()),
                ],
            )
            .await?;
            let resolved = channel_users(&mut ctx, &mut tx, &channel.members).await?;
            exec(&mut tx, "INSERT INTO channels(id,channel_name,created_user_id,is_private) VALUES($1,$2,$3,false)", &[&channel_id, &format!("linked_{}", uuid::Uuid::new_v4().simple()), &real_user]).await?;
            exec(
                &mut tx,
                "INSERT INTO channel_user(user_id,channel_id,joined_at) VALUES($1,$2,now())",
                &[&resolved[0].id, &channel_id],
            )
            .await?;
            tx.commit().await?;
        }
        {
            let mut tx = db.transaction().await?;
            exec(&mut tx,"INSERT INTO slack_user_links(user_id,team_id,slack_user_id,access_token_enc) VALUES($1,$2,$3,'dummy')",&[&real_user,&team,&slack_id]).await?;
            super::super::link::reassign(&mut tx, &team, &slack_id, "linked", &real_user).await?;
            tx.commit().await?;
        }
        {
            let mut tx = db.transaction().await?;
            let message_refs: Vec<&SlackMessage> = messages.iter().collect();
            resolve_message_users(
                &mut tx,
                &mut ctx,
                &channel.id,
                channel.is_private,
                &message_refs,
            )
            .await?;
            let resolved = ctx.users.get(&slack_id).unwrap();
            anyhow::ensure!(
                resolved.id == real_user,
                "ZIP user cache returned stale placeholder {} after Slack linking",
                resolved.id
            );
            // Model a day-file transaction that fails after resolving the author. The committed
            // membership must already belong to the linked Zoo account.
            tx.rollback().await?;
        }
        let rows = query(&mut db.transaction().await?, "SELECT json_build_object('ok',true)::text FROM channel_user WHERE user_id=$1 AND channel_id=$2", &[&real_user, &channel_id]).await?;
        anyhow::ensure!(
            rows.len() == 1,
            "linked user's imported channel membership was lost"
        );
        Ok(())
        }
        .await;
        // Clean up only the IDs this test run created (the placeholder, the linked
        // account, the channel and its membership, and the Slack user mapping), on
        // both the success and the failure path. Cleanup errors are reported but
        // never mask the test result.
        let cleanup_result: anyhow::Result<()> = async {
            let mut cleanup_db = db.clone();
            let mut tx = cleanup_db.transaction().await?;
            exec(
                &mut tx,
                "DELETE FROM slack_user_links WHERE user_id=$1",
                &[&real_user],
            )
            .await?;
            exec(
                &mut tx,
                "DELETE FROM channel_user WHERE channel_id=$1",
                &[&channel_id],
            )
            .await?;
            exec(&mut tx, "DELETE FROM channels WHERE id=$1", &[&channel_id]).await?;
            exec(
                &mut tx,
                "DELETE FROM slack_users WHERE team_id=$1",
                &[&team],
            )
            .await?;
            exec(
                &mut tx,
                "DELETE FROM users WHERE id IN ($1,$2)",
                &[&real_user, &placeholder],
            )
            .await?;
            tx.commit().await?;
            Ok(())
        }
        .await;
        finish_with_cleanup(test_result, cleanup_result)
    }

    #[ignore = "requires an explicitly configured disposable SLACK_IMPORT_TEST_DATABASE_URL"]
    #[tokio::test]
    async fn concurrent_channel_imports_create_common_users_in_id_order() -> anyhow::Result<()> {
        dotenvy::dotenv().ok();
        dotenvy::from_filename("../.env").ok();
        let database_url = std::env::var("SLACK_IMPORT_TEST_DATABASE_URL")?;
        let (guard, driver) = tokio_postgres::connect(&database_url, tokio_postgres::NoTls).await?;
        tokio::spawn(driver);
        let database: String = guard
            .query_one("SELECT current_database()", &[])
            .await?
            .get(0);
        anyhow::ensure!(database.contains("test"), "refusing non-test database");
        // 2 接続を同時に持つので、`DB_MAX_POOL_SIZE=1` でも環境の設定で
        // プールが尽きて自分自身で止まらないよう、明示的に 2 以上を渡す。
        let db = crate::db::init_db_with_pool(&database_url, 2).await?;

        let baseline_team = format!("TBASE{}", uuid::Uuid::new_v4().simple());
        let order_team = format!("TORDER{}", uuid::Uuid::new_v4().simple());
        let suffix = uuid::Uuid::new_v4().simple().to_string();
        let slack_ids = [format!("U-A-{suffix}"), format!("U-B-{suffix}")];
        let order_suffix = uuid::Uuid::new_v4()
            .simple()
            .to_string()
            .to_ascii_uppercase();
        let order_slack_ids = [
            format!("UAUTHOR{order_suffix}"),
            format!("UMENTION{order_suffix}"),
            format!("UREACTION{order_suffix}"),
        ];
        let creator = uuid::Uuid::new_v4().to_string();
        let channel_id = uuid::Uuid::new_v4().to_string();
        let result: anyhow::Result<()> = async {

        // Reproduce the pre-fix ZIP path: each transaction creates its first
        // unseen user, then asks for the other's user in the opposite order.
        let barrier = std::sync::Arc::new(tokio::sync::Barrier::new(2));
        let mut baseline = Vec::new();
        for (first, second, actor) in [
            (&slack_ids[0], &slack_ids[1], "left"),
            (&slack_ids[1], &slack_ids[0], "right"),
        ] {
            let mut task_db = db.clone();
            let task_team = baseline_team.clone();
            let first = first.clone();
            let second = second.clone();
            let fallback = format!("{actor}_{}", uuid::Uuid::new_v4().simple());
            let task_barrier = barrier.clone();
            baseline.push(tokio::spawn(async move {
                let mut tx = task_db.transaction().await?;
                toasty::sql::statement("SET LOCAL deadlock_timeout='100ms'")
                    .exec(&mut tx)
                    .await?;
                let mut ctx = Context {
                    team: task_team,
                    users: HashMap::new(),
                    profiles: HashMap::new(),
                    fallback_names: HashMap::new(),
                    channel_names: HashMap::new(),
                    files: FilePolicy { scope: "test".into(),
                        token: false,
                        max_size: 0,
                        base_url: String::new(),
                    },
                    app_id: None,
                };
                ctx.user(&mut tx, &first, Some(&fallback)).await?;
                tokio::time::timeout(Duration::from_secs(5), task_barrier.wait())
                    .await
                    .map_err(|_| {
                        anyhow::anyhow!(
                            "the {actor} importer never reached the barrier; its peer may have failed first"
                        )
                    })?;
                let failure = ctx
                    .user(&mut tx, &second, Some(&fallback))
                    .await
                    .err()
                    .map(|error| format!("{error:?}"));
                let failed = failure.is_some();
                if failed {
                    tx.rollback().await?;
                } else {
                    tx.commit().await?;
                }
                Ok::<Option<String>, anyhow::Error>(failure)
            }));
        }
        let mut failures = Vec::new();
        for task in baseline {
            failures.push(tokio::time::timeout(Duration::from_secs(5), task).await???);
        }
        anyhow::ensure!(
            failures
                .iter()
                .flatten()
                .any(|error| error.contains("deadlock detected")),
            "expected PostgreSQL deadlock_detected (40P01) for the old unordered path: {failures:?}"
        );

        {
            let mut setup_db = db.clone();
            let mut setup = setup_db.transaction().await?;
            toasty::sql::statement("INSERT INTO users(id,user_name,display_name) VALUES($1,$2,$2)")
                .bind(creator.as_str())
                .bind(format!("zip_batch_owner_{}", uuid::Uuid::new_v4().simple()))
                .exec(&mut setup)
                .await?;
            toasty::sql::statement(
                "INSERT INTO channels(id,channel_name,created_user_id,is_private,is_dm) VALUES($1,$2,$3,false,false)",
            )
            .bind(channel_id.as_str())
            .bind(format!("zip_batch_channel_{}", uuid::Uuid::new_v4().simple()))
            .bind(creator.as_str())
            .exec(&mut setup)
            .await?;
            exec(&mut setup, "INSERT INTO slack_channels(team_id,slack_channel_id,channel_id) VALUES($1,'CZIP',$2)", &[&order_team,&channel_id]).await?;
            setup.commit().await?;

            let author = order_slack_ids[0].clone();
            let mention = order_slack_ids[1].clone();
            let reactor = order_slack_ids[2].clone();
            let first_message: SlackMessage = serde_json::from_value(serde_json::json!({
                "ts":"1710000000.000001",
                "user":author,
                "text":format!("hello <@{mention}>"),
                "reactions":[{"name":"thumbsup","users":[reactor]}]
            }))?;
            let author = order_slack_ids[2].clone();
            let mention = order_slack_ids[1].clone();
            let reactor = order_slack_ids[0].clone();
            let second_message: SlackMessage = serde_json::from_value(serde_json::json!({
                "ts":"1710000000.000002",
                "user":author,
                "text":format!("hello <@{mention}>"),
                "reactions":[{"name":"thumbsup","users":[reactor]}]
            }))?;
            let gate = std::sync::Arc::new(tokio::sync::Barrier::new(2));
            let mut tasks = Vec::new();
            for message in [first_message, second_message] {
                let mut task_db = db.clone();
                let task_team = order_team.clone();
                let task_gate = gate.clone();
                let task_channel = channel_id.clone();
                tasks.push(tokio::spawn(async move {
                    let mut tx = task_db.transaction().await?;
                    toasty::sql::statement("SET LOCAL deadlock_timeout='100ms'")
                        .exec(&mut tx)
                        .await?;
                    let mut ctx = Context {
                        team: task_team,
                        users: HashMap::new(),
                        profiles: HashMap::new(),
                        fallback_names: HashMap::new(),
                        channel_names: HashMap::new(),
                        files: FilePolicy { scope: "test".into(),
                            token: false,
                            max_size: 0,
                            base_url: String::new(),
                        },
                        app_id: None,
                    };
                    task_gate.wait().await;
                    let messages = [&message];
                    resolve_message_users(&mut tx, &mut ctx, "CZIP", false, &messages)
                        .await
                        .map_err(|error| {
                            anyhow::anyhow!("resolving ZIP message users: {error:?}")
                        })?;
                    insert_message(
                        &mut tx,
                        &mut ctx,
                        "CZIP",
                        &task_channel,
                        "zip-test",
                        false,
                        &message,
                    )
                    .await
                    .map_err(|error| anyhow::anyhow!("inserting ZIP message: {error:?}"))?;
                    tx.commit()
                        .await
                        .map_err(|error| anyhow::anyhow!("committing ZIP message: {error:?}"))?;
                    Ok::<(), anyhow::Error>(())
                }));
            }
            for task in tasks {
                tokio::time::timeout(Duration::from_secs(5), task).await???;
            }
            let mut verify_db = db.clone();
            let mut verify = verify_db.transaction().await?;
            let counts = query(
                &mut verify,
                "SELECT json_build_object('users',(SELECT count(*) FROM slack_users WHERE team_id=$1),'messages',(SELECT count(*) FROM messages WHERE channel_id=$2),'reactions',(SELECT count(*) FROM message_reactions r JOIN messages m ON m.id=r.message_id WHERE m.channel_id=$2))::text",
                &[&order_team, &channel_id],
            )
            .await?;
            verify.commit().await?;
            anyhow::ensure!(
                counts[0]["users"] == 3,
                "author, mention, and reactor are resolved: {}",
                counts[0]
            );
            anyhow::ensure!(counts[0]["messages"] == 2, "both ZIP messages are imported");
            anyhow::ensure!(counts[0]["reactions"] == 2, "both reactions are imported");
        }
        Ok(())
        }
        .await;

        // Keep the dedicated database clean even when an assertion or a spawned
        // transaction fails. All rows use these test-specific IDs.
        let cleanup_result: anyhow::Result<()> = async {
            let test_users: Vec<String> = slack_ids
                .iter()
                .map(|id| crate::slack::user_id(&baseline_team, id))
                .chain(
                    order_slack_ids
                        .iter()
                        .map(|id| crate::slack::user_id(&order_team, id)),
                )
                .chain(std::iter::once(creator.clone()))
                .collect();
            let mut cleanup_db = db.clone();
            let mut cleanup = cleanup_db.transaction().await?;
            exec(&mut cleanup, "DELETE FROM message_reactions WHERE message_id IN (SELECT id FROM messages WHERE channel_id=$1)", &[&channel_id]).await?;
            exec(&mut cleanup, "DELETE FROM messages WHERE channel_id=$1", &[&channel_id]).await?;
            exec(&mut cleanup, "DELETE FROM channel_read_states WHERE channel_id=$1", &[&channel_id]).await?;
            exec(&mut cleanup, "DELETE FROM channel_user WHERE channel_id=$1", &[&channel_id]).await?;
            exec(&mut cleanup, "DELETE FROM slack_channels WHERE team_id=$1", &[&order_team]).await?;
            exec(&mut cleanup, "DELETE FROM channels WHERE id=$1", &[&channel_id]).await?;
            exec(&mut cleanup, "DELETE FROM slack_message_map WHERE team_id IN ($1,$2)", &[&baseline_team, &order_team]).await?;
            exec(&mut cleanup, "DELETE FROM slack_users WHERE team_id IN ($1,$2)", &[&baseline_team, &order_team]).await?;
            for user in &test_users {
                exec(&mut cleanup, "DELETE FROM users WHERE id=$1", &[user]).await?;
            }
            cleanup.commit().await?;
            Ok(())
        }
        .await;
        finish_with_cleanup(result, cleanup_result)
    }

    #[tokio::test]
    async fn read_limited_stops_at_the_limit() {
        let chunks = |n: usize| {
            futures_util::stream::iter((0..n).map(|_| Ok::<_, std::io::Error>(vec![b'x'; 8])))
        };
        // 上限ちょうどまでは読める
        assert_eq!(
            read_limited(chunks(2), 16).await.unwrap().unwrap().len(),
            16
        );
        assert!(read_limited(chunks(3), 16).await.unwrap().is_none());
        // 上限を超えた時点で止まり、後ろのチャンクは読まない (エラーも見ない)
        let stream = futures_util::stream::iter(vec![
            Ok(vec![b'x'; 32]),
            Err(std::io::Error::other("never read")),
        ]);
        assert!(read_limited(stream, 16).await.unwrap().is_none());
    }

    #[test]
    fn allowed_file_url_compares_as_url() {
        for base in ["https://files.slack.com", "https://files.slack.com/"] {
            assert!(allowed_file_url(
                "https://files.slack.com/files-pri/T1-F1/a.png",
                base
            ));
            assert!(!allowed_file_url(
                "https://files.slack.com.evil.example/files-pri/a.png",
                base
            ));
            assert!(!allowed_file_url(
                "https://evil.example/https://files.slack.com/",
                base
            ));
            assert!(!allowed_file_url(
                "http://files.slack.com/files-pri/a.png",
                base
            ));
            assert!(!allowed_file_url(
                "https://files.slack.com:8443/files-pri/a.png",
                base
            ));
            assert!(!allowed_file_url(
                "https://user@files.slack.com/files-pri/a.png",
                base
            ));
            assert!(!allowed_file_url("not a url", base));
        }
        // パスはディレクトリ単位で比べる (テストのモックなど)
        assert!(allowed_file_url(
            "http://127.0.0.1:9/files/a",
            "http://127.0.0.1:9/files"
        ));
        assert!(!allowed_file_url(
            "http://127.0.0.1:9/files-evil/a",
            "http://127.0.0.1:9/files"
        ));
    }

    #[test]
    fn remove_orphan_zips_keeps_zips_in_use() {
        let dir = std::env::temp_dir().join(format!("zoo-slack-tmp-test-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir(&dir).unwrap();
        let orphan = dir.join(format!("{TEMP_ZIP_PREFIX}orphan{TEMP_ZIP_SUFFIX}"));
        std::fs::write(&orphan, b"left behind").unwrap();
        let other = dir.join("unrelated.zip");
        std::fs::write(&other, b"not ours").unwrap();
        let (in_use, _writer) = TempZip::create(&dir).unwrap();
        // Slack の過去ログを含むので、ほかのユーザーからは読めない
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(&in_use.path)
                .unwrap()
                .permissions()
                .mode();
            assert_eq!(mode & 0o777, 0o600);
        }

        assert_eq!(remove_orphan_zips(&dir).unwrap(), 1);
        assert!(!orphan.exists());
        assert!(in_use.path.exists());
        assert!(other.exists());

        // 使い終わったファイルは破棄時に消える
        let path = in_use.path.clone();
        drop(in_use);
        assert!(!path.exists());
        assert_eq!(remove_orphan_zips(&dir.join("missing")).unwrap(), 0);
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[ignore = "requires an explicitly configured disposable SLACK_IMPORT_TEST_DATABASE_URL"]
    #[tokio::test]
    async fn zip_import_creator_lock_prevents_note_channel_deadlock() -> anyhow::Result<()> {
        dotenvy::dotenv().ok();
        dotenvy::from_filename("../.env").ok();
        let database_url = std::env::var("SLACK_IMPORT_TEST_DATABASE_URL")?;
        let mut config = crate::config::Config::from_env();
        config.database_url = database_url.clone();
        // 2 接続を同時に持つので、`DB_MAX_POOL_SIZE=1` でもプールの枯渇で
        // 自分自身が止まらないよう、明示的に 2 以上を渡す。
        let mut db = crate::db::init_db_with_pool(&config.database_url, 2).await?;
        let creator = uuid::Uuid::new_v4().to_string();
        let existing = uuid::Uuid::new_v4().to_string();
        let created = uuid::Uuid::new_v4().to_string();
        {
            let mut tx = db.transaction().await?;
            toasty::sql::statement("INSERT INTO users(id,user_name,display_name) VALUES($1,$2,$2)")
                .bind(creator.as_str())
                .bind(format!("slack_lock_{}", uuid::Uuid::new_v4().simple()))
                .exec(&mut tx)
                .await?;
            for channel in [&existing, &created] {
                toasty::sql::statement(
                    "INSERT INTO channels(id,channel_name,created_user_id,is_private,is_dm) VALUES($1,$2,$3,false,false)",
                )
                .bind(channel.as_str())
                .bind(format!("slack_lock_{}", uuid::Uuid::new_v4().simple()))
                .bind(creator.as_str())
                .exec(&mut tx)
                .await?;
            }
            toasty::sql::statement(
                "INSERT INTO channel_user(user_id,channel_id,joined_at) VALUES($1,$2,now())",
            )
            .bind(creator.as_str())
            .bind(existing.as_str())
            .exec(&mut tx)
            .await?;
            tx.commit().await?;
        }

        // Match the note write's users SHARE -> channel UPDATE lock order.
        let mut note_db = db.clone();
        let mut note_tx = note_db.transaction().await?;
        toasty::sql::statement("SET LOCAL deadlock_timeout='100ms'")
            .exec(&mut note_tx)
            .await?;
        toasty::sql::query("SELECT id FROM users WHERE id=$1 FOR SHARE")
            .bind(creator.as_str())
            .exec(&mut note_tx)
            .await?;
        // The lock observation below polls from an independent connection
        // (not the app pool) so a pool-bound observer cannot starve while the
        // worker holds its own pool connection waiting on this row.
        let note_pid: i32 = query(
            &mut note_tx,
            "SELECT json_build_object('pid',pg_backend_pid())::text",
            &[],
        )
        .await?[0]["pid"]
            .as_i64()
            .unwrap() as i32;
        let observer = observe_connect(&database_url).await?;

        let import_db = db.clone();
        let import_creator = creator.clone();
        let import_existing = existing.clone();
        let import_created = created.clone();
        let mapping = Mapping {
            count_version: Some(1),
            slack_channel_id: "new-slack-channel".into(),
            action: MappingAction::Create {
                name: "new-channel".into(),
                is_private: None,
                archive: false,
            },
        };
        let (started_tx, started_rx) = tokio::sync::oneshot::channel();
        let worker = tokio::spawn(async move {
            let mut db = import_db;
            let mut tx = db.transaction().await?;
            toasty::sql::statement("SET LOCAL deadlock_timeout='100ms'")
                .exec(&mut tx)
                .await?;
            let _ = started_tx.send(());
            lock_creator_for_channel_creation(&mut tx, &[mapping], &import_creator).await?;
            toasty::sql::statement("UPDATE channels SET imported_from_slack=true WHERE id=$1")
                .bind(import_existing.as_str())
                .exec(&mut tx)
                .await?;
            toasty::sql::statement(
                "INSERT INTO channel_user(user_id,channel_id,joined_at) VALUES($1,$2,now()) ON CONFLICT DO NOTHING",
            )
            .bind(import_creator.as_str())
            .bind(import_created.as_str())
            .exec(&mut tx)
            .await?;
            tx.commit().await?;
            Ok::<_, AppError>(())
        });
        tokio::time::timeout(Duration::from_secs(5), started_rx)
            .await
            .map_err(|_| anyhow::anyhow!("the ZIP importer did not start within 5s"))??;
        let waiting_for_creator = tokio::time::timeout(
            Duration::from_secs(10),
            wait_blocked_on(&observer, note_pid, 200),
        )
        .await??;
        assert!(
            waiting_for_creator,
            "the worker did not wait for the creator row before updating channels; lock waiters: {}",
            dump_lock_waiters(&observer).await
        );
        let test_result: anyhow::Result<()> = async {
            if let Err(err) =
                toasty::sql::query("SELECT id FROM channels WHERE id=$1 FOR UPDATE NOWAIT")
                    .bind(existing.as_str())
                    .exec(&mut note_tx)
                    .await
            {
                let _ = note_tx.rollback().await;
                return Err(err.into());
            }
            note_tx.commit().await?;
            tokio::time::timeout(Duration::from_secs(5), worker).await???;
            Ok(())
        }
        .await;
        let cleanup_result: anyhow::Result<()> = async {
            let mut tx = db.transaction().await?;
            toasty::sql::statement("DELETE FROM channel_user WHERE user_id=$1")
                .bind(creator.as_str())
                .exec(&mut tx)
                .await?;
            for channel in [&existing, &created] {
                toasty::sql::statement("DELETE FROM channels WHERE id=$1")
                    .bind(channel.as_str())
                    .exec(&mut tx)
                    .await?;
            }
            toasty::sql::statement("DELETE FROM users WHERE id=$1")
                .bind(creator.as_str())
                .exec(&mut tx)
                .await?;
            tx.commit().await?;
            Ok(())
        }
        .await;
        finish_with_cleanup(test_result, cleanup_result)
    }

    #[ignore = "requires an explicitly configured disposable SLACK_IMPORT_TEST_DATABASE_URL"]
    #[tokio::test]
    async fn zip_import_locks_members_before_plaintext_channel_check() -> anyhow::Result<()> {
        dotenvy::dotenv().ok();
        dotenvy::from_filename("../.env").ok();
        let database_url = std::env::var("SLACK_IMPORT_TEST_DATABASE_URL")?;
        let mut config = crate::config::Config::from_env();
        config.database_url = database_url.clone();
        // 2 接続を同時に持つので、`DB_MAX_POOL_SIZE=1` でもプールの枯渇で
        // 自分自身が止まらないよう、明示的に 2 以上を渡す。
        let mut db = crate::db::init_db_with_pool(&config.database_url, 2).await?;
        let team = format!("TLOCKP{}", uuid::Uuid::new_v4().simple());
        let slack_member = format!(
            "U{}",
            uuid::Uuid::new_v4()
                .simple()
                .to_string()
                .to_ascii_uppercase()
        );
        let member = super::super::user_id(&team, &slack_member);
        let slack_channel = format!(
            "C{}",
            uuid::Uuid::new_v4()
                .simple()
                .to_string()
                .to_ascii_uppercase()
        );
        let channel = uuid::Uuid::new_v4().to_string();
        // 本体のどの失敗でも後片付けが必ず走るよう、本体を結果ブロックに包む。
        // importer のハンドルだけ外に出し、join 前に本体が失敗したときは止めて
        // から後片付けに入る (裏で動いたまま行削除と競合させない)。
        let mut importer_handle: Option<tokio::task::JoinHandle<Result<(), AppError>>> = None;
        let test_result: anyhow::Result<()> = async {
            {
                let mut tx = db.transaction().await?;
                toasty::sql::statement(
                    "INSERT INTO users(id,user_name,display_name,guest_kind) VALUES($1,$2,$2,'deactivated')",
                )
                .bind(member.as_str())
                .bind(format!("slack_lock_{}", uuid::Uuid::new_v4().simple()))
                .exec(&mut tx)
                .await?;
                toasty::sql::statement(
                    "INSERT INTO slack_users(team_id,slack_user_id,user_id,linked,name,real_name) VALUES($1,$2,$3,false,$2,'')",
                )
                .bind(team.as_str())
                .bind(slack_member.as_str())
                .bind(member.as_str())
                .exec(&mut tx)
                .await?;
                toasty::sql::statement(
                    "INSERT INTO channels(id,channel_name,created_user_id,is_private,is_dm) VALUES($1,$2,$3,true,false)",
                )
                .bind(channel.as_str())
                .bind(format!("slack_lock_{}", uuid::Uuid::new_v4().simple()))
                .bind(member.as_str())
                .exec(&mut tx)
                .await?;
                toasty::sql::statement(
                    "INSERT INTO slack_channels(team_id,slack_channel_id,channel_id) VALUES($1,$2,$3)",
                )
                .bind(team.as_str())
                .bind(slack_channel.as_str())
                .bind(channel.as_str())
                .exec(&mut tx)
                .await?;
                toasty::sql::statement(
                    "INSERT INTO channel_user(user_id,channel_id,joined_at) VALUES($1,$2,now())",
                )
                .bind(member.as_str())
                .bind(channel.as_str())
                .exec(&mut tx)
                .await?;
                exec(&mut tx, "INSERT INTO slack_import_jobs(id,created_by,file_name,file_size,storage_key,team_id,status) VALUES($1||'-src',$2,'test',1,'zip',$1,'ready')", &[&team,&member]).await?;
                exec(&mut tx, "INSERT INTO slack_import_jobs(id,created_by,file_name,file_size,storage_key,team_id,status,source_id,lease_token,lease_until) VALUES($1,$2,'test',1,'zip',$1,'importing',$1||'-src','lease',now()+interval '1 minute')", &[&team,&member]).await?;
                exec(&mut tx, "INSERT INTO slack_import_approvals(job_id,slack_channel_id,action,channel_id,is_private) VALUES($1,$2,'existing',$3,true)", &[&team,&slack_channel,&channel]).await?;
                tx.commit().await?;
            }

            // A note writer takes users SHARE before channels SHARE. The ZIP membership
            // path resolves members with `channel_users` (which locks their users rows)
            // before `ensure_zip_target_allowed` touches the target channel, so the note
            // writer can finish without a users <-> channel deadlock.
            let mut note_db = db.clone();
            let mut note_tx = note_db.transaction().await?;
            toasty::sql::statement("SET LOCAL deadlock_timeout='100ms'")
                .exec(&mut note_tx)
                .await?;
            toasty::sql::query("SELECT id FROM users WHERE id=$1 FOR SHARE")
                .bind(member.as_str())
                .exec(&mut note_tx)
                .await?;
            // The lock observation below polls from an independent connection
            // (not the app pool): the import holds its own pool connection while
            // waiting on this row, and a pool-bound observer could starve.
            let note_pid: i32 = query(
                &mut note_tx,
                "SELECT json_build_object('pid',pg_backend_pid())::text",
                &[],
            )
            .await?[0]["pid"]
                .as_i64()
                .unwrap() as i32;
            let observer = observe_connect(&database_url).await?;

            let import_db = db.clone();
            let import_team = team.clone();
            let import_member = slack_member.clone();
            let import_slack_channel = slack_channel.clone();
            let import_channel = channel.clone();
            let (started_tx, started_rx) = tokio::sync::oneshot::channel();
            importer_handle = Some(tokio::spawn(async move {
                let mut db = import_db;
                let mut tx = db.transaction().await?;
                toasty::sql::statement("SET LOCAL deadlock_timeout='100ms'")
                    .exec(&mut tx)
                    .await?;
                let mut ctx = Context {
                    team: import_team,
                    users: HashMap::new(),
                    profiles: HashMap::new(),
                    fallback_names: HashMap::new(),
                    channel_names: HashMap::new(),
                    files: FilePolicy { scope: "test".into(),
                        token: false,
                        max_size: 0,
                        base_url: String::new(),
                    },
                    app_id: None,
                };
                let _ = started_tx.send(());
                channel_users(&mut ctx, &mut tx, std::slice::from_ref(&import_member)).await?;
                ensure_zip_target_allowed(
                    &mut tx,
                    &ctx.team,
                    &import_slack_channel,
                    &import_channel,
                    true,
                    &ctx.team,
                    "lease",
                )
                .await?;
                tx.commit().await?;
                Ok::<_, AppError>(())
            }));
            tokio::time::timeout(Duration::from_secs(5), started_rx)
            .await
            .map_err(|_| anyhow::anyhow!("the ZIP importer did not start within 5s"))??;
            let waiting_for_member =
                tokio::time::timeout(Duration::from_secs(10), wait_blocked_on(&observer, note_pid, 200))
                    .await??;
            anyhow::ensure!(
                waiting_for_member,
                "ZIP import did not lock members first; lock waiters: {}",
                dump_lock_waiters(&observer).await
            );
            // The import is (correctly) still waiting on the member's users row, so
            // the target channel row must be free. `FOR UPDATE NOWAIT` makes a
            // reversed lock order (the channel row before the member lock) fail
            // immediately with `lock_not_available` instead of deadlocking against
            // the blocked import.
            toasty::sql::query("SELECT 1 FROM channels WHERE id=$1 FOR UPDATE NOWAIT")
                .bind(channel.as_str())
                .exec(&mut note_tx)
                .await?;
            note_tx.commit().await?;
            let mut importer = importer_handle
                .take()
                .ok_or_else(|| anyhow::anyhow!("the ZIP importer handle went missing"))?;
            match tokio::time::timeout(Duration::from_secs(5), &mut importer).await {
                Ok(joined) => joined??,
                Err(_) => {
                    importer.abort();
                    let _ = tokio::time::timeout(Duration::from_secs(5), importer).await;
                    anyhow::bail!(
                        "ZIP import did not finish; the member-before-channel lock order may be inverted"
                    );
                }
            }
            Ok(())
        }
        .await;
        // join を待たずに本体が失敗したときは、残った importer を止めてから後片付けへ。
        if let Some(mut importer) = importer_handle.take() {
            importer.abort();
            let _ = tokio::time::timeout(Duration::from_secs(5), &mut importer).await;
        }
        // 成功・失敗の両経路で必ず後片付けする。後片付けの失敗は本体の結果を
        // 上書きしない (finish_with_cleanup が組み立てる)。
        let cleanup_result: anyhow::Result<()> = async {
            let mut cleanup_db = db.clone();
            let mut tx = cleanup_db.transaction().await?;
            exec(
                &mut tx,
                "DELETE FROM slack_import_jobs WHERE team_id=$1",
                &[&team],
            )
            .await?;
            toasty::sql::statement("DELETE FROM channel_user WHERE user_id=$1")
                .bind(member.as_str())
                .exec(&mut tx)
                .await?;
            toasty::sql::statement("DELETE FROM slack_channels WHERE team_id=$1")
                .bind(team.as_str())
                .exec(&mut tx)
                .await?;
            toasty::sql::statement("DELETE FROM channels WHERE id=$1")
                .bind(channel.as_str())
                .exec(&mut tx)
                .await?;
            toasty::sql::statement("DELETE FROM slack_users WHERE team_id=$1")
                .bind(team.as_str())
                .exec(&mut tx)
                .await?;
            toasty::sql::statement("DELETE FROM users WHERE id=$1")
                .bind(member.as_str())
                .exec(&mut tx)
                .await?;
            tx.commit().await?;
            Ok(())
        }
        .await;
        finish_with_cleanup(test_result, cleanup_result)
    }

    fn slack_user_profile(value: serde_json::Value) -> SlackUser {
        serde_json::from_value(value).unwrap()
    }

    fn stored_placeholder<'a>(
        slack_id: &'a str,
        name: &'a str,
        display_name: &'a str,
        real_name: &'a str,
        avatar_url: &'a str,
        is_bot: bool,
        profile_source: &'a str,
    ) -> StoredPlaceholder<'a> {
        StoredPlaceholder {
            slack_id,
            name,
            display_name,
            real_name,
            avatar_url,
            is_bot,
            profile_source,
        }
    }

    #[test]
    fn sparse_later_profiles_keep_populated_placeholder_values() {
        // A later `users.json` entry that only carries the ID (blank name, real_name,
        // display_name, image_72) must not erase the values an earlier import wrote.
        let sparse = slack_user_profile(serde_json::json!({"id":"U1"}));
        let stored = stored_placeholder(
            "U1",
            "deploybot",
            "Deploy Bot",
            "Deploy Bot Real",
            "https://avatars.example/deploy.png",
            true,
            "profile",
        );
        let merged = merged_placeholder_refresh(&stored, Some(&sparse), None);
        assert_eq!(merged.handle, "deploybot");
        assert_eq!(merged.display, "Deploy Bot");
        assert_eq!(merged.real_name, "Deploy Bot Real");
        assert_eq!(merged.avatar, "https://avatars.example/deploy.png");
        assert!(
            merged.is_bot,
            "a sparse entry must not demote an imported bot"
        );
        assert_eq!(merged.profile_source, "profile");

        // Sparse entries with an explicit empty profile object behave the same.
        let sparse_object = slack_user_profile(serde_json::json!({
            "id":"U1","name":"","real_name":"","profile":{"display_name":"","real_name":"","image_72":""}
        }));
        let merged = merged_placeholder_refresh(&stored, Some(&sparse_object), None);
        assert_eq!(merged.display, "Deploy Bot");
        assert_eq!(merged.handle, "deploybot");
        assert_eq!(merged.real_name, "Deploy Bot Real");
        assert_eq!(merged.avatar, "https://avatars.example/deploy.png");
        assert!(merged.is_bot);
        assert_eq!(merged.profile_source, "profile");

        // Real non-empty profile fields still replace earlier values.
        let renamed = slack_user_profile(serde_json::json!({
            "id":"U1","name":"renamed","real_name":"Renamed Real",
            "profile":{"display_name":"Renamed","image_72":"https://avatars.example/renamed.png"}
        }));
        let merged = merged_placeholder_refresh(&stored, Some(&renamed), None);
        assert_eq!(merged.handle, "renamed");
        assert_eq!(merged.display, "Renamed");
        assert_eq!(merged.real_name, "Renamed Real");
        assert_eq!(merged.avatar, "https://avatars.example/renamed.png");
        assert!(merged.is_bot);
        assert_eq!(merged.profile_source, "profile");
    }

    #[test]
    fn sparse_profiles_keep_fallback_and_generic_values_too() {
        // A fallback-sourced row keeps its values against a sparse profile.
        let sparse = slack_user_profile(serde_json::json!({"id":"U1"}));
        let fallback_row = stored_placeholder(
            "U1",
            "fallback-name",
            "Fallback Name",
            "",
            "",
            false,
            "fallback",
        );
        let merged = merged_placeholder_refresh(&fallback_row, Some(&sparse), None);
        assert_eq!(merged.handle, "fallback-name");
        assert_eq!(merged.display, "Fallback Name");
        assert_eq!(merged.real_name, "");
        assert_eq!(merged.avatar, "");
        assert_eq!(merged.profile_source, "fallback");

        // A generic legacy row upgrades from a fallback name...
        let generic_row = stored_placeholder("U1", "U1", "", "", "", false, "unknown");
        let merged = merged_placeholder_refresh(&generic_row, None, Some("late-name"));
        assert_eq!(merged.handle, "late-name");
        assert_eq!(merged.display, "late-name");
        assert_eq!(merged.profile_source, "fallback");

        // ...but a sparse profile changes nothing on it.
        let merged = merged_placeholder_refresh(&generic_row, Some(&sparse), None);
        assert_eq!(merged.handle, "U1");
        assert_eq!(merged.display, "");
        assert_eq!(merged.profile_source, "unknown");
    }

    #[ignore = "requires an explicitly configured disposable SLACK_IMPORT_TEST_DATABASE_URL"]
    #[tokio::test]
    async fn whitespace_only_real_name_profile_accepts_a_later_username_fallback()
    -> anyhow::Result<()> {
        dotenvy::dotenv().ok();
        dotenvy::from_filename("../.env").ok();
        let database_url = std::env::var("SLACK_IMPORT_TEST_DATABASE_URL")?;
        let (guard, driver) = tokio_postgres::connect(&database_url, tokio_postgres::NoTls).await?;
        tokio::spawn(driver);
        let database: String = guard
            .query_one("SELECT current_database()", &[])
            .await?
            .get(0);
        anyhow::ensure!(
            database.contains("test") || database.contains("rereview"),
            "refusing non-test database `{database}`"
        );
        let mut db = crate::db::init_db(&database_url).await?;
        let team = format!("TWS{}", uuid::Uuid::new_v4().simple());
        let slack_id = format!(
            "U{}",
            uuid::Uuid::new_v4()
                .simple()
                .to_string()
                .to_ascii_uppercase()
        );
        let placeholder_id = super::super::user_id(&team, &slack_id);
        let spaced = slack_user_profile(serde_json::json!({
            "id": slack_id,
            "real_name": " ",
        }));
        let result = async {
            {
                let mut tx = db.transaction().await?;
                ensure_user(&mut tx, &team, &slack_id, Some(&spaced), None).await?;
                tx.commit().await?;
            }
            let stored = query(
                &mut db.transaction().await?,
                "SELECT json_build_object('real_name',s.real_name,'display_name',u.display_name)::text \
                 FROM slack_users s JOIN users u ON u.id=s.user_id \
                 WHERE s.team_id=$1 AND s.slack_user_id=$2",
                &[&team, &slack_id],
            )
            .await?;
            anyhow::ensure!(
                stored.len() == 1 && stored[0]["real_name"] == "",
                "whitespace-only real_name must be stored as empty: {stored:?}"
            );
            {
                let mut tx = db.transaction().await?;
                ensure_user(&mut tx, &team, &slack_id, None, Some("alice")).await?;
                tx.commit().await?;
            }
            let updated = query(
                &mut db.transaction().await?,
                "SELECT json_build_object('display_name',u.display_name,'name',s.name,'profile_source',s.profile_source)::text \
                 FROM slack_users s JOIN users u ON u.id=s.user_id \
                 WHERE s.team_id=$1 AND s.slack_user_id=$2",
                &[&team, &slack_id],
            )
            .await?;
            anyhow::ensure!(
                updated.len() == 1
                    && updated[0]["display_name"] == "alice"
                    && updated[0]["name"] == "alice"
                    && updated[0]["profile_source"] == "fallback",
                "a public username fallback must populate a placeholder whose real_name was only whitespace: {updated:?}"
            );
            // Recreate a pre-normalization row with a meaningful Zoo display name.
            let mut legacy = db.transaction().await?;
            exec(
                &mut legacy,
                "UPDATE slack_users SET name=$2, real_name=' ', profile_source='unknown' WHERE team_id=$1 AND slack_user_id=$2",
                &[&team, &slack_id],
            )
            .await?;
            exec(
                &mut legacy,
                "UPDATE users SET display_name='Alice Ops' WHERE id=$1",
                &[&placeholder_id],
            )
            .await?;
            ensure_user(&mut legacy, &team, &slack_id, None, Some("zip-author")).await?;
            let legacy_rows = query(
                &mut legacy,
                "SELECT json_build_object('display_name',display_name)::text FROM users WHERE id=$1",
                &[&placeholder_id],
            )
            .await?;
            anyhow::ensure!(
                legacy_rows[0]["display_name"] == "Alice Ops",
                "a fallback must preserve a meaningful legacy display name: {legacy_rows:?}"
            );
            exec(
                &mut legacy,
                "UPDATE users SET display_name=$2 WHERE id=$1",
                &[&placeholder_id, &slack_id],
            )
            .await?;
            ensure_user(&mut legacy, &team, &slack_id, None, Some("zip-author")).await?;
            let legacy_rows = query(
                &mut legacy,
                "SELECT json_build_object('display_name',display_name)::text FROM users WHERE id=$1",
                &[&placeholder_id],
            )
            .await?;
            anyhow::ensure!(
                legacy_rows[0]["display_name"] == "zip-author",
                "a fallback must replace the Slack ID on a generic legacy row: {legacy_rows:?}"
            );
            legacy.rollback().await?;
            Ok(())
        }
        .await;
        let cleanup_result = async {
            let mut cleanup = db.transaction().await?;
            exec(
                &mut cleanup,
                "DELETE FROM users WHERE id=$1",
                &[&placeholder_id],
            )
            .await?;
            cleanup.commit().await?;
            Ok(())
        }
        .await;
        finish_with_cleanup(result, cleanup_result)
    }

    #[test]
    fn sparse_profiles_do_not_enable_fallback_overwrites_of_profile_rows() {
        // `profile.is_some()` alone must not let a sparse entry carry a message
        // fallback into a `"profile"`-sourced row (#6043): neither the merge nor
        // the source downgrade may happen.
        let sparse = slack_user_profile(serde_json::json!({"id":"U1"}));
        let profile_row = stored_placeholder(
            "U1",
            "profile-handle",
            "Profile Display",
            "Profile Real",
            "https://avatars.example/profile.png",
            false,
            "profile",
        );
        let merged =
            merged_placeholder_refresh(&profile_row, Some(&sparse), Some("leaked-fallback"));
        assert_eq!(merged.handle, "profile-handle");
        assert_eq!(merged.display, "Profile Display");
        assert_eq!(merged.real_name, "Profile Real");
        assert_eq!(merged.avatar, "https://avatars.example/profile.png");
        assert_eq!(merged.profile_source, "profile");

        // A bot-only entry (every name blank) propagates its bot flag, while
        // preserving the `"profile"`-sourced row's identity fields and source.
        let bot_only = slack_user_profile(serde_json::json!({"id":"U1","is_bot":true}));
        let merged =
            merged_placeholder_refresh(&profile_row, Some(&bot_only), Some("bot-fallback"));
        assert!(
            merged.is_bot,
            "a later bot profile must still set the bot flag"
        );
        assert_eq!(merged.handle, "profile-handle");
        assert_eq!(merged.display, "Profile Display");
        assert_eq!(merged.real_name, "Profile Real");
        assert_eq!(merged.avatar, "https://avatars.example/profile.png");
        assert_eq!(merged.profile_source, "profile");

        // An avatar-only entry updates the avatar URL without letting a message
        // fallback overwrite the `"profile"`-sourced row's handle or display name.
        let avatar_only = slack_user_profile(serde_json::json!({
            "id":"U1",
            "profile":{"image_72":"https://avatars.example/new-avatar.png"}
        }));
        let merged =
            merged_placeholder_refresh(&profile_row, Some(&avatar_only), Some("avatar-fallback"));
        assert_eq!(merged.handle, "profile-handle");
        assert_eq!(merged.display, "Profile Display");
        assert_eq!(merged.real_name, "Profile Real");
        assert_eq!(merged.avatar, "https://avatars.example/new-avatar.png");
        assert_eq!(merged.profile_source, "profile");

        // A real profile still replaces the fallback as before.
        let renamed = slack_user_profile(serde_json::json!({
            "id":"U1","name":"renamed","real_name":"Renamed Real",
            "profile":{"display_name":"Renamed","image_72":"https://avatars.example/renamed.png"}
        }));
        let merged =
            merged_placeholder_refresh(&profile_row, Some(&renamed), Some("leaked-fallback"));
        assert_eq!(merged.handle, "renamed");
        assert_eq!(merged.display, "Renamed");
        assert_eq!(merged.real_name, "Renamed Real");
        assert_eq!(merged.avatar, "https://avatars.example/renamed.png");
        assert_eq!(merged.profile_source, "profile");
    }

    #[test]
    fn profile_rows_keep_the_handle_when_only_the_display_name_changes() {
        // CodeRabbit #10: a profile refresh that only carries `profile.display_name`
        // must update the display name without letting the message fallback
        // (`username`) replace the stored handle.
        let stored = stored_placeholder("U1", "alice", "Alice", "Alice Real", "", false, "profile");
        let renamed = slack_user_profile(serde_json::json!({
            "id":"U1","name":"","real_name":"","profile":{"display_name":"Alice Ops"}
        }));
        let merged = merged_placeholder_refresh(&stored, Some(&renamed), Some("deploybot"));
        assert_eq!(merged.handle, "alice");
        assert_eq!(merged.display, "Alice Ops");
        assert_eq!(merged.real_name, "Alice Real");
        assert_eq!(merged.profile_source, "profile");
    }

    #[test]
    fn initial_profile_source_records_what_supplied_the_name() {
        // A profile with real name/display/avatar data is the source (#6047).
        let full = slack_user_profile(serde_json::json!({
            "id":"U1","name":"handle","real_name":"Real","profile":{"display_name":"Display"}
        }));
        assert_eq!(initial_profile_source(Some(&full), None), "profile");
        assert_eq!(
            initial_profile_source(Some(&full), Some("fallback")),
            "profile"
        );

        // A sparse entry supplied nothing: without a fallback the row is
        // `unknown`, with one it is `fallback` — never `profile`.
        let sparse = slack_user_profile(serde_json::json!({"id":"U1"}));
        assert_eq!(initial_profile_source(Some(&sparse), None), "unknown");
        assert_eq!(
            initial_profile_source(Some(&sparse), Some("fallback")),
            "fallback"
        );

        // A bot flag with all names blank did not supply the name either.
        let bot_only = slack_user_profile(serde_json::json!({"id":"U1","is_bot":true}));
        assert_eq!(initial_profile_source(Some(&bot_only), None), "unknown");
        assert_eq!(
            initial_profile_source(Some(&bot_only), Some("fallback")),
            "fallback"
        );

        // An avatar alone is saved, but it did not supply the name: the row
        // keeps the fallback (or the Slack ID) and a later public `username`
        // may still populate the name.
        let avatar_only = slack_user_profile(serde_json::json!({
            "id":"U1","profile":{"image_72":"https://avatars.example/u1.png"}
        }));
        assert_eq!(initial_profile_source(Some(&avatar_only), None), "unknown");
        assert_eq!(
            initial_profile_source(Some(&avatar_only), Some("fallback")),
            "fallback"
        );

        assert_eq!(initial_profile_source(None, None), "unknown");
        assert_eq!(initial_profile_source(None, Some("fallback")), "fallback");
    }

    #[test]
    fn avatar_only_and_public_username_refreshes_preserve_both_name_and_avatar() {
        let avatar_only = slack_user_profile(serde_json::json!({
            "id":"U1","profile":{"image_72":"https://avatars.example/u1.png"}
        }));
        let avatar = "https://avatars.example/u1.png";
        let public_name = "public-username";

        // Order 1: avatar-only first import. The name stays the Slack ID and
        // the source is not `"profile"`, so a later public `username` fills the
        // name while the avatar is kept.
        let source = initial_profile_source(Some(&avatar_only), None);
        assert_eq!(source, "unknown");
        let first = stored_placeholder("U1", "U1", "U1", "", avatar, false, source);
        let merged = merged_placeholder_refresh(&first, None, Some(public_name));
        assert_eq!(merged.handle, public_name);
        assert_eq!(merged.display, public_name);
        assert_eq!(merged.avatar, avatar);
        assert_eq!(merged.profile_source, "fallback");

        // Order 2: public `username` first, then the avatar-only entry. The
        // name survives and the avatar is added without promoting the source.
        let source = initial_profile_source(None, Some(public_name));
        assert_eq!(source, "fallback");
        let first = stored_placeholder("U1", public_name, public_name, "", "", false, source);
        let merged = merged_placeholder_refresh(&first, Some(&avatar_only), None);
        assert_eq!(merged.handle, public_name);
        assert_eq!(merged.display, public_name);
        assert_eq!(merged.avatar, avatar);
        assert_eq!(merged.profile_source, "fallback");
    }

    #[test]
    fn bot_flag_is_sticky_but_b_prefix_always_wins() {
        let bot_profile = slack_user_profile(serde_json::json!({"id":"U1","is_bot":true}));
        let human_row = stored_placeholder("U1", "alice", "Alice", "Alice", "", false, "profile");
        let merged = merged_placeholder_refresh(&human_row, Some(&bot_profile), None);
        assert!(merged.is_bot, "a later bot profile must set the bot flag");

        let b_row = stored_placeholder("B1", "b1", "B1", "", "", false, "unknown");
        let merged = merged_placeholder_refresh(&b_row, None, None);
        assert!(merged.is_bot, "B-prefixed Slack IDs are always bots");
    }

    #[test]
    fn archive_fallback_names_come_only_from_public_channels() -> anyhow::Result<()> {
        let zip = super::super::export::tests::build_zip(
            "",
            &[
                (
                    "users.json",
                    serde_json::json!([{"id":"U-SEED","team_id":"T1","name":"seed"}]),
                ),
                (
                    "channels.json",
                    serde_json::json!([{"id":"COPEN","name":"open","members":["U-SEED"]}]),
                ),
                (
                    "groups.json",
                    serde_json::json!([{"id":"GSECRET","name":"secret","members":["U-SEED"]}]),
                ),
                (
                    "open/2024-01-01.json",
                    serde_json::json!([
                        {"ts":"1704070000.000100","user":"UPUB","username":"Public Bot","text":"hi"}
                    ]),
                ),
                (
                    "secret/2024-01-01.json",
                    serde_json::json!([
                        {"ts":"1704070000.000100","user":"UPRIV","username":"Secret Bot","text":"psst"}
                    ]),
                ),
            ],
        );
        let mut archive = ExportArchive::new(Cursor::new(zip))?;
        let channels = archive.channels()?;
        let secret = channels
            .iter()
            .find(|channel| channel.is_private)
            .ok_or_else(|| anyhow::anyhow!("the archive has no private channel"))?;
        let open = channels
            .iter()
            .find(|channel| !channel.is_private)
            .ok_or_else(|| anyhow::anyhow!("the archive has no public channel"))?;
        let fallbacks = collect_archive_fallback_names(
            &mut archive,
            &[secret.clone(), open.clone()],
            "T1",
            None,
        )?;
        assert_eq!(
            fallbacks.get("UPUB").map(String::as_str),
            Some("Public Bot"),
            "public-channel fallbacks keep working: {fallbacks:?}"
        );
        anyhow::ensure!(
            !fallbacks.contains_key("UPRIV"),
            "a private-channel fallback leaked into the workspace-wide map: {fallbacks:?}"
        );
        Ok(())
    }

    #[ignore = "requires an explicitly configured disposable SLACK_IMPORT_TEST_DATABASE_URL"]
    #[tokio::test]
    async fn sparse_later_zip_profiles_do_not_blank_placeholders() -> anyhow::Result<()> {
        dotenvy::dotenv().ok();
        dotenvy::from_filename("../.env").ok();
        let database_url = std::env::var("SLACK_IMPORT_TEST_DATABASE_URL")?;
        let (guard, driver) = tokio_postgres::connect(&database_url, tokio_postgres::NoTls).await?;
        tokio::spawn(driver);
        let database: String = guard
            .query_one("SELECT current_database()", &[])
            .await?
            .get(0);
        anyhow::ensure!(
            database.contains("test") || database.contains("rereview"),
            "refusing non-test database `{database}`"
        );
        let mut db = crate::db::init_db(&database_url).await?;
        let team = format!("TSPARSE{}", uuid::Uuid::new_v4().simple());
        let slack_id = format!(
            "U{}",
            uuid::Uuid::new_v4()
                .simple()
                .to_string()
                .to_ascii_uppercase()
        );
        let user_id = super::super::user_id(&team, &slack_id);
        let test_result: anyhow::Result<()> = async {
            let full = slack_user_profile(serde_json::json!({
                "id": slack_id, "name":"deploybot", "real_name":"Deploy Bot Real", "is_bot": true,
                "profile": {"display_name":"Deploy Bot","image_72":"https://avatars.example/deploy.png"}
            }));
            let mut ctx = Context {
                team: team.clone(),
                users: HashMap::new(),
                profiles: HashMap::from([(slack_id.clone(), full)]),
                fallback_names: HashMap::new(),
                channel_names: HashMap::new(),
                files: FilePolicy { scope: "test".into(),
                    token: false,
                    max_size: 0,
                    base_url: String::new(),
                },
                app_id: None,
            };
            {
                let mut tx = db.transaction().await?;
                ctx.user(&mut tx, &slack_id, None).await?;
                tx.commit().await?;
            }
            let stored = query(
                &mut db.transaction().await?,
                "SELECT json_build_object('display',u.display_name,'avatar',u.avatar_url,'bot',u.is_bot,'name',s.name,'real',s.real_name,'source',s.profile_source)::text \
                 FROM users u JOIN slack_users s ON s.user_id=u.id WHERE u.id=$1",
                &[&user_id],
            )
            .await?;
            anyhow::ensure!(
                stored[0]["display"] == "Deploy Bot"
                    && stored[0]["avatar"] == "https://avatars.example/deploy.png"
                    && stored[0]["bot"] == true
                    && stored[0]["name"] == "deploybot"
                    && stored[0]["real"] == "Deploy Bot Real"
                    && stored[0]["source"] == "profile",
                "the first full profile must populate the placeholder: {}",
                stored[0]
            );

            // A second ZIP whose users.json entry is sparse (only the ID): the
            // placeholder must keep every populated field.
            let sparse = slack_user_profile(serde_json::json!({"id": slack_id}));
            ctx = Context {
                team: team.clone(),
                users: HashMap::new(),
                profiles: HashMap::from([(slack_id.clone(), sparse)]),
                fallback_names: HashMap::new(),
                channel_names: HashMap::new(),
                files: FilePolicy { scope: "test".into(),
                    token: false,
                    max_size: 0,
                    base_url: String::new(),
                },
                app_id: None,
            };
            {
                let mut tx = db.transaction().await?;
                ctx.user(&mut tx, &slack_id, None).await?;
                tx.commit().await?;
            }
            let after_sparse = query(
                &mut db.transaction().await?,
                "SELECT json_build_object('display',u.display_name,'avatar',u.avatar_url,'bot',u.is_bot,'name',s.name,'real',s.real_name,'source',s.profile_source)::text \
                 FROM users u JOIN slack_users s ON s.user_id=u.id WHERE u.id=$1",
                &[&user_id],
            )
            .await?;
            anyhow::ensure!(
                after_sparse[0] == stored[0],
                "a sparse users.json re-import must not change populated fields: before={}, after={}",
                stored[0],
                after_sparse[0]
            );

            // A third ZIP with real values still replaces the earlier data.
            let renamed = slack_user_profile(serde_json::json!({
                "id": slack_id, "name":"renamed", "real_name":"Renamed Real", "is_bot": true,
                "profile": {"display_name":"Renamed","image_72":"https://avatars.example/renamed.png"}
            }));
            ctx = Context {
                team: team.clone(),
                users: HashMap::new(),
                profiles: HashMap::from([(slack_id.clone(), renamed)]),
                fallback_names: HashMap::new(),
                channel_names: HashMap::new(),
                files: FilePolicy { scope: "test".into(),
                    token: false,
                    max_size: 0,
                    base_url: String::new(),
                },
                app_id: None,
            };
            {
                let mut tx = db.transaction().await?;
                ctx.user(&mut tx, &slack_id, None).await?;
                tx.commit().await?;
            }
            let after_rename = query(
                &mut db.transaction().await?,
                "SELECT json_build_object('display',u.display_name,'avatar',u.avatar_url,'bot',u.is_bot,'name',s.name,'real',s.real_name,'source',s.profile_source)::text \
                 FROM users u JOIN slack_users s ON s.user_id=u.id WHERE u.id=$1",
                &[&user_id],
            )
            .await?;
            anyhow::ensure!(
                after_rename[0]["display"] == "Renamed"
                    && after_rename[0]["avatar"] == "https://avatars.example/renamed.png"
                    && after_rename[0]["name"] == "renamed"
                    && after_rename[0]["real"] == "Renamed Real",
                "a real later profile must replace earlier values: {}",
                after_rename[0]
            );
            Ok(())
        }
        .await;
        let cleanup_result: anyhow::Result<()> = async {
            let mut cleanup_db = db.clone();
            let mut tx = cleanup_db.transaction().await?;
            exec(
                &mut tx,
                "DELETE FROM slack_users WHERE team_id=$1",
                &[&team],
            )
            .await?;
            exec(&mut tx, "DELETE FROM users WHERE id=$1", &[&user_id]).await?;
            tx.commit().await?;
            Ok(())
        }
        .await;
        finish_with_cleanup(test_result, cleanup_result)
    }

    #[ignore = "requires an explicitly configured disposable SLACK_IMPORT_TEST_DATABASE_URL"]
    #[tokio::test]
    async fn sparse_profile_with_fallback_cannot_downgrade_a_profile_placeholder()
    -> anyhow::Result<()> {
        dotenvy::dotenv().ok();
        dotenvy::from_filename("../.env").ok();
        let database_url = std::env::var("SLACK_IMPORT_TEST_DATABASE_URL")?;
        let (guard, driver) = tokio_postgres::connect(&database_url, tokio_postgres::NoTls).await?;
        tokio::spawn(driver);
        let database: String = guard
            .query_one("SELECT current_database()", &[])
            .await?
            .get(0);
        anyhow::ensure!(
            database.contains("test") || database.contains("rereview"),
            "refusing non-test database `{database}`"
        );
        let mut db = crate::db::init_db(&database_url).await?;
        let team = format!("TDOWNGRADE{}", uuid::Uuid::new_v4().simple());
        let slack_id = format!(
            "U{}",
            uuid::Uuid::new_v4()
                .simple()
                .to_string()
                .to_ascii_uppercase()
        );
        let user_id = super::super::user_id(&team, &slack_id);
        let test_result: anyhow::Result<()> = async {
            // 1. Create the placeholder from a real profile (source: "profile").
            let full = slack_user_profile(serde_json::json!({
                "id": slack_id, "name": "profile-handle", "real_name": "Profile Real",
                "profile": {"display_name": "Profile Display", "image_72": "https://avatars.example/profile.png"}
            }));
            let mut ctx = Context {
                team: team.clone(),
                users: HashMap::new(),
                profiles: HashMap::from([(slack_id.clone(), full)]),
                fallback_names: HashMap::new(),
                channel_names: HashMap::new(),
                files: FilePolicy { scope: "test".into(),
                    token: false,
                    max_size: 0,
                    base_url: String::new(),
                },
                app_id: None,
            };
            {
                let mut tx = db.transaction().await?;
                ctx.user(&mut tx, &slack_id, None).await?;
                tx.commit().await?;
            }
            let stored = query(
                &mut db.transaction().await?,
                "SELECT json_build_object('display',u.display_name,'name',s.name,'real',s.real_name,'source',s.profile_source)::text \
                 FROM users u JOIN slack_users s ON s.user_id=u.id WHERE u.id=$1",
                &[&user_id],
            )
            .await?;
            anyhow::ensure!(
                stored[0]["display"] == "Profile Display"
                    && stored[0]["name"] == "profile-handle"
                    && stored[0]["real"] == "Profile Real"
                    && stored[0]["source"] == "profile",
                "the first full profile must populate the placeholder: {}",
                stored[0]
            );

            // 2. Re-import with a sparse entry plus a message fallback name
            //    (#6043): the sparse entry must not let the fallback overwrite
            //    the stored profile values or downgrade the source.
            let sparse = slack_user_profile(serde_json::json!({"id": slack_id}));
            let mut ctx = Context {
                team: team.clone(),
                users: HashMap::new(),
                profiles: HashMap::from([(slack_id.clone(), sparse)]),
                fallback_names: HashMap::new(),
                channel_names: HashMap::new(),
                files: FilePolicy { scope: "test".into(),
                    token: false,
                    max_size: 0,
                    base_url: String::new(),
                },
                app_id: None,
            };
            {
                let mut tx = db.transaction().await?;
                ctx.user(&mut tx, &slack_id, Some("leaked-fallback")).await?;
                tx.commit().await?;
            }
            let after = query(
                &mut db.transaction().await?,
                "SELECT json_build_object('display',u.display_name,'name',s.name,'real',s.real_name,'source',s.profile_source)::text \
                 FROM users u JOIN slack_users s ON s.user_id=u.id WHERE u.id=$1",
                &[&user_id],
            )
            .await?;
            anyhow::ensure!(
                after[0] == stored[0],
                "a sparse entry must not carry a message fallback into a profile-sourced row: before={}, after={}",
                stored[0],
                after[0]
            );
            Ok(())
        }
        .await;
        let cleanup_result: anyhow::Result<()> = async {
            let mut cleanup_db = db.clone();
            let mut tx = cleanup_db.transaction().await?;
            exec(
                &mut tx,
                "DELETE FROM slack_users WHERE team_id=$1",
                &[&team],
            )
            .await?;
            exec(&mut tx, "DELETE FROM users WHERE id=$1", &[&user_id]).await?;
            tx.commit().await?;
            Ok(())
        }
        .await;
        finish_with_cleanup(test_result, cleanup_result)
    }

    #[ignore = "requires an explicitly configured disposable SLACK_IMPORT_TEST_DATABASE_URL"]
    #[tokio::test]
    async fn initial_creation_with_an_empty_profile_records_unknown_or_fallback()
    -> anyhow::Result<()> {
        dotenvy::dotenv().ok();
        dotenvy::from_filename("../.env").ok();
        let database_url = std::env::var("SLACK_IMPORT_TEST_DATABASE_URL")?;
        let (guard, driver) = tokio_postgres::connect(&database_url, tokio_postgres::NoTls).await?;
        tokio::spawn(driver);
        let database: String = guard
            .query_one("SELECT current_database()", &[])
            .await?
            .get(0);
        anyhow::ensure!(
            database.contains("test") || database.contains("rereview"),
            "refusing non-test database `{database}`"
        );
        let mut db = crate::db::init_db(&database_url).await?;
        let team = format!("TEMPTY{}", uuid::Uuid::new_v4().simple());
        let suffix = uuid::Uuid::new_v4()
            .simple()
            .to_string()
            .to_ascii_uppercase();
        let empty_id = format!("UEMPTY{suffix}");
        let bot_id = format!("UBOT{suffix}");
        let empty_user = super::super::user_id(&team, &empty_id);
        let bot_user = super::super::user_id(&team, &bot_id);
        let test_result: anyhow::Result<()> = async {
            // #6047: a profile with only an id supplied no name, so the initial
            // row records "unknown", not "profile".
            let empty = slack_user_profile(serde_json::json!({"id": empty_id}));
            // A bot flag without any name is not identity data either.
            let bot_only = slack_user_profile(serde_json::json!({"id": bot_id, "is_bot": true}));
            let mut ctx = Context {
                team: team.clone(),
                users: HashMap::new(),
                profiles: HashMap::from([(empty_id.clone(), empty), (bot_id.clone(), bot_only)]),
                fallback_names: HashMap::new(),
                channel_names: HashMap::new(),
                files: FilePolicy { scope: "test".into(),
                    token: false,
                    max_size: 0,
                    base_url: String::new(),
                },
                app_id: None,
            };
            {
                let mut tx = db.transaction().await?;
                ctx.user(&mut tx, &empty_id, None).await?;
                ctx.user(&mut tx, &bot_id, Some("bot-fallback")).await?;
                tx.commit().await?;
            }
            let rows = query(
                &mut db.transaction().await?,
                "SELECT json_build_object('slack',s.slack_user_id,'source',s.profile_source,'name',s.name,'display',u.display_name,'bot',u.is_bot)::text \
                 FROM slack_users s JOIN users u ON u.id=s.user_id WHERE s.team_id=$1",
                &[&team],
            )
            .await?;
            let by_slack = |rows: &[serde_json::Value], slack: &str| {
                rows.iter()
                    .find(|row| row["slack"] == slack)
                    .cloned()
                    .unwrap_or_default()
            };
            let empty_row = by_slack(&rows, &empty_id);
            anyhow::ensure!(
                empty_row["source"] == "unknown"
                    && empty_row["name"] == empty_id
                    && empty_row["display"] == empty_id,
                "an empty profile must record `unknown` with the Slack id as the name: {empty_row:?}"
            );
            let bot_row = by_slack(&rows, &bot_id);
            anyhow::ensure!(
                bot_row["source"] == "fallback"
                    && bot_row["name"] == "bot-fallback"
                    && bot_row["display"] == "bot-fallback"
                    && bot_row["bot"] == true,
                "a bot flag without names must not claim `profile`; the fallback supplied the name: {bot_row:?}"
            );
            Ok(())
        }
        .await;
        let cleanup_result: anyhow::Result<()> = async {
            let mut cleanup_db = db.clone();
            let mut tx = cleanup_db.transaction().await?;
            exec(
                &mut tx,
                "DELETE FROM slack_users WHERE team_id=$1",
                &[&team],
            )
            .await?;
            exec(
                &mut tx,
                "DELETE FROM users WHERE id IN ($1,$2)",
                &[&empty_user, &bot_user],
            )
            .await?;
            tx.commit().await?;
            Ok(())
        }
        .await;
        finish_with_cleanup(test_result, cleanup_result)
    }

    #[ignore = "requires an explicitly configured disposable SLACK_IMPORT_TEST_DATABASE_URL"]
    #[tokio::test]
    async fn private_channel_fallback_names_never_reach_public_placeholders() -> anyhow::Result<()>
    {
        dotenvy::dotenv().ok();
        dotenvy::from_filename("../.env").ok();
        let database_url = std::env::var("SLACK_IMPORT_TEST_DATABASE_URL")?;
        let (guard, driver) = tokio_postgres::connect(&database_url, tokio_postgres::NoTls).await?;
        tokio::spawn(driver);
        let database: String = guard
            .query_one("SELECT current_database()", &[])
            .await?
            .get(0);
        anyhow::ensure!(
            database.contains("test") || database.contains("rereview"),
            "refusing non-test database `{database}`"
        );
        let mut db = crate::db::init_db(&database_url).await?;
        let team = format!("TPRIV{}", uuid::Uuid::new_v4().simple());
        let secret_channel = uuid::Uuid::new_v4().to_string();
        let open_channel = uuid::Uuid::new_v4().to_string();
        let owner = uuid::Uuid::new_v4().to_string();
        let upriv = super::super::user_id(&team, "UPRIV");
        let upub = super::super::user_id(&team, "UPUB");
        let useed = super::super::user_id(&team, "U-SEED");
        let test_result: anyhow::Result<()> = async {
            let zip = super::super::export::tests::build_zip(
                "",
                &[
                    (
                        "users.json",
                        // UPRIV and UPUB have no users.json profile: their only
                        // name candidates are the per-message fallbacks below.
                        serde_json::json!([{"id":"U-SEED","team_id":team,"name":"seed"}]),
                    ),
                    (
                        "channels.json",
                        serde_json::json!([{"id":"COPEN","name":"open","members":["U-SEED","UPUB","UPRIV"]}]),
                    ),
                    (
                        "groups.json",
                        serde_json::json!([{"id":"GSECRET","name":"secret","members":["U-SEED","UPRIV"]}]),
                    ),
                    (
                        "secret/2024-01-01.json",
                        serde_json::json!([
                            {"ts":"1704070000.000100","user":"UPRIV","username":"Secret Bot","text":"classified"}
                        ]),
                    ),
                    (
                        "open/2024-01-01.json",
                        serde_json::json!([
                            {"ts":"1704070000.000100","user":"UPUB","username":"Public Bot","text":"hello"},
                            {"ts":"1704070000.000200","user":"U-SEED","text":"ping <@UPRIV>"}
                        ]),
                    ),
                ],
            );
            let mut archive = ExportArchive::new(Cursor::new(zip))?;
            let profiles = archive
                .users()?
                .into_iter()
                .map(|user| (user.id.clone(), user))
                .collect();
            let channels = archive.channels()?;
            let secret = channels
                .iter()
                .find(|channel| channel.is_private)
                .ok_or_else(|| anyhow::anyhow!("the archive has no private channel"))?
                .clone();
            let open = channels
                .iter()
                .find(|channel| !channel.is_private)
                .ok_or_else(|| anyhow::anyhow!("the archive has no public channel"))?
                .clone();
            let fallbacks =
                collect_archive_fallback_names(&mut archive, &channels, &team, None)?;
            anyhow::ensure!(
                fallbacks.get("UPUB").map(String::as_str) == Some("Public Bot")
                    && !fallbacks.contains_key("UPRIV"),
                "the workspace-wide fallback map must keep public names only: {fallbacks:?}"
            );
            let secret_day = archive
                .day_files(&secret)
                .into_iter()
                .next()
                .ok_or_else(|| anyhow::anyhow!("the private channel has no day file"))?;
            let secret_messages = archive.messages(&secret_day)?;
            let open_day = archive
                .day_files(&open)
                .into_iter()
                .next()
                .ok_or_else(|| anyhow::anyhow!("the public channel has no day file"))?;
            let open_messages = archive.messages(&open_day)?;
            let mut ctx = Context {
                team: team.clone(),
                users: HashMap::new(),
                profiles,
                fallback_names: fallbacks,
                channel_names: HashMap::new(),
                files: FilePolicy { scope: "test".into(),
                    token: false,
                    max_size: 0,
                    base_url: String::new(),
                },
                app_id: None,
            };
            {
                let mut tx = db.transaction().await?;
                exec(
                    &mut tx,
                    "INSERT INTO users(id,user_name,display_name) VALUES($1,$2,'Import owner')",
                    &[&owner, &format!("priv_owner_{}", uuid::Uuid::new_v4().simple())],
                )
                .await?;
                for (channel_id, name, private) in [
                    (&secret_channel, "priv-secret", true),
                    (&open_channel, "priv-open", false),
                ] {
                    exec(
                        &mut tx,
                        "INSERT INTO channels(id,channel_name,created_user_id,is_private) VALUES($1,$2,$3,$4::boolean)",
                        &[channel_id, &format!("priv_{}_{}", name, uuid::Uuid::new_v4().simple()), &owner, if private { "true" } else { "false" }],
                    )
                    .await?;
                }
                tx.commit().await?;
            }
            // Import the private channel first (one Context lives across the whole
            // ZIP import, so its placeholder cache is shared with the public side).
            {
                let mut tx = db.transaction().await?;
                suppress_app_events(&mut tx).await?;
                lock_zip_target_advisory(&mut tx, &team, &secret.id).await?;
                exec(
                    &mut tx,
                    "INSERT INTO slack_channels(team_id,slack_channel_id,channel_id) VALUES($1,$2,$3)",
                    &[&team, &secret.id, &secret_channel],
                )
                .await?;
                let refs: Vec<&SlackMessage> = secret_messages.iter().collect();
                resolve_message_users(&mut tx, &mut ctx, &secret.id, true, &refs).await?;
                for message in &secret_messages {
                    insert_message(&mut tx, &mut ctx, &secret.id, &secret_channel, "", false, message)
                        .await?;
                }
                tx.commit().await?;
            }
            // Then the public channel, whose history mentions the private-only user.
            {
                let mut tx = db.transaction().await?;
                suppress_app_events(&mut tx).await?;
                lock_zip_target_advisory(&mut tx, &team, &open.id).await?;
                exec(
                    &mut tx,
                    "INSERT INTO slack_channels(team_id,slack_channel_id,channel_id) VALUES($1,$2,$3)",
                    &[&team, &open.id, &open_channel],
                )
                .await?;
                let refs: Vec<&SlackMessage> = open_messages.iter().collect();
                resolve_message_users(&mut tx, &mut ctx, &open.id, false, &refs).await?;
                for message in &open_messages {
                    insert_message(&mut tx, &mut ctx, &open.id, &open_channel, "", false, message)
                        .await?;
                }
                tx.commit().await?;
            }

            let placeholders = query(
                &mut db.transaction().await?,
                "SELECT json_build_object('id',u.id,'display',u.display_name,'user_name',u.user_name,'name',s.name)::text \
                 FROM users u JOIN slack_users s ON s.user_id=u.id WHERE u.id IN ($1,$2,$3)",
                &[&upriv, &upub, &useed],
            )
            .await?;
            let by_id = |id: &str| {
                placeholders
                    .iter()
                    .find(|row| row["id"] == id)
                    .cloned()
                    .unwrap_or_default()
            };
            let upriv_row = by_id(&upriv);
            anyhow::ensure!(
                upriv_row["display"].as_str().is_some_and(|display| {
                    !display.contains("Secret Bot") && display == "UPRIV"
                }),
                "the private-only user's placeholder must stay generic, not the private fallback: {upriv_row}"
            );
            anyhow::ensure!(
                upriv_row["name"].as_str().is_none_or(|name| !name.contains("Secret Bot")),
                "the private-only user's Slack name must not be the private fallback: {upriv_row}"
            );
            let upub_row = by_id(&upub);
            anyhow::ensure!(
                upub_row["display"] == "Public Bot",
                "public-channel fallbacks must keep naming placeholders: {upub_row}"
            );
            let useed_row = by_id(&useed);
            anyhow::ensure!(
                useed_row["display"] == "seed",
                "users.json profiles must keep working: {useed_row}"
            );
            let public_messages = query(
                &mut db.transaction().await?,
                "SELECT json_build_object('content',content)::text FROM messages WHERE channel_id=$1",
                &[&open_channel],
            )
            .await?;
            anyhow::ensure!(
                public_messages
                    .iter()
                    .all(|row| row["content"].as_str().is_none_or(|content| !content.contains("Secret Bot"))),
                "a private-channel fallback name leaked into public message content: {public_messages:?}"
            );
            let mention_token = format!("@{}", upriv_row["user_name"].as_str().unwrap_or_default());
            anyhow::ensure!(
                public_messages.iter().any(|row| {
                    row["content"]
                        .as_str()
                        .is_some_and(|content| content.contains(&mention_token))
                }),
                "the public mention must resolve to the placeholder token {mention_token}: {public_messages:?}"
            );
            Ok(())
        }
        .await;
        // Clean up only the IDs this test run created (messages, the two channels
        // and their Slack mappings, the Slack user rows, and the four users), on
        // both the success and the failure path.
        let cleanup_result: anyhow::Result<()> = async {
            let mut cleanup_db = db.clone();
            let mut tx = cleanup_db.transaction().await?;
            exec(
                &mut tx,
                "DELETE FROM messages WHERE channel_id IN ($1,$2)",
                &[&secret_channel, &open_channel],
            )
            .await?;
            exec(
                &mut tx,
                "DELETE FROM channel_user WHERE channel_id IN ($1,$2)",
                &[&secret_channel, &open_channel],
            )
            .await?;
            exec(
                &mut tx,
                "DELETE FROM slack_channels WHERE team_id=$1",
                &[&team],
            )
            .await?;
            exec(
                &mut tx,
                "DELETE FROM channels WHERE id IN ($1,$2)",
                &[&secret_channel, &open_channel],
            )
            .await?;
            exec(
                &mut tx,
                "DELETE FROM slack_users WHERE team_id=$1",
                &[&team],
            )
            .await?;
            exec(
                &mut tx,
                "DELETE FROM users WHERE id IN ($1,$2,$3,$4)",
                &[&owner, &upriv, &upub, &useed],
            )
            .await?;
            tx.commit().await?;
            Ok(())
        }
        .await;
        finish_with_cleanup(test_result, cleanup_result)
    }
}
