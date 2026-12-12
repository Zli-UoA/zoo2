//! 標準 App（`apps.system_key`。docs/apps.md の「標準 App」）と、マイグレーションが seed する zoobot。
//!
//! zoobot は DB に 1 行しかないので、このファイルのテストは 1 つにまとめる（同じ DB を使う他のテストとは
//! 触る行が重ならない）。DB は実行のたびに作り直さないので、前回の実行で承認済み・無効化済みでも動くように書く。
use axum::{
    Router,
    body::{Body, to_bytes},
    http::{Request, StatusCode},
};
use backend::{config::Config, db::init_db, routes::create_router, state::AppState};
use serde_json::{Value, json};
use tower::ServiceExt;
use uuid::Uuid;

const ZOOBOT_APP: &str = "7a6f6f62-6f74-4a00-8000-000000000001";
const ZOOBOT_USER: &str = "7a6f6f62-6f74-4a00-8000-000000000002";

async fn req(
    app: &Router,
    method: &str,
    path: &str,
    actor: &str,
    body: Value,
) -> (StatusCode, Value) {
    let mut r = Request::builder()
        .method(method)
        .uri(path)
        .header("content-type", "application/json");
    if actor.starts_with("zoo_at_") {
        r = r.header("authorization", format!("Bearer {actor}"));
    } else {
        r = r.header("x-dev-user", actor);
    }
    let response = app
        .clone()
        .oneshot(r.body(Body::from(body.to_string())).unwrap())
        .await
        .unwrap();
    let status = response.status();
    let bytes = to_bytes(response.into_body(), usize::MAX).await.unwrap();
    (
        status,
        serde_json::from_slice(&bytes).unwrap_or(Value::Null),
    )
}

async fn sql(state: &AppState, statement: &str, params: &[&str]) -> anyhow::Result<Vec<Value>> {
    let mut db = state.db.clone();
    let mut tx = db.transaction().await?;
    let rows = backend::apps::query(&mut tx, statement, params).await?;
    tx.commit().await?;
    Ok(rows)
}

async fn detail(router: &Router, admin: &str) -> Value {
    let (status, app) = req(
        router,
        "GET",
        &format!("/api/apps/{ZOOBOT_APP}"),
        admin,
        Value::Null,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{app}");
    app
}

async fn action(router: &Router, admin: &str, name: &str, body: Value) -> (StatusCode, Value) {
    req(
        router,
        "POST",
        &format!("/api/apps/{ZOOBOT_APP}/actions/{name}"),
        admin,
        body,
    )
    .await
}

/// 承認待ちにして、今のリビジョンを承認する。
async fn approve(router: &Router, admin: &str) {
    let app = detail(router, admin).await;
    if app["status"] != "pending" {
        let (status, v) = action(router, admin, "submit", Value::Null).await;
        assert_eq!(status, StatusCode::OK, "{v}");
    }
    let revision = detail(router, admin).await["revision"].clone();
    let (status, v) = action(router, admin, "install", json!({ "revision": revision })).await;
    assert_eq!(status, StatusCode::OK, "{v}");
}

/// 標準 App の設定を変えるマイグレーションと同じく、`zoo.system_app_migration` を立てたトランザクションで実行する。
async fn migrate(state: &AppState, statement: &str, params: &[&str]) -> anyhow::Result<Vec<Value>> {
    let mut db = state.db.clone();
    let mut tx = db.transaction().await?;
    backend::apps::query(
        &mut tx,
        "SELECT json_build_object('on',set_config('zoo.system_app_migration','on',true))::text",
        &[],
    )
    .await?;
    let rows = backend::apps::query(&mut tx, statement, params).await?;
    tx.commit().await?;
    Ok(rows)
}

/// マイグレーションで manifest を変える（標準 App の manifest は API では変えられない）。
async fn set_scopes(state: &AppState, scopes: &Value) -> anyhow::Result<()> {
    migrate(
        state,
        "UPDATE apps SET manifest=jsonb_set(manifest::jsonb,'{scopes}',$2::jsonb)::text,revision=revision+1,status='pending',updated_at=CURRENT_TIMESTAMP WHERE id=$1 RETURNING '{}'::text",
        &[ZOOBOT_APP, &scopes.to_string()],
    )
    .await?;
    Ok(())
}

async fn post(router: &Router, token: &str, channel: &str) -> (StatusCode, Value) {
    req(
        router,
        "POST",
        "/api/apps/v1/messages",
        token,
        json!({"id":Uuid::new_v4().to_string(),"channel_id":channel,"content":"zoobot test"}),
    )
    .await
}

async fn dm(router: &Router, token: &str, user: &str) -> String {
    let (status, dm) = req(
        router,
        "POST",
        "/api/apps/v1/dms",
        token,
        json!({"target_user_ids":[user]}),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{dm}");
    dm["data"]["id"].as_str().unwrap().to_owned()
}

#[tokio::test]
async fn zoobot_is_seeded_pending_undeletable_and_keeps_credentials_on_widening_reapproval()
-> anyhow::Result<()> {
    let mut config = Config::from_env();
    config.dev_auth_enabled = true;
    let db = init_db(&config.database_url).await?;
    let state = AppState::new(db.clone(), config);
    let router = create_router(state.clone());
    let admin = backend::auth::DEFAULT_DEV_USER_ID;
    let member = Uuid::new_v4().to_string();
    for actor in [&member, &admin.to_string()] {
        let status = req(&router,"POST","/api/users",actor,json!({"id":actor,"user_name":format!("stdapp_{}",Uuid::new_v4().simple()),"display_name":"Standard app tester"})).await.0;
        assert!(status == StatusCode::OK || (actor == admin && status == StatusCode::CONFLICT));
    }

    // seed: ユーザー名 zoobot の Bot と、system_key 付きの App。
    let app = detail(&router, admin).await;
    assert_eq!(app["system_key"], "zoobot", "{app}");
    assert_eq!(app["bot_user_id"], ZOOBOT_USER);
    assert_eq!(app["bot_username"], "zoobot");
    assert_eq!(app["owner_id"], ZOOBOT_USER);
    let seeded_scopes = app["manifest"]["scopes"].clone();
    for scope in [
        "messages:read.addressed",
        "messages:write.unjoined",
        "dm:write",
        "commands:read",
    ] {
        assert!(
            seeded_scopes
                .as_array()
                .unwrap()
                .contains(&Value::from(scope)),
            "{scope}"
        );
    }
    assert_eq!(app["manifest"]["command_availability"], "workspace");
    // 一覧にも system_key が出る（管理者は承認待ちの App も見える）。
    let (status, list) = req(&router, "GET", "/api/apps", admin, Value::Null).await;
    assert_eq!(status, StatusCode::OK, "{list}");
    let listed = list
        .as_array()
        .unwrap()
        .iter()
        .find(|a| a["id"] == ZOOBOT_APP)
        .expect("zoobot is listed for administrators");
    assert_eq!(listed["system_key"], "zoobot");

    // 予約語: 一般の App の Bot も、利用者も zoobot を名乗れない。
    let (status, v) = req(
        &router,
        "POST",
        "/api/apps",
        &member,
        json!({"name":"Impostor","bot_username":"zoobot"}),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{v}");

    // 前回の実行の状態に関係なく、無効化から始める（Bot がチャンネルから外れ、資格情報が失効する）。
    if app["status"] == "installed" {
        let (status, v) = action(&router, admin, "disable", Value::Null).await;
        assert_eq!(status, StatusCode::OK, "{v}");
    }
    approve(&router, admin).await;
    let app = detail(&router, admin).await;
    assert_eq!(app["status"], "installed");
    // 承認で、標準 App のレート上限（600/分）がインストールに入る。
    assert_eq!(app["installation"]["rate_limit_per_minute"], 600, "{app}");
    // 承認で、トリガーが Bot をメンションでき、新規 DM の宛先候補に出せる（bot_dm_enabled）ようにする。
    let bot_flags = || async {
        sql(
            &state,
            "SELECT json_build_object('mentionable',bot_mentionable,'dm',bot_dm_enabled)::text FROM users WHERE id=$1",
            &[ZOOBOT_USER],
        )
        .await
        .map(|rows| rows[0].clone())
    };
    let bot = bot_flags().await?;
    assert_eq!(bot["mentionable"], true);
    assert_eq!(bot["dm"], true, "{bot}");
    let (status, token) = action(&router, admin, "token", Value::Null).await;
    assert_eq!(status, StatusCode::OK, "{token}");
    let access = token["access_token"].as_str().unwrap().to_owned();
    let refresh = token["refresh_token"].as_str().unwrap().to_owned();
    // 一般の App の上限（120/分）を超えても 429 にならない。
    for _ in 0..125 {
        let (status, v) = req(
            &router,
            "GET",
            "/api/apps/v1/post-grants",
            &access,
            Value::Null,
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{v}");
    }
    // 600 件目までは通り、601 件目で 429。今の分の窓を 599 件にしてから 2 回送る（分をまたいだらやり直す）。
    let mut limited = false;
    for _ in 0..3 {
        sql(
            &state,
            "INSERT INTO app_rate_limits(installation_id,window_start,requests) SELECT id,date_trunc('minute',now()),599 FROM app_installations WHERE app_id=$1 ON CONFLICT(installation_id,window_start) DO UPDATE SET requests=599 RETURNING '{}'::text",
            &[ZOOBOT_APP],
        )
        .await?;
        let (status, v) = req(
            &router,
            "GET",
            "/api/apps/v1/post-grants",
            &access,
            Value::Null,
        )
        .await;
        assert_eq!(status, StatusCode::OK, "600th request: {v}");
        let (status, _) = req(
            &router,
            "GET",
            "/api/apps/v1/post-grants",
            &access,
            Value::Null,
        )
        .await;
        if status == StatusCode::TOO_MANY_REQUESTS {
            limited = true;
            break;
        }
    }
    assert!(limited, "the 601st request in a minute is rate limited");
    sql(
        &state,
        "DELETE FROM app_rate_limits WHERE installation_id IN(SELECT id FROM app_installations WHERE app_id=$1) RETURNING '{}'::text",
        &[ZOOBOT_APP],
    )
    .await?;
    // 旧 backend の承認（rate_limit_per_minute を書かない upsert）や手での変更でも、トリガーが標準 App の上限に戻す。
    let rate = sql(
        &state,
        "UPDATE app_installations SET rate_limit_per_minute=120,active=true WHERE app_id=$1 RETURNING json_build_object('limit',rate_limit_per_minute)::text",
        &[ZOOBOT_APP],
    )
    .await?;
    assert_eq!(rate[0]["limit"], 600);
    let direct = dm(&router, &access, &member).await;
    assert_eq!(post(&router, &access, &direct).await.0, StatusCode::OK);
    // 利用者の委任トークン（ユーザー代理操作）。scope を足す再承認では資格情報が残るが、更新しても scope は
    // 利用者が許可した範囲のまま広がらない（広がるのは Bot のトークンだけ）。
    let delegated_refresh = format!("zoo_rt_{}", Uuid::new_v4().simple());
    sql(
        &state,
        "INSERT INTO app_credentials(id,installation_id,user_id,token_hash,refresh_hash,scopes,expires_at) SELECT $1,i.id,$2,$3,$4,'[\"messages:read\"]',now()+interval '1 hour' FROM app_installations i WHERE i.app_id=$5 RETURNING '{}'::text",
        &[
            &Uuid::new_v4().to_string(),
            &member,
            &backend::apps::hash(&format!("zoo_at_{}", Uuid::new_v4().simple())),
            &backend::apps::hash(&delegated_refresh),
            ZOOBOT_APP,
        ],
    )
    .await?;

    // 投稿グラント（利用者の操作から作る許可）。ここでは行を直接置き、再承認で失効しないかを見る。
    let channel = Uuid::new_v4().to_string();
    let (status, v) = req(&router,"POST","/api/channels",&member,json!({"id":channel,"channel_name":format!("stdapp_{}",Uuid::new_v4().simple()),"is_private":false})).await;
    assert_eq!(status, StatusCode::OK, "{v}");
    let grant = Uuid::new_v4().to_string();
    sql(
        &state,
        "INSERT INTO app_post_grants(id,installation_id,channel_id,granted_by,source_event_id,expires_at) SELECT $1,i.id,$2,$3,$1,now()+interval '1 day' FROM app_installations i WHERE i.app_id=$4 RETURNING '{}'::text",
        &[&grant, &channel, &member, ZOOBOT_APP],
    )
    .await?;
    let grant_live = || async {
        sql(
            &state,
            "SELECT json_build_object('live',revoked_at IS NULL)::text FROM app_post_grants WHERE id=$1",
            &[&grant],
        )
        .await
        .map(|rows| rows[0]["live"] == true)
    };

    // scope を足す manifest の変更（マイグレーション）: 再承認までは止まり、再承認で同じ資格情報が戻る。
    let mut widened = seeded_scopes.as_array().unwrap().clone();
    widened.push(json!("reactions:write"));
    set_scopes(&state, &json!(widened)).await?;
    assert_eq!(
        post(&router, &access, &direct).await.0,
        StatusCode::UNAUTHORIZED
    );
    approve(&router, admin).await;
    assert_eq!(post(&router, &access, &direct).await.0, StatusCode::OK);
    assert!(grant_live().await?);
    let audit = sql(
        &state,
        "SELECT json_build_object('kept',count(*))::text FROM app_audit_log WHERE app_id=$1 AND action='install.credentials_kept' AND created_at>now()-interval '1 minute'",
        &[ZOOBOT_APP],
    )
    .await?;
    assert!(audit[0]["kept"].as_i64().unwrap() >= 1);
    // 更新で、足した scope を持つトークンになる。
    let (status, renewed) = req(
        &router,
        "POST",
        "/api/apps/oauth/token",
        &member,
        json!({"grant_type":"refresh_token","refresh_token":refresh}),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{renewed}");
    assert!(
        renewed["scopes"]
            .as_array()
            .unwrap()
            .contains(&json!("reactions:write")),
        "{renewed}"
    );
    let access = renewed["access_token"].as_str().unwrap().to_owned();
    assert_eq!(post(&router, &access, &direct).await.0, StatusCode::OK);
    let (status, delegated) = req(
        &router,
        "POST",
        "/api/apps/oauth/token",
        &member,
        json!({"grant_type":"refresh_token","refresh_token":delegated_refresh}),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{delegated}");
    assert_eq!(delegated["scopes"], json!(["messages:read"]), "{delegated}");

    // scope を狭める再承認は、一般の App と同じく資格情報を失効させる。messages:write.unjoined は残るので
    // グラントは残る。
    set_scopes(&state, &seeded_scopes).await?;
    approve(&router, admin).await;
    assert_eq!(
        post(&router, &access, &direct).await.0,
        StatusCode::UNAUTHORIZED
    );
    assert!(grant_live().await?);

    // 標準 App は編集・削除できない（無効化はできる）。
    let (status, v) = req(
        &router,
        "PATCH",
        &format!("/api/apps/{ZOOBOT_APP}"),
        admin,
        json!({"name":"Renamed"}),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN, "{v}");
    // 今の設定（予約語の Bot ユーザー名 zoobot を含む）をそのまま送っても、入力の検証（400）より先に
    // 読み取り専用の判定で 403 になる。
    let current = detail(&router, admin).await;
    let resend = json!({
        "name": current["name"],
        "description": current["description"],
        "bot_username": "zoobot",
        "manifest": current["manifest"],
    });
    let (status, v) = req(
        &router,
        "PATCH",
        &format!("/api/apps/{ZOOBOT_APP}"),
        admin,
        resend.clone(),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN, "{v}");
    // 管理権限のない利用者には、入力の内容によらず管理権限の判定（400 ではない）で断る。
    let (status, v) = req(
        &router,
        "PATCH",
        &format!("/api/apps/{ZOOBOT_APP}"),
        &member,
        resend,
    )
    .await;
    assert!(
        status == StatusCode::FORBIDDEN || status == StatusCode::NOT_FOUND,
        "{status} {v}"
    );
    let (status, v) = action(&router, admin, "delete", Value::Null).await;
    assert_eq!(status, StatusCode::FORBIDDEN, "{v}");
    // 旧 backend の削除・編集も、DB のトリガーが止める。削除はマイグレーションの指定があっても止める。
    let delete = "UPDATE apps SET deleted_at=now() WHERE id=$1 RETURNING '{}'::text";
    assert!(sql(&state, delete, &[ZOOBOT_APP]).await.is_err());
    assert!(migrate(&state, delete, &[ZOOBOT_APP]).await.is_err());
    let rename = "UPDATE apps SET name='Renamed',revision=revision+1,status='draft' WHERE id=$1 RETURNING '{}'::text";
    assert!(sql(&state, rename, &[ZOOBOT_APP]).await.is_err());
    let rename_bot = "UPDATE users SET user_name='zoobot_renamed' WHERE id=$1 RETURNING '{}'::text";
    assert!(sql(&state, rename_bot, &[ZOOBOT_USER]).await.is_err());
    // 状態（承認・無効化）だけの変更と、マイグレーションの指定付きの設定の変更は通る（値は戻す）。
    migrate(
        &state,
        "UPDATE apps SET description=description||' ' WHERE id=$1 RETURNING '{}'::text",
        &[ZOOBOT_APP],
    )
    .await?;
    migrate(
        &state,
        "UPDATE apps SET description=rtrim(description,' ') WHERE id=$1 RETURNING '{}'::text",
        &[ZOOBOT_APP],
    )
    .await?;
    assert_eq!(detail(&router, admin).await["status"], "installed");

    // 無効化から戻したあとの Bot DM: 無効化で Bot は DM からも外れるので、前の DM へそのまま投稿すると 404。
    // DM を開き直す（POST /api/apps/v1/dms）と、同じ DM に Bot が戻り、投稿できる。
    let (status, v) = action(&router, admin, "disable", Value::Null).await;
    assert_eq!(status, StatusCode::OK, "{v}");
    assert!(!grant_live().await?);
    // 無効化した Bot は、DM の宛先候補にも出さない。
    assert_eq!(bot_flags().await?["dm"], false);
    approve(&router, admin).await;
    let (status, token) = action(&router, admin, "token", Value::Null).await;
    assert_eq!(status, StatusCode::OK, "{token}");
    let access = token["access_token"].as_str().unwrap().to_owned();
    assert_eq!(
        post(&router, &access, &direct).await.0,
        StatusCode::NOT_FOUND
    );
    assert_eq!(dm(&router, &access, &member).await, direct);
    assert_eq!(post(&router, &access, &direct).await.0, StatusCode::OK);
    // 利用者の側から開いても、同じ DM になる。
    let (status, v) = req(
        &router,
        "POST",
        "/api/dms",
        &member,
        json!({"target_user_ids":[ZOOBOT_USER]}),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{v}");
    assert_eq!(v["data"]["id"], direct.as_str());
    Ok(())
}
