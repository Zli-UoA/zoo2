use axum::{
    Router,
    body::{Body, to_bytes},
    http::{Request, StatusCode},
};
use serde_json::{Value, json};
use tower::ServiceExt;
use wiremock::{
    Mock, MockServer, ResponseTemplate,
    matchers::{header, method, path},
};

use backend::{
    apps::query, config::Config, db::init_db, routes::create_router, slack::worker,
    state::AppState, storage::ensure_bucket_exists,
};

pub(super) async fn request(
    app: &Router,
    uri: &str,
    user: &str,
    body: Value,
) -> anyhow::Result<StatusCode> {
    let response = app
        .clone()
        .oneshot(
            Request::builder()
                .method("POST")
                .uri(uri)
                .header("X-Dev-User", user)
                .header("content-type", "application/json")
                .body(Body::from(serde_json::to_vec(&body)?))?,
        )
        .await?;
    let status = response.status();
    let _ = to_bytes(response.into_body(), usize::MAX).await?;
    Ok(status)
}

pub(super) async fn sql(
    state: &AppState,
    statement: &str,
    params: &[&str],
) -> anyhow::Result<Vec<Value>> {
    let mut db = state.db.clone();
    let mut tx = db.transaction().await?;
    let rows = query(&mut tx, statement, params).await?;
    tx.commit().await?;
    Ok(rows)
}

pub(super) struct Fixture {
    pub(super) state: AppState,
    pub(super) team: String,
    pub(super) user: String,
    pub(super) channel: String,
}

/// モックのファイルサーバー (`/files/…`) を許可 URL にした状態と、ユーザー・チャンネルを作る
pub(super) async fn fixture(
    files: &MockServer,
    mut tune: impl FnMut(&mut Config),
) -> anyhow::Result<Fixture> {
    dotenvy::dotenv().ok();
    dotenvy::from_filename("../.env").ok();
    let mut config = Config::from_env();
    config.dev_auth_enabled = true;
    config.slack.import_bot_token = Some("xoxb-test".into());
    config.slack.files_base_url = format!("{}/files/", files.uri());
    tune(&mut config);
    let db = init_db(&config.database_url).await?;
    let state = AppState::new(db, config.clone());
    ensure_bucket_exists(&state.s3_client, &config.s3.bucket).await;
    let app = create_router(state.clone());
    let user = uuid::Uuid::new_v4().to_string();
    let status = request(
        &app,
        "/api/users",
        &user,
        json!({"id": user, "user_name": format!("files_{}", uuid::Uuid::new_v4().simple()), "display_name": "files"}),
    )
    .await?;
    assert_eq!(status, StatusCode::OK);
    let channel = uuid::Uuid::new_v4().to_string();
    let status = request(
        &app,
        "/api/channels",
        &user,
        json!({"id": channel, "channel_name": format!("files_{}", uuid::Uuid::new_v4().simple()), "is_private": false}),
    )
    .await?;
    assert_eq!(status, StatusCode::OK);
    Ok(Fixture {
        state,
        team: format!("TFILES{}", &uuid::Uuid::new_v4().simple().to_string()[..8]),
        user,
        channel,
    })
}

pub(super) struct Row<'a> {
    pub(super) file: &'a str,
    pub(super) job: &'a str,
    pub(super) content: &'a str,
    pub(super) in_content: bool,
    pub(super) size: i64,
}

impl Fixture {
    /// 投稿と `slack_files` の行を作る。`url` は `/files/<file>/<file>.txt`。投稿の ID を返す
    pub(super) async fn add(&self, row: Row<'_>) -> anyhow::Result<String> {
        let url = format!(
            "{}{}/{}.txt",
            self.state.config.slack.files_base_url, row.file, row.file
        );
        self.add_url(row, &url).await
    }

    pub(super) async fn add_url(&self, row: Row<'_>, url: &str) -> anyhow::Result<String> {
        let message = uuid::Uuid::new_v4().to_string();
        sql(
            &self.state,
            "INSERT INTO messages(id,user_id,channel_id,content,created_at) VALUES($1,$2,$3,$4,'2026-01-01 00:00:00') \
             RETURNING json_build_object('ok',true)::text",
            &[&message, &self.user, &self.channel, row.content],
        )
        .await?;
        sql(
            &self.state,
            "INSERT INTO slack_files(team_id,slack_file_id,job_id,message_id,channel_id,uploader_id,name,mimetype,size,\
             url_private_download,in_content) VALUES($1,$2,NULLIF($3,''),$4,$5,$6,$7,'text/plain',$8::bigint,$9,$10::boolean) \
             RETURNING json_build_object('ok',true)::text",
            &[
                &self.team,
                row.file,
                row.job,
                &message,
                &self.channel,
                &self.user,
                &format!("{}.txt", row.file),
                &row.size.to_string(),
                url,
                if row.in_content { "true" } else { "false" },
            ],
        )
        .await?;
        Ok(message)
    }

    pub(super) async fn file(&self, file: &str) -> Value {
        sql(
            &self.state,
            "SELECT json_build_object('status',status,'attempts',attempts,'error',error,'attachment',attachment_id,\
             'in_content',in_content,'leased',lease_token IS NOT NULL,'waiting',lease_until>now(),'job',job_id)::text \
             FROM slack_files WHERE team_id=$1 AND slack_file_id=$2",
            &[&self.team, file],
        )
        .await
        .unwrap()
        .remove(0)
    }

    /// 失敗後の待ちを終わらせる
    pub(super) async fn expire_wait(&self) {
        sql(
            &self.state,
            "UPDATE slack_files SET lease_until=now()-interval '1 second' WHERE team_id=$1 \
             RETURNING json_build_object('ok',true)::text",
            &[&self.team],
        )
        .await
        .unwrap();
    }
}

pub(super) async fn serve(files: &MockServer, file: &str, body: &[u8]) {
    Mock::given(method("GET"))
        .and(path(format!("/files/{file}/{file}.txt")))
        .and(header("authorization", "Bearer xoxb-test"))
        .respond_with(
            ResponseTemplate::new(200)
                .insert_header("content-type", "text/plain")
                .set_body_bytes(body.to_vec()),
        )
        .mount(files)
        .await;
}

pub(super) async fn encryption_after_upload_retries_only_unreferenced_objects(
    database_url: &str,
) -> anyhow::Result<()> {
    for (encrypt, existing) in [(false, false), (true, false), (true, true)] {
        let cleanup = encrypt && !existing;
        let files = MockServer::start().await;
        serve(&files, "F1", b"hello").await;
        let storage = MockServer::start().await;
        Mock::given(method("HEAD"))
            .respond_with(ResponseTemplate::new(200))
            .mount(&storage)
            .await;
        let f = fixture(&files, |c| {
            c.database_url = database_url.to_owned();
            c.s3.endpoint = storage.uri();
            c.s3.force_path_style = true;
        })
        .await?;
        let message = f
            .add(Row {
                file: "F1",
                job: "",
                content: "body",
                in_content: false,
                size: 5,
            })
            .await?;
        sql(
            &f.state,
            "UPDATE messages SET import_version=1 WHERE id=$1 RETURNING '{}'::text",
            &[&message],
        )
        .await?;
        let attachment = backend::slack::attachment_id(&f.team, &format!("F1:{message}"));
        let key = format!("attachments/{}/{attachment}", f.channel);
        let object = format!("/{}/{key}", f.state.config.s3.bucket);
        Mock::given(method("PUT"))
            .and(path(&object))
            .respond_with(ResponseTemplate::new(200))
            .expect(1)
            .mount(&storage)
            .await;
        if cleanup {
            Mock::given(method("DELETE"))
                .and(path(&object))
                .respond_with(ResponseTemplate::new(403))
                .up_to_n_times(1)
                .expect(1)
                .mount(&storage)
                .await;
        }
        Mock::given(method("DELETE"))
            .and(path(&object))
            .respond_with(ResponseTemplate::new(204))
            .expect(if cleanup { 1 } else { 0 })
            .mount(&storage)
            .await;
        let mut worker = f.state.clone();
        if let Ok(url) = std::env::var("SLACK_WORKER_TEST_DATABASE_URL") {
            worker.db = init_db(&url).await?;
            citadel_core::import::use_restricted_role();
        }
        // PUT が終わるまで、結果確定の最初の行ロックを別接続で止める。
        let mut db = f.state.db.clone();
        let mut tx = db.transaction().await?;
        query(
            &mut tx,
            "SELECT '{}'::text FROM messages WHERE id=$1 FOR UPDATE",
            &[&message],
        )
        .await?;
        let team = f.team.clone();
        let state = worker.clone();
        let run = tokio::spawn(async move { worker::orphan_files_once(&state, &team).await });
        tokio::time::timeout(std::time::Duration::from_secs(10), async {
            while !storage
                .received_requests()
                .await
                .unwrap()
                .iter()
                .any(|r| r.method == "PUT" && r.url.path() == object)
            {
                tokio::time::sleep(std::time::Duration::from_millis(10)).await;
            }
        })
        .await?;
        if existing {
            query(&mut tx,"INSERT INTO attachments(id,message_id,uploader_id,channel_id,file_name,file_size,content_type,storage_key)
                VALUES($1,$2,$3,$4,'F1.txt',5,'text/plain',$5) RETURNING '{}'::text",
                &[&attachment,&message,&f.user,&f.channel,&key]).await?;
        }
        if encrypt {
            query(
            &mut tx,
            "UPDATE channels SET is_private=true,encrypted=true WHERE id=$1 RETURNING '{}'::text",
            &[&f.channel],
        )
        .await?;
        }
        tx.commit().await?;
        let result = run.await?;
        if !cleanup {
            assert!(result?);
            assert_eq!(f.file("F1").await["attachment"], attachment);
        } else {
            assert!(result.is_err());
            assert_eq!(f.file("F1").await["status"], "pending");
            assert!(!worker::orphan_files_once(&worker, &f.team).await?);
            f.expire_wait().await;
            assert!(worker::orphan_files_once(&worker, &f.team).await?);
            assert_eq!(f.file("F1").await["status"], "skipped");
            assert!(
                sql(
                    &f.state,
                    "SELECT '{}'::text FROM attachments WHERE storage_key=$1",
                    &[&key]
                )
                .await?
                .is_empty()
            );
        }
        assert!(!worker::orphan_files_once(&worker, &f.team).await?);
        storage.verify().await;
    }
    Ok(())
}
