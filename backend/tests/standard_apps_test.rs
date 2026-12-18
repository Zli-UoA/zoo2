//! 標準 App（`apps.system_key`。docs/apps.md の「標準 App」）と、マイグレーションが seed する zoobot。
//!
//! zoobot は固定の ID の 1 行なので、環境の DB（開発用の DB を兼ねる）では動かさない。`DATABASE_URL` のサーバーに
//! 使い捨ての DB を作り、全マイグレーションを当ててから、その DB だけで zoobot を承認・無効化する（開発で承認して
//! 使っている zoobot のトークン・投稿グラント・チャンネル参加を失効させず、承認待ちの DB に承認済みの状態も残さない）。
#[path = "support/test_db.rs"]
mod test_db;
use axum::{
    Router,
    body::{Body, to_bytes},
    http::{Request, StatusCode},
};
use backend::{config::Config, db::init_db, routes::create_router, state::AppState};
use serde_json::{Value, json};
use tokio_postgres::NoTls;
use tower::ServiceExt;
use uuid::Uuid;

const ZOOBOT_APP: &str = "7a6f6f62-6f74-4a00-8000-000000000001";
const ZOOBOT_USER: &str = "7a6f6f62-6f74-4a00-8000-000000000002";

/// SQL を文ごとに分ける（`-- atlas:txmode none` のファイル用。`CREATE INDEX CONCURRENTLY` はトランザクションの外で
/// 1 文ずつ実行する必要がある）。文字列・引用符付きの識別子・ドル引用（`$$`・`$tag$`）・コメントの中の `;` では分けない。
fn split_statements(sql: &str) -> Vec<String> {
    let chars: Vec<char> = sql.chars().collect();
    let (mut out, mut current, mut i) = (Vec::new(), String::new(), 0);
    while i < chars.len() {
        let c = chars[i];
        if c == '-' && chars.get(i + 1) == Some(&'-') {
            while i < chars.len() && chars[i] != '\n' {
                i += 1;
            }
            continue;
        }
        if c == '\'' || c == '"' {
            current.push(c);
            i += 1;
            while i < chars.len() {
                current.push(chars[i]);
                i += 1;
                if chars[i - 1] == c {
                    break;
                }
            }
            continue;
        }
        if c == '$' {
            let end = chars[i + 1..]
                .iter()
                .position(|&d| !(d.is_ascii_alphanumeric() || d == '_'))
                .map(|p| i + 1 + p);
            if let Some(end) = end.filter(|&e| chars[e] == '$') {
                let tag: String = chars[i..=end].iter().collect();
                let body_start = end + 1;
                let rest: String = chars[body_start..].iter().collect();
                let close = rest.find(&tag).map_or(rest.len(), |p| p + tag.len());
                current.push_str(&tag);
                current.push_str(&rest[..close]);
                i = body_start + rest[..close].chars().count();
                continue;
            }
        }
        if c == ';' {
            if !current.trim().is_empty() {
                out.push(current.trim().to_owned());
            }
            current.clear();
        } else {
            current.push(c);
        }
        i += 1;
    }
    if !current.trim().is_empty() {
        out.push(current.trim().to_owned());
    }
    out
}

/// `DATABASE_URL` のサーバーに使い捨ての DB を作り、`infra/db/migrations` を当ててから `test` を動かし、最後に DB を消す。
/// マイグレーションの失敗・テストのエラー・panic のどれでも、結果を返す（panic なら投げ直す）前に DB を消す
/// （失敗を調べながら再実行しても、`standard_apps_` の DB が増えない）。panic を受け止めるため、本体は別タスクで動かす。
async fn with_disposable_database<F, Fut>(url: &str, test: F) -> anyhow::Result<()>
where
    F: FnOnce(String) -> Fut + Send + 'static,
    Fut: std::future::Future<Output = anyhow::Result<()>> + Send + 'static,
{
    let (admin, connection) = tokio_postgres::connect(url, NoTls).await?;
    let admin_task = tokio::spawn(connection);
    let name = format!("standard_apps_{}", Uuid::new_v4().simple());
    admin
        .batch_execute(&format!("CREATE DATABASE {name}"))
        .await?;
    drop(admin);
    admin_task.await??;
    let (base, query) = url.split_once('?').map_or((url, ""), |(b, q)| (b, q));
    let (server, _) = base
        .rsplit_once('/')
        .expect("DATABASE_URL has a database name");
    let target = if query.is_empty() {
        format!("{server}/{name}")
    } else {
        format!("{server}/{name}?{query}")
    };
    let outcome = tokio::spawn(async move {
        migrate_database(&target).await?;
        test(target).await
    })
    .await;
    let dropped = drop_database(url, &name).await;
    let result = match outcome {
        Ok(result) => result,
        Err(error) if error.is_panic() => std::panic::resume_unwind(error.into_panic()),
        Err(error) => Err(error.into()),
    };
    result.and(dropped)
}

/// `infra/db/migrations` を Atlas と同じ単位（ファイルごとのトランザクション。`txmode none` は文ごと）で当てる。
async fn migrate_database(target: &str) -> anyhow::Result<()> {
    let (client, connection) = tokio_postgres::connect(target, NoTls).await?;
    let task = tokio::spawn(connection);
    let mut migrations = std::fs::read_dir("../infra/db/migrations")?
        .map(|e| e.map(|e| e.path()))
        .collect::<Result<Vec<_>, _>>()?;
    migrations.retain(|p| p.extension().is_some_and(|s| s == "sql"));
    migrations.sort();
    for file in &migrations {
        let sql = std::fs::read_to_string(file)?;
        let result = if sql.lines().any(|l| l.trim() == "-- atlas:txmode none") {
            let mut result = Ok(());
            for statement in split_statements(&sql) {
                result = client.batch_execute(&statement).await;
                if result.is_err() {
                    break;
                }
            }
            result
        } else {
            client
                .batch_execute(&format!("BEGIN;\n{sql}\n;COMMIT;"))
                .await
        };
        result.map_err(|e| anyhow::anyhow!("{}: {e:?}", file.display()))?;
    }
    drop(client);
    task.await??;
    Ok(())
}

async fn drop_database(url: &str, name: &str) -> anyhow::Result<()> {
    let (admin, connection) = tokio_postgres::connect(url, NoTls).await?;
    let task = tokio::spawn(connection);
    admin
        .batch_execute(&format!("DROP DATABASE IF EXISTS {name} WITH (FORCE)"))
        .await?;
    drop(admin);
    task.await??;
    Ok(())
}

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
    let rows = crate::test_db::query(&mut tx, statement, params).await?;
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
    crate::test_db::query(
        &mut tx,
        "SELECT json_build_object('on',set_config('zoo.system_app_migration','on',true))::text",
        &[],
    )
    .await?;
    let rows = crate::test_db::query(&mut tx, statement, params).await?;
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
    let server_url = config.database_url.clone();
    with_disposable_database(&server_url, move |url| {
        config.database_url = url;
        run(config)
    })
    .await
}

async fn check_standard_zap(state: &AppState, router: &Router, admin: &str) -> anyhow::Result<()> {
    use backend::apps::hash;
    let base = format!("/api/zap/{ZOOBOT_APP}");
    let digest = hash(&format!("index.html\n{}\n", hash("x")));
    let definition = json!({
        "manifest": {"api":2,"entry":"index.html","sha256":digest,"bytes":1},
        "files": {"index.html":"eA=="}
    });
    let (status, body) = req(
        router,
        "POST",
        &format!("{base}/versions"),
        admin,
        json!({"label":"1", "definition":definition}),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN, "{body}");

    // 制限導入前の公開版を使い捨て DB にだけ再現する。
    let version = Uuid::new_v4().to_string();
    sql(
        state,
        "INSERT INTO zap_versions(app_id,id,label,definition,status)
        VALUES($1,$2,'legacy',$3,'approved') RETURNING '{}'::text",
        &[ZOOBOT_APP, &version, &definition.to_string()],
    )
    .await?;
    let release = sql(
        state,
        "INSERT INTO zap_releases(app_id,version_id,installation_revision)
        SELECT app_id,$2,revision FROM app_installations WHERE app_id=$1 AND active
        RETURNING json_build_object('version_id', version_id, 'release_id', release_id)::text",
        &[ZOOBOT_APP, &version],
    )
    .await?;
    for operation in ["submit", "approve", "reject", "publish"] {
        let path = format!("{base}/versions/{version}/{operation}");
        let (status, body) = req(router, "POST", &path, admin, Value::Null).await;
        assert_eq!(status, StatusCode::FORBIDDEN, "{operation}: {body}");
    }
    let (status, body) = req(
        router,
        "POST",
        &format!("{base}/stop"),
        admin,
        release[0].clone(),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    Ok(())
}

async fn run(config: Config) -> anyhow::Result<()> {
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
    // zoobot が実装したコマンド（/remind）だけを載せる。未実装のヘルプ（/zoobot）は補完に出さず、説明にも書かない。
    assert_eq!(app["manifest"]["commands"], json!(["remind"]), "{app}");
    assert_eq!(
        app["manifest"]["message_shortcuts"],
        json!(["remind_me"]),
        "{app}"
    );
    assert!(
        !app["description"].as_str().unwrap().contains("/zoobot"),
        "{app}"
    );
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
    check_standard_zap(&state, &router, admin).await?;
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
    // 承認待ちの間、有効な資格情報には 401（失効）ではなく 403 APP_PENDING_APPROVAL を返す。zoobot・SDK は
    // 401 の後の更新が 401 なら資格情報を捨てる（rejected_at）ので、ここが 401 だと再承認後に戻れない。
    let (status, v) = post(&router, &access, &direct).await;
    assert_eq!(status, StatusCode::FORBIDDEN, "{v}");
    assert_eq!(v["code"], "APP_PENDING_APPROVAL", "{v}");
    let (status, v) = req(&router, "GET", "/api/apps/v1/auth", &access, Value::Null).await;
    assert_eq!(status, StatusCode::FORBIDDEN, "{v}");
    assert_eq!(v["code"], "APP_PENDING_APPROVAL", "{v}");
    // 更新トークンも 403 で、使用済みにしない（承認の後に同じ更新トークンで更新できる。下の更新で確かめる）。
    for _ in 0..2 {
        let (status, v) = req(
            &router,
            "POST",
            "/api/apps/oauth/token",
            &member,
            json!({"grant_type":"refresh_token","refresh_token":refresh}),
        )
        .await;
        assert_eq!(status, StatusCode::FORBIDDEN, "{v}");
        assert_eq!(v["code"], "APP_PENDING_APPROVAL", "{v}");
    }
    // 知らないトークンは、承認待ちの App があっても 401 のまま（承認待ちを理由に区別しない）。
    let (status, v) = req(
        &router,
        "GET",
        "/api/apps/v1/auth",
        &format!("zoo_at_{}", Uuid::new_v4().simple()),
        Value::Null,
    )
    .await;
    assert_eq!(status, StatusCode::UNAUTHORIZED, "{v}");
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
    let refresh = renewed["refresh_token"].as_str().unwrap().to_owned();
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
    let (status, v) = post(&router, &access, &direct).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED, "{v}");
    // 失効した資格情報は、更新も 401（credentials_invalid。zoobot は rejected_at を記録して止まる）。
    let (status, v) = req(
        &router,
        "POST",
        "/api/apps/oauth/token",
        &member,
        json!({"grant_type":"refresh_token","refresh_token":refresh}),
    )
    .await;
    assert_eq!(status, StatusCode::UNAUTHORIZED, "{v}");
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
    let (status, token) = action(&router, admin, "token", Value::Null).await;
    assert_eq!(status, StatusCode::OK, "{token}");
    let before_disable = token["refresh_token"].as_str().unwrap().to_owned();
    let (status, v) = action(&router, admin, "disable", Value::Null).await;
    assert_eq!(status, StatusCode::OK, "{v}");
    assert!(!grant_live().await?);
    // 無効化は資格情報を失効させる。承認待ち（403）ではなく 401 になり、再び承認しても使えない。
    let (status, v) = req(
        &router,
        "POST",
        "/api/apps/oauth/token",
        &member,
        json!({"grant_type":"refresh_token","refresh_token":before_disable}),
    )
    .await;
    assert_eq!(status, StatusCode::UNAUTHORIZED, "{v}");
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

/// この PR の途中の版（初めの 20261213020000）を適用済みの DB を再現し、20261213040000 が今の定義にそろえるか。
/// 初めの版には、レート上限のトリガーと Bot のユーザー名を守るトリガーが無く、設定を守るトリガーは削除だけを見て、
/// 索引は installation_id だけだった（その版で承認すると上限は既定の 120）。2 回当てても同じ結果になる。
#[tokio::test]
async fn converge_migration_repairs_databases_from_the_first_standard_app_migration()
-> anyhow::Result<()> {
    let server_url = Config::from_env().database_url;
    with_disposable_database(&server_url, |url| async move {
        let (client, connection) = tokio_postgres::connect(&url, NoTls).await?;
        let task = tokio::spawn(connection);
        client
            .batch_execute(
                "DROP TRIGGER app_installations_rate_limit ON app_installations;
                 DROP TRIGGER users_keep_system_bot ON users;
                 CREATE OR REPLACE TRIGGER apps_keep_system BEFORE UPDATE OF deleted_at ON apps FOR EACH ROW EXECUTE FUNCTION apps_keep_system();
                 DROP INDEX app_credentials_live;
                 CREATE INDEX app_credentials_live ON app_credentials(installation_id) WHERE revoked_at IS NULL;
                 INSERT INTO app_installations(id,app_id,scopes,revision,manifest)
                  SELECT 'zoobot-old-install',id,(manifest::jsonb->'scopes')::text,revision,manifest FROM apps WHERE system_key='zoobot';",
            )
            .await?;
        let rate = || async {
            client
                .query_one(
                    "SELECT rate_limit_per_minute FROM app_installations WHERE id='zoobot-old-install'",
                    &[],
                )
                .await
                .map(|row| row.get::<_, i32>(0))
        };
        assert_eq!(rate().await?, 120);
        let converge = std::fs::read_to_string(
            "../infra/db/migrations/20261213040000_standard_app_converge.sql",
        )?;
        for _ in 0..2 {
            for statement in split_statements(&converge) {
                client.batch_execute(&statement).await?;
            }
        }
        assert_eq!(rate().await?, 600);
        let index: String = client
            .query_one("SELECT pg_get_indexdef('app_credentials_live'::regclass)", &[])
            .await?
            .get(0);
        assert!(index.contains("(installation_id, expires_at)"), "{index}");
        let triggers: Vec<String> = client
            .query(
                "SELECT pg_get_triggerdef(oid) FROM pg_trigger WHERE tgname IN('app_installations_rate_limit','apps_keep_system','users_keep_system_bot') ORDER BY tgname",
                &[],
            )
            .await?
            .iter()
            .map(|row| row.get(0))
            .collect();
        assert_eq!(triggers.len(), 3, "{triggers:?}");
        assert!(
            triggers[1].contains("BEFORE UPDATE ON public.apps"),
            "{triggers:?}"
        );
        // 守るトリガーが働く（Bot の改名と、標準 App の設定の変更を止める）。
        assert!(
            client
                .batch_execute("UPDATE users SET user_name='zoobot_renamed' WHERE user_name='zoobot'")
                .await
                .is_err()
        );
        assert!(
            client
                .batch_execute("UPDATE apps SET name='Renamed' WHERE system_key='zoobot'")
                .await
                .is_err()
        );
        drop(client);
        task.await??;
        anyhow::Ok(())
    })
    .await
}

/// この PR の途中の版の seed（commands に未実装のヘルプ zoobot を含む）を適用済みの DB を再現し、20261213050000 が
/// 今の seed（remind だけ）にそろえるか。承認済みのインストールと今の版の履歴も直し、承認の状態は変えない。2 回当てても同じ。
#[tokio::test]
async fn remind_only_migration_removes_the_unimplemented_help_command() -> anyhow::Result<()> {
    let server_url = Config::from_env().database_url;
    with_disposable_database(&server_url, |url| async move {
        let (client, connection) = tokio_postgres::connect(&url, NoTls).await?;
        let task = tokio::spawn(connection);
        let old_description = "Zoo の標準 Bot です。リマインダー（/remind）とヘルプ（/zoobot）を提供します。 / The built-in Zoo bot for reminders (/remind) and help (/zoobot).";
        client
            .batch_execute(&format!(
                "BEGIN;
                 SET LOCAL zoo.system_app_migration='on';
                 UPDATE apps SET description='{old_description}',manifest=jsonb_set(manifest::jsonb,'{{commands}}','[\"remind\",\"zoobot\"]')::text WHERE system_key='zoobot';
                 UPDATE app_versions v SET manifest=a.manifest FROM apps a WHERE a.id=v.app_id AND v.revision=a.revision AND a.system_key='zoobot';
                 INSERT INTO app_installations(id,app_id,scopes,revision,manifest)
                  SELECT 'zoobot-old-install',id,(manifest::jsonb->'scopes')::text,revision,manifest FROM apps WHERE system_key='zoobot';
                 COMMIT;"
            ))
            .await?;
        let fixup =
            std::fs::read_to_string("../infra/db/migrations/20261213050000_zoobot_remind_only.sql")?;
        for _ in 0..2 {
            // Atlas はこのファイルを 1 トランザクションで流す（SET LOCAL はその中だけで効く）。
            client
                .batch_execute(&format!("BEGIN;\n{fixup}\nCOMMIT;"))
                .await?;
        }
        let row = client
            .query_one(
                "SELECT a.status,a.description,(a.manifest::jsonb->'commands')::text,(v.manifest::jsonb->'commands')::text,(i.manifest::jsonb->'commands')::text
                 FROM apps a JOIN app_versions v ON v.app_id=a.id AND v.revision=a.revision JOIN app_installations i ON i.app_id=a.id
                 WHERE a.system_key='zoobot'",
                &[],
            )
            .await?;
        assert_eq!(row.get::<_, String>(0), "pending");
        assert_eq!(
            row.get::<_, String>(1),
            "Zoo の標準 Bot です。リマインダー（/remind）を提供します。 / The built-in Zoo bot for reminders (/remind)."
        );
        for column in 2..5 {
            let commands: Value = serde_json::from_str(row.get::<_, &str>(column))?;
            assert_eq!(commands, json!(["remind"]), "column {column}");
        }
        drop(client);
        task.await??;
        anyhow::Ok(())
    })
    .await
}

/// テストが panic・エラーで終わっても、使い捨ての DB を消してから結果を返す。
#[tokio::test]
async fn disposable_database_is_dropped_after_a_failure() -> anyhow::Result<()> {
    let server_url = Config::from_env().database_url;
    let database_of = |url: &str| -> String {
        let base = url.split_once('?').map_or(url, |(b, _)| b);
        base.rsplit_once('/').unwrap().1.to_owned()
    };
    let exists = |name: String| {
        let server_url = server_url.clone();
        async move {
            let (client, connection) = tokio_postgres::connect(&server_url, NoTls).await?;
            let task = tokio::spawn(connection);
            let found: bool = client
                .query_one(
                    "SELECT EXISTS(SELECT 1 FROM pg_database WHERE datname=$1)",
                    &[&name],
                )
                .await?
                .get(0);
            drop(client);
            task.await??;
            anyhow::Ok(found)
        }
    };
    let (sender, receiver) = std::sync::mpsc::channel();
    let panicking = sender.clone();
    let outcome = tokio::spawn({
        let server_url = server_url.clone();
        async move {
            with_disposable_database(&server_url, move |url| async move {
                panicking.send(database_of(&url)).unwrap();
                panic!("the test failed");
            })
            .await
        }
    })
    .await;
    assert!(outcome.unwrap_err().is_panic());
    let name = receiver.recv()?;
    assert!(!exists(name).await?, "dropped after a panic");
    let result = with_disposable_database(&server_url, move |url| async move {
        sender.send(database_of(&url)).unwrap();
        anyhow::bail!("the test returned an error")
    })
    .await;
    assert!(result.is_err());
    let name = receiver.recv()?;
    assert!(!exists(name).await?, "dropped after an error");
    Ok(())
}
