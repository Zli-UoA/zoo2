//! リマインダーの SQL。探索上限と実行計画は `apps/zoobot/docs/reminders.md` の「SQL の探索上限」。
//!
//! 時刻は Rust と DB の間をマイクロ秒の整数（UNIX 時刻）で受け渡す（sqlx に日時の型の機能を入れないため）。

use jiff::Timestamp;
use sqlx::postgres::PgRow;
use sqlx::{PgPool, Postgres, Row, Transaction};
use std::sync::Arc;
use uuid::Uuid;

use super::model::{StoredRule, TargetKind, fire_message_id};

/// 1 つのリマインダーの未投稿の発火を取り消す（完了・あきらめた発火）。部分索引 `reminder_fires_pending_reminder`
/// で、そのリマインダーの未投稿の発火だけを読む（発火の履歴・pending の滞留によらない）。
pub const CANCEL_PENDING_FIRES_SQL: &str = "UPDATE reminder_fires SET state = 'cancelled', finished_at = now(), \
     last_error = 'completed' WHERE reminder_id = $1 AND (state = 'pending') IS TRUE";

/// ブロックで、その作成者からその人宛ての未投稿の発火を取り消す。`reminders_target_user` で対象のリマインダーを引き、
/// それぞれの未投稿の発火を `reminder_fires_pending_reminder` で引く（発火の履歴によらない）。
pub const CANCEL_BLOCKED_FIRES_SQL: &str = "UPDATE reminder_fires f SET state = 'cancelled', finished_at = now(), \
     last_error = 'blocked' FROM reminders r WHERE r.target_user_id = $1 AND r.creator_id = $2 \
     AND r.target_kind = 'user' AND f.reminder_id = r.id AND (f.state = 'pending') IS TRUE";

/// `$n`（マイクロ秒の整数）を timestamptz にする式。
// `reminder_fires` の `state` の条件は、使わせたい索引に合わせて書き分ける（`state` は NOT NULL なので、どれも意味は
// `state = 'pending'` と同じ）。プランナーは、文の条件が部分索引の条件を暗示するときだけ、その部分索引を使う。
// - `state = 'pending'`: 部分索引 `reminder_fires_pending (next_attempt_at)` を暗示する。取り出し・次の時刻だけで使う。
//   主キーで引く文に付けると、統計によっては滞留の全部を読んで主キーを絞る計画になる（準備済み文の汎用計画でも起きる）。
// - `(state = 'pending') IS TRUE`: 部分索引 `reminder_fires_pending_reminder (reminder_id)` だけを暗示する。1 つの
//   リマインダーの未投稿の発火をまとめて引く文（完了・あきらめた発火・ブロック）で使い、そのリマインダーの未投稿の
//   発火だけを読む（主キーの範囲だと発火の履歴を全部読み、`state = 'pending'` だと滞留を読む計画を選びうる）。
// - `(state = 'pending') IS NOT FALSE`: どちらの部分索引も暗示しないので、使える索引が主キーだけになる。発火 1 件を
//   `(reminder_id, fire_at)` で引く文（[`one_pending!`]）で使い、1 行だけを読む（`IS TRUE` だと汎用計画が
//   `reminder_fires_pending_reminder` を選び、そのリマインダーの未投稿の発火を全部読んでいた）。
macro_rules! ts {
    ($p:literal) => {
        concat!(
            "(timestamptz 'epoch' + ",
            $p,
            "::int8 * interval '1 microsecond')"
        )
    };
}
/// timestamptz の列をマイクロ秒の整数にする式。
macro_rules! us {
    ($c:literal) => {
        concat!("(extract(epoch FROM ", $c, ") * 1000000)::int8")
    };
}

/// 発火 1 件（主キー `(reminder_id, fire_at)`）を引く文の `state` の条件。[`CANCEL_PENDING_FIRES_SQL`] の上のコメント。
macro_rules! one_pending {
    () => {
        "reminder_id = $1 AND (state = 'pending') IS NOT FALSE AND fire_at = "
    };
}

/// 投稿できた発火を `posted` にする。
pub const FIRE_POSTED_SQL: &str = concat!(
    "UPDATE reminder_fires SET state = 'posted', attempts = attempts + 1, finished_at = now(), last_error = NULL WHERE ",
    one_pending!(),
    ts!("$2")
);
/// 再試行を予約する（本文が届いていれば `body_posted_at`、答えを読めなかったなら `maybe_posted` も記録する）。
pub const FIRE_RETRY_SQL: &str = concat!(
    "UPDATE reminder_fires SET attempts = attempts + 1, next_attempt_at = now() + make_interval(secs => $4::int), ",
    "last_error = $3, body_posted_at = coalesce(body_posted_at, CASE WHEN $5 THEN now() END), ",
    "maybe_posted = maybe_posted OR $6 WHERE ",
    one_pending!(),
    ts!("$2")
);
/// 発火をあきらめて `failed` にする。
pub const FIRE_FAILED_SQL: &str = concat!(
    "UPDATE reminder_fires SET state = 'failed', attempts = attempts + 1, finished_at = now(), last_error = $3 WHERE ",
    one_pending!(),
    ts!("$2")
);
/// 開き直した DM に、発火の投稿先とメッセージ ID を移す。
pub const MOVE_FIRE_SQL: &str = concat!(
    "UPDATE reminder_fires SET channel_id = $3, message_id = $4 WHERE ",
    one_pending!(),
    ts!("$2")
);
/// 投稿の直前に、ブロックされていれば取り消し、まだ `pending` かを答える。同じ文の中では、外側の SELECT は更新の
/// 前の行を見る（取り消したものは c で分かる）。
pub const SKIP_BEFORE_POST_SQL: &str = concat!(
    "WITH c AS (UPDATE reminder_fires SET state = 'cancelled', finished_at = now(), last_error = 'blocked' ",
    "WHERE $3::text IS NOT NULL AND ",
    one_pending!(),
    ts!("$2"),
    " AND EXISTS (SELECT 1 FROM reminder_blocks WHERE user_id = $3 AND blocked_user_id = $4) RETURNING 1) ",
    "SELECT EXISTS (SELECT 1 FROM c) OR NOT EXISTS (SELECT 1 FROM reminder_fires WHERE ",
    one_pending!(),
    ts!("$2"),
    ")"
);

/// 上限（スパム防止）。既定値は docs/reminders.md の「上限」。
#[derive(Debug, Clone, Copy)]
pub struct Limits {
    /// 1 人が持てる有効なリマインダー。
    pub active_per_creator: i64,
    /// 1 人が 1 分に作れる数。
    pub per_minute: i64,
    /// 1 人が 1 日に作れる数（完了済みの保持行数の上限にもなる）。
    pub per_day: i64,
    /// 1 人が他人宛てに持てる有効なリマインダー。
    pub user_targets_per_creator: i64,
    /// 1 人が他人から受け取る有効なリマインダー。
    pub received_per_target: i64,
    /// 1 人が止められる作成者の数。
    pub blocks_per_user: i64,
}

impl Default for Limits {
    fn default() -> Self {
        Self {
            active_per_creator: 100,
            per_minute: 5,
            per_day: 200,
            user_targets_per_creator: 20,
            received_per_target: 50,
            blocks_per_user: 500,
        }
    }
}

/// 完了済みのリマインダーと、投稿を終えた発火の記録を残す期間（日）。
pub const RETENTION_DAYS: i64 = 30;
/// 保守の 1 回で消す行数の上限（表ごと）。
pub const PURGE_BATCH: i64 = 1000;
/// 投稿の試行の上限。超えたら `failed`。
pub const MAX_ATTEMPTS: i32 = 10;
/// 投稿中の発火のリース（この間は別の処理が取らない。プロセスが止まったら、過ぎた後に再試行する）。
pub const LEASE_SECONDS: i64 = 120;
/// 保守の 1 回で取り消し直す投稿許可の数（10 分ごと）。
pub const REVOCATION_BATCH: i64 = 100;

#[derive(Debug, Clone)]
pub struct NewReminder {
    pub id: Uuid,
    pub creator_id: String,
    pub kind: TargetKind,
    pub target_user_id: Option<String>,
    pub target_channel_id: Option<String>,
    pub post_grant_id: Option<String>,
    pub creator_name: Option<String>,
    pub content: String,
    pub source_event_id: Option<String>,
    pub source_channel_id: Option<String>,
    pub source_message_id: Option<String>,
    pub rule: Option<StoredRule>,
    pub time_zone: String,
    pub first_fire_at: Timestamp,
}

/// 作成の記録を残す日数（Zoo が未 ACK の配信を残す 30 日＋手動の再送の有効期間 1 日）。
pub const CREATION_RECORD_DAYS: i32 = 31;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Created {
    Created {
        number: i32,
    },
    /// 同じイベントから作成済み（配信の再送）。
    Existing {
        number: i32,
    },
    ActiveLimit,
    RateLimit,
    UserTargetLimit,
    ReceivedLimit,
    Blocked,
    /// このイベントで取った投稿許可の取り消しが始まっていた（作れなかった作成の許可を片付けた後に、遅れて
    /// 作成が届いたなど）。取り消した許可は使えないので作らない。
    GrantRevoked,
}

/// スヌーズの結果。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Snoozed {
    /// スヌーズした。`original` は、更新の後も届く規則どおりの次回（有効な行の `next_fire_at`）。完了済みを
    /// 戻したとき（次回を消す）と、次回の無いものは `None`。
    Snoozed {
        original: Option<Timestamp>,
    },
    NotFound,
    /// 完了済みを戻すと、有効な件数の上限を超える。
    ActiveLimit,
    /// 完了済みのメンバー宛てを戻せない（ブロックされている・件数の上限）。
    Blocked,
    UserTargetLimit,
    ReceivedLimit,
}

/// リマインダーの行。
#[derive(Debug, Clone)]
pub struct Reminder {
    pub id: Uuid,
    pub creator_id: String,
    pub number: i32,
    pub kind: TargetKind,
    pub target_user_id: Option<String>,
    pub target_channel_id: Option<String>,
    pub post_grant_id: Option<String>,
    pub creator_name: Option<String>,
    pub content: String,
    pub source_channel_id: Option<String>,
    pub source_message_id: Option<String>,
    pub rule: Option<StoredRule>,
    pub time_zone: String,
    pub next_fire_at: Option<Timestamp>,
    pub snoozed_until: Option<Timestamp>,
    pub due_at: Option<Timestamp>,
    pub active: bool,
}

const REMINDER_COLUMNS: &str = concat!(
    "id, creator_id, number, target_kind, target_user_id, target_channel_id, ",
    "(SELECT g.grant_id FROM reminder_grants g WHERE g.creator_id = reminders.creator_id ",
    "AND g.channel_id = reminders.target_channel_id) AS post_grant_id, creator_name, ",
    "content, source_channel_id, source_message_id, rule, time_zone, status, ",
    us!("next_fire_at"),
    " AS next_us, ",
    us!("snoozed_until"),
    " AS snooze_us, ",
    us!("due_at"),
    " AS due_us"
);

fn timestamp(us: Option<i64>) -> Option<Timestamp> {
    us.and_then(|us| Timestamp::from_microsecond(us).ok())
}

fn decode(row: &PgRow) -> Result<Reminder, sqlx::Error> {
    let kind: String = row.try_get("target_kind")?;
    let rule: Option<serde_json::Value> = row.try_get("rule")?;
    let status: String = row.try_get("status")?;
    Ok(Reminder {
        id: row.try_get("id")?,
        creator_id: row.try_get("creator_id")?,
        number: row.try_get("number")?,
        kind: TargetKind::parse(&kind).unwrap_or(TargetKind::SelfDm),
        target_user_id: row.try_get("target_user_id")?,
        target_channel_id: row.try_get("target_channel_id")?,
        post_grant_id: row.try_get("post_grant_id")?,
        creator_name: row.try_get("creator_name")?,
        content: row.try_get("content")?,
        source_channel_id: row.try_get("source_channel_id")?,
        source_message_id: row.try_get("source_message_id")?,
        rule: rule.and_then(|r| serde_json::from_value(r).ok()),
        time_zone: row.try_get("time_zone")?,
        next_fire_at: timestamp(row.try_get("next_us")?),
        snoozed_until: timestamp(row.try_get("snooze_us")?),
        due_at: timestamp(row.try_get("due_us")?),
        active: status == "active",
    })
}

/// 利用者ごとの設定。
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct UserSettings {
    pub dm_channel_id: Option<String>,
    pub time_zone: Option<String>,
    pub client_time_zone: Option<String>,
}

/// 投稿する発火（取り出してリースを付けたもの）。
#[derive(Debug, Clone)]
pub struct Fire {
    pub reminder_id: Uuid,
    pub fire_at_us: i64,
    pub message_id: Uuid,
    pub channel_id: Option<String>,
    pub content: String,
    /// 本文は投稿できた（ボタンを付けることだけが残っている）。
    pub body_posted: bool,
    pub attempts: i32,
    /// 前の試行の結果を記録できなかった（取り出した回数が、結果を記録した試行の数を上回る）か、前の試行の
    /// 本文の POST の答えを読めなかった（`maybe_posted`）。その試行で本文が届いた可能性を消せない。
    pub unsure: bool,
    pub kind: TargetKind,
    pub creator_id: String,
    pub target_user_id: Option<String>,
    pub target_channel_id: Option<String>,
    pub post_grant_id: Option<String>,
    pub number: i32,
    /// リマインダーがまだ有効か（ボタンを付けるか）。
    pub active: bool,
}

/// 作成者への、まだ送れていない失敗の通知。
#[derive(Debug, Clone)]
pub struct Notice {
    /// 通知の ID の元（[`notice_id`]）。送る ID は、これと送るチャンネルから決める。
    pub id: Uuid,
    pub creator_id: String,
    pub content: String,
    pub attempts: i32,
}

/// 再承認待ちで続けられなかった操作の知らせの ID の元（イベント ID から決める。再送でも 1 つ）。
pub fn deferred_notice_id(event_id: &str) -> Uuid {
    super::model::deferred_notice_id(event_id)
}

/// 発火の失敗の通知の ID の元（発火のメッセージ ID から決める）。
pub fn notice_id(fire_message_id: Uuid) -> Uuid {
    Uuid::new_v5(&fire_message_id, b"failure")
}

/// 期限の確定で、次の回を決める関数。`(due の行, いまの時刻)` から `(発火の本文, 次の規則どおりの回)`。
pub struct Confirmed {
    pub content: String,
    pub next_fire_at: Option<Timestamp>,
}

/// 保守の結果。
#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub struct Purged {
    pub reminders: u64,
    pub fires: u64,
    /// 使われなくなった投稿許可（取り消す）。
    pub orphan_grants: Vec<String>,
    /// どれかの表で `batch` 行を消した（まだ残っているかもしれない）。
    pub more: bool,
}

#[derive(Clone)]
pub struct ReminderStore {
    pool: PgPool,
    /// 操作のイベント（[`Self::for_event`]）。状態を変える操作と同じトランザクションで処理済みと記録し、
    /// 同じイベントの再送では状態を変えない。
    event: Option<Arc<str>>,
}

impl ReminderStore {
    pub fn new(pool: PgPool) -> Self {
        Self { pool, event: None }
    }

    /// イベント `event` による操作として使う。完了・スヌーズ・削除・ブロック・タイムゾーンの設定は、
    /// 状態の更新と同じトランザクションで `reminder_operations` に処理済みと記録し、記録済み（再送）なら
    /// 状態を変えない（後の操作を、古い操作の再送で上書きしない）。
    pub fn for_event(&self, event: &str) -> Self {
        Self {
            pool: self.pool.clone(),
            event: Some(event.into()),
        }
    }

    /// このトランザクションで、操作のイベントを処理済みにする。既に処理済み（再送）なら false。
    async fn claim_event(&self, tx: &mut Transaction<'_, Postgres>) -> Result<bool, sqlx::Error> {
        let Some(event) = &self.event else {
            return Ok(true);
        };
        let claimed = sqlx::query(
            "INSERT INTO reminder_operations (event_id) VALUES ($1) ON CONFLICT (event_id) DO NOTHING",
        )
        .bind(event.as_ref())
        .execute(&mut **tx)
        .await?;
        Ok(claimed.rows_affected() == 1)
    }

    /// 処理済みの操作イベントなら、その時の返事（記録の前に止まったなら `None`）。
    pub async fn operation_reply(
        &self,
        event: &str,
    ) -> Result<Option<Option<String>>, sqlx::Error> {
        sqlx::query_scalar("SELECT reply FROM reminder_operations WHERE event_id = $1")
            .bind(event)
            .fetch_optional(&self.pool)
            .await
    }

    /// 操作イベントの返事を記録する（再送では、状態を変えずにこの返事を送り直す）。
    pub async fn set_operation_reply(&self, event: &str, reply: &str) -> Result<(), sqlx::Error> {
        sqlx::query(
            "INSERT INTO reminder_operations (event_id, reply) VALUES ($1, $2) \
             ON CONFLICT (event_id) DO UPDATE SET reply = EXCLUDED.reply",
        )
        .bind(event)
        .bind(reply)
        .execute(&self.pool)
        .await?;
        Ok(())
    }

    pub fn pool(&self) -> &PgPool {
        &self.pool
    }

    /// 作成者（と、他人宛てなら受け取る側）ごとに、上限の確認と追加を直列にする（advisory lock）。
    /// 2 つのキーは並べ替えてから取る（逆順で取り合ってデッドロックしないように）。
    async fn lock_users(
        tx: &mut Transaction<'_, Postgres>,
        users: &[&str],
    ) -> Result<(), sqlx::Error> {
        let mut keys: Vec<&str> = users.to_vec();
        keys.sort_unstable();
        keys.dedup();
        for key in keys {
            sqlx::query(
                "SELECT pg_advisory_xact_lock(hashtextextended('zoobot:reminders:' || $1, 0))",
            )
            .bind(key)
            .execute(&mut **tx)
            .await?;
        }
        Ok(())
    }

    /// 件数を `limit` 件まで数える（索引の範囲を最大 `limit` 行だけ読む）。
    async fn count_upto(
        tx: &mut Transaction<'_, Postgres>,
        sql: &'static str,
        key: &str,
        limit: i64,
    ) -> Result<i64, sqlx::Error> {
        sqlx::query_scalar(sql)
            .bind(key)
            .bind(limit)
            .fetch_one(&mut **tx)
            .await
    }

    pub async fn create(&self, new: &NewReminder, limits: &Limits) -> Result<Created, sqlx::Error> {
        Ok(self.create_with_grant(new, limits).await?.0)
    }

    /// 作成する。チャンネル宛てで投稿許可があれば、作成者×チャンネルの許可を同じトランザクションで
    /// それに差し替え、差し替えた古い許可を返す（呼び出し側がコミット後に Zoo で取り消す）。作成と差し替えを
    /// 一緒に確定するので、作成の直後に止まって再送（`Existing`）になっても、古い許可を使い続けない。
    /// そのイベントで作ったリマインダーの番号（削除した後も、作成の記録が残る 31 日は答える）。
    /// 作成の再送を、投稿許可の取り直しや操作の回数より前に見分けるため。
    pub async fn created_number(&self, event: &str) -> Result<Option<i32>, sqlx::Error> {
        let existing: Option<i32> =
            sqlx::query_scalar("SELECT number FROM reminders WHERE source_event_id = $1")
                .bind(event)
                .fetch_optional(&self.pool)
                .await?;
        if existing.is_some() {
            return Ok(existing);
        }
        sqlx::query_scalar("SELECT number FROM reminder_creations WHERE source_event_id = $1")
            .bind(event)
            .fetch_optional(&self.pool)
            .await
    }

    pub async fn create_with_grant(
        &self,
        new: &NewReminder,
        limits: &Limits,
    ) -> Result<(Created, Option<String>), sqlx::Error> {
        let mut tx = self.pool.begin().await?;
        let mut users = vec![new.creator_id.as_str()];
        if new.kind == TargetKind::User
            && let Some(target) = &new.target_user_id
        {
            users.push(target);
        }
        Self::lock_users(&mut tx, &users).await?;
        if let Some(event) = &new.source_event_id {
            let existing: Option<i32> =
                sqlx::query_scalar("SELECT number FROM reminders WHERE source_event_id = $1")
                    .bind(event)
                    .fetch_optional(&mut *tx)
                    .await?;
            if let Some(number) = existing {
                return Ok((Created::Existing { number }, None));
            }
            // 作成した後に削除されていても、再送の期間（1 日）は作成の記録が残る。作り直さない（削除した
            // 予定を復活させない）。
            let created: Option<i32> = sqlx::query_scalar(
                "SELECT number FROM reminder_creations WHERE source_event_id = $1",
            )
            .bind(event)
            .fetch_optional(&mut *tx)
            .await?;
            if let Some(number) = created {
                return Ok((Created::Existing { number }, None));
            }
        }
        let creator = new.creator_id.as_str();
        let active = Self::count_upto(
            &mut tx,
            "SELECT count(*) FROM (SELECT 1 FROM reminders WHERE creator_id = $1 AND status = 'active' LIMIT $2) r",
            creator,
            limits.active_per_creator,
        )
        .await?;
        if active >= limits.active_per_creator {
            return Ok((Created::ActiveLimit, None));
        }
        let minute = Self::count_upto(
            &mut tx,
            "SELECT count(*) FROM (SELECT 1 FROM reminder_creations WHERE creator_id = $1 AND created_at > now() - interval '1 minute' LIMIT $2) r",
            creator,
            limits.per_minute,
        )
        .await?;
        let day = Self::count_upto(
            &mut tx,
            "SELECT count(*) FROM (SELECT 1 FROM reminder_creations WHERE creator_id = $1 AND created_at > now() - interval '1 day' LIMIT $2) r",
            creator,
            limits.per_day,
        )
        .await?;
        if minute >= limits.per_minute || day >= limits.per_day {
            return Ok((Created::RateLimit, None));
        }
        if new.kind == TargetKind::User {
            let target = new.target_user_id.as_deref().unwrap_or_default();
            match Self::user_target_check(&mut tx, creator, target, limits).await? {
                None => {}
                Some(Snoozed::Blocked) => return Ok((Created::Blocked, None)),
                Some(Snoozed::UserTargetLimit) => return Ok((Created::UserTargetLimit, None)),
                Some(_) => return Ok((Created::ReceivedLimit, None)),
            }
        }
        // 採用する許可の取り消しが始まっていないか（許可ごとの lock の下で、取り消しの開始と直列にする）。
        // 始まっていれば採用しない。まだ始めていない取り消し（作れなかった作成の許可の片付け）は取りやめる。
        if let (TargetKind::Channel, Some(grant)) = (new.kind, &new.post_grant_id) {
            Self::lock_grant(&mut tx, grant).await?;
            let revoking: Option<bool> = sqlx::query_scalar(
                "SELECT started_at IS NOT NULL OR revoked_at IS NOT NULL \
                 FROM reminder_grant_revocations WHERE grant_id = $1",
            )
            .bind(grant)
            .fetch_optional(&mut *tx)
            .await?;
            match revoking {
                Some(true) => return Ok((Created::GrantRevoked, None)),
                Some(false) => {
                    sqlx::query("DELETE FROM reminder_grant_revocations WHERE grant_id = $1")
                        .bind(grant)
                        .execute(&mut *tx)
                        .await?;
                }
                None => {}
            }
        }
        // 番号は作成者ごとに最後に発行したものの次（削除した番号を使い回さない）。記録が無い・古い
        // ときのために、残っている行の最大とも比べる（どちらも 1 行の索引検索）。
        let number: i32 = sqlx::query_scalar(
            "INSERT INTO zoobot_users (user_id, last_reminder_number) \
             VALUES ($1, (SELECT COALESCE(max(number), 0) FROM reminders WHERE creator_id = $1) + 1) \
             ON CONFLICT (user_id) DO UPDATE SET last_reminder_number = GREATEST(zoobot_users.last_reminder_number, \
             (SELECT COALESCE(max(number), 0) FROM reminders WHERE creator_id = $1)) + 1, updated_at = now() \
             RETURNING last_reminder_number",
        )
        .bind(creator)
        .fetch_one(&mut *tx)
        .await?;
        let rule = new
            .rule
            .as_ref()
            .map(|r| serde_json::to_value(r).expect("rules serialize"));
        sqlx::query(concat!(
            "INSERT INTO reminders (id, creator_id, number, target_kind, target_user_id, target_channel_id, ",
            "creator_name, content, source_event_id, source_channel_id, source_message_id, rule, ",
            "time_zone, next_fire_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, ",
            ts!("$14"),
            ")"
        ))
        .bind(new.id)
        .bind(creator)
        .bind(number)
        .bind(new.kind.as_str())
        .bind(&new.target_user_id)
        .bind(&new.target_channel_id)
        .bind(&new.creator_name)
        .bind(&new.content)
        .bind(&new.source_event_id)
        .bind(&new.source_channel_id)
        .bind(&new.source_message_id)
        .bind(rule)
        .bind(&new.time_zone)
        .bind(new.first_fire_at.as_microsecond())
        .execute(&mut *tx)
        .await?;
        // 作成者×チャンネルの許可を、このイベントで取った許可に差し替える（作成と同じトランザクション）。
        let mut replaced = None;
        if let (TargetKind::Channel, Some(channel), Some(grant)) =
            (new.kind, &new.target_channel_id, &new.post_grant_id)
        {
            replaced = Self::swap_grant(&mut tx, creator, channel, grant).await?;
        }
        sqlx::query(
            "INSERT INTO reminder_creations (reminder_id, creator_id, source_event_id, number) \
             VALUES ($1, $2, $3, $4)",
        )
        .bind(new.id)
        .bind(creator)
        .bind(&new.source_event_id)
        .bind(number)
        .execute(&mut *tx)
        .await?;
        tx.commit().await?;
        Ok((Created::Created { number }, replaced))
    }

    pub async fn get(&self, id: Uuid) -> Result<Option<Reminder>, sqlx::Error> {
        let sql = const_format_reminder("WHERE id = $1");
        let row = sqlx::query(sqlx::AssertSqlSafe(sql))
            .bind(id)
            .fetch_optional(&self.pool)
            .await?;
        row.as_ref().map(decode).transpose()
    }

    pub async fn by_number(
        &self,
        creator: &str,
        number: i32,
    ) -> Result<Option<Reminder>, sqlx::Error> {
        let sql = const_format_reminder("WHERE creator_id = $1 AND number = $2");
        let row = sqlx::query(sqlx::AssertSqlSafe(sql))
            .bind(creator)
            .bind(number)
            .fetch_optional(&self.pool)
            .await?;
        row.as_ref().map(decode).transpose()
    }

    /// 作成者の有効なリマインダー（番号順、最大 `limit` 件）。
    pub async fn list_active(
        &self,
        creator: &str,
        limit: i64,
    ) -> Result<Vec<Reminder>, sqlx::Error> {
        let sql = const_format_reminder(
            "WHERE creator_id = $1 AND status = 'active' ORDER BY number LIMIT $2",
        );
        let rows = sqlx::query(sqlx::AssertSqlSafe(sql))
            .bind(creator)
            .bind(limit)
            .fetch_all(&self.pool)
            .await?;
        rows.iter().map(decode).collect()
    }

    /// 完了にする。有効だった行なら true。
    ///
    /// 利用者が明示的に完了したので、同じトランザクションで、その行の未投稿の発火（再試行待ちを含む）も
    /// `cancelled` にする（完了の返事の後に通知が届かないように）。期限で自動的に完了する 1 回の予定は
    /// ここを通らず、その回は投稿する。
    pub async fn complete(&self, id: Uuid) -> Result<bool, sqlx::Error> {
        let mut tx = self.pool.begin().await?;
        if !self.claim_event(&mut tx).await? {
            return Ok(false);
        }
        let done = sqlx::query(
            "UPDATE reminders SET status = 'done', completed_at = now(), snoozed_until = NULL \
             WHERE id = $1 AND status = 'active'",
        )
        .bind(id)
        .execute(&mut *tx)
        .await?;
        sqlx::query(CANCEL_PENDING_FIRES_SQL)
            .bind(id)
            .execute(&mut *tx)
            .await?;
        tx.commit().await?;
        Ok(done.rows_affected() == 1)
    }

    /// 次の 1 回を `until` にする。有効なものは規則どおりの回を変えない。完了済みは、その 1 回だけ有効に
    /// 戻す（規則どおりの回は再開しない: `next_fire_at` を NULL にし、発火したらまた完了になる）。
    /// 戻すときは、作成と同じ advisory lock の中で、ブロックと有効な件数の上限を確かめ直す。
    pub async fn snooze(
        &self,
        id: Uuid,
        until: Timestamp,
        limits: &Limits,
    ) -> Result<Snoozed, sqlx::Error> {
        let mut tx = self.pool.begin().await?;
        if !self.claim_event(&mut tx).await? {
            return Ok(Snoozed::NotFound);
        }
        let Some(row) = sqlx::query(
            "SELECT creator_id, target_kind, target_user_id, status FROM reminders WHERE id = $1",
        )
        .bind(id)
        .fetch_optional(&mut *tx)
        .await?
        else {
            return Ok(Snoozed::NotFound);
        };
        let creator: String = row.try_get("creator_id")?;
        let kind: String = row.try_get("target_kind")?;
        let target: Option<String> = row.try_get("target_user_id")?;
        let user_target = kind == "user";
        let mut users = vec![creator.as_str()];
        if user_target && let Some(target) = &target {
            users.push(target);
        }
        Self::lock_users(&mut tx, &users).await?;
        // ロックの後に読み直す（ロックを待つ間に変わったかもしれない）。
        let status: Option<String> =
            sqlx::query_scalar("SELECT status FROM reminders WHERE id = $1 FOR UPDATE")
                .bind(id)
                .fetch_optional(&mut *tx)
                .await?;
        let Some(status) = status else {
            return Ok(Snoozed::NotFound);
        };
        if status == "active" {
            // 返事は、更新の後の行から組み立てる（読んだ時点の値ではなく、この更新が残した次回）。
            let original: Option<i64> = sqlx::query_scalar(concat!(
                "UPDATE reminders SET snoozed_until = ",
                ts!("$2"),
                " WHERE id = $1 RETURNING ",
                us!("next_fire_at")
            ))
            .bind(id)
            .bind(until.as_microsecond())
            .fetch_one(&mut *tx)
            .await?;
            tx.commit().await?;
            let original = original.and_then(|us| Timestamp::from_microsecond(us).ok());
            return Ok(Snoozed::Snoozed { original });
        }
        let active = Self::count_upto(
            &mut tx,
            "SELECT count(*) FROM (SELECT 1 FROM reminders WHERE creator_id = $1 AND status = 'active' LIMIT $2) r",
            &creator,
            limits.active_per_creator,
        )
        .await?;
        if active >= limits.active_per_creator {
            return Ok(Snoozed::ActiveLimit);
        }
        if user_target {
            let target = target.as_deref().unwrap_or_default();
            if let Some(refused) =
                Self::user_target_check(&mut tx, &creator, target, limits).await?
            {
                return Ok(refused);
            }
        }
        sqlx::query(concat!(
            "UPDATE reminders SET snoozed_until = ",
            ts!("$2"),
            ", next_fire_at = NULL, status = 'active', completed_at = NULL WHERE id = $1"
        ))
        .bind(id)
        .bind(until.as_microsecond())
        .execute(&mut *tx)
        .await?;
        tx.commit().await?;
        // 完了済みを 1 回だけ戻した: 規則どおりの次回は無い（`next_fire_at` を NULL にした）。
        Ok(Snoozed::Snoozed { original: None })
    }

    /// メンバー宛ての条件（ブロック・送る側と受け取る側の件数）。満たさなければ断る理由。
    async fn user_target_check(
        tx: &mut Transaction<'_, Postgres>,
        creator: &str,
        target: &str,
        limits: &Limits,
    ) -> Result<Option<Snoozed>, sqlx::Error> {
        let blocked: bool = sqlx::query_scalar(
            "SELECT EXISTS(SELECT 1 FROM reminder_blocks WHERE user_id = $1 AND blocked_user_id = $2)",
        )
        .bind(target)
        .bind(creator)
        .fetch_one(&mut **tx)
        .await?;
        if blocked {
            return Ok(Some(Snoozed::Blocked));
        }
        let sent = Self::count_upto(
            tx,
            "SELECT count(*) FROM (SELECT 1 FROM reminders WHERE creator_id = $1 AND status = 'active' AND target_kind = 'user' LIMIT $2) r",
            creator,
            limits.user_targets_per_creator,
        )
        .await?;
        if sent >= limits.user_targets_per_creator {
            return Ok(Some(Snoozed::UserTargetLimit));
        }
        let received = Self::count_upto(
            tx,
            "SELECT count(*) FROM (SELECT 1 FROM reminders WHERE target_user_id = $1 AND status = 'active' AND target_kind = 'user' LIMIT $2) r",
            target,
            limits.received_per_target,
        )
        .await?;
        if received >= limits.received_per_target {
            return Ok(Some(Snoozed::ReceivedLimit));
        }
        Ok(None)
    }

    /// 削除する。使われなくなった投稿許可があれば返す（呼び出し側が Zoo で取り消す）。
    pub async fn delete(&self, id: Uuid) -> Result<Option<String>, sqlx::Error> {
        let mut tx = self.pool.begin().await?;
        if !self.claim_event(&mut tx).await? {
            return Ok(None);
        }
        let row = sqlx::query(
            "DELETE FROM reminders WHERE id = $1 RETURNING creator_id, target_kind, target_channel_id",
        )
        .bind(id)
        .fetch_optional(&mut *tx)
        .await?;
        let mut orphan = None;
        if let Some(row) = row {
            let kind: String = row.try_get("target_kind")?;
            let channel: Option<String> = row.try_get("target_channel_id")?;
            if kind == "channel"
                && let Some(channel) = channel
            {
                let creator: String = row.try_get("creator_id")?;
                orphan = release_grant(&mut tx, &creator, &channel).await?;
            }
        }
        tx.commit().await?;
        Ok(orphan)
    }

    /// 作成者×チャンネルの投稿許可を `grant`（このイベントから新しく取ったもの）に差し替える。取り消し・
    /// 期限切れの許可を使い続けないよう、作成のたびに取り直す。差し替えた古い許可を返す（呼び出し側が
    /// Zoo で取り消す）。行は作成者×チャンネルで 1 行なので、リマインダーの数によらず 1 行の更新で済む。
    pub async fn adopt_grant(
        &self,
        creator: &str,
        channel: &str,
        grant: &str,
    ) -> Result<Option<String>, sqlx::Error> {
        let mut tx = self.pool.begin().await?;
        let old = Self::swap_grant(&mut tx, creator, channel, grant).await?;
        tx.commit().await?;
        Ok(old)
    }

    /// 作成者×チャンネルの許可を `grant` にし、違う古い許可があれば返す。
    async fn swap_grant(
        tx: &mut sqlx::Transaction<'_, sqlx::Postgres>,
        creator: &str,
        channel: &str,
        grant: &str,
    ) -> Result<Option<String>, sqlx::Error> {
        let old: Option<String> = sqlx::query_scalar(
            "SELECT grant_id FROM reminder_grants WHERE creator_id = $1 AND channel_id = $2 FOR UPDATE",
        )
        .bind(creator)
        .bind(channel)
        .fetch_optional(&mut **tx)
        .await?;
        sqlx::query(
            "INSERT INTO reminder_grants (creator_id, channel_id, grant_id) VALUES ($1, $2, $3) \
             ON CONFLICT (creator_id, channel_id) DO UPDATE SET grant_id = EXCLUDED.grant_id, updated_at = now()",
        )
        .bind(creator)
        .bind(channel)
        .bind(grant)
        .execute(&mut **tx)
        .await?;
        Ok(old.filter(|old| old != grant))
    }

    // ---- 利用者の設定 ----

    pub async fn user(&self, user: &str) -> Result<UserSettings, sqlx::Error> {
        let row = sqlx::query(
            "SELECT dm_channel_id, time_zone, client_time_zone FROM zoobot_users WHERE user_id = $1",
        )
        .bind(user)
        .fetch_optional(&self.pool)
        .await?;
        Ok(match row {
            Some(row) => UserSettings {
                dm_channel_id: row.try_get("dm_channel_id")?,
                time_zone: row.try_get("time_zone")?,
                client_time_zone: row.try_get("client_time_zone")?,
            },
            None => UserSettings::default(),
        })
    }

    pub async fn set_dm_channel(&self, user: &str, channel: &str) -> Result<(), sqlx::Error> {
        sqlx::query(
            "INSERT INTO zoobot_users (user_id, dm_channel_id) VALUES ($1, $2) \
             ON CONFLICT (user_id) DO UPDATE SET dm_channel_id = EXCLUDED.dm_channel_id, updated_at = now()",
        )
        .bind(user)
        .bind(channel)
        .execute(&self.pool)
        .await?;
        Ok(())
    }

    /// `/remind tz`。`None` で解除。
    pub async fn set_time_zone(&self, user: &str, tz: Option<&str>) -> Result<(), sqlx::Error> {
        let mut tx = self.pool.begin().await?;
        if !self.claim_event(&mut tx).await? {
            return Ok(());
        }
        sqlx::query(
            "INSERT INTO zoobot_users (user_id, time_zone) VALUES ($1, $2) \
             ON CONFLICT (user_id) DO UPDATE SET time_zone = EXCLUDED.time_zone, updated_at = now()",
        )
        .bind(user)
        .bind(tz)
        .execute(&mut *tx)
        .await?;
        tx.commit().await?;
        Ok(())
    }

    /// 受け取った `client_timezone` を覚える（変わったときだけ書く）。
    pub async fn record_client_time_zone(&self, user: &str, tz: &str) -> Result<(), sqlx::Error> {
        sqlx::query(
            "INSERT INTO zoobot_users (user_id, client_time_zone) VALUES ($1, $2) \
             ON CONFLICT (user_id) DO UPDATE SET client_time_zone = EXCLUDED.client_time_zone, updated_at = now() \
             WHERE zoobot_users.client_time_zone IS DISTINCT FROM EXCLUDED.client_time_zone",
        )
        .bind(user)
        .bind(tz)
        .execute(&self.pool)
        .await?;
        Ok(())
    }

    // ---- ブロック ----

    /// `user` が `blocked` からのリマインダーを止める。有効なものは完了にする。上限を超えるなら false。
    pub async fn block(
        &self,
        user: &str,
        blocked: &str,
        limits: &Limits,
    ) -> Result<bool, sqlx::Error> {
        let mut tx = self.pool.begin().await?;
        if !self.claim_event(&mut tx).await? {
            return Ok(true);
        }
        Self::lock_users(&mut tx, &[user]).await?;
        let count = Self::count_upto(
            &mut tx,
            "SELECT count(*) FROM (SELECT 1 FROM reminder_blocks WHERE user_id = $1 LIMIT $2) b",
            user,
            limits.blocks_per_user,
        )
        .await?;
        let exists: bool = sqlx::query_scalar(
            "SELECT EXISTS(SELECT 1 FROM reminder_blocks WHERE user_id = $1 AND blocked_user_id = $2)",
        )
        .bind(user)
        .bind(blocked)
        .fetch_one(&mut *tx)
        .await?;
        if !exists {
            if count >= limits.blocks_per_user {
                return Ok(false);
            }
            sqlx::query("INSERT INTO reminder_blocks (user_id, blocked_user_id) VALUES ($1, $2)")
                .bind(user)
                .bind(blocked)
                .execute(&mut *tx)
                .await?;
        }
        sqlx::query(
            "UPDATE reminders SET status = 'done', completed_at = now(), snoozed_until = NULL \
             WHERE target_user_id = $1 AND status = 'active' AND target_kind = 'user' AND creator_id = $2",
        )
        .bind(user)
        .bind(blocked)
        .execute(&mut *tx)
        .await?;
        // 確定済みで未投稿の発火（再試行待ちを含む。1 回だけのものは確定で完了になっている）も取り消す。
        sqlx::query(CANCEL_BLOCKED_FIRES_SQL)
            .bind(user)
            .bind(blocked)
            .execute(&mut *tx)
            .await?;
        tx.commit().await?;
        Ok(true)
    }

    pub async fn unblock(&self, user: &str, blocked: &str) -> Result<bool, sqlx::Error> {
        let mut tx = self.pool.begin().await?;
        if !self.claim_event(&mut tx).await? {
            return Ok(false);
        }
        let done =
            sqlx::query("DELETE FROM reminder_blocks WHERE user_id = $1 AND blocked_user_id = $2")
                .bind(user)
                .bind(blocked)
                .execute(&mut *tx)
                .await?;
        tx.commit().await?;
        Ok(done.rows_affected() == 1)
    }

    // ---- 退会・保持期間 ----

    /// 退会（無効化）した利用者のデータを消す。作ったもの・受け取るもの・ブロック・設定。
    /// 使われなくなった投稿許可を返す。
    pub async fn purge_user(&self, user: &str) -> Result<Vec<String>, sqlx::Error> {
        let mut tx = self.pool.begin().await?;
        Self::lock_users(&mut tx, &[user]).await?;
        sqlx::query("DELETE FROM reminders WHERE creator_id = $1")
            .bind(user)
            .execute(&mut *tx)
            .await?;
        let grants: Vec<String> = sqlx::query_scalar(
            "DELETE FROM reminder_grants WHERE creator_id = $1 RETURNING grant_id",
        )
        .bind(user)
        .fetch_all(&mut *tx)
        .await?;
        sqlx::query("DELETE FROM reminders WHERE target_user_id = $1")
            .bind(user)
            .execute(&mut *tx)
            .await?;
        sqlx::query("DELETE FROM reminder_creations WHERE creator_id = $1")
            .bind(user)
            .execute(&mut *tx)
            .await?;
        sqlx::query("DELETE FROM reminder_blocks WHERE user_id = $1")
            .bind(user)
            .execute(&mut *tx)
            .await?;
        sqlx::query("DELETE FROM reminder_blocks WHERE blocked_user_id = $1")
            .bind(user)
            .execute(&mut *tx)
            .await?;
        sqlx::query("DELETE FROM zoobot_users WHERE user_id = $1")
            .bind(user)
            .execute(&mut *tx)
            .await?;
        // 再承認待ちで残した知らせ（リマインダーに結び付かない）。索引 reminder_notices_deferred。
        sqlx::query("DELETE FROM reminder_notices WHERE creator_id = $1 AND reminder_id IS NULL")
            .bind(user)
            .execute(&mut *tx)
            .await?;
        tx.commit().await?;
        Ok(grants)
    }

    /// 保持期間を過ぎた完了済みのリマインダー・終わった発火の記録・作成の記録・操作の記録を、それぞれ最大
    /// `batch` 行消す（1 回の SQL の上限。残っていれば `more`。呼び出し側が繰り返す）。
    pub async fn purge_expired(&self, batch: i64) -> Result<Purged, sqlx::Error> {
        let mut tx = self.pool.begin().await?;
        let rows = sqlx::query(
            "DELETE FROM reminders WHERE id IN (SELECT id FROM reminders WHERE status = 'done' \
             AND completed_at < now() - make_interval(days => $1::int) ORDER BY completed_at LIMIT $2) \
             RETURNING creator_id, target_kind, target_channel_id",
        )
        .bind(RETENTION_DAYS as i32)
        .bind(batch)
        .fetch_all(&mut *tx)
        .await?;
        let mut released: Vec<(String, String)> = Vec::new();
        for row in &rows {
            let kind: String = row.try_get("target_kind")?;
            let channel: Option<String> = row.try_get("target_channel_id")?;
            if kind == "channel"
                && let Some(channel) = channel
            {
                let pair = (row.try_get::<String, _>("creator_id")?, channel);
                if !released.contains(&pair) {
                    released.push(pair);
                }
            }
        }
        let mut orphan_grants = Vec::new();
        for (creator, channel) in &released {
            if let Some(grant) = release_grant(&mut tx, creator, channel).await? {
                orphan_grants.push(grant);
            }
        }
        let fires = sqlx::query(
            "DELETE FROM reminder_fires WHERE (reminder_id, fire_at) IN (SELECT reminder_id, fire_at \
             FROM reminder_fires WHERE state <> 'pending' AND finished_at < now() - make_interval(days => $1::int) \
             ORDER BY finished_at LIMIT $2)",
        )
        .bind(RETENTION_DAYS as i32)
        .bind(batch)
        .execute(&mut *tx)
        .await?
        .rows_affected();
        // 作成の記録は、作成の頻度（直近 1 日）と、作成イベントの再送の判定に使う。Zoo は未 ACK の配信を
        // 作成から 30 日残し、管理者の手動の再送はその時点から 24 時間有効にするので、その間（31 日）は残す。
        let creations = sqlx::query(
            "DELETE FROM reminder_creations WHERE reminder_id = ANY(ARRAY(SELECT reminder_id FROM reminder_creations \
             WHERE created_at < now() - make_interval(days => $2) ORDER BY created_at LIMIT $1))",
        )
        .bind(batch)
        .bind(CREATION_RECORD_DAYS)
        .execute(&mut *tx)
        .await?
        .rows_affected();
        // 処理済みの操作も、作成の記録と同じ期間（手動の再送が届きうる 31 日）残す。
        let operations = sqlx::query(
            "DELETE FROM reminder_operations WHERE event_id = ANY(ARRAY(SELECT event_id FROM reminder_operations \
             WHERE created_at < now() - make_interval(days => $2) ORDER BY created_at LIMIT $1))",
        )
        .bind(batch)
        .bind(CREATION_RECORD_DAYS)
        .execute(&mut *tx)
        .await?
        .rows_affected();
        tx.commit().await?;
        let full = batch as u64;
        Ok(Purged {
            reminders: rows.len() as u64,
            fires,
            orphan_grants,
            more: [rows.len() as u64, fires, creations, operations].contains(&full),
        })
    }

    // ---- 発火 ----

    /// 期限の来たリマインダーを最大 `batch` 件取り、次の回を進めて、発火の記録を作る（1 つのトランザクション）。
    /// `confirm` は行と予定の時刻から、本文と次の規則どおりの回を決める。確定した件数を返す。
    pub async fn confirm_due(
        &self,
        now: Timestamp,
        batch: i64,
        confirm: impl Fn(&Reminder, Timestamp) -> Confirmed,
    ) -> Result<usize, sqlx::Error> {
        let mut tx = self.pool.begin().await?;
        let sql = const_format_reminder(concat!(
            "WHERE status = 'active' AND due_at <= ",
            ts!("$1"),
            " ORDER BY due_at LIMIT $2 FOR UPDATE SKIP LOCKED"
        ));
        let rows = sqlx::query(sqlx::AssertSqlSafe(sql))
            .bind(now.as_microsecond())
            .bind(batch)
            .fetch_all(&mut *tx)
            .await?;
        let reminders: Vec<Reminder> = rows.iter().map(decode).collect::<Result<_, _>>()?;
        for r in &reminders {
            let Some(fire_at) = r.due_at else { continue };
            let snooze_due = r.snoozed_until.is_some_and(|s| s <= now);
            let regular_due = r.next_fire_at.is_some_and(|n| n <= now);
            let confirmed = confirm(r, fire_at);
            let next_fire_at = if regular_due {
                confirmed.next_fire_at
            } else {
                r.next_fire_at
            };
            let snoozed_until = if snooze_due { None } else { r.snoozed_until };
            let done = next_fire_at.is_none() && snoozed_until.is_none();
            sqlx::query(concat!(
                "INSERT INTO reminder_fires (reminder_id, fire_at, message_id, rendered_content) VALUES ($1, ",
                ts!("$2"),
                ", $3, $4) ON CONFLICT (reminder_id, fire_at) DO NOTHING"
            ))
            .bind(r.id)
            .bind(fire_at.as_microsecond())
            .bind(fire_message_id(r.id, fire_at))
            .bind(&confirmed.content)
            .execute(&mut *tx)
            .await?;
            sqlx::query(concat!(
                "UPDATE reminders SET next_fire_at = ",
                ts!("$2"),
                ", snoozed_until = ",
                ts!("$3"),
                ", status = CASE WHEN $4 THEN 'done' ELSE 'active' END, ",
                "completed_at = CASE WHEN $4 THEN now() ELSE NULL END, last_fired_at = ",
                ts!("$5"),
                ", fire_count = fire_count + 1 WHERE id = $1"
            ))
            .bind(r.id)
            .bind(next_fire_at.map(|t| t.as_microsecond()))
            .bind(snoozed_until.map(|t| t.as_microsecond()))
            .bind(done)
            .bind(fire_at.as_microsecond())
            .execute(&mut *tx)
            .await?;
        }
        tx.commit().await?;
        Ok(reminders.len())
    }

    /// 投稿する発火を最大 `batch` 件取り出し、試行回数を数えてリースを付ける。
    pub async fn claim_fires(&self, batch: i64) -> Result<Vec<Fire>, sqlx::Error> {
        let rows = sqlx::query(concat!(
            "WITH c AS (SELECT reminder_id, fire_at FROM reminder_fires WHERE state = 'pending' ",
            "AND next_attempt_at <= now() ORDER BY next_attempt_at LIMIT $1 FOR UPDATE SKIP LOCKED) ",
            "UPDATE reminder_fires f SET ",
            "next_attempt_at = now() + make_interval(secs => $2::int), leases = f.leases + 1 ",
            "FROM c, reminders r LEFT JOIN reminder_grants g ON g.creator_id = r.creator_id ",
            "AND g.channel_id = r.target_channel_id WHERE f.reminder_id = c.reminder_id AND f.fire_at = c.fire_at AND r.id = f.reminder_id ",
            "RETURNING f.reminder_id, ",
            us!("f.fire_at"),
            " AS fire_us, f.message_id, f.channel_id, f.rendered_content, f.body_posted_at IS NOT NULL AS body_posted, f.attempts, (f.maybe_posted OR f.leases > f.attempts + 1) AS unsure, r.target_kind, r.creator_id, ",
            "r.target_user_id, r.target_channel_id, g.grant_id AS post_grant_id, r.number, r.status"
        ))
        .bind(batch)
        .bind(LEASE_SECONDS as i32)
        .fetch_all(&self.pool)
        .await?;
        rows.iter()
            .map(|row| {
                let kind: String = row.try_get("target_kind")?;
                let status: String = row.try_get("status")?;
                Ok(Fire {
                    reminder_id: row.try_get("reminder_id")?,
                    fire_at_us: row.try_get("fire_us")?,
                    message_id: row.try_get("message_id")?,
                    channel_id: row.try_get("channel_id")?,
                    content: row.try_get("rendered_content")?,
                    body_posted: row.try_get("body_posted")?,
                    attempts: row.try_get("attempts")?,
                    unsure: row.try_get("unsure")?,
                    kind: TargetKind::parse(&kind).unwrap_or(TargetKind::SelfDm),
                    creator_id: row.try_get("creator_id")?,
                    target_user_id: row.try_get("target_user_id")?,
                    target_channel_id: row.try_get("target_channel_id")?,
                    post_grant_id: row.try_get("post_grant_id")?,
                    number: row.try_get("number")?,
                    active: status == "active",
                })
            })
            .collect()
    }

    /// 本文を投稿できたことを記録する（ボタンを付ける前）。再試行では本文を投稿し直さない。
    pub async fn fire_body_posted(&self, fire: &Fire) -> Result<(), sqlx::Error> {
        sqlx::query(concat!(
            // 主キーだけで引く（state の条件を足すと、pending の部分索引を全部読む計画を選ぶことがある）。
            "UPDATE reminder_fires SET body_posted_at = now() WHERE reminder_id = $1 AND fire_at = ",
            ts!("$2"),
            " AND body_posted_at IS NULL"
        ))
        .bind(fire.reminder_id)
        .bind(fire.fire_at_us)
        .execute(&self.pool)
        .await?;
        Ok(())
    }

    /// 発火の投稿先を決めて保存する（再試行でも同じチャンネルに送る）。
    pub async fn set_fire_channel(&self, fire: &Fire, channel: &str) -> Result<(), sqlx::Error> {
        sqlx::query(concat!(
            "UPDATE reminder_fires SET channel_id = $3 WHERE reminder_id = $1 AND fire_at = ",
            ts!("$2"),
            " AND channel_id IS NULL"
        ))
        .bind(fire.reminder_id)
        .bind(fire.fire_at_us)
        .bind(channel)
        .execute(&self.pool)
        .await?;
        Ok(())
    }

    /// 保存した DM が使えなくなった（開き直した）ので、投稿先とメッセージの ID を移す。ID は前の ID と
    /// 新しいチャンネルから決める（Zoo は同じ ID の別チャンネルへの投稿を 404 にするため、変える）。
    pub async fn move_fire_channel(
        &self,
        fire: &Fire,
        channel: &str,
        message_id: Uuid,
    ) -> Result<(), sqlx::Error> {
        sqlx::query(MOVE_FIRE_SQL)
            .bind(fire.reminder_id)
            .bind(fire.fire_at_us)
            .bind(channel)
            .bind(message_id)
            .execute(&self.pool)
            .await?;
        Ok(())
    }

    /// 保存した Bot DM を捨てる（その DM に投稿できなかった）。`channel` のままのときだけ。
    pub async fn forget_dm_channel(&self, user: &str, channel: &str) -> Result<(), sqlx::Error> {
        sqlx::query(
            "UPDATE zoobot_users SET dm_channel_id = NULL, updated_at = now() WHERE user_id = $1 AND dm_channel_id = $2",
        )
        .bind(user)
        .bind(channel)
        .execute(&self.pool)
        .await?;
        Ok(())
    }

    /// 投稿の直前に、この発火を投稿してよいかを確かめる。投稿しないとき true。
    ///
    /// 取り出した後（同じバッチの前の投稿を待つ間など）に、完了（`cancelled`）・削除（行が無い）・
    /// 投稿済みになったものは投稿しない。メンバー宛てで、受け取る人が作成者をブロックしていれば、
    /// ここで取り消す。主キーで 1 行と、ブロックの主キーで 1 行を見るだけ。
    pub async fn skip_before_post(&self, fire: &Fire) -> Result<bool, sqlx::Error> {
        let target = match fire.kind {
            TargetKind::User => fire.target_user_id.as_deref(),
            _ => None,
        };
        sqlx::query_scalar(SKIP_BEFORE_POST_SQL)
            .bind(fire.reminder_id)
            .bind(fire.fire_at_us)
            .bind(target)
            .bind(&fire.creator_id)
            .fetch_one(&self.pool)
            .await
    }

    /// 作成者×チャンネルの、いまの投稿許可（取り出した後に差し替わったかを確かめる）。
    pub async fn current_grant(
        &self,
        creator: &str,
        channel: &str,
    ) -> Result<Option<String>, sqlx::Error> {
        sqlx::query_scalar(
            "SELECT grant_id FROM reminder_grants WHERE creator_id = $1 AND channel_id = $2",
        )
        .bind(creator)
        .bind(channel)
        .fetch_optional(&self.pool)
        .await
    }

    pub async fn fire_posted(&self, fire: &Fire) -> Result<(), sqlx::Error> {
        sqlx::query(FIRE_POSTED_SQL)
            .bind(fire.reminder_id)
            .bind(fire.fire_at_us)
            .execute(&self.pool)
            .await?;
        Ok(())
    }

    /// 投稿に失敗した。`retry_in` があれば、その後に試し直す（試行の上限を超えたら `failed`）。
    /// `failed` にしたなら true。そのとき、チャンネル宛てはリマインダーを止め、`notice`（作成者への通知の本文）
    /// があれば未送信の通知として残す（同じトランザクション）。`body_posted` なら（本文は届いたがボタンを付けられ
    /// なかった）、再試行の予約と同じ更新で本文の投稿も記録する（先の `fire_body_posted` が失敗していても、
    /// 次の試行を本文の投稿し直しから始めない）。
    pub async fn fire_failed(
        &self,
        fire: &Fire,
        error: &str,
        retry_in: Option<i64>,
        notice: Option<&str>,
        body_posted: bool,
        maybe_posted: bool,
    ) -> Result<bool, sqlx::Error> {
        let error: String = error.chars().take(200).collect();
        let give_up = retry_in.is_none() || fire.attempts + 1 >= MAX_ATTEMPTS;
        if !give_up {
            sqlx::query(FIRE_RETRY_SQL)
                .bind(fire.reminder_id)
                .bind(fire.fire_at_us)
                .bind(&error)
                .bind(retry_in.unwrap_or(60) as i32)
                .bind(body_posted)
                .bind(maybe_posted)
                .execute(&self.pool)
                .await?;
            return Ok(false);
        }
        // あきらめる: 発火を failed にし、チャンネル宛てはリマインダーを止め、作成者への通知を未送信として
        // 残す。すべて同じトランザクションで確定する（通知の前に止まっても、通知を取りこぼさない）。
        let mut tx = self.pool.begin().await?;
        let failed = sqlx::query(FIRE_FAILED_SQL)
            .bind(fire.reminder_id)
            .bind(fire.fire_at_us)
            .bind(&error)
            .execute(&mut *tx)
            .await?;
        if failed.rows_affected() == 1 {
            if fire.kind == TargetKind::Channel {
                sqlx::query(
                    "UPDATE reminders SET status = 'done', completed_at = now(), snoozed_until = NULL \
                     WHERE id = $1 AND status = 'active'",
                )
                .bind(fire.reminder_id)
                .execute(&mut *tx)
                .await?;
                sqlx::query(CANCEL_PENDING_FIRES_SQL)
                    .bind(fire.reminder_id)
                    .execute(&mut *tx)
                    .await?;
            }
            if let Some(content) = notice {
                sqlx::query(
                    "INSERT INTO reminder_notices (id, reminder_id, creator_id, content) VALUES ($1, $2, $3, $4) \
                     ON CONFLICT (id) DO NOTHING",
                )
                .bind(notice_id(fire.message_id))
                .bind(fire.reminder_id)
                .bind(&fire.creator_id)
                .bind(content)
                .execute(&mut *tx)
                .await?;
            }
        }
        tx.commit().await?;
        Ok(true)
    }

    /// 後で取り消すために残す（まだ始めない。同じ許可は 1 行）。作れなかった作成の許可の片付けで使う。
    /// 採用されている（作成者×チャンネルの許可になっている）許可は残さない。この後に採用されたら、採用する
    /// 作成が行を消す（[`Self::create_with_grant`]）。
    pub async fn queue_grant_revocations(&self, grants: &[String]) -> Result<(), sqlx::Error> {
        sqlx::query(
            "INSERT INTO reminder_grant_revocations (grant_id) SELECT g FROM unnest($1::text[]) g \
             WHERE NOT EXISTS (SELECT 1 FROM reminder_grants WHERE grant_id = g) \
             ON CONFLICT (grant_id) DO NOTHING",
        )
        .bind(grants)
        .execute(&self.pool)
        .await?;
        Ok(())
    }

    /// 許可の取り消しを始める（Zoo に DELETE を送る直前に呼ぶ）。許可ごとの advisory lock の下で、採用されて
    /// いない（`reminder_grants` に無い）ことを確かめ、`started_at` を書く。この後に同じ許可を採用しようとした
    /// 作成は、行を見て断る（取り消した許可を採用しない）。採用されていれば、残した行を消して false（取り消さない）。
    /// 取り消し済みの行があっても false。
    pub async fn begin_grant_revocation(&self, grant: &str) -> Result<bool, sqlx::Error> {
        let mut tx = self.pool.begin().await?;
        Self::lock_grant(&mut tx, grant).await?;
        let adopted: bool =
            sqlx::query_scalar("SELECT EXISTS (SELECT 1 FROM reminder_grants WHERE grant_id = $1)")
                .bind(grant)
                .fetch_one(&mut *tx)
                .await?;
        let begun = if adopted {
            sqlx::query("DELETE FROM reminder_grant_revocations WHERE grant_id = $1")
                .bind(grant)
                .execute(&mut *tx)
                .await?;
            false
        } else {
            sqlx::query(
                "INSERT INTO reminder_grant_revocations (grant_id, started_at) VALUES ($1, now()) \
                 ON CONFLICT (grant_id) DO UPDATE SET started_at = now() \
                 WHERE reminder_grant_revocations.revoked_at IS NULL RETURNING 1",
            )
            .bind(grant)
            .fetch_optional(&mut *tx)
            .await?
            .is_some()
        };
        tx.commit().await?;
        Ok(begun)
    }

    /// 許可ごとの advisory lock（取り消しの開始と、作成での採用を直列にする）。
    async fn lock_grant(
        tx: &mut Transaction<'_, Postgres>,
        grant: &str,
    ) -> Result<(), sqlx::Error> {
        sqlx::query("SELECT pg_advisory_xact_lock(hashtextextended('zoobot:grant:' || $1, 0))")
            .bind(grant)
            .execute(&mut **tx)
            .await?;
        Ok(())
    }

    /// 1 日（採用を断る印の期間）を過ぎた取り消し済みの行を、古い順に `batch` 行まで消す（索引
    /// reminder_grant_revocations_revoked の範囲）。消した行数を返す（`batch` なら、まだ残っている）。
    pub async fn purge_revoked_grant_marks(&self, batch: i64) -> Result<u64, sqlx::Error> {
        Ok(sqlx::query(
            "DELETE FROM reminder_grant_revocations WHERE grant_id = ANY(ARRAY(SELECT grant_id \
             FROM reminder_grant_revocations WHERE revoked_at < now() - interval '1 day' \
             ORDER BY revoked_at LIMIT $1))",
        )
        .bind(batch)
        .execute(&self.pool)
        .await?
        .rows_affected())
    }

    /// 取り消し直す許可（取り消し済みを除く）を古い順に `batch` 件。許可の期限（400 日）を過ぎた行は Zoo が
    /// 失効させるので、先に消す（索引 reminder_grant_revocations_created の範囲。取り出しは _pending）。
    pub async fn claim_grant_revocations(&self, batch: i64) -> Result<Vec<String>, sqlx::Error> {
        sqlx::query(
            "DELETE FROM reminder_grant_revocations WHERE grant_id = ANY(ARRAY(SELECT grant_id \
             FROM reminder_grant_revocations WHERE created_at < now() - interval '400 days' \
             ORDER BY created_at LIMIT $1))",
        )
        .bind(batch)
        .execute(&self.pool)
        .await?;
        sqlx::query_scalar(
            "SELECT grant_id FROM reminder_grant_revocations WHERE revoked_at IS NULL \
             ORDER BY created_at LIMIT $1",
        )
        .bind(batch)
        .fetch_all(&self.pool)
        .await
    }

    /// 取り消せた（既に無い）許可に印を付ける（1 日残し、その間は採用を断る）。
    pub async fn grant_revocations_done(&self, grants: &[String]) -> Result<(), sqlx::Error> {
        if grants.is_empty() {
            return Ok(());
        }
        sqlx::query(
            "UPDATE reminder_grant_revocations SET revoked_at = now() WHERE grant_id = ANY($1)",
        )
        .bind(grants)
        .execute(&self.pool)
        .await?;
        Ok(())
    }

    /// App の再承認待ちで続けられなかった操作の知らせを、操作した人（`user`）の Bot DM へ送る通知として残す
    /// （[`deferred_notice_id`] で、同じイベントからは 1 つだけ）。承認の後に、失敗の通知と同じ流れで送る。
    pub async fn add_deferred_notice(
        &self,
        event_id: &str,
        user: &str,
        content: &str,
    ) -> Result<(), sqlx::Error> {
        sqlx::query(
            "INSERT INTO reminder_notices (id, reminder_id, creator_id, content) VALUES ($1, NULL, $2, $3) \
             ON CONFLICT (id) DO NOTHING",
        )
        .bind(deferred_notice_id(event_id))
        .bind(user)
        .bind(content)
        .execute(&self.pool)
        .await?;
        Ok(())
    }

    /// 送る時刻の来た、未送信の通知を取り出す（送る間のリースを付ける。止まったらリースの後に取り直す）。
    pub async fn claim_notices(&self, batch: i64) -> Result<Vec<Notice>, sqlx::Error> {
        let rows = sqlx::query(
            "WITH c AS (SELECT id FROM reminder_notices WHERE next_attempt_at <= now() \
             ORDER BY next_attempt_at LIMIT $1 FOR UPDATE SKIP LOCKED) \
             UPDATE reminder_notices n SET next_attempt_at = now() + make_interval(secs => $2::int) \
             FROM c WHERE n.id = c.id RETURNING n.id, n.creator_id, n.content, n.attempts",
        )
        .bind(batch)
        .bind(LEASE_SECONDS as i32)
        .fetch_all(&self.pool)
        .await?;
        rows.iter()
            .map(|row| {
                Ok(Notice {
                    id: row.try_get("id")?,
                    creator_id: row.try_get("creator_id")?,
                    content: row.try_get("content")?,
                    attempts: row.try_get("attempts")?,
                })
            })
            .collect()
    }

    /// 通知を送れた（または、あきらめた）: 行を消す。
    pub async fn notice_done(&self, notice: &Notice) -> Result<(), sqlx::Error> {
        sqlx::query("DELETE FROM reminder_notices WHERE id = $1")
            .bind(notice.id)
            .execute(&self.pool)
            .await?;
        Ok(())
    }

    /// 通知を送れなかった。`retry_in` 秒後に試し直す。試行の上限（[`MAX_ATTEMPTS`]）に達したか、試し直さない
    /// （`None`）なら、行を消して true（あきらめた）。
    pub async fn notice_failed(
        &self,
        notice: &Notice,
        retry_in: Option<i64>,
    ) -> Result<bool, sqlx::Error> {
        let give_up = retry_in.is_none() || notice.attempts + 1 >= MAX_ATTEMPTS;
        if give_up {
            self.notice_done(notice).await?;
        } else {
            sqlx::query(
                "UPDATE reminder_notices SET attempts = attempts + 1, \
                 next_attempt_at = now() + make_interval(secs => $2::int) WHERE id = $1",
            )
            .bind(notice.id)
            .bind(retry_in.unwrap_or(60) as i32)
            .execute(&self.pool)
            .await?;
        }
        Ok(give_up)
    }

    /// 発火のループが次に処理する時刻（期限か、発火の再試行）。無ければ `None`。どちらも索引の先頭 1 行。
    pub async fn next_wake(&self) -> Result<Option<Timestamp>, sqlx::Error> {
        let us: Option<i64> = sqlx::query_scalar(concat!(
            "SELECT LEAST((SELECT ",
            us!("due_at"),
            " FROM reminders WHERE status = 'active' ORDER BY due_at LIMIT 1), (SELECT ",
            us!("next_attempt_at"),
            " FROM reminder_fires WHERE state = 'pending' ORDER BY next_attempt_at LIMIT 1))"
        ))
        .fetch_one(&self.pool)
        .await?;
        Ok(timestamp(us))
    }

    /// 通知のループが次に送る時刻（未送信の通知の `next_attempt_at`）。索引 reminder_notices_due の先頭 1 行。
    pub async fn next_notice_wake(&self) -> Result<Option<Timestamp>, sqlx::Error> {
        let us: Option<i64> = sqlx::query_scalar(concat!(
            "SELECT (SELECT ",
            us!("next_attempt_at"),
            " FROM reminder_notices ORDER BY next_attempt_at LIMIT 1)"
        ))
        .fetch_one(&self.pool)
        .await?;
        Ok(timestamp(us))
    }
}

/// 作成者×チャンネルのチャンネル宛てが 1 つも残っていなければ、投稿許可の行を消して許可を返す
/// （呼び出し側が Zoo で取り消す）。
async fn release_grant(
    tx: &mut Transaction<'_, Postgres>,
    creator: &str,
    channel: &str,
) -> Result<Option<String>, sqlx::Error> {
    sqlx::query_scalar(
        "DELETE FROM reminder_grants WHERE creator_id = $1 AND channel_id = $2 AND NOT EXISTS ( \
         SELECT 1 FROM reminders WHERE creator_id = $1 AND target_channel_id = $2 AND target_kind = 'channel') \
         RETURNING grant_id",
    )
    .bind(creator)
    .bind(channel)
    .fetch_optional(&mut **tx)
    .await
}

fn const_format_reminder(tail: &str) -> String {
    format!("SELECT {REMINDER_COLUMNS} FROM reminders {tail}")
}
