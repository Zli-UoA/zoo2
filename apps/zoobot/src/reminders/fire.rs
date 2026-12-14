//! リマインダーのループ（発火・通知・保守）。
//!
//! - **構成**: [`run`] は、発火のループ（期限の確定と投稿）・通知のループ（未送信の通知の送信）・保守の
//!   ループ（保持期間の削除・許可の取り消しと取り消し直し・作れなかった作成の許可の片付け。起動の直後と
//!   [`MAINTENANCE`] ごと）を別のタスクで動かす。発火のループは、通知の DM や取り消しの応答を待たない
//!   （遅い・多い取り消しで、期限の来たリマインダーを遅らせない）。扱う行は別で、取り出しは
//!   `FOR UPDATE SKIP LOCKED` とリースで分けるので、並べても二重に送らない。3 つは [`JoinSet`] で持ち、
//!   [`run`] が打ち切られると一緒に打ち切られる。
//! - **必要性**: 期限は zoobot の DB にしか無く、Zoo からは何も届かないので、zoobot が時刻を見て動く。
//! - **頻度**: 次の期限（`min(due_at)`）か発火の再試行（`min(next_attempt_at)`）まで眠る（通知のループは
//!   未送信の通知の `min(next_attempt_at)` まで）。どれも索引の先頭 1 行で求める。眠る長さは最大 [`MAX_SLEEP`]（ほかのプロセスが足した行・時計のずれに追いつく）。
//!   作成・スヌーズでは [`Notify`] で起こす。期限の来た行が残っている間は、待たずに続ける。
//! - **接続との連動**: WebSocket が接続している間だけ確定・投稿する（`connected`）。切断中（SDK が
//!   再接続している間）は待ち、Zoo の障害の間に投稿の失敗を数えて再試行の上限を使い切らない。
//! - **停止条件**: Zoo との接続（セッション）が終わったとき（切断・資格情報の失効・停止）。新しい発火を
//!   取らずに抜け、投稿中のものは終わるまで待つ（呼び出し側が `ZOOBOT_SHUTDOWN_GRACE_SECONDS` で打ち切る）。
//!   打ち切られた投稿はリース（[`store::LEASE_SECONDS`]）が切れた後に、同じ ID で投稿し直す（冪等）。
//! - **再試行**: 通信の失敗・5xx・429 は、30 秒から倍にして最大 1 時間の間隔で、最大
//!   [`store::MAX_ATTEMPTS`] 回。試行の回数は、投稿を試して結果が出たときに数える（取り出しただけで
//!   停止したものは数えない）。4xx（チャンネルが見えなくなった、許可の取り消しなど）は試し直さず、
//!   作成者の DM に知らせる。チャンネル宛ては、そのリマインダーを止める（完了にする）。発火を `failed` に
//!   するのと同じトランザクションで、リマインダーを止め、作成者への通知を未送信として残す
//!   （`reminder_notices`）。通知は送れたら消し、一時的な失敗・送る前の停止からは、通知のループが同じ ID で
//!   再試行する（元の発火は投稿し直さない。上限は発火と同じ）。
//! - **App の再承認待ち**: Zoo が 403 `APP_PENDING_APPROVAL` を返したら、停止・切断と同じく試行の回数に数えず、
//!   失敗にも通知にもしない。発火・通知はリースが切れた後に取り直し、承認の後に同じ ID で送る（接続は
//!   `awaiting_approval` で待ち、その間は取り出さない）。同じ回の残りも送らない。
//! - **DM が変わったとき**: 保存した Bot DM への投稿が 403・404 なら、DM を開き直して 1 回だけ試し直す
//!   （再承認待ちの 403 は除く）。同じ DM に Bot が戻った（App の無効化と再承認の後）なら、同じチャンネルに
//!   元のメッセージ ID で送る。別の DM になったなら、開き直したチャンネルとメッセージ ID（前の ID と
//!   チャンネルから決める）を発火の行に保存するので、その後の再試行も新しいチャンネルに同じ ID で送る。

use std::sync::Arc;
use std::time::Duration;

use jiff::Timestamp;
use tokio::sync::watch;
use tokio::task::JoinSet;
use tokio_util::sync::CancellationToken;
use uuid::Uuid;
use zoo_app_sdk::{Error as SdkError, PostContext, PostMessage, ZooApp};

use super::model::TargetKind;
use super::render;
use super::store::{self, Confirmed, Fire, Notice, Reminder};
use super::{
    HandleError, Reminders, ReopenedDm, dm_unusable, is_permanent, retry_grant_revocations,
    revoke_grants, show_components,
};
use crate::zoo_error::awaiting_approval;

/// 眠る長さの上限。
pub const MAX_SLEEP: Duration = Duration::from_secs(30);
/// 1 回の確定で取る期限の数。
const CONFIRM_BATCH: i64 = 100;
/// 1 回に取り出す投稿の数。
const POST_BATCH: i64 = 20;
/// DB の失敗の後に待つ長さ。
const DB_RETRY: Duration = Duration::from_secs(5);
/// 1 回に送る、未送信の通知の数。
const NOTICE_BATCH: i64 = 20;
/// 保守（保持期間を過ぎた行の削除・投稿許可の取り消し直し）の間隔。
const MAINTENANCE: Duration = Duration::from_secs(600);

/// 期限の来た行の、本文と次の規則どおりの回を決める。遅れて確定したとき（zoobot が止まっていた）は、
/// 過ぎた回をまとめて 1 回にし、次の回は今より後にする。
pub fn confirm(r: &Reminder, fire_at: Timestamp, now: Timestamp) -> Confirmed {
    let next_fire_at = r
        .rule
        .as_ref()
        .and_then(|s| s.to_recurrence())
        .and_then(|rec| {
            let after = r.next_fire_at.map_or(now, |n| n.max(now));
            rec.next_after(after).map(|z| z.timestamp())
        });
    Confirmed {
        content: render::fire_content(r, fire_at, now),
        next_fire_at,
    }
}

/// 発火・通知・保守のループを、別々のタスクで動かす。`stop` が取り消されるまで動く。`connected` が false の間
/// （WebSocket の切断中）は、どのループも Zoo に送らずに待つ。
///
/// 3 つを分けるのは、Zoo への送信が遅いとき（失敗の通知の DM、投稿許可の取り消しを 1 件ずつ送る保守）に、期限の
/// 来たリマインダーの投稿を待たせないため。どのループも同じ `stop` で止まり、このタスクが打ち切られる（`abort`）と
/// [`JoinSet`] を捨てるので、3 つとも打ち切られる（セッションごとに 1 回だけ呼ぶので、二重には動かない）。
pub async fn run(
    reminders: Arc<Reminders>,
    app: ZooApp,
    stop: CancellationToken,
    connected: watch::Receiver<bool>,
) {
    let mut tasks = JoinSet::new();
    tasks.spawn(fire_loop(
        reminders.clone(),
        app.clone(),
        stop.clone(),
        connected.clone(),
    ));
    tasks.spawn(notice_loop(
        reminders.clone(),
        app.clone(),
        stop.clone(),
        connected.clone(),
    ));
    tasks.spawn(maintenance_loop(reminders, app, stop, connected));
    while let Some(result) = tasks.join_next().await {
        if let Err(error) = result
            && error.is_panic()
        {
            tracing::error!("a zoobot reminder loop panicked");
        }
    }
}

/// 接続するまで待つ。止まった・送り手（セッション）が無くなったら false。
async fn wait_connected(stop: &CancellationToken, connected: &mut watch::Receiver<bool>) -> bool {
    if *connected.borrow_and_update() {
        return !stop.is_cancelled();
    }
    tokio::select! {
        _ = stop.cancelled() => false,
        changed = connected.wait_for(|c| *c) => changed.is_ok() && !stop.is_cancelled(),
    }
}

/// 眠る長さ（次の時刻まで、最大 [`MAX_SLEEP`]）。
fn sleep_until(next: Result<Option<Timestamp>, sqlx::Error>) -> Duration {
    match next {
        Ok(Some(at)) => {
            let ms = at.as_millisecond() - Timestamp::now().as_millisecond();
            Duration::from_millis(ms.max(0) as u64).min(MAX_SLEEP)
        }
        Ok(None) => MAX_SLEEP,
        Err(_) => DB_RETRY,
    }
}

/// 期限の確定と発火の投稿。
async fn fire_loop(
    reminders: Arc<Reminders>,
    app: ZooApp,
    stop: CancellationToken,
    mut connected: watch::Receiver<bool>,
) {
    let wake = reminders.wake();
    while wait_connected(&stop, &mut connected).await {
        let busy = match tick(&reminders, &app, &stop, &connected).await {
            Ok(busy) => busy,
            Err(error) => {
                tracing::warn!(error = %error, "zoobot could not process reminders; retrying");
                tokio::select! {
                    _ = stop.cancelled() => break,
                    _ = tokio::time::sleep(DB_RETRY) => continue,
                }
            }
        };
        if busy {
            continue;
        }
        let sleep = sleep_until(reminders.store().next_wake().await);
        tokio::select! {
            _ = stop.cancelled() => break,
            _ = wake.notified() => {}
            // 送り手（セッション）が無くなったら止まる。
            changed = connected.changed() => if changed.is_err() { break },
            _ = tokio::time::sleep(sleep) => {}
        }
    }
}

/// 未送信の通知（発火をあきらめたときの失敗の通知、再承認待ちで続けられなかった操作の知らせ、一時的な失敗・
/// 送る前の停止で残ったもの）を送る。元の発火は投稿し直さない。
async fn notice_loop(
    reminders: Arc<Reminders>,
    app: ZooApp,
    stop: CancellationToken,
    mut connected: watch::Receiver<bool>,
) {
    let wake = reminders.notice_wake();
    while wait_connected(&stop, &mut connected).await {
        let busy = match send_notices(&reminders, &app, &stop, &connected).await {
            Ok(busy) => busy,
            Err(error) => {
                tracing::warn!(error = %error, "zoobot could not send reminder notices; retrying");
                tokio::select! {
                    _ = stop.cancelled() => break,
                    _ = tokio::time::sleep(DB_RETRY) => continue,
                }
            }
        };
        if busy {
            continue;
        }
        let sleep = sleep_until(reminders.store().next_notice_wake().await);
        tokio::select! {
            _ = stop.cancelled() => break,
            _ = wake.notified() => {}
            changed = connected.changed() => if changed.is_err() { break },
            _ = tokio::time::sleep(sleep) => {}
        }
    }
}

/// 保守（セッションの始めに 1 回、その後 [`MAINTENANCE`] ごと）。
async fn maintenance_loop(
    reminders: Arc<Reminders>,
    app: ZooApp,
    stop: CancellationToken,
    mut connected: watch::Receiver<bool>,
) {
    let mut next = tokio::time::Instant::now();
    loop {
        tokio::select! {
            _ = stop.cancelled() => break,
            _ = tokio::time::sleep_until(next) => {}
        }
        if !wait_connected(&stop, &mut connected).await {
            break;
        }
        maintain(&reminders, &app, &stop, &connected).await;
        next = tokio::time::Instant::now() + MAINTENANCE;
    }
}

/// 期限を確定し、投稿を 1 回分処理する。まだ残っているなら true。
async fn tick(
    reminders: &Reminders,
    app: &ZooApp,
    stop: &CancellationToken,
    connected: &watch::Receiver<bool>,
) -> Result<bool, sqlx::Error> {
    // 停止・切断されていたら何もしない。確定は DB の中だけで済むが、取り出し（リース）は送れるときだけにする。
    if halted(stop, connected) {
        return Ok(false);
    }
    let store = reminders.store();
    let now = Timestamp::now();
    let confirmed = store
        .confirm_due(now, CONFIRM_BATCH, |r, at| confirm(r, at, now))
        .await?;
    if confirmed > 0 {
        reminders
            .metrics()
            .reminder_confirmed
            .inc_by(confirmed as u64);
    }
    // 確定を待つ間に停止・切断されたら、発火にリースを付けない（付けると、再接続してもリースが切れるまで
    // 届かない）。確定した発火は `pending` のまま、再接続後すぐに取り出す。
    if halted(stop, connected) {
        return Ok(false);
    }
    let fires = store.claim_fires(POST_BATCH).await?;
    let claimed = fires.len();
    for fire in fires {
        if halted(stop, connected) {
            // 取り出したが投稿しない分は、リースが切れた後に再試行される（試行の回数には数えない）。
            break;
        }
        if post_while(reminders, app, &fire, stop, connected).await? == Posted::Paused {
            // 再承認待ち。残りも同じ答えになるので送らず、リースの後に取り直す（回数には数えない）。
            return Ok(false);
        }
    }
    Ok(confirmed as i64 == CONFIRM_BATCH || claimed as i64 == POST_BATCH)
}

/// 投稿の失敗の扱い。
enum Failure {
    /// 時間をおいて試し直す。
    Retry(String),
    /// 試し直しても直らない。
    Permanent(String),
    /// App が再承認を待っている（403 `APP_PENDING_APPROVAL`）。承認の後に通るので、試行の回数に数えない。
    Paused(String),
}

/// [`post_while`] の結果。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Posted {
    /// 記録した（投稿できた・再試行の予約・失敗）、または停止・切断で持ち越した。
    Done,
    /// App が再承認を待っている。試行の回数に数えずに持ち越した。
    Paused,
}

fn classify(error: &HandleError) -> Failure {
    match error {
        HandleError::Db(_) => Failure::Retry("db".into()),
        HandleError::Zoo(error) => {
            let code = error.api().and_then(|e| e.code()).unwrap_or("").to_owned();
            match error.status() {
                Some(_) if awaiting_approval(error) => Failure::Paused(code),
                Some(status) if is_permanent(error) => {
                    Failure::Permanent(format!("{status} {code}").trim().to_owned())
                }
                Some(status) => Failure::Retry(format!("{status} {code}").trim().to_owned()),
                None => Failure::Retry(sdk_kind(error).into()),
            }
        }
    }
}

fn sdk_kind(error: &SdkError) -> &'static str {
    match error {
        SdkError::Http(_) => "http",
        SdkError::RetryLimit => "retry_limit",
        SdkError::Refresh(_) | SdkError::RefreshWith(_) | SdkError::RefreshAborted => "refresh",
        _ => "other",
    }
}

/// 試行 `attempts` 回目の後に待つ秒数（30 秒から倍にして最大 1 時間）。
pub fn backoff_seconds(attempts: i32) -> i64 {
    let exponent = attempts.saturating_sub(1).clamp(0, 7) as u32;
    (30i64 << exponent).min(3600)
}

/// 停止を求められた・Zoo との接続が切れた（新しい送信を始めない。送信中のものの一時的な失敗は数えない）。
fn halted(stop: &CancellationToken, connected: &watch::Receiver<bool>) -> bool {
    stop.is_cancelled() || !*connected.borrow()
}

/// 取り出した発火を 1 件投稿し、結果を記録する（停止・切断を見ない。テストと単発の呼び出し用）。
pub async fn post(reminders: &Reminders, app: &ZooApp, fire: &Fire) -> Result<Posted, sqlx::Error> {
    let (_keep, connected) = watch::channel(true);
    post_while(reminders, app, fire, &CancellationToken::new(), &connected).await
}

/// 取り出した発火を 1 件投稿し、結果を記録する。投稿の間に停止・切断され、結果が一時的な失敗なら、
/// 試行の回数に数えずにリースに任せる（切断による失敗で上限を使い切らない）。Zoo の答え（4xx）は数える。
/// ただし App の再承認待ち（403 `APP_PENDING_APPROVAL`）は数えず、失敗にも通知にもしない（[`Posted::Paused`]）。
/// あきらめたときの通知は、ここでは送らない（`tick` の通知の送信が、停止・切断を確かめてから送る）。
pub async fn post_while(
    reminders: &Reminders,
    app: &ZooApp,
    fire: &Fire,
    stop: &CancellationToken,
    connected: &watch::Receiver<bool>,
) -> Result<Posted, sqlx::Error> {
    let store = reminders.store();
    let metrics = reminders.metrics();
    // 取り出した後に完了・削除されたもの、受け取る人が作成者をブロックしたものは届けない（どの宛先でも、
    // 投稿を始める直前に確かめる）。
    if store.skip_before_post(fire).await? {
        metrics
            .reminder_fires
            .with_label_values(&["cancelled"])
            .inc();
        return Ok(Posted::Done);
    }
    match deliver(reminders, app, fire).await {
        // 本文は届いたが、ボタンを一時的な失敗で付けられなかった。本文の投稿の失敗とは分ける: 失敗の通知は
        // 出さない（届いているので、作成者が作り直すと二重に届く）。試行の上限までは、ボタンだけを付け直す
        // （本文を投稿できたことは、再試行の予約と同じ更新でも記録する。直後の記録が失敗していても残る）。
        // 上限ならボタン無しで投稿できたことにする。
        Err(Delivery::Buttons(error)) => {
            let (reason, paused) = match classify(&error) {
                Failure::Retry(reason) | Failure::Permanent(reason) => (reason, false),
                Failure::Paused(reason) => (reason, true),
            };
            if paused || halted(stop, connected) {
                tracing::info!(
                    reminder_id = %fire.reminder_id,
                    reason = %reason,
                    "zoobot was interrupted while adding buttons; retrying after the lease"
                );
                // 試行の回数には数えないが、本文が届いたことは残す（先の記録が失敗していたら、もう一度だけ試す。
                // ここでも失敗したら、リースの後に同じ ID で投稿し直す）。
                if !fire.body_posted
                    && let Err(error) = store.fire_body_posted(fire).await
                {
                    tracing::warn!(
                        reminder_id = %fire.reminder_id,
                        error = %error,
                        "zoobot could not record a posted reminder body"
                    );
                }
                return Ok(if paused { Posted::Paused } else { Posted::Done });
            }
            if fire.attempts + 1 >= store::MAX_ATTEMPTS {
                tracing::warn!(
                    reminder_id = %fire.reminder_id,
                    reason = %reason,
                    "zoobot posted a reminder but could not add its buttons; giving up on the buttons"
                );
                store.fire_posted(fire).await?;
                metrics.reminder_fires.with_label_values(&["posted"]).inc();
            } else {
                tracing::info!(
                    reminder_id = %fire.reminder_id,
                    reason = %reason,
                    "zoobot posted a reminder but could not add its buttons; retrying"
                );
                store
                    .fire_failed(
                        fire,
                        &format!("buttons {reason}"),
                        Some(backoff_seconds(fire.attempts + 1)),
                        None,
                        true,
                        false,
                    )
                    .await?;
                metrics.reminder_fires.with_label_values(&["retry"]).inc();
            }
        }
        Ok(()) => {
            store.fire_posted(fire).await?;
            metrics.reminder_fires.with_label_values(&["posted"]).inc();
            if let Ok(at) = Timestamp::from_microsecond(fire.fire_at_us) {
                let delay = Timestamp::now().duration_since(at).as_secs_f64().max(0.0);
                metrics.reminder_fire_delay.observe(delay);
            }
        }
        Err(delivery @ (Delivery::Post(_) | Delivery::Body(_))) => {
            // 本文の POST を送った後に答えを読めなかった（届いたかもしれない）か。
            let (error, maybe_posted) = match delivery {
                Delivery::Body(error) => {
                    let maybe = maybe_posted(&error);
                    (HandleError::from(error), maybe)
                }
                Delivery::Post(error) | Delivery::Buttons(error) => (error, false),
            };
            let (reason, retry) = match classify(&error) {
                Failure::Retry(reason) if halted(stop, connected) => {
                    tracing::info!(
                        reminder_id = %fire.reminder_id,
                        reason = %reason,
                        "zoobot was interrupted while posting a reminder; retrying after the lease"
                    );
                    return Ok(Posted::Done);
                }
                Failure::Paused(reason) => {
                    // 届いた可能性（500 などの後）は、ここでは答えが 403 なので無い。前の試行の記録は残る。
                    tracing::info!(
                        reminder_id = %fire.reminder_id,
                        reason = %reason,
                        "zoobot is awaiting approval in Zoo; keeping the reminder for after the approval"
                    );
                    metrics.reminder_fires.with_label_values(&["paused"]).inc();
                    return Ok(Posted::Paused);
                }
                Failure::Retry(reason) => (reason, Some(backoff_seconds(fire.attempts + 1))),
                Failure::Permanent(reason) => (reason, None),
            };
            // あきらめるなら、作成者への通知（理由）を、発火を failed にするのと同じトランザクションで残す。
            let (status, code) = match &error {
                HandleError::Zoo(e) => (e.status(), e.api().and_then(|a| a.code())),
                HandleError::Db(_) => (None, None),
            };
            // 前の試行かこの試行で届いた可能性があるなら、届かなかったと言い切らない。再試行するなら、
            // 届いた可能性を同じ更新で残す（後の試行の答えで言い切らない）。
            let unsure = fire.unsure || maybe_posted;
            let notice = render::failure_notice(fire.kind, fire.number, unsure, status, code);
            let failed = store
                .fire_failed(fire, &reason, retry, notice.as_deref(), false, maybe_posted)
                .await?;
            tracing::warn!(
                reminder_id = %fire.reminder_id,
                attempts = fire.attempts,
                reason = %reason,
                failed,
                "zoobot could not post a reminder"
            );
            metrics
                .reminder_fires
                .with_label_values(&[if failed { "failed" } else { "retry" }])
                .inc();
            if failed && notice.is_some() {
                // 通知のループが送る（停止・切断を確かめてから）。
                reminders.notice_wake().notify_one();
            }
        }
    }
    Ok(Posted::Done)
}

/// 発火を届けられなかった理由。
enum Delivery {
    /// 本文の投稿の前（DM を開く・DB）で失敗した。本文は送っていない。
    Post(HandleError),
    /// 本文の POST が失敗した。答えを読めなかったなら、Zoo が保存した可能性がある（[`maybe_posted`]）。
    Body(SdkError),
    /// 本文は投稿したが、ボタンを一時的な失敗で付けられなかった（永続的な拒否は `show_components` が済ませる）。
    Buttons(HandleError),
}

impl<E: Into<HandleError>> From<E> for Delivery {
    fn from(error: E) -> Self {
        Delivery::Post(error.into())
    }
}

/// 本文の POST の失敗のうち、Zoo が保存した可能性を消せないもの（安全側に倒す）。
///
/// - 接続できた後の通信の失敗（応答の途切れ・時間切れ・本文の読み取りの失敗）: 送った後かもしれない。
///   接続そのものの失敗（拒否・DNS・TLS。`is_connect`）だけは、送っていないと言える。
/// - 2xx の応答の JSON を読めなかった（`Decode`）: 保存された。
/// - 500・502・504: Zoo の処理の後に、Zoo か前段のプロキシーが失敗を返したかもしれない。
///
/// 4xx・429・503 の答え、401・429 の再試行の使い切り、資格情報の更新の失敗は、保存していないと言える。
fn maybe_posted(error: &SdkError) -> bool {
    match error {
        SdkError::Http(error) => !error.is_connect(),
        SdkError::Decode(_) => true,
        SdkError::Api(_) => matches!(error.status(), Some(500 | 502 | 504)),
        _ => false,
    }
}

async fn deliver(reminders: &Reminders, app: &ZooApp, fire: &Fire) -> Result<(), Delivery> {
    if fire.kind == TargetKind::Channel {
        let channel = fire.target_channel_id.clone().unwrap_or_default();
        let post = |grant: Option<&String>| {
            let mut message =
                PostMessage::new(&channel, &fire.content).with_id(fire.message_id.to_string());
            if let Some(grant) = grant {
                message = message.with_context(PostContext::GrantId(grant.clone()));
            }
            app.post_message(message)
        };
        return match post(fire.post_grant_id.as_ref()).await {
            Ok(_) => Ok(()),
            // 取り出した後に、同じ作成者の新しいチャンネル宛てで許可が差し替わり、古い許可が取り消された。
            // いまの許可が違えば、それで同じ発火を 1 回だけ送り直す。
            Err(error) if error.api().and_then(|e| e.code()) == Some("APP_GRANT_REVOKED") => {
                let current = reminders
                    .store()
                    .current_grant(&fire.creator_id, &channel)
                    .await?;
                match current {
                    Some(grant) if Some(&grant) != fire.post_grant_id.as_ref() => {
                        post(Some(&grant)).await.map_err(Delivery::Body)?;
                        Ok(())
                    }
                    _ => Err(Delivery::Body(error)),
                }
            }
            Err(error) => Err(Delivery::Body(error)),
        };
    }
    let store = reminders.store();
    let buttons = |id: String| async move {
        // ボタンを付ける前に投稿が消されたなど、永続的に拒まれたら投稿できたことにする（失敗にすると、届いた
        // 発火を「投稿できなかった」と知らせてしまう）。一時的な失敗は、ボタンだけを再試行する。
        show_components(app, &id, &render::fire_buttons(fire.kind, fire.reminder_id))
            .await
            .map_err(|error| Delivery::Buttons(error.into()))
    };
    // 本文は前の試行で投稿できた: 投稿し直さず（その失敗で発火をあきらめない）、ボタンだけを付ける。
    if fire.body_posted {
        return buttons(fire.message_id.to_string()).await;
    }
    // 本文は届いた。記録してからボタンを付ける（記録に失敗しても、本文の投稿の失敗にはしない）。
    let finish = |id: String| async move {
        store
            .fire_body_posted(fire)
            .await
            .map_err(|error| Delivery::Buttons(error.into()))?;
        buttons(id).await
    };
    let user = fire.target_user_id.as_deref().unwrap_or_default();
    let channel = match &fire.channel_id {
        Some(channel) => channel.clone(),
        None => {
            let channel = reminders.dm(app, user).await?;
            store.set_fire_channel(fire, &channel).await?;
            channel
        }
    };
    let id = fire.message_id.to_string();
    let id = match app
        .post_message(PostMessage::new(&channel, &fire.content).with_id(&id))
        .await
    {
        Ok(_) => id,
        Err(error) if dm_unusable(&error) => {
            // 保存した DM が使えない（App の無効化と再承認で Bot が外れた・DM が変わったなど）。開き直して
            // 1 回だけ試す。同じ DM に Bot が戻ったなら、同じチャンネルに元の ID で送り直す。
            let reopened = match reminders.reopen_dm(app, user, &channel).await? {
                ReopenedDm::Restored => {
                    app.post_message(PostMessage::new(&channel, &fire.content).with_id(&id))
                        .await
                        .map_err(Delivery::Body)?;
                    return finish(id).await;
                }
                ReopenedDm::Moved(reopened) => reopened,
            };
            let moved = Uuid::new_v5(&fire.message_id, reopened.as_bytes());
            store.move_fire_channel(fire, &reopened, moved).await?;
            let moved = moved.to_string();
            app.post_message(PostMessage::new(&reopened, &fire.content).with_id(&moved))
                .await
                .map_err(Delivery::Body)?;
            moved
        }
        Err(error) => return Err(Delivery::Body(error)),
    };
    finish(id).await
}

/// 未送信の失敗の通知を、送る時刻の来たものから送る。取り出した数が上限なら true（まだ残っている）。
///
/// - 送れたら行を消す。送った後、消す前に止まっても、同じ ID（通知の ID の元と送るチャンネルから決める）で
///   送り直すので、Zoo が二重を見分ける（409 は送れたとみなす）。
/// - 一時的な失敗（通信・5xx・429）は、発火と同じく 30 秒から倍にして最大 1 時間の間隔で、最大
///   [`store::MAX_ATTEMPTS`] 回試す。4xx（DM を開けない・送れない）と上限に達したものは、ログに残して行を消す。
/// - 停止・切断されていたら取り出さず、取り出した後も各通知の直前に確かめて、送っていない分は試行の回数に
///   数えずにリース（[`store::LEASE_SECONDS`]）に任せる。送信中に停止・切断され、結果が一時的な失敗なら、
///   それも数えない（発火と同じ規則。切断による失敗で上限を使い切って、通知を消さない）。
pub async fn send_notices(
    reminders: &Reminders,
    app: &ZooApp,
    stop: &CancellationToken,
    connected: &watch::Receiver<bool>,
) -> Result<bool, sqlx::Error> {
    if halted(stop, connected) {
        return Ok(false);
    }
    let store = reminders.store();
    let notices = store.claim_notices(NOTICE_BATCH).await?;
    let claimed = notices.len();
    for notice in notices {
        if halted(stop, connected) {
            // 取り出したが送らない分は、リースが切れた後に取り直す（試行の回数には数えない）。
            return Ok(false);
        }
        match deliver_notice(reminders, app, &notice).await {
            Ok(()) => store.notice_done(&notice).await?,
            Err(error) => {
                let (reason, retry) = match classify(&error) {
                    Failure::Retry(reason) if halted(stop, connected) => {
                        tracing::info!(
                            reason = %reason,
                            "zoobot was interrupted while telling a creator; retrying after the lease"
                        );
                        return Ok(false);
                    }
                    // 再承認待ち: 数えずにリースに任せ、残りも送らない（承認の後に同じ ID で送る）。
                    Failure::Paused(reason) => {
                        tracing::info!(
                            reason = %reason,
                            "zoobot is awaiting approval in Zoo; keeping the notice for after the approval"
                        );
                        return Ok(false);
                    }
                    Failure::Retry(reason) => (reason, Some(backoff_seconds(notice.attempts + 1))),
                    Failure::Permanent(reason) => (reason, None),
                };
                let gave_up = store.notice_failed(&notice, retry).await?;
                tracing::warn!(
                    attempts = notice.attempts + 1,
                    reason = %reason,
                    gave_up,
                    "zoobot could not tell the creator about a failed reminder"
                );
            }
        }
    }
    Ok(claimed as i64 == NOTICE_BATCH)
}

async fn deliver_notice(
    reminders: &Reminders,
    app: &ZooApp,
    notice: &Notice,
) -> Result<(), HandleError> {
    // ID は通知の ID の元と送るチャンネルから決める（開き直した DM に送った後に止まって試し直しても、
    // 最初から開き直した DM を選ぶので同じ ID になる）。
    let id = |dm: &str| Uuid::new_v5(&notice.id, dm.as_bytes());
    let post = |dm: &str| {
        app.post_message(PostMessage::new(dm, notice.content.clone()).with_id(id(dm).to_string()))
    };
    let dm = reminders.dm(app, &notice.creator_id).await?;
    match post(&dm).await {
        Ok(_) => Ok(()),
        // 覚えた DM が使えない（App の無効化と再承認で Bot が外れた・DM が変わったなど）: 開き直して 1 回だけ
        // 送り直す。同じ DM に Bot が戻ったなら、同じチャンネルに同じ ID で送る。
        Err(error) if dm_unusable(&error) => {
            let dm = match reminders.reopen_dm(app, &notice.creator_id, &dm).await? {
                ReopenedDm::Restored => dm,
                ReopenedDm::Moved(reopened) => reopened,
            };
            match post(&dm).await {
                Ok(_) => Ok(()),
                Err(error) if error.status() == Some(409) => Ok(()),
                Err(error) => Err(error.into()),
            }
        }
        // 同じ ID の通知が既にある（送った後、行を消す前に止まった）。
        Err(error) if error.status() == Some(409) => Ok(()),
        Err(error) => Err(error.into()),
    }
}

/// 保持期間を過ぎた行を消し、使われなくなった投稿許可を取り消す。
async fn maintain(
    reminders: &Reminders,
    app: &ZooApp,
    stop: &CancellationToken,
    connected: &watch::Receiver<bool>,
) {
    // 保持期間を過ぎた行は、残りが無くなるまで `PURGE_BATCH` 行ずつ消す（1 回の SQL は各表 `PURGE_BATCH` 行まで。
    // 1 回だけでは、10 分に `PURGE_BATCH` 行を超えて期限が来ると残り続ける）。止まったら、残りは次の保守に回す。
    loop {
        match reminders.store().purge_expired(store::PURGE_BATCH).await {
            Ok(purged) => {
                if purged.reminders > 0 || purged.fires > 0 {
                    tracing::info!(
                        reminders = purged.reminders,
                        fires = purged.fires,
                        "zoobot removed expired reminder data"
                    );
                }
                revoke_grants(app, reminders.store(), &purged.orphan_grants).await;
                if !purged.more || halted(stop, connected) {
                    break;
                }
            }
            Err(error) => {
                tracing::warn!(error = %error, "zoobot could not remove expired reminder data");
                break;
            }
        }
    }
    // 作成に使えなかった許可（DB の失敗）のうち、再送でも取り直せなくなったものを取り消しに回す。
    reminders.settle_unsaved_grants().await;
    if let Err(error) =
        retry_grant_revocations(app, reminders.store(), || halted(stop, connected)).await
    {
        tracing::warn!(error = %error, "zoobot could not retry revoking post grants");
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::reminders::model::StoredRule;
    use crate::schedule::{self, Schedule};

    #[test]
    fn backoff_grows_to_an_hour() {
        assert_eq!(backoff_seconds(1), 30);
        assert_eq!(backoff_seconds(2), 60);
        assert_eq!(backoff_seconds(5), 480);
        assert_eq!(backoff_seconds(8), 3600);
        assert_eq!(backoff_seconds(50), 3600);
    }

    #[test]
    fn late_confirmation_skips_missed_occurrences() {
        let tz = jiff::tz::TimeZone::get("Asia/Tokyo").unwrap();
        let created: Timestamp = "2026-12-13T00:00:00Z".parse().unwrap();
        let parsed = schedule::parse("薬 毎日 9時", created, &tz).unwrap();
        let Schedule::Repeat(rec) = &parsed.schedule else {
            panic!()
        };
        let first = rec.first.timestamp();
        let r = Reminder {
            id: Uuid::from_u128(1),
            creator_id: "c".into(),
            number: 1,
            kind: TargetKind::SelfDm,
            target_user_id: Some("c".into()),
            target_channel_id: None,
            post_grant_id: None,
            creator_name: None,
            content: "薬".into(),
            source_channel_id: None,
            source_message_id: None,
            rule: Some(StoredRule::from_recurrence(rec)),
            time_zone: "Asia/Tokyo".into(),
            next_fire_at: Some(first),
            snoozed_until: None,
            due_at: Some(first),
            active: true,
        };
        // 3 日止まっていた。
        let now = first
            .checked_add(jiff::SignedDuration::from_hours(72 + 1))
            .unwrap();
        let c = confirm(&r, first, now);
        let next = c.next_fire_at.unwrap();
        assert!(next > now);
        assert!(next.as_second() - now.as_second() < 24 * 3600);
        assert!(c.content.contains("の予定でした"));
        // 1 回だけのリマインダーには次が無い。
        let once = Reminder { rule: None, ..r };
        assert_eq!(confirm(&once, first, first).next_fire_at, None);
    }
}
