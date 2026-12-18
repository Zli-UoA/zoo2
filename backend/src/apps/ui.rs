use super::*;
use axum::{
    Json, Router,
    extract::{Path, Query, State},
    routing::{get, post},
};
pub fn router() -> Router<AppState> {
    Router::new()
        .route("/api/apps/{id}/invoke", post(invoke))
        .route("/api/app-surfaces", get(private_surfaces))
        .route("/api/app-surfaces/{id}", axum::routing::delete(dismiss))
        .route("/api/app-responses/{token}", post(respond))
        .route("/api/apps/commands", get(commands))
        .route("/api/apps/commands/{name}", post(command))
        .route("/api/apps/v1/messages/{id}/unfurls", post(unfurl))
        .route("/api/apps/{id}/surfaces", get(surfaces))
        .route("/api/apps/v1/surfaces", post(publish))
        .route("/api/apps/v1/messages/{id}/blocks", post(blocks))
        .route("/api/apps/v1/messages/{id}/components", post(blocks))
        .route("/api/apps/v1/options/{id}", post(provide_options))
        .route("/api/apps/v1/uploads/{id}/download", get(submitted_file))
        .route("/api/apps/{id}/options/{request}", get(requested_options))
        .layer(axum::middleware::map_response(super::no_store))
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case", deny_unknown_fields)]
pub enum Block {
    Card {
        card: crate::cards::MessageCard,
    },
    Text {
        text: String,
    },
    Button {
        action_id: String,
        label: String,
        #[serde(default)]
        value: String,
    },
    Input {
        action_id: String,
        label: String,
        #[serde(default)]
        required: bool,
    },
    Select {
        action_id: String,
        label: String,
        options: Vec<String>,
    },
}
pub fn validate_blocks(value: &Value) -> Result<(), AppError> {
    let blocks: Vec<Block> = serde_json::from_value(value.clone())
        .map_err(|_| AppError::BadRequest("Invalid block document".into()))?;
    if blocks.len() > 50 || value.to_string().len() > 32768 {
        return Err(AppError::BadRequest("Block document too large".into()));
    }
    let mut ids = std::collections::HashSet::new();
    for block in blocks {
        let (id, label) = match block {
            Block::Card { card } => {
                card.encode()?;
                continue;
            }
            Block::Text { text } => {
                if text.chars().count() > 4000 {
                    return Err(AppError::BadRequest("Block text too long".into()));
                }
                continue;
            }
            Block::Button {
                action_id, label, ..
            }
            | Block::Input {
                action_id, label, ..
            } => (action_id, label),
            Block::Select {
                action_id,
                label,
                options,
            } => {
                if options.is_empty()
                    || options.len() > 100
                    || options.iter().any(|s| s.chars().count() > 200)
                {
                    return Err(AppError::BadRequest("Invalid select options".into()));
                }
                (action_id, label)
            }
        };
        if id.is_empty()
            || id.len() > 80
            || !ids.insert(id)
            || label.is_empty()
            || label.chars().count() > 200
        {
            return Err(AppError::BadRequest(
                "Invalid action identifier or label".into(),
            ));
        }
    }
    Ok(())
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Publish {
    kind: String,
    user_id: String,
    channel_id: Option<String>,
    #[serde(default)]
    trigger_id: Option<String>,
    /// Slack Block Kit か、旧形式の Block 一覧
    #[serde(default)]
    blocks: Option<Value>,
    /// Discord Components V2 の部品
    #[serde(default)]
    components: Option<Value>,
    #[serde(default)]
    flags: Option<Value>,
    #[serde(default)]
    format: Option<String>,
    /// Bot が参加していないチャンネルへ一時メッセージを出すときの、利用者の操作のイベント
    /// （`{"event_id": ...}`。その利用者がそのチャンネルで起こした、初めて配信してから 15 分以内のもの）。
    /// 形の誤りは 400（型で受けるとハンドラーに届く前に 422 になるので、`Value` で受けて読む）。
    #[serde(default)]
    context: Option<Value>,
}

impl Publish {
    /// 部品の入力を 1 つの JSON にまとめる（[`crate::components::app`] が形式を見分ける）。
    fn document_input(&self) -> Value {
        let mut v = serde_json::Map::new();
        for (k, value) in [
            ("blocks", &self.blocks),
            ("components", &self.components),
            ("flags", &self.flags),
        ] {
            if let Some(value) = value {
                v.insert(k.into(), value.clone());
            }
        }
        if let Some(f) = &self.format {
            v.insert("format".into(), Value::from(f.as_str()));
        }
        Value::Object(v)
    }
}

/// 旧形式の入力には、廃止予定であることをヘッダーで知らせる。
fn deprecation(format: crate::components::Format) -> axum::http::HeaderMap {
    let mut h = axum::http::HeaderMap::new();
    if format == crate::components::Format::Legacy {
        h.insert("deprecation", axum::http::HeaderValue::from_static("true"));
        h.insert(
            "link",
            axum::http::HeaderValue::from_static(
                "<https://github.com/Zli-UoA/zoo2/blob/main/docs/apps.md>; rel=\"deprecation\"",
            ),
        );
    }
    h
}

/// 旧形式の入力の Block 一覧（`[..]` か `{"blocks":[..]}`）。旧形式でなければ None。
fn legacy_input(value: &Value, format: crate::components::Format) -> Option<Value> {
    (format == crate::components::Format::Legacy).then(|| match value {
        Value::Array(_) => value.clone(),
        _ => value.get("blocks").cloned().unwrap_or(Value::Null),
    })
}

/// `app_ui.document` に保存する形。旧形式の入力なら `blocks` も残し、移行前の Web（`document.blocks` を
/// 描画する）でも表示・操作できるようにする。新しいクライアントは `components` を読む。
fn surface_document(doc: &crate::components::Document, legacy: Option<Value>) -> String {
    let mut v = serde_json::to_value(doc).expect("document serializes");
    if let (Some(blocks), Value::Object(map)) = (legacy, &mut v) {
        map.insert("blocks".into(), blocks);
    }
    v.to_string()
}

/// 保存した文書（app_ui.document か messages.components、旧形式の app_blocks）を部品の木として読む。
pub fn load_document(stored: &Value, modal: bool) -> crate::components::Document {
    if stored.get("components").is_some() {
        serde_json::from_value(stored.clone()).unwrap_or_default()
    } else {
        zoo_components::legacy::blocks(stored.get("blocks").unwrap_or(&Value::Null), modal)
    }
}
async fn publish(
    State(s): State<AppState>,
    p: Principal,
    Json(b): Json<Publish>,
) -> Result<(axum::http::HeaderMap, Json<Value>), AppError> {
    p.require("ui:write")?;
    let cx = match b.kind.as_str() {
        "home" => crate::components::Context::Home,
        "modal" => crate::components::Context::Modal,
        "ephemeral" => crate::components::Context::Ephemeral,
        _ => return Err(AppError::BadRequest("Invalid surface kind".into())),
    };
    let (doc, format) = crate::components::app(&b.document_input(), cx, "app_surface")?;
    if p.delegated && b.user_id != p.user_id {
        return Err(AppError::Forbidden(
            "Cannot publish private UI for another user".into(),
        ));
    }
    let context = b
        .context
        .clone()
        .map(serde_json::from_value::<super::grants::PostContext>)
        .transpose()
        .map_err(|_| bad("Invalid context"))?;
    // 表示の根拠は利用者の操作のイベントだけ（投稿グラントは投稿用で、表示には使えない）。
    if context.as_ref().is_some_and(|c| c.grant_id.is_some()) {
        return Err(AppError::BadRequest(
            "context for surfaces takes only event_id".into(),
        ));
    }
    let mut db = s.db.clone();
    let mut tx = db.transaction().await?;
    p.authorize_locked(&mut tx, "ui:write").await?;
    // Bot が参加していないチャンネルへの一時メッセージの根拠（イベント）。コミットの前にもう一度確かめる。
    let mut interaction: Option<String> = None;
    // Bot が参加していないチャンネルへの画面か（コミットの前のアクセスの確認を、受け付けと同じ経路で行う）。
    let mut addressed = false;
    if let Some(channel) = &b.channel_id {
        match p.channel(&mut tx, channel, true).await {
            Ok(()) => {
                one(&mut tx,"SELECT json_build_object('id',user_id)::text FROM channel_user WHERE channel_id=$1 AND user_id=$2",&[channel,&b.user_id]).await?;
            }
            // Bot が参加していないチャンネル: messages:read.addressed の App で、相手がそのチャンネルを見られ
            // （app_addressed_access）、相手自身の操作に答えるときだけ。モーダルは下の trigger_id（相手と
            // チャンネルに結び付く）が、一時メッセージは context.event_id が、その操作を示す。
            //
            // 根拠（一時メッセージのイベント・モーダルの trigger）を、チャンネルの状態より先に確かめる。根拠の
            // 無い要求は、チャンネルの有無・公開範囲・暗号化・相手が見られるかに関わらず、同じ 404 にする
            // （応答の違いからチャンネルを探らせない）。ホームはチャンネルを持たないので、ここには来させない。
            Err(AppError::NotFound(_)) if !p.delegated => {
                let hidden = || AppError::NotFound("Channel not found".into());
                match b.kind.as_str() {
                    "ephemeral" => {
                        // 保存した ID の表記（小文字のハイフン区切り）にそろえて照合する。
                        let event = context
                            .as_ref()
                            .and_then(|c| c.event_id.as_deref())
                            .and_then(|id| uuid::Uuid::parse_str(id).ok())
                            .map(|id| id.hyphenated().to_string())
                            .ok_or_else(hidden)?;
                        super::grants::require_interaction(
                            &mut tx,
                            &p.installation_id,
                            &event,
                            channel,
                            &b.user_id,
                        )
                        .await?;
                        interaction = Some(event);
                    }
                    "modal" => {
                        let trigger = b.trigger_id.as_deref().unwrap_or_default();
                        let found = query(&mut tx,"SELECT '{}'::text FROM app_ui WHERE id=$1 AND installation_id=$2 AND user_id=$3 AND kind='trigger' AND expires_at>clock_timestamp() AND channel_id=$4",&[trigger,&p.installation_id,&b.user_id,channel]).await?;
                        if found.is_empty() {
                            return Err(hidden());
                        }
                    }
                    _ => return Err(hidden()),
                }
                let access = one(&mut tx,"SELECT json_build_object('ok',app_addressed_access($1,$2,$3,'command.invoked'))::text",&[&p.installation_id,channel,&b.user_id]).await?;
                if access["ok"] != true {
                    return Err(hidden());
                }
                addressed = true;
            }
            Err(err) => return Err(err),
        }
    }
    if b.kind == "ephemeral" && b.channel_id.is_none() {
        return Err(AppError::BadRequest(
            "Ephemeral messages need a channel".into(),
        ));
    }
    // file upload は、利用者がチャンネルに上げた添付の ID を送る。ホーム (チャンネルを持たない) と、チャンネルのない
    // モーダルでは送信できないので、保存の時点で知らせる
    if (b.kind == "home" || b.channel_id.is_none())
        && doc
            .walk()
            .iter()
            .any(|c| matches!(c, crate::components::Component::FileUpload(_)))
    {
        return Err(AppError::BadRequest(
            "File uploads need a surface with a channel".into(),
        ));
    }
    // 消費した trigger の期限。保存の後・コミットの前に、今の時刻でもう一度比べる
    let mut trigger_expires = None;
    if b.kind == "modal" {
        let trigger = b
            .trigger_id
            .as_deref()
            .ok_or_else(|| AppError::BadRequest("A trigger is required".into()))?;
        let consumed = one(&mut tx,"DELETE FROM app_ui WHERE id=$1 AND installation_id=$2 AND user_id=$3 AND kind='trigger' AND expires_at>clock_timestamp() AND channel_id IS NOT DISTINCT FROM NULLIF($4,'') RETURNING json_build_object('expires_at',expires_at)::text",&[trigger,&p.installation_id,&b.user_id,b.channel_id.as_deref().unwrap_or("")]).await?;
        trigger_expires = consumed["expires_at"].as_str().map(str::to_owned);
    }
    let id = uuid::Uuid::new_v4().to_string();
    let sql = if b.kind == "home" {
        "INSERT INTO app_ui(id,installation_id,user_id,kind,document) VALUES($1,$2,$3,$4,$5) ON CONFLICT(installation_id,user_id) WHERE kind='home' DO UPDATE SET document=EXCLUDED.document,updated_at=now() RETURNING json_build_object('id',id)::text"
    } else {
        "INSERT INTO app_ui(id,installation_id,user_id,kind,document,channel_id,expires_at) VALUES($1,$2,$3,$4,$5,NULLIF($6,''),now()+interval '15 minutes') RETURNING json_build_object('id',id)::text"
    };
    let document = surface_document(&doc, legacy_input(&b.document_input(), format));
    let params = if b.kind == "home" {
        vec![
            id.as_str(),
            p.installation_id.as_str(),
            b.user_id.as_str(),
            b.kind.as_str(),
            document.as_str(),
        ]
    } else {
        vec![
            id.as_str(),
            p.installation_id.as_str(),
            b.user_id.as_str(),
            b.kind.as_str(),
            document.as_str(),
            b.channel_id.as_deref().unwrap_or(""),
        ]
    };
    let v = one(&mut tx, sql, &params).await?;
    // 最後の文（trigger の消費・画面の保存。外部キーの検査で待ちうる）の後、コミットの前に、トークンと一時メッセージの
    // 根拠の期限を今の時刻で確かめ直す（失効は 401、期限切れは 403。保存も消費もロールバックする）。
    p.require_live(&mut tx, "ui:write").await?;
    if let Some(channel) = &b.channel_id {
        // チャンネルへのアクセスも、受け付けと同じ経路で確かめ直す。待つ間にチャンネルが削除された・相手が
        // 見られなくなったときは、受け付けと同じ 404 にし、画面の保存も trigger の消費もロールバックする。
        let hidden = || AppError::NotFound("Channel not found".into());
        if addressed {
            let access = one(&mut tx,"SELECT json_build_object('ok',app_addressed_access($1,$2,$3,'command.invoked'))::text",&[&p.installation_id,channel,&b.user_id]).await?;
            if access["ok"] != true {
                return Err(hidden());
            }
        } else {
            p.channel(&mut tx, channel, true).await?;
            let member = query(
                &mut tx,
                "SELECT '{}'::text FROM channel_user WHERE channel_id=$1 AND user_id=$2",
                &[channel, &b.user_id],
            )
            .await?;
            if member.is_empty() {
                return Err(hidden());
            }
        }
    }
    // trigger は消費の DELETE で期限を見たが、その後の保存がチャンネルの行などを待つ間に期限を過ぎうる。
    // 期限を過ぎていれば、消費の時点で期限切れだったときと同じ 404 にし、保存も消費もロールバックする。
    if let Some(expires) = &trigger_expires {
        let live = one(
            &mut tx,
            "SELECT json_build_object('ok',$1::timestamptz>clock_timestamp())::text",
            &[expires],
        )
        .await?;
        if live["ok"] != true {
            return Err(AppError::NotFound("App resource not found".into()));
        }
    }
    if let (Some(event), Some(channel)) = (&interaction, &b.channel_id) {
        super::grants::require_interaction(&mut tx, &p.installation_id, event, channel, &b.user_id)
            .await?;
    }
    tx.commit().await?;
    Ok((deprecation(format), Json(v)))
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Invoke {
    kind: String,
    channel_id: Option<String>,
    name: Option<String>,
    surface_id: Option<String>,
    message_id: Option<String>,
    action_id: Option<String>,
    #[serde(default)]
    values: Value,
    /// 利用者の端末のタイムゾーン（IANA 名。例 `Asia/Tokyo`）。イベントの `data.client_timezone` に入る
    #[serde(default)]
    client_timezone: Option<String>,
    /// 利用者の表示言語（BCP 47。例 `ja`）。イベントの `data.client_locale` に入る
    #[serde(default)]
    client_locale: Option<String>,
}

/// 操作の種類ごとのイベント名（`app_addressed_access` に渡す名前と同じ）。
fn invocation_event(kind: &str) -> Option<&'static str> {
    Some(match kind {
        "command" => "command.invoked",
        "shortcut" => "shortcut.invoked",
        "home" => "home.opened",
        "action" => "action.invoked",
        "submit" => "view.submitted",
        "options" => "options.requested",
        _ => return None,
    })
}

/// クライアントが添えるタイムゾーン（IANA 名）と言語（BCP 47）。空は「送らなかった」とみなす。
/// 中身の正しさ（実在するタイムゾーンか）は App が確かめる。ここでは形だけを確かめて 400 にする。
fn client_context(
    timezone: Option<&str>,
    locale: Option<&str>,
) -> Result<(Option<String>, Option<String>), AppError> {
    let timezone = timezone.filter(|v| !v.is_empty());
    let locale = locale.filter(|v| !v.is_empty());
    if let Some(tz) = timezone
        && (tz.len() > 64
            || tz.starts_with('/')
            || tz.contains("..")
            || !tz
                .bytes()
                .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'/' | b'_' | b'-' | b'+')))
    {
        return Err(bad("Invalid client_timezone"));
    }
    if let Some(locale) = locale
        && (locale.len() > 35
            || !locale
                .bytes()
                .all(|c| c.is_ascii_alphanumeric() || c == b'-'))
    {
        return Err(bad("Invalid client_locale"));
    }
    Ok((timezone.map(str::to_owned), locale.map(str::to_owned)))
}

async fn invoke(
    State(s): State<AppState>,
    actor: AuthUser,
    Path(id): Path<String>,
    Json(b): Json<Invoke>,
) -> Result<Json<Value>, AppError> {
    if b.values.to_string().len() > 32768 {
        return Err(AppError::BadRequest("Input too large".into()));
    }
    let (client_timezone, client_locale) =
        client_context(b.client_timezone.as_deref(), b.client_locale.as_deref())?;
    let invoked = invocation_event(&b.kind).ok_or_else(|| bad("Unknown invocation"))?;
    let mut db = s.db.clone();
    let mut tx = db.transaction().await?;
    human(&mut tx, &actor).await?;
    lock_app_installation(&mut tx, &id).await?;
    let app=one(&mut tx,"SELECT json_build_object('installation',i.id,'bot',a.bot_user_id,'manifest',i.manifest::jsonb)::text FROM app_installations i JOIN apps a ON a.id=i.app_id WHERE a.id=$1 AND a.status='installed' AND i.active",&[&id]).await?;
    if let Some(channel) = &b.channel_id {
        // 暗号化チャンネルは、Bot が参加していても受け付けない（コマンドの文字や入力が平文で App に届くため）。
        // Bot と本人が参加しているチャンネル（これまでどおり）か、command_availability が workspace の App で、
        // 本人が見られる公開チャンネル（ゲストはメンバーのときだけ。非公開・暗号化・DM・アーカイブ済み・削除済みを
        // 除く。判定は app_addressed_access）。
        // 主キーで引く行が数件だけで、履歴の件数に依存しない。
        let access = one(&mut tx,"SELECT json_build_object('ok',EXISTS(SELECT 1 FROM channel_user me JOIN channel_user bot ON bot.channel_id=me.channel_id JOIN channels c ON c.id=me.channel_id WHERE me.channel_id=$1 AND me.user_id=$2 AND bot.user_id=$3 AND c.deleted_at IS NULL AND c.archive_at IS NULL AND NOT c.encrypted) OR app_addressed_access($4,$1,$2,$5))::text",&[channel,&actor.id,app["bot"].as_str().unwrap(),app["installation"].as_str().unwrap(),invoked]).await?;
        if access["ok"] != true {
            return Err(AppError::NotFound("Channel not found".into()));
        }
    }
    // App が `#チャンネル名` を、実行したチャンネルと突き合わせるための名前（DM・削除済みは出さない）。
    // 主キーで 1 行を引くだけで、履歴の件数に依存しない。
    let channel_name = match &b.channel_id {
        Some(channel) => one(&mut tx,"SELECT json_build_object('name',(SELECT channel_name FROM channels WHERE id=$1 AND NOT is_dm AND deleted_at IS NULL))::text",&[channel]).await?["name"].as_str().map(str::to_owned),
        None => None,
    };
    let manifest: Manifest = serde_json::from_value(app["manifest"].clone())
        .map_err(|e| AppError::Internal(e.into()))?;
    // action_id（custom_id）ごとの部品の番号（イベントの component_type）
    let mut component_kind: std::collections::HashMap<String, u16> =
        std::collections::HashMap::new();
    // メッセージのショートカットの対象。本文は渡さない（Bot が参加していないチャンネルでも使えるため）
    let mut shortcut_message: Option<Value> = None;
    let event_type = match b.kind.as_str() {
        "command" => {
            if b.channel_id.is_none()
                || !manifest
                    .commands
                    .contains(&b.name.clone().unwrap_or_default())
                || !manifest.scopes.iter().any(|s| s == "commands:read")
            {
                return Err(AppError::Forbidden("Command is not available".into()));
            }
            "command.invoked"
        }
        "shortcut" => {
            let names = if b.message_id.is_some() {
                &manifest.message_shortcuts
            } else {
                &manifest.shortcuts
            };
            if !names.contains(&b.name.clone().unwrap_or_default()) {
                return Err(AppError::Forbidden("Shortcut is not registered".into()));
            }
            if let Some(message) = &b.message_id {
                if !manifest.scopes.iter().any(|scope| scope == "messages:read") {
                    return Err(AppError::Forbidden(
                        "Message shortcuts require messages:read".into(),
                    ));
                }
                let channel = b.channel_id.as_deref().ok_or_else(|| {
                    AppError::BadRequest("Message shortcuts need channel_id".into())
                })?;
                let mut target = one(&mut tx,"SELECT json_build_object('id',id,'channel_id',channel_id,'user_id',user_id,'created_at',created_at)::text FROM messages WHERE id=$1 AND channel_id=$2 AND deleted_at IS NULL",&[message,channel]).await?;
                target["link"] = json!(format!("/channels/{channel}?message={message}"));
                shortcut_message = Some(target);
            }
            "shortcut.invoked"
        }
        "home" => "home.opened",
        "action" | "submit" | "options" => {
            let modal_surface;
            // メッセージ (一時メッセージを含む) の送信は Label の中の入力だけをまとめて送る。Label の外の select などは
            // 選んだときに送るので、送信では必須かどうかを確かめない
            let labels_only;
            let stored = if let Some(surface) = &b.surface_id {
                let row = one(&mut tx,"SELECT json_build_object('document',document::jsonb,'kind',kind)::text FROM app_ui WHERE id=$1 AND installation_id=$2 AND user_id=$3 AND (expires_at IS NULL OR expires_at>clock_timestamp()) AND kind IN('home','modal','ephemeral') AND channel_id IS NOT DISTINCT FROM NULLIF($4,'') FOR UPDATE",&[surface,app["installation"].as_str().unwrap(),&actor.id,b.channel_id.as_deref().unwrap_or("")]).await?;
                // 条件の期限は行を探した時点の時刻。行のロック（同じ画面の別の操作）を待つ間に期限を過ぎ、ロックして
                // いた側が行を変えずに終えると、そのまま返る。ロックを取った後の時刻で比べ直し、期限切れなら最初から
                // 期限切れの操作と同じ 404 にする。
                let live = one(&mut tx,"SELECT json_build_object('live',expires_at IS NULL OR expires_at>clock_timestamp())::text FROM app_ui WHERE id=$1",&[surface]).await?;
                if live["live"] != true {
                    return Err(AppError::NotFound("App resource not found".into()));
                }
                modal_surface = row["kind"] == "modal";
                labels_only = row["kind"] == "ephemeral";
                row["document"].clone()
            } else if let Some(message) = &b.message_id {
                let channel = b
                    .channel_id
                    .as_deref()
                    .ok_or_else(|| AppError::BadRequest("channel_id required".into()))?;
                modal_surface = false;
                labels_only = true;
                let row = one(&mut tx,"SELECT json_build_object('components',components::jsonb,'blocks',app_blocks::jsonb)::text FROM messages WHERE id=$1 AND channel_id=$2 AND app_origin_id=$3 AND deleted_at IS NULL AND (components IS NOT NULL OR app_blocks IS NOT NULL)",&[message,channel,&id]).await?;
                if row["components"].is_object() {
                    row["components"].clone()
                } else {
                    json!({"blocks":row["blocks"]})
                }
            } else {
                return Err(AppError::BadRequest(
                    "A surface or message is required".into(),
                ));
            };
            let doc = load_document(&stored, modal_surface);
            for c in doc.walk() {
                if let Some(id) = c.custom_id() {
                    component_kind.insert(id.to_string(), c.kind());
                }
            }
            match b.kind.as_str() {
                "action" => {
                    let action = b.action_id.as_deref().unwrap_or_default();
                    let component = doc
                        .find(action)
                        .filter(|c| !c.is_disabled())
                        .ok_or_else(|| AppError::BadRequest("Unknown action".into()))?;
                    check_value(component, &b.values[action])?;
                    "action.invoked"
                }
                "options" => {
                    let action = b.action_id.as_deref().unwrap_or_default();
                    let Some(crate::components::Component::ExternalSelect(select)) =
                        doc.find(action).filter(|c| !c.is_disabled())
                    else {
                        return Err(AppError::BadRequest("Unknown external select".into()));
                    };
                    let query = b.values["query"].as_str().unwrap_or_default();
                    if query.chars().count() < select.min_query_length.unwrap_or(3) as usize
                        || query.chars().count() > 100
                    {
                        return Err(AppError::BadRequest(
                            "Query is too short or too long".into(),
                        ));
                    }
                    "options.requested"
                }
                _ => {
                    check_submission(&doc, &b.values, labels_only)?;
                    // file_upload の値は、利用者がこのチャンネルに上げた、まだ投稿に付けていない添付の ID。
                    // 送信先のアプリだけが 1 日のあいだ取得できるようにする
                    let ids: Vec<String> = doc
                        .walk()
                        .into_iter()
                        .filter(|c| matches!(c, crate::components::Component::FileUpload(_)))
                        .filter_map(|c| c.custom_id())
                        .flat_map(|id| {
                            chosen(&b.values[id])
                                .unwrap_or_default()
                                .into_iter()
                                .map(str::to_string)
                                .collect::<Vec<_>>()
                        })
                        .collect();
                    if !ids.is_empty() {
                        let channel = b
                            .channel_id
                            .as_deref()
                            .ok_or_else(|| bad("File uploads need a channel"))?;
                        let list = json!(ids).to_string();
                        // 送った ID ごとに主キーで 1 行を引く（F 件）。ほかの索引（まだ投稿していない添付・チャンネル・投稿者）を使うと、
                        // 履歴に比例して読むので、副問い合わせには主キーの条件だけを置き、OFFSET 0 で残りの条件を中へ入れさせない
                        let found = one(&mut tx, "SELECT json_build_object('n',count(*))::text FROM (SELECT DISTINCT x FROM jsonb_array_elements_text($1::jsonb) x) ids CROSS JOIN LATERAL (SELECT a.uploader_id,a.channel_id,a.message_id FROM attachments a WHERE a.id=ids.x OFFSET 0) a WHERE a.uploader_id=$2 AND a.channel_id=$3 AND a.message_id IS NULL", &[&list, &actor.id, channel]).await?;
                        if found["n"].as_u64() != Some(ids.len() as u64) {
                            return Err(bad("Unknown uploaded file"));
                        }
                        toasty::sql::statement("INSERT INTO app_submitted_files(attachment_id,installation_id,expires_at) SELECT x,$2,now()+interval '1 day' FROM jsonb_array_elements_text($1::jsonb) x ON CONFLICT(attachment_id,installation_id) DO UPDATE SET expires_at=EXCLUDED.expires_at").bind(list.as_str()).bind(app["installation"].as_str().unwrap()).exec(&mut tx).await?;
                    }
                    "view.submitted"
                }
            }
        }
        _ => return Err(AppError::BadRequest("Unknown invocation".into())),
    };
    debug_assert_eq!(event_type, invoked);
    let allowed = one(
        &mut tx,
        "SELECT json_build_object('ok',app_event_matches($1,$2,NULLIF($3,''),$4,$5))::text",
        &[
            &app["manifest"].to_string(),
            event_type,
            b.channel_id.as_deref().unwrap_or(""),
            &actor.id,
            app["bot"].as_str().unwrap(),
        ],
    )
    .await?;
    if allowed["ok"] != true {
        return Err(AppError::Forbidden(
            "App does not subscribe to this interaction".into(),
        ));
    }
    if matches!(b.kind.as_str(), "home" | "action" | "submit" | "options")
        && !manifest.scopes.iter().any(|s| s == "ui:write")
    {
        return Err(AppError::Forbidden("App has no ui:write capability".into()));
    }
    let trigger = secret("zoo_trigger_");
    let installation = app["installation"].as_str().unwrap();
    toasty::sql::statement("INSERT INTO app_ui(id,installation_id,user_id,channel_id,kind,expires_at) VALUES($1,$2,$3,NULLIF($4,''),'trigger',now()+interval '3 seconds')").bind(trigger.as_str()).bind(installation).bind(actor.id.as_str()).bind(b.channel_id.as_deref().unwrap_or("")).exec(&mut tx).await?;
    let response_token = secret("zoo_response_");
    toasty::sql::statement("INSERT INTO app_responses(token_hash,installation_id,user_id,channel_id,expires_at) VALUES($1,$2,$3,NULLIF($4,''),now()+interval '15 minutes')").bind(hash(&response_token)).bind(installation).bind(actor.id.as_str()).bind(b.channel_id.as_deref().unwrap_or("")).exec(&mut tx).await?;
    let event_id = uuid::Uuid::new_v4().to_string();
    // external_select の選択肢の問い合わせ。アプリは /api/apps/v1/options/{request_id} に選択肢を返す。
    let request_id = if b.kind == "options" {
        let request = uuid::Uuid::new_v4().to_string();
        toasty::sql::statement("INSERT INTO app_ui(id,installation_id,user_id,channel_id,kind,expires_at) VALUES($1,$2,$3,NULLIF($4,''),'options',now()+interval '1 minute')").bind(request.as_str()).bind(installation).bind(actor.id.as_str()).bind(b.channel_id.as_deref().unwrap_or("")).exec(&mut tx).await?;
        Some(request)
    } else {
        None
    };
    let component_type = b
        .action_id
        .as_deref()
        .and_then(|a| component_kind.get(a).copied());
    // 操作した利用者が管理者か（App が管理者向けの操作を、Zoo の API で調べ直さずに判断できるように）
    let is_admin =
        crate::auth::rbac::is_workspace_admin(&mut tx, &actor.id, s.config.dev_auth_enabled)
            .await?;
    let mut payload = json!({"id":event_id,"version":1,"type":event_type,"actor_id":actor.id,"channel_id":b.channel_id,"occurred_at":jiff::Timestamp::now().to_string(),"data":{"name":b.name,"surface_id":b.surface_id,"message_id":b.message_id,"action_id":b.action_id,"custom_id":b.action_id,"component_type":component_type,"values":b.values,"request_id":request_id,"trigger_id":trigger,"response_path":format!("/api/app-responses/{response_token}"),"actor":{"id":actor.id,"is_admin":is_admin},"client_timezone":client_timezone,"client_locale":client_locale,"channel_name":channel_name}});
    // 受け付けたときに求めた scope を配信行に保存する。app_delivery_allowed が再送のときも今の承認の scope と
    // 照らし合わせる（再承認で外れたら渡さない）。コマンドは commands:read、ホーム・操作・送信・選択肢は ui:write、
    // メッセージのショートカットは対象メッセージ（投稿者・時刻・リンク）を渡すので messages:read。
    // グローバルのショートカットは scope を求めない。
    let required_scope = match b.kind.as_str() {
        "command" => "commands:read",
        "home" | "action" | "submit" | "options" => "ui:write",
        "shortcut" if shortcut_message.is_some() => "messages:read",
        _ => "",
    };
    if let Some(message) = shortcut_message {
        payload["data"]["message"] = message;
    }
    // actor_id: Bot が参加していないチャンネルへの配信は、claim のときにこの利用者のアクセスを確かめ直す
    toasty::sql::statement("INSERT INTO app_deliveries(id,event_id,installation_id,channel_id,event_type,payload,actor_id,required_scope) VALUES($1,$2,$3,NULLIF($4,''),$5,$6,$7,NULLIF($8,''))").bind(uuid::Uuid::new_v4().to_string()).bind(event_id.as_str()).bind(installation).bind(b.channel_id.as_deref().unwrap_or("")).bind(event_type).bind(payload.to_string()).bind(actor.id.as_str()).bind(required_scope).exec(&mut tx).await?;
    if b.kind == "submit"
        && let Some(surface) = &b.surface_id
    {
        toasty::sql::statement("DELETE FROM app_ui WHERE id=$1 AND user_id=$2 AND kind='modal'")
            .bind(surface.as_str())
            .bind(actor.id.as_str())
            .exec(&mut tx)
            .await?;
    }
    tx.commit().await?;
    Ok(Json(json!({"event_id":event_id,"request_id":request_id})))
}
fn bad(msg: &str) -> AppError {
    AppError::BadRequest(msg.into())
}

/// 選んだ値の一覧（1 つなら文字列、複数なら配列）。文字列でない要素があれば None（不正な値）。
/// null と空文字は「選ばなかった」（必須かどうかは check_submission が見る）
fn chosen(value: &Value) -> Option<Vec<&str>> {
    match value {
        Value::Null => Some(Vec::new()),
        Value::String(s) if s.is_empty() => Some(Vec::new()),
        Value::String(s) => Some(vec![s.as_str()]),
        Value::Array(a) => a.iter().map(Value::as_str).collect(),
        _ => None,
    }
}

fn chosen_or_bad(value: &Value) -> Result<Vec<&str>, AppError> {
    chosen(value).ok_or_else(|| bad("Invalid selection"))
}

/// 選んだ値の一覧を、部品の下限・上限で確かめる。空は「選ばなかった」として、required の確認に任せる。
/// 重複した値も拒否する。
fn check_count(
    v: &[&str],
    min: Option<u8>,
    max: Option<u8>,
    default_max: usize,
) -> Result<(), AppError> {
    let max = max.map_or(default_max, usize::from).max(1);
    let min = min.map_or(1, usize::from);
    let unique = v.iter().collect::<std::collections::HashSet<_>>().len() == v.len();
    if !unique || v.len() > max || (!v.is_empty() && v.len() < min) {
        return Err(bad("Invalid number of selections"));
    }
    Ok(())
}

/// 部品 1 つ分の値を検証する（ボタンを押したとき・送信したとき）。値がなければ何もしない。
fn check_value(c: &crate::components::Component, value: &Value) -> Result<(), AppError> {
    use crate::components::{Component as C, TextFormat};
    if value.is_null() {
        return Ok(());
    }
    let in_options = |options: &[crate::components::SelectOption], values: &[&str]| {
        values.iter().all(|v| options.iter().any(|o| o.value == *v))
    };
    match c {
        C::StringSelect(s) => {
            let v = chosen_or_bad(value)?;
            if !in_options(&s.options, &v) {
                return Err(bad("Invalid selection"));
            }
            check_count(&v, s.min_values, s.max_values, 1)?;
        }
        C::Overflow(g) | C::RadioGroup(g) => {
            let v = chosen_or_bad(value)?;
            // 選ばなかった（空）は通し、必須の確認に任せる
            if v.len() > 1 || !in_options(&g.options, &v) {
                return Err(bad("Invalid selection"));
            }
        }
        C::CheckboxGroup(g) => {
            let v = chosen_or_bad(value)?;
            if !in_options(&g.options, &v) {
                return Err(bad("Invalid selection"));
            }
            check_count(&v, g.min_values, g.max_values, g.options.len())?;
        }
        C::UserSelect(s) | C::RoleSelect(s) | C::MentionableSelect(s) | C::ChannelSelect(s) => {
            let v = chosen_or_bad(value)?;
            if v.iter().any(|id| id.is_empty() || id.len() > 100) {
                return Err(bad("Invalid selection"));
            }
            check_count(&v, s.min_values, s.max_values, 1)?;
        }
        C::ExternalSelect(s) => {
            let v = chosen_or_bad(value)?;
            if v.iter().any(|id| id.is_empty() || id.len() > 100) {
                return Err(bad("Invalid selection"));
            }
            check_count(&v, s.min_values, s.max_values, 1)?;
        }
        C::Checkbox(_) => {
            if !value.is_boolean() {
                return Err(bad("Invalid checkbox value"));
            }
        }
        C::DatePicker(_) | C::TimePicker(_) | C::DateTimePicker(_) => {
            let ok = value.as_str().is_some_and(|v| v.len() <= 40) || value.is_i64();
            if !ok {
                return Err(bad("Invalid date or time"));
            }
        }
        C::TextInput(t) => {
            let v = value.as_str().ok_or_else(|| bad("Invalid input"))?;
            let n = v.chars().count();
            if n > t.max_length.unwrap_or(4000) as usize
                || (n > 0 && n < t.min_length.unwrap_or(0) as usize)
            {
                return Err(bad("Input length is out of range"));
            }
            if !v.is_empty() {
                let ok = match t.format {
                    TextFormat::Number => v.trim().parse::<f64>().is_ok_and(|x| {
                        x.is_finite()
                            && (t.decimal || x.fract() == 0.0)
                            && t.min_value.is_none_or(|m| x >= m)
                            && t.max_value.is_none_or(|m| x <= m)
                    }),
                    TextFormat::Email => {
                        let mut parts = v.split('@');
                        matches!((parts.next(), parts.next(), parts.next()), (Some(a), Some(b), None) if !a.is_empty() && b.contains('.'))
                    }
                    TextFormat::Url => v.starts_with("https://") || v.starts_with("http://"),
                    _ => true,
                };
                if !ok {
                    return Err(bad("Input format is invalid"));
                }
            }
        }
        C::FileUpload(f) => {
            let v = chosen_or_bad(value)?;
            check_count(&v, f.min_values, f.max_values, 1)?;
        }
        _ => {}
    }
    Ok(())
}

/// 送信（モーダル・ホーム）の値を検証する。required の入力が空なら 400。木にないキーはログに残すだけにする。
fn check_submission(
    doc: &crate::components::Document,
    values: &Value,
    labels_only: bool,
) -> Result<(), AppError> {
    use crate::components::Component as C;
    let labelled: std::collections::HashSet<&str> = doc
        .walk()
        .into_iter()
        .filter_map(|c| match c {
            C::Label(l) => l.component.custom_id(),
            _ => None,
        })
        .collect();
    for c in doc.walk() {
        let Some(id) = c.custom_id() else { continue };
        let value = &values[id];
        check_value(c, value)?;
        if labels_only && !labelled.contains(id) {
            continue;
        }
        let required = match c {
            C::TextInput(t) => t.required.unwrap_or(true),
            C::StringSelect(s) => s.required.unwrap_or(false),
            C::UserSelect(s) | C::RoleSelect(s) | C::MentionableSelect(s) | C::ChannelSelect(s) => {
                s.required.unwrap_or(false)
            }
            C::ExternalSelect(s) => s.required.unwrap_or(false),
            C::RadioGroup(g) => g.required.unwrap_or(true),
            // required を明示していればそれに従う。なければ、min_values が 0 のときは任意
            C::CheckboxGroup(g) => g.required.unwrap_or(g.min_values != Some(0)),
            C::DatePicker(p) | C::TimePicker(p) | C::DateTimePicker(p) => {
                p.required.unwrap_or(false)
            }
            C::FileUpload(f) => f.required.unwrap_or(true),
            _ => false,
        };
        let empty = match value {
            Value::Null => true,
            Value::String(s) => s.trim().is_empty(),
            Value::Array(a) => a.is_empty(),
            _ => false,
        };
        // 旧形式の入力は required を明示する（Some(false) なら任意）
        if required && empty && !matches!(c, C::Button(_) | C::Overflow(_) | C::Checkbox(_)) {
            return Err(bad("Required input is missing"));
        }
    }
    if let Value::Object(map) = values {
        let unknown: Vec<&String> = map.keys().filter(|k| doc.find(k).is_none()).collect();
        if !unknown.is_empty() {
            tracing::info!(?unknown, "submission has values for unknown components");
        }
    }
    Ok(())
}

async fn surfaces(
    State(s): State<AppState>,
    actor: AuthUser,
    Path(id): Path<String>,
) -> Result<Json<Value>, AppError> {
    let mut db = s.db.clone();
    let mut tx = db.transaction().await?;
    let rows=query(&mut tx,"SELECT json_build_object('id',u.id,'kind',kind,'channel_id',u.channel_id,'document',document::jsonb,'updated_at',u.updated_at)::text FROM app_ui u JOIN app_installations i ON i.id=u.installation_id JOIN apps a ON a.id=i.app_id WHERE a.id=$1 AND a.status='installed' AND i.active AND i.scopes::jsonb ? 'ui:write' AND u.user_id=$2 AND kind NOT IN('trigger','options') AND (expires_at IS NULL OR expires_at>now()) AND (u.channel_id IS NULL OR EXISTS(SELECT 1 FROM channel_user cu JOIN channels c ON c.id=cu.channel_id WHERE cu.channel_id=u.channel_id AND cu.user_id=$2 AND c.deleted_at IS NULL)) ORDER BY u.updated_at",&[&id,&actor.id]).await?;
    Ok(Json(json!(rows)))
}
/// アプリが自分のメッセージに部品を付ける。Discord・Slack・旧形式のどれでも受け付ける。
/// 本文が空なら、部品の代わりの文字を本文にする。
async fn blocks(
    State(s): State<AppState>,
    p: Principal,
    Path(id): Path<String>,
    Json(mut b): Json<Value>,
) -> Result<(axum::http::HeaderMap, Json<Value>), AppError> {
    p.require("messages:write")?;
    // 参加していないチャンネルの自分の投稿に部品を付けるときの文脈（投稿と同じ。部品の文書からは外す）。
    // 形の誤り（400）は、投稿者と削除の状態を確かめた後に返す（他人の投稿・無い投稿は、形に関わらず同じ 404）。
    let context = b.as_object_mut().and_then(|o| o.remove("context"));
    let parse_context = |v: Value| {
        serde_json::from_value::<super::grants::PostContext>(v).map_err(|_| bad("Invalid context"))
    };
    let (doc, format) =
        crate::components::app(&b, crate::components::Context::AppMessage, "app_message")?;
    let mut db = s.db.clone();
    let mut tx = db.transaction().await?;
    // 無いメッセージと、Bot が見られないチャンネルのメッセージは、同じ 404（同じ文言）にする。
    let m = super::message_or_not_found(&mut tx, id.as_str()).await?;
    let unjoined = match p.channel(&mut tx, &m.channel_id, true).await {
        Ok(()) => {
            if let Some(v) = context {
                parse_context(v)?;
            }
            None
        }
        // 他人の投稿・削除済みは、文脈や scope を確かめる前に、無い投稿と同じ 404 にする（400・403 との違いから、
        // Bot が見られないチャンネルの投稿の有無を探らせない）。
        Err(AppError::NotFound(_)) if m.user_id != p.user_id || m.deleted_at.is_some() => {
            return Err(super::message_not_found());
        }
        Err(AppError::NotFound(_)) if context.is_some() => Some(super::grants::unjoined(
            &p,
            parse_context(context.unwrap())?,
        )?),
        Err(AppError::NotFound(_)) => return Err(super::message_not_found()),
        Err(err) => return Err(err),
    };
    if m.user_id != p.user_id || m.deleted_at.is_some() {
        // 参加していないチャンネルでは、他人の投稿も 404（Bot が見られないチャンネルの投稿の有無を知らせない）。
        if unjoined.is_some() {
            return Err(super::message_not_found());
        }
        return Err(AppError::Forbidden("Only the author may set blocks".into()));
    }
    if let Some(unjoined) = &unjoined {
        super::grants::authorize(
            &mut tx,
            unjoined,
            &m.channel_id,
            super::grants::Write::Components,
            s.config.dev_auth_enabled,
        )
        .await?;
    }
    // attachment:// のファイルは、このメッセージに添付したアプリのファイルだけを指せる
    let names: Vec<String> = doc
        .walk()
        .into_iter()
        .filter_map(|c| match c {
            crate::components::Component::File(f) => {
                f.file.url.strip_prefix("attachment://").map(str::to_string)
            }
            _ => None,
        })
        .collect();
    if !names.is_empty() {
        let row = one(&mut tx, "SELECT json_build_object('a',COALESCE(app_attachments,'[]')::jsonb)::text FROM messages WHERE id=$1", &[id.as_str()]).await?;
        let attached: Vec<&str> = row["a"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|a| a["name"].as_str())
            .collect();
        if names.iter().any(|n| !attached.contains(&n.as_str())) {
            return Err(AppError::BadRequest(
                "attachment:// must name a file attached to this message".into(),
            ));
        }
    }
    let fallback = doc.fallback_text(crate::validation::MAX_MESSAGE_CONTENT_LENGTH);
    // 本文が空か、前の部品から作った代わりの文字のままなら、新しい部品の代わりの文字にする。
    // アプリが自分で書いた本文は変えない
    let current = one(&mut tx, "SELECT json_build_object('content',content,'components',components,'live',deleted_at IS NULL)::text FROM messages WHERE id=$1 FOR UPDATE", &[id.as_str()]).await?;
    // ロックする前に削除がコミットしていたら、部品を付けず、使用回数・監査も残さない（ロールバック）。
    if let Some(unjoined) = &unjoined {
        // 編集・削除と同じ順（失効 401 → 削除済み 404 → 文脈 403）で、ロックを待った後の状態を判定する。
        super::grants::after_row_lock(
            &mut tx,
            &unjoined.credential_id,
            &unjoined.installation_id,
            current["live"] == true,
            super::message_not_found(),
            Some((unjoined, &m.channel_id, s.config.dev_auth_enabled)),
        )
        .await?;
    } else if current["live"] != true {
        return Err(AppError::Forbidden("Only the author may set blocks".into()));
    }
    if unjoined.is_none() {
        p.recheck_channel_write(&mut tx, &m.channel_id, &["messages:write"])
            .await?;
    }
    let previous = current["components"]
        .as_str()
        .and_then(crate::components::stored)
        .map(|d| d.fallback_text(crate::validation::MAX_MESSAGE_CONTENT_LENGTH));
    let content = current["content"].as_str().unwrap_or_default();
    let regenerate = content.is_empty() || previous.as_deref() == Some(content);
    // 旧形式の入力では移行前のクライアント向けに app_blocks も保存する。
    let legacy = legacy_input(&b, format)
        .map(|v| v.to_string())
        .unwrap_or_default();
    citadel_core::message_extensions::set_components(
        &mut tx,
        &id,
        &doc.to_json(),
        &p.app_id,
        &fallback,
        if regenerate { "1" } else { "" },
        &legacy,
    )
    .await?;
    // 最後の文（投稿の UPDATE。トリガーがスレッドの親の行をロックするので、同じスレッドの別の返信を待ちうる）の後、
    // コミットの前に、トークンと文脈の期限を確かめ直す。失効は 401、期限切れは 403 で、部品・使用回数・監査を
    // まとめてロールバックする。
    if let Some(unjoined) = &unjoined {
        super::grants::recheck(&mut tx, unjoined, &m.channel_id, s.config.dev_auth_enabled).await?;
    } else {
        p.recheck_channel_write(&mut tx, &m.channel_id, &["messages:write"])
            .await?;
    }
    tx.commit().await?;
    Ok((deprecation(format), Json(json!({"id":id,"components":doc}))))
}

#[derive(Deserialize)]
struct ProvidedOptions {
    #[serde(default)]
    options: Vec<Value>,
    #[serde(default)]
    option_groups: Vec<Value>,
}

/// external_select の選択肢をアプリが返す（`options.requested` の `request_id` に対して）。
/// Discord 形式（`{label,value}`）と Slack 形式（`{text:{..},value}`）の両方を受け付ける。
async fn provide_options(
    State(s): State<AppState>,
    p: Principal,
    Path(request): Path<String>,
    Json(b): Json<ProvidedOptions>,
) -> Result<Json<Value>, AppError> {
    p.require("ui:write")?;
    let conv = crate::components::blockkit::Converter::new(
        crate::components::blockkit::Mode::Strict,
        &crate::components::blockkit::NoResolver,
    );
    let options: Vec<crate::components::SelectOption> = b
        .options
        .iter()
        .chain(
            b.option_groups
                .iter()
                .flat_map(|g| g["options"].as_array().into_iter().flatten()),
        )
        .take(100)
        .map(|o| {
            if o["text"].is_object() {
                conv.option_value(o)
            } else {
                serde_json::from_value(o.clone()).map_err(|_| bad("Invalid option"))
            }
        })
        .collect::<Result<_, _>>()?;

    if options.iter().any(|o| {
        o.label.is_empty()
            || o.value.is_empty()
            || o.label.chars().count() > 100
            || o.value.chars().count() > 100
    }) {
        return Err(bad("Invalid option"));
    }
    let mut db = s.db.clone();
    let mut tx = db.transaction().await?;
    p.authorize_locked(&mut tx, "ui:write").await?;
    // 条件の期限は行を探した時点の時刻で、行のロックを待つ間に期限を過ぎても、ロックしていた側が行を変えずに
    // 終えれば、そのまま更新される。RETURNING の clock_timestamp() はロックを取った後の時刻なので、そこで
    // もう一度比べる。
    let updated = one(&mut tx, "UPDATE app_ui SET document=$3,updated_at=now() WHERE id=$1 AND installation_id=$2 AND kind='options' AND expires_at>clock_timestamp() RETURNING json_build_object('live',expires_at>clock_timestamp())::text", &[request.as_str(), p.installation_id.as_str(), &json!({"options":options}).to_string()]).await?;
    // 選択肢の行のロックを待った後、コミットの前に、トークンを確かめ直す（失効は 401）。期限を過ぎていれば、
    // 最初から期限切れの要求と同じ 404 にし、更新をロールバックする（利用者の取得は期限切れの行を返さない）。
    p.require_live(&mut tx, "ui:write").await?;
    if updated["live"] != true {
        return Err(AppError::NotFound("App resource not found".into()));
    }
    tx.commit().await?;
    Ok(Json(json!({"ok":true})))
}

/// モーダルで利用者が送ったファイル（file_upload）を、送信先のアプリが取得する。送信から 1 日だけ使える。
async fn submitted_file(
    State(s): State<AppState>,
    p: Principal,
    Path(id): Path<String>,
) -> Result<Json<Value>, AppError> {
    p.require("ui:write")?;
    let mut db = s.db.clone();
    let mut tx = db.transaction().await?;
    let row = one(&mut tx, "SELECT json_build_object('key',a.storage_key,'type',a.content_type,'name',a.file_name,'size',a.file_size)::text FROM app_submitted_files g JOIN attachments a ON a.id=g.attachment_id WHERE g.attachment_id=$1 AND g.installation_id=$2 AND g.expires_at>now()", &[id.as_str(), p.installation_id.as_str()]).await?;
    drop(tx);
    let url = crate::storage::presign::generate_presigned_get_url(
        &s.s3_client,
        &s.config.s3.bucket,
        row["key"].as_str().unwrap_or_default(),
        row["type"].as_str().unwrap_or_default(),
        row["name"].as_str().unwrap_or_default(),
        std::time::Duration::from_secs(60),
        s.config.s3.public_endpoint.as_deref(),
    )
    .await?;
    Ok(Json(
        json!({"url":url,"file_name":row["name"],"content_type":row["type"],"file_size":row["size"]}),
    ))
}

/// 利用者が external_select の選択肢を受け取る。アプリの応答を最大 3 秒待つ（150ms ごとに 20 回まで確かめて止める）。
/// 応答がなければ `{"options":null}` を返し、クライアントは入力が変わったときにだけ問い合わせ直す。
async fn requested_options(
    State(s): State<AppState>,
    actor: AuthUser,
    Path((_app, request)): Path<(String, String)>,
) -> Result<Json<Value>, AppError> {
    for attempt in 0..20 {
        let mut db = s.db.clone();
        let mut tx = db.transaction().await?;
        let row = one(&mut tx, "SELECT json_build_object('document',document::jsonb)::text FROM app_ui WHERE id=$1 AND user_id=$2 AND kind='options' AND expires_at>now()", &[request.as_str(), actor.id.as_str()]).await?;
        drop(tx);
        if row["document"]["options"].is_array() {
            return Ok(Json(json!({"options":row["document"]["options"]})));
        }
        if attempt < 19 {
            tokio::time::sleep(std::time::Duration::from_millis(150)).await;
        }
    }
    Ok(Json(json!({"options":null})))
}
#[cfg(test)]
mod tests {
    #[test]
    fn validates_read_only_card_blocks() {
        let card = serde_json::json!([{"type":"card","card":{
            "title":"Deployment", "color":"#2da44e", "fields":[
                {"title":"Commit", "value":"abc1234", "short":true, "code":true,
                 "url":"https://github.com/Org/Repo/commit/abc1234"}
            ]
        }}]);
        assert!(super::validate_blocks(&card).is_ok());
        let mut unsafe_card = card.clone();
        unsafe_card[0]["card"]["fields"][0]["url"] = serde_json::json!("javascript:alert(1)");
        assert!(super::validate_blocks(&unsafe_card).is_err());
        let mut too_many = card;
        too_many[0]["card"]["fields"] =
            serde_json::json!(vec![serde_json::json!({"title":"x","value":"v"}); 11]);
        assert!(super::validate_blocks(&too_many).is_err());
    }
    use super::*;

    fn component(v: Value) -> crate::components::Component {
        crate::components::Component::from_value(v).unwrap()
    }

    #[test]
    fn values_follow_the_component_limits_and_types() {
        let users = component(json!({"type":5,"custom_id":"u","min_values":2,"max_values":3}));
        assert!(check_value(&users, &json!(["a"])).is_err());
        assert!(check_value(&users, &json!(["a", "b"])).is_ok());
        let files = component(json!({"type":19,"custom_id":"f","min_values":2,"max_values":2}));
        assert!(check_value(&files, &json!(["x"])).is_err());
        let boxes = component(
            json!({"type":22,"custom_id":"c","max_values":1,"options":[{"label":"A","value":"a"},{"label":"B","value":"b"}]}),
        );
        assert!(check_value(&boxes, &json!(["a", "b"])).is_err());
        assert!(check_value(&boxes, &json!(["a", "a"])).is_err());
        let select = component(
            json!({"type":3,"custom_id":"s","max_values":2,"options":[{"label":"A","value":"a"}]}),
        );
        assert!(check_value(&select, &json!(["a", 42])).is_err());
        assert!(check_value(&select, &json!(42)).is_err());
        assert!(check_value(&select, &json!(["a"])).is_ok());
    }

    #[test]
    fn validates_actions_and_limits() {
        assert!(validate_blocks(&json!([{ "type":"button","action_id":"x","label":"OK"}])).is_ok());
        assert!(validate_blocks(&json!([{ "type":"html","html":"<script>"}])).is_err());
        assert!(validate_blocks(&json!([{ "type":"button","action_id":"x","label":"OK"},{ "type":"input","action_id":"x","label":"duplicate"}])).is_err());
    }
}

#[derive(Deserialize)]
struct CommandsQuery {
    channel_id: String,
}
async fn commands(
    State(s): State<AppState>,
    actor: AuthUser,
    Query(q): Query<CommandsQuery>,
) -> Result<Json<Value>, AppError> {
    let mut db = s.db.clone();
    let mut tx = db.transaction().await?;
    human(&mut tx, &actor).await?;
    // Use approved installations and the same membership/scope checks as invocation: the bot and the
    // caller share the channel, or a workspace-available app (app_addressed_access) in a public channel
    // the caller can see (private channels need the bot). Encrypted, archived and deleted channels are
    // excluded even when the bot has joined, as in invoke. The `command_availability` test before the call only skips joined-only apps cheaply;
    // app_addressed_access stays the authority. Each workspace-available installation costs a few
    // primary-key probes (bounded by the number of installed apps, not by channel or message history).
    // Apps that do not subscribe to command.invoked are left out (invoke would answer 403), using the
    // same app_event_matches check as invoke, so they never hide another app's command of the same name.
    let rows = query(&mut tx, "SELECT json_build_object('app_id',a.id,'app_name',a.name,'name',cmd.name)::text FROM apps a JOIN app_installations i ON i.app_id=a.id CROSS JOIN LATERAL jsonb_array_elements_text(COALESCE(i.manifest::jsonb->'commands','[]'::jsonb)) cmd(name) WHERE a.status='installed' AND i.active AND i.scopes::jsonb ? 'commands:read' AND (EXISTS(SELECT 1 FROM channel_user bot JOIN channel_user me ON me.channel_id=bot.channel_id JOIN channels c ON c.id=bot.channel_id WHERE bot.channel_id=$1 AND bot.user_id=a.bot_user_id AND me.user_id=$2 AND c.deleted_at IS NULL AND c.archive_at IS NULL AND NOT c.encrypted) OR i.manifest::jsonb->>'command_availability'='workspace' AND app_addressed_access(i.id,$1,$2,'command.invoked')) AND app_event_matches(i.manifest,'command.invoked',$1,$2,a.bot_user_id) ORDER BY cmd.name,a.name,a.id", &[&q.channel_id, &actor.id]).await?;
    Ok(Json(json!(rows)))
}

#[derive(Deserialize)]
struct CommandInput {
    channel_id: String,
    #[serde(default)]
    text: String,
    #[serde(default)]
    client_timezone: Option<String>,
    #[serde(default)]
    client_locale: Option<String>,
}
async fn command(
    State(s): State<AppState>,
    actor: AuthUser,
    Path(name): Path<String>,
    Json(b): Json<CommandInput>,
) -> Result<Json<Value>, AppError> {
    let mut db = s.db.clone();
    let mut tx = db.transaction().await?;
    human(&mut tx, &actor).await?;
    // Apps that declare the command but do not subscribe to command.invoked are not candidates (they never
    // shadow another app's command), yet they still answer 403 as invoke would, not 404: a 404 tells the
    // client the text is not a command, and the client would post `/name args` as a plain message.
    let rows=query(&mut tx,"SELECT json_build_object('id',a.id,'subscribed',app_event_matches(i.manifest,'command.invoked',$1,$2,a.bot_user_id))::text FROM apps a JOIN app_installations i ON i.app_id=a.id WHERE a.status='installed' AND i.active AND i.manifest::jsonb->'commands' ? $3 AND i.scopes::jsonb ? 'commands:read' AND (EXISTS(SELECT 1 FROM channel_user bot JOIN channel_user me ON me.channel_id=bot.channel_id JOIN channels c ON c.id=bot.channel_id WHERE bot.channel_id=$1 AND bot.user_id=a.bot_user_id AND me.user_id=$2 AND c.deleted_at IS NULL AND c.archive_at IS NULL AND NOT c.encrypted) OR i.manifest::jsonb->>'command_availability'='workspace' AND app_addressed_access(i.id,$1,$2,'command.invoked'))",&[&b.channel_id,&actor.id,&name]).await?;
    let apps: Vec<&Value> = rows.iter().filter(|r| r["subscribed"] == true).collect();
    if apps.len() != 1 {
        return Err(if apps.is_empty() && !rows.is_empty() {
            AppError::Forbidden("App does not subscribe to this interaction".into())
        } else if apps.is_empty() {
            AppError::NotFound("Command not installed in this channel".into())
        } else {
            AppError::Conflict(
                "Multiple apps provide this command; choose an app from Apps & integrations".into(),
            )
        });
    }
    let id = apps[0]["id"].as_str().unwrap().to_owned();
    drop(tx);
    invoke(
        State(s),
        actor,
        Path(id),
        Json(Invoke {
            kind: "command".into(),
            channel_id: Some(b.channel_id),
            name: Some(name),
            surface_id: None,
            message_id: None,
            action_id: None,
            values: json!({"text":b.text}),
            client_timezone: b.client_timezone,
            client_locale: b.client_locale,
        }),
    )
    .await
}
#[derive(Deserialize)]
struct Unfurl {
    url: String,
    /// 旧形式（MessageCard）
    #[serde(default)]
    card: Option<Value>,
    #[serde(default)]
    components: Option<Value>,
    #[serde(default)]
    blocks: Option<Value>,
}
async fn unfurl(
    State(s): State<AppState>,
    p: Principal,
    Path(id): Path<String>,
    Json(b): Json<Unfurl>,
) -> Result<Json<Value>, AppError> {
    p.require("links:write")?;
    let url =
        reqwest::Url::parse(&b.url).map_err(|_| AppError::BadRequest("Invalid link".into()))?;
    if url.scheme() != "https"
        || !p
            .manifest
            .link_domains
            .iter()
            .any(|d| Some(d.as_str()) == url.host_str())
    {
        return Err(AppError::Forbidden("Link domain is not registered".into()));
    }
    let doc = match (&b.card, &b.components, &b.blocks) {
        (Some(card), None, None) => {
            let parsed: crate::cards::MessageCard =
                serde_json::from_value(card.clone()).map_err(|_| bad("Invalid card"))?;
            parsed.encode()?;
            let mut doc = zoo_components::legacy::cards(card);
            doc.flags = 0;
            // 旧形式のカードは encode() の上限（title 500・description 4,000・fields 10 件）で受け付ける。
            // 部品の上限（文字数の合計など）だけに当たるものは、旧形式の blocks と同じく 400 にしない
            if let Err(errors) = doc.validate(crate::components::Context::Unfurl)
                && errors.iter().any(|e| !crate::components::is_limit_error(e))
            {
                return Err(bad("Invalid card"));
            }
            doc
        }
        (None, Some(c), None) => {
            crate::components::app(
                &json!({"components":c}),
                crate::components::Context::Unfurl,
                "app_unfurl",
            )?
            .0
        }
        (None, None, Some(bl)) => {
            crate::components::app(
                &json!({"blocks":bl}),
                crate::components::Context::Unfurl,
                "app_unfurl",
            )?
            .0
        }
        _ => return Err(bad("Give one of card, components or blocks")),
    };
    let mut db = s.db.clone();
    let mut tx = db.transaction().await?;
    let message = crate::models::Message::get_by_id(&mut tx, id.as_str()).await?;
    p.channel(&mut tx, &message.channel_id, true).await?;
    // 同じ展開キーを先に直列化し、UPSERT が同じ行で繰り返し待つのを防ぐ。
    // 行ロックは旧版・変換処理と同じく、展開行から投稿行へ進む。
    one(
        &mut tx,
        "SELECT '{}'::text FROM pg_advisory_xact_lock(
            hashtextextended('app-link-unfurl:' || json_build_array($1::text,$2::text,$3::text)::text,0)
         )",
        &[&id, &p.installation_id, &b.url],
    )
    .await?;
    toasty::sql::statement(
        "INSERT INTO app_link_unfurls(message_id,installation_id,url,components,card)
         VALUES($1,$2,$3,$4,NULLIF($5,''))
         ON CONFLICT(message_id,installation_id,url) DO UPDATE
         SET components=EXCLUDED.components,card=EXCLUDED.card",
    )
    .bind(id.as_str())
    .bind(p.installation_id.as_str())
    .bind(b.url.as_str())
    .bind(doc.to_json())
    .bind(b.card.as_ref().map(Value::to_string).unwrap_or_default())
    .exec(&mut tx)
    .await
    .map_err(unfurl_upsert_error)?;
    let source = citadel_core::message_extensions::lock_live_link_source(&mut tx, &id).await?;
    p.recheck_channel_write(&mut tx, &message.channel_id, &["links:write"])
        .await?;
    if !source
        .as_deref()
        .is_some_and(|content| content.split_whitespace().any(|word| word == b.url))
    {
        return Err(AppError::BadRequest(
            "Link is not present in this message".into(),
        ));
    }
    let projection = one(
        &mut tx,
        "SELECT COALESCE(jsonb_agg(jsonb_strip_nulls(jsonb_build_object('app_id',i.app_id,'name',a.name,'url',u.url,'card',u.card::jsonb,'components',u.components::jsonb))),'[]'::jsonb)::text FROM app_link_unfurls u JOIN app_installations i ON i.id=u.installation_id JOIN apps a ON a.id=i.app_id WHERE u.message_id=$1",
        &[&id],
    ).await?;
    citadel_core::message_extensions::set_unfurls(&mut tx, &id, &projection.to_string()).await?;
    p.recheck_channel_write(&mut tx, &message.channel_id, &["links:write"])
        .await?;
    tx.commit().await?;
    Ok(Json(json!({"id":id})))
}

fn unfurl_upsert_error(err: toasty::Error) -> AppError {
    let mut source: Option<&(dyn std::error::Error + 'static)> = Some(&err);
    while let Some(cause) = source {
        if let Some(pg) = cause
            .downcast_ref::<tokio_postgres::Error>()
            .and_then(|cause| cause.as_db_error())
            && *pg.code() == tokio_postgres::error::SqlState::PROGRAM_LIMIT_EXCEEDED
        {
            let btree_page_limit = pg.routine() == Some("_bt_check_third_page")
                && pg.table() == Some("app_link_unfurls")
                && pg.constraint() == Some("app_link_unfurls_pkey");
            // The tuple size check reports no relation. This UPSERT writes one index, and
            // PostgreSQL includes a SQL context when the error comes from a nested statement.
            let index_tuple_limit = pg.file() == Some("indextuple.c")
                && matches!(
                    pg.routine(),
                    Some("index_form_tuple" | "index_form_tuple_context")
                )
                && pg.where_().is_none();
            if btree_page_limit || index_tuple_limit {
                return bad("Link is too long for a preview");
            }
        }
        source = cause.source();
    }
    err.into()
}

pub async fn private_surfaces(
    State(s): State<AppState>,
    actor: AuthUser,
) -> Result<Json<Value>, AppError> {
    let mut db = s.db.clone();
    let mut tx = db.transaction().await?;
    let rows=query(&mut tx,"SELECT json_build_object('id',u.id,'kind',u.kind,'app_id',a.id,'name',a.name,'channel_id',u.channel_id,'document',u.document::jsonb)::text FROM app_ui u JOIN app_installations i ON i.id=u.installation_id JOIN apps a ON a.id=i.app_id WHERE a.status='installed' AND i.active AND i.scopes::jsonb ? 'ui:write' AND u.user_id=$1 AND u.kind IN('modal','ephemeral') AND u.expires_at>now() AND (u.channel_id IS NULL OR EXISTS(SELECT 1 FROM channel_user cu JOIN channel_user bot ON bot.channel_id=cu.channel_id JOIN channels c ON c.id=cu.channel_id WHERE cu.channel_id=u.channel_id AND cu.user_id=$1 AND bot.user_id=a.bot_user_id AND c.deleted_at IS NULL) OR app_addressed_access(i.id,u.channel_id,$1,'command.invoked')) ORDER BY u.updated_at LIMIT 30",&[&actor.id]).await?;
    Ok(Json(json!(rows)))
}
async fn dismiss(
    State(s): State<AppState>,
    actor: AuthUser,
    Path(id): Path<String>,
) -> Result<Json<Value>, AppError> {
    let mut db = s.db.clone();
    let mut tx = db.transaction().await?;
    toasty::sql::statement(
        "DELETE FROM app_ui WHERE id=$1 AND user_id=$2 AND kind IN('modal','ephemeral')",
    )
    .bind(id)
    .bind(actor.id)
    .exec(&mut tx)
    .await?;
    tx.commit().await?;
    Ok(Json(json!({"ok":true})))
}
/// `response_path` で答えられる条件（[`respond`] の消費と、保存の後・コミットの前の確認で同じものを使う）。
/// `r` は app_responses、`i`・`a` はそのインストールと App。未使用は消費の側で、期限は消費と保存の後の確認の両方で見る。
const RESPONSE_ALLOWED: &str = "i.active AND a.status='installed' AND i.scopes::jsonb ? 'ui:write' AND r.channel_id IS NOT NULL AND (EXISTS(SELECT 1 FROM channel_user me JOIN channel_user bot ON bot.channel_id=me.channel_id JOIN channels c ON c.id=me.channel_id WHERE me.channel_id=r.channel_id AND me.user_id=r.user_id AND bot.user_id=a.bot_user_id AND c.deleted_at IS NULL AND c.archive_at IS NULL AND NOT c.encrypted) OR app_addressed_access(i.id,r.channel_id,r.user_id,'command.invoked'))";

async fn respond(
    State(s): State<AppState>,
    Path(token): Path<String>,
    Json(body): Json<Value>,
) -> Result<(axum::http::HeaderMap, Json<Value>), AppError> {
    let (doc, format) =
        crate::components::app(&body, crate::components::Context::Ephemeral, "app_response")?;
    let document = surface_document(&doc, legacy_input(&body, format));
    let mut db = s.db.clone();
    let mut tx = db.transaction().await?;
    let installation=one(&mut tx,"SELECT json_build_object('id',installation_id)::text FROM app_responses WHERE token_hash=$1",&[&hash(&token)]).await?;
    lock_installation(&mut tx, installation["id"].as_str().unwrap()).await?;
    let row=one(&mut tx,&format!("UPDATE app_responses r SET used_at=now() FROM app_installations i JOIN apps a ON a.id=i.app_id WHERE r.token_hash=$1 AND r.installation_id=i.id AND r.used_at IS NULL AND r.expires_at>clock_timestamp() AND {RESPONSE_ALLOWED} RETURNING json_build_object('installation',r.installation_id,'user',r.user_id,'channel',r.channel_id)::text"),&[&hash(&token)]).await?;
    let id = uuid::Uuid::new_v4().to_string();
    toasty::sql::statement("INSERT INTO app_ui(id,installation_id,user_id,channel_id,kind,document,expires_at) VALUES($1,$2,$3,$4,'ephemeral',$5,now()+interval '15 minutes')").bind(id.as_str()).bind(row["installation"].as_str().unwrap()).bind(row["user"].as_str().unwrap()).bind(row["channel"].as_str().unwrap()).bind(document).exec(&mut tx).await?;
    // 保存（チャンネル・利用者の外部キーの検査で待ちうる）の後、コミットの前に、同じ条件と応答トークンの期限で
    // もう一度確かめる。待つ間にチャンネルが削除された・見られなくなった・期限を過ぎたときは 404 にし、
    // 保存も消費（used_at）もロールバックする。
    let still=one(&mut tx,&format!("SELECT json_build_object('ok',r.expires_at>clock_timestamp() AND {RESPONSE_ALLOWED})::text FROM app_responses r JOIN app_installations i ON i.id=r.installation_id JOIN apps a ON a.id=i.app_id WHERE r.token_hash=$1"),&[&hash(&token)]).await?;
    if still["ok"] != true {
        return Err(AppError::NotFound("App resource not found".into()));
    }
    tx.commit().await?;
    Ok((deprecation(format), Json(json!({"id":id}))))
}
