use super::*;
use std::sync::{
    Arc,
    atomic::{AtomicUsize, Ordering},
};
use wiremock::{
    Mock, MockServer, ResponseTemplate,
    matchers::{method, path},
};

#[tokio::test]
#[ignore = "requires migrated PostgreSQL and ACTIVITYPUB_BASE_URL"]
async fn durable_signed_delivery_retries_and_preserves_order() -> anyhow::Result<()> {
    let config = crate::config::Config::from_env();
    let mut db = crate::db::init_db(&config.database_url).await?;
    let state = AppState::new(db.clone(), config);
    let user = uuid::Uuid::new_v4().to_string();
    let remote = format!("https://remote.example/users/{}", uuid::Uuid::new_v4());
    crate::core_fixtures::user(&mut db, &user, &user).await?;
    let key = keys(&state, &user).await?;
    let local = actor_id(&user)?;
    toasty::sql::statement("INSERT INTO apub_actors(id,inbox,followers_url,user_name,display_name,key_id,public_key) VALUES($1,$1,$1,'remote','Remote',$1,$2)").bind(remote.as_str()).bind(string(&key,"public_key")?).exec(&mut db).await?;
    check_stop_while_claims_are_blocked(&state, &user, &remote).await?;
    let mut tx = db.transaction().await?;
    for i in 0..2 {
        queue(&mut tx,&user,&remote,&json!({"id":format!("{local}/activities/{i}"),"type":"Follow","actor":local,"object":remote})).await?;
    }
    tx.commit().await?;
    let server = MockServer::start().await;
    let attempts = Arc::new(AtomicUsize::new(0));
    let counter = attempts.clone();
    let actor = json!({"key_id":format!("{local}#main-key"),"public_key":key["public_key"]});
    Mock::given(method("POST"))
        .and(path("/inbox"))
        .respond_with(move |request: &wiremock::Request| {
            if transport::verify_headers(&request.headers, "/inbox", &request.body, &actor).is_err()
            {
                return ResponseTemplate::new(401);
            }
            ResponseTemplate::new(if counter.fetch_add(1, Ordering::SeqCst) == 0 {
                503
            } else {
                202
            })
        })
        .expect(2)
        .mount(&server)
        .await;
    let client = reqwest::Client::new();
    let url = reqwest::Url::parse(&format!("{}/inbox", server.uri()))?;
    let first = claim_delivery(&context(&state), None).await?.unwrap();
    assert_eq!(first["attempts"], 1);
    assert!(
        claim_delivery(&context(&state), None).await?.is_none(),
        "A leased predecessor must prevent concurrent delivery to this recipient"
    );
    let payload: Value = serde_json::from_str(string(&first, "payload")?)?;
    let response = transport::request_with_client(
        &context(&state),
        Some(&user),
        reqwest::Method::POST,
        &url,
        Some(&payload),
        &client,
    )
    .await;
    assert_eq!(response.as_ref().unwrap().status(), 503);
    complete_delivery(&context(&state), &first, response).await?;
    assert!(
        claim_delivery(&context(&state), None).await?.is_none(),
        "Backoff must also hold subsequent activities"
    );
    toasty::sql::statement("UPDATE apub_deliveries SET next_attempt_at=now() WHERE id=$1")
        .bind(string(&first, "id")?)
        .exec(&mut db)
        .await?;
    let expired = claim_delivery(&context(&state), None).await?.unwrap();
    assert_eq!(expired["id"], first["id"]);
    assert_eq!(expired["attempts"], 2);
    assert!(claim_delivery(&context(&state), None).await?.is_none());
    // The worker vanished without recording any result. Only lease expiry permits reclaim.
    toasty::sql::statement(
        "UPDATE apub_deliveries SET lease_until=now()-interval '1 second' WHERE id=$1",
    )
    .bind(string(&expired, "id")?)
    .exec(&mut db)
    .await?;
    let (stop, rx) = tokio::sync::watch::channel(false);
    run_queue("delivery", rx, || async {
        let retry = claim_delivery(&context(&state), None).await?.unwrap();
        assert_eq!(retry["id"], first["id"]);
        assert_eq!(retry["attempts"], 3);
        complete_delivery(
            &context(&state),
            &expired,
            Err(citadel_federation::Error::Forbidden("late".into())),
        )
        .await?;
        let mut read_db = db.clone();
        let mut tx = read_db.transaction().await?;
        let current = one(
            &mut tx,
            "SELECT row_to_json(d)::text FROM apub_deliveries d WHERE id=$1",
            &[string(&retry, "id").map_err(domain_error)?],
        )
        .await
        .map_err(domain_error)?;
        assert_eq!(current["failed"], false);
        assert_eq!(current["last_status"], 503);
        assert_eq!(current["lease_until"], retry["lease_until"]);
        tx.commit().await?;
        // A stop after claim must allow the request and ACK, but no next claim.
        stop.send_replace(true);
        tokio::task::yield_now().await;
        let response = transport::request_with_client(
            &context(&state),
            Some(&user),
            reqwest::Method::POST,
            &url,
            Some(&payload),
            &client,
        )
        .await;
        assert_eq!(response.as_ref().unwrap().status(), 202);
        complete_delivery(&context(&state), &retry, response).await?;
        Ok(true)
    })
    .await;
    let next = claim_delivery(&context(&state), None).await?.unwrap();
    assert_ne!(next["id"], first["id"]);
    let mut tx = db.transaction().await?;
    let saved = one(
        &mut tx,
        "SELECT row_to_json(d)::text FROM apub_deliveries d WHERE id=$1",
        &[string(&first, "id")?],
    )
    .await?;
    drop(tx);
    assert!(!saved["delivered_at"].is_null());
    assert_eq!(saved["failed"], false);

    // An old writer appends while another transaction removes the leased head.
    // The append sees the old head. The removal must publish the successor at commit.
    let mut enqueue_db = db.clone();
    let mut removal = db.transaction().await?;
    toasty::sql::statement("DELETE FROM apub_deliveries WHERE id=$1")
        .bind(string(&next, "id")?)
        .exec(&mut removal)
        .await?;
    let mut enqueue = enqueue_db.transaction().await?;
    let activity = json!({"id":format!("{local}/activities/after-removal"),"type":"Follow","actor":local,"object":remote});
    queue(&mut enqueue, &user, &remote, &activity).await?;
    enqueue.commit().await?;
    assert!(claim_delivery(&context(&state), None).await?.is_none());
    removal.commit().await?;
    let successor = claim_delivery(&context(&state), None).await?.unwrap();
    assert_eq!(
        serde_json::from_str::<Value>(string(&successor, "payload")?)?,
        activity
    );

    // Old writers can enqueue to overlapping recipients in opposite orders.
    let other_remote = format!("{remote}-second");
    toasty::sql::statement("INSERT INTO apub_actors(id,inbox,followers_url,user_name,display_name,key_id,public_key) VALUES($1,$1,$1,'remote','Remote',$1,$2)")
        .bind(other_remote.as_str()).bind(string(&key,"public_key")?).exec(&mut db).await?;
    let mut reversed_db = db.clone();
    let mut forward = db.transaction().await?;
    let mut reversed = reversed_db.transaction().await?;
    queue(&mut forward, &user, &remote, &activity).await?;
    queue(&mut reversed, &user, &other_remote, &activity).await?;
    queue(&mut forward, &user, &other_remote, &activity).await?;
    queue(&mut reversed, &user, &remote, &activity).await?;
    tokio::time::timeout(Duration::from_secs(5), async {
        tokio::try_join!(forward.commit(), reversed.commit())
    })
    .await??;
    let other = claim_delivery(&context(&state), None).await?.unwrap();
    assert_eq!(other["actor_id"], other_remote);
    assert!(claim_delivery(&context(&state), None).await?.is_none());

    crate::core_fixtures::remove_user(&mut db, &user).await?;
    toasty::sql::statement("DELETE FROM apub_actors WHERE id IN ($1,$2)")
        .bind(remote)
        .bind(other_remote)
        .exec(&mut db)
        .await?;
    assert_eq!(attempts.load(Ordering::SeqCst), 2);
    Ok(())
}
#[test]
#[ignore = "requires ACTIVITYPUB_BASE_URL"]
fn addressing_respects_each_visibility() -> anyhow::Result<()> {
    let mut p = json!({"id":"post","user_id":"alice","content":"<script>x</script>","visibility":"public","created_at":"2026-01-01T00:00:00Z","updated_at":null});
    let public = note_value(&p)?;
    assert_eq!(public["to"], json!([PUBLIC]));
    assert!(!public["content"].as_str().unwrap().contains("<script>"));
    p["visibility"] = json!("unlisted");
    let unlisted = note_value(&p)?;
    assert_eq!(unlisted["cc"], json!([PUBLIC]));
    assert_ne!(unlisted["to"], json!([PUBLIC]));
    p["visibility"] = json!("followers");
    let followers = note_value(&p)?;
    assert_eq!(followers["cc"], json!([]));
    assert_ne!(followers["to"], json!([PUBLIC]));
    p["visibility"] = json!("local");
    assert!(note_value(&p).is_err());
    Ok(())
}

#[test]
#[ignore = "requires ACTIVITYPUB_BASE_URL"]
fn protocol_wire_snapshot_matrix_preserves_addressing_identity_and_tombstones() -> anyhow::Result<()>
{
    let base = base_url()?;
    for visibility in ["public", "unlisted", "followers"] {
        let post = json!({"id":"protocol-post","user_id":"protocol-author","content":"<script>unsafe</script>\nA & B","created_at":"2026-01-01T00:00:00Z","updated_at":"2026-01-02T00:00:00Z","visibility":visibility});
        let note = note_value(&post)?;
        assert_eq!(note["type"], "Note");
        assert_eq!(
            note["attributedTo"],
            format!("{base}/api/activitypub/users/protocol-author")
        );
        assert!(!note["content"].as_str().unwrap().contains("<script>"));
        assert!(note["content"].as_str().unwrap().contains("<br>"));
        note["published"]
            .as_str()
            .unwrap()
            .parse::<jiff::Timestamp>()?;
        for kind in ["Create", "Update", "Delete"] {
            let payload = json!({"type":kind,"activity_id":"stable-activity","zoo_post":post});
            let activity = delivery_activity(&WORKER, &payload)?;
            assert_eq!(
                delivery_activity(&WORKER, &payload)?,
                activity,
                "retry changed activity identity"
            );
            assert_eq!(activity["@context"], CONTEXT);
            assert_eq!(activity["type"], kind);
            assert_eq!(
                activity["id"],
                format!("{base}/api/activitypub/activities/stable-activity")
            );
            assert_eq!(activity["actor"], note["attributedTo"]);
            assert_eq!(activity["to"], note["to"]);
            assert_eq!(activity["cc"], note["cc"]);
            assert_eq!(activity["object"]["id"], note["id"]);
            if kind == "Delete" {
                assert_eq!(activity["object"]["type"], "Tombstone");
                assert!(activity["object"].get("content").is_none());
            } else {
                assert_eq!(activity["object"], note);
            }
            if visibility == "followers" {
                assert!(!activity.to_string().contains(PUBLIC));
            }
        }
    }
    Ok(())
}

#[tokio::test]
#[ignore = "requires migrated PostgreSQL and ACTIVITYPUB_BASE_URL"]
async fn protocol_signed_interaction_wire_roundtrip() -> anyhow::Result<()> {
    let config = crate::config::Config::from_env();
    let mut db = crate::db::init_db(&config.database_url).await?;
    let state = AppState::new(db.clone(), config);
    let user = uuid::Uuid::new_v4().to_string();
    crate::core_fixtures::user(&mut db, &user, &user).await?;
    let key = keys(&state, &user).await?;
    let local = actor_id(&user)?;
    let remote = "https://peer.example/users/remote";
    let follow = json!({"id":"https://peer.example/follows/1","type":"Follow","actor":remote,"object":local});
    let like = json!({"@context":CONTEXT,"id":format!("{local}/likes/1"),"type":"Like","actor":local,"object":"https://peer.example/notes/1","to":[remote]});
    let mut activities = vec![
        json!({"@context":CONTEXT,"id":format!("{local}/accept/1"),"type":"Accept","actor":local,"object":follow,"to":[remote]}),
        json!({"@context":CONTEXT,"id":format!("{local}/reject/1"),"type":"Reject","actor":local,"object":follow,"to":[remote]}),
        like.clone(),
        json!({"@context":CONTEXT,"id":format!("{local}/undo/1"),"type":"Undo","actor":local,"object":like,"to":[remote]}),
    ];
    let custom = json!({"@context":[CONTEXT,{"Emoji":"http://joinmastodon.org/ns#Emoji","_misskey_reaction":"https://misskey-hub.net/ns#_misskey_reaction"}],"id":format!("{local}/custom-like/1"),"type":"Like","actor":local,"object":"https://peer.example/notes/1","content":":blobcat:","_misskey_reaction":":blobcat:","tag":[{"type":"Emoji","id":"https://peer.example/emojis/blobcat","name":":blobcat:","icon":{"type":"Image","url":"https://cdn.peer.example/blobcat.png"}}],"to":[remote]});
    activities.push(custom.clone());
    activities.push(json!({"@context":CONTEXT,"id":format!("{local}/custom-undo/1"),"type":"Undo","actor":local,"object":custom,"to":[remote]}));
    for (version, avatar) in [
        (
            "added",
            json!("https://avater.zliusercontent.com/avatars/current.png"),
        ),
        ("removed", Value::Null),
    ] {
        let account =
            json!({"user_name":"alice","display_name":"Alice","summary":"Bio","avatar_url":avatar});
        let object = actors::actor_value(&account, &key, &local);
        if version == "added" {
            assert_eq!(object["icon"]["url"], account["avatar_url"]);
        } else {
            assert!(object.get("icon").unwrap().is_null());
        }
        activities.push(json!({"@context":CONTEXT,"id":format!("{local}/profile/{version}"),"type":"Update","actor":local,"object":object,"to":[format!("{local}/followers")]}));
    }
    let server = MockServer::start().await;
    let verifier = json!({"key_id":format!("{local}#main-key"),"public_key":key["public_key"]});
    let expected = activities.clone();
    Mock::given(method("POST"))
        .and(path("/inbox"))
        .respond_with(move |request: &wiremock::Request| {
            assert_eq!(request.headers.get("content-type").unwrap(), CONTENT_TYPE);
            transport::verify_headers(&request.headers, "/inbox", &request.body, &verifier)
                .unwrap();
            let activity: Value = serde_json::from_slice(&request.body).unwrap();
            assert!(
                expected.contains(&activity),
                "wire activity differs from the durable original"
            );
            ResponseTemplate::new(202)
        })
        .expect(8)
        .mount(&server)
        .await;
    let url = reqwest::Url::parse(&format!("{}/inbox", server.uri()))?;
    for activity in activities {
        let response = transport::request_with_client(
            &context(&state),
            Some(&user),
            reqwest::Method::POST,
            &url,
            Some(&activity),
            &reqwest::Client::new(),
        )
        .await?;
        assert_eq!(response.status(), 202);
    }
    crate::core_fixtures::remove_user(&mut db, &user).await?;
    Ok(())
}

#[test]
fn misskey_tags_keep_shortcodes_and_reject_unsafe_or_invalid_image_metadata() {
    let tag = json!({"type":"Emoji","name":":blobcat:","id":"https://misskey.example/emojis/blobcat","icon":{"url":"https://cdn.example/blobcat.png"}});
    let parsed = emoji::tags(&json!([tag]));
    assert_eq!(parsed.len(), 1);
    assert_eq!(parsed[0]["image_id"].as_str().unwrap().len(), 64);
    let activity =
        json!({"type":"Like","_misskey_reaction":":blobcat:","content":":blobcat:","tag":[tag]});
    let (name, descriptor) = emoji::reaction(&activity).unwrap();
    assert_eq!(name, ":blobcat:");
    assert_eq!(descriptor.unwrap()["url"], tag["icon"]["url"]);
    assert_eq!(
        emoji::plain_content("<p>Hello <img src=\"https://cdn.example/x\" alt=\":blobcat:\"></p>"),
        "Hello :blobcat:\n"
    );
    for url in [
        "javascript:alert(1)",
        "data:image/svg+xml,evil",
        "https://user:password@example.com/image",
        "http://example.com/image",
    ] {
        let mut bad = tag.clone();
        bad["icon"]["url"] = json!(url);
        assert!(emoji::tags(&json!([bad])).is_empty());
    }
    let mut invalid = activity.clone();
    invalid["tag"] = json!([]);
    assert!(emoji::reaction(&invalid).is_err());
    assert_eq!(
        emoji::reaction(&json!({"type":"Like","content":"A favourite, not an emoji extension"}))
            .unwrap()
            .0,
        "❤️"
    );
    assert_eq!(
        emoji::reaction(&json!({"_misskey_reaction":"👍"}))
            .unwrap()
            .0,
        "👍"
    );
}

#[test]
fn qualified_emoji_reactions_keep_the_matching_tag() {
    let name = ":blobcat@emoji.example:";
    let qualified =
        json!({"type":"Emoji","name":name,"icon":[{"url":"https://cdn.example/qualified.png"}]});
    let bare =
        json!({"type":"Emoji","name":"blobcat","icon":{"url":"https://cdn.example/bare.png"}});
    let (reaction, descriptor) = emoji::reaction(&json!({
        "_misskey_reaction":name, "tag":[bare, qualified]
    }))
    .unwrap();
    assert_eq!(reaction, name);
    let descriptor = descriptor.unwrap();
    assert_eq!(descriptor["url"], "https://cdn.example/qualified.png");
    let image_id = descriptor["image_id"].as_str().unwrap();
    let key = emoji::channel_reaction_key(image_id, &reaction).unwrap();
    assert_eq!(emoji::channel_reaction_parts(&key), Some((image_id, name)));

    let (reaction, _) = emoji::reaction(&json!({
        "_misskey_reaction":":blobcat@.:", "tag":bare
    }))
    .unwrap();
    assert_eq!(reaction, ":blobcat:");
    assert!(
        emoji::reaction(&json!({
            "_misskey_reaction":name, "tag": [bare, {
                "type":"Emoji", "name":":blobcat:", "icon":{"url":"https://cdn.example/another.png"}
            }]
        }))
        .is_err()
    );
    assert_eq!(
        emoji::forwarded_reaction_name(&descriptor).as_deref(),
        Some(format!(":zoo_remote_{image_id}:").as_str())
    );
}

#[test]
fn public_announces_never_trust_third_party_identity_or_private_note_audiences() {
    let object = "https://peer.example/notes/original";
    let valid = json!({"id":object,"type":"Note","attributedTo":"https://peer.example/users/author","content":"Public original","to":[PUBLIC],"published":"2026-01-01T00:00:00Z","updated":"2026-01-02T00:00:00Z"});
    let (_, visibility, published, updated) =
        reposts::validate_public_note(&valid, object).unwrap();
    assert_eq!(visibility, "public");
    assert!(updated > published);
    let mut private = valid.clone();
    private["to"] = json!(["https://peer.example/users/author/followers"]);
    assert!(reposts::validate_public_note(&private, object).is_err());
    private["cc"] = json!([PUBLIC]);
    assert_eq!(
        reposts::validate_public_note(&private, object).unwrap().1,
        "unlisted"
    );
    let mut forged = valid.clone();
    forged["attributedTo"] = json!("https://impostor.example/actor");
    assert!(reposts::validate_public_note(&forged, object).is_err());
    assert!(reposts::validate_public_note(&valid, "https://peer.example/notes/different").is_err());
    let mut future = valid.clone();
    future["updated"] =
        json!((jiff::Timestamp::now() + jiff::SignedDuration::from_secs(600)).to_string());
    assert!(reposts::validate_public_note(&future, object).is_err());
}

#[tokio::test]
#[ignore = "requires migrated PostgreSQL and ACTIVITYPUB_BASE_URL"]
async fn actor_and_emoji_registration_requires_a_valid_inbox_signature() -> anyhow::Result<()> {
    let config = crate::config::Config::from_env();
    let mut db = crate::db::init_db(&config.database_url).await?;
    let state = AppState::new(db.clone(), config);
    let user = uuid::Uuid::new_v4().to_string();
    crate::core_fixtures::user(&mut db, &user, &user).await?;
    let key = local_keys(&state.db, &user).await?;
    let remote = format!("https://remote.example/users/{}", uuid::Uuid::new_v4());
    let emojis = emoji::tags(
        &json!([{"type":"Emoji","name":":test:","icon":{"url":format!("https://cdn.remote.example/{}.png",uuid::Uuid::new_v4())}}]),
    );
    let candidate = json!({"id":remote,"inbox":format!("{remote}/inbox"),"followers_url":format!("{remote}/followers"),"user_name":"remote","display_name":"Remote","key_id":format!("{remote}#main-key"),"public_key":key["public_key"],"emojis":emojis});
    let body = b"{}";
    let url = reqwest::Url::parse("https://zoo.example.com/inbox")?;
    let signed = transport::sign_headers(
        "POST",
        &url,
        Some(body),
        &remote,
        string(&key, "private_key")?,
    )?;
    let headers: axum::http::HeaderMap = signed
        .iter()
        .map(|(k, v)| {
            Ok((
                axum::http::HeaderName::from_bytes(k.as_bytes())?,
                axum::http::HeaderValue::from_str(v)?,
            ))
        })
        .collect::<Result<_, anyhow::Error>>()?;
    assert!(
        inbox::verify_and_store_actor(
            &context(&state),
            &headers,
            "/inbox",
            b"tampered",
            &candidate,
            true
        )
        .await
        .is_err()
    );
    let mut tx = db.transaction().await?;
    assert!(
        query(
            &mut tx,
            "SELECT '{}'::text FROM apub_actors WHERE id=$1",
            &[&remote]
        )
        .await?
        .is_empty()
    );
    assert!(
        query(
            &mut tx,
            "SELECT '{}'::text FROM apub_emoji_images WHERE id=$1",
            &[string(&emojis[0], "image_id")?]
        )
        .await?
        .is_empty()
    );
    drop(tx);
    inbox::verify_and_store_actor(&context(&state), &headers, "/inbox", body, &candidate, true)
        .await?;
    let mut tx = db.transaction().await?;
    assert_eq!(
        query(
            &mut tx,
            "SELECT '{}'::text FROM apub_actors WHERE id=$1",
            &[&remote]
        )
        .await?
        .len(),
        1
    );
    assert_eq!(
        query(
            &mut tx,
            "SELECT '{}'::text FROM apub_emoji_images WHERE id=$1",
            &[string(&emojis[0], "image_id")?]
        )
        .await?
        .len(),
        1
    );
    toasty::sql::statement(
        "UPDATE apub_emoji_images SET last_seen_at=now()-interval '31 days' WHERE id=$1",
    )
    .bind(string(&emojis[0], "image_id")?)
    .exec(&mut tx)
    .await?;
    // Viewing an authorized post renews its emoji instead of expiring a still-used URL.
    remember_display_emojis(&mut tx, &[json!({"emojis":emojis})]).await?;
    assert_eq!(query(&mut tx,"SELECT '{}'::text FROM apub_emoji_images WHERE id=$1 AND last_seen_at>now()-interval '1 day'",&[string(&emojis[0],"image_id")?]).await?.len(),1);
    toasty::sql::statement(
        "UPDATE apub_emoji_images SET last_seen_at=now()-interval '31 days' WHERE id=$1",
    )
    .bind(string(&emojis[0], "image_id")?)
    .exec(&mut tx)
    .await?;
    emoji::remember(&mut tx, &[]).await?;
    assert!(
        query(
            &mut tx,
            "SELECT '{}'::text FROM apub_emoji_images WHERE id=$1",
            &[string(&emojis[0], "image_id")?]
        )
        .await?
        .is_empty()
    );
    tx.commit().await?;
    crate::core_fixtures::remove_user(&mut db, &user).await?;
    Ok(())
}

#[test]
fn mfm_note_source_is_explicit_bounded_and_html_stays_plain() {
    let mfm = "**bold** $[ruby 漢字 かんじ] :blobcat:";
    let mut note = json!({"content":"<p><strong>bold</strong></p>","source":{"mediaType":"text/x.misskeymarkdown","content":mfm},"_misskey_content":"legacy"});
    assert_eq!(emoji::note_content(&note).unwrap(), mfm);
    note["source"]["mediaType"] = json!("text/html");
    assert_eq!(emoji::note_content(&note).unwrap(), "legacy");
    note.as_object_mut().unwrap().remove("_misskey_content");
    assert_eq!(emoji::note_content(&note).unwrap(), "bold\n");
    note["source"] = json!({"mediaType":"text/x.misskeymarkdown","content":"x".repeat(128*1024+1)});
    assert!(emoji::note_content(&note).is_err());
    note["source"] = Value::Null;
    note["content"] = json!("x".repeat(128 * 1024 + 1));
    assert!(emoji::note_content(&note).is_err());
}

#[test]
fn note_media_accepts_only_bounded_https_raster_images() {
    let attachments = json!([
        {"type":"Document","mediaType":"image/png","url":"https://remote.example/photo.png","name":"景色"},
        {"type":"Document","mediaType":"image/svg+xml","url":"https://remote.example/unsafe.svg"},
        {"type":"Document","mediaType":"image/jpeg","url":"javascript:alert(1)"}
    ]);
    let media = emoji::media(&WORKER, &attachments);
    assert_eq!(media.len(), 1);
    assert_eq!(media[0]["name"], "景色");
    assert_eq!(media[0]["image_id"].as_str().unwrap().len(), 64);
    assert_eq!(
        emoji::media(&WORKER, &json!(vec![attachments[0].clone(); 15])).len(),
        10
    );
}

#[test]
fn sensitive_note_and_attachment_labels_are_preserved() {
    let image =
        json!({"type":"Document","mediaType":"image/png","url":"https://peer.example/photo.png"});
    for sensitive in [false, true] {
        let note = json!({"sensitive":sensitive,"attachment":[image.clone()]});
        assert_eq!(
            emoji::note_media(&WORKER, &note)[0]["is_sensitive"],
            sensitive
        );
    }
    let mut labelled = image.clone();
    labelled["sensitive"] = json!(true);
    let note = json!({"sensitive":false,"attachment":[labelled,image]});
    let media = emoji::note_media(&WORKER, &note);
    assert_eq!(media[0]["is_sensitive"], true);
    assert_eq!(media[1]["is_sensitive"], false);
    assert!(emoji::note_media(&WORKER, &json!({"sensitive":true})).is_empty());
}

#[test]
#[ignore = "requires ACTIVITYPUB_BASE_URL"]
fn sensitive_media_is_emitted_on_note_and_document() -> anyhow::Result<()> {
    let post = json!({"id":"sensitive","user_id":"author","content":"photo","created_at":"2026-01-01T00:00:00Z","visibility":"public","media":[{"url":"/api/home/images/1","media_type":"image/png","is_sensitive":true}]});
    let note = note_value(&post)?;
    assert_eq!(note["sensitive"], true);
    assert_eq!(note["attachment"][0]["sensitive"], true);
    let media = emoji::note_media(&WORKER, &note);
    assert_eq!(media[0]["is_sensitive"], true);
    Ok(())
}

#[test]
fn quoted_notes_keep_a_safe_reference_with_html_mfm_and_empty_comments() {
    let quote = "https://peer.example/notes/quoted";
    for field in ["quoteUrl", "quoteUri", "_misskey_quote", "quote"] {
        for source in [None, Some("**MFM comment**")] {
            let mut note = json!({"content":"<p>HTML comment</p>"});
            note[field] = json!(quote);
            if let Some(text) = source {
                note["source"] = json!({"mediaType":"text/x.misskeymarkdown","content":text});
            }
            let content = emoji::note_content(&note).unwrap();
            assert!(content.contains(source.unwrap_or("HTML comment")));
            assert!(content.ends_with(&format!("<{quote}>")));
        }
    }
    assert_eq!(
        emoji::note_content(&json!({"quoteUrl":quote,"content":null})).unwrap(),
        format!("<{quote}>")
    );
    for text in [quote.to_owned(), format!("Comment\n<{quote}>")] {
        assert_eq!(
            emoji::note_content(&json!({"quoteUrl":quote,"content":"", "_misskey_content":text}))
                .unwrap(),
            text
        );
    }
    // A different URL with the same prefix must not hide the real quote target.
    let note = json!({"quoteUrl":quote,"content":"","_misskey_content":format!("{quote}-other")});
    assert!(
        emoji::note_content(&note)
            .unwrap()
            .ends_with(&format!("<{quote}>"))
    );
}

#[test]
fn invalid_quote_metadata_does_not_inject_markup_or_reject_the_comment() {
    for quote in [
        "javascript:alert(1)",
        "http://peer.example/n",
        "https://user:password@peer.example/n",
        "https://peer.example/a\n@everyone",
        "https://peer.example/<script>",
        "https://peer.example/n\u{0}",
    ] {
        let note = json!({"content":"Comment", "quoteUrl":quote});
        assert_eq!(emoji::note_content(&note).unwrap(), "Comment");
    }
    let note = json!({"content":"Comment", "quoteUrl":"javascript:bad", "_misskey_quote":"https://peer.example/n"});
    assert_eq!(
        emoji::note_content(&note).unwrap(),
        "Comment\n\n<https://peer.example/n>"
    );
    // Merely linking to a quote never imports third-party content.
    let note = json!({"content":"Comment", "quoteUrl":{"id":"https://peer.example/n","content":"Unverified private text"}});
    assert_eq!(emoji::note_content(&note).unwrap(), "Comment");
}

#[test]
fn quote_urls_are_normalized_before_becoming_visible_links() {
    for (raw, normalized) in [
        (
            "https://peer.example/a\u{202e}gpj.exe",
            "https://peer.example/a%E2%80%AEgpj.exe",
        ),
        (
            "https://peer.example/a\u{200b}b",
            "https://peer.example/a%E2%80%8Bb",
        ),
        (
            "https://peer.example/引用",
            "https://peer.example/%E5%BC%95%E7%94%A8",
        ),
        (
            "https://PEER.example:443/a/../original",
            "https://peer.example/original",
        ),
    ] {
        for field in ["quoteUrl", "quoteUri", "_misskey_quote", "quote"] {
            let mut note = json!({"content":"Comment"});
            note[field] = json!(raw);
            assert_eq!(
                emoji::note_content(&note).unwrap(),
                format!("Comment\n\n<{normalized}>")
            );
        }
    }
}

#[test]
#[ignore = "requires ACTIVITYPUB_BASE_URL"]
fn kitchen_body_has_federated_emoji_tag_and_preserves_source() -> anyhow::Result<()> {
    let content = "Hello :kitchen_1f431_1f600:";
    let post = json!({"id":"kitchen-post","user_id":"alice","content":content,"visibility":"public","created_at":"2026-01-01T00:00:00Z"});
    let note = note_value(&post)?;
    assert_eq!(note["source"]["content"], content);
    assert_eq!(note["_misskey_content"], content);
    assert_eq!(note["tag"][0]["type"], "Emoji");
    assert_eq!(note["tag"][0]["name"], ":kitchen_1f431_1f600:");
    assert_eq!(
        note["tag"][0]["icon"]["url"],
        "https://www.gstatic.com/android/keyboard/emojikitchen/20230301/u1f600/u1f600_u1f431.png"
    );
    Ok(())
}

#[tokio::test]
#[ignore = "requires disposable migrated PostgreSQL with CREATEROLE"]
async fn federation_role_is_limited_to_delivery() -> anyhow::Result<()> {
    // The ActivityPub CI leg runs ignored tests on its migrated PostgreSQL.
    // Roll back even the temporary role and its grants.
    let (mut client, connection) = tokio_postgres::connect(
        &crate::config::database_url_from_env(),
        tokio_postgres::NoTls,
    )
    .await?;
    let connection = tokio::spawn(connection);
    let role = format!("citadel_test_{}", uuid::Uuid::new_v4().simple());
    let tx = client.transaction().await?;
    tx.batch_execute(&format!("CREATE ROLE {role} NOLOGIN; CREATE ROLE {role}_api NOLOGIN; GRANT ALL ON apub_keys,apub_deliveries TO {role}_api"))
        .await?;
    for (script, end) in [
        (include_str!("../../sql/federation-api.sql"), "COMMIT;"),
        (include_str!("../../sql/federation-grants.sql"), "COMMIT;"),
        (
            include_str!("../../sql/test-federation-grants.sql"),
            "ROLLBACK;",
        ),
    ] {
        let body = script
            .split_once("BEGIN;")
            .unwrap()
            .1
            .trim_end()
            .strip_suffix(end)
            .unwrap();
        tx.batch_execute(
            &body
                .replace(
                    r"\ir ../domains/core/tests/support/federation_role_user.sql",
                    crate::core_fixtures::FEDERATION_ROLE_USER,
                )
                .replace("zoo_federation_worker", &role)
                .replace("zoo_public_api", &format!("{role}_api")),
        )
        .await?;
    }
    tx.batch_execute(&format!("RESET ROLE; SET LOCAL ROLE {role}_api;
        INSERT INTO apub_deliveries(id,user_id,actor_id,payload) VALUES('queued','role-test','actor','{{}}');
        SELECT attempts FROM apub_deliveries WHERE id='queued';
        DO $$
        BEGIN
         BEGIN
          PERFORM private_key FROM apub_keys;
          RAISE EXCEPTION 'API can read signing key';
         EXCEPTION WHEN insufficient_privilege THEN NULL; END;
         BEGIN
          UPDATE apub_deliveries SET attempts=1 WHERE id='queued';
          RAISE EXCEPTION 'API can update attempts';
         EXCEPTION WHEN insufficient_privilege THEN NULL; END;
        END $$;")).await?;
    tx.rollback().await?;
    drop(client);
    connection.await??;
    Ok(())
}

#[tokio::test]
#[ignore = "requires migrated PostgreSQL, CREATEROLE and ACTIVITYPUB_BASE_URL"]
async fn channel_delivery_prepares_media_as_federation_role() -> anyhow::Result<()> {
    let mut db = crate::db::init_db(&crate::config::database_url_from_env()).await?;
    let mut tx = db.transaction().await?;
    let role = format!("citadel_test_{}", uuid::Uuid::new_v4().simple());
    toasty::sql::statement(format!("CREATE ROLE {role} NOLOGIN"))
        .exec(&mut tx)
        .await?;
    let grants = include_str!("../../sql/federation-grants.sql")
        .split_once("BEGIN;")
        .unwrap()
        .1
        .trim_end()
        .strip_suffix("COMMIT;")
        .unwrap();
    for grant in grants.split_terminator(';') {
        toasty::sql::statement(grant.replace("zoo_federation_worker", &role))
            .exec(&mut tx)
            .await?;
    }
    for sql in [
        "INSERT INTO apub_actors(id,inbox,followers_url,user_name,display_name,key_id,public_key) VALUES('fed-actor','inbox','followers','name','display','key','dummy')",
        "INSERT INTO apub_remote_posts(id,actor_id,content,visibility,published,updated_at,media) VALUES('fed-post','fed-actor','text','public',now(),'2026-01-01T00:00:00Z','[]')",
        "INSERT INTO apub_media_blurhash_queue(post_id) VALUES('fed-post')",
        "INSERT INTO apub_emoji_images(id,url,last_seen_at) VALUES('fed-old','https://example.org/old.png',now()-interval '31 days')",
    ] {
        toasty::sql::statement(sql).exec(&mut tx).await?;
    }
    crate::core_fixtures::federation_render_posts(&mut tx).await?;
    crate::media_fixtures::federation_render_attachment(&mut tx).await?;
    toasty::sql::statement(format!("SET LOCAL ROLE {role}"))
        .exec(&mut tx)
        .await?;
    let key = generate_key(&mut tx, "fed-test").await?;
    assert!(string(&key, "public_key")?.contains("BEGIN PUBLIC KEY"));
    let image_id = "a".repeat(64);
    emoji::remember(
        &mut tx,
        &[json!({"image_id":image_id,"url":"https://example.org/new.png"})],
    )
    .await?;
    let images = query(
        &mut tx,
        "SELECT json_build_object('id',id)::text FROM apub_emoji_images WHERE id IN ('fed-old',$1)",
        &[&image_id],
    )
    .await?;
    assert_eq!(images, vec![json!({"id":image_id})]);

    let claimed = query(&mut tx, "UPDATE apub_media_blurhash_queue SET available_at=now()+interval '30 seconds',lease_id='lease',image_retry_counts='{}' WHERE post_id='fed-post' RETURNING json_build_object('lease',lease_id)::text", &[]).await?;
    assert_eq!(claimed, vec![json!({"lease":"lease"})]);
    let enriched = json!([{"blurhash":"LEHV6nWB2yk8pyo0adR*.7kCMdnj"}]);
    emoji::store_blurhashes(
        &mut tx,
        "fed-post",
        "fed-actor",
        "2026-01-01T00:00:00Z".parse()?,
        "[]",
        &enriched.to_string(),
    )
    .await?;
    let saved = one(
        &mut tx,
        "SELECT json_build_object('media',media)::text FROM apub_remote_posts WHERE id='fed-post'",
        &[],
    )
    .await?;
    assert_eq!(saved["media"], enriched);
    let deleted = query(&mut tx, "DELETE FROM apub_media_blurhash_queue WHERE post_id='fed-post' AND lease_id='lease' RETURNING '{}'::text", &[]).await?;
    assert_eq!(deleted.len(), 1);

    for kind in ["Create", "Update", "Delete"] {
        for (id, media, expected) in [
            ("plain", json!([]), None),
            ("image", json!([]), Some("photo")),
            (
                "image",
                json!([{"url":"/api/home/images/snapshot","media_type":"image/png"}]),
                Some("snapshot"),
            ),
        ] {
            let post = json!({"id":id,"user_id":"fed-test","channel_id":"fed-test","visibility":"public","content":"test","media":media});
            let post = with_workspace_emojis(&WORKER, &mut tx, &post).await?;
            assert_eq!(post["sensitive"], true);
            let activity = delivery_activity(
                &WORKER,
                &json!({"activity_id":"event","type":kind,"zoo_post":post}),
            )?;
            assert_eq!(activity["type"], kind);
            let object = &activity["object"];
            if kind == "Delete" {
                assert_eq!(object["type"], "Tombstone");
                assert!(object.get("attachment").is_none());
            } else if let Some(image) = expected {
                assert_eq!(
                    object["attachment"][0]["url"],
                    format!("{}/api/home/images/{image}", base_url()?)
                );
                assert_eq!(object["attachment"][0]["sensitive"], true);
            } else {
                assert!(object.get("attachment").is_none());
            }
        }
    }
    // Dropping the transaction removes fixtures, role and grants.
    Ok(())
}

// Use the signed delivery fixture before populating its normal queue. Give
// each claim a connection even when DB_MAX_POOL_SIZE is small.
async fn check_stop_while_claims_are_blocked(
    state: &AppState,
    user: &str,
    remote: &str,
) -> anyhow::Result<()> {
    let url = &state.config.database_url;
    let db = crate::db::init_db_with_pool(url, 3).await?;
    let (mut client, connection) = tokio_postgres::connect(url, tokio_postgres::NoTls).await?;
    let connection = tokio::spawn(connection);
    let tx = client.transaction().await?;
    tx.batch_execute("LOCK TABLE apub_deliveries, apub_media_blurhash_queue, apub_actor_updates IN ACCESS EXCLUSIVE MODE").await?;
    let (stop, rx) = tokio::sync::watch::channel(false);
    let context = worker_context(&db);
    let claims = async {
        tokio::try_join!(
            claim_delivery(&context, Some(&rx)),
            emoji::complete_next_media_blurhash(&context, Some(&rx)),
            profile::queue_next_update(&context, Some(&rx)),
        )
    };
    tokio::pin!(claims);
    let waiting = async {
        loop {
            let row = tx
                .query_one(
                    "SELECT count(DISTINCT relation) FROM pg_locks
                WHERE NOT granted AND relation IN ('apub_deliveries'::regclass,
                'apub_media_blurhash_queue'::regclass, 'apub_actor_updates'::regclass)
                AND pg_backend_pid() = ANY(pg_blocking_pids(pid))",
                    &[],
                )
                .await
                .unwrap();
            if row.get::<_, i64>(0) == 3 {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    };
    tokio::select! {
        result = &mut claims => panic!("claims returned before lock release: {result:?}"),
        ready = tokio::time::timeout(Duration::from_secs(10),waiting) => ready?,
    }
    stop.send_replace(true);
    // now() in each claiming transaction predates these inserts.
    tx.execute(
        "INSERT INTO apub_deliveries(id,user_id,actor_id,payload,next_attempt_at)
        VALUES($1,$1,$2,'{}','epoch')",
        &[&user, &remote],
    )
    .await?;
    tx.execute(
        "INSERT INTO apub_remote_posts(id,actor_id,content,visibility,published,updated_at,media)
        VALUES($1,$2,'race','public',now(),now(),'[]')",
        &[&user, &remote],
    )
    .await?;
    tx.execute(
        "INSERT INTO apub_media_blurhash_queue(post_id,available_at) VALUES($1,'epoch')",
        &[&user],
    )
    .await?;
    tx.execute("INSERT INTO apub_actor_updates(user_id,queued_at) VALUES($1,'epoch') ON CONFLICT(user_id) DO UPDATE SET queued_at='epoch'", &[&user]).await?;
    tx.commit().await?;
    assert_eq!(claims.await?, (None, false, false));
    let row = client.query_one("SELECT
        EXISTS(SELECT 1 FROM apub_deliveries WHERE id=$1 AND attempts=0 AND lease_until IS NULL),
        EXISTS(SELECT 1 FROM apub_media_blurhash_queue WHERE post_id=$1 AND lease_id IS NULL AND available_at='epoch'),
        EXISTS(SELECT 1 FROM apub_actor_updates WHERE user_id=$1)", &[&user]).await?;
    for i in 0..3 {
        assert!(row.get::<_, bool>(i), "queue {i} changed after stop");
    }
    client
        .execute("DELETE FROM apub_deliveries WHERE id=$1", &[&user])
        .await?;
    client
        .execute("DELETE FROM apub_remote_posts WHERE id=$1", &[&user])
        .await?;
    client
        .execute("DELETE FROM apub_actor_updates WHERE user_id=$1", &[&user])
        .await?;
    drop(client);
    connection.await??;
    Ok(())
}

#[path = "../../tests/federation/emoji.rs"]
mod emoji_tests;

#[path = "../../tests/federation/emoji_cache.rs"]
mod emoji_cache_tests;

#[path = "../../tests/federation/emoji_portable.rs"]
mod emoji_portable_tests;

#[path = "../../tests/federation/kitchen_portable.rs"]
mod kitchen_portable_tests;

#[path = "../../tests/federation/note_identity.rs"]
mod note_identity_tests;

#[path = "../../tests/federation/outbox.rs"]
mod outbox_tests;

#[path = "../../tests/federation/quotes.rs"]
mod quotes_tests;
