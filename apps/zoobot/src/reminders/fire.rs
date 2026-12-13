//! 発火のループ。
//!
//! - **必要性**: 期限は zoobot の DB にしか無く、Zoo からは何も届かないので、zoobot が時刻を見て動く。
//! - **頻度**: 次の期限（`min(due_at)`）か発火の再試行（`min(next_attempt_at)`）まで眠る。どちらも索引の
//!   先頭 1 行で求める。眠る長さは最大 [`MAX_SLEEP`]（ほかのプロセスが足した行・時計のずれに追いつく）。
//!   作成・スヌーズでは [`Notify`] で起こす。期限の来た行が残っている間は、待たずに続ける。
//! - **接続との連動**: WebSocket が接続している間だけ確定・投稿する（`connected`）。切断中（SDK が
//!   再接続している間）は待ち、Zoo の障害の間に投稿の失敗を数えて再試行の上限を使い切らない。
//! - **停止条件**: Zoo との接続（セッション）が終わったとき（切断・資格情報の失効・停止）。新しい発火を
//!   取らずに抜け、投稿中のものは終わるまで待つ（呼び出し側が `ZOOBOT_SHUTDOWN_GRACE_SECONDS` で打ち切る）。
//!   打ち切られた投稿はリース（[`store::LEASE_SECONDS`]）が切れた後に、同じ ID で投稿し直す（冪等）。
//! - **再試行**: 通信の失敗・5xx・429 は、30 秒から倍にして最大 1 時間の間隔で、最大
//!   [`store::MAX_ATTEMPTS`] 回。試行の回数は、投稿を試して結果が出たときに数える（取り出しただけで
//!   停止したものは数えない）。4xx（チャンネルが見えなくなった、許可の取り消しなど）は試し直さず、
//!   作成者の DM に知らせる。チャンネル宛ては、そのリマインダーを止める（完了にする）。
//! - **DM が変わったとき**: 保存した Bot DM への投稿が 403・404 なら、DM を開き直して 1 回だけ試し直す。
//!   開き直したチャンネルとメッセージ ID（前の ID とチャンネルから決める）を発火の行に保存するので、
//!   その後の再試行も新しいチャンネルに同じ ID で送る。

use std::sync::Arc;
use std::time::Duration;

use jiff::Timestamp;
use tokio::sync::watch;
use tokio_util::sync::CancellationToken;
use uuid::Uuid;
use zoo_app_sdk::{Error as SdkError, PostContext, PostMessage, ZooApp};

use super::model::TargetKind;
use super::render;
use super::store::{self, Confirmed, Fire, Reminder};
use super::{HandleError, Reminders, revoke_grants};

/// 眠る長さの上限。
pub const MAX_SLEEP: Duration = Duration::from_secs(30);
/// 1 回の確定で取る期限の数。
const CONFIRM_BATCH: i64 = 100;
/// 1 回に取り出す投稿の数。
const POST_BATCH: i64 = 20;
/// DB の失敗の後に待つ長さ。
const DB_RETRY: Duration = Duration::from_secs(5);
/// 保守（保持期間を過ぎた行の削除）の間隔。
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

/// 発火のループ。`stop` が取り消されるまで動く。`connected` が false の間（WebSocket の切断中）は待つ。
pub async fn run(
    reminders: Arc<Reminders>,
    app: ZooApp,
    stop: CancellationToken,
    mut connected: watch::Receiver<bool>,
) {
    let wake = reminders.wake();
    let mut last_maintenance: Option<tokio::time::Instant> = None;
    while !stop.is_cancelled() {
        if !*connected.borrow_and_update() {
            tokio::select! {
                _ = stop.cancelled() => break,
                changed = connected.wait_for(|c| *c) => {
                    if changed.is_err() {
                        break;
                    }
                    continue;
                }
            }
        }
        if last_maintenance.is_none_or(|t| t.elapsed() >= MAINTENANCE) {
            last_maintenance = Some(tokio::time::Instant::now());
            maintain(&reminders, &app).await;
        }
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
        let sleep = match reminders.store().next_wake().await {
            Ok(Some(at)) => {
                let ms = at.as_millisecond() - Timestamp::now().as_millisecond();
                Duration::from_millis(ms.max(0) as u64).min(MAX_SLEEP)
            }
            Ok(None) => MAX_SLEEP,
            Err(_) => DB_RETRY,
        };
        tokio::select! {
            _ = stop.cancelled() => break,
            _ = wake.notified() => {}
            // 送り手（セッション）が無くなったら止まる。
            changed = connected.changed() => if changed.is_err() { break },
            _ = tokio::time::sleep(sleep) => {}
        }
    }
}

/// 期限を確定し、投稿を 1 回分処理する。まだ残っているなら true。
async fn tick(
    reminders: &Reminders,
    app: &ZooApp,
    stop: &CancellationToken,
    connected: &watch::Receiver<bool>,
) -> Result<bool, sqlx::Error> {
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
    let fires = store.claim_fires(POST_BATCH).await?;
    let claimed = fires.len();
    for fire in fires {
        if stop.is_cancelled() || !*connected.borrow() {
            // 取り出したが投稿しない分は、リースが切れた後に再試行される（試行の回数には数えない）。
            break;
        }
        post(reminders, app, &fire).await?;
    }
    Ok(confirmed as i64 == CONFIRM_BATCH || claimed as i64 == POST_BATCH)
}

/// 投稿の失敗の扱い。
enum Failure {
    /// 時間をおいて試し直す。
    Retry(String),
    /// 試し直しても直らない。
    Permanent(String),
}

fn classify(error: &HandleError) -> Failure {
    match error {
        HandleError::Db(_) => Failure::Retry("db".into()),
        HandleError::Zoo(error) => {
            let code = error.api().and_then(|e| e.code()).unwrap_or("").to_owned();
            match error.status() {
                Some(status @ (400 | 403 | 404 | 409 | 410 | 422)) => {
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

/// 取り出した発火を 1 件投稿し、結果を記録する。
pub async fn post(reminders: &Reminders, app: &ZooApp, fire: &Fire) -> Result<(), sqlx::Error> {
    let store = reminders.store();
    let metrics = reminders.metrics();
    // 取り出した後に完了・削除されたもの、受け取る人が作成者をブロックしたものは届けない（どの宛先でも、
    // 投稿を始める直前に確かめる）。
    if store.skip_before_post(fire).await? {
        metrics
            .reminder_fires
            .with_label_values(&["cancelled"])
            .inc();
        return Ok(());
    }
    match deliver(reminders, app, fire).await {
        Ok(()) => {
            store.fire_posted(fire).await?;
            metrics.reminder_fires.with_label_values(&["posted"]).inc();
            if let Ok(at) = Timestamp::from_microsecond(fire.fire_at_us) {
                let delay = Timestamp::now().duration_since(at).as_secs_f64().max(0.0);
                metrics.reminder_fire_delay.observe(delay);
            }
        }
        Err(error) => {
            let (reason, retry) = match classify(&error) {
                Failure::Retry(reason) => (reason, Some(backoff_seconds(fire.attempts + 1))),
                Failure::Permanent(reason) => (reason, None),
            };
            let failed = store.fire_failed(fire, &reason, retry).await?;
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
            if failed {
                let explained = match &error {
                    HandleError::Zoo(e) => {
                        render::zoo_refusal(e.status(), e.api().and_then(|a| a.code()))
                    }
                    HandleError::Db(_) => render::zoo_refusal(None, None),
                };
                give_up(reminders, app, fire, explained).await;
            }
        }
    }
    Ok(())
}

async fn deliver(reminders: &Reminders, app: &ZooApp, fire: &Fire) -> Result<(), HandleError> {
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
                        post(Some(&grant)).await?;
                        Ok(())
                    }
                    _ => Err(error.into()),
                }
            }
            Err(error) => Err(error.into()),
        };
    }
    let store = reminders.store();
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
        Err(error) if matches!(error.status(), Some(403 | 404)) => {
            // 保存した DM が使えない（App の無効化と再承認で変わったなど）。開き直して 1 回だけ試す。
            let Some(reopened) = reminders.reopen_dm(app, user, &channel).await? else {
                return Err(error.into());
            };
            let moved = Uuid::new_v5(&fire.message_id, reopened.as_bytes());
            store.move_fire_channel(fire, &reopened, moved).await?;
            let moved = moved.to_string();
            app.post_message(PostMessage::new(&reopened, &fire.content).with_id(&moved))
                .await?;
            moved
        }
        Err(error) => return Err(error.into()),
    };
    app.set_components(&id, &render::fire_buttons(fire.kind, fire.reminder_id))
        .await?;
    Ok(())
}

/// 投稿をあきらめたとき、作成者に知らせる（自分宛ての DM に届かないときは知らせる先が無い）。
/// チャンネル宛ては、同じ失敗を繰り返さないよう止める。
async fn give_up(reminders: &Reminders, app: &ZooApp, fire: &Fire, reason: &str) {
    let store = reminders.store();
    let what = match fire.kind {
        TargetKind::SelfDm => return,
        TargetKind::Channel => {
            if let Err(error) = store.complete(fire.reminder_id).await {
                tracing::warn!(error = %error, "zoobot could not stop a failing reminder");
            }
            "チャンネルに投稿できなかったため、止めました"
        }
        TargetKind::User => "相手に届けられませんでした",
    };
    let text = format!(
        "⚠️ リマインダー #{}: {what}。理由: {reason}。`/remind list` で確かめてください。",
        fire.number
    );
    // ID は発火と送るチャンネルから決める（開き直した DM に送った後、発火を `failed` にする前に止まって
    // 試し直しても、最初から開き直した DM を選ぶので同じ ID になる）。
    let notice = Uuid::new_v5(&fire.message_id, b"failure");
    let notice_id = |dm: &str| Uuid::new_v5(&notice, dm.as_bytes());
    let result = async {
        let dm = reminders.dm(app, &fire.creator_id).await?;
        let post = |dm: String, id: Uuid| {
            app.post_message(PostMessage::new(dm, text.clone()).with_id(id.to_string()))
        };
        match post(dm.clone(), notice_id(&dm)).await {
            Ok(_) => {}
            // 覚えた DM が使えない（App の無効化と再承認で変わったなど）: 開き直して 1 回だけ送り直す。
            // 別のチャンネルには同じ ID で投稿できないので、ID は開き直したチャンネルから決める。
            Err(error) if matches!(error.status(), Some(403 | 404)) => {
                match reminders.reopen_dm(app, &fire.creator_id, &dm).await? {
                    Some(reopened) => {
                        let id = notice_id(&reopened);
                        post(reopened, id).await?;
                    }
                    None => return Err(error.into()),
                }
            }
            Err(error) if error.status() == Some(409) => {}
            Err(error) => return Err(error.into()),
        }
        Ok::<_, HandleError>(())
    }
    .await;
    if let Err(error) = result {
        tracing::warn!(error = %error, "zoobot could not tell the creator about a failed reminder");
    }
}

/// 保持期間を過ぎた行を消し、使われなくなった投稿許可を取り消す。
async fn maintain(reminders: &Reminders, app: &ZooApp) {
    match reminders.store().purge_expired(store::PURGE_BATCH).await {
        Ok(purged) => {
            if purged.reminders > 0 || purged.fires > 0 {
                tracing::info!(
                    reminders = purged.reminders,
                    fires = purged.fires,
                    "zoobot removed expired reminder data"
                );
            }
            revoke_grants(app, &purged.orphan_grants).await;
        }
        Err(error) => {
            tracing::warn!(error = %error, "zoobot could not remove expired reminder data")
        }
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
