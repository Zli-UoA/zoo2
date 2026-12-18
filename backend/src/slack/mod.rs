//! Slack 連携 (#115)。取り込み状態と Slack ID の対応表は Electric の Shape に載せない。
pub mod api_import;
pub mod backfill_forwards;
pub mod convert;
pub mod crypto;
pub mod events;
pub mod export;
pub mod hints;
pub mod import;
pub mod legacy_card;
pub mod link;
pub mod local;
pub mod migration_notice;
pub mod owner;
pub mod recheck;
pub mod reformat;
pub mod sync;
pub mod worker;

#[cfg(test)]
#[path = "../../domains/core/tests/fixtures/slack.rs"]
mod core_fixture;

pub use citadel_slack::{attachment_id, channel_id, is_valid_ts, message_id, user_id};
use citadel_slack::{
    cancel_stale, enqueue_file, exhaust_jobs, fail_job, finish_analysis, finish_files,
    finish_import, move_queued_files, reaction_id, record_map, refresh_names, register_zip,
    reserve_upload, retire_export, stable_id, zip_removed,
};
/// 直近の返信の境から引く余裕 (秒)。期間の端の返信は、再Openしても、活動時刻 (Slack の投稿時刻) がすぐ期間を
/// 外れ、アーカイブの処理 (60 秒ごと、1 回に最大 1,000 件) に閉じ直される。再参加だけが残り、スレッドが一瞬
/// ツリーに出て消えるので、処理の周期と少しの遅れの分だけ、境を内側へ寄せる。
pub const LIVE_REPLY_MARGIN_SECS: u64 = 10 * 60;

/// Slack の投稿が、スレッドの自動アーカイブの期間 (`THREAD_IDLE_DAYS`) から余裕 (`LIVE_REPLY_MARGIN_SECS`) を
/// 引いた範囲に収まる、直近のものか。
///
/// 差分同期・イベントで取り込む直近の返信は、zoo の返信と同じライブの投稿として、スレッドを再Openし、
/// 退出済みの投稿者を再参加させる (DB トリガー `update_thread_activity`、フラグ `zoo.thread_live_import`)。
/// 範囲より古い返信は、再Openしても次のアーカイブの処理が閉じ直すだけなので、履歴として扱う。
/// 初回の全履歴の取り込みや、止まっていた同期の追いつきが、古いスレッドを開き直さないための境でもある。
pub fn is_live_reply_ts(ts: &str, now_secs: u64) -> bool {
    let Some(secs) = ts.split('.').next().and_then(|s| s.parse::<u64>().ok()) else {
        return false;
    };
    let window = (crate::routes::threads::THREAD_IDLE_DAYS as u64 * 24 * 3600)
        .saturating_sub(LIVE_REPLY_MARGIN_SECS);
    secs >= now_secs.saturating_sub(window)
}

/// 未取り込み Slack 転送 ID の予約確認（`POST /api/messages`）と予約登録（Slack 取り込み）を
/// 同一キー順のトランザクション単位アドバイザリロックで直列化する。
pub async fn lock_message_id_reservation(
    tx: &mut toasty::Transaction<'_>,
    canonical_ids: &[String],
) -> Result<(), crate::error::AppError> {
    let mut sorted = canonical_ids
        .iter()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .collect::<Vec<_>>();
    sorted.sort();
    sorted.dedup();
    if sorted.is_empty() {
        return Ok(());
    }
    let json = serde_json::to_string(&sorted)
        .map_err(|err| crate::error::AppError::Internal(err.into()))?;
    toasty::sql::query(
        "SELECT json_build_object('locked', count(*))::text
         FROM jsonb_array_elements_text($1::jsonb) AS k(id),
         LATERAL pg_advisory_xact_lock(hashtextextended('slack_forward_target:' || k.id, 0))",
    )
    .bind(json.as_str())
    .exec(&mut *tx)
    .await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn live_reply_ts_is_bounded_by_the_thread_idle_window_minus_a_margin() {
        let now = 1_800_000_000;
        let window = crate::routes::threads::THREAD_IDLE_DAYS as u64 * 24 * 3600;
        let edge = now - (window - LIVE_REPLY_MARGIN_SECS);
        assert!(is_live_reply_ts("1800000000.000100", now));
        assert!(is_live_reply_ts(&format!("{edge}.000000"), now));
        // 期間の端 (24 時間に近い) の返信は、再Openしても閉じ直されるので、直近として扱わない
        assert!(!is_live_reply_ts(&format!("{}.999999", edge - 1), now));
        assert!(!is_live_reply_ts(
            &format!("{}.000000", now - window + 60),
            now
        ));
        assert!(!is_live_reply_ts(&format!("{}.000000", now - window), now));
        // 少し先の時刻 (時計のずれ) も直近として扱う
        assert!(is_live_reply_ts(&format!("{}.000000", now + 30), now));
        assert!(!is_live_reply_ts("", now));
        assert!(!is_live_reply_ts("abc.def", now));
    }

    #[test]
    fn stable_ids_are_deterministic_and_namespaced() {
        let a = message_id("T1", "C1", "1700000000.000100");
        assert_eq!(a, message_id("T1", "C1", "1700000000.000100"));
        assert_ne!(a, message_id("T1", "C2", "1700000000.000100"));
        assert_ne!(user_id("T1", "U1"), channel_id("T1", "U1"));
        assert!(uuid::Uuid::parse_str(&a).is_ok());
    }

    #[test]
    fn validates_ts() {
        assert!(is_valid_ts("1700000000.000100"));
        assert!(is_valid_ts("1700000000"));
        assert!(!is_valid_ts(""));
        assert!(!is_valid_ts("1700000000."));
        assert!(!is_valid_ts("17e9"));
        assert!(!is_valid_ts("1;DROP"));
    }
}

/// `SLACK_IMPORT_WORKER` が `false`/`0`/`off`/`disabled`/`no` のとき、この backend プロセスでは Slack の取り込みと
/// 差分同期のワーカーを動かさない (専用の `zoo_slack_worker` に任せる)。未設定・空・その他の値は有効 (従来どおり)
pub fn worker_enabled_from(raw: Option<&str>) -> bool {
    !matches!(
        raw.map(|v| v.trim().to_ascii_lowercase()).as_deref(),
        Some("false" | "0" | "off" | "disabled" | "no")
    )
}

pub fn worker_enabled() -> bool {
    let raw = std::env::var("SLACK_IMPORT_WORKER").ok();
    let enabled = worker_enabled_from(raw.as_deref());
    // 書き間違い (`flase` など) は有効扱いになる。専用ワーカーに任せたつもりで二重に動かないよう警告する
    if let Some(value) = raw.as_deref().map(str::trim)
        && enabled
        && !value.is_empty()
        && !matches!(
            value.to_ascii_lowercase().as_str(),
            "true" | "1" | "on" | "enabled" | "yes"
        )
    {
        tracing::warn!(
            value,
            "Unrecognized SLACK_IMPORT_WORKER; the Slack workers stay enabled"
        );
    }
    enabled
}

#[cfg(test)]
mod worker_switch_tests {
    use super::worker_enabled_from;

    #[test]
    fn only_explicit_off_values_disable_the_workers() {
        for off in ["false", "0", "off", "disabled", "no", " FALSE ", "No"] {
            assert!(!worker_enabled_from(Some(off)), "{off}");
        }
        for on in ["true", "1", "", "flase", "yes"] {
            assert!(worker_enabled_from(Some(on)), "{on}");
        }
        assert!(worker_enabled_from(None));
    }
}

/// 取り込みと同期には公開 API の認証情報や通話クライアントを渡さない。
#[derive(Clone)]
pub struct WorkerState {
    db: toasty::Db,
    s3_client: aws_sdk_s3::Client,
    config: WorkerSettings,
}
#[derive(Clone)]
struct WorkerSettings {
    s3: crate::config::S3Config,
    slack: crate::config::SlackConfig,
    dev_auth_enabled: bool,
}
impl WorkerState {
    pub fn new(db: toasty::Db, c: crate::config::SlackWorkerConfig) -> Self {
        Self {
            db,
            s3_client: crate::storage::create_s3_client(&c.s3),
            config: WorkerSettings {
                s3: c.s3,
                slack: c.slack,
                dev_auth_enabled: c.dev_auth_enabled,
            },
        }
    }
}

pub trait WorkerSource {
    fn worker_state(&self) -> std::borrow::Cow<'_, WorkerState>;
}
impl WorkerSource for WorkerState {
    fn worker_state(&self) -> std::borrow::Cow<'_, WorkerState> {
        std::borrow::Cow::Borrowed(self)
    }
}
impl WorkerSource for crate::state::AppState {
    fn worker_state(&self) -> std::borrow::Cow<'_, WorkerState> {
        let mut slack = self.config.slack.clone();
        slack.client_id = None;
        slack.client_secret = None;
        slack.signing_secret = None;
        slack.oauth_redirect_url = None;
        std::borrow::Cow::Owned(WorkerState {
            db: self.db.clone(),
            s3_client: self.s3_client.clone(),
            config: WorkerSettings {
                s3: self.config.s3.clone(),
                slack,
                dev_auth_enabled: self.config.dev_auth_enabled,
            },
        })
    }
}

pub(crate) async fn reserved(
    tx: &mut toasty::Transaction<'_>,
    id: &str,
) -> Result<bool, crate::error::AppError> {
    Ok(!crate::apps::query(tx,"SELECT json_build_object('ok', true)::text FROM slack_forward_targets WHERE message_id = $1",&[id]).await?.is_empty())
}

pub(crate) async fn retain_file_names(
    tx: &mut toasty::Transaction<'_>,
    id: &str,
) -> Result<(), crate::error::AppError> {
    worker::exec(
        tx,
        "UPDATE slack_files SET in_content = false WHERE message_id = $1 AND in_content",
        &[id],
    )
    .await
}

/// 転送元メッセージの一括解決 SQL（スケール検証テストと共有）。
///
/// `$1` = 重複排除済みの UUID 配列 JSON（最大 100 件）、`$2` = 閲覧者 `users.id`。
/// 入力 ID 集合から主キー・索引で `messages`・`channels`・`users`・`channel_user`・`slack_forward_targets`・`slack_channels` を参照し、
/// 総履歴 N に依存せず O(K log N) で解決する。
pub const RESOLVE_FORWARDS_SQL: &str = "\
SELECT json_build_object(
  'id', m.id,
  'status', CASE WHEN m.deleted_at IS NOT NULL THEN 'deleted' ELSE 'ok' END,
  'channel_id', CASE WHEN m.deleted_at IS NULL THEN c.id ELSE NULL END,
  'channel_name', CASE WHEN m.deleted_at IS NULL THEN c.channel_name ELSE NULL END,
  'is_private', CASE WHEN m.deleted_at IS NULL THEN c.is_private ELSE NULL END,
  'is_dm', CASE WHEN m.deleted_at IS NULL THEN c.is_dm ELSE NULL END,
  'dm_participants', CASE WHEN m.deleted_at IS NULL AND c.is_dm THEN COALESCE((
    SELECT jsonb_agg(
      jsonb_build_object('id', pu.id, 'user_name', pu.user_name, 'display_name', pu.display_name)
      ORDER BY pu.id
    )
    FROM (
      SELECT cu2.user_id
      FROM channel_user cu2
      WHERE cu2.channel_id = c.id
      ORDER BY cu2.user_id
      LIMIT 10
    ) p
    JOIN users pu ON pu.id = p.user_id
  ), '[]'::jsonb) ELSE NULL END,
  'parent_id', CASE WHEN m.deleted_at IS NULL THEN m.parent_id ELSE NULL END,
  'user_id', CASE WHEN m.deleted_at IS NULL THEN m.user_id ELSE NULL END,
  'created_at', CASE WHEN m.deleted_at IS NULL THEN m.created_at::text ELSE NULL END,
  'updated_at', CASE WHEN m.deleted_at IS NULL AND m.updated_at IS NOT NULL THEN m.updated_at::text ELSE NULL END,
  'content', CASE WHEN m.deleted_at IS NULL THEN m.content ELSE NULL END,
  'card', CASE WHEN m.deleted_at IS NULL THEN m.card ELSE NULL END,
  'components', CASE WHEN m.deleted_at IS NULL THEN m.components ELSE NULL END,
  'message_kind', CASE WHEN m.deleted_at IS NULL THEN m.message_kind ELSE NULL END,
  'author', CASE WHEN m.deleted_at IS NULL THEN COALESCE(
    NULLIF(m.display_data->'author', 'null'::jsonb),
    (SELECT jsonb_build_object(
      'id', au.id,
      'user_name', au.user_name,
      'display_name', au.display_name,
      'avatar_url', au.avatar_url,
      'is_bot', au.is_bot,
      'app_id', au.app_id
    ) FROM users au WHERE au.id = m.user_id)
  ) ELSE NULL END,
  'emojis', CASE WHEN m.deleted_at IS NULL THEN COALESCE(m.display_data->'emojis', '{}'::jsonb) ELSE NULL END,
  'attachments', CASE WHEN m.deleted_at IS NULL THEN COALESCE(
    NULLIF(m.display_data->'attachments', 'null'::jsonb),
    (SELECT COALESCE(jsonb_agg(to_jsonb(a) ORDER BY a.created_at, a.id), '[]'::jsonb)
     FROM attachments a WHERE a.message_id = m.id)
  ) ELSE NULL END,
  'has_forwards', CASE WHEN m.deleted_at IS NULL THEN (
    m.forwarded_message_ids IS NOT NULL
    AND jsonb_typeof(m.forwarded_message_ids) = 'array'
    AND jsonb_array_length(m.forwarded_message_ids) > 0
  ) ELSE NULL END
)::text
FROM jsonb_array_elements_text($1::jsonb) AS req(id)
JOIN users viewer ON viewer.id = $2
JOIN messages m ON m.id = req.id
JOIN channels c ON c.id = m.channel_id
LEFT JOIN channel_user cu ON cu.user_id = $2 AND cu.channel_id = c.id
LEFT JOIN slack_forward_targets sft ON sft.message_id = m.id
LEFT JOIN slack_channels sft_sc
  ON sft.message_id IS NOT NULL
  AND sft_sc.team_id = sft.team_id
  AND sft_sc.slack_channel_id = sft.slack_channel_id
WHERE NOT viewer.is_deactivated
  AND c.deleted_at IS NULL
  AND NOT c.encrypted
  AND (
    (NOT c.is_private AND NOT c.is_dm AND NOT viewer.is_guest AND NOT viewer.is_bot)
    OR cu.user_id IS NOT NULL
  )
  AND (
    CASE
      WHEN sft.message_id IS NOT NULL THEN
        m.created_at = (to_timestamp(sft.ts::numeric) AT TIME ZONE 'UTC')::timestamp(3)
        AND (sft_sc.channel_id IS NULL OR m.channel_id = sft_sc.channel_id)
      ELSE true
    END
  )";

// Zoo が作った対応は専用ロールから追加・削除できない。
fn writable_map() -> &'static str {
    if crate::core_import::restricted() {
        "slack_private.import_map"
    } else {
        "slack_message_map"
    }
}

/// 専用ワーカーと同じ権限で動かす保守コマンドも、Slack 通信前に接続先の権限を確認する。
pub async fn worker_database(database_url: &str) -> anyhow::Result<toasty::Db> {
    check_worker_database(crate::db::init_db(database_url)).await
}

pub async fn delivery_database(database_url: &str) -> anyhow::Result<toasty::Db> {
    check_worker_database(crate::db::init_worker_db(database_url, "zoo-slack-worker")).await
}

async fn check_worker_database(
    connect: impl Future<Output = toasty::Result<toasty::Db>>,
) -> anyhow::Result<toasty::Db> {
    match std::env::var("SLACK_CORE_MODE").as_deref() {
        Ok("restricted") => citadel_core::import::use_restricted_role(),
        Err(std::env::VarError::NotPresent) | Ok("embedded") => (),
        _ => anyhow::bail!("SLACK_CORE_MODE must be embedded or restricted"),
    }
    let mut db = connect.await?;
    if citadel_core::import::restricted() {
        let mut tx = db.transaction().await?;
        let row=crate::apps::one(
            &mut tx,
            "SELECT json_build_object('ready',current_user='zoo_slack_worker'
               AND NOT has_any_column_privilege('messages','UPDATE,INSERT')
               AND NOT has_column_privilege('messages','forwarded_message_ids','SELECT')
               AND COALESCE(has_function_privilege(to_regprocedure('slack_private.fill_forwards(text,text,text,text,text)'),'EXECUTE'),false)
               AND NOT has_any_column_privilege('slack_import_approvals','UPDATE,INSERT')
               AND NOT has_table_privilege('slack_import_approvals','DELETE,TRUNCATE')
               AND NOT has_column_privilege('slack_link_moves','cursors','UPDATE')
               AND NOT has_column_privilege('slack_link_moves','linked_at','UPDATE')
               AND to_regprocedure('slack_private.join_member(text,text)') IS NULL
               AND COALESCE(has_function_privilege(to_regprocedure('slack_private.join_member(text,text,text,text)'),'EXECUTE'),false)
               AND NOT has_column_privilege('slack_import_jobs','storage_key','UPDATE')
               AND COALESCE(has_function_privilege(to_regprocedure('slack_private.forwards(text,text,text,text,text,text,text)'),'EXECUTE'),false)
               AND to_regprocedure('public.guard_slack_upload_key()') IS NOT NULL
               AND has_schema_privilege('slack_private','USAGE')
               AND COALESCE(has_function_privilege(to_regprocedure('slack_private.create_channel(text,text,text,text,text,text,text,text,text,text)'),'EXECUTE'),false)
               AND COALESCE(has_function_privilege(to_regprocedure('slack_private.queued_files(text,text,text)'),'EXECUTE'),false)
               AND COALESCE(has_function_privilege(to_regprocedure('slack_private.pin_upload(text,text,text,text,text,text)'),'EXECUTE'),false)
               AND NOT has_column_privilege('slack_import_jobs','total_messages','UPDATE')
               AND to_regprocedure('slack_private.finish_zip(text)') IS NULL
               AND COALESCE(has_function_privilege(to_regprocedure('slack_private.finish_zip(text,text,text,text,text)'),'EXECUTE'),false)
               AND NOT has_column_privilege('slack_import_jobs','status','UPDATE')
               AND NOT has_column_privilege('slack_import_jobs','lease_token','UPDATE')
               AND NOT has_column_privilege('slack_import_jobs','lease_until','UPDATE')
               AND NOT has_column_privilege('slack_private.exports','status','UPDATE')
               AND NOT has_any_column_privilege('slack_files','INSERT')
               AND NOT has_column_privilege('slack_files','slack_channel_id','UPDATE')
               AND NOT has_column_privilege('slack_files','uploader_id','UPDATE')
               AND COALESCE(has_function_privilege(to_regprocedure('slack_private.refresh_names(text,text,text)'),'EXECUTE'),false)
               AND COALESCE(has_function_privilege(to_regprocedure('slack_private.move_queued_files(text,text)'),'EXECUTE'),false)
               AND to_regprocedure('slack_private.enqueue_file(text,text,text,text,text,text,text,text,text,text,text,text)') IS NULL
               AND to_regprocedure('slack_private.enqueue_file(text,text,text,text,text,text,text,text,text,text,text,text,text)') IS NULL
               AND NOT has_column_privilege('slack_files','upload_scope','UPDATE')
               AND to_regprocedure('slack_private.zip_removed(text)') IS NULL
               AND COALESCE(has_function_privilege(to_regprocedure('slack_private.zip_removed(text,text)'),'EXECUTE'),false)
               AND COALESCE(has_function_privilege(to_regprocedure('slack_private.reserve_upload(text,text,text,text,text,text)'),'EXECUTE'),false)
               AND COALESCE(has_function_privilege(to_regprocedure('slack_private.enqueue_file(text,text,text,text,text,text,text,text,text,text,text,text,text,text)'),'EXECUTE'),false)
               AND to_regprocedure('slack_private.upload_verified(text)') IS NULL
               AND COALESCE(has_function_privilege(to_regprocedure('slack_private.upload_verified(text,text,text,text)'),'EXECUTE'),false)
               AND to_regprocedure('slack_private.remove_history(text,text)') IS NULL
               AND COALESCE(has_function_privilege(to_regprocedure('slack_private.remove_history(text,text,text,text)'),'EXECUTE'),false)
               AND to_regprocedure('slack_private.rewrite_mentions(text,text,text,text)') IS NULL
               AND COALESCE(has_function_privilege(to_regprocedure('slack_private.rewrite_mentions(text,text,text,text,text,text,text)'),'EXECUTE'),false)
               AND COALESCE(has_function_privilege(to_regprocedure('slack_private.saved_message(text,text,text,text,text)'),'EXECUTE'),false)
               AND COALESCE(has_function_privilege(to_regprocedure('slack_private.finish_import(text,text,text,text,text)'),'EXECUTE'),false)
               AND to_regprocedure('slack_private.lookup_message(text,text,text)') IS NULL
               AND COALESCE(has_function_privilege(to_regprocedure('slack_private.lookup_message(text,text,text,text,text)'),'EXECUTE'),false)
               AND to_regprocedure('slack_private.lookup_page(text,text)') IS NULL
               AND COALESCE(has_function_privilege(to_regprocedure('slack_private.lookup_page(text,text,text,text)'),'EXECUTE'),false)
               AND to_regprocedure('slack_private.edit_message(text,text,text,text,text,text)') IS NULL
               AND COALESCE(has_function_privilege(to_regprocedure('slack_private.edit_message(text,text,text,text,text,text,text,text)'),'EXECUTE'),false)
               AND to_regprocedure('slack_private.remove_message(text,text)') IS NULL
               AND COALESCE(has_function_privilege(to_regprocedure('slack_private.remove_message(text,text,text,text)'),'EXECUTE'),false)
               AND to_regprocedure('slack_private.archive_channels(text)') IS NULL
               AND COALESCE(has_function_privilege(to_regprocedure('slack_private.archive_channels(text,text,text,text)'),'EXECUTE'),false)
               AND NOT has_any_column_privilege('slack_private.import_map','INSERT')
               AND COALESCE(has_function_privilege(to_regprocedure('slack_private.record_map(text,text,text,text)'),'EXECUTE'),false)
               AND COALESCE(has_function_privilege(to_regprocedure('slack_private.recheck_candidates(text,text,text,text)'),'EXECUTE'),false)
               AND COALESCE(has_function_privilege(to_regprocedure('slack_private.pin_zip(text,text,text,text,text)'),'EXECUTE'),false)
               AND to_regprocedure('slack_private.unreact(text,text,text,text,text)') IS NULL
               AND COALESCE(has_function_privilege(to_regprocedure('slack_private.unreact(text,text,text,text,text,text)'),'EXECUTE'),false)
               AND to_regprocedure('slack_private.unreact(text,text,text,text)') IS NULL
               AND to_regprocedure('slack_private.react(text,text,text,text,text,text,text)') IS NULL
               AND COALESCE(has_function_privilege(to_regprocedure('slack_private.react(text,text,text,text,text,text,text,text)'),'EXECUTE'),false)
               AND to_regprocedure('slack_private.placeholder(text,text,text,text,text)') IS NULL
               AND COALESCE(has_function_privilege(to_regprocedure('slack_private.placeholder(text,text,text,text,text,text,text)'),'EXECUTE'),false)
               AND to_regprocedure('slack_private.profile(text,text,text,text)') IS NULL
               AND COALESCE(has_function_privilege(to_regprocedure('slack_private.profile(text,text,text,text,text,text)'),'EXECUTE'),false)
               AND COALESCE(has_function_privilege(to_regprocedure('slack_private.advance_version(text,text,text,text,text,text,text)'),'EXECUTE'),false)
               AND to_regprocedure('slack_private.advance_version(text,text,text,text,text)') IS NULL
               AND COALESCE(has_function_privilege(to_regprocedure('slack_private.restore_replies(text,text,text,text,text,text)'),'EXECUTE'),false)
               AND COALESCE(has_function_privilege(to_regprocedure('slack_private.transfer_members(text,text)'),'EXECUTE'),false)
               AND to_regprocedure('slack_private.move_members(text,text)') IS NULL
               AND to_regprocedure('slack_private.remove_members(text,text)') IS NULL
               AND to_regprocedure('slack_private.epoch(text,text)') IS NULL
               AND COALESCE(has_function_privilege(to_regprocedure('slack_private.apply_message(text,text,text,text,text,text,text,text,text,text,text,text,text,text,text)'),'EXECUTE'),false))::text",
            &[],
        ).await?;
        anyhow::ensure!(
            row["ready"] == true,
            "Slack worker database role or commands are not configured"
        );
        tx.commit().await?;
    }
    Ok(db)
}
