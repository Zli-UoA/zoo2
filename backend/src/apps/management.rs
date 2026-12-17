use super::*;
use crate::state::AppState;
use axum::{
    Json, Router,
    extract::{Path, Query, State},
    middleware,
    routing::{get, post},
};

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/api/apps", get(list).post(create))
        .route("/api/apps/{id}", get(detail).patch(update))
        .route("/api/apps/{id}/actions/{action}", post(action))
        .route(
            "/api/apps/{id}/channels/{channel}",
            post(add_channel).delete(remove_channel),
        )
        .route("/api/apps/{id}/deliveries", get(deliveries))
        .route("/api/apps/{id}/records/{kind}", get(records))
        .route(
            "/api/apps/{id}/credentials/{credential}",
            axum::routing::delete(revoke_credential),
        )
        .route(
            "/api/apps/{id}/authorization",
            axum::routing::delete(revoke_consent),
        )
        .route("/api/apps/{id}/collaborators", get(collaborators))
        .route(
            "/api/apps/{id}/collaborators/{user}",
            axum::routing::put(add_collaborator).delete(remove_collaborator),
        )
        .route("/api/apps/metrics", get(metrics))
        .route("/api/apps/{id}/metrics", get(app_metrics))
        .route("/api/apps/{id}/deliveries/{delivery}/retry", post(retry))
        .route_layer(middleware::from_fn(
            |request: axum::extract::Request, next: middleware::Next| async move {
                let mut response = next.run(request).await;
                response.headers_mut().insert(
                    "cache-control",
                    axum::http::HeaderValue::from_static("no-store"),
                );
                response
            },
        ))
}
pub async fn attach_webhook(
    tx: &mut toasty::Transaction<'_>,
    user: &str,
    owner: &str,
    name: &str,
) -> Result<(), AppError> {
    toasty::sql::statement("INSERT INTO apps(id,owner_id,bot_user_id,name,status,manifest) VALUES($1,$2,$1,$3,'installed','{\"notification_only\":true,\"scopes\":[],\"events\":[]}')")
 .bind(user).bind(owner).bind(name).exec(tx).await?;
    toasty::sql::statement("UPDATE users SET app_id=$1 WHERE id=$1")
        .bind(user)
        .exec(tx)
        .await?;
    toasty::sql::statement("INSERT INTO app_installations(id,app_id,revision,manifest) SELECT id,id,revision,manifest FROM apps WHERE id=$1").bind(user).exec(tx).await?;
    Ok(())
}
async fn list(State(state): State<AppState>, actor: AuthUser) -> Result<Json<Value>, AppError> {
    let mut db = state.db.clone();
    let mut tx = db.transaction().await?;
    human(&mut tx, &actor).await?;
    let admin =
        crate::auth::rbac::is_workspace_admin(&mut tx, &actor.id, state.config.dev_auth_enabled)
            .await?;
    let sql = format!(
        "SELECT json_build_object('id',a.id,'name',a.name,'description',a.description,'icon_url',a.icon_url,'bot_user_id',a.bot_user_id,'owner_id',a.owner_id,'status',a.status,'revision',a.revision,'manifest',CASE WHEN r.role IS NOT NULL THEN a.manifest::jsonb ELSE a.manifest::jsonb - 'event_url' END,'can_manage',r.role IS NOT NULL,'role',r.role,'system_key',a.system_key)::text FROM apps a CROSS JOIN LATERAL(SELECT {}) r(role) WHERE a.status='installed' OR r.role IS NOT NULL ORDER BY a.name,a.id",
        super::ROLE_SQL
    );
    let values = query(
        &mut tx,
        &sql,
        &[&actor.id, if admin { "true" } else { "false" }],
    )
    .await?;
    Ok(Json(json!(values)))
}
async fn detail(
    State(state): State<AppState>,
    actor: AuthUser,
    Path(id): Path<String>,
) -> Result<Json<Value>, AppError> {
    let mut db = state.db.clone();
    let mut tx = db.transaction().await?;
    let mut app=one(&mut tx,"SELECT json_build_object('id',id,'name',name,'description',description,'icon_url',icon_url,'bot_user_id',bot_user_id,'owner_id',owner_id,'status',status,'manifest',manifest::jsonb,'revision',revision,'updated_at',updated_at,'bot_username',(SELECT user_name FROM users WHERE id=apps.bot_user_id),'system_key',system_key)::text FROM apps WHERE id=$1",&[&id]).await?;
    if app["status"] != "installed" && app["status"] != "disabled" {
        can_manage(&mut tx, &state, &actor, &id).await?;
    }
    let role = super::app_role(&mut tx, &state, &actor, &app).await?;
    let manager = role.is_some();
    // 画面は、起動時に取った管理者フラグではなく、この判定で管理画面を開く。
    app["can_manage"] = json!(manager);
    app["role"] = json!(role.map(super::AppRole::as_str));
    if !manager && let Some(manifest) = app["manifest"].as_object_mut() {
        manifest.remove("event_url");
    }
    if manager {
        // The approved installation is what deliveries and endpoint checks use; it can differ from the draft.
        app["installation"]=one(&mut tx,"SELECT COALESCE((SELECT json_build_object('revision',revision,'active',active,'transport',manifest::jsonb->>'transport','event_url',manifest::jsonb->>'event_url','endpoint_verified_at',endpoint_verified_at,'rate_limit_per_minute',rate_limit_per_minute) FROM app_installations WHERE app_id=$1),'null'::json)::text",&[&id]).await?;
    }
    Ok(Json(app))
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct AppInput {
    name: String,
    bot_username: Option<String>,
    #[serde(default)]
    description: String,
    icon_url: Option<String>,
    #[serde(default)]
    manifest: Manifest,
    /// `updated_at` from the detail response; a mismatch means someone else saved first.
    expected_updated_at: Option<String>,
}
impl AppInput {
    fn validate(&self) -> Result<(), AppError> {
        if self.name.trim().is_empty()
            || self.name.chars().count() > 80
            || self.description.chars().count() > 4000
        {
            return Err(AppError::BadRequest(
                "Invalid app name or description".into(),
            ));
        }
        if let Some(url) = &self.icon_url {
            validate_https(url)?;
        }
        if let Some(username) = &self.bot_username {
            crate::validation::validate_user_name(username)?;
        }
        self.manifest.validate()
    }
}
async fn create(
    State(state): State<AppState>,
    actor: AuthUser,
    Json(input): Json<AppInput>,
) -> Result<Json<Value>, AppError> {
    input.validate()?;
    let mut db = state.db.clone();
    let mut tx = db.transaction().await?;
    human(&mut tx, &actor).await?;
    let id = uuid::Uuid::new_v4().to_string();
    let bot = uuid::Uuid::new_v4().to_string();
    let username = input.bot_username.clone().unwrap_or_else(|| {
        let slug = crate::auth::sanitize_for_user_name(&input.name, &bot);
        format!(
            "{}_{}",
            slug.chars().take(60).collect::<String>(),
            &bot[..8]
        )
    });
    toasty::sql::statement(
        "INSERT INTO users(id,user_name,display_name,is_bot) VALUES($1,$2,$3,true)",
    )
    .bind(bot.as_str())
    .bind(username)
    .bind(input.name.trim())
    .exec(&mut tx)
    .await?;
    toasty::sql::statement("INSERT INTO apps(id,owner_id,bot_user_id,name,description,icon_url,manifest) VALUES($1,$2,$3,$4,$5,NULLIF($6,''),$7)")
 .bind(id.as_str()).bind(actor.id.as_str()).bind(bot.as_str()).bind(input.name.trim()).bind(input.description.as_str()).bind(input.icon_url.as_deref().unwrap_or("")).bind(serde_json::to_string(&input.manifest).unwrap()).exec(&mut tx).await?;
    toasty::sql::statement("UPDATE users SET app_id=$1,avatar_url=NULLIF($3,'') WHERE id=$2")
        .bind(id.as_str())
        .bind(bot.as_str())
        .bind(input.icon_url.as_deref().unwrap_or(""))
        .exec(&mut tx)
        .await?;
    audit(&mut tx, &id, &actor.id, "created").await?;
    tx.commit().await?;
    Ok(Json(json!({"id":id,"bot_user_id":bot,"status":"draft"})))
}
async fn update(
    State(state): State<AppState>,
    actor: AuthUser,
    Path(id): Path<String>,
    Json(input): Json<AppInput>,
) -> Result<Json<Value>, AppError> {
    let mut db = state.db.clone();
    let mut tx = db.transaction().await?;
    let app = can_manage(&mut tx, &state, &actor, &id).await?;
    // 管理権限と標準 App（読み取り専用）の判定を、入力の検証より先にする。標準 App の Bot のユーザー名（zoobot）は
    // 予約語なので、先に検証すると、そのままの設定を送った編集が 403 ではなく 400 になる。
    standard_app_is_read_only(&app)?;
    input.validate()?;
    if let Some(expected) = &input.expected_updated_at {
        let current = one(&mut tx,"SELECT json_build_object('same',updated_at=$2::text::timestamp)::text FROM apps WHERE id=$1",&[&id,expected]).await
            .map_err(|_| AppError::BadRequest("Invalid expected_updated_at".into()))?;
        if current["same"] != true {
            return Err(AppError::Conflict(
                "App was updated by someone else; reload before saving".into(),
            ));
        }
    }
    let old: Manifest = serde_json::from_str(app["manifest"].as_str().unwrap())
        .map_err(|e| AppError::Internal(e.into()))?;
    let changed = old != input.manifest;
    toasty::sql::statement("UPDATE apps SET name=$2,description=$3,icon_url=NULLIF($4,''),manifest=$5,revision=revision+CASE WHEN $6::boolean THEN 1 ELSE 0 END,status=CASE WHEN $6::boolean THEN 'draft' ELSE status END,updated_at=CURRENT_TIMESTAMP WHERE id=$1")
 .bind(id.as_str()).bind(input.name.trim()).bind(input.description.as_str()).bind(input.icon_url.as_deref().unwrap_or("")).bind(serde_json::to_string(&input.manifest).unwrap()).bind(if changed {"true"}else{"false"}).exec(&mut tx).await?;
    toasty::sql::statement("UPDATE users SET display_name=$2,avatar_url=NULLIF($3,''),user_name=COALESCE(NULLIF($4,''),user_name),updated_at=CURRENT_TIMESTAMP WHERE id=$1").bind(app["bot_user_id"].as_str().unwrap()).bind(input.name.trim()).bind(input.icon_url.as_deref().unwrap_or("")).bind(input.bot_username.as_deref().unwrap_or("")).exec(&mut tx).await?;
    audit(&mut tx, &id, &actor.id, "updated").await?;
    let saved = one(&mut tx,"SELECT json_build_object('updated_at',updated_at,'revision',revision)::text FROM apps WHERE id=$1",&[&id]).await?;
    tx.commit().await?;
    Ok(Json(
        json!({"id":id,"status":if changed {json!("draft")}else{app["status"].clone()},"updated_at":saved["updated_at"],"revision":saved["revision"]}),
    ))
}
async fn action(
    State(state): State<AppState>,
    actor: AuthUser,
    Path((id, action)): Path<(String, String)>,
    body: Option<Json<Value>>,
) -> Result<Json<Value>, AppError> {
    let mut db = state.db.clone();
    let mut tx = db.transaction().await?;
    let app = can_manage(&mut tx, &state, &actor, &id).await?;
    let admin =
        crate::auth::rbac::is_workspace_admin(&mut tx, &actor.id, state.config.dev_auth_enabled)
            .await?;
    if app["deleted_at"].as_str().is_some() {
        return Err(AppError::NotFound("App was deleted".into()));
    }
    if action == "delete" && !super::AppRole::from_str_value(&app["role"]).can_administer() {
        return Err(AppError::Forbidden(
            "Only the developer or an administrator can delete this app".into(),
        ));
    }
    let result=match action.as_str(){
 "submit"=>{toasty::sql::statement("UPDATE apps SET status='pending' WHERE id=$1").bind(id.as_str()).exec(&mut tx).await?;json!({"status":"pending"})},
 "install"=>{
  if !admin {return Err(AppError::Forbidden("Administrator approval required".into()));}
  if body.as_ref().and_then(|b|b.0["revision"].as_i64())!=app["revision"].as_i64() {return Err(AppError::Conflict("App configuration changed; review the current revision before approval".into()));}
  if app["status"]!="pending" {return Err(AppError::BadRequest("Submit the app for approval first".into()));}
  let manifest:Manifest=serde_json::from_str(app["manifest"].as_str().unwrap()).map_err(|e|AppError::Internal(e.into()))?;manifest.validate()?;
  invalidate_ui(&mut tx,&id).await?;
  let system_key=app["system_key"].as_str();
  // 標準 App は、有効なインストールの scope を狭めない再承認なら、資格情報（と OAuth の code）を失効させない
  // （docs/apps.md の「標準 App」）。Secret の差し替えなしに manifest を更新できるようにするため。投稿グラントは、
  // scope から messages:write.unjoined が外れたときだけトリガー（app_post_grants_revoke）が失効させる。
  let keep_credentials=system_key.is_some() && keeps_scopes(&mut tx,&id,&manifest).await?;
  let installation=uuid::Uuid::new_v4().to_string();
  // レート上限（rate_limit_per_minute）は、標準 App ならトリガー（app_installations_rate_limit）が入れる。
  toasty::sql::statement("INSERT INTO app_installations(id,app_id,approved_by,scopes,manifest,revision) SELECT $2,id,$3,(manifest::jsonb->'scopes')::text,manifest,revision FROM apps WHERE id=$1 ON CONFLICT(app_id) DO UPDATE SET active=true,approved_by=EXCLUDED.approved_by,scopes=EXCLUDED.scopes,manifest=EXCLUDED.manifest,revision=EXCLUDED.revision")
  .bind(id.as_str()).bind(installation).bind(actor.id.as_str()).exec(&mut tx).await?;
  if keep_credentials {
   audit(&mut tx,&id,&actor.id,"install.credentials_kept").await?;
  } else {
   toasty::sql::statement("UPDATE app_credentials SET revoked_at=now() WHERE installation_id IN(SELECT id FROM app_installations WHERE app_id=$1)").bind(id.as_str()).exec(&mut tx).await?;
   toasty::sql::statement("UPDATE app_oauth_codes SET used_at=now() WHERE installation_id IN(SELECT id FROM app_installations WHERE app_id=$1)").bind(id.as_str()).exec(&mut tx).await?;
  }
  toasty::sql::statement("UPDATE app_deliveries SET expires_at=now(),lease_token=NULL,last_error='App authorization changed' WHERE installation_id IN(SELECT id FROM app_installations WHERE app_id=$1) AND acked_at IS NULL").bind(id.as_str()).exec(&mut tx).await?;
  toasty::sql::statement("UPDATE apps SET status='installed' WHERE id=$1").bind(id.as_str()).exec(&mut tx).await?;
  json!({"status":"installed"})
 },
 "delete" | "disable"=>{
  if action=="delete" && app["system_key"].as_str().is_some() {return Err(AppError::Forbidden("Standard apps cannot be deleted; disable them instead".into()));}
  // The bot leaves every channel below. In encrypted channels it may have joined as an E2EE device
  // (#366): bump their membership_epoch first, so members stop using sessions it holds. The bulk bump
  // takes the bot's member lock and then the channel rows (the lock order in routes/e2ee.rs).
  crate::routes::e2ee_channels::bump_user_epochs(&mut tx,app["bot_user_id"].as_str().unwrap()).await?;
  invalidate_ui(&mut tx,&id).await?;
  toasty::sql::statement("UPDATE app_files SET public_token_hash=NULL WHERE installation_id IN(SELECT id FROM app_installations WHERE app_id=$1)").bind(id.as_str()).exec(&mut tx).await?;
  if action=="delete" {toasty::sql::statement("UPDATE apps SET deleted_at=now() WHERE id=$1").bind(id.as_str()).exec(&mut tx).await?;}
  toasty::sql::statement("UPDATE apps SET status='disabled' WHERE id=$1").bind(id.as_str()).exec(&mut tx).await?;
  toasty::sql::statement("UPDATE app_installations SET active=false WHERE app_id=$1").bind(id.as_str()).exec(&mut tx).await?;
  toasty::sql::statement("UPDATE app_credentials SET revoked_at=now() WHERE installation_id IN(SELECT id FROM app_installations WHERE app_id=$1)").bind(id.as_str()).exec(&mut tx).await?;
  toasty::sql::statement("DELETE FROM channel_user WHERE user_id=$1").bind(app["bot_user_id"].as_str().unwrap()).exec(&mut tx).await?;
  json!({"status":"disabled"})
 },
 "rotate-signing-secret"=>{
  one(&mut tx,"UPDATE app_installations SET signing_secret=$2 WHERE app_id=$1 AND active RETURNING json_build_object('signing_secret',signing_secret)::text",&[&id,&secret("zoo_sign_")]).await?
 },
 "verify-endpoint"=>{
  let connection=one(&mut tx,"SELECT json_build_object('url',manifest::jsonb->>'event_url','signing',signing_secret)::text FROM app_installations WHERE app_id=$1 AND active AND manifest::jsonb->>'transport'='http'",&[&id]).await?;
  super::dispatcher_api::verify_endpoint(connection["url"].as_str().unwrap_or(""),connection["signing"].as_str().unwrap()).await?;
  one(&mut tx,"UPDATE app_installations SET endpoint_verified_at=now() WHERE app_id=$1 RETURNING json_build_object('verified_at',endpoint_verified_at)::text",&[&id]).await?
 },
 "connection"=>{
  one(&mut tx,"SELECT json_build_object('signing_secret',signing_secret)::text FROM app_installations WHERE app_id=$1 AND active",&[&id]).await?
 },
 "token"=>{
  let i=one(&mut tx,"SELECT json_build_object('id',i.id,'scopes',i.scopes::jsonb)::text FROM app_installations i JOIN apps a ON a.id=i.app_id WHERE i.app_id=$1 AND i.active AND a.status='installed'",&[&id]).await?;
  mint(&mut tx,i["id"].as_str().unwrap(),None,&i["scopes"]).await?
 },
 _=>return Err(AppError::NotFound("Unknown app action".into()))
 };
    audit(&mut tx, &id, &actor.id, &action).await?;
    tx.commit().await?;
    Ok(Json(result))
}
/// `POST /api/apps/{id}/channels/{channel}` の本文（省略できる）。
#[derive(Default, serde::Deserialize)]
#[serde(deny_unknown_fields)]
struct AddChannelRequest {
    /// 暗号化チャンネルに入れるときの明示的な許可（#366）。`true` でなければ暗号化チャンネルには入れない。
    #[serde(default)]
    e2ee_allowed: bool,
}

async fn add_channel(
    State(state): State<AppState>,
    actor: AuthUser,
    Path((id, channel)): Path<(String, String)>,
    body: axum::body::Bytes,
) -> Result<Json<Value>, AppError> {
    // 本文は省略できる（今までのクライアントは本文なしで送る）。`null` も省略と同じに扱う。
    let req: AddChannelRequest = if body.iter().all(u8::is_ascii_whitespace) {
        AddChannelRequest::default()
    } else {
        serde_json::from_slice::<Option<AddChannelRequest>>(&body)
            .map_err(|e| AppError::BadRequest(e.to_string()))?
            .unwrap_or_default()
    };
    let mut db = state.db.clone();
    let mut tx = db.transaction().await?;
    human(&mut tx, &actor).await?;
    let a=one(&mut tx,"SELECT json_build_object('bot',a.bot_user_id,'manifest',a.manifest::jsonb,'e2ee',EXISTS(SELECT 1 FROM app_installations i WHERE i.app_id=a.id AND i.active AND i.scopes::jsonb ? $2))::text FROM apps a WHERE a.id=$1 AND a.status='installed'",&[&id,E2EE_DEVICE_SCOPE]).await?;
    if a["manifest"]["notification_only"] == true {
        return Err(AppError::BadRequest(
            "Manage notification-only apps through webhook settings".into(),
        ));
    }
    let bot = a["bot"].as_str().unwrap_or_default().to_owned();
    // 暗号化チャンネルでは、Bot のメンバー単位のロック（端末の削除などでの一括の epoch の増加と直列にする）を、
    // チャンネルの行より前に取る（routes/channels.rs の add_user_to_channel と同じ順）。encrypted は true から
    // false に戻らないので、true と読めばそのまま判定できる。false と読んだら、暗号化への切り替え（#367）と直列にする。
    let encrypted = query(
        &mut tx,
        "SELECT json_build_object('encrypted', encrypted)::text FROM channels WHERE id = $1",
        &[channel.as_str()],
    )
    .await?
    .first()
    .is_some_and(|row| row["encrypted"] == true);
    if encrypted {
        crate::routes::e2ee_channels::lock_members(&mut tx, &[bot.as_str()]).await?;
        toasty::sql::statement("SELECT 1 FROM channels WHERE id = $1 FOR NO KEY UPDATE")
            .bind(channel.as_str())
            .exec(&mut tx)
            .await?;
    } else {
        crate::routes::e2ee_channels::ensure_still_plaintext(&mut tx, &channel).await?;
    }
    let c = crate::models::Channel::get_by_id(&mut tx, channel.as_str()).await?;
    let admin =
        crate::auth::rbac::is_workspace_admin(&mut tx, &actor.id, state.config.dev_auth_enabled)
            .await?;
    if c.is_dm || c.deleted_at.is_some() || c.archive_at.is_some() {
        return Err(AppError::BadRequest("Unavailable channel".into()));
    }
    let member = crate::models::ChannelUser::filter(
        crate::models::ChannelUser::fields()
            .channel_id()
            .eq(channel.as_str())
            .and(
                crate::models::ChannelUser::fields()
                    .user_id()
                    .eq(actor.id.as_str()),
            ),
    )
    .first()
    .exec(&mut tx)
    .await?
    .is_some();
    if (c.is_private && !member)
        || !crate::auth::rbac::can_add_member(
            c.is_private,
            &c.created_user_id,
            &actor.id,
            member,
            admin,
            false,
        )
    {
        return Err(AppError::Forbidden(
            "Cannot add an app to this channel".into(),
        ));
    }
    // 暗号化チャンネルに入れられるのは、E2EE の端末を持つ Bot（e2ee:device を認めたインストール）だけで、
    // チャンネルのメンバーが明示的に許可したときだけ（#366）。非公開チャンネルの存在を漏らさないよう、
    // 上のメンバーの確認のあとで判定する。
    if c.encrypted {
        if a["e2ee"] != true {
            return Err(crate::routes::e2ee_channels::apps_forbidden());
        }
        if !req.e2ee_allowed {
            return Err(crate::routes::e2ee_channels::bot_consent_required());
        }
        crate::routes::e2ee_channels::require_bot_device(&mut tx, &bot).await?;
    }
    let already = crate::models::ChannelUser::filter(
        crate::models::ChannelUser::fields()
            .channel_id()
            .eq(channel.as_str())
            .and(
                crate::models::ChannelUser::fields()
                    .user_id()
                    .eq(bot.as_str()),
            ),
    )
    .first()
    .exec(&mut tx)
    .await?
    .is_some();
    if !already {
        if c.encrypted {
            crate::routes::e2ee_channels::check_member_limit(&mut tx, &channel, 1).await?;
            // 許可は channel_user の行より先に置く（DB のトリガー `e2ee_reject_bot_members` が見る）。
            toasty::sql::statement("INSERT INTO e2ee_bot_grants(channel_id,bot_user_id,granted_by) VALUES($1,$2,$3) ON CONFLICT (channel_id,bot_user_id) DO UPDATE SET granted_by=EXCLUDED.granted_by,created_at=now()").bind(channel.as_str()).bind(bot.as_str()).bind(actor.id.as_str()).exec(&mut tx).await?;
        }
        toasty::sql::statement("INSERT INTO channel_user(channel_id,user_id,joined_at) VALUES($1,$2,CURRENT_TIMESTAMP) ON CONFLICT DO NOTHING").bind(channel.as_str()).bind(bot.as_str()).exec(&mut tx).await?;
        // メンバーが実際に増えたときだけ増やす（参加した Bot の端末は、これ以降のセッションだけを受け取る）。
        if c.encrypted {
            crate::routes::e2ee_channels::bump_channel_epoch(&mut tx, &channel).await?;
        }
    }
    audit(
        &mut tx,
        &id,
        &actor.id,
        if c.encrypted {
            "channel.added_e2ee"
        } else {
            "channel.added"
        },
    )
    .await?;
    tx.commit().await?;
    Ok(Json(json!({"ok":true})))
}
async fn remove_channel(
    State(state): State<AppState>,
    actor: AuthUser,
    Path((id, channel)): Path<(String, String)>,
) -> Result<Json<Value>, AppError> {
    let mut db = state.db.clone();
    let mut tx = db.transaction().await?;
    human(&mut tx, &actor).await?;
    let encrypted = query(
        &mut tx,
        "SELECT json_build_object('encrypted', encrypted)::text FROM channels WHERE id = $1",
        &[channel.as_str()],
    )
    .await?
    .first()
    .is_some_and(|row| row["encrypted"] == true);
    if encrypted {
        // 退出と同じく、Bot のメンバー単位のロック、チャンネルの行の順に取る。
        let bots = query(
            &mut tx,
            "SELECT to_json(bot_user_id)::text FROM apps WHERE id = $1",
            &[id.as_str()],
        )
        .await?;
        let bots: Vec<&str> = bots.iter().filter_map(Value::as_str).collect();
        crate::routes::e2ee_channels::lock_members(&mut tx, &bots).await?;
        toasty::sql::statement("SELECT 1 FROM channels WHERE id = $1 FOR NO KEY UPDATE")
            .bind(channel.as_str())
            .exec(&mut tx)
            .await?;
    } else {
        // 平文と読んだあとに暗号化へ切り替わっていたら (#367)、epoch を増やさずに外さない
        crate::routes::e2ee_channels::ensure_still_plaintext(&mut tx, &channel).await?;
    }
    let c = crate::models::Channel::get_by_id(&mut tx, channel.as_str()).await?;
    let admin =
        crate::auth::rbac::is_workspace_admin(&mut tx, &actor.id, state.config.dev_auth_enabled)
            .await?;
    if !crate::auth::rbac::can_manage_channel(&c.created_user_id, &actor.id, admin, c.is_dm) {
        return Err(AppError::Forbidden("Channel manager required".into()));
    }
    // Bot の許可（e2ee_bot_grants）は、channel_user の行の削除のトリガーで消える（#366）。
    let removed = toasty::sql::statement("DELETE FROM channel_user WHERE channel_id=$1 AND user_id IN(SELECT bot_user_id FROM apps WHERE id=$2)").bind(channel.as_str()).bind(id.as_str()).exec(&mut tx).await?;
    // 暗号化チャンネルでは、外した Bot の端末にそれ以降のセッションを配らないよう、epoch を増やす。
    if c.encrypted && removed > 0 {
        crate::routes::e2ee_channels::bump_channel_epoch(&mut tx, &channel).await?;
    }
    audit(&mut tx, &id, &actor.id, "channel.removed").await?;
    tx.commit().await?;
    Ok(Json(json!({"ok":true})))
}
async fn deliveries(
    State(state): State<AppState>,
    actor: AuthUser,
    Path(id): Path<String>,
) -> Result<Json<Value>, AppError> {
    let mut db = state.db.clone();
    let mut tx = db.transaction().await?;
    can_manage(&mut tx, &state, &actor, &id).await?;
    let rows=query(&mut tx,"SELECT json_build_object('id',d.id,'event_id',event_id,'type',event_type,'attempts',attempts,'acked_at',acked_at,'last_error',last_error,'created_at',d.created_at)::text FROM app_deliveries d JOIN app_installations i ON i.id=d.installation_id WHERE i.app_id=$1 ORDER BY d.created_at DESC LIMIT 100",&[&id]).await?;
    Ok(Json(json!(rows)))
}
async fn retry(
    State(state): State<AppState>,
    actor: AuthUser,
    Path((id, delivery)): Path<(String, String)>,
) -> Result<Json<Value>, AppError> {
    let mut db = state.db.clone();
    let mut tx = db.transaction().await?;
    can_manage(&mut tx, &state, &actor, &id).await?;
    let row=one(&mut tx,"UPDATE app_deliveries SET available_at=now(),expires_at=now()+interval '24 hours',lease_until=NULL,lease_token=NULL,last_error=NULL WHERE id=$1 AND installation_id IN(SELECT id FROM app_installations WHERE app_id=$2 AND active) AND acked_at IS NULL RETURNING json_build_object('id',id)::text",&[&delivery,&id]).await?;
    audit(&mut tx, &id, &actor.id, "delivery.retried").await?;
    // 再送は INSERT ではなく UPDATE なので、トリガーでは dispatcher が起きない。明示的に通知する。
    one(
        &mut tx,
        "SELECT json_build_object('notified',pg_notify('app_delivery','') IS NULL)::text",
        &[],
    )
    .await?;
    tx.commit().await?;
    Ok(Json(row))
}

/// 監査履歴の絞り込みと keyset（`records/audit` だけが使う）。
#[derive(Deserialize, Default)]
#[serde(deny_unknown_fields)]
struct RecordsQuery {
    /// `posts`: 参加していないチャンネルへの投稿の記録（action が `unjoined.`）。省略時は管理操作だけ。
    #[serde(default)]
    category: Option<String>,
    /// 前のページの最後の行の `created_at` と `id`（`posts` だけ。新しい順の keyset）。
    #[serde(default)]
    before_at: Option<String>,
    #[serde(default)]
    before_id: Option<String>,
}

/// 管理操作と投稿の記録は、別の部分索引（app_audit_log_admin・app_audit_log_posts）を新しい順に最大 100 件読む。
/// 投稿の記録がどれだけ増えても、管理操作の履歴が読む行は 100 行まで。
async fn records(
    State(s): State<AppState>,
    actor: AuthUser,
    Path((id, kind)): Path<(String, String)>,
    Query(q): Query<RecordsQuery>,
) -> Result<Json<Value>, AppError> {
    let mut db = s.db.clone();
    let mut tx = db.transaction().await?;
    super::can_view(&mut tx, &s, &actor, &id).await?;
    if kind == "audit" && q.category.as_deref() == Some("posts") {
        let rows = match (&q.before_at, &q.before_id) {
            (Some(at), Some(before)) => {
                // 解析した時刻を UTC（`Z`）の表記で渡す。jiff は PostgreSQL が受け付けない ±16:00 以上の
                // オフセットも読めるので、元の文字列のままだと 500 になる。
                // PostgreSQL の timestamptz は 0001 年より前（UTC）を受け付けないので、その前は 400 にする。
                let invalid = || AppError::BadRequest("before_at must be a timestamp".into());
                let at = at.parse::<jiff::Timestamp>().map_err(|_| invalid())?;
                if at < jiff::Timestamp::from_second(-62135596800).map_err(|_| invalid())? {
                    return Err(invalid());
                }
                let at = at.to_string();
                query(&mut tx,"SELECT row_to_json(l)::text FROM app_audit_log l WHERE app_id=$1 AND action LIKE 'unjoined.%' AND (created_at,id)<($2::timestamptz,$3) ORDER BY created_at DESC,id DESC LIMIT 100",&[&id,&at,before]).await?
            }
            (None, None) => {
                query(&mut tx,"SELECT row_to_json(l)::text FROM app_audit_log l WHERE app_id=$1 AND action LIKE 'unjoined.%' ORDER BY created_at DESC,id DESC LIMIT 100",&[&id]).await?
            }
            _ => {
                return Err(AppError::BadRequest(
                    "before_at and before_id go together".into(),
                ));
            }
        };
        return Ok(Json(json!(rows)));
    }
    if q.category.is_some() || q.before_at.is_some() || q.before_id.is_some() {
        return Err(AppError::BadRequest(
            "Only category=posts of the audit records takes these parameters".into(),
        ));
    }
    let credentials;
    let sql = match kind.as_str() {
        "versions" => {
            "SELECT json_build_object('revision',revision,'manifest',manifest::jsonb,'created_at',created_at)::text FROM app_versions WHERE app_id=$1 ORDER BY revision DESC LIMIT 100"
        }
        "audit" => {
            "SELECT row_to_json(l)::text FROM app_audit_log l WHERE app_id=$1 AND action NOT LIKE 'unjoined.%' ORDER BY created_at DESC LIMIT 100"
        }
        "credentials" => {
            credentials = format!(
                "SELECT json_build_object('id',t.id,'user_id',user_id,'scopes',t.scopes::jsonb,'expires_at',expires_at,'refresh_expires_at',t.created_at+interval '{REFRESH_TOKEN_TTL}','revoked_at',revoked_at)::text FROM app_credentials t JOIN app_installations i ON i.id=t.installation_id WHERE i.app_id=$1 ORDER BY t.created_at DESC LIMIT 100"
            );
            &credentials
        }
        _ => return Err(AppError::NotFound("Unknown app records".into())),
    };
    Ok(Json(json!(query(&mut tx, sql, &[&id]).await?)))
}
async fn revoke_credential(
    State(s): State<AppState>,
    actor: AuthUser,
    Path((id, credential)): Path<(String, String)>,
) -> Result<Json<Value>, AppError> {
    let mut db = s.db.clone();
    let mut tx = db.transaction().await?;
    can_manage(&mut tx, &s, &actor, &id).await?;
    one(&mut tx,"UPDATE app_credentials SET revoked_at=now() WHERE id=$1 AND installation_id IN(SELECT id FROM app_installations WHERE app_id=$2) RETURNING '{}'::text",&[&credential,&id]).await?;
    audit(&mut tx, &id, &actor.id, "credential.revoked").await?;
    tx.commit().await?;
    Ok(Json(json!({"ok":true})))
}
async fn revoke_consent(
    State(s): State<AppState>,
    actor: AuthUser,
    Path(id): Path<String>,
) -> Result<Json<Value>, AppError> {
    let mut db = s.db.clone();
    let mut tx = db.transaction().await?;
    human(&mut tx, &actor).await?;
    lock_app_installation(&mut tx, &id).await?;
    toasty::sql::statement("UPDATE app_credentials SET revoked_at=now() WHERE user_id=$1 AND installation_id IN(SELECT id FROM app_installations WHERE app_id=$2)").bind(actor.id.as_str()).bind(id.as_str()).exec(&mut tx).await?;
    toasty::sql::statement("UPDATE app_oauth_codes SET used_at=now() WHERE user_id=$1 AND installation_id IN(SELECT id FROM app_installations WHERE app_id=$2)").bind(actor.id.as_str()).bind(id.as_str()).exec(&mut tx).await?;
    audit(&mut tx, &id, &actor.id, "user.consent_revoked").await?;
    tx.commit().await?;
    Ok(Json(json!({"ok":true})))
}
async fn metrics(State(s): State<AppState>, actor: AuthUser) -> Result<Json<Value>, AppError> {
    let mut db = s.db.clone();
    let mut tx = db.transaction().await?;
    if !crate::auth::rbac::is_workspace_admin(&mut tx, &actor.id, s.config.dev_auth_enabled).await?
    {
        return Err(AppError::Forbidden("Administrator required".into()));
    }
    let v=one(&mut tx,"SELECT json_build_object('pending',count(*) FILTER(WHERE acked_at IS NULL AND expires_at>now()),'failed',count(*) FILTER(WHERE acked_at IS NULL AND expires_at<=now()),'delivered',count(*) FILTER(WHERE acked_at IS NOT NULL),'retried',count(*) FILTER(WHERE attempts>1),'oldest_pending_seconds',COALESCE(extract(epoch FROM now()-min(created_at) FILTER(WHERE acked_at IS NULL AND expires_at>now())),0))::text FROM app_deliveries",&[]).await?;
    Ok(Json(v))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct MetricsQuery {
    /// 集計する直近の時間数（1〜720、既定 24）。配信履歴の保持は 30 日。
    hours: Option<u32>,
}
/// 開発者（と管理者）が自分の App の配信状況を見る。集計はこのサーバーの `app_deliveries` から
/// 直接行うので、zoo-dispatcher が 0 台でも返せる。HTTP と WebSocket の両方を含む。
/// `statement_timeout` などによる中断（SQLSTATE 57014）か。
fn is_query_canceled(err: &AppError) -> bool {
    let AppError::Database(e) = err else {
        return false;
    };
    let mut curr: Option<&(dyn std::error::Error + 'static)> = Some(e);
    while let Some(e) = curr {
        if e.downcast_ref::<tokio_postgres::Error>()
            .and_then(|pg| pg.code())
            .is_some_and(|c| *c == tokio_postgres::error::SqlState::QUERY_CANCELED)
        {
            return true;
        }
        curr = e.source();
    }
    false
}
async fn app_metrics(
    State(s): State<AppState>,
    actor: AuthUser,
    Path(id): Path<String>,
    q: Result<Query<MetricsQuery>, axum::extract::rejection::QueryRejection>,
) -> Result<Json<Value>, AppError> {
    // 解析に失敗しても、他の 400 と同じ JSON（`error`）で返す。
    let Query(q) = q.map_err(|_| AppError::BadRequest("Invalid query parameters".into()))?;
    let hours = q.hours.unwrap_or(24);
    if !(1..=720).contains(&hours) {
        return Err(AppError::BadRequest(
            "hours must be between 1 and 720".into(),
        ));
    }
    let hours = hours.to_string();
    let mut db = s.db.clone();
    let mut tx = db.transaction().await?;
    human(&mut tx, &actor).await?;
    // 読み取りだけなので、can_manage のようにロックは取らない。
    let app = one(
        &mut tx,
        "SELECT json_build_object('id',id,'owner_id',owner_id)::text FROM apps WHERE id=$1",
        &[id.as_str()],
    )
    .await?;
    if !super::is_manager(&mut tx, &s, &actor, &app).await? {
        return Err(AppError::Forbidden(
            "Only the developer or an administrator can view this app's metrics".into(),
        ));
    }
    // 集計が長引いても DB を占有しないよう、この読み取りには時間制限を付ける。
    toasty::sql::statement("SET LOCAL statement_timeout = '5s'")
        .exec(&mut tx)
        .await?;
    // 時間ごとの区切りは UTC の正時にそろえる（DB のセッション TimeZone に依存させない）。
    toasty::sql::statement("SET LOCAL TIME ZONE 'UTC'")
        .exec(&mut tx)
        .await?;
    // delivered=ACK 済み、failed=ACK されないまま期限切れ、pending=未 ACK で期限内。
    // pending と oldest_pending_seconds は窓と無関係に、いま滞留している全件。ただし app.rate_limited は除く
    // （管理者向けの GET /api/apps/metrics は除かないので、その分だけ値が違いうる）。
    // 窓は現在の時間を含む `hours` 個の時間（先頭は時の頭から）で、hourly は必ず `hours` 要素。
    // 成功率は完了したもの（delivered + failed）に対する割合で、保留中は含めない。
    let v=one(&mut tx,r#"WITH d AS (
 SELECT created_at,acked_at,expires_at,attempts,extract(epoch from acked_at-created_at) AS latency
 FROM app_deliveries
 WHERE installation_id IN(SELECT id FROM app_installations WHERE app_id=$1)
 AND event_type<>'app.rate_limited'
 AND created_at>=date_trunc('hour',now())-make_interval(hours=>$2::int-1)
), backlog AS (
 SELECT count(*) AS pending,
  COALESCE(extract(epoch from now()-min(created_at)),0) AS oldest
 FROM app_deliveries
 WHERE installation_id IN(SELECT id FROM app_installations WHERE app_id=$1)
 AND event_type<>'app.rate_limited' AND acked_at IS NULL AND expires_at>now()
), totals AS (
 SELECT count(*) FILTER(WHERE acked_at IS NOT NULL) AS delivered,
  count(*) FILTER(WHERE acked_at IS NULL AND expires_at<=now()) AS failed,
  count(*) FILTER(WHERE attempts>1) AS retried,
  percentile_cont(0.5) WITHIN GROUP(ORDER BY latency) FILTER(WHERE acked_at IS NOT NULL) AS p50,
  percentile_cont(0.95) WITHIN GROUP(ORDER BY latency) FILTER(WHERE acked_at IS NOT NULL) AS p95
 FROM d
), hours AS (
 SELECT h FROM generate_series(date_trunc('hour',now())-make_interval(hours=>$2::int-1),date_trunc('hour',now()),interval '1 hour') h
), hourly AS (
 SELECT hours.h,
  count(d.*) FILTER(WHERE d.acked_at IS NOT NULL) AS delivered,
  count(d.*) FILTER(WHERE d.acked_at IS NULL AND d.expires_at<=now()) AS failed,
  count(d.*) FILTER(WHERE d.acked_at IS NULL AND d.expires_at>now()) AS pending,
  percentile_cont(0.95) WITHIN GROUP(ORDER BY d.latency) FILTER(WHERE d.acked_at IS NOT NULL) AS p95
 FROM hours LEFT JOIN d ON date_trunc('hour',d.created_at)=hours.h GROUP BY hours.h
)
SELECT json_build_object(
 'window_hours',$2::int,
 'totals',(SELECT json_build_object('delivered',delivered,'failed',failed,'pending',(SELECT pending FROM backlog),'retried',retried,
   'success_rate',CASE WHEN delivered+failed>0 THEN delivered::float8/(delivered+failed) END,
   'oldest_pending_seconds',(SELECT oldest FROM backlog),'p50_seconds',p50,'p95_seconds',p95) FROM totals),
 'hourly',(SELECT COALESCE(json_agg(json_build_object('hour',to_char(h AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:00:00"Z"'),'delivered',delivered,'failed',failed,'pending',pending,'p95_seconds',p95) ORDER BY h),'[]'::json) FROM hourly)
)::text"#,&[id.as_str(),hours.as_str()]).await.map_err(|e| {
        // 5 秒の制限（SQLSTATE 57014: query_canceled）に当たったら、500 ではなく 503 にする。
        // メッセージの文言ではなく SQLSTATE で判定する（lc_messages に依存しない）。
        if is_query_canceled(&e) {
            tracing::warn!("App metrics query hit the statement timeout");
            AppError::ServiceUnavailable(
                "Metrics query timed out; try a smaller hours, or the app has a large backlog of undelivered events".into(),
            )
        } else {
            e
        }
    })?;
    Ok(Json(v))
}

async fn invalidate_ui(tx: &mut toasty::Transaction<'_>, app: &str) -> Result<(), AppError> {
    for table in ["app_ui", "app_responses"] {
        toasty::sql::statement(format!("DELETE FROM {table} WHERE installation_id IN(SELECT id FROM app_installations WHERE app_id=$1)")).bind(app).exec(tx).await?;
    }
    Ok(())
}

/// 標準 App（`system_key`）の名前・説明・アイコン・manifest は、Zoo のマイグレーションが管理する。
pub(super) fn standard_app_is_read_only(app: &Value) -> Result<(), AppError> {
    if app["system_key"].as_str().is_some() {
        return Err(AppError::Forbidden(
            "Standard apps are configured by Zoo and cannot be edited".into(),
        ));
    }
    Ok(())
}

/// 有効なインストールがあり、承認する manifest の scope がその scope をすべて含むか（狭めない再承認か）。
/// インストールの行は `can_manage` がロックしている。
async fn keeps_scopes(
    tx: &mut toasty::Transaction<'_>,
    app: &str,
    manifest: &Manifest,
) -> Result<bool, AppError> {
    let scopes =
        serde_json::to_string(&manifest.scopes).map_err(|e| AppError::Internal(e.into()))?;
    let rows = query(
        tx,
        "SELECT json_build_object('keep',active AND scopes::jsonb <@ $2::jsonb)::text FROM app_installations WHERE app_id=$1",
        &[app, &scopes],
    )
    .await?;
    Ok(rows.first().is_some_and(|row| row["keep"] == true))
}

/// App あたりのコラボレーターの上限。
const MAX_COLLABORATORS: i64 = 20;
async fn collaborators(
    State(state): State<AppState>,
    actor: AuthUser,
    Path(id): Path<String>,
) -> Result<Json<Value>, AppError> {
    let mut db = state.db.clone();
    let mut tx = db.transaction().await?;
    // 読み取りだけなので can_manage のようにロックは取らない。
    human(&mut tx, &actor).await?;
    let app = one(
        &mut tx,
        "SELECT json_build_object('id',id,'owner_id',owner_id)::text FROM apps WHERE id=$1",
        &[id.as_str()],
    )
    .await?;
    require_manager(&mut tx, &state, &actor, &app).await?;
    let rows = query(
        &mut tx,
        "SELECT json_build_object('user_id',user_id,'added_by',added_by,'created_at',created_at)::text FROM app_collaborators WHERE app_id=$1 ORDER BY created_at,user_id LIMIT 100",
        &[id.as_str()],
    )
    .await?;
    Ok(Json(json!(rows)))
}
async fn add_collaborator(
    State(state): State<AppState>,
    actor: AuthUser,
    Path((id, user)): Path<(String, String)>,
) -> Result<Json<Value>, AppError> {
    let mut db = state.db.clone();
    let mut tx = db.transaction().await?;
    // can_manage が App の行をロックするので、上限の確認と追加は同じ App への要求と直列になる。
    let app = can_manage(&mut tx, &state, &actor, &id).await?;
    if !AppRole::from_str_value(&app["role"]).can_administer() {
        return Err(AppError::Forbidden(
            "Only the developer or an administrator can add collaborators".into(),
        ));
    }
    if app["system_key"].as_str().is_some() {
        return Err(AppError::BadRequest(
            "Standard apps have no collaborators".into(),
        ));
    }
    if app["owner_id"] == user.as_str() {
        return Err(AppError::BadRequest(
            "The developer already manages this app".into(),
        ));
    }
    let target = one(
        &mut tx,
        "SELECT json_build_object('bot',is_bot,'disabled',is_deactivated)::text FROM users WHERE id=$1",
        &[user.as_str()],
    )
    .await
    .map_err(|_| AppError::NotFound("User not found".into()))?;
    if target["bot"] == true || target["disabled"] == true {
        return Err(AppError::BadRequest(
            "Only active members can be collaborators".into(),
        ));
    }
    let exists = query(
        &mut tx,
        "SELECT '{}'::text FROM app_collaborators WHERE app_id=$1 AND user_id=$2",
        &[id.as_str(), user.as_str()],
    )
    .await?;
    if exists.is_empty() {
        let count = one(
            &mut tx,
            "SELECT json_build_object('n',count(*))::text FROM app_collaborators WHERE app_id=$1",
            &[id.as_str()],
        )
        .await?;
        if count["n"].as_i64().unwrap_or(0) >= MAX_COLLABORATORS {
            return Err(AppError::BadRequest(format!(
                "An app can have at most {MAX_COLLABORATORS} collaborators"
            )));
        }
        toasty::sql::statement(
            "INSERT INTO app_collaborators(app_id,user_id,added_by) VALUES($1,$2,$3)",
        )
        .bind(id.as_str())
        .bind(user.as_str())
        .bind(actor.id.as_str())
        .exec(&mut tx)
        .await?;
        audit_target(&mut tx, &id, &actor.id, "collaborator.added", &user).await?;
    }
    // ロックを待つ間に操作した利用者が停止されていたら、権限の変更を確定しない。
    human(&mut tx, &actor).await?;
    tx.commit().await?;
    Ok(Json(json!({"ok":true})))
}
async fn remove_collaborator(
    State(state): State<AppState>,
    actor: AuthUser,
    Path((id, user)): Path<(String, String)>,
) -> Result<Json<Value>, AppError> {
    let mut db = state.db.clone();
    let mut tx = db.transaction().await?;
    let app = can_manage(&mut tx, &state, &actor, &id).await?;
    // コラボレーター自身は、自分だけを外せる。
    if !AppRole::from_str_value(&app["role"]).can_administer() && user != actor.id {
        return Err(AppError::Forbidden(
            "Only the developer or an administrator can remove other collaborators".into(),
        ));
    }
    let removed =
        toasty::sql::statement("DELETE FROM app_collaborators WHERE app_id=$1 AND user_id=$2")
            .bind(id.as_str())
            .bind(user.as_str())
            .exec(&mut tx)
            .await?;
    if removed > 0 {
        audit_target(&mut tx, &id, &actor.id, "collaborator.removed", &user).await?;
    }
    // ロックを待つ間に操作した利用者が停止されていたら、権限の変更を確定しない。
    human(&mut tx, &actor).await?;
    tx.commit().await?;
    Ok(Json(json!({"ok":true})))
}
