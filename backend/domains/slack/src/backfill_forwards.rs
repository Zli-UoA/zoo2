//! Slack 連携済みチャンネルの過去投稿を Slack Web API から走査し、
//! 転送・引用（`is_share` / `is_msg_unfurl`）の `forwarded_message_ids` 補完と
//! コメントなし転送の取り込み漏れを冪等に修復する 1 回限りのバッチ処理。

use crate::apps::query;
use crate::error::AppError;
use serde::Serialize;
use std::collections::{HashMap, HashSet};
use std::time::Duration;

use super::export::{SlackMessage, compare_ts};
use super::sync::{
    Slack, SyncError, load_channel_tokens, lookup_profiles, parse_messages, threadable,
};
use super::worker::{
    Context, FilePolicy, id_taken_by_other, insert_message, mapped, resolve_forwarded_ids,
    suppress_app_events,
};

const PAGE_LIMIT: &str = "200";
const MAX_RATE_LIMIT_RETRIES: usize = 3;
const MAX_RETRY_AFTER_SECS: u64 = 300;

#[derive(Debug, Default, Clone)]
pub struct Options {
    pub apply: bool,
    pub channel: Option<String>,
    pub oldest: Option<String>,
    pub max_pages: Option<usize>,
    pub cursor: Option<String>,
    pub thread_roots: Vec<String>,
    pub thread_cursor: Option<String>,
}

#[derive(Debug, Default, Clone, PartialEq, Eq, Serialize)]
pub struct ResumeChannel {
    pub slack_channel_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub next_history_cursor: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub pending_thread_roots: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub next_thread_cursor: Option<String>,
}

#[derive(Debug, Default, Clone, PartialEq, Eq, Serialize)]
pub struct Report {
    pub channels: usize,
    pub skipped_channels: usize,
    pub scanned_messages: usize,
    pub matched_backfills: usize,
    pub matched_inserts: usize,
    pub applied_backfills: usize,
    pub applied_inserts: usize,
    pub truncated: bool,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub resume_channels: Vec<ResumeChannel>,
}

#[derive(Debug)]
struct TargetChannel {
    team_id: String,
    slack_channel_id: String,
    channel_id: String,
    private: bool,
    deleted: bool,
    encrypted: bool,
    token_user_id: Option<String>,
}

/// Validate maintenance input before opening a database connection.
pub fn validate_options(
    config: &crate::SlackBackfillConfig,
    options: &Options,
) -> anyhow::Result<()> {
    config
        .slack
        .validate_api_base_url(&config.environment)
        .map_err(|e| anyhow::anyhow!(e))?;
    if options
        .channel
        .as_deref()
        .is_some_and(|channel| channel.trim().is_empty())
    {
        anyhow::bail!("--channel must not be empty");
    }
    if options
        .cursor
        .as_deref()
        .is_some_and(|cursor| cursor.trim().is_empty())
    {
        anyhow::bail!("--cursor must not be empty");
    }
    if options.cursor.is_some() && options.channel.is_none() {
        anyhow::bail!("--cursor requires --channel");
    }
    if !options.thread_roots.is_empty() && options.channel.is_none() {
        anyhow::bail!("--thread-roots requires --channel");
    }
    for ts in &options.thread_roots {
        if ts.trim().is_empty() || !super::is_valid_ts(ts) {
            anyhow::bail!("--thread-roots contains invalid Slack timestamp: {ts}");
        }
    }
    if options
        .thread_cursor
        .as_deref()
        .is_some_and(|cursor| cursor.trim().is_empty())
    {
        anyhow::bail!("--thread-cursor must not be empty");
    }
    if options.thread_cursor.is_some() && options.thread_roots.is_empty() {
        anyhow::bail!("--thread-cursor requires --thread-roots");
    }
    if let Some(ts) = &options.oldest
        && !super::is_valid_ts(ts)
    {
        anyhow::bail!("--oldest is not a valid Slack timestamp: {ts}");
    }
    if options.max_pages == Some(0) {
        anyhow::bail!("--max-pages must be at least 1");
    }
    config.slack.encryption_key().ok_or_else(|| {
        anyhow::anyhow!("SLACK_TOKEN_ENCRYPTION_KEY is not configured or invalid")
    })?;
    Ok(())
}

pub async fn run_with_settings(
    db: &toasty::Db,
    config: &crate::config::SlackBackfillConfig,
    options: &Options,
) -> anyhow::Result<Report> {
    validate_options(config, options)?;
    let key = config.slack.encryption_key().ok_or_else(|| {
        anyhow::anyhow!("SLACK_TOKEN_ENCRYPTION_KEY is not configured or invalid")
    })?;
    let mut db = db.clone();
    let targets = load_targets(&mut db, options.channel.as_deref().unwrap_or("")).await?;
    let mut report = Report::default();
    let mut team_channel_names: HashMap<String, HashMap<String, String>> = HashMap::new();

    for target in targets {
        if target.deleted || target.encrypted || !config.slack.team_allowed(&target.team_id) {
            report.skipped_channels += 1;
            continue;
        }
        let tokens = load_channel_tokens(
            &mut db,
            &target.team_id,
            &target.channel_id,
            target.private,
            target.token_user_id.as_deref(),
        )
        .await?;
        if tokens.is_empty() {
            tracing::info!(
                team = %target.team_id,
                channel = %target.slack_channel_id,
                "Skipping channel without linked Slack user tokens"
            );
            report.skipped_channels += 1;
            continue;
        }
        let mut slack = Slack::from_tokens(config.slack.api_base_url.clone(), key, tokens)?;
        let info = match slack_get_with_retry(
            &mut slack,
            "conversations.info",
            &[("channel", target.slack_channel_id.as_str())],
        )
        .await
        {
            Ok(info) => info,
            Err(SyncError::NoAccess(err)) => {
                tracing::warn!(
                    team = %target.team_id,
                    channel = %target.slack_channel_id,
                    error = %err,
                    "Skipping unreadable Slack channel during backfill"
                );
                report.skipped_channels += 1;
                continue;
            }
            Err(err) => {
                return Err(anyhow::anyhow!(
                    "conversations.info failed for {}: {}",
                    target.slack_channel_id,
                    sync_error_message(&err)
                ));
            }
        };
        let mut slack_private = super::sync::channel_is_private(&info["channel"]);
        if slack_private && !target.private {
            tracing::warn!(
                team = %target.team_id,
                channel = %target.slack_channel_id,
                "Skipping private Slack channel mapped to public zoo channel"
            );
            report.skipped_channels += 1;
            continue;
        }

        if !team_channel_names.contains_key(&target.team_id) {
            let names = load_team_channel_names(&mut db, &target.team_id).await?;
            team_channel_names.insert(target.team_id.clone(), names);
        }
        let mut ctx = Context {
            team: target.team_id.clone(),
            users: HashMap::new(),
            profiles: HashMap::new(),
            channel_names: team_channel_names
                .get(&target.team_id)
                .cloned()
                .unwrap_or_default(),
            fallback_names: HashMap::new(),
            files: FilePolicy {
                scope: config.storage_scope.clone(),
                token: config.slack.import_bot_token.is_some(),
                max_size: config.max_file_size,
                base_url: config.slack.files_base_url.clone(),
            },
            app_id: config.slack.app_id.clone(),
        };
        // 差分同期と同様にここでは添付ファイルを同期ダウンロードしない（orphan_files_worker に任せる）
        ctx.files.token = false;

        let oldest = options.oldest.as_deref();
        let in_oldest_window = |ts: &str| oldest.is_none_or(|min| !compare_ts(ts, min).is_lt());
        let mut pages = 0usize;
        let mut cursor: Option<String> = options.cursor.clone();
        let mut history_truncated = false;
        let mut next_history_cursor: Option<String> = None;
        let mut seen_threads: HashSet<String> = HashSet::new();
        let mut resume_threads: Vec<String> = Vec::new();
        for ts in &options.thread_roots {
            if seen_threads.insert(ts.clone()) {
                resume_threads.push(ts.clone());
            }
        }
        let mut new_thread_roots: Vec<String> = Vec::new();
        let mut pending_thread_roots: Vec<String> = Vec::new();
        let mut next_thread_cursor: Option<String> = None;

        if !resume_threads.is_empty() {
            let mut scan = ChannelScanCtx {
                db: &mut db,
                slack: &mut slack,
                ctx: &mut ctx,
                target: &target,
                slack_private: &mut slack_private,
                apply: options.apply,
                oldest,
                max_pages: options.max_pages,
                pages: &mut pages,
                report: &mut report,
            };
            scan_thread_roots(
                &mut scan,
                &resume_threads,
                options.thread_cursor.clone(),
                &mut pending_thread_roots,
                &mut next_thread_cursor,
            )
            .await?;
        }

        if options.cursor.is_some() || options.thread_roots.is_empty() {
            loop {
                if options.max_pages.is_some_and(|max| pages >= max) {
                    history_truncated = true;
                    next_history_cursor = cursor.clone();
                    break;
                }
                // `--oldest` より古い親投稿配下に期間内の転送返信があり得るため、履歴取得自体は `oldest=0` で走査し、
                // 個別メッセージの適用とスレッド返信の探索で期間フィルタをかける。
                let mut params = vec![
                    ("channel", target.slack_channel_id.as_str()),
                    ("oldest", "0"),
                    ("limit", PAGE_LIMIT),
                ];
                if let Some(cur) = cursor.as_deref() {
                    params.push(("cursor", cur));
                }
                let page = slack_get_with_retry(&mut slack, "conversations.history", &params)
                    .await
                    .map_err(|err| anyhow::anyhow!("{}", sync_error_message(&err)))?;
                pages += 1;
                let messages = parse_messages(&page);
                report.scanned_messages += messages.len();
                for m in &messages {
                    let top_level = m.thread_ts.as_deref().is_none_or(|t| t == m.ts.as_str());
                    let reply_may_be_in_window = m
                        .latest_reply
                        .as_deref()
                        .filter(|t| super::is_valid_ts(t))
                        .is_none_or(in_oldest_window);
                    if top_level
                        && m.reply_count.unwrap_or(0) > 0
                        && threadable(m)
                        && (in_oldest_window(&m.ts) || reply_may_be_in_window)
                        && seen_threads.insert(m.ts.clone())
                    {
                        new_thread_roots.push(m.ts.clone());
                    }
                }
                let filtered_messages: Vec<SlackMessage> = messages
                    .into_iter()
                    .filter(|m| in_oldest_window(&m.ts))
                    .collect();
                if !filtered_messages.is_empty() {
                    process_messages(
                        &mut db,
                        &mut slack,
                        &mut ctx,
                        &target,
                        &mut slack_private,
                        &filtered_messages,
                        options.apply,
                        &mut report,
                    )
                    .await?;
                }

                let next = page["response_metadata"]["next_cursor"]
                    .as_str()
                    .map(str::trim)
                    .filter(|c| !c.is_empty())
                    .map(str::to_string);
                match next {
                    Some(next_cursor) if cursor.as_deref() == Some(next_cursor.as_str()) => {
                        anyhow::bail!(
                            "conversations.history returned an unchanged next_cursor for {}",
                            target.slack_channel_id
                        );
                    }
                    Some(next_cursor) => cursor = Some(next_cursor),
                    None => break,
                }
            }
        }

        if !new_thread_roots.is_empty() {
            let mut scan = ChannelScanCtx {
                db: &mut db,
                slack: &mut slack,
                ctx: &mut ctx,
                target: &target,
                slack_private: &mut slack_private,
                apply: options.apply,
                oldest,
                max_pages: options.max_pages,
                pages: &mut pages,
                report: &mut report,
            };
            scan_thread_roots(
                &mut scan,
                &new_thread_roots,
                None,
                &mut pending_thread_roots,
                &mut next_thread_cursor,
            )
            .await?;
        }

        if history_truncated || !pending_thread_roots.is_empty() {
            report.truncated = true;
            report.resume_channels.push(ResumeChannel {
                slack_channel_id: target.slack_channel_id.clone(),
                next_history_cursor,
                pending_thread_roots,
                next_thread_cursor,
            });
        }

        report.channels += 1;
    }

    Ok(report)
}

struct ChannelScanCtx<'a> {
    db: &'a mut toasty::Db,
    slack: &'a mut Slack,
    ctx: &'a mut Context,
    target: &'a TargetChannel,
    slack_private: &'a mut bool,
    apply: bool,
    oldest: Option<&'a str>,
    max_pages: Option<usize>,
    pages: &'a mut usize,
    report: &'a mut Report,
}

async fn scan_thread_roots(
    scan: &mut ChannelScanCtx<'_>,
    roots: &[String],
    mut initial_cursor: Option<String>,
    pending_thread_roots: &mut Vec<String>,
    next_thread_cursor: &mut Option<String>,
) -> anyhow::Result<()> {
    for (idx, thread_ts) in roots.iter().enumerate() {
        let mut tcursor = if idx == 0 {
            initial_cursor.take()
        } else {
            None
        };
        if scan.max_pages.is_some_and(|max| *scan.pages >= max) {
            pending_thread_roots.extend(roots[idx..].iter().cloned());
            if next_thread_cursor.is_none() {
                *next_thread_cursor = tcursor;
            }
            break;
        }
        loop {
            if scan.max_pages.is_some_and(|max| *scan.pages >= max) {
                pending_thread_roots.extend(roots[idx..].iter().cloned());
                if next_thread_cursor.is_none() {
                    *next_thread_cursor = tcursor;
                }
                return Ok(());
            }
            let mut params = vec![
                ("channel", scan.target.slack_channel_id.as_str()),
                ("ts", thread_ts.as_str()),
                ("oldest", scan.oldest.unwrap_or("0")),
                ("inclusive", "true"),
                ("limit", PAGE_LIMIT),
            ];
            if let Some(cur) = tcursor.as_deref() {
                params.push(("cursor", cur));
            }
            let page =
                match slack_get_with_retry(scan.slack, "conversations.replies", &params).await {
                    Ok(page) => page,
                    Err(SyncError::Failed(err)) if err.ends_with("thread_not_found") => break,
                    Err(err) => return Err(anyhow::anyhow!("{}", sync_error_message(&err))),
                };
            *scan.pages += 1;
            let messages = parse_messages(&page);
            // 先頭要素（スレッド親）は履歴走査で処理済みのことが多いが、重複処理も冪等に抑止される
            let replies: Vec<SlackMessage> = messages
                .into_iter()
                .filter(|m| {
                    m.ts != *thread_ts
                        && scan
                            .oldest
                            .is_none_or(|min| !compare_ts(&m.ts, min).is_lt())
                })
                .collect();
            scan.report.scanned_messages += replies.len();
            if !replies.is_empty() {
                process_messages(
                    scan.db,
                    scan.slack,
                    scan.ctx,
                    scan.target,
                    &mut *scan.slack_private,
                    &replies,
                    scan.apply,
                    scan.report,
                )
                .await?;
            }

            let next = page["response_metadata"]["next_cursor"]
                .as_str()
                .map(str::trim)
                .filter(|c| !c.is_empty())
                .map(str::to_string);
            match next {
                Some(next_cursor) if tcursor.as_deref() == Some(next_cursor.as_str()) => {
                    anyhow::bail!(
                        "conversations.replies returned an unchanged next_cursor for {} (ts={})",
                        scan.target.slack_channel_id,
                        thread_ts
                    );
                }
                Some(next_cursor) => tcursor = Some(next_cursor),
                None => break,
            }
        }
    }
    Ok(())
}

#[allow(clippy::too_many_arguments)]
async fn process_messages(
    db: &mut toasty::Db,
    slack: &mut Slack,
    ctx: &mut Context,
    target: &TargetChannel,
    slack_private: &mut bool,
    messages: &[SlackMessage],
    apply: bool,
    report: &mut Report,
) -> anyhow::Result<()> {
    let mut with_forwards: Vec<&SlackMessage> = messages
        .iter()
        .filter(|m| {
            m.is_importable_for_team(Some(&target.team_id))
                && !(ctx.app_id.is_some() && m.app_id == ctx.app_id)
                && !m.forwarded_refs(Some(&target.team_id)).is_empty()
        })
        .collect();
    if with_forwards.is_empty() {
        return Ok(());
    }
    with_forwards.sort_by(|a, b| compare_ts(&a.ts, &b.ts));

    if apply {
        // ページを取った時点の可視性は分からない。書き込む直前に、Slack のチャンネルが今も
        // 非公開かを確かめ、公開の取り込み先へ非公開の内容を書かない (sync::store と同じ)。
        refresh_slack_privacy_with_retry(slack, &target.slack_channel_id, slack_private)
            .await
            .map_err(|err| anyhow::anyhow!("{}", sync_error_message(&err)))?;
        let owned: Vec<SlackMessage> = with_forwards.iter().map(|m| (*m).clone()).collect();
        lookup_profiles(db, slack, ctx, &owned)
            .await
            .map_err(|err| anyhow::anyhow!("{}", sync_error_message(&err)))?;
    }

    // 失敗したトランザクションの中で作った利用者は DB に残らない。`resolve_users` は
    // 既存のキャッシュも入れ替えるため、失敗したら丸ごと元に戻す (hints::process /
    // recheck::run と同じく、存在しない ID を続くページが使わないようにする)。
    let previous_users = ctx.users.clone();
    let result = store_forwards(
        db,
        ctx,
        target,
        *slack_private,
        &with_forwards,
        apply,
        report,
    )
    .await;
    if result.is_err() {
        ctx.users = previous_users;
    }
    result
}

/// 書き込む直前の可視性の確認も、ほかの Slack Web API の呼び出しと同じ上限付きの
/// 429 再試行にする。長すぎる `Retry-After` や再試行の上限を超えたら、ページを
/// 書かずにエラーを返す。
async fn refresh_slack_privacy_with_retry(
    slack: &mut Slack,
    slack_channel: &str,
    slack_private: &mut bool,
) -> Result<(), SyncError> {
    refresh_slack_privacy_with_retry_using(slack, slack_channel, slack_private, tokio::time::sleep)
        .await
}

async fn refresh_slack_privacy_with_retry_using<F, Fut>(
    slack: &mut Slack,
    slack_channel: &str,
    slack_private: &mut bool,
    sleep_fn: F,
) -> Result<(), SyncError>
where
    F: FnMut(Duration) -> Fut,
    Fut: std::future::Future<Output = ()>,
{
    if *slack_private {
        return Ok(());
    }
    let info = slack_get_with_retry_using(
        slack,
        "conversations.info",
        &[("channel", slack_channel)],
        sleep_fn,
    )
    .await?;
    *slack_private |= super::sync::channel_is_private(&info["channel"]);
    Ok(())
}

/// このページで実際に新しく挿入する投稿だけを、読み取り専用の問い合わせで選ぶ。
///
/// 転送元が Zoo にない、対応付けた投稿が別チャンネルにある、決定的な ID が別の投稿に
/// 使われている、解決した転送先が空、といった投稿は、このあとの保存ループで書き込みを
/// しない。ユーザーのプレースホルダも作らないよう、ここで挿入候補から外す。
async fn insert_candidates<'m>(
    tx: &mut toasty::Transaction<'_>,
    target: &TargetChannel,
    messages: &[&'m SlackMessage],
) -> Result<Vec<&'m SlackMessage>, AppError> {
    let mut candidates = Vec::new();
    for message in messages.iter().copied() {
        let Some(posted) = message.posted_ts() else {
            continue;
        };
        let own = mapped(tx, &target.team_id, &target.slack_channel_id, &message.ts).await?;
        if let Some((mapped_id, origin)) = &own {
            if origin == "zoo" {
                continue;
            }
            let other = query(
                tx,
                "SELECT json_build_object('other',channel_id <> $2)::text FROM messages WHERE id = $1",
                &[mapped_id, &target.channel_id],
            )
            .await?;
            if other.first().is_some_and(|row| row["other"] == true) {
                continue;
            }
        }
        let derived = own.is_none();
        let id = own.map(|(id, _)| id).unwrap_or_else(|| {
            super::message_id(&target.team_id, &target.slack_channel_id, &message.ts)
        });
        if derived && id_taken_by_other(tx, &id, &target.channel_id, &message.ts).await? {
            continue;
        }
        // 予約 (`reserve_unmapped`) は保存ループで行う。ここでは読み取りだけにして、
        // channels の行を取る前に転送先の有無を確かめる。
        let forwarded_ids = resolve_forwarded_ids(tx, &target.team_id, message, false).await?;
        if forwarded_ids.is_empty() {
            continue;
        }
        let ts_guard = if derived { posted } else { "" };
        let existing = query(
            tx,
            "SELECT json_build_object('ok',true)::text FROM messages WHERE id=$1 AND channel_id=$2 \
             AND ($3='' OR created_at=(to_timestamp($3::numeric) AT TIME ZONE 'UTC')::timestamp(3))",
            &[&id, &target.channel_id, ts_guard],
        )
        .await?;
        if existing.is_empty() {
            candidates.push(message);
        }
    }
    Ok(candidates)
}

/// 転送・引用を含む投稿を、1 ページ分まとめて保存する。
///
/// ロック順は `sync::store` / `hints::apply` / `recheck::apply_chunk` と同じ
/// (advisory -> users -> slack_channels -> channels)。ユーザーの解決を `channels` の
/// `FOR SHARE` より先に行い、暗号化への切り替え (users -> channels `FOR UPDATE`) と
/// ロック順が逆転しないようにする。投稿由来の fallback 名 (`username` / `bot_profile.name`) は
/// ワークスペース全体の表示名に使わない (`resolve_message_users` に `true` を渡す)。
#[allow(clippy::too_many_arguments)]
async fn store_forwards(
    db: &mut toasty::Db,
    ctx: &mut Context,
    target: &TargetChannel,
    slack_private: bool,
    messages: &[&SlackMessage],
    apply: bool,
    report: &mut Report,
) -> anyhow::Result<()> {
    let mut tx = db.transaction().await.map_err(AppError::from)?;
    let mut resolved_insert_ts = HashSet::<&str>::new();
    if apply {
        suppress_app_events(&mut tx).await?;
        // ZIP 再マッピングと同じ Slack チャンネルの助言ロックを、ユーザーより先に取る
        super::worker::lock_zip_target_advisory(&mut tx, &target.team_id, &target.slack_channel_id)
            .await?;
        // 挿入する投稿が 1 件もないページでは、ユーザーも作らない。users -> channels の
        // ロック順を保ったまま、実際に書き込む投稿の分だけを先に解決する。
        let candidates = insert_candidates(&mut tx, target, messages).await?;
        if !candidates.is_empty() {
            resolved_insert_ts.extend(candidates.iter().map(|m| m.ts.as_str()));
            super::worker::resolve_message_users(
                &mut tx,
                ctx,
                &target.slack_channel_id,
                true,
                &candidates,
            )
            .await?;
        }
        super::sync::ensure_target_unchanged(
            &mut tx,
            &target.team_id,
            &target.slack_channel_id,
            &target.channel_id,
        )
        .await
        .map_err(|err| anyhow::anyhow!("{}", sync_error_message(&err)))?;
        // channels の行は、users のロックのあとで取る
        ensure_target_writable(&mut tx, &target.channel_id, slack_private).await?;
        super::worker::allow_deleted_thread_parent(&mut tx).await?;
    }

    for message in messages.iter().copied() {
        let Some(posted) = message.posted_ts() else {
            continue;
        };
        let own = mapped(
            &mut tx,
            &target.team_id,
            &target.slack_channel_id,
            &message.ts,
        )
        .await?;
        if let Some((mapped_id, origin)) = &own {
            if origin == "zoo" {
                continue;
            }
            // 対応付けた Zoo のメッセージが別のチャンネルにあるなら、触らない
            // (取り込み先の付け替え後に、古い取り込み先の投稿を作り直さない)
            let other = query(
                &mut tx,
                "SELECT json_build_object('other',channel_id <> $2)::text FROM messages WHERE id = $1",
                &[mapped_id, &target.channel_id],
            )
            .await?;
            if other.first().is_some_and(|row| row["other"] == true) {
                continue;
            }
        }
        let derived = own.is_none();
        let id = own.map(|(id, _)| id).unwrap_or_else(|| {
            super::message_id(&target.team_id, &target.slack_channel_id, &message.ts)
        });
        if derived && id_taken_by_other(&mut tx, &id, &target.channel_id, &message.ts).await? {
            continue;
        }
        let forwarded_ids = resolve_forwarded_ids(&mut tx, &target.team_id, message, apply).await?;
        if forwarded_ids.is_empty() {
            continue;
        }
        let ts_guard = if derived { posted } else { "" };
        let existing = query(
            &mut tx,
            crate::ports::CoreCommand::LookupMessage,
            &[
                &id,
                &target.channel_id,
                ts_guard,
                &target.team_id,
                &target.slack_channel_id,
            ],
        )
        .await?;

        match existing.first() {
            Some(row) => {
                if row["deleted"] == true || !row["forwarded_message_ids"].is_null() {
                    continue;
                }
                report.matched_backfills += 1;
                if apply {
                    let forwarded_json = serde_json::to_string(&forwarded_ids)?;
                    let updated = query(
                        &mut tx,
                        crate::ports::CoreCommand::FillForwards,
                        &[
                            &id,
                            &forwarded_json,
                            message.edited_ts().unwrap_or(posted),
                            &target.team_id,
                            &target.slack_channel_id,
                        ],
                    )
                    .await?;
                    if !updated.is_empty() {
                        report.applied_backfills += 1;
                    }
                }
            }
            None => {
                // Core が公開しない既存行は新規投稿としても扱わない。
                if !query(
                    &mut tx,
                    "SELECT '{}'::text FROM messages WHERE id=$1",
                    &[&id],
                )
                .await?
                .is_empty()
                {
                    continue;
                }
                if apply && !resolved_insert_ts.contains(message.ts.as_str()) {
                    // 事前の候補抽出後に別トランザクションで挿入可能になった投稿は、
                    // channels のロック後に users を解決しないよう今回は飛ばす (次回実行で拾える)
                    continue;
                }
                report.matched_inserts += 1;
                if apply {
                    insert_message(
                        &mut tx,
                        ctx,
                        &target.slack_channel_id,
                        &target.channel_id,
                        "",
                        false,
                        message,
                    )
                    .await?;
                    let inserted = query(
                        &mut tx,
                        crate::ports::CoreCommand::LookupMessage,
                        &[
                            &id,
                            &target.channel_id,
                            ts_guard,
                            &target.team_id,
                            &target.slack_channel_id,
                        ],
                    )
                    .await?;
                    if inserted
                        .first()
                        .is_some_and(|row| !row["forwarded_message_ids"].is_null())
                    {
                        report.applied_inserts += 1;
                    }
                }
            }
        }
    }

    if apply {
        tx.commit().await.map_err(AppError::from)?;
    } else {
        let _ = tx.rollback().await;
    }
    Ok(())
}

async fn load_targets(
    db: &mut toasty::Db,
    channel_filter: &str,
) -> Result<Vec<TargetChannel>, AppError> {
    let mut tx = db.transaction().await?;
    let rows = query(
        &mut tx,
        "SELECT json_build_object(\
           'team_id', sc.team_id,\
           'slack_channel_id', sc.slack_channel_id,\
           'channel_id', sc.channel_id,\
           'private', c.is_private,\
           'deleted', c.deleted_at IS NOT NULL,\
           'encrypted', c.encrypted,\
           'token_user_id', sync.token_user_id\
         )::text \
         FROM slack_channels sc \
         JOIN channels c ON c.id = sc.channel_id \
         LEFT JOIN slack_channel_syncs sync \
           ON sync.team_id = sc.team_id AND sync.slack_channel_id = sc.slack_channel_id \
         WHERE ($1 = '' OR sc.channel_id = $1 OR sc.slack_channel_id = $1) \
         ORDER BY sc.team_id, sc.slack_channel_id",
        &[channel_filter],
    )
    .await?;
    let _ = tx.rollback().await;
    let mut out = Vec::with_capacity(rows.len());
    for row in rows {
        let (Some(team_id), Some(slack_channel_id), Some(channel_id)) = (
            row["team_id"].as_str(),
            row["slack_channel_id"].as_str(),
            row["channel_id"].as_str(),
        ) else {
            continue;
        };
        out.push(TargetChannel {
            team_id: team_id.to_string(),
            slack_channel_id: slack_channel_id.to_string(),
            channel_id: channel_id.to_string(),
            private: row["private"] == true,
            deleted: row["deleted"] == true,
            encrypted: row["encrypted"] == true,
            token_user_id: row["token_user_id"].as_str().map(str::to_string),
        });
    }
    Ok(out)
}

async fn load_team_channel_names(
    db: &mut toasty::Db,
    team_id: &str,
) -> Result<HashMap<String, String>, AppError> {
    let mut tx = db.transaction().await?;
    let rows = query(
        &mut tx,
        "SELECT json_build_object('slack',s.slack_channel_id,'name',c.channel_name)::text \
         FROM slack_channels s JOIN channels c ON c.id=s.channel_id \
         WHERE s.team_id=$1 AND c.deleted_at IS NULL AND NOT c.is_private",
        &[team_id],
    )
    .await?;
    let _ = tx.rollback().await;
    let mut names = HashMap::new();
    for row in rows {
        if let (Some(slack), Some(name)) = (row["slack"].as_str(), row["name"].as_str()) {
            names.insert(slack.to_string(), name.to_string());
        }
    }
    Ok(names)
}

async fn ensure_target_writable(
    tx: &mut toasty::Transaction<'_>,
    channel_id: &str,
    slack_private: bool,
) -> Result<(), AppError> {
    let rows = query(
        tx,
        crate::ports::CoreCommand::PinSync,
        &[channel_id, if slack_private { "true" } else { "false" }],
    )
    .await?;
    let Some(row) = rows.into_iter().next() else {
        return Err(AppError::NotFound(format!(
            "Channel not found: {channel_id}"
        )));
    };
    if row["deleted"] == true {
        return Err(AppError::BadRequest(format!(
            "Channel {channel_id} was deleted"
        )));
    }
    if row["encrypted"] == true {
        return Err(crate::error::plaintext_forbidden());
    }
    if slack_private && row["is_private"] != true {
        return Err(AppError::BadRequest(format!(
            "Private Slack channel cannot be written to public channel {channel_id}"
        )));
    }
    Ok(())
}

async fn slack_get_with_retry(
    slack: &mut Slack,
    method: &str,
    params: &[(&str, &str)],
) -> Result<serde_json::Value, SyncError> {
    slack_get_with_retry_using(slack, method, params, tokio::time::sleep).await
}

async fn slack_get_with_retry_using<F, Fut>(
    slack: &mut Slack,
    method: &str,
    params: &[(&str, &str)],
    mut sleep_fn: F,
) -> Result<serde_json::Value, SyncError>
where
    F: FnMut(Duration) -> Fut,
    Fut: std::future::Future<Output = ()>,
{
    let mut retries = 0usize;
    loop {
        match slack.get(method, params).await {
            Ok(val) => return Ok(val),
            Err(SyncError::RateLimited(secs))
                if retries < MAX_RATE_LIMIT_RETRIES && secs <= MAX_RETRY_AFTER_SECS =>
            {
                retries += 1;
                sleep_fn(Duration::from_secs(secs.max(1))).await;
            }
            Err(err) => return Err(err),
        }
    }
}

fn sync_error_message(err: &SyncError) -> String {
    match err {
        SyncError::RateLimited(secs) => {
            let resume_at = jiff::Timestamp::now()
                .checked_add(jiff::Span::new().seconds(*secs as i64))
                .map(|ts| ts.to_string())
                .unwrap_or_else(|_| "unknown".into());
            format!("rate limited (retry_after={secs}s, resume_after={resume_at})")
        }
        SyncError::NoAccess(e) => format!("no access: {e}"),
        SyncError::InvalidCursor => "invalid cursor".into(),
        SyncError::LeaseLost => "lease lost".into(),
        SyncError::TargetChanged => "target changed".into(),
        SyncError::PrivateTargetViolation => "private target violation".into(),
        SyncError::PrivacyCheckFailed(e) => format!("privacy check failed: {e}"),
        SyncError::Failed(e) => e.clone(),
    }
}

#[cfg(feature = "test-support")]
pub mod tests {
    use super::*;
    use std::sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    };
    use wiremock::matchers::{method, path};
    use wiremock::{Mock, MockServer, ResponseTemplate};

    pub async fn slack_get_with_retry_skips_long_retry_after_without_sleeping() {
        let server = MockServer::start().await;
        Mock::given(method("GET"))
            .and(path("/conversations.info"))
            .respond_with(ResponseTemplate::new(429).insert_header("Retry-After", "600"))
            .expect(1)
            .mount(&server)
            .await;

        let key = [7u8; 32];
        let enc = super::super::crypto::encrypt(&key, "xoxp-test").unwrap();
        let mut slack = Slack::from_tokens(server.uri(), key, vec![("u1".into(), enc)]).unwrap();
        let sleeps = Arc::new(AtomicUsize::new(0));
        let sleeps_ref = Arc::clone(&sleeps);

        let err = slack_get_with_retry_using(
            &mut slack,
            "conversations.info",
            &[("channel", "C1")],
            move |_| {
                sleeps_ref.fetch_add(1, Ordering::SeqCst);
                std::future::ready(())
            },
        )
        .await
        .unwrap_err();

        assert!(
            matches!(err, SyncError::RateLimited(600)),
            "{}",
            sync_error_message(&err)
        );
        assert_eq!(sleeps.load(Ordering::SeqCst), 0);
    }

    pub async fn refresh_slack_privacy_uses_the_same_bounded_retry_then_observes_privacy() {
        let server = MockServer::start().await;
        Mock::given(method("GET"))
            .and(path("/conversations.info"))
            .respond_with(ResponseTemplate::new(429).insert_header("Retry-After", "1"))
            .up_to_n_times(1)
            .with_priority(1)
            .expect(1)
            .mount(&server)
            .await;
        Mock::given(method("GET"))
            .and(path("/conversations.info"))
            .respond_with(ResponseTemplate::new(200).set_body_json(serde_json::json!({
                "ok": true,
                "channel": {"id": "C1", "is_private": true},
            })))
            .with_priority(2)
            .expect(1)
            .mount(&server)
            .await;

        let key = [8u8; 32];
        let enc = super::super::crypto::encrypt(&key, "xoxp-test").unwrap();
        let mut slack = Slack::from_tokens(server.uri(), key, vec![("u1".into(), enc)]).unwrap();
        let sleeps = Arc::new(AtomicUsize::new(0));
        let sleeps_ref = Arc::clone(&sleeps);
        let mut private = false;

        if let Err(err) =
            refresh_slack_privacy_with_retry_using(&mut slack, "C1", &mut private, move |d| {
                assert_eq!(d, Duration::from_secs(1));
                sleeps_ref.fetch_add(1, Ordering::SeqCst);
                std::future::ready(())
            })
            .await
        {
            panic!("{}", sync_error_message(&err));
        }

        assert!(private);
        assert_eq!(sleeps.load(Ordering::SeqCst), 1);
    }

    pub async fn refresh_slack_privacy_skips_a_long_retry_after_without_writing() {
        let server = MockServer::start().await;
        Mock::given(method("GET"))
            .and(path("/conversations.info"))
            .respond_with(ResponseTemplate::new(429).insert_header("Retry-After", "600"))
            .expect(1)
            .mount(&server)
            .await;

        let key = [9u8; 32];
        let enc = super::super::crypto::encrypt(&key, "xoxp-test").unwrap();
        let mut slack = Slack::from_tokens(server.uri(), key, vec![("u1".into(), enc)]).unwrap();
        let sleeps = Arc::new(AtomicUsize::new(0));
        let sleeps_ref = Arc::clone(&sleeps);
        let mut private = false;

        let err =
            refresh_slack_privacy_with_retry_using(&mut slack, "C1", &mut private, move |_| {
                sleeps_ref.fetch_add(1, Ordering::SeqCst);
                std::future::ready(())
            })
            .await
            .unwrap_err();

        assert!(
            matches!(err, SyncError::RateLimited(600)),
            "{}",
            sync_error_message(&err)
        );
        assert!(!private);
        assert_eq!(sleeps.load(Ordering::SeqCst), 0);
    }

    pub async fn slack_get_with_retry_retries_short_retry_after_up_to_limit() {
        let server = MockServer::start().await;
        Mock::given(method("GET"))
            .and(path("/conversations.info"))
            .respond_with(ResponseTemplate::new(429).insert_header("Retry-After", "1"))
            .expect(4)
            .mount(&server)
            .await;

        let key = [7u8; 32];
        let enc = super::super::crypto::encrypt(&key, "xoxp-test").unwrap();
        let mut slack = Slack::from_tokens(server.uri(), key, vec![("u1".into(), enc)]).unwrap();
        let sleeps = Arc::new(AtomicUsize::new(0));
        let sleeps_ref = Arc::clone(&sleeps);

        let err = slack_get_with_retry_using(
            &mut slack,
            "conversations.info",
            &[("channel", "C1")],
            move |d| {
                assert_eq!(d, Duration::from_secs(1));
                sleeps_ref.fetch_add(1, Ordering::SeqCst);
                std::future::ready(())
            },
        )
        .await
        .unwrap_err();

        assert!(
            matches!(err, SyncError::RateLimited(1)),
            "{}",
            sync_error_message(&err)
        );
        assert_eq!(sleeps.load(Ordering::SeqCst), MAX_RATE_LIMIT_RETRIES);
    }
}
