#[path = "support/test_db.rs"]
mod test_db;
use axum::{
    Router,
    body::{Body, to_bytes},
    http::{Request, StatusCode, header},
};
use base64::Engine;
use serde_json::{Value, json};
use test_db::query;
use tower::ServiceExt;
use wiremock::{
    Mock, MockServer, ResponseTemplate,
    matchers::{body_string_contains, header as header_is, method, path},
};

use backend::{
    config::Config, db::init_db, models::UserRole, routes::create_router, state::AppState,
};
use std::time::Duration;

async fn request(
    app: &Router,
    method: &str,
    uri: &str,
    user: Option<&str>,
    body: Option<Value>,
) -> anyhow::Result<(StatusCode, Value, Option<String>)> {
    let mut builder = Request::builder().method(method).uri(uri);
    if let Some(user) = user {
        builder = builder.header("X-Dev-User", user);
    }
    let body = match body {
        Some(value) => {
            builder = builder.header("content-type", "application/json");
            Body::from(serde_json::to_vec(&value)?)
        }
        None => Body::empty(),
    };
    let response = app.clone().oneshot(builder.body(body)?).await?;
    let status = response.status();
    let location = response
        .headers()
        .get(header::LOCATION)
        .and_then(|v| v.to_str().ok())
        .map(str::to_string);
    let bytes = to_bytes(response.into_body(), usize::MAX).await?;
    let value = serde_json::from_slice(&bytes).unwrap_or(Value::Null);
    Ok((status, value, location))
}

async fn sql(state: &AppState, statement: &str, params: &[&str]) -> anyhow::Result<Vec<Value>> {
    let mut db = state.db.clone();
    let mut tx = db.transaction().await?;
    let rows = query(&mut tx, statement, params).await?;
    tx.commit().await?;
    Ok(rows)
}

async fn exec(state: &AppState, statement: &str, params: &[&str]) -> anyhow::Result<()> {
    let mut db = state.db.clone();
    let mut tx = db.transaction().await?;
    let mut q = toasty::sql::statement(statement);
    for p in params {
        q = q.bind(*p);
    }
    q.exec(&mut tx).await?;
    tx.commit().await?;
    Ok(())
}

/// フィクスチャ行を作る (または整える) トランザクション。ロック順を検証するテスト群が
/// 見ているのは行ロックであってユーザー・チャンネル作成 API ではないため、API を通さず
/// 直接行を書き、そのトランザクション内の app イベントも止める
/// (`SET LOCAL zoo.suppress_app_events`)。
async fn exec_quiet(state: &AppState, statement: &str, params: &[&str]) -> anyhow::Result<()> {
    let mut db = state.db.clone();
    let mut tx = db.transaction().await?;
    toasty::sql::statement("SET LOCAL zoo.suppress_app_events = 'on'")
        .exec(&mut tx)
        .await?;
    let mut q = toasty::sql::statement(statement);
    for p in params {
        q = q.bind(*p);
    }
    q.exec(&mut tx).await?;
    tx.commit().await?;
    Ok(())
}

async fn create_user(app: &Router, name: &str) -> anyhow::Result<String> {
    let id = uuid::Uuid::new_v4().to_string();
    create_user_with_id(app, &id, name).await
}

/// 呼び出し側で決めた ID でユーザーを作る。ID は作成より前に決めて後片付けに記録できるので、
/// 作成の失敗が `Err` で返っても (パニックではなく) 消し漏れがない。
async fn create_user_with_id(app: &Router, id: &str, name: &str) -> anyhow::Result<String> {
    let (status, _, _) = request(
        app,
        "POST",
        "/api/users",
        Some(id),
        Some(json!({
            "id": id,
            "user_name": format!("{name}_{}", uuid::Uuid::new_v4().simple()),
            "display_name": name,
        })),
    )
    .await?;
    anyhow::ensure!(status == StatusCode::OK, "create user returned {status}");
    Ok(id.to_owned())
}

fn query_param(url: &str, name: &str) -> String {
    reqwest::Url::parse(&format!("https://x{url}"))
        .or_else(|_| reqwest::Url::parse(url))
        .unwrap()
        .query_pairs()
        .find(|(k, _)| k == name)
        .map(|(_, v)| v.into_owned())
        .unwrap_or_default()
}

/// Slack の `oauth.v2.access` を、code ごとに返す Slack ユーザーを変えてモックする
async fn mock_slack(team: &str) -> MockServer {
    let server = MockServer::start().await;
    for (code, slack_user, team_id) in [
        ("code-alice", "U1", team),
        ("code-carol", "U1", team),
        ("code-other-alice", "U3", team),
        ("code-other-team", "U2", "TOTHER"),
    ] {
        Mock::given(method("POST"))
            .and(path("/oauth.v2.access"))
            .and(header_is("authorization", "Basic Y2lkOnNlYw=="))
            .and(body_string_contains(format!("code={code}")))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                "ok": true,
                "authed_user": {"id": slack_user, "scope": "users:read", "access_token": format!("xoxp-{code}"), "token_type": "user"},
                "team": {"id": team_id, "name": "Zli"},
            })))
            .mount(&server)
            .await;
    }
    Mock::given(method("GET"))
        .and(path("/users.info"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "ok": true, "user": {"name": "alice", "profile": {"display_name": "Alice S"}}
        })))
        .mount(&server)
        .await;
    server
}

#[tokio::test]
async fn test_slack_account_link_reassigns_placeholder() -> anyhow::Result<()> {
    dotenvy::dotenv().ok();
    dotenvy::from_filename("../.env").ok();

    let team = format!("T{}", uuid::Uuid::new_v4().simple());
    let slack = mock_slack(&team).await;
    // 最初の失効は Slack 側の一時的なエラーで失敗し、2 回目で成功する
    Mock::given(method("POST"))
        .and(path("/auth.revoke"))
        .and(header_is("authorization", "Bearer xoxp-code-alice"))
        .respond_with(ResponseTemplate::new(429))
        .up_to_n_times(1)
        .with_priority(1)
        .expect(1)
        .mount(&slack)
        .await;
    Mock::given(method("POST"))
        .and(path("/auth.revoke"))
        .and(header_is("authorization", "Bearer xoxp-code-alice"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({"ok": true})))
        .with_priority(2)
        .expect(1)
        .mount(&slack)
        .await;

    // 連携済みの Slack ユーザーとの競合で拒否したときは、既存の連携の認可を消さないよう失効させない
    Mock::given(method("POST"))
        .and(path("/auth.revoke"))
        .and(header_is("authorization", "Bearer xoxp-code-carol"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({"ok": true})))
        .expect(0)
        .mount(&slack)
        .await;
    // 別の Slack アカウントへの付け替えは拒否し、受け取ったトークンは使わないので失効させる
    Mock::given(method("POST"))
        .and(path("/auth.revoke"))
        .and(header_is("authorization", "Bearer xoxp-code-other-alice"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({"ok": true})))
        .expect(1)
        .mount(&slack)
        .await;
    // 別のワークスペースのトークンは使わないので失効させる
    Mock::given(method("POST"))
        .and(path("/auth.revoke"))
        .and(header_is("authorization", "Bearer xoxp-code-other-team"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({"ok": true})))
        .expect(1)
        .mount(&slack)
        .await;

    let mut config = Config::from_env();
    config.dev_auth_enabled = true;
    config.slack.client_id = Some("cid".into());
    config.slack.client_secret = Some("sec".into());
    config.slack.team_id = Some(team.clone());
    config.slack.oauth_redirect_url = Some("https://zoo.example/api/slack/oauth/callback".into());
    config.slack.token_encryption_key =
        Some(base64::engine::general_purpose::STANDARD.encode([3u8; 32]));
    config.slack.api_base_url = slack.uri();
    let db = init_db(&config.database_url).await?;
    let state = AppState::new(db.clone(), config.clone());
    let app = create_router(state.clone());

    let alice = create_user(&app, "link_alice").await?;
    let bob = create_user(&app, "link_bob").await?;
    let carol = create_user(&app, "link_carol").await?;

    // ZIP 取り込みで作られるのと同じ形のプレースホルダと投稿
    let placeholder = backend::slack::user_id(&team, "U1");
    // 本人のユーザー名 (link_alice_…) より短くし、書き換えで本文が伸びるようにする
    let placeholder_name = format!(
        "slack-a.{}",
        &uuid::Uuid::new_v4().simple().to_string()[..8]
    );
    exec(
        &state,
        "INSERT INTO users(id,user_name,display_name,guest_kind) VALUES($1,$2,'alice (Slack)','deactivated')",
        &[&placeholder, &placeholder_name],
    )
    .await?;
    exec(
        &state,
        "INSERT INTO slack_users(team_id,slack_user_id,user_id,name) VALUES($1,'U1',$2,'alice')",
        &[&team, &placeholder],
    )
    .await?;
    let channel = uuid::Uuid::new_v4().to_string();
    let (status, _, _) = request(
        &app,
        "POST",
        "/api/channels",
        Some(&bob),
        Some(json!({"id": channel, "channel_name": format!("link_{}", uuid::Uuid::new_v4().simple()), "is_private": false})),
    )
    .await?;
    assert_eq!(status, StatusCode::OK);
    let message = uuid::Uuid::new_v4().to_string();
    exec(
        &state,
        "INSERT INTO channel_user(user_id,channel_id,joined_at) VALUES($1,$2,CURRENT_TIMESTAMP)",
        &[&placeholder, &channel],
    )
    .await?;
    exec(
        &state,
        "INSERT INTO messages(id,user_id,channel_id,content,created_at) VALUES($1,$2,$3,'from slack','2024-01-01 00:00:00')",
        &[&message, &placeholder, &channel],
    )
    .await?;
    // 取り込んだ本文のメンションは、取り込み時点のプレースホルダの名前で保存されている
    exec(
        &state,
        // 同期カーソルは 2024-01-01 00:00:02。それより新しい投稿 (00:00:03) は連携後も未読に残る
        "INSERT INTO slack_channels(team_id,slack_channel_id,channel_id,last_ts) VALUES($1,'C1',$2,'1704067202.000000')",
        &[&team, &channel],
    )
    .await?;
    exec(&state, "UPDATE channel_user SET import_team_id=$1,import_channel_id='C1' WHERE channel_id=$2 AND user_id=$3",&[&team,&channel,&placeholder]).await?;
    exec(&state, "INSERT INTO messages(id,user_id,channel_id,content,created_at,import_team_id,import_channel_id,import_version)
         VALUES(gen_random_uuid()::text,$1,$2,'history','2024-01-01 00:00:02',$3,'C1',1704067202)",&[&bob,&channel,&team]).await?;
    let p = &placeholder_name;
    let mentions = format!("@{p} hi (@{p}), @{p}. @{p}x @{p}.more mail@{p}");
    let (mentioned, unrelated) = (
        uuid::Uuid::new_v4().to_string(),
        uuid::Uuid::new_v4().to_string(),
    );
    exec(
        &state,
        "INSERT INTO messages(id,user_id,channel_id,content,created_at) VALUES($1,$2,$3,$4,'2024-01-01 00:00:01')",
        &[&mentioned, &bob, &channel, &mentions],
    )
    .await?;
    // 本文とカードの両方がある投稿は、取り込みで本文を見出し「Slack」のカードにも保存している。
    // カードの説明は MFM でないので、リンクの形が本文と違う
    let carded = uuid::Uuid::new_v4().to_string();
    let card = json!({"cards": [
        {"title": "Slack", "description": format!("@{p} outage, see status (https://status.example.com)")},
        {"title": "Status", "description": format!("@{p} in an attachment")},
    ]})
    .to_string();
    exec(
        &state,
        "INSERT INTO messages(id,user_id,channel_id,content,created_at,card) VALUES($1,$2,$3,$4,'2024-01-01 00:00:01',$5)",
        &[&carded, &bob, &channel, &format!("@{p} outage, see [status](https://status.example.com)"), &card],
    )
    .await?;
    // blocks から作った部品の投稿: 本文 (通知用の text) にはメンションがなく、部品の container の中にだけある
    let blocks_only = uuid::Uuid::new_v4().to_string();
    let blocks_doc = json!({"flags": 32768, "components": [
        {"type": 17, "components": [{"type": 10, "content": format!("deploy by @{p}")}]},
        {"type": 9, "components": [{"type": 10, "content": format!("owner @{p}")}], "accessory": {"type": 2, "style": 5, "label": "Open", "url": "https://example.com"}},
    ]})
    .to_string();
    exec(
        &state,
        "INSERT INTO messages(id,user_id,channel_id,content,created_at,components) VALUES($1,$2,$3,'Deploy finished','2024-01-01 00:00:01',$4)",
        &[&blocks_only, &bob, &channel, &blocks_doc],
    )
    .await?;
    // カードの説明が書き換えで上限 (4,000 文字) を超える投稿も、本文とカードの両方を書き換える (説明は上限で切る)
    let long_card = uuid::Uuid::new_v4().to_string();
    let long_card_description = format!("{} @{p}", "x".repeat(4000 - p.chars().count() - 2));
    let long_card_json = json!({"cards": [
        {"title": "Slack", "description": long_card_description},
        {"title": "Status", "description": "attachment"},
    ]})
    .to_string();
    exec(
        &state,
        "INSERT INTO messages(id,user_id,channel_id,content,created_at,card) VALUES($1,$2,$3,$4,'2024-01-01 00:00:01',$5)",
        &[&long_card, &bob, &channel, &format!("@{p} short"), &long_card_json],
    )
    .await?;
    exec(&state, "UPDATE messages SET import_team_id=$1,import_channel_id='C1',import_version=extract(epoch FROM created_at) WHERE channel_id=$2",&[&team,&channel]).await?;
    // 書き換えると上限 (40,000 文字) を超える本文は、切り詰めずにそのまま残す
    let long = uuid::Uuid::new_v4().to_string();
    let long_content = format!("@{p} {}", "x".repeat(40_000 - p.chars().count() - 2));
    exec(
        &state,
        "INSERT INTO messages(id,user_id,channel_id,content,created_at) VALUES($1,$2,$3,$4,'2024-01-01 00:00:03')",
        &[&long, &bob, &channel, &long_content],
    )
    .await?;
    // 他の人がプレースホルダの投稿へ Home で返信している
    let home_reply = uuid::Uuid::new_v4().to_string();
    exec(
        &state,
        "INSERT INTO home_posts(id,user_id,content,reply_user_id) VALUES($1,$2,'reply on Home',$3)",
        &[&home_reply, &bob, &placeholder],
    )
    .await?;
    // Slack から取り込んでいないチャンネルの本文は書き換えない
    let other = uuid::Uuid::new_v4().to_string();
    let (status, _, _) = request(
        &app,
        "POST",
        "/api/channels",
        Some(&bob),
        Some(json!({"id": other, "channel_name": format!("other_{}", uuid::Uuid::new_v4().simple()), "is_private": false})),
    )
    .await?;
    assert_eq!(status, StatusCode::OK);
    exec(
        &state,
        "INSERT INTO messages(id,user_id,channel_id,content,created_at) VALUES($1,$2,$3,$4,'2024-01-01 00:00:02')",
        &[&unrelated, &bob, &other, &format!("@{p}")],
    )
    .await?;
    // 同じ絵文字を本人とプレースホルダの両方が付けている
    for (id, user, emoji) in [
        ("r1", placeholder.as_str(), "👍"),
        ("r2", alice.as_str(), "👍"),
        ("r3", placeholder.as_str(), "🎉"),
    ] {
        exec(
            &state,
            "INSERT INTO message_reactions(id,message_id,user_id,emoji) VALUES($1,$2,$3,$4)",
            &[&format!("{id}-{message}"), &message, user, emoji],
        )
        .await?;
    }

    // 未連携の別のプレースホルダだけへのメンション。連携で書き換えないので、ロックもしない
    let bystander = uuid::Uuid::new_v4().to_string();
    let bystander_content = format!(
        "@slack-z.{} unrelated",
        &uuid::Uuid::new_v4().simple().to_string()[..8]
    );
    exec(
        &state,
        "INSERT INTO messages(id,user_id,channel_id,content,created_at) VALUES($1,$2,$3,$4,'2024-01-01 00:00:01')",
        &[&bystander, &bob, &channel, &bystander_content],
    )
    .await?;

    // 未連携の状態
    let (status, link, _) = request(&app, "GET", "/api/slack/link", Some(&alice), None).await?;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(link, json!({"configured": true, "link": null}));

    // 認可 URL
    let (status, started, _) =
        request(&app, "POST", "/api/slack/oauth/start", Some(&alice), None).await?;
    assert_eq!(status, StatusCode::OK);
    let url = started["authorize_url"].as_str().unwrap();
    assert!(url.starts_with("https://slack.com/oauth/v2/authorize?"));
    assert_eq!(query_param(url, "client_id"), "cid");
    assert_eq!(query_param(url, "team"), team);
    // 差分同期 (#292) とブリッジ (#293・#294) で使うスコープも、再連携を 1 回で済ませるため、先にまとめて求める
    assert_eq!(
        query_param(url, "user_scope"),
        "users:read,channels:history,groups:history,im:history,mpim:history,channels:read,groups:read,im:read,mpim:read,reactions:read,reactions:write,chat:write,files:read"
    );
    let state_param = query_param(url, "state");

    // Slack からの戻りはトークンを交換せず、フロントへ渡すだけ
    let (status, _, location) = request(
        &app,
        "GET",
        &format!("/api/slack/oauth/callback?code=code-alice&state={state_param}"),
        None,
        None,
    )
    .await?;
    assert!(status.is_redirection());
    let location = location.unwrap();
    assert!(location.starts_with("/settings?tab=slack&code=code-alice&state="));
    assert_eq!(query_param(&location, "state"), state_param);
    let (_, _, denied) = request(
        &app,
        "GET",
        "/api/slack/oauth/callback?error=access_denied&state=x",
        None,
        None,
    )
    .await?;
    assert_eq!(
        denied.as_deref(),
        Some("/settings?tab=slack&slack=error&reason=denied")
    );

    // 他人が作った state では完了できない (連携の CSRF 対策)
    let (status, _, _) = request(
        &app,
        "POST",
        "/api/slack/oauth/complete",
        Some(&bob),
        Some(json!({"code": "code-alice", "state": state_param})),
    )
    .await?;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    let (status, _, _) = request(
        &app,
        "POST",
        "/api/slack/oauth/complete",
        Some(&alice),
        Some(json!({"code": "code-alice", "state": "forged.state"})),
    )
    .await?;
    assert_eq!(status, StatusCode::BAD_REQUEST);

    // 本人なら連携できる。投稿の付け替えは API では行わない (投稿の多い人で応答が間に合わず、連携ごと巻き戻るため)
    let (status, linked, _) = request(
        &app,
        "POST",
        "/api/slack/oauth/complete",
        Some(&alice),
        Some(json!({"code": "code-alice", "state": state_param})),
    )
    .await?;
    assert_eq!(status, StatusCode::OK, "{linked}");
    assert_eq!(linked["link"]["slack_user_id"], "U1");
    assert_eq!(linked["link"]["team_allowed"], true);
    assert_eq!(linked["link"]["slack_user_name"], "Alice S");
    assert_eq!(linked["link"]["team_name"], "Zli");
    let owner = sql(
        &state,
        "SELECT json_build_object('user_id',user_id)::text FROM messages WHERE id=$1",
        &[&message],
    )
    .await?;
    assert_eq!(
        owner[0]["user_id"],
        placeholder.as_str(),
        "the link API must leave the move to the worker"
    );
    // 連携した時点で、そのワークスペースのチャンネルの同期を予約する
    let queued = sql(
        &state,
        "SELECT json_build_object('n',count(*))::text FROM slack_channel_syncs WHERE team_id=$1",
        &[&team],
    )
    .await?;
    assert_eq!(queued[0]["n"], 1);
    // 付け替えは、連携と同じトランザクションで待ち行列に入る (同期が終わるかどうかによらない)
    let moves = sql(
        &state,
        "SELECT json_build_object('user_id',user_id,'cursors',cursors)::text FROM slack_link_moves \
         WHERE team_id=$1 AND slack_user_id='U1'",
        &[&team],
    )
    .await?;
    assert_eq!(moves.len(), 1);
    assert_eq!(moves[0]["user_id"], alice.as_str());
    // プレースホルダが参加しているチャンネルの、連携時点で保存していた最後の取り込み投稿の時刻を保存する
    assert_eq!(
        moves[0]["cursors"],
        json!({ channel.as_str(): "1704067202.000000" })
    );

    // ワーカーの付け替え (run_moves) で、プレースホルダの投稿が本人へ移る。
    // 書き換えないメンションを含む投稿のロックは待たない (チームの投稿をまとめてロックしない)
    let mut held_db = state.db.clone();
    let mut held = held_db.transaction().await?;
    query(
        &mut held,
        "SELECT json_build_object('id',id)::text FROM messages WHERE id=$1 FOR UPDATE",
        &[&bystander],
    )
    .await?;
    let drained =
        tokio::time::timeout(Duration::from_secs(10), run_moves_for(&state, &team, "")).await;
    held.rollback().await?;
    drained.expect("the move must not wait for unrelated posts")?;
    assert!(
        sql(
            &state,
            "SELECT json_build_object('n',1)::text FROM slack_link_moves WHERE team_id=$1",
            &[&team],
        )
        .await?
        .is_empty(),
        "the queue row is removed once everything is moved"
    );

    let owner = sql(
        &state,
        "SELECT json_build_object('user_id',user_id)::text FROM messages WHERE id=$1",
        &[&message],
    )
    .await?;
    assert_eq!(owner[0]["user_id"], alice.as_str());
    let reactions = sql(
        &state,
        "SELECT json_build_object('user_id',user_id,'emoji',emoji)::text FROM message_reactions WHERE message_id=$1 ORDER BY emoji",
        &[&message],
    )
    .await?;
    assert_eq!(reactions.len(), 2);
    assert!(reactions.iter().all(|r| r["user_id"] == alice.as_str()));
    let members = sql(
        &state,
        "SELECT json_build_object('user_id',user_id)::text FROM channel_user WHERE channel_id=$1 ORDER BY user_id",
        &[&channel],
    )
    .await?;
    assert!(members.iter().any(|m| m["user_id"] == alice.as_str()));
    assert!(!members.iter().any(|m| m["user_id"] == placeholder.as_str()));
    // 新しく参加したチャンネルの既読位置は、参加元から取り込んだ最後の投稿まで
    let read = sql(
        &state,
        "SELECT json_build_object('at',last_read_at)::text FROM channel_read_states WHERE user_id=$1 AND channel_id=$2",
        &[&alice, &channel],
    )
    .await?;
    assert_eq!(read[0]["at"], "2024-01-01T00:00:02");
    let content = |id: String| {
        let state = state.clone();
        async move {
            sql(
                &state,
                "SELECT json_build_object('content',content)::text FROM messages WHERE id=$1",
                &[&id],
            )
            .await
            .unwrap()[0]["content"]
                .as_str()
                .unwrap()
                .to_string()
        }
    };
    let alice_name = sql(
        &state,
        "SELECT json_build_object('name',user_name)::text FROM users WHERE id=$1",
        &[&alice],
    )
    .await?[0]["name"]
        .as_str()
        .unwrap()
        .to_string();
    let a = &alice_name;
    assert_eq!(
        content(mentioned.clone()).await,
        format!("@{a} hi (@{a}), @{a}. @{p}x @{p}.more mail@{p}")
    );
    assert_eq!(content(unrelated.clone()).await, format!("@{p}"));
    // カードのある投稿は本文を表示しないので、本文を複製したテキストカードも書き換える。添付のカードはそのまま
    assert_eq!(
        content(carded.clone()).await,
        format!("@{a} outage, see [status](https://status.example.com)")
    );
    let stored = sql(
        &state,
        "SELECT json_build_object('card',card)::text FROM messages WHERE id=$1",
        &[&carded],
    )
    .await?;
    let stored: serde_json::Value = serde_json::from_str(stored[0]["card"].as_str().unwrap())?;
    assert_eq!(
        stored["cards"][0]["description"],
        format!("@{a} outage, see status (https://status.example.com)")
    );
    assert_eq!(
        stored["cards"][1]["description"],
        format!("@{p} in an attachment")
    );
    // 部品の中のメンションも書き換える。本文はそのまま
    assert_eq!(content(blocks_only.clone()).await, "Deploy finished");
    let rewritten = sql(
        &state,
        "SELECT json_build_object('components',components)::text FROM messages WHERE id=$1",
        &[&blocks_only],
    )
    .await?;
    let rewritten: serde_json::Value =
        serde_json::from_str(rewritten[0]["components"].as_str().unwrap())?;
    assert_eq!(
        rewritten["components"][0]["components"][0]["content"],
        format!("deploy by @{a}")
    );
    assert_eq!(
        rewritten["components"][1]["components"][0]["content"],
        format!("owner @{a}")
    );
    assert_eq!(content(long.clone()).await, long_content);
    assert_eq!(content(long_card.clone()).await, format!("@{a} short"));
    let kept = sql(
        &state,
        "SELECT json_build_object('card',card)::text FROM messages WHERE id=$1",
        &[&long_card],
    )
    .await?;
    let kept: serde_json::Value = serde_json::from_str(kept[0]["card"].as_str().unwrap())?;
    let expected: String = format!("{} @{a}", "x".repeat(4000 - p.chars().count() - 2))
        .chars()
        .take(4000)
        .collect();
    assert_eq!(kept["cards"][0]["description"], expected);
    assert_eq!(kept["cards"][1]["description"], "attachment");
    assert_eq!(content(bystander.clone()).await, bystander_content);
    let reply = sql(
        &state,
        "SELECT json_build_object('reply_user_id',reply_user_id)::text FROM home_posts WHERE id=$1",
        &[&home_reply],
    )
    .await?;
    assert_eq!(reply[0]["reply_user_id"], alice.as_str());
    let mapping = sql(
        &state,
        "SELECT json_build_object('user_id',user_id,'linked',linked)::text FROM slack_users WHERE team_id=$1 AND slack_user_id='U1'",
        &[&team],
    )
    .await?;
    assert_eq!(mapping[0], json!({"user_id": alice, "linked": true}));
    let stored = sql(
        &state,
        "SELECT json_build_object('token',access_token_enc)::text FROM slack_user_links WHERE user_id=$1",
        &[&alice],
    )
    .await?;
    let token = stored[0]["token"].as_str().unwrap();
    assert!(!token.contains("xoxp"), "the user token must be encrypted");
    assert_eq!(
        backend::slack::crypto::decrypt(&[3u8; 32], token)?,
        "xoxp-code-alice"
    );

    // 取り込み中に連携した場合、ワーカーがキャッシュしたプレースホルダへ書き込みが続くことがある。
    // 取り込みの最後に呼ぶ reconcile_team で、その分も本人へ移る。
    let late = uuid::Uuid::new_v4().to_string();
    exec(
        &state,
        "INSERT INTO messages(id,user_id,channel_id,content,created_at) VALUES($1,$2,$3,'late import','2024-01-02 00:00:00')",
        &[&late, &placeholder, &channel],
    )
    .await?;
    let mut held_db = state.db.clone();
    let mut held = held_db.transaction().await?;
    query(
        &mut held,
        "SELECT json_build_object('id',id)::text FROM messages WHERE id=$1 FOR UPDATE",
        &[&bystander],
    )
    .await?;
    let reconciled = tokio::time::timeout(Duration::from_secs(10), async {
        let mut db = state.db.clone();
        let mut tx = db.transaction().await?;
        slack_domain::link::reconcile_team(&mut tx, &team).await?;
        tx.commit().await?;
        anyhow::Ok(())
    })
    .await;
    held.rollback().await?;
    reconciled.expect("reconcile_team must not wait for unrelated posts")?;
    let owner = sql(
        &state,
        "SELECT json_build_object('user_id',user_id)::text FROM messages WHERE id=$1",
        &[&late],
    )
    .await?;
    assert_eq!(owner[0]["user_id"], alice.as_str());

    // 同じ Slack アカウントは別の Zoo ユーザーに連携できない
    let (_, started, _) =
        request(&app, "POST", "/api/slack/oauth/start", Some(&carol), None).await?;
    let carol_state = query_param(started["authorize_url"].as_str().unwrap(), "state");
    let (status, _, _) = request(
        &app,
        "POST",
        "/api/slack/oauth/complete",
        Some(&carol),
        Some(json!({"code": "code-carol", "state": carol_state})),
    )
    .await?;
    assert_eq!(status, StatusCode::CONFLICT);

    // 別のワークスペースのアカウントは拒否する
    let (status, _, _) = request(
        &app,
        "POST",
        "/api/slack/oauth/complete",
        Some(&carol),
        Some(json!({"code": "code-other-team", "state": carol_state})),
    )
    .await?;
    assert_eq!(status, StatusCode::FORBIDDEN);

    // 連携中に別の Slack アカウントで連携し直すと、いまのトークンを失わないよう拒否する
    let (_, started, _) =
        request(&app, "POST", "/api/slack/oauth/start", Some(&alice), None).await?;
    let alice_state = query_param(started["authorize_url"].as_str().unwrap(), "state");
    let (status, body, _) = request(
        &app,
        "POST",
        "/api/slack/oauth/complete",
        Some(&alice),
        Some(json!({"code": "code-other-alice", "state": alice_state})),
    )
    .await?;
    assert_eq!(status, StatusCode::CONFLICT);
    assert_eq!(body["error"], "linked_other_account");
    let (_, still, _) = request(&app, "GET", "/api/slack/link", Some(&alice), None).await?;
    assert_eq!(still["link"]["slack_user_id"], "U1");

    // 失効に失敗したら連携 (トークン) を残し、もう一度解除して再試行できる
    let (status, _, _) = request(&app, "DELETE", "/api/slack/link", Some(&alice), None).await?;
    assert_eq!(status, StatusCode::BAD_GATEWAY);
    let (_, still, _) = request(&app, "GET", "/api/slack/link", Some(&alice), None).await?;
    assert_eq!(still["link"]["slack_user_id"], "U1");

    // SLACK_TEAM_ID を後から別のワークスペースにすると、連携は解除できるよう見せたまま、取り込みには使わせない
    let mut other = state.clone();
    other.config.slack.team_id = Some(format!("T{}", uuid::Uuid::new_v4().simple()));
    let other_app = create_router(other);
    let (status, restricted, _) =
        request(&other_app, "GET", "/api/slack/link", Some(&alice), None).await?;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(restricted["link"]["slack_user_id"], "U1");
    assert_eq!(restricted["link"]["team_allowed"], false);

    // 解除するとトークンを無効にして消す。付け替えた投稿は残る。許可していないワークスペースの連携も解除できる
    let (status, unlinked, _) =
        request(&other_app, "DELETE", "/api/slack/link", Some(&alice), None).await?;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(unlinked["link"], Value::Null);
    let owner = sql(
        &state,
        "SELECT json_build_object('user_id',user_id)::text FROM messages WHERE id=$1",
        &[&message],
    )
    .await?;
    assert_eq!(owner[0]["user_id"], alice.as_str());
    Ok(())
}

/// ゲストの参加チャンネルは管理者が決めるため、連携しても投稿だけを移し、参加チャンネルは移さない。
/// 1 チャンネルだけのゲストも、2 つ目のチャンネルに入れようとして連携が失敗することはない。
async fn linked_identity(
    state: &AppState,
    team: &str,
    slack: &str,
    user: &str,
) -> anyhow::Result<()> {
    exec_quiet(state,"INSERT INTO slack_user_links(user_id,team_id,slack_user_id,access_token_enc) VALUES($1,$2,$3,'dummy')",&[user,team,slack]).await?;
    Ok(())
}

#[tokio::test]
async fn test_slack_link_does_not_add_guests_to_channels() -> anyhow::Result<()> {
    dotenvy::dotenv().ok();
    dotenvy::from_filename("../.env").ok();
    let mut config = Config::from_env();
    config.dev_auth_enabled = true;
    let db = init_db(&config.database_url).await?;
    let state = AppState::new(db.clone(), config.clone());
    let app = create_router(state.clone());
    let team = format!("T{}", uuid::Uuid::new_v4().simple());
    let owner = create_user(&app, "link_guest_owner").await?;

    let mut channels = Vec::new();
    for _ in 0..2 {
        let channel = uuid::Uuid::new_v4().to_string();
        let (status, _, _) = request(
            &app,
            "POST",
            "/api/channels",
            Some(&owner),
            Some(json!({"id": channel, "channel_name": format!("guest_{}", uuid::Uuid::new_v4().simple()), "is_private": false})),
        )
        .await?;
        assert_eq!(status, StatusCode::OK);
        channels.push(channel);
    }

    for (slack_user, kind) in [("UG1", "multi"), ("UG2", "single")] {
        let guest = create_user(&app, &format!("link_guest_{kind}")).await?;
        exec(
            &state,
            "UPDATE users SET guest_kind=$2 WHERE id=$1",
            &[&guest, kind],
        )
        .await?;
        let placeholder = backend::slack::user_id(&team, slack_user);
        exec(
            &state,
            "INSERT INTO users(id,user_name,display_name,guest_kind) VALUES($1,$2,'guest (Slack)','deactivated')",
            &[&placeholder, &format!("slack-g.{}", &uuid::Uuid::new_v4().simple().to_string()[..8])],
        )
        .await?;
        exec(
            &state,
            "INSERT INTO slack_users(team_id,slack_user_id,user_id,name) VALUES($1,$2,$3,'guest')",
            &[&team, slack_user, &placeholder],
        )
        .await?;
        let message = uuid::Uuid::new_v4().to_string();
        for channel in &channels {
            exec(
                &state,
                "INSERT INTO channel_user(user_id,channel_id,joined_at) VALUES($1,$2,CURRENT_TIMESTAMP)",
                &[&placeholder, channel],
            )
            .await?;
        }
        exec(
            &state,
            "INSERT INTO messages(id,user_id,channel_id,content) VALUES($1,$2,$3,'from slack')",
            &[&message, &placeholder, &channels[0]],
        )
        .await?;

        {
            let mut db = state.db.clone();
            let mut tx = db.transaction().await?;
            linked_identity(&state, &team, slack_user, &guest).await?;
            slack_domain::link::reassign(&mut tx, &team, slack_user, "guest", &guest).await?;
            tx.commit().await?;
        }

        let moved = sql(
            &state,
            "SELECT json_build_object('user_id',user_id)::text FROM messages WHERE id=$1",
            &[&message],
        )
        .await?;
        assert_eq!(moved[0]["user_id"], guest.as_str(), "{kind}");
        for channel in &channels {
            let joined = sql(
                &state,
                "SELECT json_build_object('n',count(*))::text FROM channel_user WHERE user_id=$1 AND channel_id=$2",
                &[&guest, channel],
            )
            .await?;
            assert_eq!(joined[0]["n"], 0, "{kind} guest must not join {channel}");
        }
    }
    Ok(())
}

#[tokio::test]
async fn slack_reassignment_rechecks_guest_kind_after_waiting_for_user_lock() -> anyhow::Result<()>
{
    dotenvy::dotenv().ok();
    dotenvy::from_filename("../.env").ok();
    let mut config = Config::from_env();
    config.dev_auth_enabled = true;
    let db = init_db(&config.database_url).await?;
    let state = AppState::new(db.clone(), config.clone());
    // 作るユーザー・チャンネルの ID を先に決めて記録する。本体のどの時点で失敗しても
    // (`?` で返っても) 後片付けはこれらの ID を消せる。
    let user = uuid::Uuid::new_v4().to_string();
    let owner = uuid::Uuid::new_v4().to_string();
    let channel = uuid::Uuid::new_v4().to_string();
    let channel_name = format!("guest_race_{}", uuid::Uuid::new_v4().simple());
    let team = format!("TR{}", uuid::Uuid::new_v4().simple());
    let slack_user = "UG-RACE";
    let placeholder = backend::slack::user_id(&team, slack_user);
    let test_result: anyhow::Result<()> = async {
    // ユーザー・チャンネル作成の API はこのテストの検証対象ではない。行を直接入れて
    // app イベントを止める (`exec_quiet`) ので、API が取る既定チャンネルの FOR SHARE
    // ロックや member/user イベントの配信が、この users 行のレースに無関係なロック
    // 待ちや書き込みを重ねない。ゲストになる user は既定チャンネルにも参加させない。
    exec_quiet(
        &state,
        "INSERT INTO users(id,user_name,display_name) VALUES($1,$2,'Guest race')",
        &[
            &user,
            &format!("link_guest_race_{}", uuid::Uuid::new_v4().simple()),
        ],
    )
    .await?;
    exec_quiet(
        &state,
        "INSERT INTO users(id,user_name,display_name) VALUES($1,$2,'Guest race owner')",
        &[
            &owner,
            &format!("link_guest_race_owner_{}", uuid::Uuid::new_v4().simple()),
        ],
    )
    .await?;
    exec_quiet(
        &state,
        "INSERT INTO channels(id,channel_name,created_user_id,is_private) VALUES($1,$2,$3,false)",
        &[&channel, &channel_name, &owner],
    )
    .await?;
    exec_quiet(
        &state,
        "INSERT INTO users(id,user_name,display_name,guest_kind) VALUES($1,$2,'Slack placeholder','deactivated')",
        &[&placeholder, &format!("slack_race_{}", uuid::Uuid::new_v4().simple())],
    )
    .await?;
    exec_quiet(
        &state,
        "INSERT INTO channel_user(user_id,channel_id,joined_at) VALUES($1,$2,CURRENT_TIMESTAMP)",
        &[&placeholder, &channel],
    )
    .await?;
    // The placeholder owns a message in the race channel: a guest reassignment skips
    // the membership move but must still move the content (`move_content`).
    let message = uuid::Uuid::new_v4().to_string();
    exec_quiet(
        &state,
        "INSERT INTO messages(id,user_id,channel_id,content) VALUES($1,$2,$3,'from slack')",
        &[&message, &placeholder, &channel],
    )
    .await?;

    linked_identity(&state,&team,"UG-RACE",&user).await?;
    let (mut transition_connection, transition_driver) =
        tokio_postgres::connect(&config.database_url, tokio_postgres::NoTls).await?;
    tokio::spawn(transition_driver);
    let transition_pid: i32 = transition_connection
        .query_one("SELECT pg_backend_pid()", &[])
        .await?
        .get(0);
    let transition = transition_connection.transaction().await?;
    // この更新もフィクスチャ作成の一部なので、同じトランザクションで app イベントを
    // 止めておく (guest_kind の変更は user.guest_status_changed を配信する)。
    transition
        .execute("SET LOCAL zoo.suppress_app_events = 'on'", &[])
        .await?;
    transition
        .execute(
            "UPDATE users SET guest_kind = 'single' WHERE id = $1",
            &[&user],
        )
        .await?;

    let reassign_db = state.db.clone();
    let reassign_user = user.clone();
    let reassign_team = team.clone();
    let reassign = tokio::spawn(async move {
        let mut db = reassign_db;
        let mut tx = db.transaction().await?;
        // JoinHandle を破棄してもタスクは止まらない。DB 側のロック待ちに期限を付け、
        // 後片付けの削除がこのトランザクションを待って止まらないようにする。
        toasty::sql::statement("SET LOCAL statement_timeout = '10s'")
            .exec(&mut tx)
            .await?;
        slack_domain::link::reassign(&mut tx, &reassign_team, "UG-RACE", "Guest", &reassign_user)
            .await?;
        tx.commit().await?;
        Ok::<(), anyhow::Error>(())
    });
    let (observer, observer_driver) =
        tokio_postgres::connect(&config.database_url, tokio_postgres::NoTls).await?;
    tokio::spawn(observer_driver);
    tokio::time::timeout(std::time::Duration::from_secs(10), async {
        loop {
            let waiting: bool = observer
                .query_one(
                    "SELECT EXISTS (SELECT 1 FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND $1 = ANY(pg_blocking_pids(pid)))",
                    &[&transition_pid],
                )
                .await?
                .get(0);
            if waiting {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        }
        Ok::<(), tokio_postgres::Error>(())
    })
    .await??;

    transition.commit().await?;
    // statement_timeout (10s) より長く待つ。失敗時も、再割り当てのトランザクションが
    // DB 側で中断を終えてから後片付けへ進む。
    tokio::time::timeout(std::time::Duration::from_secs(15), reassign).await???;
    // ゲストは参加チャンネルを引き継がない (再割り当てのトランザクションが users の
    // ロックを取ってから guest_kind を読み直した結果)。ただし投稿の付け替えは行われる。
    let memberships = sql(
        &state,
        "SELECT json_build_object('n',count(*))::text FROM channel_user WHERE user_id=$1 AND channel_id=$2",
        &[&user, &channel],
    )
    .await?;
    anyhow::ensure!(memberships[0]["n"] == 0, "guest must not inherit memberships");
    let moved = sql(
        &state,
        "SELECT json_build_object('user_id',user_id)::text FROM messages WHERE id=$1",
        &[&message],
    )
    .await?;
    anyhow::ensure!(
        moved[0]["user_id"] == user,
        "the placeholder's message must be reassigned to the linked guest: {moved:?}"
    );
    Ok(())
    }
    .await;
    let cleanup_result: anyhow::Result<()> = async {
        let mut db = state.db.clone();
        let mut tx = db.transaction().await?;
        toasty::sql::statement("SET LOCAL zoo.suppress_app_events = 'on'")
            .exec(&mut tx)
            .await?;
        toasty::sql::statement("DELETE FROM slack_users WHERE team_id=$1")
            .bind(team.as_str())
            .exec(&mut tx)
            .await?;
        toasty::sql::statement("DELETE FROM messages WHERE channel_id=$1")
            .bind(channel.as_str())
            .exec(&mut tx)
            .await?;
        toasty::sql::statement("DELETE FROM channel_user WHERE channel_id=$1")
            .bind(channel.as_str())
            .exec(&mut tx)
            .await?;
        toasty::sql::statement("DELETE FROM app_deliveries WHERE channel_id=$1")
            .bind(channel.as_str())
            .exec(&mut tx)
            .await?;
        toasty::sql::statement("DELETE FROM channels WHERE id=$1")
            .bind(channel.as_str())
            .exec(&mut tx)
            .await?;
        // 既定チャンネルへの参加行は ON DELETE RESTRICT でユーザー削除を拒否する。
        // このテストで作ったユーザーの参加行だけを先に消す。
        toasty::sql::statement("DELETE FROM channel_user WHERE user_id IN ($1,$2,$3)")
            .bind(user.as_str())
            .bind(owner.as_str())
            .bind(placeholder.as_str())
            .exec(&mut tx)
            .await?;
        // 残ったロック待ちで後片付けが無期限に止まらないようにする。
        toasty::sql::statement("SET LOCAL statement_timeout = '10s'")
            .exec(&mut tx)
            .await?;
        toasty::sql::statement("DELETE FROM users WHERE id IN ($1,$2,$3)")
            .bind(user.as_str())
            .bind(owner.as_str())
            .bind(placeholder.as_str())
            .exec(&mut tx)
            .await?;
        tx.commit().await?;
        Ok(())
    }
    .await;
    match (test_result, cleanup_result) {
        (Err(err), _) => Err(err),
        (Ok(()), Err(err)) => Err(err),
        (Ok(()), Ok(())) => Ok(()),
    }
}

/// `reconcile_team` が users 行を ID 昇順にロックすることを、独立した users 行ロックの
/// 保持者 (`lock_membership_users`。E2EE のメンバー追加・退出と同じロック) に対して確かめる。
///
/// 本番の API/ZIP 取り込み (`resolve_members` → `channel_users_with_additional_users`) は
/// users 行をロックする前に `lock_links` (advisory lock) を取り、`reconcile_team` と全体で
/// 直列化するため、このテストの行ロック区間にはそもそも重ならない。だからこのテストの
/// 「取り込み」側は本番の `resolve_members` を装う代わりに、`lock_links` を取らない独立の
/// 行ロック保持者を直接組み立てる (`lock_links` による直列化は
/// `api_import::tests::resolve_members_waits_for_the_link_lock_before_touching_user_rows`
/// が担保する)。保持者が小さい ID の行を先に持ったとき:
/// - `reconcile_team` が正しく ID 昇順にロックするなら、大きい行を取る前に小さい行で
///   止まるので、保持者の 2 つ目のロックは即座に通り、40P01 にはならない。
/// - 順序が逆 (大きい行を先に取る) に戻った場合、`reconcile_team` が大きい行を持ったまま
///   小さい行を待ち、保持者の 2 つ目のロックが循環を作るので PostgreSQL が 40P01 を返し、
///   このテストは失敗する。
#[tokio::test]
#[ignore = "requires an explicitly configured disposable SLACK_LINK_TEST_DATABASE_URL"]
async fn reconcile_team_user_row_locks_in_sorted_order_do_not_deadlock_with_lock_membership_users()
-> anyhow::Result<()> {
    dotenvy::dotenv().ok();
    dotenvy::from_filename("../.env").ok();
    let database_url = std::env::var("SLACK_LINK_TEST_DATABASE_URL")?;
    let (guard, guard_driver) =
        tokio_postgres::connect(&database_url, tokio_postgres::NoTls).await?;
    tokio::spawn(guard_driver);
    let database: String = guard
        .query_one("SELECT current_database()", &[])
        .await?
        .get(0);
    anyhow::ensure!(
        database.contains("test"),
        "refusing non-test database `{database}`"
    );

    let mut config = Config::from_env();
    config.database_url = database_url;
    config.dev_auth_enabled = true;
    let db = init_db(&config.database_url).await?;
    let state = AppState::new(db.clone(), config);
    let team = format!("TLOCK{}", uuid::Uuid::new_v4().simple());
    let slack_users = ["A-FIRST", "B-SECOND"];
    let placeholders = slack_users.map(|slack_user| backend::slack::user_id(&team, slack_user));
    // 作ったユーザー・チャンネルの ID をここに記録し、本体がどの時点で失敗しても
    // (`?` や確定の失敗で返っても) 後片付けが必ず走るようにする。ID は作成の前に
    // 記録するので、作成の途中で失敗した行も消し漏れない。
    let mut created_users: Vec<String> = Vec::new();
    let mut created_channel: Option<String> = None;
    // 中断したタスクが 5 秒以内に終わらなかったときは、同じ行を触る後片付けを走らせない。
    let mut tasks_terminated = true;
    let test_result: anyhow::Result<()> = async {
        let user_a = uuid::Uuid::new_v4().to_string();
        created_users.push(user_a.clone());
        let user_b = uuid::Uuid::new_v4().to_string();
        created_users.push(user_b.clone());
        let (low, high) = if user_a < user_b {
            (user_a.clone(), user_b.clone())
        } else {
            (user_b.clone(), user_a.clone())
        };
        let owner = uuid::Uuid::new_v4().to_string();
        created_users.push(owner.clone());
        // ユーザー・チャンネル作成の API はこのテストの検証対象ではない。行を直接入れて
        // app イベントを止める (`exec_quiet`) ので、API が取る既定チャンネルの FOR SHARE
        // ロックや member/user イベントの配信が、この users 行のレースに無関係なロック
        // 待ちや書き込みを重ねない。
        exec_quiet(
            &state,
            "INSERT INTO users(id,user_name,display_name) VALUES($1,$2,'Reconcile lock a')",
            &[
                &user_a,
                &format!("reconcile_lock_a_{}", uuid::Uuid::new_v4().simple()),
            ],
        )
        .await?;
        exec_quiet(
            &state,
            "INSERT INTO users(id,user_name,display_name) VALUES($1,$2,'Reconcile lock b')",
            &[
                &user_b,
                &format!("reconcile_lock_b_{}", uuid::Uuid::new_v4().simple()),
            ],
        )
        .await?;
        exec_quiet(
            &state,
            "INSERT INTO users(id,user_name,display_name) VALUES($1,$2,'Reconcile lock owner')",
            &[
                &owner,
                &format!("reconcile_lock_owner_{}", uuid::Uuid::new_v4().simple()),
            ],
        )
        .await?;
        let channel = uuid::Uuid::new_v4().to_string();
        exec_quiet(
            &state,
            "INSERT INTO channels(id,channel_name,created_user_id,is_private) VALUES($1,$2,$3,false)",
            &[
                &channel,
                &format!("reconcile_lock_{}", uuid::Uuid::new_v4().simple()),
                &owner,
            ],
        )
        .await?;
        created_channel = Some(channel.clone());

        for (index, slack_user) in slack_users.iter().enumerate() {
            exec_quiet(
                &state,
                "INSERT INTO users(id,user_name,display_name,guest_kind) VALUES($1,$2,'Slack placeholder','deactivated')",
                &[&placeholders[index], &format!("reconcile_ph_{}_{}", index, uuid::Uuid::new_v4().simple())],
            )
            .await?;
            exec_quiet(
                &state,
                "INSERT INTO slack_users(team_id,slack_user_id,user_id,linked,name) VALUES($1,$2,$3,true,'member')",
                &[&team, slack_user, if index == 0 { &low } else { &high }],
            )
            .await?;
            exec_quiet(
                &state,
                "INSERT INTO channel_user(user_id,channel_id,joined_at) VALUES($1,$2,CURRENT_TIMESTAMP)",
                &[&placeholders[index], &channel],
            )
            .await?;
        }
        // Arrange the actual unordered query's first row to target the larger ID,
        // which is the inversion that deadlocks against the importer's sorted locks.
        let linked_order = sql(
            &state,
            "SELECT json_build_object('slack_user_id',slack_user_id)::text FROM slack_users WHERE team_id=$1 AND linked",
            &[&team],
        )
        .await?;
        anyhow::ensure!(linked_order.len() == 2, "expected two linked Slack users");
        let first_slack = linked_order[0]["slack_user_id"].as_str().unwrap();
        let second_slack = linked_order[1]["slack_user_id"].as_str().unwrap();
        // 取り込み側 (本番) は小さい users 行から順にロックする。bulk pre-lock が無い場合の
        // 回帰は、reconcile_team の順序なし取得が「大きい users 行に対応する組」を先に返す
        // ときだけ再現する。その順序を UPDATE ではなく行の挿入順で整え、同じ形の照会で
        // 先頭が実際に大きい行かまで確認する。確認できなければ、このテストは pre-lock の
        // 欠落を検証できないため、黙って通す代わりに失敗させる。
        exec_quiet(
            &state,
            "DELETE FROM slack_users WHERE team_id=$1 AND linked",
            &[&team],
        )
        .await?;
        exec_quiet(
            &state,
            "INSERT INTO slack_users (team_id,slack_user_id,user_id,linked) VALUES ($1,$2,$3,true)",
            &[&team, first_slack, &high],
        )
        .await?;
        exec_quiet(
            &state,
            "INSERT INTO slack_users (team_id,slack_user_id,user_id,linked) VALUES ($1,$2,$3,true)",
            &[&team, second_slack, &low],
        )
        .await?;
    linked_identity(&state,&team,first_slack,&high).await?;
    linked_identity(&state,&team,second_slack,&low).await?;
        let arranged = sql(
            &state,
            "SELECT json_build_object('slack_user_id',slack_user_id,'user_id',user_id)::text FROM slack_users WHERE team_id=$1 AND linked",
            &[&team],
        )
        .await?;
        anyhow::ensure!(
            arranged.len() == 2 && arranged[0]["user_id"].as_str() == Some(high.as_str()),
            "fixture row order does not put the higher user first; the live reconcile phase cannot exercise the missing pre-lock"
        );
        let first_placeholder = backend::slack::user_id(&team, first_slack);

        // Reproduce the old lock order on PostgreSQL with raw SQL (this baseline is the
        // historical scenario, not the current production path): reconcile owns the
        // higher user and waits on its membership row; the sorted row-lock holder owns
        // the lower user and waits on reconcile; the membership deleter then waits on
        // the holder. PostgreSQL must detect this actual wait cycle and return 40P01.
        //
        // baseline の 3 タスクは、フェーズ本体の外にある Option ハンドルで保持する。
        // 観測や接続が失敗・タイムアウトしても JoinHandle を捨ててタスクを切り離さず、
        // 中断して終了を確認できるようにするため。開いたトランザクションが残ると、
        // fixture の行ロックを保持したまま後片付けの削除と競合する。
        type BaselineTask = tokio::task::JoinHandle<Result<(), tokio_postgres::Error>>;
        let mut baseline_import: Option<BaselineTask> = None;
        let mut baseline_gate: Option<BaselineTask> = None;
        let mut baseline_reconcile: Option<BaselineTask> = None;
        let baseline_result: anyhow::Result<()> = async {
            let (import_connection, import_driver) =
                tokio_postgres::connect(&state.config.database_url, tokio_postgres::NoTls).await?;
            tokio::spawn(import_driver);
            let import_pid: i32 = import_connection
                .query_one("SELECT pg_backend_pid()", &[])
                .await?
                .get(0);
            let (low_locked_tx, low_locked_rx) = tokio::sync::oneshot::channel();
            let (try_high_tx, try_high_rx) = tokio::sync::oneshot::channel();
            let import_low = low.clone();
            let import_high = high.clone();
            baseline_import = Some(tokio::spawn(async move {
                let mut connection = import_connection;
                let tx = connection.transaction().await?;
                tx.query_one(
                    "SELECT id FROM users WHERE id=$1 FOR NO KEY UPDATE",
                    &[&import_low],
                )
                .await?;
                let _ = low_locked_tx.send(());
                let _ = try_high_rx.await;
                tx.query_one(
                    "SELECT id FROM users WHERE id=$1 FOR NO KEY UPDATE",
                    &[&import_high],
                )
                .await?;
                tx.commit().await?;
                Ok::<(), tokio_postgres::Error>(())
            }));
            low_locked_rx.await?;

            let (gate_connection, gate_driver) =
                tokio_postgres::connect(&state.config.database_url, tokio_postgres::NoTls).await?;
            tokio::spawn(gate_driver);
            let gate_pid: i32 = gate_connection
                .query_one("SELECT pg_backend_pid()", &[])
                .await?
                .get(0);
            let gate_channel = channel.clone();
            let gate_placeholder = first_placeholder.clone();
            let gate_low = low.clone();
            baseline_gate = Some(tokio::spawn(async move {
                let mut connection = gate_connection;
                let tx = connection.transaction().await?;
                tx.query_one(
                    "SELECT user_id FROM channel_user WHERE user_id=$1 AND channel_id=$2 FOR UPDATE",
                    &[&gate_placeholder, &gate_channel],
                )
                .await?;
                tx.query_one(
                    "SELECT id FROM users WHERE id=$1 FOR NO KEY UPDATE",
                    &[&gate_low],
                )
                .await?;
                tx.commit().await?;
                Ok::<(), tokio_postgres::Error>(())
            }));
            let (baseline_observer, baseline_observer_driver) =
                tokio_postgres::connect(&state.config.database_url, tokio_postgres::NoTls).await?;
            tokio::spawn(baseline_observer_driver);
            tokio::time::timeout(Duration::from_secs(10), async {
                loop {
                    let gate_waiting: bool = baseline_observer
                        .query_one(
                            "SELECT EXISTS (SELECT 1 FROM pg_stat_activity WHERE pid=$1 AND wait_event_type='Lock' AND $2=ANY(pg_blocking_pids(pid)))",
                            &[&gate_pid, &import_pid],
                        )
                        .await?
                        .get(0);
                    if gate_waiting {
                        break;
                    }
                    tokio::time::sleep(Duration::from_millis(20)).await;
                }
                Ok::<(), tokio_postgres::Error>(())
            })
            .await??;

            let (reconcile_connection, reconcile_driver) =
                tokio_postgres::connect(&state.config.database_url, tokio_postgres::NoTls).await?;
            tokio::spawn(reconcile_driver);
            let reconcile_pid: i32 = reconcile_connection
                .query_one("SELECT pg_backend_pid()", &[])
                .await?
                .get(0);
            let baseline_high = high.clone();
            let baseline_placeholder = first_placeholder.clone();
            let baseline_channel = channel.clone();
            baseline_reconcile = Some(tokio::spawn(async move {
                let mut connection = reconcile_connection;
                let tx = connection.transaction().await?;
                tx.query_one(
                    "SELECT id FROM users WHERE id=$1 FOR NO KEY UPDATE",
                    &[&baseline_high],
                )
                .await?;
                tx.execute(
                    "DELETE FROM channel_user WHERE user_id=$1 AND channel_id=$2",
                    &[&baseline_placeholder, &baseline_channel],
                )
                .await?;
                tx.commit().await?;
                Ok::<(), tokio_postgres::Error>(())
            }));
            tokio::time::timeout(Duration::from_secs(10), async {
                loop {
                    let reconcile_waiting: bool = baseline_observer
                        .query_one(
                            "SELECT EXISTS (SELECT 1 FROM pg_stat_activity WHERE pid=$1 AND wait_event_type='Lock' AND $2=ANY(pg_blocking_pids(pid)))",
                            &[&reconcile_pid, &gate_pid],
                        )
                        .await?
                        .get(0);
                    if reconcile_waiting {
                        break;
                    }
                    tokio::time::sleep(Duration::from_millis(20)).await;
                }
                Ok::<(), tokio_postgres::Error>(())
            })
            .await??;
            // 3 本目の待機はポーリングしない。PostgreSQL がデッドロックを解消すると待機は
            // 観測より先に消え、正しい 40P01 でもタイムアウトしてしまう。最初の 2 待機で
            // サイクルの前辺を確認したら、期限付きで 3 タスクの結果をそのまま回収する。
            // 期限切れでもハンドルは Option に残すので、下の中断処理で終了を確認できる。
            let _ = try_high_tx.send(());
            let mut baseline_results = Vec::with_capacity(3);
            for (name, handle) in [
                ("gate", &mut baseline_gate),
                ("reconcile", &mut baseline_reconcile),
                ("import", &mut baseline_import),
            ] {
                let task = handle
                    .as_mut()
                    .expect("baseline task handle must be set before joining");
                let result = tokio::time::timeout(Duration::from_secs(10), &mut *task)
                    .await
                    .map_err(|elapsed| {
                        anyhow::anyhow!("baseline {name} task did not finish: {elapsed}")
                    })??;
                *handle = None;
                baseline_results.push(result);
            }
            anyhow::ensure!(
                baseline_results.iter().any(|result| result
                    .as_ref()
                    .err()
                    .is_some_and(|error| error.code().is_some_and(|code| code.code() == "40P01"))),
                "expected PostgreSQL to report deadlock_detected (40P01) for the old lock order"
            );
            exec_quiet(
                &state,
                "INSERT INTO channel_user(user_id,channel_id,joined_at) VALUES($1,$2,CURRENT_TIMESTAMP) ON CONFLICT DO NOTHING",
                &[&first_placeholder, &channel],
            )
            .await?;
            Ok(())
        }
        .await;
        // フェーズ本体が失敗・タイムアウトしたら、残っている baseline タスクを中断し、
        // 終了を待ってから戻る。終了を確認できないまま後片付けに進むと、行ロックを
        // 保持したトランザクションと削除が競合する。
        if let Err(error) = baseline_result {
            let mut termination_errors: Vec<String> = Vec::new();
            for (name, handle) in [
                ("import", &mut baseline_import),
                ("gate", &mut baseline_gate),
                ("reconcile", &mut baseline_reconcile),
            ] {
                let Some(task) = handle.as_mut() else {
                    continue;
                };
                if task.is_finished() {
                    continue;
                }
                task.abort();
                match tokio::time::timeout(Duration::from_secs(5), &mut *task).await {
                    Ok(Ok(_)) => {}
                    Ok(Err(join_error)) if join_error.is_cancelled() => {}
                    Ok(Err(join_error)) => termination_errors
                        .push(format!("baseline {name} task failed to join: {join_error}")),
                    Err(elapsed) => {
                        tasks_terminated = false;
                        termination_errors.push(format!(
                            "baseline {name} task did not terminate within 5s after abort: {elapsed}"
                        ));
                    }
                }
            }
            let termination = termination_errors.join("; ");
            if !tasks_terminated {
                return Err(anyhow::anyhow!(
                    "test failed: {error:#}; {termination}; cleanup skipped because a baseline task did not terminate"
                ));
            }
            if !termination.is_empty() {
                return Err(anyhow::anyhow!("test failed: {error:#}; {termination}"));
            }
            return Err(error);
        }

        // 本物の reconcile_team の users 行ロックの順を、独立したロック保持者と確かめる。
        // 保持者は lock_membership_users (E2EE のメンバー追加・退出と同じロック) を直接
        // 使い、小さい ID の users 行を先に持つ。本番の取り込み (resolve_members) は
        // lock_links を先に取るため reconcile_team と直列化してこの行ロック区間に重なら
        // ないので、ここでは lock_links を取らない保持者で順序そのものを検証する
        // (lock_links による直列化は api_import の
        // resolve_members_waits_for_the_link_lock_before_touching_user_rows が担保する)。
        // 保持者が小さい ID の行を持ち、reconcile_team がそこで止まる。その間に保持者が
        // 大きい ID の行を取る。正しい (ID 昇順の) ロック順なら reconcile_team は大きい行を
        // 取る前に小さい行で止まるので、保持者の 2 つ目のロックは即座に通り、40P01 には
        // ならない。順序が逆に戻った (大きい行を先に取る) 場合、reconcile_team が大きい行を
        // 持ったまま小さい行を待ち、保持者の 2 つ目のロックが循環を作るので PostgreSQL が
        // 40P01 を返し、この後の確定が失敗する。
        let holder_db = state.db.clone();
        let holder_low = low.clone();
        let holder_high = high.clone();
        let (low_locked_tx, low_locked_rx) = tokio::sync::oneshot::channel::<i32>();
        let (try_high_tx, try_high_rx) = tokio::sync::oneshot::channel::<()>();
        let mut low_holder = tokio::spawn(async move {
            let mut db = holder_db;
            let mut tx = db.transaction().await?;
            let pid: i32 = query(
                &mut tx,
                "SELECT json_build_object('pid',pg_backend_pid())::text",
                &[],
            )
            .await?[0]["pid"]
                .as_i64()
                .unwrap() as i32;
            backend::routes::e2ee_channels::lock_membership_users(
                &mut tx,
                &[holder_low.as_str()],
            )
            .await?;
            let _ = low_locked_tx.send(pid);
            // reconcile_team が小さい行で止まったことを観測してから大きい行を取る。
            let _ = try_high_rx.await;
            backend::routes::e2ee_channels::lock_membership_users(
                &mut tx,
                &[holder_high.as_str()],
            )
            .await?;
            tx.commit().await?;
            Ok::<i32, anyhow::Error>(pid)
        });
        let holder_pid = low_locked_rx.await?;
        let reconcile_db = state.db.clone();
        let reconcile_team_id = team.clone();
        let mut reconcile = tokio::spawn(async move {
            let mut db = reconcile_db;
            let mut tx = db.transaction().await?;
            slack_domain::link::reconcile_team(&mut tx, &reconcile_team_id).await?;
            tx.commit().await?;
            Ok::<(), anyhow::Error>(())
        });
        let body_result: anyhow::Result<()> = async {
            let (observer, observer_driver) = tokio::time::timeout(
                Duration::from_secs(5),
                tokio_postgres::connect(&state.config.database_url, tokio_postgres::NoTls),
            )
            .await??;
            tokio::spawn(observer_driver);
            tokio::time::timeout(Duration::from_secs(10), async {
                loop {
                    if reconcile.is_finished() {
                        anyhow::bail!(
                            "reconcile_team finished before blocking on the holder's smaller-ID row"
                        );
                    }
                    if low_holder.is_finished() {
                        anyhow::bail!(
                            "the independent lock holder finished before reconcile_team blocked on its smaller-ID row"
                        );
                    }
                    let waiting: bool = observer
                        .query_one(
                            "SELECT EXISTS (SELECT 1 FROM pg_stat_activity WHERE wait_event_type='Lock' AND $1=ANY(pg_blocking_pids(pid)))",
                            &[&holder_pid],
                        )
                        .await?
                        .get(0);
                    if waiting {
                        break;
                    }
                    tokio::time::sleep(Duration::from_millis(20)).await;
                }
                Ok::<(), anyhow::Error>(())
            })
            .await??;
            // 保持者が大きい行を取る。正しい順序なら待ちなしで通り、コミットして戻る。
            let _ = try_high_tx.send(());
            let holder_pid_returned =
                tokio::time::timeout(Duration::from_secs(10), &mut low_holder).await???;
            anyhow::ensure!(
                holder_pid_returned > 0,
                "the independent lock holder must acquire both rows and finish"
            );
            tokio::time::timeout(Duration::from_secs(10), &mut reconcile).await???;
            // reconcile_team は止まっていた分も含めて付け替えを終えている (プレースホルダの
            // 参加行は連携済みメンバーへ移動している)。
            let residual_memberships = sql(
                &state,
                "SELECT json_build_object('n',count(*))::text FROM channel_user WHERE user_id IN ($1,$2)",
                &[&placeholders[0], &placeholders[1]],
            )
            .await?;
            anyhow::ensure!(
                residual_memberships[0]["n"] == 0,
                "reconcile_team did not move the placeholders' memberships: {residual_memberships:?}"
            );
            // 移動先も確認する: チャンネルには連携済みメンバー (low と high) 両方の参加行が残る。
            let moved_memberships = sql(
                &state,
                "SELECT json_build_object('n',count(*))::text FROM channel_user WHERE channel_id=$1 AND user_id IN ($2,$3)",
                &[&channel, &low, &high],
            )
            .await?;
            anyhow::ensure!(
                moved_memberships[0]["n"] == 2,
                "reconcile_team must move the placeholders' memberships to both linked members: {moved_memberships:?}"
            );
            Ok(())
        }
        .await;

        // 本体が失敗・タイムアウトしたら、止まっているタスクを中断し、終了を待ってから
        // 後片付けへ進む。users 行を保持したまま削除と競合させない。
        let mut termination_errors: Vec<String> = Vec::new();
        if !low_holder.is_finished() {
            low_holder.abort();
            match tokio::time::timeout(Duration::from_secs(5), &mut low_holder).await {
                Ok(Ok(_)) => {}
                Ok(Err(error)) if error.is_cancelled() => {}
                Ok(Err(error)) => {
                    termination_errors.push(format!("lock holder task failed to join: {error}"));
                }
                Err(elapsed) => {
                    tasks_terminated = false;
                    termination_errors.push(format!(
                        "lock holder task did not terminate within 5s after abort: {elapsed}"
                    ));
                }
            }
        }
        if !reconcile.is_finished() {
            reconcile.abort();
            match tokio::time::timeout(Duration::from_secs(5), &mut reconcile).await {
                Ok(Ok(_)) => {}
                Ok(Err(error)) if error.is_cancelled() => {}
                Ok(Err(error)) => {
                    termination_errors
                        .push(format!("reconcile_team task failed to join: {error}"));
                }
                Err(elapsed) => {
                    tasks_terminated = false;
                    termination_errors.push(format!(
                        "reconcile_team task did not terminate within 5s after abort: {elapsed}"
                    ));
                }
            }
        }
        if !termination_errors.is_empty() {
            let termination = termination_errors.join("; ");
            return match body_result {
                Ok(()) => Err(anyhow::anyhow!("{termination}")),
                Err(error) => Err(anyhow::anyhow!("test failed: {error:#}; {termination}")),
            };
        }
        body_result
    }
    .await;
    // 成功・失敗の両経路で必ず後片付けする。本体の失敗を後片付けの失敗で上書きしない。
    let cleanup_result: anyhow::Result<()> = if !tasks_terminated {
        Err(anyhow::anyhow!(
            "cleanup skipped because a spawned task did not terminate within 5s"
        ))
    } else {
        match tokio::time::timeout(Duration::from_secs(15), async {
            let mut db = state.db.clone();
            let mut tx = db.transaction().await?;
            toasty::sql::statement("SET LOCAL zoo.suppress_app_events = 'on'")
                .exec(&mut tx)
                .await?;
            // 残ったロック待ちで後片付けが無期限に止まらないようにする。最初の削除より前に置く。
            toasty::sql::statement("SET LOCAL statement_timeout = '10s'")
                .exec(&mut tx)
                .await?;
            toasty::sql::statement("DELETE FROM slack_users WHERE team_id=$1")
                .bind(team.as_str())
                .exec(&mut tx)
                .await?;
            if let Some(channel) = created_channel.as_deref() {
                toasty::sql::statement("DELETE FROM channel_user WHERE channel_id=$1")
                    .bind(channel)
                    .exec(&mut tx)
                    .await?;
                toasty::sql::statement("DELETE FROM app_deliveries WHERE channel_id=$1")
                    .bind(channel)
                    .exec(&mut tx)
                    .await?;
                toasty::sql::statement("DELETE FROM channels WHERE id=$1")
                    .bind(channel)
                    .exec(&mut tx)
                    .await?;
            }
            // 既定チャンネルへの参加行は ON DELETE RESTRICT でユーザー削除を拒否する。
            // このテストで作ったユーザーの参加行だけを先に消す。
            let mut all_users: Vec<&str> = created_users.iter().map(String::as_str).collect();
            all_users.extend(placeholders.iter().map(String::as_str));
            for id in &all_users {
                toasty::sql::statement("DELETE FROM channel_user WHERE user_id=$1")
                    .bind(*id)
                    .exec(&mut tx)
                    .await?;
            }
            for id in &all_users {
                toasty::sql::statement("DELETE FROM users WHERE id=$1")
                    .bind(*id)
                    .exec(&mut tx)
                    .await?;
            }
            tx.commit().await?;
            Ok::<(), anyhow::Error>(())
        })
        .await
        {
            Ok(result) => result,
            Err(elapsed) => Err(anyhow::anyhow!("fixture cleanup timed out: {elapsed}")),
        }
    };
    match (test_result, cleanup_result) {
        (Ok(()), Ok(())) => Ok(()),
        (Err(test), Ok(())) => Err(test),
        (Ok(()), Err(cleanup)) => Err(anyhow::anyhow!(
            "test succeeded, but cleanup failed: {cleanup:#}"
        )),
        (Err(test), Err(cleanup)) => Err(anyhow::anyhow!(
            "test failed: {test:#}; cleanup also failed: {cleanup:#}"
        )),
    }
}

#[tokio::test]
async fn test_slack_link_requires_configuration_and_admin_manifest() -> anyhow::Result<()> {
    dotenvy::dotenv().ok();
    dotenvy::from_filename("../.env").ok();
    let mut config = Config::from_env();
    config.dev_auth_enabled = true;
    let db = init_db(&config.database_url).await?;
    let state = AppState::new(db.clone(), config.clone());
    let app = create_router(state.clone());
    let user = create_user(&app, "link_plain").await?;
    let admin = create_user(&app, "link_admin").await?;
    {
        let mut db = db.clone();
        let mut tx = db.transaction().await?;
        toasty::create!(UserRole {
            user_id: admin.as_str(),
            role_id: "role_admin",
        })
        .exec(&mut tx)
        .await?;
        tx.commit().await?;
    }

    let (status, link, _) = request(&app, "GET", "/api/slack/link", Some(&user), None).await?;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(link["configured"], false);
    let (status, _, _) = request(&app, "POST", "/api/slack/oauth/start", Some(&user), None).await?;
    assert_eq!(status, StatusCode::NOT_FOUND);

    let (status, _, _) =
        request(&app, "GET", "/api/admin/slack/manifest", Some(&user), None).await?;
    assert_eq!(status, StatusCode::FORBIDDEN);
    let (status, manifest, _) =
        request(&app, "GET", "/api/admin/slack/manifest", Some(&admin), None).await?;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(manifest["configured"], false);
    assert_eq!(
        manifest["manifest"]["oauth_config"]["scopes"]["user"],
        json!([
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
            "files:read"
        ])
    );
    assert_eq!(
        manifest["manifest"]["oauth_config"]["scopes"]["bot"],
        json!([
            "files:read",
            "chat:write",
            "chat:write.customize",
            "chat:write.public"
        ])
    );
    Ok(())
}

/// 連携を設定した状態。チームと Slack のモックはテストごとに作る (DB は並行するテストで共有する)
async fn linking_state(team: &str, slack: &MockServer) -> anyhow::Result<(AppState, Router)> {
    dotenvy::dotenv().ok();
    dotenvy::from_filename("../.env").ok();
    let mut config = Config::from_env();
    config.dev_auth_enabled = true;
    config.slack.client_id = Some("cid".into());
    config.slack.client_secret = Some("sec".into());
    config.slack.team_id = Some(team.to_string());
    config.slack.oauth_redirect_url = Some("https://zoo.example/api/slack/oauth/callback".into());
    config.slack.token_encryption_key =
        Some(base64::engine::general_purpose::STANDARD.encode([3u8; 32]));
    config.slack.api_base_url = slack.uri();
    let db = init_db(&config.database_url).await?;
    let state = AppState::new(db, config);
    let app = create_router(state.clone());
    Ok((state, app))
}

async fn mock_access(server: &MockServer, code: &str, team: &str, slack_user: &str, token: &str) {
    Mock::given(method("POST"))
        .and(path("/oauth.v2.access"))
        .and(body_string_contains(format!("code={code}")))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "ok": true,
            "authed_user": {"id": slack_user, "scope": "users:read", "access_token": token, "token_type": "user"},
            "team": {"id": team, "name": "Zli"},
        })))
        .mount(server)
        .await;
}

async fn mock_users_info(server: &MockServer) {
    Mock::given(method("GET"))
        .and(path("/users.info"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "ok": true, "user": {"name": "u", "profile": {"display_name": "U"}}
        })))
        .mount(server)
        .await;
}

async fn mock_revoke(server: &MockServer, token: &str, times: u64) {
    Mock::given(method("POST"))
        .and(path("/auth.revoke"))
        .and(header_is("authorization", format!("Bearer {token}")))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({"ok": true})))
        .expect(times)
        .mount(server)
        .await;
}

async fn revokes(server: &MockServer) -> usize {
    server
        .received_requests()
        .await
        .unwrap_or_default()
        .iter()
        .filter(|r| r.url.path() == "/auth.revoke")
        .count()
}

async fn oauth_state(app: &Router, user: &str) -> anyhow::Result<String> {
    let (status, started, _) =
        request(app, "POST", "/api/slack/oauth/start", Some(user), None).await?;
    assert_eq!(status, StatusCode::OK, "{started}");
    Ok(query_param(
        started["authorize_url"].as_str().unwrap(),
        "state",
    ))
}

async fn complete(
    app: &Router,
    user: &str,
    code: &str,
) -> anyhow::Result<(StatusCode, Value, Option<String>)> {
    let state = oauth_state(app, user).await?;
    request(
        app,
        "POST",
        "/api/slack/oauth/complete",
        Some(user),
        Some(json!({"code": code, "state": state})),
    )
    .await
}

/// テストの側で、同じ Slack アカウントの連携・解除が取るロックを持つ
async fn hold_account_lock<'a>(
    db: &'a mut toasty::Db,
    team: &str,
    slack_user: &str,
) -> anyhow::Result<toasty::Transaction<'a>> {
    let mut tx = db.transaction().await?;
    query(
        &mut tx,
        "SELECT json_build_object('locked',pg_advisory_xact_lock(hashtextextended($1,0)) IS NULL)::text",
        &[&format!("slack-account:{team}:{slack_user}")],
    )
    .await?;
    Ok(tx)
}

/// 別のワークスペースのアカウントを拒否するときも、そのアカウントに連携済みなら同じトークンを失効させない
#[tokio::test]
async fn test_slack_link_keeps_token_of_existing_link_on_other_team() -> anyhow::Result<()> {
    let team = format!("T{}", uuid::Uuid::new_v4().simple());
    let other = format!("TO{}", uuid::Uuid::new_v4().simple());
    let token = format!("xoxp-shared-{}", uuid::Uuid::new_v4().simple());
    let slack = MockServer::start().await;
    mock_access(&slack, "code-x", &other, "U2", &token).await;
    mock_users_info(&slack).await;
    mock_revoke(&slack, &token, 0).await;
    let (state, app) = linking_state(&team, &slack).await?;
    let carol = create_user(&app, "link_team_carol").await?;
    let dave = create_user(&app, "link_team_dave").await?;
    // dave は SLACK_TEAM_ID を設定する前に、別のワークスペースの U2 と連携していた
    exec(
        &state,
        "INSERT INTO slack_user_links(user_id,team_id,slack_user_id,access_token_enc) VALUES($1,$2,'U2','x')",
        &[&dave, &other],
    )
    .await?;
    let (status, body, _) = complete(&app, &carol, "code-x").await?;
    assert_eq!(status, StatusCode::FORBIDDEN, "{body}");
    assert_eq!(body["error"], "team_mismatch");
    Ok(())
}

/// 交換から保存までの間に失効したトークンは保存しない
#[tokio::test]
async fn test_slack_link_rejects_revoked_token() -> anyhow::Result<()> {
    let team = format!("T{}", uuid::Uuid::new_v4().simple());
    let token = format!("xoxp-revoked-{}", uuid::Uuid::new_v4().simple());
    let slack = MockServer::start().await;
    mock_access(&slack, "code-r", &team, "U1", &token).await;
    Mock::given(method("GET"))
        .and(path("/users.info"))
        .and(header_is("authorization", format!("Bearer {token}")))
        .respond_with(
            ResponseTemplate::new(200)
                .set_body_json(json!({"ok": false, "error": "token_revoked"})),
        )
        .mount(&slack)
        .await;
    let (state, app) = linking_state(&team, &slack).await?;
    let alice = create_user(&app, "link_revoked").await?;
    let (status, body, _) = complete(&app, &alice, "code-r").await?;
    assert_eq!(status, StatusCode::BAD_GATEWAY, "{body}");
    let links = sql(
        &state,
        "SELECT json_build_object('u',user_id)::text FROM slack_user_links WHERE user_id=$1",
        &[&alice],
    )
    .await?;
    assert!(links.is_empty());
    let mapping = sql(
        &state,
        "SELECT json_build_object('u',user_id)::text FROM slack_users WHERE team_id=$1 AND linked",
        &[&team],
    )
    .await?;
    assert!(mapping.is_empty());
    Ok(())
}

/// トークンが有効かは、同じアカウントのロックを取ってから確かめる (ロック待ちの間の失効を見逃さない)
#[tokio::test]
async fn test_slack_link_checks_token_after_account_lock() -> anyhow::Result<()> {
    let team = format!("T{}", uuid::Uuid::new_v4().simple());
    let token = format!("xoxp-late-{}", uuid::Uuid::new_v4().simple());
    let slack = MockServer::start().await;
    mock_access(&slack, "code-l", &team, "U1", &token).await;
    mock_users_info(&slack).await;
    let (state, app) = linking_state(&team, &slack).await?;
    let alice = create_user(&app, "link_late").await?;
    let oauth = oauth_state(&app, &alice).await?;

    let mut db = state.db.clone();
    let held = hold_account_lock(&mut db, &team, "U1").await?;
    let task = tokio::spawn({
        let (app, alice) = (app.clone(), alice.clone());
        async move {
            request(
                &app,
                "POST",
                "/api/slack/oauth/complete",
                Some(&alice),
                Some(json!({"code": "code-l", "state": oauth})),
            )
            .await
        }
    });
    tokio::time::sleep(Duration::from_millis(500)).await;
    // ロックを持っている間に、同じトークンが失効した
    Mock::given(method("GET"))
        .and(path("/users.info"))
        .and(header_is("authorization", format!("Bearer {token}")))
        .respond_with(
            ResponseTemplate::new(200)
                .set_body_json(json!({"ok": false, "error": "token_revoked"})),
        )
        .with_priority(1)
        .mount(&slack)
        .await;
    held.commit().await?;
    let (status, body, _) = task.await??;
    assert_eq!(status, StatusCode::BAD_GATEWAY, "{body}");
    let links = sql(
        &state,
        "SELECT json_build_object('u',user_id)::text FROM slack_user_links WHERE user_id=$1",
        &[&alice],
    )
    .await?;
    assert!(links.is_empty());
    Ok(())
}

/// 同じ Slack アカウントを同時に連携したとき、後の連携は先の連携を待ち、先の連携のトークンを失効させない
#[tokio::test]
async fn test_slack_link_waits_for_inflight_link_of_same_account() -> anyhow::Result<()> {
    let team = format!("T{}", uuid::Uuid::new_v4().simple());
    let token = format!("xoxp-race-{}", uuid::Uuid::new_v4().simple());
    let slack = MockServer::start().await;
    mock_access(&slack, "code-y", &team, "U1", &token).await;
    mock_users_info(&slack).await;
    mock_revoke(&slack, &token, 0).await;
    let (state, app) = linking_state(&team, &slack).await?;
    let alice = create_user(&app, "link_race_alice").await?;
    let bob = create_user(&app, "link_race_bob").await?;
    // bob は同じワークスペースの別のアカウント (U9) と連携済み
    exec(
        &state,
        "INSERT INTO slack_user_links(user_id,team_id,slack_user_id,access_token_enc) VALUES($1,$2,'U9','x')",
        &[&bob, &team],
    )
    .await?;
    let oauth = oauth_state(&app, &bob).await?;

    // alice の連携が U1 のロックを持ったまま、まだコミットしていない
    let mut db = state.db.clone();
    let mut held = hold_account_lock(&mut db, &team, "U1").await?;
    let mut insert = toasty::sql::statement(
        "INSERT INTO slack_user_links(user_id,team_id,slack_user_id,access_token_enc) VALUES($1,$2,'U1','x')",
    );
    insert = insert.bind(alice.as_str()).bind(team.as_str());
    insert.exec(&mut held).await?;
    let task = tokio::spawn({
        let (app, bob) = (app.clone(), bob.clone());
        async move {
            request(
                &app,
                "POST",
                "/api/slack/oauth/complete",
                Some(&bob),
                Some(json!({"code": "code-y", "state": oauth})),
            )
            .await
        }
    });
    tokio::time::sleep(Duration::from_millis(500)).await;
    held.commit().await?;
    let (status, body, _) = task.await??;
    assert_eq!(status, StatusCode::CONFLICT, "{body}");
    assert_eq!(body["error"], "already_linked");
    assert_eq!(revokes(&slack).await, 0);
    Ok(())
}

/// 解除の失効も、同じアカウントのロックを取ってから行う
#[tokio::test]
async fn test_slack_unlink_takes_account_lock_before_revoking() -> anyhow::Result<()> {
    let team = format!("T{}", uuid::Uuid::new_v4().simple());
    let token = format!("xoxp-unlink-{}", uuid::Uuid::new_v4().simple());
    let slack = MockServer::start().await;
    mock_access(&slack, "code-u", &team, "U1", &token).await;
    mock_users_info(&slack).await;
    mock_revoke(&slack, &token, 1).await;
    let (state, app) = linking_state(&team, &slack).await?;
    let alice = create_user(&app, "link_unlink").await?;
    let (status, body, _) = complete(&app, &alice, "code-u").await?;
    assert_eq!(status, StatusCode::OK, "{body}");

    let mut db = state.db.clone();
    let held = hold_account_lock(&mut db, &team, "U1").await?;
    let task = tokio::spawn({
        let (app, alice) = (app.clone(), alice.clone());
        async move { request(&app, "DELETE", "/api/slack/link", Some(&alice), None).await }
    });
    tokio::time::sleep(Duration::from_millis(500)).await;
    assert_eq!(
        revokes(&slack).await,
        0,
        "unlink must wait for the account lock"
    );
    held.commit().await?;
    let (status, body, _) = task.await??;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["link"], Value::Null);
    assert_eq!(revokes(&slack).await, 1);
    Ok(())
}

/// 別々のワークスペースが同じ Zoo チャンネルに取り込んでいても、付け替えは 1 つずつ行う
#[tokio::test]
async fn test_slack_link_serializes_across_workspaces_sharing_a_channel() -> anyhow::Result<()> {
    dotenvy::dotenv().ok();
    dotenvy::from_filename("../.env").ok();
    let mut config = Config::from_env();
    config.dev_auth_enabled = true;
    let db = init_db(&config.database_url).await?;
    let state = AppState::new(db.clone(), config.clone());
    let app = create_router(state.clone());
    let alice = create_user(&app, "link_shared_alice").await?;
    let bob = create_user(&app, "link_shared_bob").await?;
    let channel = uuid::Uuid::new_v4().to_string();
    let (status, _, _) = request(
        &app,
        "POST",
        "/api/channels",
        Some(&alice),
        Some(json!({"id": channel, "channel_name": format!("shared_{}", uuid::Uuid::new_v4().simple()), "is_private": false})),
    )
    .await?;
    assert_eq!(status, StatusCode::OK);
    let mut messages = Vec::new();
    for label in ["a", "b"] {
        let team = format!("T{}", uuid::Uuid::new_v4().simple());
        let placeholder = backend::slack::user_id(&team, "U1");
        exec(
            &state,
            "INSERT INTO slack_channels(team_id,slack_channel_id,channel_id) VALUES($1,'C1',$2)",
            &[&team, &channel],
        )
        .await?;
        exec(
            &state,
            "INSERT INTO users(id,user_name,display_name,guest_kind) VALUES($1,$2,'x (Slack)','deactivated')",
            &[&placeholder, &format!("slack-{label}.{}", &uuid::Uuid::new_v4().simple().to_string()[..8])],
        )
        .await?;
        exec(
            &state,
            "INSERT INTO slack_users(team_id,slack_user_id,user_id,name) VALUES($1,'U1',$2,'x')",
            &[&team, &placeholder],
        )
        .await?;
        let message = uuid::Uuid::new_v4().to_string();
        exec(
            &state,
            "INSERT INTO messages(id,user_id,channel_id,content) VALUES($1,$2,$3,$4)",
            &[&message, &placeholder, &channel, &format!("from {label}")],
        )
        .await?;
        messages.push((team, message));
    }

    linked_identity(&state, &messages[0].0, "U1", &alice).await?;
    linked_identity(&state, &messages[1].0, "U1", &bob).await?;
    let mut db1 = state.db.clone();
    let mut tx1 = db1.transaction().await?;
    slack_domain::link::reassign(&mut tx1, &messages[0].0, "U1", "a", &alice).await?;
    let mut handle = tokio::spawn({
        let (mut db, team, bob) = (state.db.clone(), messages[1].0.clone(), bob.clone());
        async move {
            let mut tx = db.transaction().await?;
            slack_domain::link::reassign(&mut tx, &team, "U1", "b", &bob).await?;
            tx.commit().await?;
            anyhow::Ok(())
        }
    });
    assert!(
        tokio::time::timeout(Duration::from_secs(2), &mut handle)
            .await
            .is_err(),
        "workspace B must wait for workspace A's reassignment"
    );
    tx1.commit().await?;
    handle.await??;
    for ((_, message), owner) in messages.iter().zip([&alice, &bob]) {
        let rows = sql(
            &state,
            "SELECT json_build_object('user_id',user_id)::text FROM messages WHERE id=$1",
            &[message],
        )
        .await?;
        assert_eq!(rows[0]["user_id"], owner.as_str());
    }
    Ok(())
}

/// 鍵を変えて復号できないトークンは失効できないので、解除は進めて Slack 側で失効させてもらう。
/// 連携の設定を外している間は失効できないので、解除せずに連携を残す。
#[tokio::test]
async fn test_slack_unlink_undecryptable_or_unconfigured() -> anyhow::Result<()> {
    let team = format!("T{}", uuid::Uuid::new_v4().simple());
    let slack = MockServer::start().await;
    Mock::given(method("POST"))
        .and(path("/auth.revoke"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({"ok": true})))
        .expect(0)
        .mount(&slack)
        .await;
    let (state, app) = linking_state(&team, &slack).await?;
    let alice = create_user(&app, "link_old_key").await?;
    let old = backend::slack::crypto::encrypt(&[4u8; 32], "xoxp-old-key")?;
    exec(
        &state,
        "INSERT INTO slack_user_links(user_id,team_id,slack_user_id,access_token_enc) VALUES($1,$2,'U9',$3)",
        &[&alice, &team, &old],
    )
    .await?;
    let (status, body, _) = request(&app, "DELETE", "/api/slack/link", Some(&alice), None).await?;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["link"], Value::Null);

    let mut off = state.clone();
    off.config.slack.client_id = None;
    off.config.slack.client_secret = None;
    off.config.slack.oauth_redirect_url = None;
    off.config.slack.token_encryption_key = None;
    let off = create_router(off);
    let bob = create_user(&app, "link_unconfigured").await?;
    let token = backend::slack::crypto::encrypt(&[3u8; 32], "xoxp-unconfigured")?;
    exec(
        &state,
        "INSERT INTO slack_user_links(user_id,team_id,slack_user_id,access_token_enc) VALUES($1,$2,'U8',$3)",
        &[&bob, &team, &token],
    )
    .await?;
    let (status, _, _) = request(&off, "DELETE", "/api/slack/link", Some(&bob), None).await?;
    assert_eq!(status, StatusCode::NOT_FOUND);
    let kept = sql(
        &state,
        "SELECT json_build_object('u',user_id)::text FROM slack_user_links WHERE user_id=$1",
        &[&bob],
    )
    .await?;
    assert_eq!(kept.len(), 1, "the token stays until it can be revoked");
    // 連携していない人の解除は、設定がなくてもそのまま終わる
    let carol = create_user(&app, "link_none").await?;
    let (status, body, _) = request(&off, "DELETE", "/api/slack/link", Some(&carol), None).await?;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body, json!({"configured": false, "link": null}));
    Ok(())
}

/// 別のワークスペースのトークンを片付けるときも、同じアカウントの連携が保存中なら、それを待ってから確かめる
#[tokio::test]
async fn test_slack_link_discard_waits_for_inflight_link() -> anyhow::Result<()> {
    let team = format!("T{}", uuid::Uuid::new_v4().simple());
    let other = format!("TO{}", uuid::Uuid::new_v4().simple());
    let token = format!("xoxp-discard-{}", uuid::Uuid::new_v4().simple());
    let slack = MockServer::start().await;
    mock_access(&slack, "code-d", &other, "U2", &token).await;
    mock_users_info(&slack).await;
    mock_revoke(&slack, &token, 0).await;
    let (state, app) = linking_state(&team, &slack).await?;
    let carol = create_user(&app, "link_discard_carol").await?;
    let dave = create_user(&app, "link_discard_dave").await?;
    let oauth = oauth_state(&app, &carol).await?;

    // dave の連携 (別のワークスペースの U2) を保存している途中
    let mut db = state.db.clone();
    let mut held = hold_account_lock(&mut db, &other, "U2").await?;
    toasty::sql::statement(
        "INSERT INTO slack_user_links(user_id,team_id,slack_user_id,access_token_enc) VALUES($1,$2,'U2','x')",
    )
    .bind(dave.as_str())
    .bind(other.as_str())
    .exec(&mut held)
    .await?;
    let task = tokio::spawn({
        let (app, carol) = (app.clone(), carol.clone());
        async move {
            request(
                &app,
                "POST",
                "/api/slack/oauth/complete",
                Some(&carol),
                Some(json!({"code": "code-d", "state": oauth})),
            )
            .await
        }
    });
    tokio::time::sleep(Duration::from_millis(500)).await;
    assert_eq!(
        revokes(&slack).await,
        0,
        "discard must wait for the account lock"
    );
    held.commit().await?;
    let (status, body, _) = task.await??;
    assert_eq!(status, StatusCode::FORBIDDEN, "{body}");
    assert_eq!(body["error"], "team_mismatch");
    assert_eq!(revokes(&slack).await, 0);
    Ok(())
}

/// 同じ Zoo ユーザーが別々の Slack アカウントで同時に連携しても、先に保存した連携を上書きしない
#[tokio::test]
async fn test_slack_link_refuses_concurrent_switch_to_another_account() -> anyhow::Result<()> {
    let team = format!("T{}", uuid::Uuid::new_v4().simple());
    let token = format!("xoxp-switch-{}", uuid::Uuid::new_v4().simple());
    let slack = MockServer::start().await;
    mock_access(&slack, "code-s", &team, "U2", &token).await;
    mock_users_info(&slack).await;
    // 保存しなかった U2 のトークンは失効させる
    mock_revoke(&slack, &token, 1).await;
    let (state, app) = linking_state(&team, &slack).await?;
    let alice = create_user(&app, "link_switch").await?;
    let oauth = oauth_state(&app, &alice).await?;

    // alice の U1 との連携を保存している途中 (まだ行は見えない)
    let mut db = state.db.clone();
    let mut held = db.transaction().await?;
    toasty::sql::statement(
        "INSERT INTO slack_user_links(user_id,team_id,slack_user_id,access_token_enc) VALUES($1,$2,'U1','x')",
    )
    .bind(alice.as_str())
    .bind(team.as_str())
    .exec(&mut held)
    .await?;
    let task = tokio::spawn({
        let (app, alice) = (app.clone(), alice.clone());
        async move {
            request(
                &app,
                "POST",
                "/api/slack/oauth/complete",
                Some(&alice),
                Some(json!({"code": "code-s", "state": oauth})),
            )
            .await
        }
    });
    tokio::time::sleep(Duration::from_millis(500)).await;
    held.commit().await?;
    let (status, body, _) = task.await??;
    assert_eq!(status, StatusCode::CONFLICT, "{body}");
    assert_eq!(body["error"], "linked_other_account");
    let link = sql(
        &state,
        "SELECT json_build_object('slack_user_id',slack_user_id,'token',access_token_enc)::text \
         FROM slack_user_links WHERE user_id=$1",
        &[&alice],
    )
    .await?;
    assert_eq!(link[0], json!({"slack_user_id": "U1", "token": "x"}));
    Ok(())
}

/// 取り込みのワーカーが同じ Slack ユーザーのプレースホルダの対応をコミットする前に連携しても、
/// 一意制約で失敗せず、その対応を連携済みにする
#[tokio::test]
async fn test_slack_link_during_import_reuses_the_uncommitted_mapping() -> anyhow::Result<()> {
    let team = format!("T{}", uuid::Uuid::new_v4().simple());
    let token = format!("xoxp-import-{}", uuid::Uuid::new_v4().simple());
    let slack = MockServer::start().await;
    mock_access(&slack, "code-i", &team, "U1", &token).await;
    mock_users_info(&slack).await;
    let (state, app) = linking_state(&team, &slack).await?;
    let alice = create_user(&app, "link_import_alice").await?;
    let oauth = oauth_state(&app, &alice).await?;
    let placeholder = backend::slack::user_id(&team, "U1");
    exec(
        &state,
        "INSERT INTO users(id,user_name,display_name,guest_kind) VALUES($1,$2,'alice (Slack)','deactivated')",
        &[&placeholder, &format!("slack-i.{}", &uuid::Uuid::new_v4().simple().to_string()[..8])],
    )
    .await?;

    // ワーカーが対応を作っている途中 (まだコミットしていない)
    let mut db = state.db.clone();
    let mut worker = db.transaction().await?;
    toasty::sql::statement(
        "INSERT INTO slack_users(team_id,slack_user_id,user_id,name) VALUES($1,'U1',$2,'alice')",
    )
    .bind(team.as_str())
    .bind(placeholder.as_str())
    .exec(&mut worker)
    .await?;
    let task = tokio::spawn({
        let (app, alice) = (app.clone(), alice.clone());
        async move {
            request(
                &app,
                "POST",
                "/api/slack/oauth/complete",
                Some(&alice),
                Some(json!({"code": "code-i", "state": oauth})),
            )
            .await
        }
    });
    tokio::time::sleep(Duration::from_millis(500)).await;
    worker.commit().await?;
    let (status, body, _) = tokio::time::timeout(Duration::from_secs(20), task)
        .await
        .expect("the link must finish once the worker commits")??;
    assert_eq!(status, StatusCode::OK, "{body}");
    let mapping = sql(
        &state,
        "SELECT json_build_object('user_id',user_id,'linked',linked)::text FROM slack_users WHERE team_id=$1 AND slack_user_id='U1'",
        &[&team],
    )
    .await?;
    assert_eq!(mapping[0], json!({"user_id": alice, "linked": true}));
    Ok(())
}

/// トークンを交換した後、連携を保存できなかった失敗でも、受け取ったトークンを失効させる
#[tokio::test]
async fn test_slack_link_discards_the_token_when_storing_fails() -> anyhow::Result<()> {
    let team = format!("T{}", uuid::Uuid::new_v4().simple());
    let token = format!("xoxp-store-{}", uuid::Uuid::new_v4().simple());
    let slack = MockServer::start().await;
    mock_access(&slack, "code-s2", &team, "U1", &token).await;
    mock_users_info(&slack).await;
    mock_revoke(&slack, &token, 1).await;
    let (state, app) = linking_state(&team, &slack).await?;
    let alice = create_user(&app, "link_store_alice").await?;
    let oauth = oauth_state(&app, &alice).await?;
    // 認可を始めた後で、人間のアカウントではなくなった (保存の前の確認で失敗する)
    exec(
        &state,
        "UPDATE users SET is_bot=true WHERE id=$1",
        &[&alice],
    )
    .await?;
    let (status, body, _) = request(
        &app,
        "POST",
        "/api/slack/oauth/complete",
        Some(&alice),
        Some(json!({"code": "code-s2", "state": oauth})),
    )
    .await?;
    assert_eq!(status, StatusCode::FORBIDDEN, "{body}");
    let links = sql(
        &state,
        "SELECT json_build_object('u',user_id)::text FROM slack_user_links WHERE user_id=$1",
        &[&alice],
    )
    .await?;
    assert!(links.is_empty());
    Ok(())
}

/// 投稿の多いプレースホルダ (1 回に移す件数を超える) も、`drain_team` が何回かに分けて全部本人へ移す。
/// 途中のトランザクションで移した分は残り、もう一度呼んでも同じ結果になる
#[tokio::test]
async fn drain_team_moves_more_posts_than_one_batch() -> anyhow::Result<()> {
    dotenvy::dotenv().ok();
    dotenvy::from_filename("../.env").ok();

    let team = format!("T{}", uuid::Uuid::new_v4().simple());
    let mut config = Config::from_env();
    config.dev_auth_enabled = true;
    let db = init_db(&config.database_url).await?;
    let state = AppState::new(db.clone(), config.clone());
    let app = create_router(state.clone());

    let alice = create_user(&app, "drain_alice").await?;
    let placeholder = backend::slack::user_id(&team, "U1");
    exec(
        &state,
        "INSERT INTO users(id,user_name,display_name,guest_kind) VALUES($1,$2,'alice (Slack)','deactivated')",
        &[&placeholder, &format!("slack-d.{}", &uuid::Uuid::new_v4().simple().to_string()[..8])],
    )
    .await?;
    // 連携の API が保存するのと同じ、本人へ向けた対応
    exec(
        &state,
        "INSERT INTO slack_users(team_id,slack_user_id,user_id,linked,name) VALUES($1,'U1',$2,true,'alice')",
        &[&team, &alice],
    )
    .await?;
    let channel = uuid::Uuid::new_v4().to_string();
    let (status, _, _) = request(
        &app,
        "POST",
        "/api/channels",
        Some(&alice),
        Some(json!({"id": channel, "channel_name": format!("drain_{}", uuid::Uuid::new_v4().simple()), "is_private": false})),
    )
    .await?;
    assert_eq!(status, StatusCode::OK);
    exec(
        &state,
        "INSERT INTO slack_channels(team_id,slack_channel_id,channel_id) VALUES($1,'C1',$2)",
        &[&team, &channel],
    )
    .await?;
    linked_identity(&state, &team, "U1", &alice).await?;
    // 1 回に移す件数 (1,000) の 2 倍を超える件数
    exec(
        &state,
        "INSERT INTO messages(id,user_id,channel_id,content,created_at) \
         SELECT gen_random_uuid()::text,$1,$2,'from slack '||i,TIMESTAMP '2024-01-01'+make_interval(secs=>i) \
         FROM generate_series(1,2345) i",
        &[&placeholder, &channel],
    )
    .await?;

    let count = |user: String| {
        let state = state.clone();
        let channel = channel.clone();
        async move {
            sql(
                &state,
                "SELECT json_build_object('n',count(*))::text FROM messages WHERE user_id=$1 AND channel_id=$2",
                &[&user, &channel],
            )
            .await
            .unwrap()[0]["n"]
                .as_i64()
                .unwrap()
        }
    };
    let mut db = state.db.clone();
    slack_domain::link::drain_team(&mut db, &team).await?;
    assert_eq!(count(placeholder.clone()).await, 0);
    assert_eq!(count(alice.clone()).await, 2345);
    // もう一度呼んでも何も変わらない
    slack_domain::link::drain_team(&mut db, &team).await?;
    assert_eq!(count(alice.clone()).await, 2345);
    Ok(())
}

/// 待ち行列 (`slack_link_moves`) から `team` の行 (`slack_user` が空でなければその人の行) がなくなるまで
/// `run_moves` を回す。並行するテストの `run_moves` が行を貸し出し中のこともあるので、行が消えるまで待つ。
/// ほかのテストの行も処理するが、何度移しても同じ結果になる
async fn run_moves_for(state: &AppState, team: &str, slack_user: &str) -> anyhow::Result<()> {
    let mut db = if let Ok(url) = std::env::var("SLACK_WORKER_TEST_DATABASE_URL") {
        citadel_core::import::use_restricted_role();
        init_db(&url).await?
    } else {
        state.db.clone()
    };
    // 付け替えが失敗し続けても `run_moves` は `last_error` に残して正常に戻るので、期限を設けて原因を出す
    let deadline = tokio::time::Instant::now() + Duration::from_secs(30);
    loop {
        slack_domain::link::run_moves(&mut db).await?;
        let left = sql(
            state,
            "SELECT json_build_object('n',1)::text FROM slack_link_moves WHERE team_id=$1 \
             AND ($2='' OR slack_user_id=$2)",
            &[team, slack_user],
        )
        .await?;
        if left.is_empty() {
            return Ok(());
        }
        if tokio::time::Instant::now() >= deadline {
            let errors = sql(
                state,
                "SELECT json_build_object('slack_user_id',slack_user_id,'attempts',attempts,\
                 'last_error',last_error)::text FROM slack_link_moves WHERE team_id=$1 \
                 AND ($2='' OR slack_user_id=$2)",
                &[team, slack_user],
            )
            .await?;
            anyhow::bail!("the link queue did not drain in time: {errors:?}");
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
}

/// 連携の付け替えの待ち行列は、同期によらずに移す。落ちたワーカーの行 (貸し出しの切れた行) は続きから移し、
/// 新しく参加するチャンネルの既読の位置は連携した日時より後にしない。貸し出し中の行は取らない
#[tokio::test]
async fn run_moves_drains_the_queue_without_a_sync() -> anyhow::Result<()> {
    dotenvy::dotenv().ok();
    dotenvy::from_filename("../.env").ok();

    let team = format!("T{}", uuid::Uuid::new_v4().simple());
    let mut config = Config::from_env();
    config.dev_auth_enabled = true;
    let db = init_db(&config.database_url).await?;
    let state = AppState::new(db.clone(), config.clone());
    let app = create_router(state.clone());

    let alice = create_user(&app, "queue_alice").await?;
    let bob = create_user(&app, "queue_bob").await?;
    let mut placeholders = Vec::new();
    for (slack_user, user) in [("U1", &alice), ("U2", &bob)] {
        let placeholder = backend::slack::user_id(&team, slack_user);
        exec(
            &state,
            "INSERT INTO users(id,user_name,display_name,guest_kind) VALUES($1,$2,'(Slack)','deactivated')",
            &[&placeholder, &format!("slack-q.{}", &uuid::Uuid::new_v4().simple().to_string()[..8])],
        )
        .await?;
        exec(
            &state,
            "INSERT INTO slack_users(team_id,slack_user_id,user_id,linked,name) VALUES($1,$2,$3,true,'x')",
            &[&team, slack_user, user],
        )
        .await?;
        linked_identity(&state, &team, slack_user, user).await?;
        placeholders.push(placeholder);
    }
    // 対応付けたチャンネル (同期の項目はない)。アリスは参加していない
    let owner = create_user(&app, "queue_owner").await?;
    let channel = uuid::Uuid::new_v4().to_string();
    let (status, _, _) = request(
        &app,
        "POST",
        "/api/channels",
        Some(&owner),
        Some(json!({"id": channel, "channel_name": format!("queue_{}", uuid::Uuid::new_v4().simple()), "is_private": false})),
    )
    .await?;
    assert_eq!(status, StatusCode::OK);
    // 同期カーソルは 00:00:05。連携した日時 (00:00:01) のほうが前
    exec(
        &state,
        "INSERT INTO slack_channels(team_id,slack_channel_id,channel_id,last_ts) VALUES($1,'C1',$2,'1704067205.000000')",
        &[&team, &channel],
    )
    .await?;
    for placeholder in &placeholders {
        exec(
            &state,
            "INSERT INTO channel_user(user_id,channel_id,joined_at) VALUES($1,$2,now())",
            &[placeholder, &channel],
        )
        .await?;
        exec(
            &state,
            "INSERT INTO messages(id,user_id,channel_id,content,created_at) \
             SELECT gen_random_uuid()::text,$1,$2,'from slack '||i,TIMESTAMP '2024-01-01'+make_interval(secs=>i) \
             FROM generate_series(1,1500) i",
            &[placeholder, &channel],
        )
        .await?;
    }
    exec(&state,"UPDATE channel_user SET import_team_id=$1,import_channel_id='C1' WHERE channel_id=$2 AND user_id<>$3",&[&team,&channel,&owner]).await?;
    exec(&state,"UPDATE messages SET import_team_id=$1,import_channel_id='C1',import_version=extract(epoch FROM created_at) WHERE channel_id=$2",&[&team,&channel]).await?;
    // U1: 前のワーカーが途中で落ちた行 (貸し出しが切れている。連携の時点のカーソルを持たない古い行)。
    // U2: ほかのワーカーが貸し出し中。連携した時点の同期カーソルは 00:00:03 で、その後に同期が 00:00:05 まで進んだ
    exec(
        &state,
        "INSERT INTO slack_link_moves(team_id,slack_user_id,user_id,linked_at,lease_until,attempts,cursors) VALUES \
         ($1,'U1',$2,TIMESTAMPTZ '2024-01-01 00:00:01+00',now()-interval '1 minute',1,NULL),\
         ($1,'U2',$3,now(),now()+interval '10 minutes',1,jsonb_build_object($4::text,'1704067203.000000'))",
        &[&team, &alice, &bob, &channel],
    )
    .await?;

    run_moves_for(&state, &team, "U1").await?;

    let count = |user: String| {
        let state = state.clone();
        async move {
            sql(
                &state,
                "SELECT json_build_object('n',count(*))::text FROM messages WHERE user_id=$1",
                &[&user],
            )
            .await
            .unwrap()[0]["n"]
                .as_i64()
                .unwrap()
        }
    };
    assert_eq!(count(placeholders[0].clone()).await, 0);
    assert_eq!(count(alice.clone()).await, 1500);
    // 参加チャンネルも移り、既読の位置は連携した日時まで (同期カーソルの 00:00:05 ではない)
    let read = sql(
        &state,
        "SELECT json_build_object('at',last_read_at)::text FROM channel_read_states WHERE user_id=$1 AND channel_id=$2",
        &[&alice, &channel],
    )
    .await?;
    assert_eq!(read[0]["at"], "2024-01-01T00:00:01");
    let rows = sql(
        &state,
        "SELECT json_build_object('slack_user_id',slack_user_id)::text FROM slack_link_moves WHERE team_id=$1",
        &[&team],
    )
    .await?;
    // 貸し出し中の U2 は取らない
    assert_eq!(rows, vec![json!({"slack_user_id": "U2"})]);
    assert_eq!(count(placeholders[1].clone()).await, 1500);

    // 貸し出しが切れれば、別のワーカーが移す
    exec(
        &state,
        "UPDATE slack_link_moves SET lease_until=now()-interval '1 second' WHERE team_id=$1",
        &[&team],
    )
    .await?;
    run_moves_for(&state, &team, "").await?;
    assert_eq!(count(placeholders[1].clone()).await, 0);
    assert_eq!(count(bob.clone()).await, 1500);
    // 既読の位置は連携の時点のカーソル (00:00:03) で、移すまでに進んだカーソル (00:00:05) ではない
    let read = sql(
        &state,
        "SELECT json_build_object('at',last_read_at)::text FROM channel_read_states WHERE user_id=$1 AND channel_id=$2",
        &[&bob, &channel],
    )
    .await?;
    assert_eq!(read[0]["at"], "2024-01-01T00:00:03");
    assert!(
        sql(
            &state,
            "SELECT json_build_object('n',1)::text FROM slack_link_moves WHERE team_id=$1",
            &[&team],
        )
        .await?
        .is_empty()
    );
    Ok(())
}

#[path = "support/slack_domain.rs"]
mod slack_domain;
