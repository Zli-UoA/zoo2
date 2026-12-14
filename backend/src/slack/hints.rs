//! Slack の Events API (#293) が知らせた「確かめ直すメッセージ」の反映。
//!
//! 差分同期の履歴 (`conversations.history`) は、新しい投稿しか返さない。編集・削除・リアクションの変更や、監視範囲
//! (3 日・20 件) の外のスレッドの返信は、イベントで知るしかないが、**イベントの本文は信用しない**。受信口
//! (`events.rs`) は、メッセージ 1 件の指定 (`slack_message_hints`) だけを残し、ここで Slack API からそのメッセージを
//! 取り直して、Zoo を API の今の状態に合わせる。順序の入れ替わり・重複・再送があっても、結果は同じになる。
//!
//! 規則 (それぞれ `backend/tests/slack_hints_test.rs` のテストがある):
//! - **すでに Zoo にあるメッセージだけを変える。** 例外は `reply` (範囲外のスレッドの返信を取り込む)。Zoo にない
//!   メッセージへの編集・削除・リアクションは、何もしない (日付を区切った ZIP の取り込みの前の投稿を、文脈なしに入れない)。
//! - **本文は `changed` のヒントのときだけ書き換える。** 人の投稿は `edited` があるときだけ、その日時が Zoo の
//!   `updated_at` より新しいときに限る (リンクの展開・メタデータの変更では書き換えない。Zoo で編集された本文を、
//!   古い Slack の状態で戻さない)。bot の投稿は、`edited` がなくても、表示内容が違うときだけ。
//! - **削除**: API が「ない」と答えたとき (成功した呼び出しだけ)、または `tombstone` のとき。API がまだメッセージを
//!   返すなら、ヒントを残し、試行回数を増やして、あとの同期で取り直す (上限 5 回・24 時間)。
//! - **リアクションの削除**: 正規化した絵文字 (肌色の違いは 1 つにまとまる) で比べ、API の状態にその人がいないことを
//!   確かめてから、`(message_id, user_id, emoji)` の 1 行だけを消す。`users` が一部しか返らないとき
//!   (`count` のほうが多い) は `reactions.get` (`full=true`) で確かめ、確かめられなければ消さない。

use std::{
    collections::HashMap,
    time::{Duration, Instant},
};

use serde_json::Value;

use super::{
    convert::{mentioned_users, mrkdwn_to_mfm_legacy, reaction_emoji},
    export::{SlackMessage, SlackReaction},
    sync::{Slack, SyncError, lookup_profiles, parse_messages},
    worker::{
        Context, allow_deleted_thread_parent, insert_message, insert_reactions,
        lock_zip_target_advisory, mapped, message_fallback_name, render_message, resolve_users,
        suppress_app_events,
    },
};
use crate::{apps::query, error::AppError};

/// 1 回の同期で取り直すメッセージの上限
const BATCH: usize = 10;
/// 取り直しにかけてよい時間。超えたら、残りは次の同期に回す (リースを切らさないため)
const BUDGET: Duration = Duration::from_secs(90);

#[derive(Debug, Clone)]
struct Row {
    ts: String,
    kind: String,
    user: String,
    reaction: String,
    thread_ts: String,
    /// 読み込んだときの `updated_at` (テキスト)。処理のあとに消すとき、その後に届いた同じイベントを消さないために使う
    updated_at: String,
}

fn text(row: &Value, key: &str) -> String {
    row[key].as_str().unwrap_or_default().to_string()
}

#[allow(clippy::too_many_arguments)]
pub(super) async fn process(
    slack: &mut Slack,
    ctx: &mut Context,
    team: &str,
    slack_channel: &str,
    zoo_channel: &str,
    slack_private: &mut bool,
    lease_token: &str,
    db: &mut toasty::Db,
) -> Result<(), SyncError> {
    let mut tx = db.transaction().await.map_err(AppError::from)?;
    let rows = query(
        &mut tx,
        "SELECT json_build_object('ts',message_ts,'kind',kind,'user',slack_user_id,'reaction',reaction,\
         'thread_ts',thread_ts,'attempts',attempts,'updated_at',updated_at)::text \
         FROM slack_message_hints WHERE team_id=$1 AND slack_channel_id=$2 AND attempts<5 \
         AND created_at>now()-interval '24 hours' ORDER BY updated_at,message_ts LIMIT 500",
        &[team, slack_channel],
    )
    .await?;
    tx.commit().await.map_err(AppError::from)?;
    let rows: Vec<Row> = rows
        .iter()
        .map(|r| Row {
            ts: text(r, "ts"),
            kind: text(r, "kind"),
            user: text(r, "user"),
            reaction: text(r, "reaction"),
            thread_ts: text(r, "thread_ts"),
            updated_at: text(r, "updated_at"),
        })
        .collect();
    if rows.is_empty() {
        return Ok(());
    }
    // メッセージ (ts) ごとにまとめる。古いヒントから、BATCH 件まで
    let mut order: Vec<String> = Vec::new();
    for row in &rows {
        if !order.contains(&row.ts) {
            order.push(row.ts.clone());
        }
    }
    let started = Instant::now();
    let mut deferred = order.len() > BATCH;
    for ts in order.iter().take(BATCH) {
        if started.elapsed() >= BUDGET {
            deferred = true;
            break;
        }
        let group: Vec<&Row> = rows.iter().filter(|r| &r.ts == ts).collect();
        // 失敗するとトランザクションは捨てられ、その中で作った利用者は DB に残らない。キャッシュからも外す
        let known_users: std::collections::HashSet<String> = ctx.users.keys().cloned().collect();
        let applied = apply(
            slack,
            ctx,
            team,
            slack_channel,
            zoo_channel,
            slack_private,
            lease_token,
            ts,
            &group,
            db,
        )
        .await;
        if applied.is_err() {
            ctx.users.retain(|id, _| known_users.contains(id));
        }
        match applied {
            Ok(()) => {}
            // 待つか、トークンが使えないか、リースを失ったか、対応先が変わったときは、
            // ここで止める (ヒントは残る)。対応先の変更は残りのヒントにも影響するため、
            // 続けて試行して attempts を増やしたり、Slack API を無駄に呼んだりしない。
            Err(
                e @ (SyncError::RateLimited(_)
                | SyncError::NoAccess(_)
                | SyncError::LeaseLost
                | SyncError::TargetChanged
                | SyncError::PrivateTargetViolation
                | SyncError::PrivacyCheckFailed(_)),
            ) => {
                return Err(e);
            }
            // ほかの失敗は、このメッセージの試行回数を増やして、次へ進む
            Err(SyncError::Failed(error)) => {
                tracing::warn!(team, channel = slack_channel, ts = %ts, %error, "Failed to apply a Slack hint");
                bump(db, team, slack_channel, &group).await?;
            }
            Err(SyncError::InvalidCursor) => bump(db, team, slack_channel, &group).await?,
        }
    }
    // 残りは、次の同期をすぐに起こして続ける
    if deferred {
        let mut tx = db.transaction().await.map_err(AppError::from)?;
        query(
            &mut tx,
            "INSERT INTO slack_channel_wakes(team_id,slack_channel_id) VALUES($1,$2) \
             ON CONFLICT (team_id,slack_channel_id) DO UPDATE SET last_at=now() \
             RETURNING json_build_object('ok',true)::text",
            &[team, slack_channel],
        )
        .await?;
        tx.commit().await.map_err(AppError::from)?;
    }
    Ok(())
}

/// このメッセージのヒントの試行回数を増やす
async fn bump(
    db: &mut toasty::Db,
    team: &str,
    slack_channel: &str,
    group: &[&Row],
) -> Result<(), SyncError> {
    let mut tx = db.transaction().await.map_err(AppError::from)?;
    for row in group {
        query(
            &mut tx,
            "UPDATE slack_message_hints SET attempts=attempts+1 WHERE team_id=$1 AND slack_channel_id=$2 \
             AND message_ts=$3 AND kind=$4 AND slack_user_id=$5 AND reaction=$6 AND updated_at<=$7::timestamptz \
             RETURNING json_build_object('ok',true)::text",
            &[
                team,
                slack_channel,
                &row.ts,
                &row.kind,
                &row.user,
                &row.reaction,
                &row.updated_at,
            ],
        )
        .await?;
    }
    tx.commit().await.map_err(AppError::from)?;
    Ok(())
}

/// `conversations.replies` で、`thread` のスレッドのうち `ts` のメッセージだけを求める。
/// 消されたメッセージ・スレッド (`thread_not_found`) は、見つからないものとして `None`
async fn replies(
    slack: &mut Slack,
    channel: &str,
    thread: &str,
    ts: &str,
) -> Result<Option<Value>, SyncError> {
    let params = [
        ("channel", channel),
        ("ts", thread),
        ("oldest", ts),
        ("latest", ts),
        ("inclusive", "true"),
        ("limit", "200"),
    ];
    match slack.get("conversations.replies", &params).await {
        Ok(value) => Ok(Some(value)),
        Err(SyncError::Failed(e)) if e.ends_with("thread_not_found") => Ok(None),
        Err(e) => Err(e),
    }
}

/// Slack にそのメッセージがあるか。API が成功して、見つからなかったときだけ `None`
async fn fetch_message(
    slack: &mut Slack,
    channel: &str,
    ts: &str,
    thread_ts: &str,
) -> Result<Option<SlackMessage>, SyncError> {
    let exact = |value: &Value| parse_messages(value).into_iter().find(|m| m.ts == ts);
    if !thread_ts.is_empty() && thread_ts != ts {
        return Ok(replies(slack, channel, thread_ts, ts)
            .await?
            .and_then(|v| exact(&v)));
    }
    let history = slack
        .get(
            "conversations.history",
            &[
                ("channel", channel),
                ("oldest", ts),
                ("latest", ts),
                ("inclusive", "true"),
                ("limit", "10"),
            ],
        )
        .await?;
    if let Some(message) = exact(&history) {
        return Ok(Some(message));
    }
    // スレッドの返信は、履歴には出ない。`conversations.replies` は、親でも返信でも、スレッドの中のメッセージの
    // `ts` を受け付けるので、`ts` そのもので引く (リアクションのイベントには、親の `ts` がない)
    Ok(replies(slack, channel, ts, ts)
        .await?
        .and_then(|v| exact(&v)))
}

/// 同じメッセージを指すヒントの全部を、1 回の取り直しで反映する
#[allow(clippy::too_many_arguments)]
async fn apply(
    slack: &mut Slack,
    ctx: &mut Context,
    team: &str,
    slack_channel: &str,
    zoo_channel: &str,
    slack_private: &mut bool,
    lease_token: &str,
    ts: &str,
    group: &[&Row],
    db: &mut toasty::Db,
) -> Result<(), SyncError> {
    let thread_ts = group
        .iter()
        .map(|r| r.thread_ts.as_str())
        .find(|t| !t.is_empty())
        .unwrap_or_default();
    let has = |kind: &str| group.iter().any(|r| r.kind == kind);
    let fetched = fetch_message(slack, slack_channel, ts, thread_ts).await?;
    // tombstone (返信のある親の削除) は、ヒントの種類によらず、削除として扱う
    let message = fetched.filter(|m| m.subtype.as_deref() != Some("tombstone"));

    // リアクションの削除を反映してよいか。API の状態で、その人のリアクションがないことを確かめる (API の呼び出しは、
    // トランザクションの外で行う)
    let mut removals: Vec<(String, String)> = Vec::new();
    let mut unverified = false;
    let mut full_reactions: Option<Vec<SlackReaction>> = None;
    if let Some(message) = &message
        && has("reaction")
    {
        let mut reactions = message.reactions.clone();
        // 削除を確かめる絵文字 (正規化したもの) ごとに、`users` が一部しか返らない (`count` のほうが多い) かを見る。
        // 無関係な絵文字の省略で、削除できるリアクションの反映を止めない
        let truncated = |rs: &[SlackReaction], emoji: &str| {
            rs.iter().any(|r| {
                reaction_emoji(&r.name).as_deref() == Some(emoji)
                    && r.count.is_some_and(|c| c > r.users.len() as i64)
            })
        };
        let wanted: Vec<String> = group
            .iter()
            .filter(|r| r.kind == "reaction")
            .filter_map(|r| reaction_emoji(&r.reaction))
            .collect();
        if wanted.iter().any(|emoji| truncated(&reactions, emoji)) {
            let position = slack.position();
            match slack
                .get(
                    "reactions.get",
                    &[
                        ("channel", slack_channel),
                        ("timestamp", ts),
                        ("full", "true"),
                    ],
                )
                .await
            {
                Ok(value) => {
                    reactions = serde_json::from_value(value["message"]["reactions"].clone())
                        .unwrap_or(reactions);
                    // 追加の処理にも、取り直した完全な一覧を使う (`users` が省略された追加者を取りこぼさない)
                    full_reactions = Some(reactions.clone());
                }
                Err(e @ SyncError::RateLimited(_)) => return Err(e),
                // `reactions:read` がないトークンだけのときなど、この補完の取得だけが読めない。チャンネル全体の履歴は読めるので、
                // 同期は続ける (確かめられないので削除は反映せず、ヒントを残す)。トークンの位置は戻す
                Err(SyncError::NoAccess(_)) => slack.set_position(position),
                Err(_) => {}
            }
        }
        for row in group.iter().filter(|r| r.kind == "reaction") {
            let Some(emoji) = reaction_emoji(&row.reaction) else {
                continue;
            };
            let complete = !truncated(&reactions, &emoji);
            let present = reactions.iter().any(|r| {
                reaction_emoji(&r.name).as_deref() == Some(emoji.as_str())
                    && r.users.contains(&row.user)
            });
            if present {
                continue;
            }
            if complete {
                removals.push((row.user.clone(), emoji));
            } else {
                unverified = true;
            }
        }
    }
    super::sync::refresh_slack_privacy(slack, slack_channel, slack_private)
        .await
        .map_err(|error| match error {
            // `conversations.info` の一時的な失敗 (HTTP 5xx など) で、ヒントの
            // 試行回数を消費しない。呼び出し側は指数バックオフで同期をやり直す
            SyncError::Failed(message) => SyncError::PrivacyCheckFailed(message),
            other => other,
        })?;
    if let Some(message) = &message
        && message.is_importable_for_team(Some(team))
    {
        lookup_profiles(db, slack, ctx, std::slice::from_ref(message)).await?;
    }

    let mut tx = db.transaction().await.map_err(AppError::from)?;
    suppress_app_events(&mut tx).await?;
    // sync::store / recheck と同じロック順 (advisory -> users -> slack_channels -> slack_channel_syncs -> channels) を保つ。
    // ensure_plaintext_allowed (channels FOR KEY SHARE) のあとで ctx.user / ensure_user が users を更新・挿入すると、
    // 暗号化変換 (users -> channels FOR UPDATE) とロック順が逆転してデッドロックする。
    lock_zip_target_advisory(&mut tx, team, slack_channel).await?;
    if let Some(message) = &message {
        let pre_state = load_message_state(&mut tx, team, slack_channel, zoo_channel, ts).await?;
        let (slack_ids, _fallbacks) = collect_apply_users(
            team,
            ctx.app_id.as_deref(),
            message,
            full_reactions.as_deref(),
            &pre_state,
            has("reply"),
            has("changed"),
            has("reaction"),
        );
        // `hints::fetch_message` fetches via `conversations.history`/`conversations.replies`,
        // which do not carry channel visibility at fetch time. `slack_private` comes from
        // `conversations.info` at sync start, so a channel privatized before the fetch could
        // leak a private `username`/`bot_profile.name` into workspace-wide `users.display_name`.
        // Suppress message-derived fallbacks here just like `sync::store` does.
        let empty_fallbacks = HashMap::new();
        resolve_users(&mut tx, ctx, &slack_ids, &empty_fallbacks).await?;
    }
    super::sync::ensure_target_unchanged(&mut tx, team, slack_channel, zoo_channel).await?;
    // 長くかかっても、リースを持ち続ける。失っていたら (別の台が同期を始めた) 何も書かない
    let leased = query(
        &mut tx,
        "UPDATE slack_channel_syncs SET lease_until=now()+interval '5 minutes' \
         WHERE team_id=$1 AND slack_channel_id=$2 AND lease_token=$3 \
         RETURNING json_build_object('ok',true)::text",
        &[team, slack_channel, lease_token],
    )
    .await?;
    if leased.is_empty() {
        return Err(SyncError::LeaseLost);
    }
    // 同期の途中で取り込み先が暗号化に切り替わったら (#367)、平文を書かない。次の同期は、暗号化チャンネルを取らない
    super::worker::ensure_plaintext_allowed(&mut tx, zoo_channel).await?;
    // 同期の途中で取り込み先が公開に変わったり、Slack チャンネルが非公開に変わったりしたら、非公開の Slack チャンネルの内容を公開の取り込み先に書かない
    super::sync::ensure_private_target(&mut tx, zoo_channel, *slack_private).await?;
    // 保存のトランザクションで 1 回だけ、削除済みの親への返信を許可する。このあとの
    // `insert_message` が、範囲外のスレッドの返信の挿入と、既存返信のスレッドへの再接続の
    // 両方を行う (`zoo.slack_import` の設定はトランザクションの終わりで自動的に戻る)。
    allow_deleted_thread_parent(&mut tx).await?;
    let MessageState {
        id,
        zoo_origin,
        existing,
    } = load_message_state(&mut tx, team, slack_channel, zoo_channel, ts).await?;
    if let Some(message) = &message {
        let state = MessageState {
            id: id.clone(),
            zoo_origin,
            existing: existing.clone(),
        };
        let (required_users, _) = collect_apply_users(
            team,
            ctx.app_id.as_deref(),
            message,
            full_reactions.as_deref(),
            &state,
            has("reply"),
            has("changed"),
            has("reaction"),
        );
        if let Some(missing) = required_users
            .iter()
            .find(|id| !ctx.users.contains_key(*id))
        {
            return Err(SyncError::Failed(format!(
                "Slack hint user {missing} was not pre-resolved before locking channel {zoo_channel}"
            )));
        }
    }
    // 残すヒント (API がまだ返している削除、確かめられなかったリアクションの削除)
    let mut keep: Vec<&Row> = Vec::new();
    match (&message, &existing) {
        // Slack にもうない。削除のヒントなら (または tombstone)、Zoo のメッセージを論理削除する
        (None, Some(row)) => {
            if !zoo_origin
                && row["deleted"] != true
                && (has("deleted") || has("changed") || has("reaction"))
            {
                // `changed` / `reaction` のヒントで、メッセージが見つからないのは、取り直した時点で消えていたとき。
                // 同じく削除として扱う (API が成功して「ない」と答えている)
                exec_delete(&mut tx, &id, zoo_channel).await?;
            }
        }
        (None, None) => {}
        // Slack にまだある
        (Some(message), existing) => {
            if has("deleted") && !zoo_origin {
                // 削除のイベントが来たのに、まだ返る。あとで取り直す
                keep.extend(group.iter().filter(|r| r.kind == "deleted"));
            }
            match existing {
                None => {
                    if has("reply") && message.is_importable_for_team(Some(team)) {
                        // `users` が省略されていたら、取り直した完全なリアクションの一覧で入れる
                        let full = full_reactions.as_ref().map(|reactions| SlackMessage {
                            reactions: reactions.clone(),
                            ..message.clone()
                        });
                        insert_message(
                            &mut tx,
                            ctx,
                            slack_channel,
                            zoo_channel,
                            "",
                            true,
                            full.as_ref().unwrap_or(message),
                        )
                        .await?;
                    }
                }
                Some(row) if row["deleted"] == true => {}
                Some(row) => {
                    if has("changed") && !zoo_origin && message.is_importable_for_team(Some(team)) {
                        edit(&mut tx, ctx, &id, message, row).await?;
                    }
                    if has("reaction") || has("changed") {
                        match &full_reactions {
                            Some(reactions) => {
                                let full = SlackMessage {
                                    reactions: reactions.clone(),
                                    ..message.clone()
                                };
                                insert_reactions(&mut tx, ctx, &id, &full).await?;
                            }
                            None => insert_reactions(&mut tx, ctx, &id, message).await?,
                        }
                    }
                    for (user, emoji) in &removals {
                        let found = query(
                            &mut tx,
                            "SELECT json_build_object('id',user_id)::text FROM slack_users WHERE team_id=$1 AND slack_user_id=$2",
                            &[team, user],
                        )
                        .await?;
                        if let Some(zoo_user) = found.first().and_then(|r| r["id"].as_str()) {
                            // 連携した人のリアクションは、付け替えが終わるまでプレースホルダに残っていることがある
                            // (`link::run_moves`)。本人とプレースホルダの両方から外す
                            let placeholder = super::user_id(team, user);
                            query(
                                &mut tx,
                                "DELETE FROM message_reactions WHERE message_id=$1 AND user_id IN ($2,$4) AND emoji=$3 \
                                 RETURNING json_build_object('ok',true)::text",
                                &[&id, zoo_user, emoji, &placeholder],
                            )
                            .await?;
                        }
                    }
                }
            }
        }
    }
    if unverified {
        keep.extend(group.iter().filter(|r| r.kind == "reaction"));
    }
    // 処理したヒントを消す。読み込んだあとに届いた同じイベント (`updated_at` が新しい) は残す
    for row in group {
        let kept = keep
            .iter()
            .any(|k| k.kind == row.kind && k.user == row.user && k.reaction == row.reaction);
        let sql = if kept {
            "UPDATE slack_message_hints SET attempts=attempts+1 WHERE team_id=$1 AND slack_channel_id=$2 \
             AND message_ts=$3 AND kind=$4 AND slack_user_id=$5 AND reaction=$6 AND updated_at<=$7::timestamptz \
             RETURNING json_build_object('ok',true)::text"
        } else {
            "DELETE FROM slack_message_hints WHERE team_id=$1 AND slack_channel_id=$2 \
             AND message_ts=$3 AND kind=$4 AND slack_user_id=$5 AND reaction=$6 AND updated_at<=$7::timestamptz \
             RETURNING json_build_object('ok',true)::text"
        };
        query(
            &mut tx,
            sql,
            &[
                team,
                slack_channel,
                &row.ts,
                &row.kind,
                &row.user,
                &row.reaction,
                &row.updated_at,
            ],
        )
        .await?;
    }
    tx.commit().await.map_err(AppError::from)?;
    Ok(())
}

struct MessageState {
    id: String,
    zoo_origin: bool,
    existing: Option<Value>,
}

async fn load_message_state(
    tx: &mut toasty::Transaction<'_>,
    team: &str,
    slack_channel: &str,
    zoo_channel: &str,
    ts: &str,
) -> Result<MessageState, AppError> {
    // `slack_message_map` に行があれば、その Zoo のメッセージを使う。Zoo で作った投稿 (`zoo`) は Zoo が正なので、
    // Slack での編集・削除は反映しない。Slack からのリアクションと返信は、その投稿に付ける
    let (id, zoo_origin, zoo_mapped) = match mapped(tx, team, slack_channel, ts).await? {
        Some((id, origin)) => (id, origin == "zoo", true),
        None => (super::message_id(team, slack_channel, ts), false, false),
    };
    let existing = query(
        tx,
        "SELECT json_build_object('deleted',deleted_at IS NOT NULL,'content',content,'card',COALESCE(card,''),'components',COALESCE(components,''),'forwarded_message_ids',forwarded_message_ids)::text \
         FROM messages WHERE id=$1 AND channel_id=$2 \
         AND ($3='' OR created_at=(to_timestamp($3::numeric) AT TIME ZONE 'UTC')::timestamp(3))",
        &[
            &id,
            zoo_channel,
            if zoo_mapped || !super::is_valid_ts(ts) {
                ""
            } else {
                ts
            },
        ],
    )
    .await?
    .into_iter()
    .next();
    Ok(MessageState {
        id,
        zoo_origin,
        existing,
    })
}

fn collect_apply_users(
    team: &str,
    app_id: Option<&str>,
    message: &SlackMessage,
    full_reactions: Option<&[SlackReaction]>,
    state: &MessageState,
    has_reply: bool,
    has_changed: bool,
    has_reaction: bool,
) -> (Vec<String>, HashMap<String, String>) {
    let mut members = Vec::new();
    let mut fallbacks: HashMap<String, String> = HashMap::new();
    let reactions = full_reactions.unwrap_or(&message.reactions);
    match &state.existing {
        None => {
            let app_origin = app_id.is_some() && message.app_id.as_deref() == app_id;
            if has_reply
                && message.is_importable_for_team(Some(team))
                && !app_origin
                && !state.zoo_origin
            {
                let author = message.author().unwrap_or_default();
                members.push(author.to_string());
                if let Some((_, name)) = message_fallback_name(message) {
                    fallbacks.insert(author.to_string(), name.to_string());
                }
                members.extend(mentioned_users(&message.text));
                for reaction in reactions {
                    if reaction_emoji(&reaction.name).is_some() {
                        members.extend(reaction.users.iter().cloned());
                    }
                }
            }
        }
        Some(row) if row["deleted"] == true => {}
        Some(_) => {
            if has_changed && !state.zoo_origin && message.is_importable_for_team(Some(team)) {
                // edit() は edited か bot_id のない投稿では誰も解決せずに戻り、進む
                // ときは render_message が本文のメンション先を解決する。投稿者は
                // 既存メッセージの書き込み (edit と insert_reactions) では解決しない。
                // recheck の collect_chunk_users と同じ集合にする。
                let edited = message
                    .edited
                    .as_ref()
                    .map(|e| e.ts.as_str())
                    .filter(|ts| super::is_valid_ts(ts));
                if edited.is_some() || message.bot_id.is_some() {
                    members.extend(mentioned_users(&message.text));
                }
            }
            if has_reaction || has_changed {
                for reaction in reactions {
                    if reaction_emoji(&reaction.name).is_some() {
                        members.extend(reaction.users.iter().cloned());
                    }
                }
            }
        }
    }
    (members, fallbacks)
}

pub(super) async fn exec_delete(
    tx: &mut toasty::Transaction<'_>,
    id: &str,
    zoo_channel: &str,
) -> Result<(), AppError> {
    // ユーザーの削除 (`routes/messages.rs`) と同じく、`deleted_at` と `updated_at` を入れる
    query(
        tx,
        "UPDATE messages SET deleted_at=(now() AT TIME ZONE 'UTC')::timestamp(3),\
         updated_at=(now() AT TIME ZONE 'UTC')::timestamp(3) \
         WHERE id=$1 AND channel_id=$2 AND deleted_at IS NULL RETURNING json_build_object('ok',true)::text",
        &[id, zoo_channel],
    )
    .await?;
    Ok(())
}

/// 編集の反映。本文とカードを、取り込みと同じ変換で作り直し、違うときだけ更新する
pub(super) async fn edit(
    tx: &mut toasty::Transaction<'_>,
    ctx: &mut Context,
    id: &str,
    message: &SlackMessage,
    stored: &Value,
) -> Result<(), AppError> {
    let edited = message
        .edited
        .as_ref()
        .map(|e| e.ts.as_str())
        .filter(|ts| super::is_valid_ts(ts));
    let forwarded_ids = super::worker::resolve_forwarded_ids(tx, &ctx.team, message, true).await?;
    let forwarded_json = if forwarded_ids.is_empty() {
        String::new()
    } else {
        serde_json::to_string(&forwarded_ids).map_err(|err| AppError::Internal(err.into()))?
    };
    let stored_forwards: Vec<String> = stored
        .get("forwarded_message_ids")
        .and_then(|v| serde_json::from_value::<Option<Vec<String>>>(v.clone()).ok())
        .flatten()
        .unwrap_or_default();
    let forwards_missing_backfill = stored
        .get("forwarded_message_ids")
        .is_none_or(|v| v.is_null())
        && !forwarded_ids.is_empty();
    // 人の投稿は、編集の日時があるものだけ。ただし既存の取り込み済み行やリンク展開で
    // forwarded_message_ids だけが未設定なら、updated_at / revision を変えずに補完する。
    if edited.is_none() && message.bot_id.is_none() {
        if forwards_missing_backfill {
            query(
                tx,
                "UPDATE messages SET forwarded_message_ids=$2::jsonb \
                 WHERE id=$1 AND deleted_at IS NULL AND forwarded_message_ids IS NULL \
                 RETURNING json_build_object('ok',true)::text",
                &[id, &forwarded_json],
            )
            .await?;
        }
        return Ok(());
    }
    let rendered = render_message(tx, ctx, message).await?;
    // 書式の変換を入れる前に取り込んだ本文は、記号が変換されないまま保存されている。`edited` のない投稿 (bot) は、
    // 本文の違いが書式の変換だけなら書き換えない (内容は同じなのに、「編集済み」の印が付くため)
    let formatting_only = edited.is_none()
        && stored["content"].as_str() == Some(mrkdwn_to_mfm_legacy(&message.text, &*ctx).as_str());
    let content_and_components_same =
        (stored["content"].as_str() == Some(rendered.content.as_str()) || formatting_only)
            && stored["components"].as_str().unwrap_or_default() == rendered.components;
    // 部品の導入前に `card` で取り込んだ行 (バックフィル後も `card` は残る) は、保存した部品が旧カードから作られて
    // いて、attachments から作り直した部品とは形式が違う。形式の違いだけで「編集済み」にしないよう、
    // 当時の変換で作り直した本文と `card` を、保存したものとバイト単位で比べる
    let content_and_components_same = content_and_components_same || {
        let card = stored["card"].as_str().unwrap_or_default();
        !card.is_empty() && {
            let (content, legacy) = super::legacy_card::render(message, &*ctx);
            let content = if content.trim().is_empty() {
                rendered.content.as_str()
            } else {
                content.as_str()
            };
            legacy == card && stored["content"].as_str() == Some(content)
        }
    };
    if content_and_components_same {
        if stored_forwards == forwarded_ids {
            return Ok(());
        }
        if forwards_missing_backfill {
            query(
                tx,
                "UPDATE messages SET forwarded_message_ids=$2::jsonb \
                 WHERE id=$1 AND deleted_at IS NULL AND forwarded_message_ids IS NULL \
                 AND ($3='' OR updated_at IS NULL OR updated_at<=(to_timestamp($3::numeric) AT TIME ZONE 'UTC')::timestamp(3)) \
                 RETURNING json_build_object('ok',true)::text",
                &[id, &forwarded_json, edited.unwrap_or_default()],
            )
            .await?;
            return Ok(());
        }
        // `edited` のない bot 投稿では、古い Slack 応答で転送参照が空に見えただけで
        // 既に保存済みの転送参照を消したり revision / updated_at を進めない。
        if edited.is_none() && forwarded_ids.is_empty() {
            return Ok(());
        }
    }
    let updated = query(
        tx,
        "UPDATE messages SET content=$2,components=NULLIF($3,''),card=NULL,forwarded_message_ids=NULLIF($5,'')::jsonb,\
         updated_at=CASE WHEN $4='' THEN (now() AT TIME ZONE 'UTC')::timestamp(3) \
           ELSE (to_timestamp($4::numeric) AT TIME ZONE 'UTC')::timestamp(3) END,\
         revision=revision+1 \
         WHERE id=$1 AND deleted_at IS NULL \
         AND ($4='' OR updated_at IS NULL OR updated_at<(to_timestamp($4::numeric) AT TIME ZONE 'UTC')::timestamp(3)) \
         RETURNING json_build_object('ok',true)::text",
        &[
            id,
            &rendered.content,
            &rendered.components,
            edited.unwrap_or_default(),
            &forwarded_json,
        ],
    )
    .await?;
    if updated.is_empty() {
        return Ok(());
    }
    // 補ったファイル名の行を、新しい本文に合わせる (取得できたら、補った名前だけを外すため)
    for file in message.files.iter().filter(|f| f.is_importable()) {
        let in_content = rendered.filled && !ctx.files.will_fetch(file);
        query(
            tx,
            "UPDATE slack_files SET in_content=$3::boolean WHERE team_id=$1 AND slack_file_id=$2 AND message_id=$4 \
             RETURNING json_build_object('ok',true)::text",
            &[
                &ctx.team,
                &file.id,
                if in_content { "true" } else { "false" },
                id,
            ],
        )
        .await?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    fn parse_message(value: Value) -> SlackMessage {
        serde_json::from_value(value).unwrap()
    }

    #[test]
    fn collect_apply_users_matches_write_branches() {
        let missing = MessageState {
            id: "m1".into(),
            zoo_origin: false,
            existing: None,
        };
        let reply = parse_message(json!({
            "ts": "1700000001.000100",
            "user": "UB",
            "username": "Fallback Name",
            "text": "hello <@UC>",
            "reactions": [{"name": "thumbsup", "users": ["U_TRUNCATED"], "count": 2}]
        }));
        let full = vec![SlackReaction {
            name: "thumbsup".into(),
            users: vec!["U_TRUNCATED".into(), "UD".into()],
            count: Some(2),
        }];
        let (ids, fallbacks) = collect_apply_users(
            "T1",
            None,
            &reply,
            Some(&full),
            &missing,
            true,
            false,
            false,
        );
        assert_eq!(ids, vec!["UB", "UC", "U_TRUNCATED", "UD"]);
        assert_eq!(
            fallbacks.get("UB").map(String::as_str),
            Some("Fallback Name")
        );

        // Non-reply hints on a missing message do not resolve users.
        let (ignored_ids, _) =
            collect_apply_users("T1", None, &reply, Some(&full), &missing, false, true, true);
        assert!(ignored_ids.is_empty());

        // App-origin replies are ignored by insert_message.
        let app_msg = parse_message(json!({
            "ts": "1700000001.000200",
            "user": "UB",
            "app_id": "A1",
            "text": "from bridge <@UC>"
        }));
        let (app_ids, _) = collect_apply_users(
            "T1",
            Some("A1"),
            &app_msg,
            None,
            &missing,
            true,
            false,
            false,
        );
        assert!(app_ids.is_empty());

        // Existing non-deleted message: human edit without edited.ts skips mentions,
        // while reactions still pre-resolve.
        let present = MessageState {
            id: "m2".into(),
            zoo_origin: false,
            existing: Some(json!({"deleted": false, "content": "old", "card": ""})),
        };
        let unfurl = parse_message(json!({
            "ts": "1700000001.000300",
            "user": "UA",
            "text": "unfurl <@UNOT_USED>",
            "reactions": [{"name": "thumbsup", "users": ["UR"], "count": 1}]
        }));
        let (unfurl_ids, _) =
            collect_apply_users("T1", None, &unfurl, None, &present, false, true, false);
        assert_eq!(unfurl_ids, vec!["UR"]);

        // zoo_origin skips edit mentions but still pre-resolves reaction users.
        let zoo_present = MessageState {
            id: "m3".into(),
            zoo_origin: true,
            existing: Some(json!({"deleted": false, "content": "from zoo", "card": ""})),
        };
        let zoo_msg = parse_message(json!({
            "ts": "1700000001.000400",
            "user": "UA",
            "text": "edited <@USKIP>",
            "edited": {"user": "UA", "ts": "1700000002.000000"},
            "reactions": [{"name": "heart", "users": ["UZ"], "count": 1}]
        }));
        let (zoo_ids, _) =
            collect_apply_users("T1", None, &zoo_msg, None, &zoo_present, false, true, true);
        assert_eq!(zoo_ids, vec!["UZ"]);

        // Deleted messages never pre-resolve users.
        let deleted = MessageState {
            id: "m4".into(),
            zoo_origin: false,
            existing: Some(json!({"deleted": true, "content": "", "card": ""})),
        };
        let (deleted_ids, _) = collect_apply_users(
            "T1",
            None,
            &zoo_msg,
            Some(&full),
            &deleted,
            true,
            true,
            true,
        );
        assert!(deleted_ids.is_empty());
    }

    #[tokio::test]
    #[ignore = "requires SLACK_IMPORT_TEST_DATABASE_URL"]
    async fn hints_process_evicts_preresolved_users_from_context_when_apply_fails()
    -> anyhow::Result<()> {
        let database_url = std::env::var("SLACK_IMPORT_TEST_DATABASE_URL")?;
        let mut config = crate::config::Config::from_env();
        config.database_url = database_url;
        let mut db = crate::db::init_db(&config.database_url).await?;

        let mock = wiremock::MockServer::start().await;
        config.slack.api_base_url = mock.uri();
        let state = crate::state::AppState::new(db.clone(), config);

        let team = format!("THNT{}", &uuid::Uuid::new_v4().simple().to_string()[..8]);
        let owner = uuid::Uuid::new_v4().to_string();
        let channel = uuid::Uuid::new_v4().to_string();
        let parent_ts = "1700000000.000100";
        let reply_ts = "1700000010.000200";
        let lease_token = uuid::Uuid::new_v4().to_string();
        let key = [7u8; 32];
        let enc = super::super::crypto::encrypt(&key, "xoxp-test")?;

        {
            let mut tx = db.transaction().await?;
            query(
                &mut tx,
                "INSERT INTO users(id,user_name,display_name) VALUES($1,$2,'Owner') RETURNING json_build_object('ok',true)::text",
                &[&owner, &format!("owner_{}", uuid::Uuid::new_v4().simple())],
            )
            .await?;
            query(
                &mut tx,
                "INSERT INTO channels(id,channel_name,created_user_id,is_private,is_dm,encrypted) \
                 VALUES($1,$2,$3,true,false,true) RETURNING json_build_object('ok',true)::text",
                &[
                    &channel,
                    &format!("enc_{}", uuid::Uuid::new_v4().simple()),
                    &owner,
                ],
            )
            .await?;
            query(
                &mut tx,
                "INSERT INTO slack_channels(team_id,slack_channel_id,channel_id) VALUES($1,'C1',$2) \
                 RETURNING json_build_object('ok',true)::text",
                &[&team, &channel],
            )
            .await?;
            query(
                &mut tx,
                "INSERT INTO slack_channel_syncs(team_id,slack_channel_id,lease_token,lease_until) \
                 VALUES($1,'C1',$2,now()+interval '5 minutes') RETURNING json_build_object('ok',true)::text",
                &[&team, &lease_token],
            )
            .await?;
            query(
                &mut tx,
                "INSERT INTO slack_message_hints(team_id,slack_channel_id,message_ts,kind,slack_user_id,reaction,thread_ts) \
                 VALUES($1,'C1',$2,'reply','UB','',$3) RETURNING json_build_object('ok',true)::text",
                &[&team, reply_ts, parent_ts],
            )
            .await?;
            tx.commit().await?;
        }

        wiremock::Mock::given(wiremock::matchers::method("GET"))
            .and(wiremock::matchers::path("/conversations.replies"))
            .respond_with(wiremock::ResponseTemplate::new(200).set_body_json(json!({
                "ok": true,
                "messages": [{
                    "type": "message",
                    "ts": reply_ts,
                    "thread_ts": parent_ts,
                    "user": "UB",
                    "username": "Fallback Reply",
                    "text": "blocked by encryption"
                }],
                "has_more": false
            })))
            .mount(&mock)
            .await;
        wiremock::Mock::given(wiremock::matchers::method("GET"))
            .and(wiremock::matchers::path("/users.info"))
            .respond_with(
                wiremock::ResponseTemplate::new(200)
                    .set_body_json(json!({"ok": false, "error": "user_not_found"})),
            )
            .mount(&mock)
            .await;

        // `apply` は失敗してもキャッシュを掃除しない (`process` が掃除する)。なので `apply` を
        // 直接呼ぶと、暗号化の拒否が起きた時点で `UB` が事前解決済み (`ctx.users` にある) かを
        // 観測できる。ここが `true` でなければ、あとの `process` の掃除の検証は空振りになる。
        let mut slack = Slack::single(&state, key, &owner, &enc)?;
        let mut ctx = Context {
            team: team.clone(),
            users: HashMap::from([(
                "UA".to_string(),
                super::super::worker::ZooUser {
                    id: owner.clone(),
                    user_name: "owner".to_string(),
                },
            )]),
            profiles: HashMap::new(),
            fallback_names: HashMap::new(),
            channel_names: HashMap::new(),
            files: super::super::worker::FilePolicy {
                token: false,
                max_size: 0,
                base_url: String::new(),
            },
            app_id: None,
        };
        let group_rows = query(
            &mut db.transaction().await?,
            "SELECT json_build_object('ts',message_ts,'kind',kind,'user',slack_user_id,'reaction',reaction,\
             'thread_ts',thread_ts,'updated_at',updated_at)::text FROM slack_message_hints WHERE team_id=$1",
            &[&team],
        )
        .await?;
        let group: Vec<Row> = group_rows
            .iter()
            .map(|r| Row {
                ts: text(r, "ts"),
                kind: text(r, "kind"),
                user: text(r, "user"),
                reaction: text(r, "reaction"),
                thread_ts: text(r, "thread_ts"),
                updated_at: text(r, "updated_at"),
            })
            .collect();
        let group_refs: Vec<&Row> = group.iter().collect();
        let mut slack_private = true;
        let applied = apply(
            &mut slack,
            &mut ctx,
            &team,
            "C1",
            &channel,
            &mut slack_private,
            &lease_token,
            reply_ts,
            &group_refs,
            &mut db,
        )
        .await;
        match &applied {
            Err(SyncError::Failed(error)) => anyhow::ensure!(
                error.contains("E2EE_PLAINTEXT_FORBIDDEN"),
                "apply must fail with the encryption refusal, got {error:?}"
            ),
            Err(SyncError::NoAccess(error)) => {
                anyhow::bail!("apply failed before the refusal with NoAccess: {error}")
            }
            Err(SyncError::RateLimited(secs)) => {
                anyhow::bail!("apply failed before the refusal with RateLimited({secs})")
            }
            Err(SyncError::InvalidCursor) => {
                anyhow::bail!("apply failed before the refusal with InvalidCursor")
            }
            Err(SyncError::LeaseLost) => anyhow::bail!("apply lost its lease before the refusal"),
            Err(SyncError::TargetChanged) => {
                anyhow::bail!("apply failed before the refusal with TargetChanged")
            }
            Err(SyncError::PrivateTargetViolation) => {
                anyhow::bail!("apply failed before the refusal with PrivateTargetViolation")
            }
            Err(SyncError::PrivacyCheckFailed(error)) => {
                anyhow::bail!("apply failed before the refusal with PrivacyCheckFailed: {error}")
            }
            Ok(()) => anyhow::bail!("apply unexpectedly succeeded against an encrypted channel"),
        }
        assert!(
            ctx.users.contains_key("UB"),
            "the reply author UB must be pre-resolved before the encryption refusal; \
             otherwise the later eviction assertions pass vacuously"
        );
        let placeholders = query(
            &mut db.transaction().await?,
            "SELECT json_build_object('n',count(*))::text FROM slack_users WHERE team_id=$1 AND slack_user_id='UB'",
            &[&team],
        )
        .await?;
        assert_eq!(
            placeholders[0]["n"], 0,
            "the refused apply must roll the pre-resolved placeholder back"
        );

        // `process` は、失敗した `apply` の中で作った利用者をキャッシュから外し、DB にも残さない。
        let mut ctx = Context {
            team: team.clone(),
            users: HashMap::from([(
                "UA".to_string(),
                super::super::worker::ZooUser {
                    id: owner.clone(),
                    user_name: "owner".to_string(),
                },
            )]),
            profiles: HashMap::new(),
            fallback_names: HashMap::new(),
            channel_names: HashMap::new(),
            files: super::super::worker::FilePolicy {
                token: false,
                max_size: 0,
                base_url: String::new(),
            },
            app_id: None,
        };

        let mut slack_private = true;
        process(
            &mut slack,
            &mut ctx,
            &team,
            "C1",
            &channel,
            &mut slack_private,
            &lease_token,
            &mut db,
        )
        .await
        .map_err(|_| anyhow::anyhow!("hints::process returned SyncError"))?;

        assert!(ctx.users.contains_key("UA"));
        assert!(
            !ctx.users.contains_key("UB"),
            "failed apply must evict pre-resolved placeholder UB from ctx.users"
        );
        let mut tx = db.transaction().await?;
        let placeholders = query(
            &mut tx,
            "SELECT json_build_object('n',count(*))::text FROM slack_users WHERE team_id=$1 AND slack_user_id='UB'",
            &[&team],
        )
        .await?;
        assert_eq!(
            placeholders[0]["n"], 0,
            "failed apply must not leave the pre-resolved placeholder in the database"
        );
        let attempts = query(
            &mut tx,
            "SELECT json_build_object('attempts',attempts)::text FROM slack_message_hints WHERE team_id=$1",
            &[&team],
        )
        .await?;
        assert_eq!(
            attempts[0]["attempts"], 1,
            "the refused apply must bump the hint for a later retry"
        );
        query(
            &mut tx,
            "DELETE FROM slack_message_hints WHERE team_id=$1 RETURNING json_build_object('ok',true)::text",
            &[&team],
        )
        .await?;
        query(
            &mut tx,
            "DELETE FROM slack_channel_syncs WHERE team_id=$1 RETURNING json_build_object('ok',true)::text",
            &[&team],
        )
        .await?;
        query(
            &mut tx,
            "DELETE FROM slack_channels WHERE team_id=$1 RETURNING json_build_object('ok',true)::text",
            &[&team],
        )
        .await?;
        query(
            &mut tx,
            "DELETE FROM channels WHERE id=$1 RETURNING json_build_object('ok',true)::text",
            &[&channel],
        )
        .await?;
        query(
            &mut tx,
            "DELETE FROM users WHERE id=$1 RETURNING json_build_object('ok',true)::text",
            &[&owner],
        )
        .await?;
        tx.commit().await?;
        Ok(())
    }
}
