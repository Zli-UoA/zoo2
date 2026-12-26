use super::*;

#[tokio::test(start_paused = true)]
async fn overload_does_not_queue_and_timeout_releases_capacity() {
    let capacity = tokio::sync::Semaphore::new(1);
    let start = tokio::time::Instant::now();
    let held = capacity.acquire().await.unwrap();
    assert_eq!(
        run_bounded(&capacity, std::future::pending())
            .await
            .unwrap_err(),
        StatusCode::SERVICE_UNAVAILABLE
    );
    assert_eq!(start.elapsed(), Duration::ZERO);
    drop(held);
    assert_eq!(
        run_bounded(&capacity, std::future::pending())
            .await
            .unwrap_err(),
        StatusCode::GATEWAY_TIMEOUT
    );
    assert_eq!(start.elapsed(), Duration::from_secs(21));
    assert_eq!(capacity.available_permits(), 1);
    assert!(
        run_bounded(&capacity, async { Ok(StatusCode::OK.into_response()) })
            .await
            .is_ok()
    );
    assert_eq!(capacity.available_permits(), 1);
}

#[tokio::test]
async fn permanent_document_errors_are_not_retried() {
    for status in [StatusCode::OK, StatusCode::BAD_REQUEST] {
        let attempts = std::cell::Cell::new(0);
        let result = transport::retry_json_request(|| async {
            attempts.set(attempts.get() + 1);
            let upstream = axum::http::Response::builder()
                .status(status)
                .header(REJECTED, "1")
                .body(vec![0u8; 512 * 1024 + 1])
                .unwrap();
            let response = document(upstream.into())
                .await
                .map_err(super::domain_error)?;
            assert!(!response.headers().contains_key(REJECTED));
            assert_eq!(
                response.status(),
                if status.is_success() {
                    StatusCode::PAYLOAD_TOO_LARGE
                } else {
                    status
                }
            );
            Ok(response.map(|_| Vec::<u8>::new()).into())
        })
        .await;
        assert!(matches!(
            result,
            Err(citadel_federation::Error::BadGateway(_))
        ));
        assert_eq!(attempts.get(), 1);
    }
}

#[tokio::test]
#[ignore = "requires migrated PostgreSQL"]
async fn socket_returns_only_public_key_and_refuses_private_destinations() -> anyhow::Result<()> {
    // CLIENT is process-wide. Isolate dedicated mode from inline tests.
    if std::env::var_os("ZOO_TEST_BRIDGE_CHILD").is_none() {
        let status = std::process::Command::new(std::env::current_exe()?)
            .args([
                "--ignored",
                "--exact",
                std::thread::current().name().unwrap(),
            ])
            .env("ZOO_TEST_BRIDGE_CHILD", "1")
            .env("ACTIVITYPUB_BASE_URL", "https://zoo.example.com")
            .status()?;
        assert!(status.success());
        return Ok(());
    }
    let mut db = crate::db::init_db(&crate::config::database_url_from_env()).await?;
    let user = uuid::Uuid::new_v4().to_string();
    crate::auth::test_actor(&mut db, &user).await?;
    let path = std::path::PathBuf::from(format!("/tmp/zoo-{user}.sock"));
    let client = client(path.clone())?;
    let origin = reqwest::Url::parse("http://localhost/")?;
    let endpoint = origin.join("federation")?;
    let rpc = |client, command| send(client, endpoint.clone(), command);
    assert!(
        rpc(&client, Command::PublicKey(user.clone()))
            .await
            .is_err()
    );
    let listener = tokio::net::UnixListener::bind(&path)?;
    CLIENT.set((client.clone(), origin)).unwrap();
    let mut config = crate::config::Config::from_env();
    config.dev_auth_enabled = true;
    let api = crate::routes::create_router(crate::state::AppState::new(db.clone(), config));
    let actor = format!("https://peer.example/users/{user}");
    let note = format!("{actor}/note");
    toasty::sql::statement("INSERT INTO apub_actors(id,inbox,followers_url,user_name,display_name,key_id,public_key) VALUES($1,$2,$3,'peer','Peer',$4,'test')").bind(actor.as_str()).bind(format!("{actor}/inbox")).bind(format!("{actor}/followers")).bind(format!("{actor}#key")).exec(&mut db).await?;
    toasty::sql::statement("INSERT INTO apub_remote_posts(id,actor_id,content,visibility,published,updated_at,origin_verified) VALUES($1,$2,'test','public',now(),now(),true)").bind(note.as_str()).bind(actor.as_str()).exec(&mut db).await?;
    toasty::sql::statement(
            "INSERT INTO apub_emoji_images(id,url) VALUES($1,'https://127.0.0.1/' || $1),($2,'https://127.0.0.1/' || $2)",
        )
        .bind(user.as_str())
        .bind(format!("{user}-busy"))
        .exec(&mut db)
        .await?;
    let request = async |path: &str, body: Option<Value>| {
        use tower::ServiceExt;
        let req = axum::http::Request::builder()
            .method(if body.is_some() { "POST" } else { "GET" })
            .uri(path)
            .header("x-dev-user", &user)
            .header("content-type", "application/json")
            .body(axum::body::Body::from(body.unwrap_or_default().to_string()))
            .unwrap();
        api.clone().oneshot(req).await.unwrap().status()
    };
    toasty::sql::statement("INSERT INTO apub_follows(user_id,actor_id,direction,accepted,activity_id) VALUES($1,$2,'incoming',true,$3)")
            .bind(user.as_str()).bind(actor.as_str()).bind(format!("{actor}/follow")).exec(&mut db).await?;
    let occupied = FETCHES.acquire_many(24).await?;
    let worker = router(db.clone());
    let task = tokio::spawn(async move { axum::serve(listener, worker).await });
    let key: Value = rpc(&client, Command::PublicKey(user.clone()))
        .await?
        .json()
        .await?;
    assert_eq!(key.as_object().unwrap().len(), 1);
    assert!(string(&key, "public_key")?.contains("BEGIN PUBLIC KEY"));
    let url = "https://127.0.0.1/private".to_owned();
    let search = "/api/activitypub/search?q=https%3A%2F%2F127.0.0.1%2Fuser";
    let image = format!("/api/activitypub/emoji-images/{user}");
    // Negative image results are cached by ID.
    for path in [search, &format!("{image}-busy")] {
        assert_eq!(request(path, None).await, StatusCode::BAD_GATEWAY, "{path}");
    }
    // Four public Actor lookups are still generating keys for other users.
    let reads = READ_KEYS.acquire_many(4).await?;
    let profile = format!("/api/activitypub/users/{user}");
    assert_eq!(request(&profile, None).await, StatusCode::BAD_GATEWAY);
    assert_eq!(
        request(
            "/api/home",
            Some(json!({"content":"test","visibility":"public","apub":true}))
        )
        .await,
        StatusCode::CREATED
    );
    assert_eq!(
        request("/api/activitypub/reactions", Some(json!({"post_id":note}))).await,
        StatusCode::OK
    );
    // The integration suite also consumes the global queue. Remove only this fixture's deliveries.
    let mut tx = db.transaction().await?;
    let queued = query(
        &mut tx,
        "DELETE FROM apub_deliveries WHERE user_id=$1 RETURNING payload",
        &[&user],
    )
    .await?;
    assert_eq!(queued.len(), 2);
    for kind in ["Create", "Like"] {
        assert!(queued.iter().any(|item| item["type"] == kind));
    }
    tx.commit().await?;
    drop(reads);
    assert_eq!(request(&profile, None).await, StatusCode::OK);
    drop(occupied);
    for path in [search, image.as_str()] {
        assert_eq!(request(path, None).await, StatusCode::BAD_REQUEST, "{path}");
    }
    for command in [
        Command::Get {
            user: Some(user.clone()),
            url: url.clone(),
        },
        Command::Image {
            misskey_local: false,
            url: url.clone(),
            media: true,
        },
        Command::Image {
            misskey_local: false,
            url: url.clone(),
            media: false,
        },
    ] {
        assert!(matches!(
            rpc(&client, command).await,
            Err(AppError::BadRequest(_))
        ));
    }
    assert_eq!(
        rpc(
            &client,
            Command::Counts {
                id: url.clone(),
                author: url
            }
        )
        .await?
        .status(),
        StatusCode::BAD_GATEWAY
    );
    task.abort();
    std::fs::remove_file(path)?;
    Ok(())
}
