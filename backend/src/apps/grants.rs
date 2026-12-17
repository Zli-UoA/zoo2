//! 参加していないチャンネルへの投稿（scope `messages:write.unjoined`）。docs/apps.md の
//! 「参加していないチャンネルへの投稿」。
//!
//! Bot が参加していない公開チャンネルへの書き込み（投稿・自分の投稿の編集・部品の付与）は、次のどちらかの
//! 文脈があるときだけ許す。どちらも Zoo が保存した行だけを根拠にし、App が自己申告する利用者は使わない。
//!
//! - イベント文脈 `{"event_id": ...}`: そのインストールに配信した、利用者の操作（コマンド・ショートカット・
//!   ボタン・送信）かメンションのイベント。発生元のチャンネルだけ、最初の配信から 15 分、3 回まで。
//! - 投稿グラント `{"grant_id": ...}`: 利用者の操作のイベントから作る、発生元のチャンネルへの長期の許可（400 日）。
//!
//! 書き込みのたびに、チャンネル（公開・暗号化なし・アーカイブなし）、文脈の利用者が今もチャンネルを見られること、
//! 投稿制限（文脈の利用者で判定）、ワークスペースの停止設定を、書き込みと同じトランザクションで確かめる。
use super::*;
use axum::{
    Json, Router,
    extract::{Path, Query, State},
    http::StatusCode,
    routing::{delete, get},
};

/// イベント文脈の有効期間（最初の配信から）。`response_path`・`app_responses` と同じ長さ。
pub const EVENT_CONTEXT_TTL: &str = "15 minutes";
/// 1 つのイベント文脈で書き込める回数（投稿・編集・部品の付与の合計）。
pub const EVENT_CONTEXT_MAX_USES: i64 = 3;
/// 投稿グラントの有効期間。
pub const GRANT_TTL: &str = "400 days";
/// インストールごとの、失効していない投稿グラントの上限（期限切れで、まだ失効させていないものを含む）。
/// 無効化・scope を外す再承認のトリガー（`app_post_grants_revoke`）が書き換える行数の上限にもなる。
/// 期限切れは保守処理（[`expire_grants`]）が失効させるので、使われなくなった許可は 400 日で枠を空ける。
pub const MAX_LIVE_GRANTS: i64 = 1000;
/// 失効した投稿グラントを消すまでの期間（取り消しの直後の 403 `APP_GRANT_REVOKED` を返せるよう、すぐには消さない）。
pub const REVOKED_GRANT_RETENTION: &str = "30 days";
/// 参加していないチャンネルへの投稿の監査（action が `unjoined.`）を残す期間。管理操作の監査は消さない。
pub const POST_AUDIT_RETENTION: &str = "90 days";
/// 保守処理の 1 回で失効・削除する行の上限（それぞれ）。
const MAINTENANCE_BATCH: i64 = 1000;
/// イベント文脈にできるイベント（利用者の操作とメンション）。
const CONTEXT_EVENTS: &str =
    "'command.invoked','shortcut.invoked','action.invoked','view.submitted','app.mentioned'";
/// 投稿グラントの根拠にできるイベント（利用者の操作だけ。メンションは含めない）。
const GRANT_EVENTS: &str = "'command.invoked','shortcut.invoked','action.invoked','view.submitted'";

pub fn router() -> Router<AppState> {
    Router::new()
        .route(
            "/api/apps/v1/post-grants",
            get(list_grants).post(create_grant),
        )
        .route("/api/apps/v1/post-grants/{id}", delete(revoke_grant))
        .route(
            "/api/workspace/app-settings",
            get(workspace_settings).patch(update_workspace_settings),
        )
        .layer(axum::middleware::map_response(super::no_store))
}

/// 書き込みの要求に添える文脈。`event_id` と `grant_id` のどちらか 1 つ。
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(deny_unknown_fields)]
pub struct PostContext {
    #[serde(default)]
    pub event_id: Option<String>,
    #[serde(default)]
    pub grant_id: Option<String>,
}

/// 検証前の、参加していないチャンネルへの書き込みの要求（[`Principal`] から作る）。
#[derive(Clone, Debug)]
pub struct Unjoined {
    /// 要求のトークン（資格情報）。書き込みのトランザクションで、今も失効していないかを確かめ直す。
    pub credential_id: String,
    pub installation_id: String,
    pub app_id: String,
    pub bot_user_id: String,
    pub context: PostContext,
}

/// 書き込みの種類（監査の記録に使う）。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Write {
    Post,
    Edit,
    Components,
}
impl Write {
    fn audit_name(self) -> &'static str {
        match self {
            Write::Post => "unjoined.posted",
            Write::Edit => "unjoined.edited",
            Write::Components => "unjoined.components",
        }
    }
}

fn coded(status: StatusCode, code: &'static str, message: &str) -> AppError {
    AppError::Coded {
        status,
        code,
        message: message.into(),
        extra: serde_json::Map::new(),
    }
}
/// 投稿グラントの作成・一覧・取り消しと、参加していないチャンネルへの書き込みは、委任でない Bot のトークンだけ
/// （ユーザー代理トークンは 403）。グラントはインストール単位なので、代理トークンに他の利用者のグラントを見せない。
fn require_bot_token(p: &Principal) -> Result<(), AppError> {
    if p.delegated || p.user_id != p.bot_user_id {
        return Err(AppError::Forbidden(
            "Only the app's bot token can write to channels it has not joined".into(),
        ));
    }
    Ok(())
}
/// イベント文脈の使用回数の上限（403 `APP_CONTEXT_LIMIT`）か。
pub fn is_context_limit(err: &AppError) -> bool {
    matches!(err, AppError::Coded { code, .. } if *code == "APP_CONTEXT_LIMIT")
}
/// 非公開チャンネル・DM・グループ DM への、参加していない Bot の書き込み（403）。
pub fn unsupported_channel() -> AppError {
    coded(
        StatusCode::FORBIDDEN,
        "UNJOINED_CHANNEL_UNSUPPORTED",
        "Apps can only write to public channels they have not joined; reply in the bot's DM",
    )
}
/// 参加していないチャンネルへの書き込みで、根拠の無い要求・無いチャンネルに返す 404（どの経路でも同じ文言）。
pub fn hidden_channel() -> AppError {
    AppError::NotFound("Channel not found".into())
}
fn not_found() -> AppError {
    hidden_channel()
}

/// トークンが参加していないチャンネルへ書き込めるか（scope と、委任でない Bot のトークン）を確かめ、
/// 文脈の形（どちらか 1 つ）を確かめる。DB は読まない。
pub fn unjoined(p: &Principal, context: PostContext) -> Result<Unjoined, AppError> {
    p.require("messages:write")?;
    p.require(UNJOINED_SCOPE)?;
    // ユーザー代理トークンでは使えない（403。docs/apps.md）。
    require_bot_token(p)?;
    // 保存した ID は小文字のハイフン区切りなので、大文字や別の表記の UUID もその形にそろえてから照合する。
    let canonical = |v: &Option<String>| {
        v.as_deref()
            .and_then(|id| uuid::Uuid::parse_str(id).ok())
            .map(|id| id.hyphenated().to_string())
    };
    let context = match (&context.event_id, &context.grant_id) {
        (Some(_), None) if canonical(&context.event_id).is_some() => PostContext {
            event_id: canonical(&context.event_id),
            grant_id: None,
        },
        (None, Some(_)) if canonical(&context.grant_id).is_some() => PostContext {
            event_id: None,
            grant_id: canonical(&context.grant_id),
        },
        _ => {
            return Err(AppError::BadRequest(
                "context needs exactly one of event_id or grant_id (UUID)".into(),
            ));
        }
    };
    Ok(Unjoined {
        credential_id: p.credential_id.clone(),
        installation_id: p.installation_id.clone(),
        app_id: p.app_id.clone(),
        bot_user_id: p.bot_user_id.clone(),
        context,
    })
}

/// 要求のトークンが、今も失効・無効化されておらず、`messages:write` と [`UNJOINED_SCOPE`] を持つか（違えば 401）。
/// トークンは要求の受け付け（Principal）で確かめたが、その後に再承認・無効化・失効がコミットしていれば、書き込みの
/// トランザクションの中（必要な行のロックの後）で拒否する（投稿グラントは scope を残した再承認では残るので、古い
/// トークンで使わせない）。再承認の UPDATE とはロックで直列にしない。資格情報とインストール・App の主キーの 1 行ずつ。
pub async fn require_live_token(
    tx: &mut toasty::Transaction<'_>,
    credential: &str,
    installation: &str,
) -> Result<(), AppError> {
    super::live_credential(
        tx,
        credential,
        installation,
        &["messages:write", UNJOINED_SCOPE],
    )
    .await
}

/// 文脈・チャンネル・投稿の誤り（400・403・404・409）を返す前に、トークンが今も使えるかを確かめ、失効していれば
/// そちら（401）を先に返す。再承認は古いトークンを失効させると同時に `authorized_at` を進めるので、イベントの期限切れや
/// 投稿許可の取り消しと重なる。文脈の誤りを先に返すと、App は資格情報を更新すべきことを判別できない（受け付けの
/// 優先順位「資格情報（401）→ 文脈（403・404）」と同じにする）。SQL の失敗などはそのまま返す。
pub async fn token_first<T>(
    tx: &mut toasty::Transaction<'_>,
    credential: &str,
    installation: &str,
    result: Result<T, AppError>,
) -> Result<T, AppError> {
    match result {
        Err(
            err @ (AppError::Forbidden(_)
            | AppError::NotFound(_)
            | AppError::BadRequest(_)
            | AppError::Conflict(_)
            | AppError::Coded { .. }),
        ) => {
            require_live_token(tx, credential, installation).await?;
            Err(err)
        }
        other => other,
    }
}

/// 書き込みの最後の文の後・コミットの直前に、受け付けの認可（[`verify`]）と同じ判定をすべてやり直す（判定を 1 つの
/// 関数にして、受け付けと再確認を食い違わせない）。トークン（失効・期限・App とインストールの状態・scope・トークンの
/// 利用者の停止。401）、文脈（イベントの期限 403 `APP_CONTEXT_EXPIRED`、投稿許可の取り消し・期限 403
/// `APP_GRANT_REVOKED`）、チャンネル（停止設定・暗号化・非公開・アーカイブ・削除）、文脈の利用者（停止・ゲストの
/// 所属）、投稿制限。ロックを待つ間に変わっていれば、呼び出し側はロールバックし、投稿・監査・使用回数を残さない。
/// チャンネル・グラント・ゲストの所属の行は、同じトランザクションの [`verify`] がすでにロックしているので、ここでは待たない。
pub async fn recheck(
    tx: &mut toasty::Transaction<'_>,
    u: &Unjoined,
    channel: &str,
    dev: bool,
) -> Result<(), AppError> {
    verify(tx, u, channel, dev).await.map(|_| ())
}

/// トークンと文脈の期限だけの再確認（投稿許可の作成が使う。作成はイベントのチャンネルを対象にし、投稿制限は見ない）。
async fn recheck_context(tx: &mut toasty::Transaction<'_>, u: &Unjoined) -> Result<(), AppError> {
    require_live_token(tx, &u.credential_id, &u.installation_id).await?;
    if let Some(event) = &u.context.event_id {
        let sql = format!(
            "SELECT json_build_object('fresh',d.first_delivered_at IS NOT NULL AND d.first_delivered_at>clock_timestamp()-interval '{EVENT_CONTEXT_TTL}' AND d.first_delivered_at>=i.authorized_at)::text FROM app_deliveries d JOIN app_installations i ON i.id=d.installation_id WHERE d.installation_id=$1 AND d.event_id=$2"
        );
        let row = query(tx, &sql, &[&u.installation_id, event]).await?;
        if row.first().is_none_or(|r| r["fresh"] != true) {
            return Err(coded(
                StatusCode::FORBIDDEN,
                "APP_CONTEXT_EXPIRED",
                "The event context has expired; ask the person to run it again",
            ));
        }
    } else {
        let grant = u.context.grant_id.as_deref().unwrap_or_default();
        let row = query(tx,"SELECT json_build_object('live',revoked_at IS NULL AND expires_at>clock_timestamp())::text FROM app_post_grants WHERE id=$1 AND installation_id=$2",&[grant,&u.installation_id]).await?;
        if row.first().is_none_or(|r| r["live"] != true) {
            return Err(coded(
                StatusCode::FORBIDDEN,
                "APP_GRANT_REVOKED",
                "The post grant was revoked or has expired",
            ));
        }
    }
    Ok(())
}

/// 参加していないチャンネルへの書き込みを、書き込みと同じトランザクションで認可する。
/// 文脈の利用者（イベントの操作者・グラントの作成者）の ID を返す。投稿制限もこの利用者で判定済み。
///
/// ロックの順は、チャンネルの行（FOR SHARE。暗号化への切り替え・公開範囲の変更・アーカイブと直列にする）、
/// グラントの行（FOR SHARE。失効と直列にする）、ゲストの所属の行（FOR KEY SHARE。退出と直列にする）、
/// 使用回数の行（INSERT … ON CONFLICT。同時の書き込みで上限を超えない）。暗号化への切り替えは channels を
/// FOR UPDATE するだけで、グラントの行は書き換えない（暗号化は戻せないので、ここでの判定で拒否し続ける）。
///
/// 読む行は、channels・workspace_settings・users・app_installations の主キー 1 行ずつ、配信の一意キー
/// (installation_id, event_id) かグラントの主キーの 1 行、channel_user の主キー 1 行、使用回数の主キー 1 行で、
/// 履歴の件数に依存しない。
pub async fn authorize(
    tx: &mut toasty::Transaction<'_>,
    u: &Unjoined,
    channel: &str,
    write: Write,
    dev: bool,
) -> Result<String, AppError> {
    let (user, delivery) = verify(tx, u, channel, dev).await?;
    if let Some(delivery) = &delivery {
        let sql = format!(
            "INSERT INTO app_context_uses(delivery_id,uses) VALUES($1,1) ON CONFLICT(delivery_id) DO UPDATE SET uses=app_context_uses.uses+1 WHERE app_context_uses.uses<{EVENT_CONTEXT_MAX_USES} RETURNING json_build_object('uses',uses)::text"
        );
        if query(tx, &sql, &[delivery]).await?.is_empty() {
            let limit = coded(
                StatusCode::FORBIDDEN,
                "APP_CONTEXT_LIMIT",
                "The event context was already used for the maximum number of writes",
            );
            // 使用回数の行のロックを待つ間にイベントの期限が過ぎた・トークンが失効したときは、待たずに受けたときと
            // 同じ理由（401・403 APP_CONTEXT_EXPIRED など）を、上限より先に返す。
            recheck(tx, u, channel, dev).await?;
            return Err(limit);
        }
        // 使用回数の行のロックを待った後にも、受け付けと同じ判定をやり直す。
        recheck(tx, u, channel, dev).await?;
    }
    let source = match (&u.context.event_id, &u.context.grant_id) {
        (Some(event), _) => format!("event:{event}"),
        (_, Some(grant)) => format!("grant:{grant}"),
        _ => unreachable!("checked by unjoined()"),
    };
    audit(
        tx,
        &u.app_id,
        &user,
        &format!("{} {source} channel:{channel}", write.audit_name()),
    )
    .await?;
    Ok(user)
}

/// 投稿の行のロックを待った後の判定（未参加の経路の編集・削除・部品の差し替えで共通）。順序は、資格情報の失効
/// （401）→ 投稿の存在（`live` でなければ `gone`。削除済みの 404）→ 文脈（`context` があるときだけ。[`recheck`] で、
/// チャンネルの削除 404・文脈の期限切れ・利用者の停止などの 403・チャンネルの種類やアーカイブ）。版の競合（409）など、
/// 要求の内容と今の行を比べる判定は、この後で行う（待つ間に失効・期限切れになった要求に、再試行できない 409 を
/// 返さない）。コミットの前の確かめ直しは別に行う。
pub async fn after_row_lock(
    tx: &mut toasty::Transaction<'_>,
    credential: &str,
    installation: &str,
    live: bool,
    gone: AppError,
    context: Option<(&Unjoined, &str, bool)>,
) -> Result<(), AppError> {
    require_live_token(tx, credential, installation).await?;
    if !live {
        return Err(gone);
    }
    if let Some((u, channel, dev)) = context {
        recheck(tx, u, channel, dev).await?;
    }
    Ok(())
}

/// [`authorize`] の判定だけ（使用回数を数えず、監査も書かない）。同じ投稿 ID の再送に保存済みの投稿を返す前に、
/// チャンネルの状態と文脈が今も有効かを確かめるのに使う（成功済みの再送で回数を二重に消費しない）。
/// 文脈の利用者と、イベント文脈なら配信の行の ID を返す。
pub async fn verify(
    tx: &mut toasty::Transaction<'_>,
    u: &Unjoined,
    channel: &str,
    dev: bool,
) -> Result<(String, Option<String>), AppError> {
    // 判定の誤りより先に、トークンの失効（401）を返す。
    let result = verify_in(tx, u, channel, dev).await;
    token_first(tx, &u.credential_id, &u.installation_id, result).await
}
async fn verify_in(
    tx: &mut toasty::Transaction<'_>,
    u: &Unjoined,
    channel: &str,
    dev: bool,
) -> Result<(String, Option<String>), AppError> {
    let c = query(tx,"SELECT json_build_object('deleted',deleted_at IS NOT NULL,'archived',archive_at IS NOT NULL,'private',is_private,'dm',is_dm,'encrypted',encrypted)::text FROM channels WHERE id=$1 FOR SHARE",&[channel]).await?;
    let c = c.into_iter().next().ok_or_else(not_found)?;
    // 削除済みのチャンネルは、文脈の誤り（期限切れなど）より先に 404 にする（id を指定した再送と、指定しない投稿で
    // 同じ結果にする。判定の順は、資格情報 401（verify の token_first）→ チャンネルの削除 404 → 文脈 403）。
    if c["deleted"] == true {
        return Err(not_found());
    }
    // 文脈の行。チャンネルが合わないものは、根拠がないので存在を隠す。
    let (user, delivery) = if let Some(event) = &u.context.event_id {
        let sql = format!(
            "SELECT json_build_object('delivery',d.id,'actor',d.actor_id,'kind',d.event_type IN({CONTEXT_EVENTS}),'fresh',d.first_delivered_at IS NOT NULL AND d.first_delivered_at>clock_timestamp()-interval '{EVENT_CONTEXT_TTL}' AND d.first_delivered_at>=i.authorized_at)::text FROM app_deliveries d JOIN app_installations i ON i.id=d.installation_id WHERE d.installation_id=$1 AND d.event_id=$2 AND d.channel_id=$3"
        );
        let row = query(tx, &sql, &[&u.installation_id, event, channel])
            .await?
            .into_iter()
            .next()
            .ok_or_else(not_found)?;
        if row["kind"] != true || !row["actor"].is_string() {
            return Err(coded(
                StatusCode::FORBIDDEN,
                "APP_CONTEXT_INVALID",
                "This event cannot authorize writes to the channel",
            ));
        }
        if row["fresh"] != true {
            return Err(coded(
                StatusCode::FORBIDDEN,
                "APP_CONTEXT_EXPIRED",
                "The event context has expired; ask the person to run it again",
            ));
        }
        (
            row["actor"].as_str().unwrap().to_owned(),
            row["delivery"].as_str().map(str::to_owned),
        )
    } else {
        let grant = u.context.grant_id.as_deref().unwrap_or_default();
        let row = query(tx,"SELECT json_build_object('user',granted_by)::text FROM app_post_grants WHERE id=$1 AND installation_id=$2 AND channel_id=$3 FOR SHARE",&[grant,&u.installation_id,channel]).await?
            .into_iter().next().ok_or_else(not_found)?;
        // 期限は、行のロックを待った後の時刻で判定する（now() はトランザクションの開始時刻）。行はロック済みなので
        // 取り消しは割り込まない。
        let live = one(tx,"SELECT json_build_object('live',revoked_at IS NULL AND expires_at>clock_timestamp())::text FROM app_post_grants WHERE id=$1",&[grant]).await?;
        if live["live"] != true {
            return Err(coded(
                StatusCode::FORBIDDEN,
                "APP_GRANT_REVOKED",
                "The post grant was revoked or has expired",
            ));
        }
        (row["user"].as_str().unwrap().to_owned(), None)
    };
    check_channel(tx, &c).await?;
    check_user(tx, &user, channel).await?;
    super::events::posting(tx, &user, channel, dev).await?;
    // 行のロック（チャンネル・グラント・ゲストの所属）を待った後に、トークンを確かめ直す。
    require_live_token(tx, &u.credential_id, &u.installation_id).await?;
    Ok((user, delivery))
}

/// `event` が、`user` が `channel` で起こした利用者の操作かメンションで、このインストールに初めて
/// 配信してから 15 分以内か（Bot が参加していないチャンネルへの一時メッセージ）。使用回数は数えない。
/// 配信の一意キー (installation_id, event_id) で 1 行を引く。
pub async fn require_interaction(
    tx: &mut toasty::Transaction<'_>,
    installation: &str,
    event: &str,
    channel: &str,
    user: &str,
) -> Result<(), AppError> {
    let sql = format!(
        "SELECT json_build_object('fresh',d.first_delivered_at IS NOT NULL AND d.first_delivered_at>clock_timestamp()-interval '{EVENT_CONTEXT_TTL}' AND d.first_delivered_at>=i.authorized_at)::text FROM app_deliveries d JOIN app_installations i ON i.id=d.installation_id WHERE d.installation_id=$1 AND d.event_id=$2 AND d.channel_id=$3 AND d.actor_id=$4 AND d.event_type IN({CONTEXT_EVENTS})"
    );
    let row = query(tx, &sql, &[installation, event, channel, user])
        .await?
        .into_iter()
        .next()
        .ok_or_else(not_found)?;
    if row["fresh"] != true {
        return Err(coded(
            StatusCode::FORBIDDEN,
            "APP_CONTEXT_EXPIRED",
            "The event context has expired; ask the person to run it again",
        ));
    }
    Ok(())
}

/// ワークスペースの停止設定と、チャンネルの種類（公開・暗号化なし・アーカイブなし）。
async fn check_channel(tx: &mut toasty::Transaction<'_>, c: &Value) -> Result<(), AppError> {
    let enabled = one(tx,"SELECT json_build_object('on',apps_unjoined_posts)::text FROM workspace_settings WHERE id='workspace'",&[]).await?;
    if enabled["on"] != true {
        return Err(coded(
            StatusCode::FORBIDDEN,
            "UNJOINED_POSTS_DISABLED",
            "An administrator turned off app posts to channels the bot has not joined",
        ));
    }
    if c["deleted"] == true {
        return Err(not_found());
    }
    // 暗号化チャンネルは常に非公開（channels_encrypted_private）なので、非公開の判定より先に見る。
    if c["encrypted"] == true {
        return Err(crate::routes::e2ee_channels::apps_forbidden());
    }
    if c["private"] == true || c["dm"] == true {
        return Err(unsupported_channel());
    }
    if c["archived"] == true {
        return Err(AppError::BadRequest(
            "Cannot post message to an archived channel".into(),
        ));
    }
    Ok(())
}

/// 文脈の利用者が、今もこの公開チャンネルを見られるか（有効な人間。ゲストはメンバーのときだけ）。
async fn check_user(
    tx: &mut toasty::Transaction<'_>,
    user: &str,
    channel: &str,
) -> Result<(), AppError> {
    let row = one(tx,"SELECT json_build_object('ok',NOT is_bot AND NOT is_deactivated,'guest',is_guest)::text FROM users WHERE id=$1",&[user]).await?;
    let mut ok = row["ok"] == true;
    if ok && row["guest"] == true {
        ok = !query(
            tx,
            "SELECT '{}'::text FROM channel_user WHERE channel_id=$1 AND user_id=$2 FOR KEY SHARE",
            &[channel, user],
        )
        .await?
        .is_empty();
    }
    if !ok {
        return Err(coded(
            StatusCode::FORBIDDEN,
            "APP_CONTEXT_USER_FORBIDDEN",
            "The person behind this context can no longer see the channel",
        ));
    }
    Ok(())
}

/// `silent: true` の投稿先が、Bot と利用者（人間）1 人の DM か。Bot 同士の DM は対象外（Bot が当事者の DM だけ、通知を作らずに投稿できる）。
/// DM のメンバーは最大 10 人なので、数える行は 10 行まで。
pub async fn require_silent_target(
    state: &AppState,
    p: &Principal,
    channel: &str,
) -> Result<(), AppError> {
    if p.delegated || p.user_id != p.bot_user_id {
        return Err(AppError::Forbidden(
            "silent is only for the app's bot token".into(),
        ));
    }
    let mut db = state.db.clone();
    let mut tx = db.transaction().await?;
    let row = one(&mut tx,"SELECT json_build_object('ok',EXISTS(SELECT 1 FROM channels c WHERE c.id=$1 AND c.is_dm AND c.deleted_at IS NULL AND EXISTS(SELECT 1 FROM channel_user WHERE channel_id=c.id AND user_id=$2) AND (SELECT count(*) FROM channel_user WHERE channel_id=c.id)=2 AND EXISTS(SELECT 1 FROM channel_user cu JOIN users u ON u.id=cu.user_id WHERE cu.channel_id=c.id AND cu.user_id<>$2 AND NOT u.is_bot)))::text",&[channel,&p.bot_user_id]).await?;
    tx.commit().await?;
    if row["ok"] != true {
        return Err(coded(
            StatusCode::FORBIDDEN,
            "SILENT_TARGET_UNSUPPORTED",
            "silent posts are only allowed in a DM between the bot and one person",
        ));
    }
    Ok(())
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct GrantInput {
    /// 文字列でない値（数値など）も、UUID でない ID と同じ 400 にするため `Value` で受ける（型で受けると 422）。
    event_id: Value,
}

const GRANT_JSON: &str = "json_build_object('id',id,'channel_id',channel_id,'granted_by',granted_by,'source_event_id',source_event_id,'created_at',created_at,'expires_at',expires_at,'revoked_at',revoked_at)::text";

/// `POST /api/apps/v1/post-grants`: 利用者の操作のイベントから、その発生元チャンネルへの投稿グラントを作る。
/// 同じイベントからは 1 件だけ（再送には同じグラントを返す）。
async fn create_grant(
    State(s): State<AppState>,
    p: Principal,
    Json(b): Json<GrantInput>,
) -> Result<Json<Value>, AppError> {
    let u = unjoined(
        &p,
        PostContext {
            event_id: b.event_id.as_str().map(str::to_owned),
            grant_id: None,
        },
    )?;
    let mut db = s.db.clone();
    let mut tx = db.transaction().await?;
    // イベントを読む前に、インストールの行を FOR NO KEY UPDATE でロックし（承認・無効化の UPDATE と直列になる）、
    // 資格情報・インストールが今も有効で scope を持つことを確かめる。無効化・再承認が先に終わっていれば、
    // その後の authorized_at と scope で判定し、後なら、このグラントもその失効トリガーの対象になる。
    // 同じインストールの作成同士も、このロックで直列になる（件数の上限の確認と追加の間に割り込まない）。
    p.authorize_locked(&mut tx, UNJOINED_SCOPE).await?;
    // 判定の誤り（イベントが無い・期限切れ・チャンネル・利用者・件数の上限）より先に、トークンの失効（401）を返す。
    let result: Result<Value, AppError> = {
        let tx = &mut tx;
        async {
        // unjoined() が小文字のハイフン区切りにそろえた ID（大文字の UUID でも保存済みの行と一致させる）。
        let event_id = u.context.event_id.clone().unwrap_or_default();
        let sql = format!(
            "SELECT json_build_object('delivery',d.id,'channel',d.channel_id,'actor',d.actor_id,'kind',d.event_type IN({GRANT_EVENTS}))::text FROM app_deliveries d WHERE d.installation_id=$1 AND d.event_id=$2"
        );
        let event = query(tx, &sql, &[&u.installation_id, &event_id])
            .await?
            .into_iter()
            .next()
            .filter(|row| row["channel"].is_string())
            .ok_or_else(|| AppError::NotFound("Event not found".into()))?;
        let channel = event["channel"].as_str().unwrap().to_owned();
        // 投稿と同じ順で、チャンネルの行を先にロックする。
        let c = one(tx,"SELECT json_build_object('deleted',deleted_at IS NOT NULL,'archived',archive_at IS NOT NULL,'private',is_private,'dm',is_dm,'encrypted',encrypted)::text FROM channels WHERE id=$1 FOR SHARE",&[&channel]).await?;
        // 削除済みのチャンネルは、イベントの誤り（種類・期限切れ）より先に 404 にする（投稿の verify と同じ順）。
        if c["deleted"] == true {
            return Err(not_found());
        }
        if event["kind"] != true || !event["actor"].is_string() {
            return Err(coded(
                StatusCode::FORBIDDEN,
                "APP_CONTEXT_INVALID",
                "Only a person's command, shortcut, button or form submission can create a post grant",
            ));
        }
        // 期限は、チャンネルのロックを待った後の時刻で判定する（now() はトランザクションの開始時刻）。
        let fresh = one(tx,&format!("SELECT json_build_object('fresh',d.first_delivered_at IS NOT NULL AND d.first_delivered_at>clock_timestamp()-interval '{EVENT_CONTEXT_TTL}' AND d.first_delivered_at>=i.authorized_at)::text FROM app_deliveries d JOIN app_installations i ON i.id=d.installation_id WHERE d.id=$1"),&[event["delivery"].as_str().unwrap_or_default()]).await?;
        if fresh["fresh"] != true {
            return Err(coded(
                StatusCode::FORBIDDEN,
                "APP_CONTEXT_EXPIRED",
                "The event context has expired; ask the person to run it again",
            ));
        }
        let actor = event["actor"].as_str().unwrap().to_owned();
        check_channel(tx, &c).await?;
        check_user(tx, &actor, &channel).await?;
        // 同じイベントからは同じグラントを返す（上限に達していても）。一意キー (installation_id, source_event_id) の 1 行。
        let existing = query(
            tx,
            &format!(
                "SELECT {GRANT_JSON} FROM app_post_grants WHERE installation_id=$1 AND source_event_id=$2"
            ),
            &[&u.installation_id, &event_id],
        )
        .await?;
        if let Some(grant) = existing.into_iter().next() {
            // インストール・チャンネル・ゲストの所属の行のロックを待った後、コミットの前に、トークンとイベントの期限を
            // 今の時刻で確かめ直す（期限切れなら 403 で、既存の許可も返さない）。
            grant_still_allowed(tx, &u, &channel, &actor).await?;
            return Ok(grant);
        }
        // 上限の確認は、索引 app_post_grants_live の範囲を最大 MAX_LIVE_GRANTS 件だけ読む。
        let live = one(tx,&format!("SELECT json_build_object('n',count(*))::text FROM (SELECT 1 FROM app_post_grants WHERE installation_id=$1 AND revoked_at IS NULL LIMIT {MAX_LIVE_GRANTS}) g"),&[&u.installation_id]).await?;
        if live["n"].as_i64().unwrap_or(0) >= MAX_LIVE_GRANTS {
            let mut extra = serde_json::Map::new();
            extra.insert("limit".into(), json!(MAX_LIVE_GRANTS));
            return Err(AppError::Coded {
                status: StatusCode::CONFLICT,
                code: "APP_GRANT_LIMIT",
                message: format!(
                    "The app already has {MAX_LIVE_GRANTS} post grants; revoke grants it no longer needs"
                ),
                extra,
            });
        }
        let id = uuid::Uuid::new_v4().to_string();
        let grant = one(tx,&format!("INSERT INTO app_post_grants(id,installation_id,channel_id,granted_by,source_event_id,expires_at) VALUES($1,$2,$3,$4,$5,now()+interval '{GRANT_TTL}') RETURNING {GRANT_JSON}"),&[&id,&u.installation_id,&channel,&actor,&event_id]).await?;
        audit(
            tx,
            &u.app_id,
            &actor,
            &format!("unjoined.grant_created grant:{id} event:{event_id} channel:{channel}"),
        )
        .await?;
        // 最後の文（許可の INSERT。同じイベントからの同時の作成と一意キーで待ちうる。監査の INSERT）の後、コミットの
        // 前に、トークンとイベントの期限を確かめ直す。失効は 401、期限切れは 403 で、許可も監査も残さない。
        grant_still_allowed(tx, &u, &channel, &actor).await?;
        Ok(grant)
        }
        .await
    };
    let grant = token_first(&mut tx, &p.credential_id, &p.installation_id, result).await?;
    tx.commit().await?;
    Ok(Json(grant))
}

/// 投稿許可の作成で、コミットの直前に、作成の受け付けと同じ判定をやり直す: トークンとイベントの期限
/// （[`recheck_context`]）、チャンネル（停止設定・暗号化・非公開・アーカイブ・削除）、イベントの操作者（停止・
/// ゲストの所属）。チャンネルとゲストの所属の行は、同じトランザクションですでにロックしている。
async fn grant_still_allowed(
    tx: &mut toasty::Transaction<'_>,
    u: &Unjoined,
    channel: &str,
    actor: &str,
) -> Result<(), AppError> {
    recheck_context(tx, u).await?;
    let c = one(tx,"SELECT json_build_object('deleted',deleted_at IS NOT NULL,'archived',archive_at IS NOT NULL,'private',is_private,'dm',is_dm,'encrypted',encrypted)::text FROM channels WHERE id=$1",&[channel]).await?;
    check_channel(tx, &c).await?;
    check_user(tx, actor, channel).await
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct GrantPage {
    #[serde(default)]
    after: Option<String>,
    #[serde(default)]
    limit: Option<u32>,
}

/// `GET /api/apps/v1/post-grants`: 失効していないグラント（期限切れを含む）を id の順に返す。
/// `after`（前のページの最後の id）による keyset。1 ページ最大 200 件で、索引 app_post_grants_live の
/// (installation_id, id) を範囲で読むので、読む行はページの件数だけ。
async fn list_grants(
    State(s): State<AppState>,
    p: Principal,
    Query(q): Query<GrantPage>,
) -> Result<Json<Value>, AppError> {
    p.require(UNJOINED_SCOPE)?;
    require_bot_token(&p)?;
    let limit = q.limit.unwrap_or(100).clamp(1, 200).to_string();
    let mut db = s.db.clone();
    let mut tx = db.transaction().await?;
    let rows = query(&mut tx,&format!("SELECT {GRANT_JSON} FROM app_post_grants WHERE installation_id=$1 AND revoked_at IS NULL AND id>$2 ORDER BY id LIMIT $3::integer"),&[&p.installation_id,q.after.as_deref().unwrap_or(""),&limit]).await?;
    tx.commit().await?;
    let next = (rows.len().to_string() == limit)
        .then(|| rows.last().map(|r| r["id"].clone()))
        .flatten();
    Ok(Json(json!({"grants":rows,"next_after":next})))
}

/// `DELETE /api/apps/v1/post-grants/{id}`: グラントを失効させる（リマインダーの削除など）。何度呼んでもよい。
/// 監査は、失効していなかったグラントを失効させたときだけ書く（繰り返しの呼び出しで履歴を増やさない）。
async fn revoke_grant(
    State(s): State<AppState>,
    p: Principal,
    Path(id): Path<String>,
) -> Result<Json<Value>, AppError> {
    p.require(UNJOINED_SCOPE)?;
    require_bot_token(&p)?;
    let mut db = s.db.clone();
    let mut tx = db.transaction().await?;
    let changed = query(&mut tx,&format!("UPDATE app_post_grants SET revoked_at=now() WHERE id=$1 AND installation_id=$2 AND revoked_at IS NULL RETURNING {GRANT_JSON}"),&[&id,&p.installation_id]).await?;
    let row = match changed.into_iter().next() {
        Some(row) => {
            // 作成の監査（90 日）とグラントの行（取り消しから 30 日）が消えた後も、どのチャンネルへの許可かが
            // 分かるよう、チャンネルを記録する。
            let channel = row["channel_id"].as_str().unwrap_or_default().to_owned();
            audit(
                &mut tx,
                &p.app_id,
                &p.bot_user_id,
                &format!("unjoined.grant_revoked grant:{id} channel:{channel}"),
            )
            .await?;
            row
        }
        None => {
            let found = one(
                &mut tx,
                &format!(
                    "SELECT {GRANT_JSON} FROM app_post_grants WHERE id=$1 AND installation_id=$2"
                ),
                &[&id, &p.installation_id],
            )
            .await;
            // 対象の無い取り消しでも、受け付けの後（レート制限の行を待つ間など）に失効したトークンには、
            // 404 より先に 401 を返す。
            token_first(&mut tx, &p.credential_id, &p.installation_id, found).await?
        }
    };
    // 最後の文（取り消しの UPDATE は行のロックを、監査の INSERT は外部キーの検査を待ちうる）の後、コミットの前に、
    // トークンを確かめ直す。失効していれば取り消さない（ロールバックして 401）。
    require_live_token(&mut tx, &p.credential_id, &p.installation_id).await?;
    tx.commit().await?;
    Ok(Json(row))
}

/// 保守処理（[`super::delivery::cleanup_expired`]、毎分）: 期限切れのグラントを失効させ、失効から
/// [`REVOKED_GRANT_RETENTION`] を過ぎたグラントと、[`POST_AUDIT_RETENTION`] を過ぎた投稿の監査を消す。
/// それぞれ部分索引を古い順に最大 [`MAINTENANCE_BATCH`] 件だけ読み、残りは次の回に回す。
/// 期限切れの失効は監査に書かない（グラントの行に revoked_at と expires_at が残る）。
pub async fn expire_grants(tx: &mut toasty::Transaction<'_>) -> Result<(), AppError> {
    for sql in [
        format!(
            "UPDATE app_post_grants SET revoked_at=now() WHERE id IN(SELECT id FROM app_post_grants WHERE revoked_at IS NULL AND expires_at<=now() ORDER BY expires_at LIMIT {MAINTENANCE_BATCH} FOR UPDATE SKIP LOCKED)"
        ),
        format!(
            "DELETE FROM app_post_grants WHERE id IN(SELECT id FROM app_post_grants WHERE revoked_at IS NOT NULL AND revoked_at<now()-interval '{REVOKED_GRANT_RETENTION}' ORDER BY revoked_at LIMIT {MAINTENANCE_BATCH} FOR UPDATE SKIP LOCKED)"
        ),
        format!(
            "DELETE FROM app_audit_log WHERE id IN(SELECT id FROM app_audit_log WHERE action LIKE 'unjoined.%' AND created_at<now()-interval '{POST_AUDIT_RETENTION}' ORDER BY created_at LIMIT {MAINTENANCE_BATCH} FOR UPDATE SKIP LOCKED)"
        ),
    ] {
        toasty::sql::statement(sql.as_str()).exec(tx).await?;
    }
    Ok(())
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct WorkspaceAppSettings {
    unjoined_posts_enabled: bool,
}

async fn require_admin(
    tx: &mut toasty::Transaction<'_>,
    state: &AppState,
    user: &AuthUser,
) -> Result<(), AppError> {
    human(tx, user).await?;
    if !crate::auth::rbac::is_workspace_admin(tx, &user.id, state.config.dev_auth_enabled).await? {
        return Err(AppError::Forbidden("Administrator required".into()));
    }
    Ok(())
}

/// `GET /api/workspace/app-settings`（管理者）: App 全体の設定。
async fn workspace_settings(
    State(s): State<AppState>,
    user: AuthUser,
) -> Result<Json<Value>, AppError> {
    let mut db = s.db.clone();
    let mut tx = db.transaction().await?;
    require_admin(&mut tx, &s, &user).await?;
    let row = one(&mut tx,"SELECT json_build_object('unjoined_posts_enabled',apps_unjoined_posts)::text FROM workspace_settings WHERE id='workspace'",&[]).await?;
    tx.commit().await?;
    Ok(Json(row))
}

/// `PATCH /api/workspace/app-settings`（管理者）: 参加していないチャンネルへの App の投稿を、全 App まとめて止める・再開する。
/// 止めている間も、自分の投稿の削除と、Bot が参加しているチャンネルへの投稿はできる。
async fn update_workspace_settings(
    State(s): State<AppState>,
    user: AuthUser,
    Json(b): Json<WorkspaceAppSettings>,
) -> Result<Json<Value>, AppError> {
    let mut db = s.db.clone();
    let mut tx = db.transaction().await?;
    require_admin(&mut tx, &s, &user).await?;
    let enabled = if b.unjoined_posts_enabled {
        "true"
    } else {
        "false"
    };
    // 設定の行を先にロックし、同じ値の指定でも、返す値が要求の確定まで他の変更に変わらないようにする。
    one(&mut tx,"SELECT json_build_object('on',apps_unjoined_posts)::text FROM workspace_settings WHERE id='workspace' FOR UPDATE",&[]).await?;
    // 値が変わったときだけ、誰がいつ変えたかを workspace_audit_log に同じトランザクションで残す。
    let changed = query(&mut tx,"UPDATE workspace_settings SET apps_unjoined_posts=$1::boolean WHERE id='workspace' AND apps_unjoined_posts IS DISTINCT FROM $1::boolean RETURNING '{}'::text",&[enabled]).await?;
    if !changed.is_empty() {
        toasty::sql::statement(
            "INSERT INTO workspace_audit_log(id,actor_id,action) VALUES($1,$2,$3)",
        )
        .bind(uuid::Uuid::new_v4().to_string().as_str())
        .bind(user.id.as_str())
        .bind(format!("app_settings.unjoined_posts enabled:{enabled}").as_str())
        .exec(&mut tx)
        .await?;
    }
    let row = one(&mut tx,"SELECT json_build_object('unjoined_posts_enabled',apps_unjoined_posts)::text FROM workspace_settings WHERE id='workspace'",&[]).await?;
    // 設定の行のロックを待つ間に管理者でなくなった・停止された利用者の変更は、コミットの前に拒否する（403）。
    require_admin(&mut tx, &s, &user).await?;
    tx.commit().await?;
    Ok(Json(row))
}

#[cfg(test)]
mod tests {
    use super::*;
    fn principal(delegated: bool, scopes: &[&str]) -> Principal {
        Principal {
            credential_id: "c".into(),
            revision: "1".into(),
            installation_id: "i".into(),
            app_id: "a".into(),
            user_id: if delegated { "u" } else { "b" }.into(),
            bot_user_id: "b".into(),
            scopes: scopes.iter().map(|s| s.to_string()).collect(),
            manifest: Manifest::default(),
            delegated,
        }
    }
    #[test]
    fn unjoined_writes_need_the_bot_token_scope_and_one_context() {
        let id = uuid::Uuid::new_v4().to_string();
        let event = PostContext {
            event_id: Some(id.clone()),
            grant_id: None,
        };
        let full = ["messages:write", UNJOINED_SCOPE];
        assert!(unjoined(&principal(false, &full), event.clone()).is_ok());
        // ユーザー代理トークンは 403、scope が無いのも 403（docs/apps.md）。
        assert!(matches!(
            unjoined(&principal(true, &full), event.clone()),
            Err(AppError::Forbidden(_))
        ));
        assert!(matches!(
            unjoined(&principal(false, &["messages:write"]), event.clone()),
            Err(AppError::Forbidden(_))
        ));
        let both = PostContext {
            event_id: Some(id.clone()),
            grant_id: Some(id.clone()),
        };
        assert!(matches!(
            unjoined(&principal(false, &full), both),
            Err(AppError::BadRequest(_))
        ));
        let neither = PostContext {
            event_id: None,
            grant_id: None,
        };
        assert!(matches!(
            unjoined(&principal(false, &full), neither),
            Err(AppError::BadRequest(_))
        ));
        let not_uuid = PostContext {
            event_id: Some("x".into()),
            grant_id: None,
        };
        assert!(matches!(
            unjoined(&principal(false, &full), not_uuid),
            Err(AppError::BadRequest(_))
        ));
        assert!(
            serde_json::from_value::<PostContext>(json!({"event_id":id,"channel_id":"c"})).is_err()
        );
    }
}
