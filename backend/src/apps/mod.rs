//! External applications. Private platform tables never enter Electric shapes.
pub mod api;
pub mod circuit;
pub mod delivery;
pub mod dispatch_metrics;
pub mod dispatcher_api;
pub mod e2ee;
pub mod events;
pub mod files;
pub mod grants;
pub mod management;
pub mod mcp_oauth;
pub mod oauth;
pub mod resources;
pub mod ui;
pub mod zap;

use crate::{auth::AuthUser, error::AppError, state::AppState};
use axum::{extract::FromRequestParts, http::request::Parts};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

pub const SCOPES: &[&str] = &[
    "messages:read",
    "messages:write",
    "messages:read.addressed",
    "messages:write.unjoined",
    "reactions:write",
    "channels:read",
    "channels:manage",
    "users:read",
    "dm:write",
    "files:read",
    "files:write",
    "ui:write",
    "commands:read",
    "links:write",
    "users:write",
    "preferences:read",
    "preferences:write",
    "pins:read",
    "pins:write",
    "stars:read",
    "stars:write",
    "emoji:read",
    "emoji:write",
    "usergroups:read",
    "usergroups:write",
    "workspace:read",
    "workspace:write",
    "apps:read",
    "invites:read",
    "invites:write",
    "reminders:read",
    "reminders:write",
    "files:share",
    "metadata:read",
    "metadata:write",
    "assistant:write",
    "functions:execute",
    "e2ee:device",
];
/// Bot が E2EE の端末として暗号化チャンネルに参加するための scope（#366。docs/e2ee.md の「Bot の端末」）。
pub const E2EE_DEVICE_SCOPE: &str = "e2ee:device";
/// 自分宛てのイベント（公開チャンネルのメンション、利用者の操作）を、Bot が参加していないチャンネルでも
/// 受け取る scope（docs/apps.md の「参加していないチャンネルでのコマンド」）。判定は DB の
/// `app_addressed_access` が持つ。
pub const ADDRESSED_SCOPE: &str = "messages:read.addressed";
/// Bot が参加していないチャンネルへ、利用者の操作（イベント文脈・投稿グラント）を根拠に投稿する scope
/// （docs/apps.md の「参加していないチャンネルへの投稿」。判定は [`grants`]）。
pub const UNJOINED_SCOPE: &str = "messages:write.unjoined";
/// App API のレート上限（インストールごと、1 分あたりの要求数）の既定値（`app_installations.rate_limit_per_minute`
/// の既定値と同じ）。標準 App（`apps.system_key`）の上限は DB の `app_system_rate_limit` が持ち、インストールの行を
/// 書くたびにトリガーが入れる（docs/apps.md の「標準 App」）。
pub const DEFAULT_RATE_LIMIT_PER_MINUTE: u32 = 120;
pub const EVENTS: &[&str] = &[
    "message.created",
    "message.updated",
    "message.deleted",
    "message.replied",
    "message.thread_broadcast",
    "message.emote",
    "channel.history_changed",
    "user.typing",
    "member.joined",
    "member.left",
    "channel.created",
    "channel.updated",
    "channel.deleted",
    "channel.archived",
    "channel.unarchived",
    "channel.renamed",
    "channel.purpose_changed",
    "channel.topic_changed",
    "channel.privacy_changed",
    "channel.posting_permissions_changed",
    "conversation.created",
    "conversation.opened",
    "conversation.closed",
    "conversation.marked",
    "user.joined",
    "user.changed",
    "user.profile_changed",
    "user.status_changed",
    "user.presence_changed",
    "user.guest_status_changed",
    "bot.added",
    "bot.changed",
    "user.preferences_changed",
    "user.manual_presence_changed",
    "user.dnd_changed",
    "user.dnd_changed_public",
    "pin.added",
    "pin.removed",
    "star.added",
    "star.removed",
    "emoji.changed",
    "usergroup.created",
    "usergroup.updated",
    "usergroup.members_changed",
    "usergroup.self_added",
    "usergroup.self_removed",
    "workspace.renamed",
    "workspace.preferences_changed",
    "workspace.profile_changed",
    "workspace.profile_deleted",
    "workspace.profile_reordered",
    "app.requested",
    "app.deleted",
    "app.installed_workspace",
    "app.uninstalled_workspace",
    "commands.changed",
    "file.created",
    "file.changed",
    "file.deleted",
    "file.public",
    "file.shared",
    "file.unshared",
    "message.metadata_posted",
    "message.metadata_updated",
    "message.metadata_deleted",
    "invite.requested",
    "reminder.created",
    "reminder.fired",
    "app.installed",
    "app.uninstalled",
    "tokens.revoked",
    "assistant.started",
    "assistant.context_changed",
    "assistant.stopped",
    "assistant.title_changed",
    "app.context_changed",
    "user.connection_requested",
    "function.executed",
    "entity.details_requested",
    "entity.comments_requested",
    "app.rate_limited",
    "app.mentioned",
    "reaction.added",
    "reaction.removed",
    "command.invoked",
    "action.invoked",
    "view.submitted",
    "options.requested",
    "shortcut.invoked",
    "link.shared",
    "home.opened",
];

#[derive(Clone, Debug, Serialize, Deserialize, Default, PartialEq)]
#[serde(deny_unknown_fields)]
pub struct Manifest {
    #[serde(default)]
    pub scopes: Vec<String>,
    #[serde(default)]
    pub events: Vec<String>,
    #[serde(default)]
    pub notification_only: bool,
    #[serde(default)]
    pub include_bot_events: bool,
    #[serde(default)]
    pub dm_enabled: bool,
    #[serde(default)]
    pub transport: Transport,
    pub event_url: Option<String>,
    #[serde(default)]
    pub redirect_uris: Vec<String>,
    #[serde(default)]
    pub commands: Vec<String>,
    #[serde(default)]
    pub shortcuts: Vec<String>,
    #[serde(default)]
    pub message_shortcuts: Vec<String>,
    #[serde(default)]
    pub link_domains: Vec<String>,
    #[serde(default)]
    pub functions: Vec<String>,
    #[serde(default)]
    pub user_connections: bool,
    /// コマンド・ショートカット・部品の操作を、どのチャンネルで受け付けるか。既定の `joined` は保存しない
    /// （旧 backend の `deny_unknown_fields` で、既存の App の manifest が読めなくならないように）。
    #[serde(default, skip_serializing_if = "CommandAvailability::is_joined")]
    pub command_availability: CommandAvailability,
}
#[derive(Clone, Copy, Debug, Serialize, Deserialize, Default, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum CommandAvailability {
    /// Bot と利用者の両方が参加しているチャンネルだけ（これまでの動作）。
    #[default]
    Joined,
    /// 利用者が見られる公開チャンネルなら、Bot が参加していなくてもよい（ゲストはメンバーのときだけ）。
    /// `messages:read.addressed` が要る。非公開チャンネルは Bot の参加が要る。暗号化チャンネル・DM・
    /// アーカイブ済み・削除済みのチャンネルでは使えない。
    Workspace,
}
impl CommandAvailability {
    pub fn is_joined(&self) -> bool {
        *self == Self::Joined
    }
}
#[derive(Clone, Debug, Serialize, Deserialize, Default, PartialEq)]
#[serde(rename_all = "snake_case")]
pub enum Transport {
    Http,
    #[default]
    Websocket,
}
impl Manifest {
    pub fn validate(&self) -> Result<(), AppError> {
        if self.scopes.iter().any(|s| !SCOPES.contains(&s.as_str()))
            || self.events.iter().any(|s| !events::known(s))
        {
            return Err(AppError::BadRequest("Unknown scope or event".into()));
        }
        for name in &self.events {
            for required in events::required_scopes(name) {
                if !self.scopes.contains(&required) {
                    return Err(AppError::BadRequest(format!(
                        "Event {name} requires {required}"
                    )));
                }
            }
        }
        if self.transport == Transport::Http {
            validate_https(self.event_url.as_deref().unwrap_or(""))?;
        }
        for uri in &self.redirect_uris {
            validate_https(uri)?;
        }
        if self.commands.len() > 50
            || self.shortcuts.len() > 50
            || self.message_shortcuts.len() > 50
            || self.link_domains.len() > 50
            || self.redirect_uris.len() > 20
            || self.functions.len() > 50
        {
            return Err(AppError::BadRequest("Manifest collection too large".into()));
        }
        if self.commands.iter().chain(self.functions.iter()).any(|s| {
            s.is_empty()
                || s.len() > 48
                || !s
                    .bytes()
                    .all(|c| c.is_ascii_alphanumeric() || c == b'_' || c == b'-')
        }) {
            return Err(AppError::BadRequest("Invalid command name".into()));
        }
        if !self.functions.is_empty() && !self.scopes.iter().any(|s| s == "functions:execute") {
            return Err(AppError::BadRequest(
                "Functions require functions:execute".into(),
            ));
        }
        if self.user_connections && !self.scopes.iter().any(|s| s == "users:write") {
            return Err(AppError::BadRequest(
                "User connections require users:write".into(),
            ));
        }
        for domain in &self.link_domains {
            if domain.len() > 253
                || !domain.contains('.')
                || !domain
                    .bytes()
                    .all(|c| c.is_ascii_alphanumeric() || c == b'.' || c == b'-')
            {
                return Err(AppError::BadRequest("Invalid link domain".into()));
            }
        }
        if !self.message_shortcuts.is_empty() && !self.scopes.iter().any(|s| s == "messages:read") {
            return Err(AppError::BadRequest(
                "Message shortcuts require messages:read".into(),
            ));
        }
        if self.dm_enabled
            && (!self.scopes.iter().any(|s| s == "messages:read")
                || !self.scopes.iter().any(|s| s == "dm:write"))
        {
            return Err(AppError::BadRequest(
                "DMs require messages:read and dm:write".into(),
            ));
        }
        if self.command_availability == CommandAvailability::Workspace
            && !self.scopes.iter().any(|s| s == ADDRESSED_SCOPE)
        {
            return Err(AppError::BadRequest(
                "command_availability workspace requires messages:read.addressed".into(),
            ));
        }
        if self.scopes.iter().any(|s| s == UNJOINED_SCOPE)
            && !self.scopes.iter().any(|s| s == "messages:write")
        {
            return Err(AppError::BadRequest(
                "messages:write.unjoined requires messages:write".into(),
            ));
        }
        if self.dm_enabled && self.notification_only {
            return Err(AppError::BadRequest(
                "Notification-only apps cannot enable DMs".into(),
            ));
        }
        Ok(())
    }
}
pub fn validate_https(value: &str) -> Result<(), AppError> {
    let url =
        reqwest::Url::parse(value).map_err(|_| AppError::BadRequest("Invalid HTTPS URL".into()))?;
    if url.scheme() != "https"
        || url.host_str().is_none()
        || !url.username().is_empty()
        || url.password().is_some()
        || url.fragment().is_some()
    {
        return Err(AppError::BadRequest(
            "An HTTPS URL without credentials or fragment is required".into(),
        ));
    }
    Ok(())
}
pub fn secret(prefix: &str) -> String {
    format!(
        "{prefix}{}{}",
        uuid::Uuid::new_v4().simple(),
        uuid::Uuid::new_v4().simple()
    )
}
pub fn hash(value: &str) -> String {
    Sha256::digest(value.as_bytes())
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}

/// Return one JSON text column, keeping all SQL parameters bound.
pub async fn query(
    tx: &mut toasty::Transaction<'_>,
    sql: &str,
    params: &[&str],
) -> Result<Vec<Value>, AppError> {
    let mut q = toasty::sql::query(sql);
    for value in params {
        q = q.bind(*value);
    }
    let rows = q.exec(tx).await?;
    rows.into_iter()
        .map(|row| {
            if let toasty::stmt::Value::Record(r) = row
                && let Some(toasty::stmt::Value::String(s)) = r.fields.into_iter().next()
            {
                return serde_json::from_str(&s).map_err(|e| AppError::Internal(e.into()));
            }
            Err(AppError::Internal(anyhow::anyhow!(
                "Invalid platform query result"
            )))
        })
        .collect()
}
/// How long a refresh token stays usable after its credential row is created. The OAuth refresh
/// check and the console's credential records both read it so their answers cannot drift apart.
pub const REFRESH_TOKEN_TTL: &str = "30 days";
pub async fn one(
    tx: &mut toasty::Transaction<'_>,
    sql: &str,
    params: &[&str],
) -> Result<Value, AppError> {
    query(tx, sql, params)
        .await?
        .into_iter()
        .next()
        .ok_or_else(|| AppError::NotFound("App resource not found".into()))
}
/// App API で、無いメッセージと見られないメッセージに返す 404（応答の違いから存在を探らせない）。
pub fn message_not_found() -> AppError {
    AppError::NotFound("Message not found".into())
}
/// メッセージを主キーで引く。無いときは [`message_not_found`]（toasty の「行が無い」を 500 にしない）。
pub async fn message_or_not_found(
    tx: &mut toasty::Transaction<'_>,
    id: &str,
) -> Result<crate::models::Message, AppError> {
    crate::models::Message::get_by_id(tx, id)
        .await
        .map_err(|err| {
            if err.is_record_not_found() {
                message_not_found()
            } else {
                AppError::from(err)
            }
        })
}
pub async fn audit(
    tx: &mut toasty::Transaction<'_>,
    app: &str,
    actor: &str,
    action: &str,
) -> Result<(), AppError> {
    toasty::sql::statement(
        "INSERT INTO app_audit_log(id,app_id,actor_id,action) VALUES($1,$2,$3,$4)",
    )
    .bind(uuid::Uuid::new_v4().to_string())
    .bind(app)
    .bind(actor)
    .bind(action)
    .exec(tx)
    .await?;
    Ok(())
}
/// 対象の利用者がいる監査履歴（コラボレーターの追加・削除）。
pub async fn audit_target(
    tx: &mut toasty::Transaction<'_>,
    app: &str,
    actor: &str,
    action: &str,
    target: &str,
) -> Result<(), AppError> {
    toasty::sql::statement(
        "INSERT INTO app_audit_log(id,app_id,actor_id,action,target_user_id) VALUES($1,$2,$3,$4,$5)",
    )
    .bind(uuid::Uuid::new_v4().to_string())
    .bind(app)
    .bind(actor)
    .bind(action)
    .bind(target)
    .exec(tx)
    .await?;
    Ok(())
}
/// 操作する利用者が人間で、停止されていないか（Bot は 403、停止は受け付けの [`events::active_user_tx`] と同じ 403）。
/// 管理の要求では受け付けの後にも呼び、設定の変更などはコミットの前にもう一度呼ぶ（ロックを待つ間の停止を拒否する）。
pub async fn human(tx: &mut toasty::Transaction<'_>, actor: &AuthUser) -> Result<(), AppError> {
    let u = one(
        tx,
        "SELECT json_build_object('bot',is_bot,'disabled',is_deactivated)::text FROM users WHERE id=$1",
        &[&actor.id],
    )
    .await?;
    if u["bot"] == true {
        return Err(AppError::Forbidden("A human account is required".into()));
    }
    if u["disabled"] == true {
        return Err(events::deactivated());
    }
    Ok(())
}
/// 開発者・管理者だけが読める記録（履歴・資格情報の一覧）の確認。[`can_manage`] と同じ判定だが、
/// 行をロックしない。読み取りだけの要求を、同じ App への並行した要求や管理操作と直列にしないため。
/// 資格情報が使える条件。受け付け（[`Principal`] の抽出）と、書き込みのコミット前の確認（[`live_credential`]）で
/// 同じ条件を使い、両者が食い違わないようにする。失効・期限切れでなく、インストールが有効で、App が installed
/// （停止・削除でない）で、トークンの scope がインストールの scope に含まれ、トークンの利用者（ユーザー代理なら
/// その利用者、Bot トークンなら Bot の利用者）が停止されていないこと。期限は今の時刻（`clock_timestamp()`）で判定する。
const LIVE_CREDENTIAL: &str = "FROM app_credentials t JOIN app_installations i ON i.id=t.installation_id JOIN apps a ON a.id=i.app_id WHERE t.revoked_at IS NULL AND t.expires_at>clock_timestamp() AND i.active AND a.status='installed' AND i.revision=a.revision AND t.scopes::jsonb <@ i.scopes::jsonb AND NOT EXISTS(SELECT 1 FROM users u WHERE u.id=COALESCE(t.user_id,a.bot_user_id) AND u.is_deactivated)";

#[cfg(test)]
async fn test_reapprove(db: &mut toasty::Db, id: &str) -> anyhow::Result<()> {
    for active in [false, true] {
        toasty::sql::statement("UPDATE app_installations SET active=$2 WHERE app_id=$1")
            .bind(id)
            .bind(active)
            .exec(&mut *db)
            .await?;
    }
    Ok(())
}

#[cfg(test)]
async fn test_ui_installation(tx: &mut toasty::Transaction<'_>, id: &str) -> anyhow::Result<()> {
    for statement in [
        "INSERT INTO apps(id,owner_id,bot_user_id,name,status) VALUES($1,$1,$1,$1,'installed')",
        r#"INSERT INTO app_installations(id,app_id,scopes,revision) VALUES($1,$1,'["ui:write"]',1)"#,
    ] {
        toasty::sql::statement(statement)
            .bind(id)
            .exec(&mut *tx)
            .await?;
    }
    Ok(())
}

async fn session_active(
    tx: &mut toasty::Transaction<'_>,
    credential: &str,
    revision: &str,
) -> Result<bool, AppError> {
    let sql = format!(
        "SELECT json_build_object('ok',EXISTS(SELECT 1 {LIVE_CREDENTIAL} AND t.id=$1 AND i.revision::text=$2))::text"
    );
    Ok(one(tx, &sql, &[credential, revision]).await?["ok"] == true)
}

/// [`LIVE_CREDENTIAL`] のうち、App の承認だけが欠けている資格情報（設定の変更で `draft`・`pending` になり、再承認を
/// 待っている App）。失効・期限切れ・無効化（`disabled` は資格情報を失効させる）・利用者の停止は含めない。
/// 標準 App は scope を狭めない再承認で同じ資格情報が使えるようになるので、恒久的な拒否（401）と分けて
/// [`pending_approval`]（403）を返す（docs/apps.md の「標準 App」）。
pub(crate) const AWAITING_APPROVAL: &str = "FROM app_credentials t JOIN app_installations i ON i.id=t.installation_id JOIN apps a ON a.id=i.app_id WHERE t.revoked_at IS NULL AND i.active AND a.status IN('draft','pending') AND t.scopes::jsonb <@ i.scopes::jsonb AND NOT EXISTS(SELECT 1 FROM users u WHERE u.id=COALESCE(t.user_id,a.bot_user_id) AND u.is_deactivated)";

/// 資格情報は有効だが、App が再承認を待っている（403 `APP_PENDING_APPROVAL`）。資格情報は失効していないので、
/// App は更新トークンを捨てずに待ち、承認の後に同じ資格情報で使い直せる（承認で失効したときは 401 になる）。
pub(crate) fn pending_approval() -> AppError {
    AppError::Coded {
        status: axum::http::StatusCode::FORBIDDEN,
        code: "APP_PENDING_APPROVAL",
        message:
            "The app is awaiting approval; keep the credentials and retry after it is approved"
                .into(),
        extra: serde_json::Map::new(),
    }
}

const SCOPED_CREDENTIAL_FILTER: &str = "AND t.id=$1
    AND t.scopes::jsonb ?& string_to_array($3,',')
    AND i.scopes::jsonb ?& string_to_array($3,',')";

fn scoped_credential_lookup() -> String {
    // 主キーで候補を確定してから installation_id を比較する。generic plan で同じ
    // インストールの資格情報をまとめて走査しないよう CTE をインライン化しない。
    format!(
        "WITH authorized AS MATERIALIZED (
            SELECT t.installation_id {LIVE_CREDENTIAL} {SCOPED_CREDENTIAL_FILTER}
        )"
    )
}

/// 資格情報 `credential`（インストール `installation` のもの）が今も [`LIVE_CREDENTIAL`] を満たし、トークンとインストールの
/// 両方が `scopes` をすべて持つか（違えば受け付けのときと同じ 401）。書き込みの最後の文の後・コミットの前に呼び、
/// ロック・トリガー・外部キーの検査を待つ間に、失効・再承認・App の無効化・利用者の停止がコミットしていれば書き込まない。
/// 資格情報・インストール・App・利用者の主キーの 1 行ずつ。
pub async fn live_credential(
    tx: &mut toasty::Transaction<'_>,
    credential: &str,
    installation: &str,
    scopes: &[&str],
) -> Result<(), AppError> {
    let scopes = scopes.join(",");
    let lookup = scoped_credential_lookup();
    let live = query(
        tx,
        &format!("{lookup} SELECT '{{}}'::text FROM authorized WHERE installation_id=$2"),
        &[credential, installation, &scopes],
    )
    .await?;
    if live.is_empty() {
        return Err(AppError::Unauthorized(
            "Invalid or expired app token".into(),
        ));
    }
    Ok(())
}

pub async fn can_view(
    tx: &mut toasty::Transaction<'_>,
    state: &AppState,
    actor: &AuthUser,
    id: &str,
) -> Result<Value, AppError> {
    human(tx, actor).await?;
    let app = one(
        tx,
        "SELECT row_to_json(a)::text FROM apps a WHERE id=$1",
        &[id],
    )
    .await?;
    require_manager(tx, state, actor, &app).await?;
    Ok(app)
}
/// 呼び出した利用者の、その App に対する役割。権限判定（`owner_id` の比較を含む）はここに集約し、
/// 一覧・詳細・各 API・メトリクスで同じ結果になるようにする。一覧の SQL は [`ROLE_SQL`] で同じ順に判定する。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum AppRole {
    Owner,
    Admin,
    Collaborator,
}
impl AppRole {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Owner => "owner",
            Self::Admin => "admin",
            Self::Collaborator => "collaborator",
        }
    }
    /// `can_manage` が `app["role"]` に入れた値から戻す（管理者でないときは到達しない）。
    pub fn from_str_value(value: &Value) -> Self {
        match value.as_str() {
            Some("owner") => Self::Owner,
            Some("admin") => Self::Admin,
            _ => Self::Collaborator,
        }
    }
    /// App の削除と、コラボレーターの追加・削除は、開発者と管理者だけができる。
    /// コラボレーターができるのは設定・トークン・配信・履歴など、日々の管理まで。
    pub fn can_administer(self) -> bool {
        self != Self::Collaborator
    }
}
/// [`AppRole`] を一覧の SQL で求める式（`apps` の別名 `a`、`$1`=利用者、`$2`=管理者か）。NULL は役割なし。
pub const ROLE_SQL: &str = "CASE WHEN a.owner_id=$1 THEN 'owner' WHEN $2::boolean THEN 'admin' WHEN EXISTS(SELECT 1 FROM app_collaborators c WHERE c.app_id=a.id AND c.user_id=$1) THEN 'collaborator' END";
pub async fn app_role(
    tx: &mut toasty::Transaction<'_>,
    state: &AppState,
    actor: &AuthUser,
    app: &Value,
) -> Result<Option<AppRole>, AppError> {
    if app["owner_id"] == actor.id {
        return Ok(Some(AppRole::Owner));
    }
    if crate::auth::rbac::is_workspace_admin(tx, &actor.id, state.config.dev_auth_enabled).await? {
        return Ok(Some(AppRole::Admin));
    }
    let id = app["id"].as_str().unwrap_or_default();
    let found = query(
        tx,
        "SELECT '{}'::text FROM app_collaborators WHERE app_id=$1 AND user_id=$2",
        &[id, actor.id.as_str()],
    )
    .await?;
    Ok((!found.is_empty()).then_some(AppRole::Collaborator))
}
/// App を管理できるか（開発者・管理者・コラボレーター）。
pub async fn is_manager(
    tx: &mut toasty::Transaction<'_>,
    state: &AppState,
    actor: &AuthUser,
    app: &Value,
) -> Result<bool, AppError> {
    Ok(app_role(tx, state, actor, app).await?.is_some())
}
async fn require_manager(
    tx: &mut toasty::Transaction<'_>,
    state: &AppState,
    actor: &AuthUser,
    app: &Value,
) -> Result<AppRole, AppError> {
    app_role(tx, state, actor, app).await?.ok_or_else(|| {
        AppError::Forbidden(
            "Only the developer, an administrator or a collaborator can manage this app".into(),
        )
    })
}
pub async fn can_manage(
    tx: &mut toasty::Transaction<'_>,
    state: &AppState,
    actor: &AuthUser,
    id: &str,
) -> Result<Value, AppError> {
    human(tx, actor).await?;
    let mut app = one(
        tx,
        "SELECT row_to_json(a)::text FROM apps a WHERE id=$1 FOR NO KEY UPDATE",
        &[id],
    )
    .await?;
    let role = require_manager(tx, state, actor, &app).await?;
    app["role"] = Value::from(role.as_str());
    let _ = query(
        tx,
        "SELECT json_build_object('id',id)::text FROM app_installations WHERE app_id=$1 FOR NO KEY UPDATE",
        &[id],
    )
    .await?;
    Ok(app)
}

/// Serialize mutable authorization without blocking event/audit foreign-key references.
pub async fn lock_installation(tx: &mut toasty::Transaction<'_>, id: &str) -> Result<(), AppError> {
    one(
        tx,
        "SELECT json_build_object('id',id)::text FROM app_installations WHERE id=$1 FOR NO KEY UPDATE",
        &[id],
    )
    .await?;
    Ok(())
}
pub async fn lock_app_installation(
    tx: &mut toasty::Transaction<'_>,
    app: &str,
) -> Result<(), AppError> {
    one(
        tx,
        "SELECT json_build_object('id',id)::text FROM app_installations WHERE app_id=$1 FOR NO KEY UPDATE",
        &[app],
    )
    .await?;
    Ok(())
}

#[derive(Clone, Debug)]
pub struct Principal {
    revision: String,
    pub credential_id: String,
    pub installation_id: String,
    pub app_id: String,
    pub user_id: String,
    pub bot_user_id: String,
    pub scopes: Vec<String>,
    pub manifest: Manifest,
    pub delegated: bool,
}
// 共通のメンバー確認。投稿後の再認可は同じ述語を資格情報確認と一緒に評価する。
const CHANNEL_ACCESS_FIELDS: &str = "
    'allowed', EXISTS(
        SELECT 1 FROM channels c JOIN channel_user cu ON cu.channel_id=c.id
        WHERE c.id=requested.id AND c.deleted_at IS NULL
          AND (NOT requested.for_write OR c.archive_at IS NULL)
          AND cu.user_id=requested.user_id
    ),
    'encrypted', EXISTS(SELECT 1 FROM channels WHERE id=requested.id AND encrypted)";

impl Principal {
    pub fn require(&self, scope: &str) -> Result<(), AppError> {
        if self.scopes.iter().any(|s| s == scope) {
            Ok(())
        } else {
            Err(AppError::Forbidden(format!("Missing scope: {scope}")))
        }
    }
    pub async fn authorize_locked(
        &self,
        tx: &mut toasty::Transaction<'_>,
        scope: &str,
    ) -> Result<(), AppError> {
        self.require(scope)?;
        lock_installation(tx, &self.installation_id).await?;
        self.require_live(tx, scope).await
    }
    /// トークンが今も有効で、インストールと App が有効で、`scope` を持つか（違えば 401）。ロックは取らない。
    /// [`Principal::authorize_locked`] がインストールのロックの後に呼ぶほか、書き込みの最後の文の後・コミットの前に
    /// 呼び、ロック・トリガー・外部キーの検査を待つ間に再承認・無効化・失効がコミットしていれば書き込まない。
    /// 404 にすると、App がトークンの失効と対象が無いことを区別できないので、受け付けのときと同じ 401 にする。
    pub async fn require_live(
        &self,
        tx: &mut toasty::Transaction<'_>,
        scope: &str,
    ) -> Result<(), AppError> {
        live_credential(tx, &self.credential_id, &self.installation_id, &[scope]).await
    }
    pub fn actor(&self) -> AuthUser {
        AuthUser {
            id: self.user_id.clone(),
            user_name: String::new(),
            display_name: String::new(),
        }
    }
    pub async fn channel(
        &self,
        tx: &mut toasty::Transaction<'_>,
        id: &str,
        write: bool,
    ) -> Result<(), AppError> {
        self.channel_with(tx, id, write, false).await
    }
    /// [`Principal::channel`] と同じだが、暗号化チャンネルでも、メンバーが許可した Bot の端末
    /// （委任でない、`e2ee:device` を持つボットのトークン）には通す（#366）。
    ///
    /// 暗号文だけを扱う経路（メッセージの作成、編集、削除、リアクション、退出）だけが使う。
    /// 平文の要求は、その先の暗号化チャンネルの検証（`E2EE_PLAINTEXT_FORBIDDEN` など）と DB のトリガーで止まる。
    pub async fn e2ee_channel(
        &self,
        tx: &mut toasty::Transaction<'_>,
        id: &str,
        write: bool,
    ) -> Result<(), AppError> {
        self.channel_with(tx, id, write, true).await
    }
    /// 委任でない、`e2ee:device` を持つボットのトークンか（#366）。
    pub fn is_bot_device(&self) -> bool {
        !self.delegated
            && self.user_id == self.bot_user_id
            && self.scopes.iter().any(|s| s == E2EE_DEVICE_SCOPE)
    }
    /// Recheck a write after waiting for locks or triggers.
    async fn recheck_channel_write(
        &self,
        tx: &mut toasty::Transaction<'_>,
        channel: &str,
        scopes: &[&str],
    ) -> Result<(), AppError> {
        let lookup = scoped_credential_lookup();
        let value = one(
            tx,
            &format!(
                "{lookup},
                 awaiting_approval AS MATERIALIZED (
                     SELECT t.installation_id {AWAITING_APPROVAL} {SCOPED_CREDENTIAL_FILTER}
                     AND t.expires_at>clock_timestamp()
                 )
                 SELECT json_build_object(
                     'credential', CASE
                         WHEN EXISTS(SELECT 1 FROM authorized WHERE installation_id=$2) THEN 'live'
                         WHEN EXISTS(SELECT 1 FROM awaiting_approval WHERE installation_id=$2) THEN 'pending'
                         ELSE 'invalid'
                     END,
                     {CHANNEL_ACCESS_FIELDS}
                 )::text
                 FROM (VALUES ($4::text,$5::text,true)) AS requested(id,user_id,for_write)"
            ),
            &[
                &self.credential_id,
                &self.installation_id,
                &scopes.join(","),
                channel,
                &self.user_id,
            ],
        )
        .await?;
        match value["credential"].as_str() {
            Some("live") => self.require_channel_access(&value, false),
            Some("pending") => Err(pending_approval()),
            _ => Err(AppError::Unauthorized(
                "Invalid or expired app token".into(),
            )),
        }
    }

    async fn channel_with(
        &self,
        tx: &mut toasty::Transaction<'_>,
        id: &str,
        write: bool,
        allow_bot_device: bool,
    ) -> Result<(), AppError> {
        let value = one(
            tx,
            &format!(
                "SELECT json_build_object(
                    {CHANNEL_ACCESS_FIELDS},
                    'granted', EXISTS(SELECT 1 FROM e2ee_bot_grants WHERE channel_id=requested.id AND bot_user_id=requested.user_id)
                )::text
                FROM (VALUES ($1::text,$2::text,$3::boolean)) AS requested(id,user_id,for_write)"
            ),
            &[id, &self.user_id, if write { "true" } else { "false" }],
        )
        .await?;
        self.require_channel_access(&value, allow_bot_device)
    }

    fn require_channel_access(
        &self,
        value: &Value,
        allow_bot_device: bool,
    ) -> Result<(), AppError> {
        if value["allowed"] != true {
            return Err(AppError::NotFound("Channel not found".into()));
        }
        // 暗号化チャンネルは、ボットのトークンも委任トークンも読み書きできない（#358）。
        // 委任トークンはチャンネルに参加しないままユーザーの権限で動くので、参加の禁止だけでは止まらない。
        // 存在を隠すため、見えるチャンネルのときだけ 403 にする。
        // 例外は、メンバーが許可して参加した Bot の端末の、暗号文だけを扱う経路（#366）。
        if value["encrypted"] == true
            && !(allow_bot_device && self.is_bot_device() && value["granted"] == true)
        {
            return Err(crate::routes::e2ee_channels::apps_forbidden());
        }
        Ok(())
    }
}
async fn rejected_credential(
    tx: &mut toasty::Transaction<'_>,
    token_hash: &str,
) -> Result<AppError, AppError> {
    let waiting=query(tx,&format!("SELECT '{{}}'::text {AWAITING_APPROVAL} AND t.token_hash=$1 AND t.expires_at>clock_timestamp()"), &[token_hash]).await?;
    Ok(if waiting.is_empty() {
        AppError::Unauthorized("Invalid or expired app token".into())
    } else {
        pending_approval()
    })
}

impl FromRequestParts<AppState> for Principal {
    type Rejection = AppError;
    async fn from_request_parts(parts: &mut Parts, state: &AppState) -> Result<Self, AppError> {
        let token = parts
            .headers
            .get("authorization")
            .and_then(|v| v.to_str().ok())
            .and_then(|s| s.strip_prefix("Bearer "))
            .filter(|s| s.starts_with("zoo_at_"))
            .ok_or_else(|| AppError::Unauthorized("An app access token is required".into()))?;
        let mut db = state.db.clone();
        let mut tx = db.transaction().await?;
        let token_hash = hash(token);
        let rows=query(&mut tx,&format!("SELECT json_build_object('credential_id',t.id,'revision',i.revision::text,'installation_id',i.id,'app_id',a.id,'user_id',COALESCE(t.user_id,a.bot_user_id),'bot_user_id',a.bot_user_id,'scopes',t.scopes::jsonb,'manifest',i.manifest::jsonb,'delegated',t.user_id IS NOT NULL,'rate_limit',i.rate_limit_per_minute)::text {LIVE_CREDENTIAL} AND t.token_hash=$1"),&[&token_hash]).await?;
        let Some(v) = rows.first() else {
            return Err(rejected_credential(&mut tx, &token_hash).await?);
        };
        let count=one(&mut tx,"INSERT INTO app_rate_limits(installation_id,window_start,requests) VALUES($1,date_trunc('minute',now()),1) ON CONFLICT(installation_id,window_start) DO UPDATE SET requests=app_rate_limits.requests+1 RETURNING json_build_object('requests',requests)::text",&[v["installation_id"].as_str().unwrap()]).await?;
        // A concurrent request can hold the rate-limit row across a revocation.
        let revision = v["revision"].as_str().unwrap();
        let credential = v["credential_id"].as_str().unwrap();
        if !session_active(&mut tx, credential, revision).await? {
            return Err(rejected_credential(&mut tx, &token_hash).await?);
        }
        tx.commit().await?;
        let limit = v["rate_limit"]
            .as_u64()
            .unwrap_or(u64::from(DEFAULT_RATE_LIMIT_PER_MINUTE));
        if count["requests"].as_u64().unwrap_or(0) > limit {
            return Err(AppError::RateLimited);
        }
        Ok(Self {
            credential_id: credential.into(),
            revision: revision.into(),
            installation_id: v["installation_id"].as_str().unwrap().into(),
            app_id: v["app_id"].as_str().unwrap().into(),
            user_id: v["user_id"].as_str().unwrap().into(),
            bot_user_id: v["bot_user_id"].as_str().unwrap().into(),
            scopes: serde_json::from_value(v["scopes"].clone())
                .map_err(|e| AppError::Internal(e.into()))?,
            manifest: serde_json::from_value(v["manifest"].clone())
                .map_err(|e| AppError::Internal(e.into()))?,
            delegated: v["delegated"].as_bool().unwrap_or(false),
        })
    }
}
pub async fn mint(
    tx: &mut toasty::Transaction<'_>,
    installation: &str,
    user: Option<&str>,
    scopes: &Value,
) -> Result<Value, AppError> {
    lock_installation(tx, installation).await?;
    one(tx,"SELECT '{}'::text FROM app_installations i JOIN apps a ON a.id=i.app_id WHERE i.id=$1 AND i.active AND a.status='installed' AND $2::jsonb <@ i.scopes::jsonb AND ($3='' OR EXISTS(SELECT 1 FROM users WHERE id=$3 AND NOT is_deactivated))",&[installation,&scopes.to_string(),user.unwrap_or("")]).await?;
    let access = secret("zoo_at_");
    let refresh = secret("zoo_rt_");
    toasty::sql::statement("INSERT INTO app_credentials(id,installation_id,user_id,token_hash,refresh_hash,scopes,expires_at) VALUES($1,$2,NULLIF($3,''),$4,$5,$6,now()+interval '1 hour')")
        .bind(uuid::Uuid::new_v4().to_string()).bind(installation).bind(user.unwrap_or("")).bind(hash(&access)).bind(hash(&refresh)).bind(scopes.to_string()).exec(tx).await?;
    Ok(
        json!({"access_token":access,"refresh_token":refresh,"expires_in":3600,"token_type":"Bearer","scopes":scopes}),
    )
}

/// Human DM creation checks the approved installation, not merely is_bot.
pub async fn bot_can_chat(db: &mut toasty::Db, user: &str) -> Result<bool, AppError> {
    let mut tx = db.transaction().await?;
    Ok(one(&mut tx,"SELECT json_build_object('ok',EXISTS(SELECT 1 FROM apps a JOIN app_installations i ON i.app_id=a.id WHERE a.bot_user_id=$1 AND a.status='installed' AND i.active AND COALESCE((i.manifest::jsonb->>'dm_enabled')::boolean,false) AND NOT COALESCE((i.manifest::jsonb->>'notification_only')::boolean,false)))::text",&[user]).await?["ok"]==true)
}

/// ETagで再検証させるハンドラー（絵文字一覧）が付ける値。`no_store` はこの値だけを上書きしない。
pub const REVALIDATE: &str = "private, no-cache";

/// App API（`/api/apps/v1/*`）で、axum の抽出（`Json`・`Query`・`Path`）がハンドラーの前に返す既定の拒否
/// （必須項目の欠落・未知の項目・型の不一致の 422、Content-Type の誤りの 415、壊れた JSON などの text/plain の
/// 400）を、OpenAPI どおりの 400 と JSON の `Error`（`{"error": …}`）にそろえる。入力の検査（必須・未知の項目、
/// 型）は各ハンドラーの型のまま保ち、応答の形だけを変える。ハンドラーが返す誤り（JSON）は変えない。
///
/// 作り直した応答にも、元の応答のヘッダー（本文の種類と長さを除く）を残し、[`no_store`] を適用する。どのルートにも
/// 一致しない `/api/apps/v1/*`（404・405）など、`Cache-Control` の無い応答には `private, no-store` を付ける
/// （ルートが付けた値は変えない）。
pub async fn app_api_rejections(
    request: axum::extract::Request,
    next: axum::middleware::Next,
) -> axum::response::Response {
    use axum::http::{StatusCode, header};
    let app_api = request.uri().path().starts_with("/api/apps/v1/");
    let response = next.run(request).await;
    if !app_api {
        return response;
    }
    let rejection = matches!(
        response.status(),
        StatusCode::BAD_REQUEST
            | StatusCode::UNPROCESSABLE_ENTITY
            | StatusCode::UNSUPPORTED_MEDIA_TYPE
    ) && response
        .headers()
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .is_some_and(|v| v.starts_with("text/plain"));
    if !rejection {
        if response.headers().contains_key(header::CACHE_CONTROL) {
            return response;
        }
        return no_store(response).await;
    }
    let (parts, body) = response.into_parts();
    // 拒否の本文は短い説明文（どの項目が誤りか）。上限を超える本文は拒否ではないので、そのまま返さず文言を固定する。
    let message = match axum::body::to_bytes(body, 16 * 1024).await {
        Ok(bytes) if !bytes.is_empty() => String::from_utf8_lossy(&bytes).into_owned(),
        _ => "Invalid request".to_owned(),
    };
    let mut converted = axum::response::IntoResponse::into_response(AppError::BadRequest(message));
    let own: Vec<_> = converted.headers().keys().cloned().collect();
    for (name, value) in parts.headers.iter() {
        if name != header::CONTENT_TYPE && name != header::CONTENT_LENGTH && !own.contains(name) {
            converted.headers_mut().append(name, value.clone());
        }
    }
    no_store(converted).await
}
pub async fn no_store(mut response: axum::response::Response) -> axum::response::Response {
    if response
        .headers()
        .get("cache-control")
        .is_some_and(|value| value == REVALIDATE)
    {
        return response;
    }
    response.headers_mut().insert(
        "cache-control",
        axum::http::HeaderValue::from_static("private, no-store"),
    );
    response
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn validates_privileged_configuration() {
        let m: Manifest = serde_json::from_value(json!({"events":["message.created"]})).unwrap();
        assert!(m.validate().is_err());
        let m: Manifest = serde_json::from_value(
            json!({"scopes":["messages:read"],"events":["message.created"]}),
        )
        .unwrap();
        assert!(m.validate().is_ok());
        assert!(validate_https("https://user:pass@example.com").is_err());
        let m: Manifest =
            serde_json::from_value(json!({"command_availability":"workspace"})).unwrap();
        assert!(m.validate().is_err());
        let m: Manifest = serde_json::from_value(
            json!({"scopes":["messages:read.addressed"],"command_availability":"workspace"}),
        )
        .unwrap();
        assert!(m.validate().is_ok());
        assert!(
            serde_json::from_value::<Manifest>(json!({"command_availability":"everywhere"}))
                .is_err()
        );
        // 既定値は保存しない（旧 backend が読めなくならないように）
        let joined = serde_json::to_value(Manifest::default()).unwrap();
        assert!(joined.get("command_availability").is_none());
        assert_eq!(
            serde_json::to_value(m).unwrap()["command_availability"],
            "workspace"
        );
        assert!(validate_https("http://example.com").is_err());
        let m: Manifest =
            serde_json::from_value(json!({"scopes":["messages:write.unjoined"]})).unwrap();
        assert!(m.validate().is_err());
        let m: Manifest =
            serde_json::from_value(json!({"scopes":["messages:write","messages:write.unjoined"]}))
                .unwrap();
        assert!(m.validate().is_ok());
    }
}

fn resource_not_found() -> AppError {
    AppError::NotFound("App resource not found".into())
}

impl From<citadel_core::ResourceError> for AppError {
    fn from(error: citadel_core::ResourceError) -> Self {
        match error {
            citadel_core::ResourceError::Database(error) => error.into(),
            error => Self::Internal(error.into()),
        }
    }
}

impl From<citadel_media::ResourceError> for AppError {
    fn from(error: citadel_media::ResourceError) -> Self {
        match error {
            citadel_media::ResourceError::Database(error) => error.into(),
            error => Self::Internal(error.into()),
        }
    }
}
