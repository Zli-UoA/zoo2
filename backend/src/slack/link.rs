//! 各ユーザーによる Slack アカウントのセルフサービス連携 (#291)。
//!
//! 1. フロントが `POST /api/slack/oauth/start` で認可 URL を受け取り、Slack へ移動する
//! 2. Slack は `GET /api/slack/oauth/callback` に戻す。ここではトークン交換をせず、
//!    `code` と `state` を付けてフロントの設定画面へリダイレクトするだけにする
//! 3. フロントがログイン中ユーザーとして `POST /api/slack/oauth/complete` を呼ぶ。
//!    state のユーザーと呼び出したユーザーが一致するときだけ連携する。
//!    (他人が作った認可 URL を踏まされても、その人のアカウントに連携されない)
//! 4. 連携したら、ZIP 取り込みで作ったプレースホルダの投稿などを本人へ付け替える

use std::{
    collections::{HashMap, HashSet},
    time::Duration,
};

use axum::{
    Json, Router,
    extract::{Query, State},
    response::Redirect,
    routing::{get, post},
};
use percent_encoding::{AsciiSet, NON_ALPHANUMERIC, utf8_percent_encode};
use serde::Deserialize;
use serde_json::{Value, json};

use super::crypto::{OAuthState, decrypt, encrypt, sign_state, verify_state};
use crate::{
    apps::{human, one, query},
    auth::{AuthUser, rbac::is_workspace_admin},
    error::AppError,
    state::AppState,
};

/// RFC 3986 の非予約文字以外をエンコードする
const QUERY_VALUE: &AsciiSet = &NON_ALPHANUMERIC
    .remove(b'-')
    .remove(b'_')
    .remove(b'.')
    .remove(b'~');
const AUTHORIZE_URL: &str = "https://slack.com/oauth/v2/authorize";
const STATE_TTL_SECS: i64 = 600;

/// アカウント連携で求めるユーザースコープ。連携時の表示名の取得 (`users.info`) のほか、差分同期 (#292)、
/// ブリッジ Slack → Zoo (#293)、ブリッジ Zoo → Slack (#294) で使うものを、再連携の手間を 1 回で済ませるため、
/// あらかじめまとめて求める (スコープを足すたびに、連携済みの全ユーザーに連携し直してもらう必要がある。
/// `slack_user_links.scopes` で、まだの人を判別できる)。
///
/// - `users:read`: 連携時の表示名の取得 (`users.info`)
/// - `channels:history`・`groups:history`・`im:history`・`mpim:history`: `conversations.history` /
///   `conversations.replies` (#292)。#293 の `message.*` イベントの購読にも使う
/// - `channels:read`・`groups:read`・`im:read`・`mpim:read`: 参加しているチャンネルの列挙 (`conversations.list`・
///   `users.conversations`) (#292)
/// - `reactions:read`: `reaction_added` / `reaction_removed` (#293)
/// - `reactions:write`: Zoo のリアクションを本人として Slack に反映する (#294)
/// - `chat:write`: Zoo の投稿・編集・削除を本人として Slack に反映する (#294)
/// - `files:read`: 添付ファイルの取得。Bot が入っていないチャンネルのファイルは、Bot には見えないので、
///   そのチャンネルを読める連携ユーザーのトークンで取る
pub const USER_SCOPES: &[&str] = &[
    "users:read",
    "channels:history",
    "groups:history",
    "im:history",
    "mpim:history",
    "channels:read",
    "groups:read",
    "im:read",
    "mpim:read",
    "reactions:read",
    "reactions:write",
    "chat:write",
    "files:read",
];
/// manifest の bot_user に付けるスコープ。
///
/// - `files:read`: このアプリの Bot Token を `SLACK_IMPORT_BOT_TOKEN` に使い、取り込みの添付ファイルを取得する
/// - `chat:write`・`chat:write.customize`: Slack と連携していないユーザーの投稿を、Bot が `username` /
///   `icon_url` を付けて代理で Slack に投稿する (#294)
///
/// - `chat:write.public`: Bot未参加の公開チャンネルにも移行案内の送信を試みる
///
/// Bot は、いまはチャンネルに参加しない。#293 で Bot の購読 (`bot_events`) を使う場合は、Bot の履歴スコープと
/// チャンネルへの参加 (`channels:join`) が別に必要になる。
pub const BOT_SCOPES: &[&str] = &[
    "files:read",
    "chat:write",
    "chat:write.customize",
    "chat:write.public",
];

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/api/slack/link", get(status).delete(unlink))
        .route("/api/slack/oauth/start", post(start))
        .route("/api/slack/oauth/callback", get(callback))
        .route("/api/slack/oauth/complete", post(complete))
        .route("/api/admin/slack/manifest", get(manifest))
        .layer(axum::middleware::map_response(crate::apps::no_store))
}

fn key(s: &AppState) -> Result<[u8; 32], AppError> {
    if !s.config.slack.oauth_enabled() {
        return Err(AppError::NotFound("Slack linking is not configured".into()));
    }
    s.config
        .slack
        .encryption_key()
        .ok_or_else(|| AppError::NotFound("Slack linking is not configured".into()))
}

fn now() -> i64 {
    jiff::Timestamp::now().as_second()
}

async fn link_state(
    tx: &mut toasty::Transaction<'_>,
    s: &AppState,
    user: &str,
) -> Result<Value, AppError> {
    let link = query(
        tx,
        "SELECT json_build_object('team_id',team_id,'team_name',team_name,'slack_user_id',slack_user_id,\
         'slack_user_name',slack_user_name,'linked_at',created_at)::text FROM slack_user_links WHERE user_id=$1",
        &[user],
    )
    .await?
    .into_iter()
    .next()
    // SLACK_TEAM_ID を後から変えた場合も、解除できるよう連携は返し、使えないことだけを示す
    .map(|mut link| {
        let allowed = s
            .config
            .slack
            .team_allowed(link["team_id"].as_str().unwrap_or_default());
        link["team_allowed"] = allowed.into();
        link
    });
    Ok(json!({
        "configured": s.config.slack.oauth_enabled(),
        "link": link.unwrap_or(Value::Null),
    }))
}

async fn status(State(s): State<AppState>, user: AuthUser) -> Result<Json<Value>, AppError> {
    let mut db = s.db.clone();
    let mut tx = db.transaction().await?;
    let state = link_state(&mut tx, &s, &user.id).await?;
    tx.commit().await?;
    Ok(Json(state))
}

async fn start(State(s): State<AppState>, user: AuthUser) -> Result<Json<Value>, AppError> {
    let key = key(&s)?;
    let mut db = s.db.clone();
    let mut tx = db.transaction().await?;
    human(&mut tx, &user).await?;
    tx.commit().await?;
    let slack = &s.config.slack;
    let state = sign_state(
        &key,
        &OAuthState {
            user_id: user.id.clone(),
            nonce: uuid::Uuid::new_v4().simple().to_string(),
            expires_at: now() + STATE_TTL_SECS,
        },
    );
    let encode = |v: &str| utf8_percent_encode(v, QUERY_VALUE).to_string();
    let mut url = format!(
        "{AUTHORIZE_URL}?client_id={}&user_scope={}&redirect_uri={}&state={}",
        encode(slack.client_id.as_deref().unwrap_or_default()),
        encode(&USER_SCOPES.join(",")),
        encode(slack.oauth_redirect_url.as_deref().unwrap_or_default()),
        encode(&state),
    );
    if let Some(team) = slack.team_id.as_deref() {
        url.push_str(&format!("&team={}", encode(team)));
    }
    Ok(Json(json!({ "authorize_url": url })))
}

#[derive(Deserialize)]
struct CallbackQuery {
    code: Option<String>,
    state: Option<String>,
    error: Option<String>,
}

/// Slack からの戻り。トークンは交換せず、フロントの設定画面へ渡す。
async fn callback(State(s): State<AppState>, Query(q): Query<CallbackQuery>) -> Redirect {
    let base = format!("{}/settings?tab=slack", s.config.slack.frontend_url);
    let encode = |v: &str| utf8_percent_encode(v, QUERY_VALUE).to_string();
    match (q.code, q.state, q.error) {
        (Some(code), Some(state), None) => Redirect::to(&format!(
            "{base}&code={}&state={}",
            encode(&code),
            encode(&state)
        )),
        (_, _, Some(error)) if error == "access_denied" => {
            Redirect::to(&format!("{base}&slack=error&reason=denied"))
        }
        _ => Redirect::to(&format!("{base}&slack=error&reason=failed")),
    }
}

#[derive(Deserialize)]
struct CompleteRequest {
    code: String,
    state: String,
}

#[derive(Deserialize)]
struct AccessResponse {
    ok: bool,
    #[serde(default)]
    error: Option<String>,
    #[serde(default)]
    authed_user: Option<AuthedUser>,
    #[serde(default)]
    team: Option<Team>,
}

#[derive(Deserialize)]
struct AuthedUser {
    id: String,
    #[serde(default)]
    scope: String,
    #[serde(default)]
    access_token: Option<String>,
}

#[derive(Deserialize)]
struct Team {
    id: String,
    #[serde(default)]
    name: String,
}

fn http() -> Result<reqwest::Client, AppError> {
    reqwest::Client::builder()
        .timeout(Duration::from_secs(10))
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(|e| AppError::Internal(e.into()))
}

async fn complete(
    State(s): State<AppState>,
    user: AuthUser,
    Json(body): Json<CompleteRequest>,
) -> Result<Json<Value>, AppError> {
    let key = key(&s)?;
    let state = verify_state(&key, &body.state, now())
        .ok_or_else(|| AppError::BadRequest("invalid_state".into()))?;
    if state.user_id != user.id {
        return Err(AppError::BadRequest("invalid_state".into()));
    }
    let slack = &s.config.slack;

    // トークンを交換する (client_id / client_secret は Basic 認証で送る)
    let encode = |v: &str| utf8_percent_encode(v, QUERY_VALUE).to_string();
    let response = http()?
        .post(format!("{}/oauth.v2.access", slack.api_base_url))
        .basic_auth(
            slack.client_id.as_deref().unwrap_or_default(),
            slack.client_secret.as_deref(),
        )
        .header("content-type", "application/x-www-form-urlencoded")
        .body(format!(
            "code={}&redirect_uri={}",
            encode(&body.code),
            encode(slack.oauth_redirect_url.as_deref().unwrap_or_default())
        ))
        .send()
        .await
        .map_err(|e| AppError::BadGateway(format!("Slack token exchange failed: {e}")))?
        .json::<AccessResponse>()
        .await
        .map_err(|e| AppError::BadGateway(format!("Invalid Slack token response: {e}")))?;
    if !response.ok {
        return Err(AppError::BadGateway(format!(
            "Slack token exchange failed: {}",
            response.error.unwrap_or_default()
        )));
    }
    let (Some(authed), Some(team)) = (response.authed_user, response.team) else {
        return Err(AppError::BadGateway(
            "Slack did not return a user token".into(),
        ));
    };
    let Some(token) = authed.access_token.clone().filter(|t| !t.is_empty()) else {
        return Err(AppError::BadGateway(
            "Slack did not return a user token".into(),
        ));
    };
    if !slack.team_allowed(&team.id) {
        discard(&s, &team.id, &authed.id, &token).await;
        return Err(AppError::Forbidden("team_mismatch".into()));
    }

    // 交換したトークンは、保存できなかったらどの失敗でも片付ける (保存済みのアカウントなら `discard` が失効させない)
    match store_link(&s, &user, &team, &authed, &token, &key).await {
        Ok(state) => Ok(Json(state)),
        Err(e) => {
            discard(&s, &team.id, &authed.id, &token).await;
            Err(e)
        }
    }
}

/// 交換したトークンを連携として保存する。失敗したら、呼び出し側が受け取ったトークンを片付ける
async fn store_link(
    s: &AppState,
    user: &AuthUser,
    team: &Team,
    authed: &AuthedUser,
    token: &str,
    key: &[u8; 32],
) -> Result<Value, AppError> {
    let mut db = s.db.clone();
    let mut tx = db.transaction().await?;
    human(&mut tx, user).await?;
    // 同じ Slack アカウントの解除や、ほかの連携の失敗による失効と直列にする。ロックを取ってから
    // トークンが有効か確かめ、交換から保存までの間に失効した同じトークンを保存しない
    lock_account(&mut tx, &team.id, &authed.id).await?;
    let Some(slack_user_name) = user_name(s, token, &authed.id).await else {
        return Err(AppError::BadGateway(
            "The Slack token was revoked while linking; try again".into(),
        ));
    };
    let result = link_account(
        &mut tx,
        &user.id,
        team,
        &authed.id,
        &slack_user_name,
        &encrypt(key, token)?,
        &authed.scope,
    )
    .await;
    if let Err(e) = result {
        // アカウントのロックを放してから、呼び出し側が片付ける (discard が同じロックを取り直す)
        let _ = tx.rollback().await;
        return Err(e);
    }
    // 連携したら、そのワークスペースの対応済みチャンネルのエクスポート以降の差分を、すぐに同期する (#292)
    super::sync::enqueue_team(&mut tx, &team.id).await?;
    let state = link_state(&mut tx, s, &user.id).await?;
    tx.commit().await?;
    Ok(state)
}

/// Slack が「トークンが無効」と答えたときのエラー
const INVALID_TOKEN_ERRORS: &[&str] = &[
    "invalid_auth",
    "token_revoked",
    "account_inactive",
    "not_authed",
];

/// Slack の表示名 (取れなければ空)。トークンが無効 (失効済みなど) なら None
async fn user_name(s: &AppState, token: &str, slack_user: &str) -> Option<String> {
    let Ok(client) = http() else {
        return Some(String::new());
    };
    let Ok(response) = client
        .get(format!("{}/users.info", s.config.slack.api_base_url))
        .query(&[("user", slack_user)])
        .bearer_auth(token)
        .send()
        .await
    else {
        return Some(String::new());
    };
    let value: Value = response.json().await.unwrap_or(Value::Null);
    if value["ok"] == false
        && value["error"]
            .as_str()
            .is_some_and(|e| INVALID_TOKEN_ERRORS.contains(&e))
    {
        return None;
    }
    let profile = &value["user"]["profile"];
    Some(
        [
            profile["display_name"].as_str(),
            profile["real_name"].as_str(),
            value["user"]["name"].as_str(),
        ]
        .into_iter()
        .flatten()
        .find(|n| !n.trim().is_empty())
        .unwrap_or_default()
        .to_string(),
    )
}

/// トークンを失効させる。すでに無効なトークンも失効済みとして扱う。
async fn revoke(s: &AppState, token: &str) -> Result<(), AppError> {
    let failed =
        |detail: String| AppError::BadGateway(format!("Slack token revocation failed: {detail}"));
    let response = http()?
        .post(format!("{}/auth.revoke", s.config.slack.api_base_url))
        .bearer_auth(token)
        .send()
        .await
        .map_err(|e| failed(e.to_string()))?;
    if !response.status().is_success() {
        return Err(failed(response.status().to_string()));
    }
    let body: Value = response.json().await.map_err(|e| failed(e.to_string()))?;
    let already_invalid = body["error"]
        .as_str()
        .is_some_and(|e| INVALID_TOKEN_ERRORS.contains(&e));
    if body["ok"] == true || already_invalid {
        return Ok(());
    }
    Err(failed(
        body["error"].as_str().unwrap_or("unknown").to_string(),
    ))
}

/// 同じ Slack アカウントの連携の保存・解除と、使わないトークンの失効を直列にする。
/// 認可し直しても同じトークンが返るので、ある処理の失効が、並行して保存しようとしている別の処理の
/// トークンまで無効にしうる。行ロックや [`lock_links`] より先に取る
/// (順序: アカウント → 自分の連携の行 → 付け替え → slack_users・投稿)。
async fn lock_account(
    tx: &mut toasty::Transaction<'_>,
    team: &str,
    slack_user: &str,
) -> Result<(), AppError> {
    one(
        tx,
        "SELECT json_build_object('locked',pg_advisory_xact_lock(hashtextextended($1,0)) IS NULL)::text",
        &[&format!("slack-account:{team}:{slack_user}")],
    )
    .await?;
    Ok(())
}

/// 連携できなかったときに受け取ったトークンを片付ける (失敗しても連携の失敗理由を優先する)。
/// 認可し直すと同じトークンが返るので、この Slack アカウントの連携に保存済みなら失効させない
/// (別のワークスペースのアカウントでも同じ)。確かめてから失効させるまでに別の連携が同じトークンを
/// 保存しないよう、アカウントのロックを持ったまま失効させる。判定できなければ失効させない。
async fn discard(s: &AppState, team: &str, slack_user: &str, token: &str) {
    let mut db = s.db.clone();
    let Ok(mut tx) = db.transaction().await else {
        return;
    };
    if lock_account(&mut tx, team, slack_user).await.is_err() {
        return;
    }
    let linked = query(
        &mut tx,
        "SELECT json_build_object('user_id',user_id)::text FROM slack_user_links WHERE team_id=$1 AND slack_user_id=$2",
        &[team, slack_user],
    )
    .await
    .map(|rows| !rows.is_empty())
    .unwrap_or(true);
    if !linked && let Err(e) = revoke(s, token).await {
        tracing::warn!(error = %e, "Failed to revoke an unused Slack token");
    }
    // ロックを確実に放す
    let _ = tx.rollback().await;
}

async fn exec(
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

/// 連携中の Zoo ユーザーが、別の Slack アカウントで連携し直そうとした
const LINKED_OTHER_ACCOUNT: &str = "linked_other_account";

async fn link_account(
    tx: &mut toasty::Transaction<'_>,
    user: &str,
    team: &Team,
    slack_user: &str,
    slack_user_name: &str,
    token_enc: &str,
    scopes: &str,
) -> Result<(), AppError> {
    let conflict = || AppError::Conflict("already_linked".into());
    // 同じ Slack アカウントが別の Zoo ユーザーに連携済み (または以前連携していた) なら拒否する
    let owner = query(
        tx,
        "SELECT json_build_object('user_id',user_id)::text FROM slack_user_links WHERE team_id=$1 AND slack_user_id=$2 \
         UNION ALL SELECT json_build_object('user_id',user_id)::text FROM slack_users \
         WHERE team_id=$1 AND slack_user_id=$2 AND linked",
        &[&team.id, slack_user],
    )
    .await?;
    if owner.iter().any(|o| o["user_id"] != user) {
        return Err(conflict());
    }
    // 別の Slack アカウントへ付け替えると、いまのトークンを失効できないまま失うので、先に解除してもらう
    let current = query(
        tx,
        "SELECT json_build_object('team',team_id,'slack_user',slack_user_id)::text \
         FROM slack_user_links WHERE user_id=$1 FOR UPDATE",
        &[user],
    )
    .await?;
    if current
        .iter()
        .any(|c| c["team"] != team.id.as_str() || c["slack_user"] != slack_user)
    {
        return Err(AppError::Conflict(LINKED_OTHER_ACCOUNT.into()));
    }

    // 上の確認は、まだ行がないと何もロックしない。同じ Zoo ユーザーが別の Slack アカウントで
    // 同時に連携すると、後の INSERT が先の行を上書きしうるので、同じアカウントのときだけ更新する
    let saved = query(
        tx,
        "INSERT INTO slack_user_links(user_id,team_id,team_name,slack_user_id,slack_user_name,access_token_enc,scopes) \
         VALUES($1,$2,$3,$4,$5,$6,$7) ON CONFLICT (user_id) DO UPDATE SET \
         team_name=EXCLUDED.team_name,slack_user_name=EXCLUDED.slack_user_name,\
         access_token_enc=EXCLUDED.access_token_enc,scopes=EXCLUDED.scopes,updated_at=now() \
         WHERE slack_user_links.team_id=EXCLUDED.team_id AND slack_user_links.slack_user_id=EXCLUDED.slack_user_id \
         RETURNING json_build_object('user_id',user_id)::text",
        &[user, &team.id, &team.name, slack_user, slack_user_name, token_enc, scopes],
    )
    .await
    .map_err(|e| match e {
        AppError::Conflict(_) => conflict(),
        other => other,
    })?;
    if saved.is_empty() {
        return Err(AppError::Conflict(LINKED_OTHER_ACCOUNT.into()));
    }
    // 投稿の付け替えはここではしない。プレースホルダの投稿が数万件あると、行ごとのトリガーで数分かかり、
    // HTTP の応答が間に合わずに連携ごと巻き戻る。対応だけ保存し、付け替えは待ち行列に入れて、
    // ワーカーが小さいトランザクションに分けて行う (`run_moves`)。同期とは別なので、本人のトークンで
    // 履歴を読めないチャンネルしかない人でも移る
    map_link(tx, &team.id, slack_user, slack_user_name, user).await?;
    enqueue_move(tx, &team.id, slack_user, user).await
}

/// 連携した人の付け替えを待ち行列に入れる。プレースホルダが参加しているチャンネルの同期カーソルを、連携の
/// 時点のまま保存する (`move_content` が新しく参加するチャンネルの既読の位置に使う。カーソルのないチャンネルは
/// null)。同じ人の行が残っていれば、連携の日時とカーソルは最初のものを保つ。
/// 探索: プレースホルダの参加チャンネル C 件を `channel_user` から引き、それぞれ `idx_slack_channels_channel_id`
/// で引く (O(C log N))
async fn enqueue_move(
    tx: &mut toasty::Transaction<'_>,
    team: &str,
    slack_user: &str,
    user: &str,
) -> Result<(), AppError> {
    let placeholder = super::user_id(team, slack_user);
    exec(
        tx,
        "INSERT INTO slack_link_moves(team_id,slack_user_id,user_id,cursors) \
         SELECT $1,$2,$3,COALESCE(jsonb_object_agg(cu.channel_id,c.last_ts),'{}'::jsonb) \
         FROM channel_user cu CROSS JOIN LATERAL (SELECT max(sc.last_ts::numeric)::text AS last_ts \
         FROM slack_channels sc WHERE sc.channel_id=cu.channel_id AND sc.last_ts IS NOT NULL) c \
         WHERE cu.user_id=$4 \
         ON CONFLICT (team_id,slack_user_id) DO UPDATE SET \
         linked_at=CASE WHEN slack_link_moves.user_id=EXCLUDED.user_id THEN slack_link_moves.linked_at ELSE now() END,\
         cursors=CASE WHEN slack_link_moves.user_id=EXCLUDED.user_id THEN slack_link_moves.cursors ELSE EXCLUDED.cursors END,\
         user_id=EXCLUDED.user_id,available_at=now(),updated_at=now()",
        &[team, slack_user, user, &placeholder],
    )
    .await
}

/// `move_content` で付け替える人たちのロックを、ロックの順 (docs/e2ee.md の「membership_epoch と送信の順序」) で
/// まとめて取る：プレースホルダと本人のメンバー単位のロック (昇順)、プレースホルダの参加チャンネルと、プレースホルダが
/// 所有者の取り込みチャンネル (`owner`。`idx_channels_created_user_id` で引く) の行 (`id` の昇順、
/// `FOR NO KEY UPDATE`)。チャンネルの行のロックは、暗号化への切り替え (`FOR UPDATE`) とも直列になる。
/// 同じトランザクションで何人分も付け替えるときは、最初に全員分を 1 回で取る (1 人ずつ取ると、前の人の
/// チャンネルの行を持ったまま次の人のメンバー単位のロックを待ち、順が逆になる)。
pub async fn lock_moves(
    tx: &mut toasty::Transaction<'_>,
    pairs: &[(&str, &str)],
) -> Result<(), AppError> {
    let people: Vec<&str> = pairs.iter().flat_map(|(from, to)| [*from, *to]).collect();
    crate::routes::e2ee_channels::lock_members(tx, &people).await?;
    let froms = serde_json::to_string(&pairs.iter().map(|(from, _)| *from).collect::<Vec<_>>())
        .map_err(|e| AppError::Internal(e.into()))?;
    query(
        tx,
        "SELECT json_build_object('id',id)::text FROM channels \
         WHERE id IN (SELECT channel_id FROM channel_user \
           WHERE user_id IN (SELECT jsonb_array_elements_text($1::jsonb)) \
           UNION SELECT o.id FROM channels o \
           WHERE o.created_user_id=ANY(ARRAY(SELECT jsonb_array_elements_text($1::jsonb))) \
           AND o.slack_import_kind='created') \
         ORDER BY id FOR NO KEY UPDATE",
        &[&froms],
    )
    .await?;
    Ok(())
}

/// プレースホルダ `from` の投稿・リアクション・参加チャンネル・添付を `to` へ移す。
/// 何度呼んでも同じ結果になる (残っていた分だけが移る)。
pub async fn move_content(
    tx: &mut toasty::Transaction<'_>,
    from: &str,
    to: &str,
) -> Result<(), AppError> {
    if from == to {
        return Ok(());
    }
    let guest = prepare_move(tx, from, to).await?;
    if !guest {
        // 参加チャンネルを移すので、暗号化チャンネル (#367 で切り替えたもの) では、人の追加と退出と同じく
        // membership_epoch を増やす (ロックは `prepare_move` が取った)
        exec(
            tx,
            "UPDATE channels SET membership_epoch=membership_epoch+1 \
             WHERE encrypted AND deleted_at IS NULL \
             AND id IN (SELECT channel_id FROM channel_user WHERE user_id=$1)",
            &[from],
        )
        .await?;
    }
    let mut statements = vec![
        "UPDATE messages SET user_id=$2 WHERE user_id=$1",
        // 本人が同じ絵文字を付けていれば重複を消してから移す
        "DELETE FROM message_reactions r WHERE r.user_id=$1 AND EXISTS(SELECT 1 FROM message_reactions x \
         WHERE x.message_id=r.message_id AND x.user_id=$2 AND x.emoji=r.emoji)",
        "UPDATE message_reactions SET user_id=$2 WHERE user_id=$1",
    ];
    if !guest {
        statements.extend([
            // 新しく参加するチャンネルの過去ログは既読にする。取り込みのワーカーと同じく、チャンネル全体の
            // 最新ではなく同期カーソルまでにして、取り込んだ過去ログより新しい通常の投稿の未読は残す。
            // 付け替えの待ち行列 (`run_moves`) に残っている連携は、連携の時点で保存したカーソル (`cursors`) を使う
            // (移すまでの間に同期が進んでも、連携の時点で未読だった投稿と連携の後の投稿の未読を残す。保存したときに
            // カーソルがなければ null で、既読の行を作らない)。保存していないチャンネル (連携の後に参加したもの) は、
            // 同期カーソルと連携した日時の早いほう。待ち行列に行がなければ (LEAST は NULL を無視する) 同期カーソルの
            // まま。同期カーソルのないチャンネルには、これまでどおり既読の行を作らない
            "INSERT INTO channel_read_states(user_id,channel_id,last_read_at) \
             SELECT $2,cu.channel_id,CASE WHEN s.saved THEN \
             (to_timestamp(s.last_ts::numeric) AT TIME ZONE 'UTC')::timestamp(3) ELSE m.latest END \
             FROM channel_user cu \
             CROSS JOIN LATERAL (SELECT CASE WHEN max(sc.last_ts::numeric) IS NOT NULL THEN \
             LEAST((to_timestamp(max(sc.last_ts::numeric)) AT TIME ZONE 'UTC')::timestamp(3),\
             (SELECT (min(l.linked_at) AT TIME ZONE 'UTC')::timestamp(3) FROM slack_link_moves l WHERE l.user_id=$2)) END \
             AS latest FROM slack_channels sc WHERE sc.channel_id=cu.channel_id AND sc.last_ts IS NOT NULL) m \
             LEFT JOIN LATERAL (SELECT true AS saved,l.cursors->>cu.channel_id AS last_ts FROM slack_link_moves l \
             WHERE l.user_id=$2 AND l.cursors->cu.channel_id IS NOT NULL ORDER BY l.linked_at LIMIT 1) s ON true \
             WHERE cu.user_id=$1 \
             AND CASE WHEN s.saved THEN s.last_ts IS NOT NULL ELSE m.latest IS NOT NULL END \
             AND NOT EXISTS(SELECT 1 FROM channel_user mine WHERE mine.user_id=$2 AND mine.channel_id=cu.channel_id) \
             ON CONFLICT (user_id,channel_id) DO NOTHING",
            "INSERT INTO channel_user(user_id,channel_id,joined_at) SELECT $2,channel_id,joined_at \
             FROM channel_user WHERE user_id=$1 ON CONFLICT DO NOTHING",
            "DELETE FROM channel_user WHERE user_id=$1",
            // Slack で作った人として、プレースホルダが持っていた取り込みチャンネルの所有者も本人へ移す (`owner`)。
            // ゲストはチャンネルを作れないので、ゲストには移さない。本人がメンバーのときだけ (上で参加を移した後。
            // 公開・非公開とも。メンバーでない人に管理の権限を渡さない)。Slack チャンネルが 2 つ以上対応する取り込み先は、
            // `owner::apply` と同じく所有者を変えない (管理者だけが管理できる状態を保つ。2 件目の対応で打ち切る)。
            // チャンネルの行は `lock_moves` で取ってある
            "UPDATE channels SET created_user_id=$2 WHERE created_user_id=$1 AND slack_import_kind='created' \
             AND EXISTS(SELECT 1 FROM channel_user m WHERE m.user_id=$2 AND m.channel_id=channels.id) \
             AND NOT EXISTS(SELECT 1 FROM slack_channels sc WHERE sc.channel_id=channels.id OFFSET 1)",
        ]);
    }
    statements.extend([
        "UPDATE attachments SET uploader_id=$2 WHERE uploader_id=$1",
        "UPDATE slack_files SET uploader_id=$2 WHERE uploader_id=$1",
        "UPDATE home_posts SET user_id=$2 WHERE user_id=$1",
        // Home の返信は、返信先の作者を reply_user_id に持つ (本人の Home に他人の返信を出すため)
        "UPDATE home_posts SET reply_user_id=$2 WHERE reply_user_id=$1",
    ]);
    for sql in statements {
        exec(tx, sql, &[from, to]).await?;
    }
    // プレースホルダの users 行は残す (他の表から参照されている可能性があるため)。無効化済みのまま。
    Ok(())
}

/// `drain_team` が 1 つのトランザクションで移す投稿の件数。投稿の UPDATE は行ごとにトリガー (表示・Home・通知・
/// 投稿者の索引など) が動くので、ロックを持つ時間が数秒に収まる件数にする
const MOVE_BATCH: i64 = 1000;

/// 付け替えの前に取るもの (`move_content` と `move_messages_batch` で共通)。App へのイベントを止め、
/// 両者の users 行、ゲストでなければメンバー単位のロックとチャンネルの行を、ロックの順で取る。
/// `to` がゲストかどうかを返す (ゲストなら参加チャンネルは移さない)
async fn prepare_move(
    tx: &mut toasty::Transaction<'_>,
    from: &str,
    to: &str,
) -> Result<bool, AppError> {
    // 付け替えで App へイベントを大量配送しない
    one(
        tx,
        "SELECT json_build_object('ok',set_config('zoo.suppress_app_events','on',true))::text",
        &[],
    )
    .await?;
    // Keep the guest-kind decision stable through the membership migration below.
    // Membership inserts and guest_kind transitions use this same users-row lock.
    // Reconcile and link can race with ZIP import / E2EE conversion. Those paths
    // take every users row in ID order, so lock both sides in that same order
    // before membership locks or channel rows are acquired below.
    crate::routes::e2ee_channels::lock_membership_users(tx, &[from, to]).await?;
    // ゲストの参加チャンネルは管理者が決めるため、プレースホルダの参加チャンネルは移さない
    // (single のゲストは 2 つ目のチャンネルに入れず、連携全体が失敗するのも避ける)。
    // is_guest は無効化済み (deactivated) でも立つため、ゲストの種別で判定する
    let guest = one(
        tx,
        "SELECT json_build_object('guest',EXISTS(SELECT 1 FROM users WHERE id=$1 \
         AND guest_kind IN ('single','multi')))::text",
        &[to],
    )
    .await?["guest"]
        == true;
    if !guest {
        // ロックの順 (docs/e2ee.md の「membership_epoch と送信の順序」) を守るため、投稿の付け替え (トリガーが
        // チャンネルの行を読む) より前に、メンバー単位のロック、チャンネルの行の順で取る (`lock_moves`)。
        // `reconcile_team` のように何人分も続けて移すときは、呼び出し元が全員分を先にまとめて取っておく。
        // ここでの取り直しは、同じトランザクションが持つロックなので待たない。
        lock_moves(tx, &[(from, to)]).await?;
    }
    Ok(guest)
}

/// プレースホルダ `from` の投稿を、最大 `MOVE_BATCH` 件だけ `to` へ移し、移した件数を返す。
/// `move_content` と同じロックを同じ順で取る (全体の付け替えのロック → users 行 → メンバー単位 → チャンネルの行)。
/// `messages_user_id_id` で `from` の行だけに絞り、1 回に最大 `MOVE_BATCH` 件を移す（索引上の候補は `from` の投稿数に比例し得るが、ほかのユーザーの履歴は読まない）
async fn move_messages_batch(
    tx: &mut toasty::Transaction<'_>,
    from: &str,
    to: &str,
) -> Result<i64, AppError> {
    if from == to {
        return Ok(0);
    }
    lock_links(tx).await?;
    prepare_move(tx, from, to).await?;
    let moved = one(
        tx,
        "WITH moved AS (UPDATE messages SET user_id=$2 WHERE id IN \
         (SELECT id FROM messages WHERE user_id=$1 LIMIT $3::bigint FOR UPDATE) RETURNING 1) \
         SELECT json_build_object('moved',count(*))::text FROM moved",
        &[from, to, &MOVE_BATCH.to_string()],
    )
    .await?;
    Ok(moved["moved"].as_i64().unwrap_or_default())
}

/// 連携済みの Slack ユーザーの (プレースホルダ, 本人) の組
async fn linked_pairs(
    tx: &mut toasty::Transaction<'_>,
    team: &str,
) -> Result<Vec<(String, String)>, AppError> {
    let linked = query(
        tx,
        "SELECT json_build_object('slack_user_id',slack_user_id,'user_id',user_id)::text \
         FROM slack_users WHERE team_id=$1 AND linked",
        &[team],
    )
    .await?;
    Ok(linked
        .iter()
        .map(|row| {
            let slack_user = row["slack_user_id"].as_str().unwrap_or_default();
            let user = row["user_id"].as_str().unwrap_or_default();
            (super::user_id(team, slack_user), user.to_string())
        })
        .collect())
}

/// 連携済みの人のプレースホルダに残った分を本人へ移す。投稿は `MOVE_BATCH` 件ずつ別のトランザクションで移し
/// (数万件を 1 つのトランザクションで移すと、全体の付け替えのロックとチャンネルの行を数分持ち続ける)、
/// 最後にリアクション・参加チャンネル・添付とメンションを [`reconcile_team`] でまとめて移す。
/// 途中で失敗しても、移した分は本人のもので、残りは次の呼び出しが続きから移す
pub async fn drain_team(db: &mut toasty::Db, team: &str) -> Result<(), AppError> {
    let pairs = {
        let mut tx = db.transaction().await?;
        let pairs = linked_pairs(&mut tx, team).await?;
        tx.commit().await?;
        pairs
    };
    for (from, to) in &pairs {
        loop {
            let mut tx = db.transaction().await?;
            let moved = move_messages_batch(&mut tx, from, to).await?;
            tx.commit().await?;
            if moved < MOVE_BATCH {
                break;
            }
        }
    }
    // 最後の付け替えは、上で投稿を移した人だけにする。途中で連携した人は、その人の待ち行列の行
    // (`run_moves`) が投稿を小分けに移すので、ここで 1 つのトランザクションにまとめて移さない
    let mut tx = db.transaction().await?;
    lock_links(&mut tx).await?;
    reconcile_pairs(&mut tx, team, &pairs).await?;
    tx.commit().await?;
    Ok(())
}

/// 付け替えの待ち行列から、1 回に取り出す行の貸し出し期間。各回の投稿の移動で延ばす。
/// 落ちたワーカーの行は、これが切れたら別のワーカーが続きから移す
const MOVE_LEASE_SECS: i64 = 600;
/// `run_moves` が 1 回の呼び出しで付け替えに使う時間。同期と同じループで動くので、長い付け替えが
/// 同期を止めないよう、ここで区切って次の周回で続きから移す
const MOVE_BUDGET: std::time::Duration = std::time::Duration::from_secs(10);

/// 連携の付け替えの待ち行列 (`slack_link_moves`) を処理する。同期のワーカーの周回 (2 秒ごと) から呼ぶ。
/// 期限の来た行がなくなるか、`MOVE_BUDGET` を使い切ったら戻る。行は連携と同じトランザクションで入るので、
/// 同期 (本人のトークンで履歴を読めるか) によらず、移し終えるまで残る
pub async fn run_moves(db: &mut toasty::Db) -> Result<(), AppError> {
    let started = std::time::Instant::now();
    while started.elapsed() < MOVE_BUDGET {
        let claimed = {
            let mut tx = db.transaction().await?;
            let row = query(
                &mut tx,
                "UPDATE slack_link_moves SET lease_until=now()+make_interval(secs=>$1::integer),\
                 attempts=attempts+1,updated_at=now() \
                 WHERE (team_id,slack_user_id)=(SELECT team_id,slack_user_id FROM slack_link_moves \
                   WHERE available_at<=now() AND (lease_until IS NULL OR lease_until<now()) \
                   ORDER BY available_at LIMIT 1 FOR UPDATE SKIP LOCKED) \
                 RETURNING json_build_object('team',team_id,'slack_user',slack_user_id,'user',user_id)::text",
                &[&MOVE_LEASE_SECS.to_string()],
            )
            .await?
            .into_iter()
            .next();
            tx.commit().await?;
            row
        };
        let Some(row) = claimed else {
            return Ok(());
        };
        let (team, slack_user, user) = (
            row["team"].as_str().unwrap_or_default(),
            row["slack_user"].as_str().unwrap_or_default(),
            row["user"].as_str().unwrap_or_default(),
        );
        match drain_link(db, team, slack_user, user, started).await {
            Ok(_) => {}
            Err(e) => {
                tracing::warn!(error = %e, team, slack_user, "Failed to move a linked Slack user's content");
                // 失敗した行は、回数に応じて待ってから (最大 10 分) やり直す
                let mut tx = db.transaction().await?;
                exec(
                    &mut tx,
                    "UPDATE slack_link_moves SET lease_until=NULL,last_error=$4,\
                     available_at=now()+make_interval(mins=>LEAST(attempts,10)),updated_at=now() \
                     WHERE team_id=$1 AND slack_user_id=$2 AND user_id=$3",
                    &[team, slack_user, user, &e.to_string()],
                )
                .await?;
                tx.commit().await?;
            }
        }
    }
    Ok(())
}

/// 待ち行列の 1 行 (連携した 1 人) の付け替え。投稿を `MOVE_BATCH` 件ずつ別のトランザクションで移し、
/// 最後に残り (リアクション・参加チャンネル・添付・Home) とメンションを移して行を消す。
/// `started` から `MOVE_BUDGET` を過ぎたら、行を次の周回へ返して戻る。終わったら true
async fn drain_link(
    db: &mut toasty::Db,
    team: &str,
    slack_user: &str,
    user: &str,
    started: std::time::Instant,
) -> Result<bool, AppError> {
    let placeholder = super::user_id(team, slack_user);
    loop {
        let mut tx = db.transaction().await?;
        lock_links(&mut tx).await?;
        // 対応が別の人へ変わった (解除して別の人が連携し直した) 行は捨てる。新しい連携は自分の行を入れる
        if !still_linked(&mut tx, team, slack_user, user).await? {
            exec(
                &mut tx,
                "DELETE FROM slack_link_moves WHERE team_id=$1 AND slack_user_id=$2 AND user_id=$3",
                &[team, slack_user, user],
            )
            .await?;
            tx.commit().await?;
            return Ok(true);
        }
        let moved = move_messages_batch(&mut tx, &placeholder, user).await?;
        exec(
            &mut tx,
            // 投稿を移せたときだけ失敗の回数を戻す。最後の付け替え (下) が失敗し続けるときに、
            // 0 件のこの回で戻すと、やり直しの待ちが伸びずに同じ行をすぐ取り直す
            "UPDATE slack_link_moves SET lease_until=now()+make_interval(secs=>$4::integer),\
             attempts=CASE WHEN $5::bigint>0 THEN 0 ELSE attempts END,\
             last_error=CASE WHEN $5::bigint>0 THEN NULL ELSE last_error END,updated_at=now() \
             WHERE team_id=$1 AND slack_user_id=$2 AND user_id=$3",
            &[
                team,
                slack_user,
                user,
                &MOVE_LEASE_SECS.to_string(),
                &moved.to_string(),
            ],
        )
        .await?;
        tx.commit().await?;
        if moved < MOVE_BATCH {
            break;
        }
        if started.elapsed() >= MOVE_BUDGET {
            let mut tx = db.transaction().await?;
            exec(
                &mut tx,
                "UPDATE slack_link_moves SET lease_until=NULL,available_at=now(),updated_at=now() \
                 WHERE team_id=$1 AND slack_user_id=$2 AND user_id=$3",
                &[team, slack_user, user],
            )
            .await?;
            tx.commit().await?;
            return Ok(false);
        }
    }
    let mut tx = db.transaction().await?;
    lock_links(&mut tx).await?;
    if still_linked(&mut tx, team, slack_user, user).await? {
        reconcile_pairs(&mut tx, team, &[(placeholder, user.to_string())]).await?;
    }
    // 既読の位置 (`move_content`) が連携の日時を読むので、行は付け替えの後で消す
    exec(
        &mut tx,
        "DELETE FROM slack_link_moves WHERE team_id=$1 AND slack_user_id=$2 AND user_id=$3",
        &[team, slack_user, user],
    )
    .await?;
    tx.commit().await?;
    Ok(true)
}

/// Slack ユーザーの対応が、まだ `user` へ向いた連携か
async fn still_linked(
    tx: &mut toasty::Transaction<'_>,
    team: &str,
    slack_user: &str,
    user: &str,
) -> Result<bool, AppError> {
    Ok(!query(
        tx,
        "SELECT json_build_object('ok',true)::text FROM slack_users \
         WHERE team_id=$1 AND slack_user_id=$2 AND user_id=$3 AND linked",
        &[team, slack_user, user],
    )
    .await?
    .is_empty())
}

/// 取り込んだ本文の `@プレースホルダ` を、本人のユーザー名に書き換える。
/// 取り込みでは `<@U…>` をその時点のユーザー名で本文に保存するため、連携前に取り込んだ過去ログは
/// プレースホルダを指したままになる。`pairs` は (プレースホルダ, 本人) の組で、チームの取り込み先で
/// 書き換えるプレースホルダへのメンションを含む投稿だけをまとめて 1 回でロックして読み、対応表で
/// 置き換える (連携した人ごとに履歴を走査しない)。
async fn rewrite_mentions(
    tx: &mut toasty::Transaction<'_>,
    team: &str,
    pairs: &[(String, String)],
) -> Result<(), AppError> {
    if pairs.is_empty() {
        return Ok(());
    }
    let pairs = serde_json::to_string(
        &pairs
            .iter()
            .map(|(from, to)| json!({"f": from, "t": to}))
            .collect::<Vec<_>>(),
    )
    .map_err(|e| AppError::Internal(e.into()))?;
    let map: HashMap<String, String> = query(
        tx,
        "SELECT json_build_object('from',p.user_name,'to',u.user_name)::text \
         FROM json_to_recordset($1::json) AS x(f text,t text) \
         JOIN users p ON p.id=x.f JOIN users u ON u.id=x.t WHERE p.user_name<>u.user_name",
        &[&pairs],
    )
    .await?
    .into_iter()
    .filter_map(|row| {
        Some((
            row["from"].as_str()?.to_string(),
            row["to"].as_str()?.to_string(),
        ))
    })
    .collect();
    if map.is_empty() {
        return Ok(());
    }
    // 書き換える名前に末尾の `.` を足した名前のユーザー (`slack-bob.` など)。そのメンションは別人なので、
    // 末尾の `.` を句読点とみなして書き換えない (通知のメンション判定と同じく、完全一致を先に見る)
    let keys = serde_json::to_string(&map.keys().collect::<Vec<_>>())
        .map_err(|e| AppError::Internal(e.into()))?;
    let taken = query(
        tx,
        "SELECT json_build_object('name',user_name)::text FROM users \
         WHERE user_name<>rtrim(user_name,'.') \
         AND rtrim(user_name,'.') IN (SELECT jsonb_array_elements_text($1::jsonb))",
        &[&keys],
    )
    .await?
    .into_iter()
    .filter_map(|row| row["name"].as_str().map(str::to_string))
    .collect();
    // 置き換え後の名前に末尾の `.` を足した名前のユーザー (`bob` に対する `bob.`)。`@slack-bob.` を `@bob.` に
    // 書き換えると、句読点の `.` が名前の一部に見え、通知が `bob.` へ向かうので、句読点が続くときは書き換えない
    let values = serde_json::to_string(&map.values().collect::<Vec<_>>())
        .map_err(|e| AppError::Internal(e.into()))?;
    let dotted = query(
        tx,
        "SELECT json_build_object('name',rtrim(user_name,'.'))::text FROM users \
         WHERE user_name<>rtrim(user_name,'.') \
         AND rtrim(user_name,'.') IN (SELECT jsonb_array_elements_text($1::jsonb))",
        &[&values],
    )
    .await?
    .into_iter()
    .filter_map(|row| row["name"].as_str().map(str::to_string))
    .collect();
    let names = MentionNames { map, taken, dotted };
    // プレースホルダの名前は slack- で始まるので、まずそれで絞る (安い前段の判定)
    let needle = if names.map.keys().all(|name| name.starts_with("slack-")) {
        "@slack-"
    } else {
        "@"
    };
    // 書き換える名前へのメンションを含む投稿だけをロックして読む。`@slack-` だけで絞ると、
    // 未連携の人へのメンションを含む投稿までチーム全体でロックし、長いトランザクションになる
    let targets = keys;
    // 並行して本文を編集した人の変更を上書きしないよう、読む行をロックしてから書き換える。
    // 暗号化に切り替えたチャンネル (#367) の取り込み済みの投稿は、本文を変えない (DB のトリガーも拒否する)。
    // チャンネルの行を FOR KEY SHARE でロックするので、切り替えの途中なら待ち、切り替わった行は条件を
    // 読み直して外れる
    let rows = query(
        tx,
        "SELECT json_build_object('id',m.id,'content',m.content,'card',m.card,'components',m.components)::text FROM messages m \
         JOIN channels c ON c.id=m.channel_id \
         WHERE m.channel_id IN (SELECT channel_id FROM slack_channels WHERE team_id=$1) \
         AND NOT c.encrypted \
         AND (strpos(m.content,$2)>0 OR strpos(COALESCE(m.components,''),$2)>0) \
         AND EXISTS(SELECT 1 FROM json_array_elements_text($3::json) AS n(name) \
         WHERE strpos(m.content,'@'||n.name)>0 OR strpos(COALESCE(m.components,''),'@'||n.name)>0) \
         FOR UPDATE OF m FOR KEY SHARE OF c",
        &[team, needle, &targets],
    )
    .await?;
    for row in rows {
        let (Some(id), Some(content)) = (row["id"].as_str(), row["content"].as_str()) else {
            continue;
        };
        let rewritten = replace_mentions(content, &names);
        // 書き換えると本文の上限を超える投稿は、切り詰めずにそのまま残す (Home への同期の CHECK にも掛かるため)
        if rewritten
            .as_ref()
            .is_some_and(|r| r.chars().count() > crate::validation::MAX_MESSAGE_CONTENT_LENGTH)
        {
            continue;
        }
        // 部品の中の文字 (blocks・attachments から作ったものも含む) のメンションも書き換える
        let components = row["components"]
            .as_str()
            .and_then(|c| rewrite_components(c, &names))
            .unwrap_or_default();
        // 部品に移す前の行 (`card` だけがある) は、カードを書き換える (マイグレーション B まで)
        let card = row["card"]
            .as_str()
            .and_then(|card| rewrite_text_card(card, &names))
            .unwrap_or_default();
        if rewritten.is_none() && components.is_empty() && card.is_empty() {
            continue;
        }
        // 書き換えた本文は空にならないので、空文字は「変えない」の意味に使う
        exec(
            tx,
            "UPDATE messages SET content=COALESCE(NULLIF($2,''),content),components=COALESCE(NULLIF($3,''),components),card=COALESCE(NULLIF($4,''),card) WHERE id=$1",
            &[id, rewritten.as_deref().unwrap_or_default(), &components, &card],
        )
        .await?;
    }
    Ok(())
}

/// 部品の中の文字 (text_display。container・section などの子も含む) のメンションを書き換える。
/// 本文の複製・blocks・attachments のどれから作った部品でも、表示される文字なので書き換える
/// (Slack の再確認は、連携後の名前で作り直した部品と比べるので、同じ結果になる)。書き換えたときだけ JSON を返す。
fn rewrite_components(stored: &str, names: &MentionNames) -> Option<String> {
    fn walk(v: &mut serde_json::Value, names: &MentionNames, changed: &mut bool) {
        match v {
            serde_json::Value::Array(items) => {
                items.iter_mut().for_each(|i| walk(i, names, changed))
            }
            serde_json::Value::Object(map) => {
                if map.get("type").and_then(|t| t.as_u64()) == Some(10)
                    && let Some(text) = map.get("content").and_then(|c| c.as_str())
                    && let Some(rewritten) = replace_mentions(text, names)
                {
                    map.insert("content".into(), rewritten.into());
                    *changed = true;
                }
                map.values_mut().for_each(|v| walk(v, names, changed));
            }
            _ => {}
        }
    }
    let mut value: serde_json::Value = serde_json::from_str(stored).ok()?;
    let mut changed = false;
    walk(&mut value, names, &mut changed);
    if !changed {
        return None;
    }
    // 保存と同じ形 (キーの順・省略) にそろえる
    Some(crate::components::Document::parse(&value.to_string())?.to_json())
}

/// 部品に移す前に取り込んだ投稿 (`messages.card`) の、本文を入れたカードの見出し
const IMPORTED_TEXT_CARD_TITLE: &str = "Slack";

/// カードの説明文の上限 (`MessageCard::encode` と同じ)
const MAX_CARD_DESCRIPTION: usize = 4000;

/// 本文とカードの両方がある投稿は、取り込みで本文を見出し「Slack」のカードとして先頭にも保存している
/// (説明は MFM でなく、リンクを「ラベル (URL)」にした文字列)。カードのある投稿は本文を表示しないので、
/// そのカードの説明のメンションも書き換える。書き換えたときだけ JSON を返す (添付から作ったカードには触れない)。
/// 書き換えると説明の上限を超えるときは、取り込みと同じく上限で切る (本文と同じ書き換えをカードにも反映する)。
fn rewrite_text_card(card: &str, names: &MentionNames) -> Option<String> {
    let mut value: serde_json::Value = serde_json::from_str(card).ok()?;
    let first = match value.get_mut("cards") {
        Some(cards) => cards.get_mut(0)?,
        None => &mut value,
    };
    if first["title"] != IMPORTED_TEXT_CARD_TITLE {
        return None;
    }
    let rewritten = replace_mentions(first["description"].as_str()?, names)?;
    first["description"] = rewritten
        .chars()
        .take(MAX_CARD_DESCRIPTION)
        .collect::<String>()
        .into();
    Some(value.to_string())
}

/// 書き換えるプレースホルダの名前 → 本人の名前の対応表
struct MentionNames {
    map: HashMap<String, String>,
    /// 書き換える名前に末尾の `.` を足した、別のユーザーの名前
    taken: HashSet<String>,
    /// 置き換え後の名前のうち、末尾の `.` を足した名前のユーザーがいるもの
    dotted: HashSet<String>,
}

impl MentionNames {
    /// `@` に続くトークンのうち書き換える部分の長さと、置き換える名前。
    /// 通知のメンション判定と同じく、トークン全体での一致を先に見て、一致しなければ末尾の `.` を除いて照合する
    fn lookup(&self, token: &str) -> Option<(usize, &str)> {
        if let Some(to) = self.map.get(token) {
            return Some((token.len(), to));
        }
        if self.taken.contains(token) {
            return None;
        }
        let trimmed = token.trim_end_matches('.');
        self.map
            .get(trimmed)
            // 句読点の `.` が続く書き換えで、置き換え後の名前に `.` を足した名前のユーザーがいると、通知がそちらへ向かう
            .filter(|to| !self.dotted.contains(to.as_str()))
            .map(|to| (trimmed.len(), to.as_str()))
    }
}

/// `content` の `@name` のうち `names` にあるものを置き換える。変わらなければ `None`。
/// `notifications::extract_mentions` と同じく、名前は英数字と `.`・`-`・`_` で、末尾の `.` は句読点とみなす。
/// `@` の直前は `notifications::is_mention_boundary` と同じ区切りを求める (メールアドレスや URL の途中は対象外)。
fn replace_mentions(content: &str, names: &MentionNames) -> Option<String> {
    let is_name = |c: char| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_');
    let chars: Vec<char> = content.chars().collect();
    let mut out = String::with_capacity(content.len());
    let mut changed = false;
    let mut i = 0;
    while i < chars.len() {
        // 通知のメンション判定と同じ区切り (行頭・空白・開き括弧など) のときだけ。URL の途中の @name は書き換えない
        let boundary = i == 0 || crate::notifications::is_mention_boundary(chars[i - 1]);
        if chars[i] == '@' && boundary {
            let mut end = i + 1;
            while end < chars.len() && is_name(chars[end]) {
                end += 1;
            }
            let token: String = chars[i + 1..end].iter().collect();
            // 置き換え後の名前が `.` で終わり、元の句読点の `.` が続くと、`@alice..` のように通知の判定が
            // 一意に解決できなくなる (末尾の `.` をすべて句読点とみなして別のユーザーになる)。その場合は書き換えない
            if let Some((len, replacement)) = names
                .lookup(&token)
                .filter(|(len, to)| !(to.ends_with('.') && *len < token.len()))
            {
                out.push('@');
                out.push_str(replacement);
                out.push_str(&token[len..]);
                changed = true;
                i = end;
                continue;
            }
        }
        out.push(chars[i]);
        i += 1;
    }
    changed.then_some(out)
}

/// Slack の付け替え (連携の [`reassign`] と [`reconcile_team`]) を直列にする。付け替えは自分の
/// プレースホルダの投稿を UPDATE でロックしてから、取り込み先で書き換えるメンションを含む投稿を
/// まとめてロックするため、重なると互いの投稿を待ってデッドロックする。既存のチャンネルを取り込み先に
/// 選べば、別のワークスペースも同じ Zoo チャンネルに取り込めるので、ワークスペースごとではなく全体で
/// 1 つのロックにする (付け替えは連携時と取り込みの最後にしか走らないので、待ちは問題にならない)。
/// 行ロックを取る前に呼ぶ。
pub(super) async fn lock_links(tx: &mut toasty::Transaction<'_>) -> Result<(), AppError> {
    one(
        tx,
        "SELECT json_build_object('locked',pg_advisory_xact_lock(hashtextextended('slack-link',0)) IS NULL)::text",
        &[],
    )
    .await?;
    Ok(())
}

/// ZIP 取り込みで作ったプレースホルダの投稿・リアクション・参加チャンネルを本人へ移す。
/// プレースホルダがまだなければ、後の取り込みが最初から本人の投稿になるよう対応だけ作る。
///
/// 取り込みの途中で連携した場合、ワーカーがキャッシュしたプレースホルダへ書き込みが続くことがある。
/// そのためプレースホルダは決定的 ID (`slack::user_id`) で特定し、再連携や取り込み完了時の
/// [`reconcile_team`] でも残りを回収できるようにしている。
/// 投稿の多い人は 1 つのトランザクションで移すと長くかかるので、連携の API は [`map_link`] だけを呼び、
/// 移すのはワーカーの [`drain_team`] に任せる
pub async fn reassign(
    tx: &mut toasty::Transaction<'_>,
    team: &str,
    slack_user: &str,
    slack_user_name: &str,
    user: &str,
) -> Result<(), AppError> {
    map_link(tx, team, slack_user, slack_user_name, user).await?;
    let placeholder = super::user_id(team, slack_user);
    move_content(tx, &placeholder, user).await?;
    rewrite_mentions(tx, team, &[(placeholder, user.to_string())]).await
}

/// Slack ユーザーの対応を本人へ向け、連携済みにする (投稿などは移さない)。`updated_at` が変わるので、
/// 同期の終わり (`sync::finish`) が連携を見つけて [`drain_team`] で移す
pub async fn map_link(
    tx: &mut toasty::Transaction<'_>,
    team: &str,
    slack_user: &str,
    slack_user_name: &str,
    user: &str,
) -> Result<(), AppError> {
    lock_links(tx).await?;
    let select = "SELECT json_build_object('user_id',user_id,'linked',linked)::text FROM slack_users \
         WHERE team_id=$1 AND slack_user_id=$2 FOR UPDATE";
    let mut mapping = query(tx, select, &[team, slack_user])
        .await?
        .into_iter()
        .next();
    if mapping.is_none() {
        // 取り込みのワーカーが同じ Slack ユーザーのプレースホルダの対応をまだコミットしていないと、上の SELECT は
        // 行を見つけられず、そのまま INSERT すると一意制約で失敗して連携全体が巻き戻る。衝突したら、相手がコミット
        // した後の行をロックして読み直し、既存の対応として扱う
        let inserted = query(
            tx,
            "INSERT INTO slack_users(team_id,slack_user_id,user_id,linked,name) VALUES($1,$2,$3,true,$4) \
             ON CONFLICT (team_id,slack_user_id) DO NOTHING RETURNING json_build_object('ok',true)::text",
            &[team, slack_user, user, slack_user_name],
        )
        .await?;
        if inserted.is_empty() {
            mapping = query(tx, select, &[team, slack_user])
                .await?
                .into_iter()
                .next();
        }
    }
    match mapping {
        None => {}
        Some(m) if m["linked"] == true && m["user_id"] != user => {
            return Err(AppError::Conflict("already_linked".into()));
        }
        Some(_) => {
            exec(
                tx,
                "UPDATE slack_users SET user_id=$3,linked=true,updated_at=now() WHERE team_id=$1 AND slack_user_id=$2",
                &[team, slack_user, user],
            )
            .await?;
        }
    }
    Ok(())
}

/// 連携済みの Slack ユーザーについて、プレースホルダに残った分を本人へ移す。
/// 取り込みと添付取得の最後に呼び、取り込み中に連携した人の書き込みも回収する。
pub async fn reconcile_team(tx: &mut toasty::Transaction<'_>, team: &str) -> Result<(), AppError> {
    lock_links(tx).await?;
    let pairs = linked_pairs(tx, team).await?;
    reconcile_pairs(tx, team, &pairs).await
}

/// `pairs` (プレースホルダ, 本人) の残りを移す。呼び出し側が `lock_links` を取っておく
async fn reconcile_pairs(
    tx: &mut toasty::Transaction<'_>,
    team: &str,
    pairs: &[(String, String)],
) -> Result<(), AppError> {
    // 全員分のメンバー単位のロックとチャンネルの行を、付け替えの前にまとめて取る (`lock_moves`)。
    // lock_moves は lock_members 経由で全対象の users 行を ID 順に先にロックするため、
    // ここでの個別のユーザー行ロックは不要。
    let refs: Vec<(&str, &str)> = pairs
        .iter()
        .map(|(from, to)| (from.as_str(), to.as_str()))
        .collect();
    lock_moves(tx, &refs).await?;
    for (placeholder, user) in pairs {
        move_content(tx, placeholder, user).await?;
    }
    rewrite_mentions(tx, team, pairs).await
}

async fn unlink(State(s): State<AppState>, user: AuthUser) -> Result<Json<Value>, AppError> {
    let mut db = s.db.clone();
    let mut tx = db.transaction().await?;
    // complete と同じく、アカウントのロック → 自分の連携の行の順に取る (逆順だとデッドロックする)
    let account = query(
        &mut tx,
        "SELECT json_build_object('team',team_id,'slack_user',slack_user_id)::text FROM slack_user_links WHERE user_id=$1",
        &[&user.id],
    )
    .await?
    .into_iter()
    .next();
    let mut link = None;
    if let Some(account) = account {
        let (team, slack_user) = (
            account["team"].as_str().unwrap_or_default(),
            account["slack_user"].as_str().unwrap_or_default(),
        );
        // 設定を外している間は失効できないので、設定を戻すまで連携 (トークン) を残す
        let key = key(&s)?;
        lock_account(&mut tx, team, slack_user).await?;
        // 待つ間に解除・連携し直された場合は、いまの状態を返す
        link = query(
            &mut tx,
            "SELECT json_build_object('token',access_token_enc,'team_id',team_id,'slack_user_id',slack_user_id)::text \
             FROM slack_user_links WHERE user_id=$1 AND team_id=$2 AND slack_user_id=$3 FOR UPDATE",
            &[&user.id, team, slack_user],
        )
        .await?
        .into_iter()
        .next()
        .map(|link| (key, link));
    }
    if let Some((key, link)) = link {
        // 失効を確かめてから削除する。失敗したらトークンを残し、もう一度解除して再試行できるようにする。
        match decrypt(&key, link["token"].as_str().unwrap_or_default()) {
            Ok(token) => revoke(&s, &token).await?,
            // 鍵を変えて復号できないトークンは Zoo からは失効できない。解除は進め、
            // Slack 側で失効させてもらう (docs/slack-import.md「鍵を変えるとき」)
            Err(_) => tracing::error!(
                user_id = %user.id,
                team_id = link["team_id"].as_str().unwrap_or_default(),
                slack_user_id = link["slack_user_id"].as_str().unwrap_or_default(),
                "Deleting a Slack token that cannot be decrypted; it stays valid until revoked on Slack"
            ),
        }
        exec(
            &mut tx,
            "DELETE FROM slack_user_links WHERE user_id=$1",
            &[&user.id],
        )
        .await?;
    }
    let state = link_state(&mut tx, &s, &user.id).await?;
    tx.commit().await?;
    // 付け替えた投稿と slack_users の対応はそのまま残す (同じ人が再連携できる)
    Ok(Json(state))
}

/// ワークスペースで作る Slack アプリの App Manifest
async fn manifest(State(s): State<AppState>, user: AuthUser) -> Result<Json<Value>, AppError> {
    let mut db = s.db.clone();
    let mut tx = db.transaction().await?;
    if !is_workspace_admin(&mut tx, &user.id, s.config.dev_auth_enabled).await? {
        return Err(AppError::Forbidden(
            "Only workspace admins can view the manifest".into(),
        ));
    }
    tx.commit().await?;
    Ok(Json(json!({
        "configured": s.config.slack.oauth_enabled(),
        "manifest": manifest_json(
            s.config.slack.oauth_redirect_url.as_deref(),
            s.config.slack.signing_secret.is_some(),
        ),
    })))
}

/// ユーザーの Events API の購読 (`user_events`)。ユーザートークンで履歴を読む差分同期と同じ権限
/// (`channels:history`・`groups:history`) で、連携したユーザーが参加しているチャンネルの投稿が届く。
/// 新しいスコープは要らないので、連携済みのユーザーが連携し直す必要はない。
/// 編集・削除は `message.channels` / `message.groups` の subtype (`message_changed`・`message_deleted`) で届き、
/// リアクションの追加・削除は `reactions:read` で届く (どれも、すでに求めているスコープ)。
/// DM・グループ DM (`message.im`・`message.mpim`) は、取り込み自体が未対応なので購読しない
pub const USER_EVENTS: &[&str] = &[
    "message.channels",
    "message.groups",
    "reaction_added",
    "reaction_removed",
];

/// Events API の受信先 (バックエンドの `/api/slack/events`)。リダイレクト URL と同じ公開 URL を使う
fn events_request_url(redirect: Option<&str>) -> String {
    redirect
        .and_then(|r| reqwest::Url::parse(r).ok())
        .map(|mut url| {
            url.set_path("/api/slack/events");
            url.set_query(None);
            url.set_fragment(None);
            url.to_string()
        })
        .unwrap_or_else(|| "https://<zoo-backend>/api/slack/events".into())
}

fn manifest_json(redirect: Option<&str>, events: bool) -> Value {
    let redirect = redirect
        .map(str::to_string)
        .unwrap_or_else(|| "https://<zoo-backend>/api/slack/oauth/callback".into());
    let mut settings = json!({
        "org_deploy_enabled": false,
        "socket_mode_enabled": false,
        "token_rotation_enabled": false,
    });
    // 受信口は `SLACK_SIGNING_SECRET` があるときだけ有効。ないうちは、検証できない request URL を manifest に入れない
    if events {
        settings["event_subscriptions"] = json!({
            "request_url": events_request_url(Some(&redirect)),
            "user_events": USER_EVENTS,
        });
    }
    json!({
        "display_information": {
            "name": "Zoo",
            "description": "Zoo と Slack を連携します",
        },
        "features": {
            "bot_user": { "display_name": "Zoo", "always_online": false },
        },
        "oauth_config": {
            "redirect_urls": [redirect],
            "scopes": { "user": USER_SCOPES, "bot": BOT_SCOPES },
        },
        "settings": settings,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn names(pairs: &[(&str, &str)], taken: &[&str]) -> MentionNames {
        MentionNames {
            map: pairs
                .iter()
                .map(|(f, t)| (f.to_string(), t.to_string()))
                .collect(),
            taken: taken.iter().map(|n| n.to_string()).collect(),
            dotted: HashSet::new(),
        }
    }

    #[test]
    fn replace_mentions_matches_the_whole_name_first() {
        // `slack-bob.` という別のユーザーがいれば、末尾の `.` を句読点とみなして slack-bob に書き換えない
        let only_bob = names(&[("slack-bob", "bob")], &["slack-bob."]);
        assert_eq!(replace_mentions("@slack-bob. hi", &only_bob), None);
        assert_eq!(
            replace_mentions("@slack-bob hi", &only_bob).as_deref(),
            Some("@bob hi")
        );
        // そのユーザーがいなければ、従来どおり末尾の `.` は句読点
        let plain = names(&[("slack-bob", "bob")], &[]);
        assert_eq!(
            replace_mentions("@slack-bob. hi", &plain).as_deref(),
            Some("@bob. hi")
        );
        // 両方を書き換えるときは、それぞれの本人へ
        let both = names(&[("slack-bob", "bob"), ("slack-bob.", "carol")], &[]);
        assert_eq!(
            replace_mentions("@slack-bob. @slack-bob", &both).as_deref(),
            Some("@carol @bob")
        );
    }

    #[test]
    fn replace_mentions_skips_when_the_dotted_name_is_another_user() {
        // `bob.` というユーザーがいると、`@slack-bob.` → `@bob.` は別のユーザーへのメンションに見える
        let mut with_dotted = names(&[("slack-bob", "bob")], &[]);
        with_dotted.dotted.insert("bob".to_string());
        assert_eq!(replace_mentions("hi @slack-bob. ok", &with_dotted), None);
        // 句読点が続かなければ書き換える
        assert_eq!(
            replace_mentions("hi @slack-bob ok", &with_dotted).as_deref(),
            Some("hi @bob ok")
        );
        // そのユーザーがいなければ、従来どおり句読点として扱う
        let plain = names(&[("slack-bob", "bob")], &[]);
        assert_eq!(
            replace_mentions("hi @slack-bob. ok", &plain).as_deref(),
            Some("hi @bob. ok")
        );
    }

    #[test]
    fn replace_mentions_leaves_ambiguous_trailing_dots() {
        // 置き換え後の名前が `.` で終わり、句読点の `.` が続くときは、通知が別のユーザーへ向かうので書き換えない
        let dotted = names(&[("slack-alice", "alice.")], &[]);
        assert_eq!(replace_mentions("hi @slack-alice. ok", &dotted), None);
        assert_eq!(
            replace_mentions("hi @slack-alice ok", &dotted).as_deref(),
            Some("hi @alice. ok")
        );
    }

    #[test]
    fn replace_mentions_follows_mention_boundaries() {
        let names = names(&[("slack-a.b", "alice")], &[]);
        assert_eq!(
            replace_mentions("@slack-a.b hi (@slack-a.b), @slack-a.b. ok", &names).as_deref(),
            Some("@alice hi (@alice), @alice. ok")
        );
        // 名前の続き・メールアドレス・別の人は書き換えない
        assert_eq!(
            replace_mentions(
                "@slack-a.bc @slack-a.b.c mail@slack-a.b @@slack-a.b",
                &names
            ),
            None
        );
        // URL や Markdown リンクの移動先の @name も書き換えない
        assert_eq!(
            replace_mentions(
                "https://www.npmjs.com/package/@slack-a.b/tool [x](https://e.x/@slack-a.b)",
                &names
            ),
            None
        );
    }

    #[test]
    fn manifest_scopes_cover_the_sync_and_bridge_features() {
        // #292 の `conversations.history` / `replies` は、会話の種類ごとの履歴スコープが要る
        for scope in [
            "channels:history",
            "groups:history",
            "im:history",
            "mpim:history",
            "channels:read",
            "groups:read",
            "im:read",
            "mpim:read",
            "reactions:read",
            "reactions:write",
            "chat:write",
            "users:read",
            "files:read",
        ] {
            assert!(USER_SCOPES.contains(&scope), "missing user scope {scope}");
        }
        // #294 の未連携ユーザーの代理投稿
        for scope in [
            "files:read",
            "chat:write",
            "chat:write.customize",
            "chat:write.public",
        ] {
            assert!(BOT_SCOPES.contains(&scope), "missing bot scope {scope}");
        }
        let manifest = manifest_json(None, false);
        let bot_scopes = manifest["oauth_config"]["scopes"]["bot"]
            .as_array()
            .unwrap();
        assert!(bot_scopes.contains(&json!("chat:write.public")));
        assert!(!USER_SCOPES.contains(&"chat:write.public"));
        // 重複しない (認可 URL の `user_scope` に同じスコープを 2 回書かない)
        let unique: HashSet<_> = USER_SCOPES.iter().collect();
        assert_eq!(unique.len(), USER_SCOPES.len());
    }

    #[test]
    fn manifest_subscribes_to_user_events_only_when_the_receiver_is_enabled() {
        let redirect = "https://zoo.example/api/slack/oauth/callback?x=1";
        let off = manifest_json(Some(redirect), false);
        assert!(off["settings"]["event_subscriptions"].is_null());
        let on = manifest_json(Some(redirect), true);
        let subs = &on["settings"]["event_subscriptions"];
        assert_eq!(subs["request_url"], "https://zoo.example/api/slack/events");
        assert_eq!(
            subs["user_events"],
            json!([
                "message.channels",
                "message.groups",
                "reaction_added",
                "reaction_removed"
            ])
        );
        // 購読に要るスコープは、すでに求めている (再連携は要らない)
        assert!(
            USER_SCOPES.contains(&"channels:history") && USER_SCOPES.contains(&"groups:history")
        );
        assert!(subs.get("bot_events").is_none());
        // リダイレクト URL が未設定でも、仮の URL を入れる
        assert_eq!(
            manifest_json(None, true)["settings"]["event_subscriptions"]["request_url"],
            "https://<zoo-backend>/api/slack/events"
        );
    }
}
