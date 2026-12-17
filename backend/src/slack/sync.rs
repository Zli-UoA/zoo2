//! エクスポートより後の差分同期 (#292)。
//!
//! 対応済みの Slack チャンネル (`slack_channels`) ごとに、連携済みメンバーの誰か 1 人のトークンで
//! `conversations.history` / `conversations.replies` を呼び、同期カーソル (`slack_channels.last_ts`) より後の
//! 投稿を取り込む。カーソルはチャンネル単位で共有するので、同じチャンネルを人数分取得することはない。
//!
//! - **キュー**: チャンネルごとに `slack_channel_syncs` の 1 行がキューの項目で、本番の複数台が
//!   `FOR UPDATE SKIP LOCKED` とリースで 1 チャンネルを 1 台だけが進める (`worker.rs` と同じ流儀)。
//! - **再開**: 1 ページ (または 1 スレッド) ごとに、書き込みと同じトランザクションで途中経過 (ページのカーソル・
//!   残りのスレッド・今回の最大 `ts`) を保存する。止まっても、その続きから再開する。`conversations.history` は新しい順に
//!   返すので、`last_ts` は同期が最後まで終わったときにだけ進める (途中で進めると、間の投稿を取りこぼす)。
//! - **429**: `Retry-After` の秒数だけ次の実行を遅らせる。途中経過は保存済みなので、試行回数には数えない。
//! - **冪等**: 書き込みは `worker::insert_message` (決定的 ID と `ON CONFLICT DO NOTHING`) で、ZIP の取り込みや
//!   ブリッジ (#293) と重なっても重複しない。
//! - **穴埋め**: ブリッジが取りこぼしたときは `request_channel` で、そのチャンネルをすぐに同期する。
//!
//! 取り込み先は、すでに対応付けた zoo のチャンネルだけで、新しいチャンネルは作らない。非公開チャンネルの内容は
//! その取り込み先 (参加者だけに見える) にしか入らない。Slack が非公開と答えたチャンネルが公開の zoo
//! チャンネルに対応付いていたら、取り込まない。
//!
//! 同期するのは新しい投稿と、最近のスレッドの新しい返信だけである。取り込み済みの投稿の編集・削除は反映しない
//! (`conversations.history` は削除を返さないので、イベント (#293) で扱う)。

use std::{
    collections::{HashMap, HashSet},
    time::Duration,
};

use serde::Deserialize;
use serde_json::Value;

use super::{
    crypto,
    export::{SlackMessage, SlackUser},
    worker::{Context, FilePolicy, insert_message, resolve_message_users, suppress_app_events},
};
use crate::{apps::query, error::AppError, slack::WorkerState};

/// 1 回の同期が終わってから、同じチャンネルをもう一度同期するまでの間隔
const SYNC_INTERVAL_SECS: u64 = 300;
const LEASE_SQL: &str = "interval '5 minutes'";
/// イベント (#293) の合図で起こすときの、最初の合図からの待ち。続けて届くイベントを 1 回の同期にまとめる
const WAKE_DEBOUNCE: &str = "interval '3 seconds'";
/// 合図で起こす同期どうしの最短間隔 (前回の同期の終わりから)。同じチャンネルを何度も取り直さない。
/// 合図で起きる同期は、直近 5 分以内に監視中のスレッドを全部取り直していれば、スレッドの総なめを省く (`swept_recent`)
const WAKE_MIN_INTERVAL: &str = "interval '30 seconds'";
/// 1 回の `conversations.history` / `replies` で求める件数
const PAGE_LIMIT: &str = "200";
/// 1 回のキューの処理で進めるページ数。これを超えたら、ほかのチャンネルに順番を譲る
const MAX_PAGES_PER_STEP: usize = 10;
/// 取り込み済みのスレッドに新しい返信がないか確かめる範囲 (スレッドの親の `ts` が、この秒数より新しいもの)
const THREAD_WINDOW_SECS: u64 = 3 * 24 * 60 * 60;
/// 1 回の同期で返信を取り直すスレッドの上限 (新しい順)
const MAX_THREADS: usize = 20;
/// 履歴の取得中に、返信を取り直す候補として覚える投稿の上限 (最後に新しい順の `MAX_THREADS` 件に絞る)
const MAX_CANDIDATES: usize = 200;
/// 1 回の同期で、投稿者の名前を `users.info` で調べる人数の上限
const MAX_PROFILE_LOOKUPS: usize = 20;
/// 名前の取得にかけてよい時間。超えたら、残りの人は取得せず、既定の名前にする
const PROFILE_LOOKUP_BUDGET: Duration = Duration::from_secs(90);
/// トークンの持ち主が、そのチャンネルを読めない (またはトークンが使えない) ときの Slack のエラー。
/// ほかの連携済みメンバーのトークンで取り直す
const ACCESS_ERRORS: &[&str] = &[
    "invalid_auth",
    "token_revoked",
    "token_expired",
    "account_inactive",
    "not_authed",
    "missing_scope",
    "channel_not_found",
    "not_in_channel",
    "access_denied",
    "no_permission",
    "user_is_restricted",
    "team_access_not_granted",
];

pub async fn worker(s: WorkerState) {
    let mut ticks = tokio::time::interval(Duration::from_secs(2));
    let mut last_enqueue: Option<std::time::Instant> = None;
    loop {
        ticks.tick().await;
        // 新しく対応付いたチャンネルを、30 秒ごとにキューへ入れる
        if last_enqueue.is_none_or(|t| t.elapsed() >= Duration::from_secs(30))
            && s.config.slack.encryption_key().is_some()
        {
            last_enqueue = Some(std::time::Instant::now());
            let result = async {
                let mut db = s.db.clone();
                let mut tx = db.transaction().await?;
                enqueue(&mut tx, "", false).await?;
                // 取り込めずに残った合図 (同期の対象にならないチャンネルなど) は、1 日で捨てる
                query(
                    &mut tx,
                    "WITH w AS (DELETE FROM slack_channel_wakes WHERE last_at<now()-interval '1 day' RETURNING 1), \
                     h AS (DELETE FROM slack_message_hints WHERE created_at<now()-interval '1 day' OR attempts>=5 RETURNING 1), \
                     m AS (DELETE FROM slack_message_map WHERE origin='slack' AND created_at<now()-interval '3 days' RETURNING 1) \
                     SELECT json_build_object('ok',true)::text",
                    &[],
                )
                .await?;
                tx.commit().await?;
                Ok::<_, AppError>(())
            }
            .await;
            if let Err(e) = result {
                tracing::warn!(error = %e, "Failed to enqueue Slack syncs");
            }
        }
        // 連携した人の付け替え (`link::run_moves`)。同期とは別の待ち行列で、期限の来た行があるときだけ動き、
        // 1 周回に使う時間は `link::MOVE_BUDGET` まで。行がなければ 1 回の小さい SELECT で戻る
        {
            let mut db = s.db.clone();
            if let Err(e) = super::link::run_moves(&mut db).await {
                tracing::warn!(error = %e, "Failed to move linked Slack users' content");
            }
        }
        // 順番待ちのチャンネルがなくなるまで続ける。ただし、一巡に時間がかかっても新しいチャンネルの登録に
        // 戻れるよう、一定の時間で外側へ戻る
        let started = std::time::Instant::now();
        loop {
            if started.elapsed() >= Duration::from_secs(30) {
                break;
            }
            match run_once(&s).await {
                Ok(true) => {}
                Ok(false) => break,
                Err(e) => {
                    tracing::warn!(error = %e, "Slack sync worker failed");
                    break;
                }
            }
        }
    }
}

/// 対応済みのチャンネルをキューに入れる。`team` が空なら全ワークスペース。連携済みのメンバーがいるワークスペースの
/// チャンネルだけを入れる。`now` なら、すでにあるものも待たずに次の実行を今にする
pub async fn enqueue(
    tx: &mut toasty::Transaction<'_>,
    team: &str,
    now: bool,
) -> Result<(), AppError> {
    let mut statement = toasty::sql::statement(
        "INSERT INTO slack_channel_syncs(team_id,slack_channel_id) \
         SELECT sc.team_id,sc.slack_channel_id FROM slack_channels sc \
         WHERE ($1='' OR sc.team_id=$1) \
         AND EXISTS(SELECT 1 FROM slack_user_links l WHERE l.team_id=sc.team_id) \
         ON CONFLICT DO NOTHING",
    );
    statement = statement.bind(team);
    statement.exec(tx).await?;
    if now {
        let mut statement = toasty::sql::statement(
            "UPDATE slack_channel_syncs SET available_at=now(),updated_at=now() \
             WHERE ($1='' OR team_id=$1) AND lease_token IS NULL AND available_at>now()",
        );
        statement = statement.bind(team);
        statement.exec(tx).await?;
    }
    Ok(())
}

/// 連携したときに、そのワークスペースのチャンネルをすぐに同期する
pub async fn enqueue_team(tx: &mut toasty::Transaction<'_>, team: &str) -> Result<(), AppError> {
    enqueue(tx, team, true).await
}

/// ブリッジ (#293) が取りこぼした (ダウンタイムなど) チャンネルを、すぐに同期する穴埋め。
/// 同期カーソルより後を取り直すので、取り込み済みの投稿とは重複しない
pub async fn request_channel(
    tx: &mut toasty::Transaction<'_>,
    team: &str,
    slack_channel: &str,
) -> Result<(), AppError> {
    let mut statement = toasty::sql::statement(
        "INSERT INTO slack_channel_syncs(team_id,slack_channel_id) \
         SELECT team_id,slack_channel_id FROM slack_channels WHERE team_id=$1 AND slack_channel_id=$2 \
         ON CONFLICT DO NOTHING",
    );
    statement = statement.bind(team).bind(slack_channel);
    statement.exec(tx).await?;
    let mut statement = toasty::sql::statement(
        "UPDATE slack_channel_syncs SET available_at=now(),updated_at=now() \
         WHERE team_id=$1 AND slack_channel_id=$2 AND lease_token IS NULL AND available_at>now()",
    );
    statement = statement.bind(team).bind(slack_channel);
    statement.exec(tx).await?;
    Ok(())
}

#[derive(Debug, Deserialize)]
struct Task {
    team_id: String,
    slack_channel_id: String,
    channel_id: String,
    private: bool,
    deleted: bool,
    /// 取り込み先が暗号化に切り替わったか (#367)。切り替えたチャンネルには、Slack の投稿を入れない
    #[serde(default)]
    encrypted: bool,
    last_ts: Option<String>,
    /// 一度でも同期が終わったことがあるか
    synced: bool,
    token: String,
    attempts: i64,
    running: bool,
    phase: String,
    run_oldest: Option<String>,
    run_max_ts: Option<String>,
    page_cursor: Option<String>,
    pending_threads: String,
    known_threads: String,
    token_user_id: Option<String>,
    /// 直近 5 分以内に、監視中のスレッドを全部取り直す同期を始めたか (合図で起きる同期の呼び出しを抑える)
    #[serde(default)]
    swept_recent: bool,
    /// 実行中の同期が、スレッドの総なめを省く同期か (終わっても同期カーソルを進めない)
    #[serde(default)]
    run_light: bool,
    /// 直近 24 時間の履歴の再確認の時期か (最後に確認してから 30 分以上たった)
    #[serde(default)]
    recheck_due: bool,
    /// Slack でチャンネルを作った人 (`slack_channels.creator_slack_user_id`)。分からなければ、同期の最初の
    /// `conversations.info` から記録する (取り込みで作ったチャンネルの所有者にする。`owner`)
    #[serde(default)]
    creator: Option<String>,
}

/// 1 回の処理の結果
enum Step {
    /// 最後まで同期した (キューの項目は、次の実行の日時まで保存済み)
    Done,
    /// ページ数の上限に達した。続きはすぐに別の処理で行う
    More,
    /// このチャンネルは、しばらく同期しない
    Park(u64, String),
}

pub(super) enum SyncError {
    RateLimited(u64),
    /// どのトークンでも読めなかった
    NoAccess(String),
    InvalidCursor,
    LeaseLost,
    /// 取り込み先 (`slack_channels.channel_id`) が変わった。保存済みの途中経過は、新しい取り込み先には使えない
    TargetChanged,
    /// 取り込み先が、非公開の Slack チャンネルの内容を保護しなくなった (公開・削除済み)。
    /// ヒントは消費せず、同期もその場で止める
    PrivateTargetViolation,
    /// ヒントの反映前に確かめる `conversations.info` が一時的な失敗 (HTTP 5xx など) で終わった。
    /// ヒントは消費せず、同期は指数バックオフでやり直す
    PrivacyCheckFailed(String),
    Failed(String),
}

impl From<AppError> for SyncError {
    fn from(e: AppError) -> Self {
        SyncError::Failed(e.to_string())
    }
}

/// キューから 1 チャンネルを取り、進められるところまで進める。取ったら true
pub async fn run_once(s: &impl super::WorkerSource) -> Result<bool, AppError> {
    let s = &*s.worker_state();
    run_once_for_team(s, "").await
}

/// Process one queued channel, optionally limited to a single workspace.
/// An empty team preserves the worker's normal global queue behavior.
pub async fn run_once_for_team(s: &impl super::WorkerSource, team: &str) -> Result<bool, AppError> {
    let s = &*s.worker_state();
    let Some(key) = s.config.slack.encryption_key() else {
        return Ok(false);
    };
    let Some(task) = claim(s, team).await? else {
        return Ok(false);
    };
    let result = sync_channel(s, &key, &task).await;
    match result {
        Ok(Step::Done) => {}
        Ok(Step::More) => release(s, &task, 0, None, false).await?,
        Ok(Step::Park(secs, reason)) => release(s, &task, secs, Some(&reason), false).await?,
        Err(SyncError::LeaseLost) => {}
        Err(SyncError::RateLimited(secs)) => {
            tracing::info!(team = %task.team_id, channel = %task.slack_channel_id, secs, "Slack sync rate limited");
            release(s, &task, secs.clamp(1, 3600), None, false).await?;
        }
        Err(SyncError::NoAccess(error)) => {
            tracing::info!(team = %task.team_id, channel = %task.slack_channel_id, %error, "No linked Slack user can read the channel");
            release(s, &task, 3600, Some(&error), false).await?;
        }
        Err(SyncError::InvalidCursor) => {
            // ページのカーソルが期限切れ。保存済みの位置を捨てて、カーソルの続きから取り直す (取り込みは冪等)
            reset_run(s, &task, "invalid_cursor").await?;
        }
        Err(SyncError::TargetChanged) => {
            // 対応先が変わった。古い対応先のページ位置や取り込みの途中経過は、新しい対応先には使えない
            tracing::info!(team = %task.team_id, channel = %task.slack_channel_id, "Slack sync target changed; resetting the interrupted run");
            reset_run(s, &task, "Slack sync target changed or no longer exists").await?;
        }
        Err(SyncError::PrivateTargetViolation) => {
            // 対応先が、非公開の Slack チャンネルの内容を保護しなくなった。保存済みの途中経過ごと捨てて、
            // 新しい同期としてやり直す (ヒントは消費しない)
            tracing::info!(team = %task.team_id, channel = %task.slack_channel_id, "Slack sync target no longer protects private channel content; resetting the interrupted run");
            reset_run(
                s,
                &task,
                "Slack sync target changed or no longer protects private channel content",
            )
            .await?;
        }
        Err(SyncError::Failed(error) | SyncError::PrivacyCheckFailed(error)) => {
            tracing::warn!(team = %task.team_id, channel = %task.slack_channel_id, %error, "Slack sync failed");
            let secs = (30u64 << task.attempts.clamp(0, 7) as u32).min(3600);
            release(s, &task, secs, Some(&error), true).await?;
        }
    }
    Ok(true)
}

/// 順番待ちの先頭を取る。**イベントの合図が熟した (デバウンスが過ぎた) チャンネルを、期限の来た順より先に取る。**
/// 対応付けたチャンネルが多いと (本番は 400 件ほど)、期限の来た順に並ぶだけでは、合図の同期が、全チャンネルの一巡 (数分) の
/// 後ろに回ってしまう。合図の同期は、チャンネルごとに最短 30 秒の間隔 (`WAKE_MIN_INTERVAL`) と、デバウンスがあるので、先に取っても、
/// ほかのチャンネルを飢えさせない。実行中の続き (`running`) は、先にしない (ページの多いチャンネルが、続けて取られて、
/// 期限の来たほかのチャンネルを止めないため。続きは、これまでどおり期限の順)。
/// SQL variants are exposed for the bounded-work integration tests.
#[doc(hidden)]
pub fn claim_sql(wake: bool, team: bool) -> String {
    let (from, readiness) = if wake {
        (
            "slack_channel_wakes w JOIN slack_channel_syncs t ON t.team_id=w.team_id AND t.slack_channel_id=w.slack_channel_id",
            format!(
                "w.first_at<=now()-{WAKE_DEBOUNCE} AND NOT t.running AND (t.available_at<=now() OR ((t.not_before IS NULL OR t.not_before<=now()) AND (t.last_synced_at IS NULL OR t.last_synced_at<=now()-{WAKE_MIN_INTERVAL})))"
            ),
        )
    } else {
        ("slack_channel_syncs t", "t.available_at<=now()".into())
    };
    // チーム指定と全体で条件を分ける。`$2='' OR t.team_id=$2` の 1 文にすると、
    // prepared statement が generic plan に切り替わったときにチーム用 index を選べず、
    // 指定チームに候補がない場合に他チームの期限到来行を先頭から走査する。
    let team_filter = if team { "t.team_id=$2" } else { "$2=''" };
    include_str!("claim.sql")
        .replace("/* candidate_from */", from)
        .replace("/* team_filter */", team_filter)
        .replace("/* readiness */", &readiness)
        .replace("{LEASE_SQL}", LEASE_SQL)
}

async fn claim(s: &WorkerState, team: &str) -> Result<Option<Task>, AppError> {
    let mut db = s.db.clone();
    let mut tx = db.transaction().await?;
    let token = uuid::Uuid::new_v4().to_string();
    // 取り込みのジョブが動いている間は、同じワークスペースの同期を待つ (カーソルを取り合わない)。
    // 取り込みが一度も終わっていないチャンネル (カーソルがない) は、全履歴を取らないよう同期しない
    let mut rows = Vec::new();
    for wake in [true, false] {
        rows = query(&mut tx, &claim_sql(wake, !team.is_empty()), &[&token, team]).await?;
        if !rows.is_empty() {
            break;
        }
    }
    let task: Option<Task> = rows
        .into_iter()
        .next()
        .map(|v| serde_json::from_value(v).map_err(|e| AppError::Internal(e.into())))
        .transpose()?;
    // 新しい同期を始めるときだけ、合図を消す (これから読む履歴に、合図の投稿は含まれる)。
    // 続きの再開 (`running`) では消さない。途中のページより新しい投稿は、その同期には入らないので、
    // 同期が終わったあとの次の同期で取る
    if let Some(task) = task.as_ref().filter(|t| !t.running) {
        query(
            &mut tx,
            "DELETE FROM slack_channel_wakes WHERE team_id=$1 AND slack_channel_id=$2 \
             RETURNING json_build_object('ok',true)::text",
            &[&task.team_id, &task.slack_channel_id],
        )
        .await?;
    }
    tx.commit().await?;
    Ok(task)
}

/// リースを手放し、`secs` 秒後に次の処理を行う。`bump` なら試行回数を増やす (増えるほど待ちが延びる)
async fn release(
    s: &WorkerState,
    task: &Task,
    secs: u64,
    error: Option<&str>,
    bump: bool,
) -> Result<(), AppError> {
    let mut db = s.db.clone();
    let mut tx = db.transaction().await?;
    query(
        &mut tx,
        "UPDATE slack_channel_syncs SET lease_until=NULL,lease_token=NULL,\
         available_at=now()+make_interval(secs=>$3::integer),last_error=NULLIF($4,''),\
         not_before=CASE WHEN $3::integer>0 THEN now()+make_interval(secs=>$3::integer) ELSE NULL END,\
         attempts=CASE WHEN $5::boolean THEN attempts+1 ELSE 0 END,updated_at=now() \
         WHERE team_id=$1 AND slack_channel_id=$2 AND lease_token=$6 \
         RETURNING json_build_object('ok',true)::text",
        &[
            &task.team_id,
            &task.slack_channel_id,
            &secs.to_string(),
            error.unwrap_or_default(),
            if bump { "true" } else { "false" },
            &task.token,
        ],
    )
    .await?;
    tx.commit().await?;
    Ok(())
}

async fn reset_run(s: &WorkerState, task: &Task, reason: &str) -> Result<(), AppError> {
    let mut db = s.db.clone();
    let mut tx = db.transaction().await?;
    query(
        &mut tx,
        "UPDATE slack_channel_syncs SET running=false,phase='history',run_oldest=NULL,run_max_ts=NULL,\
         page_cursor=NULL,pending_threads='[]',lease_until=NULL,lease_token=NULL,available_at=now(),\
         swept_at=NULL,run_light=false,last_error=$4,updated_at=now() \
         WHERE team_id=$1 AND slack_channel_id=$2 AND lease_token=$3 \
         RETURNING json_build_object('ok',true)::text",
        &[&task.team_id, &task.slack_channel_id, &task.token, reason],
    )
    .await?;
    tx.commit().await?;
    Ok(())
}

// ---------------------------------------------------------------------------
// Slack Web API
// ---------------------------------------------------------------------------

/// 連携済みメンバーのトークンで Slack を呼ぶ。読めないトークンは飛ばして次のトークンで呼び直す
pub(super) struct Slack {
    client: reqwest::Client,
    base: String,
    key: [u8; 32],
    /// (zoo のユーザー ID, 暗号化したトークン)。使うときに復号する
    tokens: Vec<(String, String)>,
    index: usize,
}

impl Slack {
    /// 全リンク済みトークンで Slack クライアントを組み立てる
    pub(super) fn from_tokens(
        base: String,
        key: [u8; 32],
        tokens: Vec<(String, String)>,
    ) -> Result<Self, AppError> {
        let client = reqwest::Client::builder()
            .timeout(Duration::from_secs(30))
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .map_err(|e| AppError::Internal(e.into()))?;
        Ok(Self {
            client,
            base,
            key,
            tokens,
            index: 0,
        })
    }

    /// 1 人のトークンだけで Slack を呼ぶ (ユーザーが自分で始める取り込み用)
    pub(super) fn single(
        s: &crate::state::AppState,
        key: [u8; 32],
        user: &str,
        enc: &str,
    ) -> Result<Self, AppError> {
        Self::from_tokens(
            s.config.slack.api_base_url.clone(),
            key,
            vec![(user.to_string(), enc.to_string())],
        )
    }

    /// 今使っているトークンの位置。`NoAccess` で全トークンを試し切ると、位置が末尾まで進み、後続の呼び出しが
    /// `no_usable_token` で失敗する。チャンネル全体の失敗ではない呼び出し (補完の取得など) は、前後で保存・復元する
    pub(super) fn position(&self) -> usize {
        self.index
    }

    pub(super) fn set_position(&mut self, index: usize) {
        self.index = index;
    }

    fn user(&self) -> Option<&str> {
        self.tokens.get(self.index).map(|(u, _)| u.as_str())
    }

    pub(super) async fn get(
        &mut self,
        method: &str,
        params: &[(&str, &str)],
    ) -> Result<Value, SyncError> {
        loop {
            let Some((user, enc)) = self.tokens.get(self.index) else {
                return Err(SyncError::NoAccess("no_usable_token".into()));
            };
            let Ok(token) = crypto::decrypt(&self.key, enc) else {
                tracing::warn!(user_id = %user, "Failed to decrypt a Slack token");
                self.index += 1;
                continue;
            };
            let response = self
                .client
                .get(format!("{}/{method}", self.base))
                .query(params)
                .bearer_auth(token)
                .send()
                .await
                .map_err(|e| SyncError::Failed(format!("{method}: {e}")))?;
            if response.status() == reqwest::StatusCode::TOO_MANY_REQUESTS {
                return Err(SyncError::RateLimited(retry_after(&response)));
            }
            if !response.status().is_success() {
                return Err(SyncError::Failed(format!(
                    "{method}: HTTP {}",
                    response.status()
                )));
            }
            let value: Value = response
                .json()
                .await
                .map_err(|e| SyncError::Failed(format!("{method}: invalid response: {e}")))?;
            if value["ok"] == true {
                return Ok(value);
            }
            let error = value["error"].as_str().unwrap_or("unknown_error");
            if error == "ratelimited" {
                return Err(SyncError::RateLimited(60));
            }
            if error == "invalid_cursor" {
                return Err(SyncError::InvalidCursor);
            }
            if ACCESS_ERRORS.contains(&error) {
                self.index += 1;
                if self.index >= self.tokens.len() {
                    return Err(SyncError::NoAccess(error.to_string()));
                }
                continue;
            }
            return Err(SyncError::Failed(format!("{method}: {error}")));
        }
    }
}

fn retry_after(response: &reqwest::Response) -> u64 {
    response
        .headers()
        .get(reqwest::header::RETRY_AFTER)
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.trim().parse::<u64>().ok())
        .unwrap_or(60)
}

pub(super) fn parse_messages(value: &Value) -> Vec<SlackMessage> {
    value["messages"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|m| serde_json::from_value(m.clone()).ok())
        .collect()
}

/// `ts` を (秒, 小数部) にして比べる。形式が妥当でないものは None
fn ts_key(ts: &str) -> Option<(u64, u64)> {
    if !super::is_valid_ts(ts) {
        return None;
    }
    let mut parts = ts.splitn(2, '.');
    let secs = parts.next()?.parse().ok()?;
    let frac = parts.next().unwrap_or("0");
    // 小数部は 9 桁に揃えて比べる
    let padded = format!("{frac:0<9}");
    Some((secs, padded.parse().ok()?))
}

fn max_ts(a: Option<String>, b: &str) -> Option<String> {
    match (a.as_deref().and_then(ts_key), ts_key(b)) {
        (Some(x), Some(y)) if y > x => Some(b.to_string()),
        (None, Some(_)) => Some(b.to_string()),
        _ => a,
    }
}

/// ユーザーが API から取り込みを始めた (カーソルが 0 で、まだ一度も同期が終わっていない) チャンネルの最初の同期か
fn is_initial(task: &Task) -> bool {
    !task.synced && task.last_ts.as_deref() == Some("0")
}

/// 新しい同期の起点。最初の同期では、ZIP に含まれる最近のスレッドの新しい返信も取れるよう、カーソルより
/// スレッドの監視範囲だけ前から取り直す (取り込み済みの投稿は、決定的 ID で重複しない)
fn first_oldest(task: &Task) -> String {
    let cursor = task.last_ts.clone().filter(|t| super::is_valid_ts(t));
    if task.synced {
        return cursor.unwrap_or_else(|| "0".into());
    }
    let horizon = now_secs().saturating_sub(THREAD_WINDOW_SECS);
    match cursor {
        // カーソルがなければ (取り込みが空だったチャンネル) 全履歴から取る
        None => "0".into(),
        Some(c) if ts_key(&c).is_some_and(|(secs, _)| secs <= horizon) => c,
        Some(_) => format!("{horizon}.000000"),
    }
}

/// スレッドの親になれる投稿か。親投稿自身の取り込み可否とは独立して判定し、
/// 入退室・トピック変更などのシステム通知だけは `conversations.replies` 対象から外す。
pub(super) fn threadable(message: &SlackMessage) -> bool {
    message.is_thread_root_candidate()
}

fn now_secs() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

// ---------------------------------------------------------------------------
// 同期
// ---------------------------------------------------------------------------

/// 保存する途中経過
struct Progress {
    phase: String,
    oldest: String,
    max_ts: Option<String>,
    cursor: Option<String>,
    pending: Vec<String>,
    /// 次の同期でも返信を確かめるスレッド (`pending` は処理するたびに減るので、別に持つ)
    known: Vec<String>,
    /// このページで、監視中のスレッドを全部取り直す同期に切り替わった (`swept_at` を今にする)
    swept_now: bool,
    /// この同期は、スレッドの総なめを省く (軽い同期)。終わっても、同期カーソルを進めない
    light: bool,
}

pub(super) async fn load_channel_tokens(
    db: &mut toasty::Db,
    team_id: &str,
    channel_id: &str,
    private: bool,
    preferred_user_id: Option<&str>,
) -> Result<Vec<(String, String)>, AppError> {
    let mut tx = db.transaction().await?;
    // 非公開の zoo チャンネルは、そのメンバーのトークンだけを使う。公開なら、メンバーを先にして、ほかの人も使う。
    // 前回読めたトークンを先に試す
    let rows = query(
        &mut tx,
        "SELECT json_build_object('user_id',l.user_id,'token',l.access_token_enc)::text \
         FROM slack_user_links l WHERE l.team_id=$1 \
         AND (NOT $3::boolean OR EXISTS(SELECT 1 FROM channel_user cu WHERE cu.channel_id=$2 AND cu.user_id=l.user_id)) \
         ORDER BY (l.user_id=$4) DESC,\
         EXISTS(SELECT 1 FROM channel_user cu WHERE cu.channel_id=$2 AND cu.user_id=l.user_id) DESC,\
         l.updated_at DESC,l.user_id",
        &[
            team_id,
            channel_id,
            if private { "true" } else { "false" },
            preferred_user_id.unwrap_or(""),
        ],
    )
    .await?;
    tx.commit().await?;
    // 先頭のトークンが使えなくても、残りのトークンを試せるよう、人数で切らずに全員分を返す
    let tokens: Vec<(String, String)> = rows
        .into_iter()
        .filter_map(|row| {
            Some((
                row["user_id"].as_str()?.to_string(),
                row["token"].as_str()?.to_string(),
            ))
        })
        .collect();
    Ok(tokens)
}

async fn load_tokens(s: &WorkerState, task: &Task) -> Result<Vec<(String, String)>, AppError> {
    let mut db = s.db.clone();
    load_channel_tokens(
        &mut db,
        &task.team_id,
        &task.channel_id,
        task.private,
        task.token_user_id.as_deref(),
    )
    .await
}

async fn sync_channel(s: &WorkerState, key: &[u8; 32], task: &Task) -> Result<Step, SyncError> {
    if !s.config.slack.team_allowed(&task.team_id) {
        return Ok(Step::Park(86_400, "team_mismatch".into()));
    }
    if task.deleted {
        return Ok(Step::Park(86_400, "channel_deleted".into()));
    }
    if task.encrypted {
        return Ok(Step::Park(86_400, "encrypted_channel".into()));
    }
    // 作った人が分かっていれば、Slack の API は要らないので、読めるトークンがなくて待ちに入る前に所有者を
    // そろえる (取り込みの後で作った人の対応やゲストの区分が変わったとき)。そろっていれば小さい確認だけで戻る
    if task.creator.is_some() {
        let mut db = s.db.clone();
        let mut tx = db.transaction().await.map_err(AppError::from)?;
        super::owner::apply(&mut tx, &task.team_id, &task.slack_channel_id).await?;
        tx.commit().await.map_err(AppError::from)?;
    }
    let tokens = load_tokens(s, task).await?;
    if tokens.is_empty() {
        return Ok(Step::Park(
            3600,
            "no linked user can read this channel".into(),
        ));
    }
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(30))
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(|e| AppError::Internal(e.into()))?;
    let mut slack = Slack {
        client,
        base: s.config.slack.api_base_url.clone(),
        key: *key,
        tokens,
        index: 0,
    };
    let mut db = s.db.clone();

    // 再開のときも、毎回確かめる。保存した途中経過のあとで、取り込み先が公開に変わっていることがある。
    // 非公開の Slack チャンネルの履歴を、公開の zoo チャンネルに入れない
    // 同じ `conversations.info` で、作った人がまだ分からなければ記録する
    let info = slack
        .get("conversations.info", &[("channel", &task.slack_channel_id)])
        .await?;
    let mut slack_private = channel_is_private(&info["channel"]);
    if task.creator.is_none()
        && let Some(creator) = info["channel"]["creator"]
            .as_str()
            .filter(|c| !c.is_empty())
    {
        let mut tx = db.transaction().await.map_err(AppError::from)?;
        super::owner::record_creator(&mut tx, &task.team_id, &task.slack_channel_id, creator)
            .await?;
        tx.commit().await.map_err(AppError::from)?;
        // 下で待ちに入る (非公開のチャンネルを読めるトークンがない) と `finish` まで進まないので、記録したら
        // すぐにそろえる
        let mut tx = db.transaction().await.map_err(AppError::from)?;
        super::owner::apply(&mut tx, &task.team_id, &task.slack_channel_id).await?;
        tx.commit().await.map_err(AppError::from)?;
    }
    if slack_private && !task.private {
        return Ok(Step::Park(
            6 * 3600,
            "private_slack_channel_in_public_channel".into(),
        ));
    }
    let known: Vec<String> = serde_json::from_str(&task.known_threads).unwrap_or_default();
    let mut progress = if task.running {
        Progress {
            phase: task.phase.clone(),
            oldest: task.run_oldest.clone().unwrap_or_else(|| "0".into()),
            max_ts: task.run_max_ts.clone(),
            cursor: task.page_cursor.clone(),
            pending: serde_json::from_str(&task.pending_threads).unwrap_or_default(),
            known,
            swept_now: false,
            light: task.run_light,
        }
    } else {
        Progress {
            phase: "history".into(),
            oldest: first_oldest(task),
            max_ts: None,
            cursor: None,
            pending: Vec::new(),
            known,
            swept_now: false,
            light: false,
        }
    };

    let mut ctx = Context {
        team: task.team_id.clone(),
        users: HashMap::new(),
        profiles: HashMap::new(),
        fallback_names: HashMap::new(),
        channel_names: HashMap::new(),
        files: FilePolicy::new(s),
        app_id: s.config.slack.app_id.clone(),
    };
    // 同期した投稿の添付は、ここでは取得しない (同期のリースを塞がないため)。取得できるまでファイル名を本文に補い、
    // `slack_files` の行 (`job_id` なし) を残す。取得は `worker::orphan_files_worker` が行い、取得できたら補った名前を外す
    ctx.files.token = false;
    {
        let mut tx = db.transaction().await.map_err(AppError::from)?;
        // `<#C…>` は、非公開でない取り込み先の今の名前に直す (取り込みと同じ)
        for row in query(
            &mut tx,
            "SELECT json_build_object('slack',s.slack_channel_id,'name',c.channel_name)::text \
             FROM slack_channels s JOIN channels c ON c.id=s.channel_id \
             WHERE s.team_id=$1 AND c.deleted_at IS NULL AND NOT c.is_private",
            &[&task.team_id],
        )
        .await?
        {
            if let (Some(slack), Some(name)) = (row["slack"].as_str(), row["name"].as_str()) {
                ctx.channel_names
                    .insert(slack.to_string(), name.to_string());
            }
        }
        tx.commit().await.map_err(AppError::from)?;
    }

    // イベント (#293) が知らせた、編集・削除・リアクションの変更・範囲外のスレッドの返信を、Slack API で
    // 1 件ずつ取り直して反映する。新しい同期の始まりで 1 回だけ行う (最初の同期は、全部取るので省く)
    if !task.running && task.synced && !is_initial(task) {
        super::hints::process(
            &mut slack,
            &mut ctx,
            task.team_id.as_str(),
            task.slack_channel_id.as_str(),
            task.channel_id.as_str(),
            &mut slack_private,
            task.token.as_str(),
            &mut db,
        )
        .await?;
    }

    // 直近 24 時間の履歴を、30 分に 1 回、取り直して突き合わせる (取りこぼした編集・削除の保険)
    if !task.running && task.synced && !is_initial(task) && task.recheck_due {
        super::recheck::run(
            &mut slack,
            &mut ctx,
            task.team_id.as_str(),
            task.slack_channel_id.as_str(),
            task.channel_id.as_str(),
            &mut slack_private,
            task.token.as_str(),
            &mut db,
        )
        .await?;
    }

    // ユーザーが API から取り込みを始めたチャンネルの最初の同期 (カーソルが 0)。全履歴を取るので、返信も、
    // 差分同期の監視範囲 (3 日・最大 20 スレッド) には限らず、返信のある全スレッドから取る
    let initial = is_initial(task);
    // この同期が、スレッドの総なめを省く軽い同期になるか (履歴を読み終えたときの判定と同じ条件)
    let light_now = task.synced && !initial && task.swept_recent;
    for _ in 0..MAX_PAGES_PER_STEP {
        if progress.phase == "history" {
            let mut params = vec![
                ("channel", task.slack_channel_id.as_str()),
                ("oldest", progress.oldest.as_str()),
                ("limit", PAGE_LIMIT),
            ];
            if let Some(cursor) = progress.cursor.as_deref() {
                params.push(("cursor", cursor));
            }
            let page = slack.get("conversations.history", &params).await?;
            // ページを取った時点で公開だった Slack チャンネルが、保存の前に非公開へ変わることがある。
            // ページは可視性を運ばないので、保存の前に確かめる
            refresh_slack_privacy(&mut slack, &task.slack_channel_id, &mut slack_private).await?;
            let messages = parse_messages(&page);
            let horizon = now_secs().saturating_sub(THREAD_WINDOW_SECS);
            for message in &messages {
                progress.max_ts = max_ts(progress.max_ts.take(), &message.ts);
                // スレッドの親になりうる投稿 (返信でないもの) は、まだ返信がなくても、範囲内なら監視の候補に入れる。
                // 同期のあとで初めて返信が付いても、次回以降の同期で取り込めるようにするため
                let top_level = message
                    .thread_ts
                    .as_deref()
                    .is_none_or(|t| t == message.ts.as_str());
                let recent = ts_key(&message.ts).is_some_and(|(secs, _)| secs >= horizon);
                let candidate = if initial {
                    // 最初の同期は、返信のあるスレッドをすべて取る (範囲内の親は、あとで返信が付くので監視に残す)
                    recent || message.reply_count.unwrap_or(0) > 0
                } else {
                    // 軽い同期 (スレッドの総なめを省く) は、前回までの同期で返信を取った (`known`) スレッドの親が、カーソルを
                    // 進めないせいで履歴に何度も出てきても、取り直さない。新しい返信は、次の全部取り直しか、返信のイベント (`hints.rs`) で取る
                    recent
                        && progress.pending.len() < MAX_CANDIDATES
                        && !(light_now && progress.known.contains(&message.ts))
                };
                if top_level
                    && threadable(message)
                    && candidate
                    && !progress.pending.contains(&message.ts)
                {
                    progress.pending.push(message.ts.clone());
                }
            }
            let next = page["response_metadata"]["next_cursor"]
                .as_str()
                .filter(|c| !c.is_empty())
                .map(str::to_string);
            let more = page["has_more"] == true && next.is_some();
            progress.cursor = next.filter(|_| more);
            if !more {
                progress.phase = "threads".into();
                // 直近 5 分以内に監視中のスレッドを全部取り直していれば、今回は取り直さない (イベントの合図で
                // 同期が続くチャンネルで、`conversations.replies` の呼び出しが増えすぎないようにする)。
                // 今回の履歴で見つけた新しい投稿のスレッドだけを取り、前回までのスレッドは `known` に残す。
                // 最初の同期は、いつも全部取る。全部取り直す同期は、5 分に 1 回は必ず起きる
                let light = task.synced && !initial && task.swept_recent;
                progress.swept_now = !light;
                progress.light = light;
                // 前回までに見つけたスレッドにも、新しい返信がないか確かめる
                if !light {
                    for ts in progress.known.clone() {
                        if !progress.pending.contains(&ts) {
                            progress.pending.push(ts);
                        }
                    }
                }
                let horizon = now_secs().saturating_sub(THREAD_WINDOW_SECS);
                if initial {
                    // 古いスレッドも返信を取るが、次回以降に監視するのは、範囲内の新しいスレッドだけ
                    progress
                        .pending
                        .sort_by_key(|ts| std::cmp::Reverse(ts_key(ts)));
                    progress.known = progress
                        .pending
                        .iter()
                        .filter(|ts| ts_key(ts).is_some_and(|(secs, _)| secs >= horizon))
                        .take(MAX_THREADS)
                        .cloned()
                        .collect();
                } else {
                    progress
                        .pending
                        .retain(|ts| ts_key(ts).is_some_and(|(secs, _)| secs >= horizon));
                    progress
                        .pending
                        .sort_by_key(|ts| std::cmp::Reverse(ts_key(ts)));
                    progress.pending.truncate(MAX_THREADS);
                    if light {
                        let mut known = progress.known.clone();
                        for ts in &progress.pending {
                            if !known.contains(ts) {
                                known.push(ts.clone());
                            }
                        }
                        known.retain(|ts| ts_key(ts).is_some_and(|(secs, _)| secs >= horizon));
                        known.sort_by_key(|ts| std::cmp::Reverse(ts_key(ts)));
                        known.truncate(MAX_THREADS);
                        // 監視の上限 (`MAX_THREADS`) に残れない候補は、取らない。取っても `known` に残らず、カーソルを
                        // 進めない軽い同期のたびに、同じ返信を取り直すことになる
                        progress.pending.retain(|ts| known.contains(ts));
                        progress.known = known;
                    } else {
                        progress.known = progress.pending.clone();
                    }
                }
            }
            store(
                &mut slack,
                &mut ctx,
                task,
                slack_private,
                &progress,
                &messages,
                &mut db,
            )
            .await?;
        } else {
            let Some(thread) = progress.pending.first().cloned() else {
                return finish(s, task, &progress).await;
            };
            let mut params = vec![
                ("channel", task.slack_channel_id.as_str()),
                ("ts", thread.as_str()),
                ("oldest", progress.oldest.as_str()),
                ("limit", PAGE_LIMIT),
            ];
            if let Some(cursor) = progress.cursor.as_deref() {
                params.push(("cursor", cursor));
            }
            let page = match slack.get("conversations.replies", &params).await {
                Ok(page) => page,
                // 消されたスレッドなどは、飛ばして次へ進む
                Err(SyncError::Failed(e)) if e.ends_with("thread_not_found") => {
                    progress.pending.remove(0);
                    progress.cursor = None;
                    store(
                        &mut slack,
                        &mut ctx,
                        task,
                        slack_private,
                        &progress,
                        &[],
                        &mut db,
                    )
                    .await?;
                    continue;
                }
                Err(e) => return Err(e),
            };
            // 履歴と同じく、保存の前に、ページを取った時点の可視性ではなく今の可視性を確かめる
            refresh_slack_privacy(&mut slack, &task.slack_channel_id, &mut slack_private).await?;
            let messages = parse_messages(&page);
            let next = page["response_metadata"]["next_cursor"]
                .as_str()
                .filter(|c| !c.is_empty())
                .map(str::to_string);
            let more = page["has_more"] == true && next.is_some();
            progress.cursor = next.filter(|_| more);
            if !more {
                progress.pending.remove(0);
            }
            store(
                &mut slack,
                &mut ctx,
                task,
                slack_private,
                &progress,
                &messages,
                &mut db,
            )
            .await?;
        }
    }
    if progress.phase == "threads" && progress.pending.is_empty() {
        return finish(s, task, &progress).await;
    }
    Ok(Step::More)
}

/// ZIP 再マッピング等で `slack_channels` の対応先が変わっていないか、`FOR SHARE` で固定して確かめる。
pub(super) async fn ensure_target_unchanged(
    tx: &mut toasty::Transaction<'_>,
    team: &str,
    slack_channel: &str,
    zoo_channel: &str,
) -> Result<(), SyncError> {
    let mapping = query(
        tx,
        "SELECT json_build_object('valid',channel_id=$3)::text FROM slack_channels \
         WHERE team_id=$1 AND slack_channel_id=$2 FOR SHARE",
        &[team, slack_channel, zoo_channel],
    )
    .await?;
    if mapping.first().is_none_or(|row| row["valid"] != true) {
        return Err(SyncError::TargetChanged);
    }
    Ok(())
}

/// `conversations.info` の `channel` が非公開か (IM・MPIM を含む) を判定する。
///
/// Fail closed: `is_private` が明示的に `false` で、かつ非公開・DM のフラグがどれも `true` でない
/// ときだけ公開とみなす。`is_private` がない応答や、形の違う応答は非公開として扱い、非公開の
/// Slack チャンネルの内容を公開の取り込み先へ書かない。
pub(super) fn channel_is_private(channel: &Value) -> bool {
    channel.get("is_private").and_then(Value::as_bool) != Some(false)
        || ["is_im", "is_mpim", "is_group"]
            .iter()
            .any(|k| channel[*k] == true)
}

/// Slack のチャンネルが今も非公開か (IM・MPIM を含む) を `conversations.info` で確かめ、非公開なら
/// `slack_private` を立てる。同期の途中で公開から非公開に変わった Slack チャンネルの内容を、公開の
/// 取り込み先へ書かないために、ページを取ったあと (保存の前) に呼ぶ。すでに非公開と分かっていれば呼ばない。
pub(super) async fn refresh_slack_privacy(
    slack: &mut Slack,
    slack_channel: &str,
    slack_private: &mut bool,
) -> Result<(), SyncError> {
    if *slack_private {
        return Ok(());
    }
    let info = slack
        .get("conversations.info", &[("channel", slack_channel)])
        .await?;
    *slack_private |= channel_is_private(&info["channel"]);
    Ok(())
}

/// 取り込み先のチャンネルが、削除されておらず、非公開の Slack チャンネルの内容を保護しているか
/// (非公開の Slack チャンネルは、非公開の zoo チャンネルにしか入れない) を `FOR SHARE` で固定して確かめる。
/// 対応表 (`slack_channels`) は、先に `ensure_target_unchanged` で固定しておく。
pub(super) async fn ensure_private_target(
    tx: &mut toasty::Transaction<'_>,
    zoo_channel: &str,
    slack_private: bool,
) -> Result<(), SyncError> {
    let target = query(
        tx,
        "SELECT json_build_object('valid',deleted_at IS NULL AND (NOT $2::boolean OR is_private))::text \
         FROM channels WHERE id=$1 FOR SHARE",
        &[zoo_channel, if slack_private { "true" } else { "false" }],
    )
    .await?;
    if target.first().is_none_or(|row| row["valid"] != true) {
        return Err(SyncError::PrivateTargetViolation);
    }
    Ok(())
}

/// 1 ページ分の投稿と途中経過を、同じトランザクションで保存する
///
/// ## メッセージ由来の名前を使わない (TOCTOU 対策)
///
/// `conversations.history` / `conversations.replies` のページは、ページを取った時点の
/// チャンネルの可視性 (公開・非公開) を返さない。`conversations.info` を同期の最初に 1 回
/// (またはページごとに) 確かめても、「ページを取る時点」と「保存する時点」の間にチャンネルが
/// 非公開へ切り替わる競合が残る (`ensure_private_target` は保存のトランザクション内で
/// 確かめるので、それより前のページ取得は保護できない)。そこで差分同期では、
/// `username`・`bot_profile.name` といったメッセージ由来の fallback 名を
/// **一切**プレースホルダのワークスペース全体の表示名 (`users.display_name`) に使わない
/// (`resolve_message_users` に `true` を渡して抑制する)。名前は `lookup_profiles` の
/// `users.info` (ワークスペース全体の Slack プロフィール) だけで補い、引けなければ
/// Slack ID の既定の名前のままにする。
async fn store(
    slack: &mut Slack,
    ctx: &mut Context,
    task: &Task,
    slack_private: bool,
    progress: &Progress,
    messages: &[SlackMessage],
    db: &mut toasty::Db,
) -> Result<(), SyncError> {
    // 投稿者の名前を調べる (トランザクションの外で行う。調べられなくても、Slack の ID の名前で作る)
    lookup_profiles(db, slack, ctx, messages).await?;
    let mut importable: Vec<&SlackMessage> = messages
        .iter()
        .filter(|m| m.is_importable_for_team(Some(&task.team_id)))
        .collect();
    importable.sort_by_key(|m| ts_key(&m.ts));
    let mut tx = db.transaction().await.map_err(AppError::from)?;
    suppress_app_events(&mut tx).await?;
    // ZIP remapping takes this same Slack-channel lock before changing slack_channels.
    // Take it before resolving users, then pin the mapping row before any channel row so
    // the order stays advisory -> users -> mapping -> channel through message commit.
    super::worker::lock_zip_target_advisory(&mut tx, &task.team_id, &task.slack_channel_id).await?;
    // 空のページ (スレッドの `thread_not_found` での保存など) では誰も解決しない。
    // `resolve_message_users` はワークスペース全体の `slack-link` ロックを取るので、
    // 何も取り込まない保存のために全域のロックを取らない。
    if !importable.is_empty() {
        // 差分同期は、メッセージ由来の fallback 名をワークスペース全体の表示名に
        // 使わない (上のドキュメントコメントどおり、ページは可視性を運ばない)。
        resolve_message_users(&mut tx, ctx, &task.slack_channel_id, true, &importable).await?;
        // 保存のトランザクションで 1 回だけ、削除済みの親への返信を許可する
        // (このあとの投稿ループの `insert_message` が、返信の挿入と既存返信の
        // スレッドへの再接続の両方を行う)。
        super::worker::allow_deleted_thread_parent(&mut tx).await?;
    }
    ensure_target_unchanged(
        &mut tx,
        &task.team_id,
        &task.slack_channel_id,
        &task.channel_id,
    )
    .await?;

    let pending = serde_json::to_string(&progress.pending).unwrap_or_else(|_| "[]".into());
    let saved = query(
        &mut tx,
        "UPDATE slack_channel_syncs SET running=true,phase=$3,run_oldest=$4,run_max_ts=NULLIF($5,''),\
         page_cursor=NULLIF($6,''),pending_threads=$7,token_user_id=COALESCE(NULLIF($8,''),token_user_id),\
         known_threads=$10,attempts=0,last_error=NULL,lease_until=now()+interval '5 minutes',updated_at=now(),\
         swept_at=CASE WHEN $11::boolean THEN now() ELSE swept_at END,run_light=$12::boolean \
         WHERE team_id=$1 AND slack_channel_id=$2 AND lease_token=$9 \
         RETURNING json_build_object('ok',true)::text",
        &[
            &task.team_id,
            &task.slack_channel_id,
            &progress.phase,
            &progress.oldest,
            progress.max_ts.as_deref().unwrap_or(""),
            progress.cursor.as_deref().unwrap_or(""),
            &pending,
            slack.user().unwrap_or(""),
            &task.token,
            &serde_json::to_string(&progress.known).unwrap_or_else(|_| "[]".into()),
            if progress.swept_now { "true" } else { "false" },
            if progress.light { "true" } else { "false" },
        ],
    )
    .await?;
    if saved.is_empty() {
        return Err(SyncError::LeaseLost);
    }
    // 同期の途中で取り込み先が暗号化に切り替わったら (#367)、平文を入れずに止める。次に取ったときに休ませる
    super::worker::ensure_plaintext_allowed(&mut tx, &task.channel_id).await?;
    // Recheck channel deletion and privacy after taking the channel lock. The
    // mapping row is already pinned above through this transaction's commit.
    ensure_private_target(&mut tx, &task.channel_id, slack_private).await?;
    // 同じ区間をほかのトランザクションが同時に取り込んでも、決定的 ID で重複しない。
    // API の最初の全履歴の同期 (`is_initial`) は履歴なので、直近の返信でも、再Openも再参加もしない
    let live_replies = !is_initial(task);
    for message in importable {
        insert_message(
            &mut tx,
            ctx,
            &task.slack_channel_id,
            &task.channel_id,
            "",
            live_replies,
            message,
        )
        .await?;
    }
    tx.commit().await.map_err(AppError::from)?;
    Ok(())
}

/// 投稿者とメンションされた人のうち、まだ zoo にいない Slack ユーザーの名前を `users.info` で調べる
pub(super) async fn lookup_profiles(
    db: &mut toasty::Db,
    slack: &mut Slack,
    ctx: &mut Context,
    messages: &[SlackMessage],
) -> Result<(), SyncError> {
    let mut wanted: Vec<String> = Vec::new();
    let mut seen = HashSet::new();
    for message in messages
        .iter()
        .filter(|m| m.is_importable_for_team(Some(&ctx.team)))
    {
        let authors = message.author().map(str::to_string).into_iter();
        let mentions = super::convert::mentioned_users(&message.text).into_iter();
        for id in authors.chain(mentions) {
            // bot (B…) は users.info で引けない。ユーザー (U…・W…) だけを調べる
            if (id.starts_with('U') || id.starts_with('W'))
                && !ctx.users.contains_key(&id)
                && !ctx.profiles.contains_key(&id)
                && seen.insert(id.clone())
            {
                wanted.push(id);
            }
        }
    }
    if wanted.is_empty() {
        return Ok(());
    }
    let mut tx = db.transaction().await.map_err(AppError::from)?;
    let known = query(
        &mut tx,
        "SELECT json_build_object('id',slack_user_id)::text FROM slack_users \
         WHERE team_id=$1 AND slack_user_id IN (SELECT jsonb_array_elements_text($2::jsonb))",
        &[&ctx.team, &serde_json::json!(wanted).to_string()],
    )
    .await?;
    tx.commit().await.map_err(AppError::from)?;
    let known: HashSet<String> = known
        .into_iter()
        .filter_map(|r| r["id"].as_str().map(str::to_string))
        .collect();
    // 1 回の要求は最大 30 秒かかる。ページの保存 (リースの延長) まで 5 分のリースを切らさないよう、時間で打ち切る
    let started = std::time::Instant::now();
    for id in wanted
        .into_iter()
        .filter(|id| !known.contains(id))
        .take(MAX_PROFILE_LOOKUPS)
    {
        if started.elapsed() >= PROFILE_LOOKUP_BUDGET {
            break;
        }
        match slack.get("users.info", &[("user", id.as_str())]).await {
            Ok(value) => {
                if let Ok(user) = serde_json::from_value::<SlackUser>(value["user"].clone()) {
                    ctx.profiles.insert(id, user);
                }
            }
            // 名前が引けなくても、同期は止めない (429 は次の呼び出しで返る)
            Err(SyncError::RateLimited(_)) => break,
            Err(_) => {}
        }
    }
    Ok(())
}

/// 同期を終える。カーソルを進め、次の実行を予約する
async fn finish(s: &WorkerState, task: &Task, progress: &Progress) -> Result<Step, SyncError> {
    let mut db = s.db.clone();
    let mut tx = db.transaction().await.map_err(AppError::from)?;
    // store と同じ順序で、カーソル更新の間も対応先を固定する。store の commit 後に
    // ZIP 再マッピングが起きても、古い task の max_ts で新しい対応先の cursor を進めない。
    super::worker::lock_zip_target_advisory(&mut tx, &task.team_id, &task.slack_channel_id).await?;
    ensure_target_unchanged(
        &mut tx,
        &task.team_id,
        &task.slack_channel_id,
        &task.channel_id,
    )
    .await?;
    // 新しい投稿があったときだけ、カーソルを進める (逆戻りはしない)。軽い同期 (監視中のスレッドの返信を取っていない)
    // は進めない。進めると、次の全部取り直しが、スレッドの返信を新しいカーソルから取るので、その前に付いた返信が
    // 範囲から外れる。履歴の取り直しは、決定的 ID で重複しない
    if let Some(ts) = progress.max_ts.as_deref().filter(|_| !progress.light) {
        query(
            &mut tx,
            "UPDATE slack_channels SET last_ts=$3,updated_at=now() WHERE team_id=$1 AND slack_channel_id=$2 \
             AND (last_ts IS NULL OR last_ts::numeric<$3::numeric) RETURNING json_build_object('ok',true)::text",
            &[&task.team_id, &task.slack_channel_id, ts],
        )
        .await?;
    }
    // API から取り込みを始めたチャンネルの最初の同期では、既存メンバーに過去ログが未読として大量に出ないよう、
    // 既読位置を取り込んだ過去ログの最新 (同期カーソルと、返信を含む取り込み済みの最新の投稿の新しいほう。
    // 取り込みを始めたあとに Zoo で投稿された分は含めない) まで進める。ZIP の取り込みと同じで、それより新しい投稿の未読は残る
    if is_initial(task) {
        query(
            &mut tx,
            "INSERT INTO channel_read_states(user_id,channel_id,last_read_at) \
             SELECT cu.user_id,cu.channel_id,m.latest FROM channel_user cu JOIN users u ON u.id=cu.user_id \
             CROSS JOIN (SELECT GREATEST((to_timestamp(last_ts::numeric) AT TIME ZONE 'UTC')::timestamp(3),\
               COALESCE((SELECT max(x.created_at) FROM messages x WHERE x.channel_id=$1 AND x.deleted_at IS NULL \
                 AND x.created_at<(SELECT (t.created_at AT TIME ZONE 'UTC') FROM slack_channel_syncs t \
                   WHERE t.team_id=$2 AND t.slack_channel_id=$3)),'-infinity'::timestamp)) AS latest \
             FROM slack_channels WHERE team_id=$2 AND slack_channel_id=$3 AND last_ts IS NOT NULL AND last_ts<>'0') m \
             WHERE cu.channel_id=$1 AND NOT u.is_deactivated \
             ON CONFLICT (user_id,channel_id) DO UPDATE \
             SET last_read_at=GREATEST(channel_read_states.last_read_at,EXCLUDED.last_read_at) \
             RETURNING json_build_object('ok',true)::text",
            &[&task.channel_id, &task.team_id, &task.slack_channel_id],
        )
        .await?;
    }
    // 次の同期でも返信を確かめるスレッドは、今回見つけたものと前回のものの、範囲内の新しいもの
    let mut known = progress.known.clone();
    let horizon = now_secs().saturating_sub(THREAD_WINDOW_SECS);
    known.retain(|ts| ts_key(ts).is_some_and(|(secs, _)| secs >= horizon));
    known.sort_by_key(|ts| std::cmp::Reverse(ts_key(ts)));
    known.dedup();
    known.truncate(MAX_THREADS);
    // 前回の同期の終わりのあとに連携した人がいれば、同期中に連携した可能性がある (投稿者・メンション先・リアクション
    // のどれでも、キャッシュしたプレースホルダのまま保存されている)。そのときだけ、ZIP の取り込みと同じ付け替え
    // (`reconcile_team`) をする。付け替えは全ワークスペース共通のロックを取り、チームの投稿本文も走査するので、
    // 連携の変わっていない無更新の同期では呼ばない。前回の終わりの日時は、下の UPDATE の前に読む
    let relinked = !query(
        &mut tx,
        "SELECT json_build_object('found',true)::text FROM slack_users su \
         JOIN slack_channel_syncs t ON t.team_id=su.team_id AND t.slack_channel_id=$2 \
         WHERE su.team_id=$1 AND su.linked AND (t.last_synced_at IS NULL OR su.updated_at>t.last_synced_at) LIMIT 1",
        &[&task.team_id, &task.slack_channel_id],
    )
    .await?
    .is_empty();
    let done = query(
        &mut tx,
        "UPDATE slack_channel_syncs SET running=false,phase='history',run_oldest=NULL,run_max_ts=NULL,\
         page_cursor=NULL,pending_threads='[]',known_threads=$3,attempts=0,last_error=NULL,\
         last_synced_at=now(),available_at=now()+make_interval(secs=>$4::integer),not_before=NULL,run_light=false,\
         lease_until=NULL,lease_token=NULL,updated_at=now() \
         WHERE team_id=$1 AND slack_channel_id=$2 AND lease_token=$5 \
         RETURNING json_build_object('ok',true)::text",
        &[
            &task.team_id,
            &task.slack_channel_id,
            &serde_json::to_string(&known).unwrap_or_else(|_| "[]".into()),
            &SYNC_INTERVAL_SECS.to_string(),
            &task.token,
        ],
    )
    .await?;
    if done.is_empty() {
        return Err(SyncError::LeaseLost);
    }
    tx.commit().await.map_err(AppError::from)?;
    // 付け替えは別のトランザクションで行う (ZIP の取り込みと同じ)。上の既読の行の書き込みがチャンネルの行を
    // 外部キーで読むので、同じトランザクションだと、そのあとでメンバー単位のロックを取ることになり、
    // ロックの順 (メンバー単位、チャンネルの行。#367) が逆になる
    // 取り込みで作ったチャンネルなら、所有者を Slack で作った人にそろえる (作った人の対応が後からできた場合も、
    // ここでそろう)。このチャンネルの 1 行だけを主キーで見るので、同期のたびに呼んでも軽い
    let mut tx = db.transaction().await.map_err(AppError::from)?;
    super::owner::apply(&mut tx, &task.team_id, &task.slack_channel_id).await?;
    tx.commit().await.map_err(AppError::from)?;
    if relinked {
        // 連携した人の投稿は、小さいトランザクションに分けて移す (連携の API では移さない)
        super::link::drain_team(&mut db, &task.team_id).await?;
    }
    Ok(Step::Done)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[ignore = "requires an explicitly configured disposable SLACK_IMPORT_TEST_DATABASE_URL"]
    #[tokio::test]
    async fn api_sync_serializes_with_channel_encryption() -> anyhow::Result<()> {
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
        let db = crate::db::init_db(&database_url).await?;
        let team = format!("TSYNC{}", uuid::Uuid::new_v4().simple());
        let slack_channel = format!("CSYNC{}", uuid::Uuid::new_v4().simple());
        let slack_user = format!("USYNC{}", uuid::Uuid::new_v4().simple());
        let user_id = uuid::Uuid::new_v4().to_string();
        let channel_id = uuid::Uuid::new_v4().to_string();
        let username = format!("sync_{}", uuid::Uuid::new_v4().simple());
        let result: anyhow::Result<()> = async {
        {
            let mut setup_db = db.clone();
            let mut tx = setup_db.transaction().await?;
            for (sql, params) in [
                (
                    "INSERT INTO users(id,user_name,display_name) VALUES($1,$2,'Before sync')",
                    vec![user_id.as_str(), username.as_str()],
                ),
                (
                    "INSERT INTO channels(id,channel_name,created_user_id,is_private,is_dm) VALUES($1,$2,$3,true,false)",
                    vec![channel_id.as_str(), username.as_str(), user_id.as_str()],
                ),
                (
                    "INSERT INTO slack_users(team_id,slack_user_id,user_id,linked,name,real_name) VALUES($1,$2,$3,false,$2,'')",
                    vec![team.as_str(), slack_user.as_str(), user_id.as_str()],
                ),
                (
                    "INSERT INTO slack_channels(team_id,slack_channel_id,channel_id,last_ts) VALUES($1,$2,$3,'0')",
                    vec![team.as_str(), slack_channel.as_str(), channel_id.as_str()],
                ),
                (
                    "INSERT INTO slack_channel_syncs(team_id,slack_channel_id,lease_token) VALUES($1,$2,$3)",
                    vec![team.as_str(), slack_channel.as_str(), "sync-test-lease"],
                ),
            ] {
                let mut statement = toasty::sql::statement(sql);
                for value in params {
                    statement = statement.bind(value);
                }
                statement.exec(&mut tx).await?;
            }
            tx.commit().await?;
        }

        // Reproduce the former profile-refresh/link inversion directly in
        // PostgreSQL so the regression records its 40P01 trigger condition.
        let (sync_connection, sync_driver) =
            tokio_postgres::connect(&database_url, tokio_postgres::NoTls).await?;
        tokio::spawn(sync_driver);
        let sync_pid: i32 = sync_connection
            .query_one("SELECT pg_backend_pid()", &[])
            .await?
            .get(0);
        let (sync_user_locked_tx, sync_user_locked_rx) = tokio::sync::oneshot::channel();
        let (sync_try_slack_tx, sync_try_slack_rx) = tokio::sync::oneshot::channel();
        let sync_team = team.clone();
        let sync_slack_user = slack_user.clone();
        let sync_user = user_id.clone();
        let baseline_profile = tokio::spawn(async move {
            let mut connection = sync_connection;
            let tx = connection.transaction().await?;
            tx.query_one("SELECT id FROM users WHERE id=$1 FOR NO KEY UPDATE", &[&sync_user])
                .await?;
            let _ = sync_user_locked_tx.send(());
            sync_try_slack_rx
                .await
                .map_err(|_| anyhow::anyhow!("profile update signal dropped"))?;
            let result = tx
                .execute(
                    "UPDATE slack_users SET name='sync-profile' WHERE team_id=$1 AND slack_user_id=$2",
                    &[&sync_team, &sync_slack_user],
                )
                .await;
            if result.is_ok() {
                tx.commit().await?;
            }
            result.map(|_| ()).map_err(anyhow::Error::from)
        });
        sync_user_locked_rx.await?;

        let (link_connection, link_driver) =
            tokio_postgres::connect(&database_url, tokio_postgres::NoTls).await?;
        tokio::spawn(link_driver);
        let link_pid: i32 = link_connection
            .query_one("SELECT pg_backend_pid()", &[])
            .await?
            .get(0);
        let (link_row_locked_tx, link_row_locked_rx) = tokio::sync::oneshot::channel();
        let (link_try_user_tx, link_try_user_rx) = tokio::sync::oneshot::channel();
        let link_team = team.clone();
        let link_slack_user = slack_user.clone();
        let link_user = user_id.clone();
        let baseline_link = tokio::spawn(async move {
            let mut connection = link_connection;
            let tx = connection.transaction().await?;
            tx.query_one(
                "SELECT pg_advisory_xact_lock(hashtextextended('slack-link',0))",
                &[],
            )
            .await?;
            tx.query_one(
                "SELECT team_id FROM slack_users WHERE team_id=$1 AND slack_user_id=$2 FOR UPDATE",
                &[&link_team, &link_slack_user],
            )
            .await?;
            let _ = link_row_locked_tx.send(());
            link_try_user_rx
                .await
                .map_err(|_| anyhow::anyhow!("link update signal dropped"))?;
            let result = tx
                .execute("UPDATE users SET display_name='Linked' WHERE id=$1", &[&link_user])
                .await;
            if result.is_ok() {
                tx.commit().await?;
            }
            result.map(|_| ()).map_err(anyhow::Error::from)
        });
        link_row_locked_rx.await?;
        let _ = sync_try_slack_tx.send(());
        let (observer, observer_driver) =
            tokio_postgres::connect(&database_url, tokio_postgres::NoTls).await?;
        tokio::spawn(observer_driver);
        tokio::time::timeout(Duration::from_secs(5), async {
            loop {
                let waiting: bool = observer
                    .query_one(
                        "SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE pid=$1 AND wait_event_type='Lock' AND $2=ANY(pg_blocking_pids(pid)))",
                        &[&sync_pid, &link_pid],
                    )
                    .await?
                    .get(0);
                if waiting {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
            Ok::<(), tokio_postgres::Error>(())
        })
        .await??;
        let _ = link_try_user_tx.send(());
        let (profile_result, link_result) = tokio::time::timeout(Duration::from_secs(5), async {
            tokio::join!(baseline_profile, baseline_link)
        })
        .await?;
        let profile_result = profile_result?;
        let link_result = link_result?;
        anyhow::ensure!(
            [&profile_result, &link_result].iter().any(|result| result
                .as_ref()
                .err()
                .and_then(|error| error.downcast_ref::<tokio_postgres::Error>())
                .and_then(tokio_postgres::Error::code)
                .is_some_and(|code| code.code() == "40P01")),
            "the former users->slack_users / slack_users->users order should reach PostgreSQL 40P01: {profile_result:?}, {link_result:?}"
        );

        // Show the real wait cycle from the former order: API sync held the
        // channel KEY SHARE lock before updating the profile, while conversion
        // held the user row and requested FOR UPDATE on the same channel.
        let (sync_connection, sync_driver) =
            tokio_postgres::connect(&database_url, tokio_postgres::NoTls).await?;
        tokio::spawn(sync_driver);
        let baseline_channel = channel_id.clone();
        let baseline_sync_user = user_id.clone();
        let (sync_locked_tx, sync_locked_rx) = tokio::sync::oneshot::channel();
        let (convert_user_locked_tx, convert_user_locked_rx) = tokio::sync::oneshot::channel();
        let baseline_sync = tokio::spawn(async move {
            let mut connection = sync_connection;
            let tx = connection.transaction().await?;
            tx.query_one(
                "SELECT id FROM channels WHERE id=$1 FOR KEY SHARE",
                &[&baseline_channel],
            )
            .await?;
            let _ = sync_locked_tx.send(());
            convert_user_locked_rx
                .await
                .map_err(|_| anyhow::anyhow!("conversion user-lock signal dropped"))?;
            let result = tx
                .execute(
                    "UPDATE users SET display_name='Old sync order' WHERE id=$1",
                    &[&baseline_sync_user],
                )
                .await;
            if result.is_ok() {
                tx.commit().await?;
            }
            result.map(|_| ()).map_err(anyhow::Error::from)
        });
        sync_locked_rx.await?;
        let (convert_connection, convert_driver) =
            tokio_postgres::connect(&database_url, tokio_postgres::NoTls).await?;
        tokio::spawn(convert_driver);
        let baseline_convert_user = user_id.clone();
        let baseline_convert_channel = channel_id.clone();
        let convert = tokio::spawn(async move {
            let mut connection = convert_connection;
            let tx = connection.transaction().await?;
            tx.query_one(
                "SELECT id FROM users WHERE id=$1 FOR NO KEY UPDATE",
                &[&baseline_convert_user],
            )
            .await?;
            let _ = convert_user_locked_tx.send(());
            let result = tx
                .query_one(
                    "SELECT id FROM channels WHERE id=$1 FOR UPDATE",
                    &[&baseline_convert_channel],
                )
                .await;
            if result.is_ok() {
                tx.commit().await?;
            }
            result.map(|_| ()).map_err(anyhow::Error::from)
        });
        let old_order_results = tokio::time::timeout(Duration::from_secs(5), async {
            tokio::join!(baseline_sync, convert)
        })
        .await?;
        let errors = [old_order_results.0?.err(), old_order_results.1?.err()];
        anyhow::ensure!(
            errors
                .iter()
                .flatten()
                .any(|error| {
                    let chain = format!("{error:#}");
                    chain.contains("40P01") || chain.contains("deadlock detected")
                }),
            "the former sync channel->user order should reach PostgreSQL 40P01: {errors:?}"
        );

        // The real store path resolves and locks message users first. Conversion
        // can then lock the channel and commit encryption; sync must recheck and
        // reject the plaintext write after it obtains the user row.
        let (convert_connection, convert_driver) =
            tokio_postgres::connect(&database_url, tokio_postgres::NoTls).await?;
        tokio::spawn(convert_driver);
        let convert_user = user_id.clone();
        let convert_channel = channel_id.clone();
        let (user_locked_tx, user_locked_rx) = tokio::sync::oneshot::channel();
        let (finish_convert_tx, finish_convert_rx) = tokio::sync::oneshot::channel();
        let convert = tokio::spawn(async move {
            let mut connection = convert_connection;
            let tx = connection.transaction().await?;
            tx.query_one(
                "SELECT id FROM users WHERE id=$1 FOR NO KEY UPDATE",
                &[&convert_user],
            )
            .await?;
            let _ = user_locked_tx.send(());
            finish_convert_rx
                .await
                .map_err(|_| anyhow::anyhow!("conversion release dropped"))?;
            tx.query_one(
                "SELECT id FROM channels WHERE id=$1 FOR UPDATE",
                &[&convert_channel],
            )
            .await?;
            tx.execute(
                "UPDATE channels SET encrypted=true WHERE id=$1",
                &[&convert_channel],
            )
            .await?;
            tx.commit().await?;
            Ok::<(), anyhow::Error>(())
        });
        user_locked_rx.await?;
        let message: SlackMessage = serde_json::from_value(serde_json::json!({
            "ts":"1710000000.000001", "user":slack_user, "text":"sync plaintext"
        }))?;
        let mut ctx = Context {
            team: team.clone(),
            users: HashMap::new(),
            profiles: HashMap::from([(
                slack_user.clone(),
                serde_json::from_value(serde_json::json!({
                    "id":slack_user, "name":"sync-user", "real_name":"Sync User",
                    "profile":{"display_name":"Updated by sync"}
                }))?,
            )]),
            fallback_names: HashMap::new(),
            channel_names: HashMap::new(),
            files: FilePolicy {
                token: false,
                max_size: 0,
                base_url: String::new(),
            },
            app_id: None,
        };
        let mut slack = Slack {
            client: reqwest::Client::new(),
            base: "http://127.0.0.1:9".into(),
            key: [0; 32],
            tokens: vec![(user_id.clone(), "unused".into())],
            index: 0,
        };
        let task = Task {
            team_id: team.clone(),
            slack_channel_id: slack_channel.clone(),
            channel_id: channel_id.clone(),
            private: true,
            deleted: false,
            encrypted: false,
            last_ts: Some("0".into()),
            synced: false,
            token: "sync-test-lease".into(),
            attempts: 0,
            running: true,
            phase: "history".into(),
            run_oldest: Some("0".into()),
            run_max_ts: None,
            page_cursor: None,
            pending_threads: "[]".into(),
            known_threads: "[]".into(),
            token_user_id: Some(user_id.clone()),
            swept_recent: false,
            run_light: false,
            recheck_due: false,
            creator: None,
        };
        let progress = Progress {
            phase: "history".into(),
            oldest: "0".into(),
            max_ts: Some(message.ts.clone()),
            cursor: None,
            pending: Vec::new(),
            known: Vec::new(),
            swept_now: false,
            light: false,
        };
        let (store_tx, store_rx) = tokio::sync::oneshot::channel();
        let store_db = db.clone();
        let store_task = task;
        let store_progress = progress;
        let (store_started_tx, store_started_rx) = tokio::sync::oneshot::channel();
        let store = tokio::spawn(async move {
            let mut store_db = store_db;
            let _ = store_started_tx.send(());
            let result = store(
                &mut slack,
                &mut ctx,
                &store_task,
                true,
                &store_progress,
                &[message],
                &mut store_db,
            )
            .await;
            let mapped = match result {
                Ok(()) => Ok(()),
                Err(SyncError::Failed(message)) => Err(message),
                Err(SyncError::RateLimited(secs)) => Err(format!("RateLimited({secs})")),
                Err(SyncError::NoAccess(message)) => Err(format!("NoAccess({message})")),
                Err(SyncError::InvalidCursor) => Err("InvalidCursor".into()),
                Err(SyncError::LeaseLost) => Err("LeaseLost".into()),
                Err(SyncError::TargetChanged) => Err("TargetChanged".into()),
                Err(SyncError::PrivateTargetViolation) => Err("PrivateTargetViolation".into()),
                Err(SyncError::PrivacyCheckFailed(message)) => {
                    Err(format!("PrivacyCheckFailed({message})"))
                }
            };
            let _ = store_tx.send(mapped);
            Ok::<(), anyhow::Error>(())
        });
        store_started_rx.await?;
        tokio::task::yield_now().await;
        let _ = finish_convert_tx.send(());
        let store_result = tokio::time::timeout(Duration::from_secs(5), store_rx).await??;
        anyhow::ensure!(
            matches!(store_result, Err(ref message) if message.contains("E2EE_PLAINTEXT_FORBIDDEN")),
            "sync should reject the channel after encryption with E2EE_PLAINTEXT_FORBIDDEN, got {store_result:?}"
        );
        tokio::time::timeout(Duration::from_secs(5), convert).await???;
        tokio::time::timeout(Duration::from_secs(5), store).await???;

        let mut verify_db = db.clone();
        let mut verify = verify_db.transaction().await?;
        let rows = query(&mut verify, "SELECT json_build_object('encrypted',c.encrypted,'messages',(SELECT count(*) FROM messages WHERE channel_id=c.id))::text FROM channels c WHERE id=$1", &[&channel_id]).await?;
        verify.commit().await?;
        anyhow::ensure!(
            rows.len() == 1 && rows[0]["encrypted"] == true && rows[0]["messages"] == 0,
            "sync inserted plaintext after encryption: {rows:?}"
        );

        Ok(())
        }
        .await;
        let cleanup_result: anyhow::Result<()> = async {
            let mut cleanup_db = db.clone();
            let mut cleanup = cleanup_db.transaction().await?;
            crate::slack::worker::exec(
                &mut cleanup,
                "DELETE FROM messages WHERE channel_id=$1",
                &[&channel_id],
            )
            .await?;
            crate::slack::worker::exec(
                &mut cleanup,
                "DELETE FROM slack_channels WHERE team_id=$1",
                &[&team],
            )
            .await?;
            crate::slack::worker::exec(
                &mut cleanup,
                "DELETE FROM slack_users WHERE team_id=$1",
                &[&team],
            )
            .await?;
            crate::slack::worker::exec(
                &mut cleanup,
                "DELETE FROM channels WHERE id=$1",
                &[&channel_id],
            )
            .await?;
            crate::slack::worker::exec(&mut cleanup, "DELETE FROM users WHERE id=$1", &[&user_id])
                .await?;
            cleanup.commit().await?;
            Ok(())
        }
        .await;
        cleanup_result?;
        result
    }

    #[test]
    fn compares_timestamps_numerically() {
        assert!(ts_key("1700000000.000100") < ts_key("1700000000.000200"));
        assert!(ts_key("1700000000.5") > ts_key("1700000000.4999"));
        assert!(ts_key("1700000001") > ts_key("1700000000.999999"));
        assert_eq!(ts_key("1;DROP"), None);
        assert_eq!(
            max_ts(Some("1700000000.000100".into()), "1700000000.000200").as_deref(),
            Some("1700000000.000200")
        );
        assert_eq!(
            max_ts(Some("1700000000.000200".into()), "1700000000.000100").as_deref(),
            Some("1700000000.000200")
        );
        assert_eq!(max_ts(None, "17x"), None);
    }
}
