//! リマインダーの SQL。探索上限と実行計画は `apps/zoobot/docs/reminders.md` の「SQL の探索上限」。
//!
//! 時刻は Rust と DB の間をマイクロ秒の整数（UNIX 時刻）で受け渡す（sqlx に日時の型の機能を入れないため）。

use jiff::Timestamp;
use sqlx::postgres::PgRow;
use sqlx::{PgPool, Postgres, Row, Transaction};
use uuid::Uuid;

use super::model::{StoredRule, TargetKind, fire_message_id};

/// `$n`（マイクロ秒の整数）を timestamptz にする式。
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
    "id, creator_id, number, target_kind, target_user_id, target_channel_id, post_grant_id, creator_name, ",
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
    pub attempts: i32,
    pub kind: TargetKind,
    pub creator_id: String,
    pub target_user_id: Option<String>,
    pub target_channel_id: Option<String>,
    pub post_grant_id: Option<String>,
    pub number: i32,
    /// リマインダーがまだ有効か（ボタンを付けるか）。
    pub active: bool,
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
}

#[derive(Clone)]
pub struct ReminderStore {
    pool: PgPool,
}

impl ReminderStore {
    pub fn new(pool: PgPool) -> Self {
        Self { pool }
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
                return Ok(Created::Existing { number });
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
            return Ok(Created::ActiveLimit);
        }
        let minute = Self::count_upto(
            &mut tx,
            "SELECT count(*) FROM (SELECT 1 FROM reminders WHERE creator_id = $1 AND created_at > now() - interval '1 minute' LIMIT $2) r",
            creator,
            limits.per_minute,
        )
        .await?;
        let day = Self::count_upto(
            &mut tx,
            "SELECT count(*) FROM (SELECT 1 FROM reminders WHERE creator_id = $1 AND created_at > now() - interval '1 day' LIMIT $2) r",
            creator,
            limits.per_day,
        )
        .await?;
        if minute >= limits.per_minute || day >= limits.per_day {
            return Ok(Created::RateLimit);
        }
        if new.kind == TargetKind::User {
            let target = new.target_user_id.as_deref().unwrap_or_default();
            let blocked: bool = sqlx::query_scalar(
                "SELECT EXISTS(SELECT 1 FROM reminder_blocks WHERE user_id = $1 AND blocked_user_id = $2)",
            )
            .bind(target)
            .bind(creator)
            .fetch_one(&mut *tx)
            .await?;
            if blocked {
                return Ok(Created::Blocked);
            }
            let sent = Self::count_upto(
                &mut tx,
                "SELECT count(*) FROM (SELECT 1 FROM reminders WHERE creator_id = $1 AND status = 'active' AND target_kind = 'user' LIMIT $2) r",
                creator,
                limits.user_targets_per_creator,
            )
            .await?;
            if sent >= limits.user_targets_per_creator {
                return Ok(Created::UserTargetLimit);
            }
            let received = Self::count_upto(
                &mut tx,
                "SELECT count(*) FROM (SELECT 1 FROM reminders WHERE target_user_id = $1 AND status = 'active' AND target_kind = 'user' LIMIT $2) r",
                target,
                limits.received_per_target,
            )
            .await?;
            if received >= limits.received_per_target {
                return Ok(Created::ReceivedLimit);
            }
        }
        let number: i32 = sqlx::query_scalar(
            "SELECT COALESCE(max(number), 0) + 1 FROM reminders WHERE creator_id = $1",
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
            "post_grant_id, creator_name, content, source_event_id, source_channel_id, source_message_id, rule, ",
            "time_zone, next_fire_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, ",
            ts!("$15"),
            ")"
        ))
        .bind(new.id)
        .bind(creator)
        .bind(number)
        .bind(new.kind.as_str())
        .bind(&new.target_user_id)
        .bind(&new.target_channel_id)
        .bind(&new.post_grant_id)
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
        tx.commit().await?;
        Ok(Created::Created { number })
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
    pub async fn complete(&self, id: Uuid) -> Result<bool, sqlx::Error> {
        let done = sqlx::query(
            "UPDATE reminders SET status = 'done', completed_at = now(), snoozed_until = NULL \
             WHERE id = $1 AND status = 'active'",
        )
        .bind(id)
        .execute(&self.pool)
        .await?;
        Ok(done.rows_affected() == 1)
    }

    /// 次の 1 回を `until` にする（完了済みなら有効に戻す）。規則どおりの回は変えない。
    pub async fn snooze(&self, id: Uuid, until: Timestamp) -> Result<bool, sqlx::Error> {
        let done = sqlx::query(concat!(
            "UPDATE reminders SET snoozed_until = ",
            ts!("$2"),
            ", status = 'active', completed_at = NULL WHERE id = $1"
        ))
        .bind(id)
        .bind(until.as_microsecond())
        .execute(&self.pool)
        .await?;
        Ok(done.rows_affected() == 1)
    }

    /// 削除する。使われなくなった投稿許可があれば返す（呼び出し側が Zoo で取り消す）。
    pub async fn delete(&self, id: Uuid) -> Result<Option<String>, sqlx::Error> {
        let mut tx = self.pool.begin().await?;
        let row = sqlx::query("DELETE FROM reminders WHERE id = $1 RETURNING post_grant_id")
            .bind(id)
            .fetch_optional(&mut *tx)
            .await?;
        let orphan = match row {
            Some(row) => {
                let grant: Option<String> = row.try_get("post_grant_id")?;
                match grant {
                    Some(grant) => {
                        let used = grant_in_use(&mut tx, &grant).await?;
                        (!used).then_some(grant)
                    }
                    None => None,
                }
            }
            None => None,
        };
        tx.commit().await?;
        Ok(orphan)
    }

    /// 同じ作成者・同じチャンネルの、使える投稿許可（使い回す）。
    pub async fn reusable_grant(
        &self,
        creator: &str,
        channel: &str,
    ) -> Result<Option<String>, sqlx::Error> {
        sqlx::query_scalar(
            "SELECT post_grant_id FROM reminders WHERE creator_id = $1 AND target_channel_id = $2 \
             AND target_kind = 'channel' AND status = 'active' AND post_grant_id IS NOT NULL \
             ORDER BY created_at DESC LIMIT 1",
        )
        .bind(creator)
        .bind(channel)
        .fetch_optional(&self.pool)
        .await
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
        sqlx::query(
            "INSERT INTO zoobot_users (user_id, time_zone) VALUES ($1, $2) \
             ON CONFLICT (user_id) DO UPDATE SET time_zone = EXCLUDED.time_zone, updated_at = now()",
        )
        .bind(user)
        .bind(tz)
        .execute(&self.pool)
        .await?;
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
        tx.commit().await?;
        Ok(true)
    }

    pub async fn unblock(&self, user: &str, blocked: &str) -> Result<bool, sqlx::Error> {
        let done =
            sqlx::query("DELETE FROM reminder_blocks WHERE user_id = $1 AND blocked_user_id = $2")
                .bind(user)
                .bind(blocked)
                .execute(&self.pool)
                .await?;
        Ok(done.rows_affected() == 1)
    }

    // ---- 退会・保持期間 ----

    /// 退会（無効化）した利用者のデータを消す。作ったもの・受け取るもの・ブロック・設定。
    /// 使われなくなった投稿許可を返す。
    pub async fn purge_user(&self, user: &str) -> Result<Vec<String>, sqlx::Error> {
        let mut tx = self.pool.begin().await?;
        Self::lock_users(&mut tx, &[user]).await?;
        let grants: Vec<Option<String>> = sqlx::query_scalar(
            "DELETE FROM reminders WHERE creator_id = $1 RETURNING post_grant_id",
        )
        .bind(user)
        .fetch_all(&mut *tx)
        .await?;
        sqlx::query("DELETE FROM reminders WHERE target_user_id = $1")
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
        tx.commit().await?;
        let mut grants: Vec<String> = grants.into_iter().flatten().collect();
        grants.sort_unstable();
        grants.dedup();
        Ok(grants)
    }

    /// 保持期間（30 日）を過ぎた完了済みのリマインダーと、終わった発火の記録を、それぞれ最大 `batch` 行消す。
    pub async fn purge_expired(&self, batch: i64) -> Result<Purged, sqlx::Error> {
        let mut tx = self.pool.begin().await?;
        let rows = sqlx::query(
            "DELETE FROM reminders WHERE id IN (SELECT id FROM reminders WHERE status = 'done' \
             AND completed_at < now() - make_interval(days => $1::int) ORDER BY completed_at LIMIT $2) \
             RETURNING post_grant_id",
        )
        .bind(RETENTION_DAYS as i32)
        .bind(batch)
        .fetch_all(&mut *tx)
        .await?;
        let mut orphan_grants = Vec::new();
        for row in &rows {
            let grant: Option<String> = row.try_get("post_grant_id")?;
            if let Some(grant) = grant
                && !orphan_grants.contains(&grant)
                && !grant_in_use(&mut tx, &grant).await?
            {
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
        tx.commit().await?;
        Ok(Purged {
            reminders: rows.len() as u64,
            fires,
            orphan_grants,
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
            "UPDATE reminder_fires f SET attempts = f.attempts + 1, ",
            "next_attempt_at = now() + make_interval(secs => $2::int) ",
            "FROM c, reminders r WHERE f.reminder_id = c.reminder_id AND f.fire_at = c.fire_at AND r.id = f.reminder_id ",
            "RETURNING f.reminder_id, ",
            us!("f.fire_at"),
            " AS fire_us, f.message_id, f.channel_id, f.rendered_content, f.attempts, r.target_kind, r.creator_id, ",
            "r.target_user_id, r.target_channel_id, r.post_grant_id, r.number, r.status"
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
                    attempts: row.try_get("attempts")?,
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

    pub async fn fire_posted(&self, fire: &Fire) -> Result<(), sqlx::Error> {
        sqlx::query(concat!(
            "UPDATE reminder_fires SET state = 'posted', finished_at = now(), last_error = NULL \
             WHERE reminder_id = $1 AND state = 'pending' AND fire_at = ",
            ts!("$2")
        ))
        .bind(fire.reminder_id)
        .bind(fire.fire_at_us)
        .execute(&self.pool)
        .await?;
        Ok(())
    }

    /// 投稿に失敗した。`retry_in` があれば、その後に試し直す（試行の上限を超えたら `failed`）。
    /// `failed` にしたなら true。
    pub async fn fire_failed(
        &self,
        fire: &Fire,
        error: &str,
        retry_in: Option<i64>,
    ) -> Result<bool, sqlx::Error> {
        let error: String = error.chars().take(200).collect();
        let give_up = retry_in.is_none() || fire.attempts >= MAX_ATTEMPTS;
        if give_up {
            sqlx::query(concat!(
                "UPDATE reminder_fires SET state = 'failed', finished_at = now(), last_error = $3 \
                 WHERE reminder_id = $1 AND state = 'pending' AND fire_at = ",
                ts!("$2")
            ))
            .bind(fire.reminder_id)
            .bind(fire.fire_at_us)
            .bind(&error)
            .execute(&self.pool)
            .await?;
        } else {
            sqlx::query(concat!(
                "UPDATE reminder_fires SET next_attempt_at = now() + make_interval(secs => $4::int), last_error = $3 \
                 WHERE reminder_id = $1 AND state = 'pending' AND fire_at = ",
                ts!("$2")
            ))
            .bind(fire.reminder_id)
            .bind(fire.fire_at_us)
            .bind(&error)
            .bind(retry_in.unwrap_or(60) as i32)
            .execute(&self.pool)
            .await?;
        }
        Ok(give_up)
    }

    /// 次に処理する時刻（期限か、発火の再試行）。無ければ `None`。どちらも索引の先頭 1 行。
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
}

/// ほかのリマインダー（完了済みも含む）がこの投稿許可を使っているか。
async fn grant_in_use(
    tx: &mut Transaction<'_, Postgres>,
    grant: &str,
) -> Result<bool, sqlx::Error> {
    sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM reminders WHERE post_grant_id = $1)")
        .bind(grant)
        .fetch_one(&mut **tx)
        .await
}

fn const_format_reminder(tail: &str) -> String {
    format!("SELECT {REMINDER_COLUMNS} FROM reminders {tail}")
}
