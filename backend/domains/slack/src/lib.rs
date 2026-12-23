mod apps;
mod auth;
mod config;
pub mod convert;
pub mod crypto;
mod error;
pub mod events;
pub mod export;
mod owner;
pub mod ports;
pub mod reformat;
mod rows;
mod runtime;
mod state;
mod validation;
pub use config::{S3Config, SlackBackfillConfig, SlackConfig};
pub use runtime::*;

pub use error::Error;

pub const MAX_FORWARDED_MESSAGES_PER_MESSAGE: usize = 5;

pub const MAX_MESSAGE_CONTENT_LENGTH: usize = 40_000;

use sha2::{Digest, Sha256};

/// A sample of the due ZIP and channel sync queues, capped at 101.
pub const QUEUE_DUE_SQL: &str = include_str!("queue_due.sql");

/// Slack 側の識別子から決定的な UUID を作る。再取り込み・差分同期でも同じ行を指すため冪等になる。
pub fn stable_id(namespace: &str, parts: &[&str]) -> String {
    let digest = Sha256::digest(format!("slack-{namespace}:{}", parts.join(":")));
    uuid::Uuid::from_slice(&digest[..16])
        .expect("16 bytes")
        .to_string()
}

pub fn message_id(team: &str, channel: &str, ts: &str) -> String {
    stable_id("message", &[team, channel, ts])
}

pub fn channel_id(team: &str, slack_channel: &str) -> String {
    stable_id("channel", &[team, slack_channel])
}

pub fn user_id(team: &str, slack_user: &str) -> String {
    stable_id("user", &[team, slack_user])
}

pub fn reaction_id(message: &str, user: &str, emoji: &str) -> String {
    stable_id("reaction", &[message, user, emoji])
}

pub fn attachment_id(team: &str, slack_file: &str) -> String {
    stable_id("file", &[team, slack_file])
}

/// Slack の ts (`1700000000.123456`) が数値として妥当か。SQL へ渡す前に検証する。
pub fn is_valid_ts(ts: &str) -> bool {
    let mut parts = ts.splitn(2, '.');
    let secs = parts.next().unwrap_or("");
    let frac = parts.next().unwrap_or("0");
    !secs.is_empty()
        && secs.len() <= 12
        && secs.bytes().all(|b| b.is_ascii_digit())
        && !frac.is_empty()
        && frac.len() <= 9
        && frac.bytes().all(|b| b.is_ascii_digit())
}

/// 専用ロールでは同じ登録処理を権限を限定した DB 関数で行う。
fn register_zip(restricted: bool) -> &'static str {
    if restricted {
        return "SELECT * FROM slack_private.register_zip($1,$2,$3,$4,$5)";
    }
    include_str!("import.sql")
        .split_once("FUNCTION slack_private.register_zip(")
        .unwrap()
        .1
        .split("$command$")
        .nth(1)
        .expect("register_zip body")
}

fn zip_removed(restricted: bool) -> &'static str {
    if restricted {
        return "SELECT slack_private.zip_removed($1,$2)";
    }
    include_str!("import.sql")
        .split_once("FUNCTION slack_private.zip_removed(")
        .unwrap()
        .1
        .split("$command$")
        .nth(1)
        .expect("zip_removed body")
}

fn record_map(restricted: bool) -> &'static str {
    if restricted {
        return "SELECT slack_private.record_map($1,$2,$3,$4)";
    }
    include_str!("import.sql")
        .split_once("FUNCTION slack_private.record_map(")
        .unwrap()
        .1
        .split("$command$")
        .nth(1)
        .expect("record_map body")
}

// 状態遷移を固定したコマンドだけを公開する。専用ロールは status を直接更新できない。
macro_rules! job_commands {
    ($($name:ident ($params:literal)),* $(,)?) => {
        $(fn $name(restricted: bool) -> &'static str {
            if restricted {
                return concat!("SELECT * FROM slack_private.",stringify!($name),"(",$params,")");
            }
            include_str!("import.sql")
                .split_once(concat!("FUNCTION slack_private.",stringify!($name),"("))
                .unwrap().1.split("$command$").nth(1).unwrap()
        })*
    };
}

job_commands! {
    refresh_names("$1,$2,$3"),
    move_queued_files("$1,$2"),
    reserve_upload("$1,$2,$3,$4,$5,$6"),
    enqueue_file("$1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14"),
    exhaust_jobs("$1"),
    fail_job("$1,$2,$3,$4,$5"),
    retire_export("$1"),
    cancel_stale(""),
    finish_analysis("$1,$2,$3,$4,$5"),
    finish_import("$1,$2,$3,$4,$5"),
    finish_files("$1,$2"),
}

pub const SKIPPED_SUBTYPES: &[&str] = &[
    "channel_join",
    "channel_leave",
    "channel_topic",
    "channel_purpose",
    "channel_name",
    "channel_archive",
    "channel_unarchive",
    "channel_convert_to_private",
    "channel_convert_to_public",
    "group_join",
    "group_leave",
    "group_topic",
    "group_purpose",
    "group_name",
    "group_archive",
    "group_unarchive",
    "pinned_item",
    "unpinned_item",
    "bot_add",
    "bot_remove",
    "bot_enable",
    "bot_disable",
    "tombstone",
    "joiner_notification",
    "reminder_add",
    // 編集・削除の履歴を含むエクスポートの記録。`ts` は編集・削除した日時で、投稿そのものではない
    // (`message_changed` は編集後の本文と投稿者を持つので、取り込むと別の投稿として重複して入る。
    // 編集してから削除した投稿は、元の記録がなくなっても、この記録が残る)
    "message_changed",
    "message_deleted",
];

mod api_import;
pub mod backfill_forwards;
mod batch;
mod cards;
mod hints;
mod import;
mod legacy_card;
mod link;
pub mod local;
mod metrics;
mod migration_notice;
mod recheck;
mod sync;
mod worker;

pub use auth::Authenticate;
pub use state::{WorkerState, router};

#[cfg(feature = "test-support")]
#[path = "../../core/tests/fixtures/slack.rs"]
mod core_fixture;
#[cfg(feature = "test-support")]
pub mod test_support;
