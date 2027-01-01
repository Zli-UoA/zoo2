use crate::test_db::query;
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
    config::Config, db::init_db, routes::create_router, state::AppState,
    storage::ensure_bucket_exists,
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
    tune: impl FnMut(&mut Config),
) -> anyhow::Result<Fixture> {
    fixture_with_db(files, tune, None).await
}

async fn fixture_with_db(
    files: &MockServer,
    mut tune: impl FnMut(&mut Config),
    db: Option<&toasty::Db>,
) -> anyhow::Result<Fixture> {
    dotenvy::dotenv().ok();
    dotenvy::from_filename("../.env").ok();
    let mut config = Config::from_env();
    config.dev_auth_enabled = true;
    config.slack.import_bot_token = Some("xoxb-test".into());
    config.slack.files_base_url = format!("{}/files/", files.uri());
    tune(&mut config);
    let db = match db {
        Some(db) => db.clone(),
        None => init_db(&config.database_url).await?,
    };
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
    let team = format!("TFILES{}", &uuid::Uuid::new_v4().simple().to_string()[..8]);
    sql(&state,"INSERT INTO slack_channels(team_id,slack_channel_id,channel_id) VALUES($1,'FILES',$2) RETURNING '{}'::text",&[&team,&channel]).await?;
    Ok(Fixture {
        state,
        team,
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
            // 検索は現在月から 12 か月だけをたどるため、固定の日付ではなく現在月に置く。
            "INSERT INTO messages(id,user_id,channel_id,content,created_at,import_team_id,import_channel_id) VALUES($1,$2,$3,$4,date_trunc('month', LOCALTIMESTAMP),$5,'FILES') \
             RETURNING json_build_object('ok',true)::text",
            &[&message, &self.user, &self.channel, row.content,&self.team],
        )
        .await?;
        sql(
            &self.state,
            "INSERT INTO slack_files(team_id,slack_file_id,job_id,message_id,channel_id,uploader_id,name,mimetype,size,\
             url_private_download,in_content,slack_channel_id) VALUES($1,$2,NULLIF($3,''),$4,$5,$6,$7,'text/plain',$8::bigint,$9,$10::boolean,'FILES') \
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

// Slack の GET 応答を返す前に対応を外す。最初の照合が通っていても PUT は許可しない。
async fn remap_during_download(
    database_url: &str,
    db: &toasty::Db,
    restricted: Option<&toasty::Db>,
) -> anyhow::Result<()> {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let storage = MockServer::start().await;
    Mock::given(method("HEAD"))
        .respond_with(ResponseTemplate::new(200))
        .mount(&storage)
        .await;
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
    let base = format!("http://{}/files/", listener.local_addr()?);
    let f = fixture_with_db(
        &storage,
        |c| {
            c.database_url = database_url.into();
            c.slack.files_base_url = base.clone();
            c.s3.endpoint = storage.uri();
            c.s3.force_path_style = true;
        },
        Some(db),
    )
    .await?;
    let message = f
        .add(Row {
            file: "MOVE",
            job: "",
            content: "",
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
    let mut state = f.state.clone();
    if let Some(pool) = restricted {
        state.db = pool.clone();
    }
    let response = async {
        let (mut socket, _) = listener.accept().await?;
        let mut bytes = [0; 1024];
        let mut request = Vec::new();
        while !request.windows(4).any(|w| w == b"\r\n\r\n") {
            let n = socket.read(&mut bytes).await?;
            anyhow::ensure!(n > 0);
            request.extend_from_slice(&bytes[..n]);
        }
        assert!(request.starts_with(b"GET /files/MOVE/"));
        sql(
            &f.state,
            "DELETE FROM slack_channels WHERE team_id=$1 RETURNING '{}'::text",
            &[&f.team],
        )
        .await?;
        socket.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 5\r\nContent-Type: text/plain\r\nConnection: close\r\n\r\nhello").await?;
        Ok::<_, anyhow::Error>(())
    };
    let (served, result) = tokio::join!(response, worker::orphan_files_once(&state, &f.team));
    served?;
    assert!(result?);
    let skipped = f.file("MOVE").await;
    assert_eq!(skipped["status"], "skipped");
    assert_eq!(skipped["in_content"], false);
    let stored = sql(
        &f.state,
        "SELECT json_build_object('body',content)::text FROM messages WHERE id=$1",
        &[&message],
    )
    .await?;
    assert_eq!(stored[0]["body"], "");
    assert!(
        storage
            .received_requests()
            .await
            .unwrap()
            .iter()
            .all(|r| r.method == "HEAD")
    );
    Ok(())
}

pub(super) async fn encryption_after_upload_retries_only_unreferenced_objects(
    database_url: &str,
) -> anyhow::Result<()> {
    // モックごとの接続プールを残さず、同じ試験 DB の接続を再利用する。
    let db = init_db(database_url).await?;
    let restricted = match std::env::var("SLACK_WORKER_TEST_DATABASE_URL") {
        Ok(url) => Some(init_db(&url).await?),
        Err(_) => None,
    };
    for (encrypt, existing, deleted, remapped) in [
        (false, false, false, false),
        (true, false, false, false),
        (true, true, false, false),
        (false, false, true, false),
        (false, true, true, false),
        (true, false, true, false),
        (false, false, false, true),
        (false, true, false, true),
    ] {
        let cleanup = (encrypt || deleted || remapped) && !existing;
        let files = MockServer::start().await;
        serve(&files, "F1", b"hello").await;
        let storage = MockServer::start().await;
        Mock::given(method("HEAD"))
            .respond_with(ResponseTemplate::new(200))
            .mount(&storage)
            .await;
        let f = fixture_with_db(
            &files,
            |c| {
                c.database_url = database_url.to_owned();
                c.s3.endpoint = storage.uri();
                c.s3.force_path_style = true;
            },
            Some(&db),
        )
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
        // 旧待機行の投稿者が実際の投稿者と異なる状態で取得を始める。
        let unrelated = uuid::Uuid::new_v4().to_string();
        if !encrypt && !deleted && !remapped {
            sql(&f.state,"INSERT INTO users(id,user_name,display_name) VALUES($1,$2,'Unrelated') RETURNING '{}'::text",&[&unrelated,&format!("old_{}",uuid::Uuid::new_v4().simple())]).await?;
            sql(
                &f.state,
                "UPDATE slack_files SET uploader_id=$2 WHERE message_id=$1 RETURNING '{}'::text",
                &[&message, &unrelated],
            )
            .await?;
        }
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
        if let Some(db) = &restricted {
            worker.db = db.clone();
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
        // 同一 ID の登録と、別の添付から同じキーを参照する場合を分ける。
        let shared = existing && (deleted || remapped);
        if existing {
            let reference = if shared {
                uuid::Uuid::new_v4().to_string()
            } else {
                attachment.clone()
            };
            query(&mut tx,"INSERT INTO attachments(id,message_id,uploader_id,channel_id,file_name,file_size,content_type,storage_key)
                VALUES($1,$2,$3,$4,'F1.txt',5,'text/plain',$5) RETURNING '{}'::text",
                &[&reference,&message,&f.user,&f.channel,&key]).await?;
        }
        if remapped {
            query(&mut tx,"DELETE FROM slack_channels WHERE team_id=$1 AND slack_channel_id='FILES' RETURNING '{}'::text",&[&f.team]).await?;
        }
        if deleted {
            query(
                &mut tx,
                "UPDATE messages SET deleted_at=now() WHERE id=$1 RETURNING '{}'::text",
                &[&message],
            )
            .await?;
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
        if shared {
            assert!(result?);
            // 既存参照のあるキーを、認証設定を外してから再確認しても消さない。
            sql(
                &f.state,
                "UPDATE slack_files SET status='pending',cleanup_started=true,upload_key=$2
                WHERE team_id=$1 RETURNING '{}'::text",
                &[&f.team, &key],
            )
            .await?;
            let mut offline = worker.clone();
            offline.config.slack.import_bot_token = None;
            offline.config.slack.token_encryption_key = None;
            assert!(worker::orphan_files_once(&offline, &f.team).await?);
            assert!(!worker::orphan_files_once(&offline, &f.team).await?);
            assert_eq!(f.file("F1").await["status"], "skipped");
            assert_eq!(
                sql(
                    &f.state,
                    "SELECT '{}'::text FROM attachments WHERE storage_key=$1",
                    &[&key]
                )
                .await?
                .len(),
                1
            );
        } else if !encrypt && !deleted && !remapped {
            assert!(result?);
            assert_eq!(f.file("F1").await["attachment"], attachment);
            let app = create_router(f.state.clone());
            for (user, expected) in [(&f.user, true), (&unrelated, false)] {
                let response = app
                    .clone()
                    .oneshot(
                        Request::builder()
                            .uri(format!(
                                "/api/search?type=files&q=F1.txt&user_id={user}&channel_id={}",
                                f.channel
                            ))
                            .header("X-Dev-User", &f.user)
                            .body(Body::empty())?,
                    )
                    .await?;
                assert_eq!(response.status(), StatusCode::OK);
                let body: Value =
                    serde_json::from_slice(&to_bytes(response.into_body(), usize::MAX).await?)?;
                assert_eq!(
                    body["items"]
                        .as_array()
                        .unwrap()
                        .iter()
                        .any(|row| row["id"] == attachment && row["user_id"] == *user),
                    expected,
                    "{body}"
                );
            }
        } else if !cleanup {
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
    tokio::time::timeout(
        std::time::Duration::from_secs(15),
        remap_during_download(database_url, &db, restricted.as_ref()),
    )
    .await??;
    // 切替前の取得待ち・登録前の PUT・共有キーを、同じ旧投稿で確認する。
    for (source, uploaded, shared) in [
        ("legacy", false, false),
        ("legacy", true, false),
        ("legacy", true, true),
        ("other-team", false, false),
        ("other-conversation", false, false),
        ("unknown", false, false),
        ("other-conversation", true, false),
        ("other-team", true, true),
    ] {
        let permitted = source == "legacy" && restricted.is_none();
        if uploaded && permitted {
            continue;
        }
        let files = MockServer::start().await;
        serve(&files, "OLD", b"hello").await;
        let storage = MockServer::start().await;
        Mock::given(method("HEAD"))
            .respond_with(ResponseTemplate::new(200))
            .mount(&storage)
            .await;
        let f = fixture_with_db(
            &files,
            |c| {
                c.database_url = database_url.to_owned();
                c.s3.endpoint = storage.uri();
                c.s3.force_path_style = true;
            },
            Some(&db),
        )
        .await?;
        let message = f
            .add(Row {
                file: "OLD",
                job: "",
                content: "old",
                in_content: false,
                size: 5,
            })
            .await?;
        if source != "legacy" {
            let team = if source == "other-team" {
                format!("{}x", f.team)
            } else {
                f.team.clone()
            };
            let conversation = if source == "other-conversation" {
                "OTHER"
            } else {
                "FILES"
            };
            sql(&f.state,"INSERT INTO slack_channels(team_id,slack_channel_id,channel_id) VALUES($1,$2,$3) ON CONFLICT DO NOTHING RETURNING '{}'::text",&[&team,conversation,&f.channel]).await?;
            sql(&f.state,"UPDATE messages SET import_version=1,import_team_id=$2,import_channel_id=$3 WHERE id=$1 RETURNING '{}'::text",&[&message,&team,conversation]).await?;
            if source == "unknown" {
                sql(&f.state,"UPDATE slack_files SET slack_channel_id=NULL WHERE message_id=$1 RETURNING '{}'::text",&[&message]).await?;
            }
        }
        let id = backend::slack::attachment_id(&f.team, &format!("OLD:{message}"));
        let key = format!("attachments/{}/{id}", f.channel);
        let path = format!("/{}/{key}", f.state.config.s3.bucket);
        let mut worker = f.state.clone();
        if let Some(db) = &restricted {
            worker.db = db.clone();
        }
        if uploaded {
            sql(&f.state,"UPDATE slack_files SET upload_key=$2,upload_scope=$3,status='skipped',attempts=99 WHERE message_id=$1 RETURNING '{}'::text",&[&message,&key,&backend::slack::local::storage_scope(&worker.config.s3)]).await?;
        }
        if shared {
            sql(&f.state,"INSERT INTO attachments(id,message_id,uploader_id,channel_id,file_name,file_size,content_type,storage_key)
               VALUES($1,$2,$3,$4,'shared.txt',5,'text/plain',$5) RETURNING '{}'::text",
               &[&uuid::Uuid::new_v4().to_string(),&message,&f.user,&f.channel,&key]).await?;
        }
        Mock::given(method("PUT"))
            .and(wiremock::matchers::path(&path))
            .respond_with(ResponseTemplate::new(200))
            .expect(if permitted { 1 } else { 0 })
            .mount(&storage)
            .await;
        Mock::given(method("DELETE"))
            .and(wiremock::matchers::path(&path))
            .respond_with(ResponseTemplate::new(204))
            .expect(if uploaded && !shared { 1 } else { 0 })
            .mount(&storage)
            .await;
        assert!(worker::orphan_files_once(&worker, &f.team).await?);
        assert!(!worker::orphan_files_once(&worker, &f.team).await?);
        assert_eq!(
            files.received_requests().await.unwrap().len(),
            usize::from(permitted)
        );
        assert_eq!(
            f.file("OLD").await["status"],
            if !permitted { "skipped" } else { "done" }
        );
        storage.verify().await;
    }
    for encrypted in [false, true] {
        let files = MockServer::start().await;
        serve(&files, "F3", b"hello").await;
        let storage = MockServer::start().await;
        Mock::given(method("HEAD"))
            .respond_with(ResponseTemplate::new(200))
            .mount(&storage)
            .await;
        let f = fixture_with_db(
            &files,
            |c| {
                c.database_url = database_url.to_owned();
                c.s3.endpoint = storage.uri();
                c.s3.force_path_style = true;
            },
            Some(&db),
        )
        .await?;
        let message = f
            .add(Row {
                file: "F3",
                job: "",
                content: "body",
                in_content: false,
                size: 5,
            })
            .await?;
        sql(
            &f.state,
            "UPDATE messages SET deleted_at=now() WHERE id=$1 RETURNING '{}'::text",
            &[&message],
        )
        .await?;
        if encrypted {
            sql(&f.state,"UPDATE channels SET is_private=true,encrypted=true WHERE id=$1 RETURNING '{}'::text",&[&f.channel]).await?;
        }
        let mut worker = f.state.clone();
        if let Some(db) = &restricted {
            worker.db = db.clone();
        }
        worker::orphan_files_once(&worker, &f.team).await?;
        if !encrypted {
            assert_eq!(f.file("F3").await["status"], "skipped");
        }
        assert!(
            storage
                .received_requests()
                .await
                .unwrap()
                .iter()
                .all(|r| r.method == "HEAD")
        );
        assert!(files.received_requests().await.unwrap().is_empty());
    }
    use UploadChange::*;
    for (job, change) in [
        (false, Encrypt),
        (true, Encrypt),
        (false, Delete),
        (true, Delete),
        (false, RestoreMapping),
        (false, LatePut),
        (false, MissedRegistration),
    ] {
        let constraint = format!("simulate_registration_{}", uuid::Uuid::new_v4().simple());
        let result = tokio::time::timeout(
            std::time::Duration::from_secs(45),
            lost_put_response(database_url, job, change, &constraint),
        )
        .await;
        if change == MissedRegistration {
            let (db, driver) = tokio_postgres::connect(database_url, tokio_postgres::NoTls).await?;
            tokio::spawn(driver);
            db.batch_execute(&format!(
                "ALTER TABLE slack_files DROP CONSTRAINT IF EXISTS {constraint}"
            ))
            .await?;
        }
        result??;
    }
    Ok(())
}

#[derive(Clone, Copy, PartialEq)]
enum UploadChange {
    Encrypt,
    Delete,
    RestoreMapping,
    LatePut,
    MissedRegistration,
}

// 本体の受信後に接続を切り、DELETE の応答だけを別接続の検査が終わるまで止める。
async fn lost_put_response(
    database_url: &str,
    job: bool,
    change: UploadChange,
    constraint: &str,
) -> anyhow::Result<()> {
    let missed = change == UploadChange::MissedRegistration;
    let late = change == UploadChange::LatePut || missed;
    let restore = change == UploadChange::RestoreMapping;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::sync::mpsc;
    let files = MockServer::start().await;
    serve(&files, "F2", b"hello").await;
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
    let endpoint = format!("http://{}", listener.local_addr()?);
    let (send, mut events) = mpsc::channel(8);
    let (resume, mut gate) = mpsc::channel(2);
    let server = tokio::spawn(async move {
        let mut stored = false;
        let mut deletes = 0;
        while deletes
            < if late {
                1
            } else if restore {
                3
            } else {
                2
            }
        {
            let (mut socket, _) = listener.accept().await?;
            let mut request = Vec::new();
            let mut buf = [0; 2048];
            loop {
                let n = socket.read(&mut buf).await?;
                anyhow::ensure!(n > 0);
                request.extend_from_slice(&buf[..n]);
                if request.windows(4).any(|w| w == b"\r\n\r\n")
                    && (!request.starts_with(b"PUT ") || request.windows(5).any(|w| w == b"hello"))
                {
                    break;
                }
            }
            let path = String::from_utf8_lossy(&request)
                .split_whitespace()
                .nth(1)
                .unwrap()
                .split('?')
                .next()
                .unwrap()
                .to_owned();
            if request.starts_with(b"PUT ") {
                anyhow::ensure!(deletes == 0);
                if !stored {
                    send.send(("put", path)).await?;
                    gate.recv().await.unwrap();
                }
                stored = true;
                if late {
                    socket
                        .write_all(
                            b"HTTP/1.1 200 OK\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
                        )
                        .await?;
                }
                continue;
            }
            if request.starts_with(b"DELETE ") {
                if deletes == 0 {
                    anyhow::ensure!(stored);
                    send.send(("delete", path)).await?;
                    gate.recv().await.unwrap();
                }
                deletes += 1;
                if restore && deletes <= 2 {
                    socket.write_all(b"HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\nConnection: close\r\n\r\n").await?;
                    continue;
                }
                stored = false;
            } else {
                anyhow::ensure!(request.starts_with(b"HEAD "));
            }
            socket
                .write_all(b"HTTP/1.1 204 No Content\r\nConnection: close\r\n\r\n")
                .await?;
        }
        anyhow::ensure!(!stored);
        Ok::<_, anyhow::Error>(())
    });
    let f = fixture(&files, |c| {
        c.database_url = database_url.to_owned();
        c.s3.endpoint = endpoint.clone();
        c.s3.force_path_style = true;
    })
    .await?;
    let mut worker = f.state.clone();
    if let Ok(url) = std::env::var("SLACK_WORKER_TEST_DATABASE_URL") {
        worker.db = init_db(&url).await?;
        citadel_core::import::use_restricted_role();
    }
    let job_id = if job {
        uuid::Uuid::new_v4().to_string()
    } else {
        String::new()
    };
    if job {
        sql(&f.state,"INSERT INTO slack_import_jobs(id,created_by,status,file_name,file_size,storage_key,team_id) VALUES($1,$2,'fetching_files','test.zip',1,'test',$3) RETURNING '{}'::text",&[&job_id,&f.user,&f.team]).await?;
    }
    let message = f
        .add(Row {
            file: "F2",
            job: &job_id,
            content: if restore { "" } else { "body" },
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
    let id = backend::slack::attachment_id(&f.team, &format!("F2:{message}"));
    let key = format!("attachments/{}/{id}", f.channel);
    let path = format!("/{}/{key}", f.state.config.s3.bucket);
    let mut offline = worker.clone();
    offline.config.slack.import_bot_token = None;
    offline.config.slack.token_encryption_key = None;
    let run = || {
        let worker = worker.clone();
        let team = f.team.clone();
        let job_id = job_id.clone();
        tokio::spawn(async move {
            if job {
                worker::run_job_once(&worker, &job_id).await
            } else {
                worker::orphan_files_once(&worker, &team).await
            }
        })
    };
    if restore {
        // 次の PUT が通常の取得の最終試行になる。
        sql(
            &f.state,
            "UPDATE slack_files SET attempts=2 WHERE team_id=$1 RETURNING '{}'::text",
            &[&f.team],
        )
        .await?;
    }
    let mut task = run();
    assert_eq!(events.recv().await, Some(("put", path.clone())));
    let scope = backend::slack::local::storage_scope(&worker.config.s3);
    assert_eq!(sql(&f.state,"SELECT '{}'::text FROM slack_files WHERE message_id=$1 AND upload_key=$2 AND upload_scope=$3",&[&message,&key,&scope]).await?.len(),1);
    let mut elsewhere = offline.clone();
    elsewhere.config.s3.bucket.push_str("-other");
    if change == UploadChange::Delete {
        sql(
            &f.state,
            "UPDATE messages SET deleted_at=now() WHERE id=$1 RETURNING '{}'::text",
            &[&message],
        )
        .await?;
    } else if !restore {
        sql(
            &f.state,
            "UPDATE channels SET is_private=true,encrypted=true WHERE id=$1 RETURNING '{}'::text",
            &[&f.channel],
        )
        .await?;
    }
    if late {
        // 別リースが先に未参照キーを削除し、確定した直後に PUT を完了させる。
        sql(&f.state,"UPDATE slack_files SET status='skipped',lease_token=NULL,lease_until=NULL,cleanup_started=true
            WHERE team_id=$1 AND upload_key=$2 RETURNING '{}'::text",&[&f.team,&key]).await?;
        // 隔離 DB で再登録の UPDATE だけを失敗させる。
        let (db, driver) = tokio_postgres::connect(database_url, tokio_postgres::NoTls).await?;
        tokio::spawn(driver);
        if missed {
            let fixture = uuid::Uuid::parse_str(&message)?;
            db.batch_execute(&format!("ALTER TABLE slack_files ADD CONSTRAINT {constraint} CHECK (message_id<>'{fixture}' OR NOT (cleanup_started AND status='pending')) NOT VALID")).await?;
        }
        resume.send(()).await?;
        let outcome = task.await;
        if missed {
            db.batch_execute(&format!(
                "ALTER TABLE slack_files DROP CONSTRAINT {constraint}"
            ))
            .await?;
        }
        outcome??;
        if missed {
            assert_eq!(f.file("F2").await["status"], "skipped");
            sql(&f.state,"UPDATE slack_files SET updated_at=now()-interval '2 hours' WHERE team_id=$1 RETURNING '{}'::text",&[&f.team]).await?;
            worker::cleanup(&offline).await?;
        }
        assert_eq!(f.file("F2").await["status"], "pending");
        let state = if missed {
            offline.clone()
        } else {
            worker.clone()
        };
        let team = f.team.clone();
        let cleanup = tokio::spawn(async move { worker::orphan_files_once(&state, &team).await });
        assert_eq!(
            tokio::time::timeout(std::time::Duration::from_secs(5), events.recv()).await?,
            Some(("delete", path))
        );
        assert!(!worker::orphan_files_once(&offline, &f.team).await?);
        resume.send(()).await?;
        assert!(cleanup.await??);
        server.await??;
        assert_eq!(f.file("F2").await["status"], "skipped");
        assert!(!run().await??);
        return Ok(());
    }
    resume.send(()).await?;
    if !job {
        assert!(task.await??);
        if restore {
            let failed = f.file("F2").await;
            assert_eq!(failed["status"], "failed");
            assert_eq!(failed["attempts"], 3);
            assert!(!run().await??);
            sql(
                &f.state,
                "DELETE FROM slack_channels WHERE team_id=$1 RETURNING '{}'::text",
                &[&f.team],
            )
            .await?;
        }
        f.expire_wait().await;
        task = run();
    }
    assert_eq!(events.recv().await, Some(("delete", path)));
    let row = f.file("F2").await;
    assert!(
        row["error"]
            .as_str()
            .unwrap()
            .contains("Failed to store Slack file")
    );
    if restore {
        assert!(!run().await??);
        resume.send(()).await?;
        assert!(task.await?.is_err());
        sql(&f.state,"INSERT INTO slack_channels(team_id,slack_channel_id,channel_id) VALUES($1,'FILES',$2) RETURNING '{}'::text",&[&f.team,&f.channel]).await?;
        f.add(Row {
            file: "ordinary",
            job: "",
            content: "body",
            in_content: false,
            size: 5,
        })
        .await?;
        for retry in 1..=2 {
            let pending = f.file("F2").await;
            assert_eq!(pending["status"], "pending");
            assert_eq!(pending["waiting"], true);
            assert!(!worker::orphan_files_once(&offline, &f.team).await?);
            f.expire_wait().await;
            assert!(!worker::orphan_files_once(&elsewhere, &f.team).await?);
            let result = worker::orphan_files_once(&offline, &f.team).await;
            if retry == 1 {
                assert!(result.is_err());
            } else {
                assert!(result?);
            }
        }
        let finished = f.file("F2").await;
        assert_eq!(finished["status"], "skipped");
        assert_eq!(finished["error"], "Upload retired");
        assert!(finished["attachment"].is_null());
        let body = sql(
            &f.state,
            "SELECT json_build_object('content',content)::text FROM messages WHERE id=$1",
            &[&message],
        )
        .await?;
        assert_eq!(body[0]["content"], "");
        assert!(!worker::orphan_files_once(&offline, &f.team).await?);
        assert_eq!(f.file("ordinary").await["attempts"], 0);
        assert_eq!(files.received_requests().await.unwrap().len(), 1);
        server.await??;
        return Ok(());
    }
    // 外部応答待ちでも同じ投稿・チャンネル・ジョブ・取得行を更新できる。
    let mut db = f.state.db.clone();
    let mut tx = db.transaction().await?;
    query(
        &mut tx,
        "SELECT json_build_object('timeout',set_config('lock_timeout','1s',true))::text",
        &[],
    )
    .await?;
    for (statement, param) in [
        (
            "UPDATE channels SET topic=topic WHERE id=$1 RETURNING '{}'::text",
            &f.channel,
        ),
        (
            "UPDATE messages SET revision=revision WHERE id=$1 RETURNING '{}'::text",
            &message,
        ),
        (
            "UPDATE slack_import_jobs SET updated_at=now() WHERE id=$1 RETURNING '{}'::text",
            &job_id,
        ),
        (
            "UPDATE slack_files SET lease_token='new-owner',lease_until=now()+interval '1 minute' WHERE team_id=$1 AND cleanup_started RETURNING '{}'::text",
            &f.team,
        ),
    ] {
        if !param.is_empty() {
            assert_eq!(query(&mut tx, statement, &[param]).await?.len(), 1);
        }
    }
    tx.commit().await?;
    let mut tx = db.transaction().await?;
    let err = toasty::sql::statement(
        "INSERT INTO attachments(id,message_id,uploader_id,channel_id,file_name,file_size,content_type,storage_key)
         VALUES($1,$2,$3,$4,'encrypted.bin',5,'application/octet-stream',$5)",
    ).bind(id.as_str()).bind(message.as_str()).bind(f.user.as_str()).bind(f.channel.as_str()).bind(key.as_str())
      .exec(&mut tx).await.unwrap_err();
    tx.rollback().await?;
    assert!(
        format!("{err:?}").contains("Slack upload key retired"),
        "{err:?}"
    );
    resume.send(()).await?;
    assert!(task.await??);
    assert_eq!(f.file("F2").await["status"], "pending");
    f.expire_wait().await;
    assert!(worker::orphan_files_once(&worker, &f.team).await?);
    assert_eq!(f.file("F2").await["status"], "skipped");
    assert!(!worker::orphan_files_once(&worker, &f.team).await?);
    server.await??;
    Ok(())
}

// 専用ロールの切り替えはプロセス全体に作用する。複数試験の実行時も子プロセスだけで切り替える。
pub(super) fn isolated(name: &str, ignored: bool) -> anyhow::Result<bool> {
    if std::env::var_os("SLACK_WORKER_TEST_DATABASE_URL").is_none()
        || std::env::var("SLACK_ISOLATED_CASE").as_deref() == Ok(name)
    {
        return Ok(false);
    }
    let mut cmd = std::process::Command::new(std::env::current_exe()?);
    cmd.env("SLACK_ISOLATED_CASE", name).args(["--exact", name]);
    if ignored {
        cmd.arg("--ignored");
    }
    anyhow::ensure!(cmd.status()?.success(), "restricted test failed: {name}");
    Ok(true)
}

use crate::slack_domain::worker;
