#[cfg(test)]
mod media_proxy_tests {
    use crate::activitypub::*;
    use citadel_federation::activitypub::emoji::*;

    #[tokio::test]
    async fn worker_classifies_a_busy_decoder_as_local_capacity() {
        let slots = citadel_media::home_images::DECODERS
            .acquire_many(2)
            .await
            .unwrap();
        let result = decode_image(&WORKER, "image/png".into(), png(0), true, true).await;
        drop(slots);
        assert!(matches!(
            result,
            Err(citadel_federation::Error::RateLimited)
        ));
    }

    async fn payload(
        bytes: Vec<u8>,
        mime: &str,
        media: bool,
    ) -> Result<emoji_cache::Image, citadel_federation::Error> {
        let upstream = wiremock::MockServer::start().await;
        wiremock::Mock::given(wiremock::matchers::method("GET"))
            .respond_with(
                wiremock::ResponseTemplate::new(200)
                    .set_body_bytes(bytes)
                    .insert_header("content-type", mime),
            )
            .mount(&upstream)
            .await;
        // Exercise the production response reader; only this test bypasses public HTTPS DNS.
        let response = reqwest::get(upstream.uri()).await.unwrap();
        read_image(&WORKER, response, media).await
    }

    #[tokio::test]
    async fn only_temporary_upstream_failures_are_retryable() {
        let upstream = wiremock::MockServer::start().await;
        for status in [404, 429, 503] {
            wiremock::Mock::given(wiremock::matchers::path(format!("/{status}")))
                .respond_with(wiremock::ResponseTemplate::new(status))
                .mount(&upstream)
                .await;
            let url = format!("{}/{status}", upstream.uri());
            let key = uuid::Uuid::new_v4().to_string();
            let first = emoji_cache::get(&key, None, || async {
                read_image(&WORKER, reqwest::get(&url).await.unwrap(), true).await
            })
            .await;
            let cached = emoji_cache::get(&key, None, || async {
                panic!("cached error was unexpectedly fetched again")
            })
            .await;
            for result in [first, cached] {
                assert_eq!(
                    matches!(result, Err(citadel_federation::Error::BadGateway(_))),
                    status != 404
                );
            }
        }
        assert!(matches!(
            payload(vec![], "video/mp4", true).await,
            Err(citadel_federation::Error::UnsupportedImage(_))
        ));
    }

    fn png(size: usize) -> Vec<u8> {
        let mut bytes = std::io::Cursor::new(Vec::new());
        image::DynamicImage::new_rgb8(2, 2)
            .write_to(&mut bytes, image::ImageFormat::Png)
            .unwrap();
        let mut bytes = bytes.into_inner();
        bytes.resize(size.max(bytes.len()), 0);
        bytes
    }

    #[tokio::test]
    async fn received_media_uses_generated_blurhash_only_when_missing() {
        let image = payload(png(0), "image/png", true).await.unwrap();
        let generated = image.blurhash.clone().unwrap();
        assert!(valid_blurhash(&generated));
        let original = "LEHV6nWB2yk8pyo0adR*.7kCMdnj";
        let url = "https://example.test/received-media-blurhash.png";
        let missing = json!({"mediaType":"image/png","url":url});
        let mut media = note_media(
            &WORKER,
            &json!({"attachment":[
                missing,
                {"mediaType":"image/png","url":url,"blurhash":original},
                {"mediaType":"video/mp4","url":"https://example.test/movie.mp4"},
            ]}),
        );
        let key = format!("media:{}", media[0]["image_id"].as_str().unwrap());
        emoji_cache::get(&key, None, || async { Ok(image) })
            .await
            .unwrap();

        assert_eq!(
            fill_media_blurhashes(&WORKER, &mut media, None).await,
            (true, ImageRetries::new(), false)
        );

        assert_eq!(media[0]["blurhash"], generated);
        assert_eq!(media[1]["blurhash"], original);
        assert!(media[2]["blurhash"].is_null());
    }

    #[tokio::test]
    async fn blurhash_retry_keeps_only_the_temporarily_failed_image_ids() {
        let mut media = note_media(
            &WORKER,
            &json!({"attachment":[
                {"mediaType":"image/png","url":"https://example.test/permanent-blurhash.png"},
                {"mediaType":"image/png","url":"https://example.test/temporary-blurhash.png"},
            ]}),
        );
        let permanent = media[0]["image_id"].as_str().unwrap().to_owned();
        let temporary = media[1]["image_id"].as_str().unwrap().to_owned();
        let _ = emoji_cache::get(&format!("media:{permanent}"), None, || async {
            Err(unavailable_image("Unsupported image"))
        })
        .await;
        let _ = emoji_cache::get(&format!("media:{temporary}"), None, || async {
            Err(citadel_federation::Error::BadGateway(
                "Temporary image failure".into(),
            ))
        })
        .await;

        assert_eq!(
            fill_media_blurhashes(&WORKER, &mut media, None).await,
            (false, ImageRetries::from([(temporary.clone(), 1)]), false)
        );
        assert_eq!(
            fill_media_blurhashes(
                &WORKER,
                &mut media,
                Some(json!({(permanent): 0}).as_object().unwrap())
            )
            .await,
            (false, ImageRetries::new(), false)
        );

        let mut rate_limited = note_media(
            &WORKER,
            &json!({"attachment": [
                {"mediaType":"image/png","url":"https://example.test/limited-blurhash.png"},
            ]}),
        );
        let limited_id = rate_limited[0]["image_id"].as_str().unwrap().to_owned();
        let _ = emoji_cache::get(&format!("media:{limited_id}"), None, || async {
            Err(citadel_federation::Error::RateLimited)
        })
        .await;
        assert_eq!(
            fill_media_blurhashes(&WORKER, &mut rate_limited, None).await,
            (false, ImageRetries::from([(limited_id.clone(), 0)]), true)
        );
        media.push(rate_limited.remove(0));
        let previous = json!({(temporary): 2, (limited_id.clone()): 0});
        assert_eq!(
            fill_media_blurhashes(&WORKER, &mut media, previous.as_object()).await,
            (false, ImageRetries::from([(limited_id, 0)]), true)
        );
    }

    #[tokio::test]
    #[ignore = "requires PostgreSQL with ActivityPub tables"]
    async fn delayed_blurhash_write_keeps_a_newer_attachment_version() -> anyhow::Result<()> {
        let mut db = crate::db::init_db(&std::env::var("DATABASE_URL")?).await?;
        let actor = format!("https://example.test/users/{}", uuid::Uuid::new_v4());
        let note = format!("https://example.test/notes/{}", uuid::Uuid::new_v4());
        let old: jiff::Timestamp = "2026-01-01T00:00:00Z".parse()?;
        let new: jiff::Timestamp = "2026-01-02T00:00:00Z".parse()?;
        let original = r#"[{"url":"https://example.test/photo.png"}]"#;
        let replacement = r#"[{"url":"https://example.test/replacement.png"}]"#;
        let enriched = r#"[{"url":"https://example.test/photo.png","blurhash":"000000"}]"#;
        toasty::sql::statement("INSERT INTO apub_actors(id,inbox,followers_url,user_name,display_name,key_id,public_key) VALUES($1,$1,$1,'peer','Peer',$1,'test')")
            .bind(actor.as_str()).exec(&mut db).await?;
        toasty::sql::statement("INSERT INTO apub_remote_posts(id,actor_id,content,visibility,published,updated_at,media) VALUES($1,$2,'original','public',$3::timestamptz,$3::timestamptz,$4::jsonb)")
            .bind(note.as_str()).bind(actor.as_str()).bind(old.to_string()).bind(original).exec(&mut db).await?;

        // Exercise the two ways a newer delivery can replace the saved version.
        toasty::sql::statement(
            "UPDATE apub_remote_posts SET content='updated',updated_at=$2::timestamptz WHERE id=$1",
        )
        .bind(note.as_str())
        .bind(new.to_string())
        .exec(&mut db)
        .await?;
        store_blurhashes(&mut db, &note, &actor, old, original, enriched).await?;
        let mut tx = db.transaction().await?;
        let row = one(
            &mut tx,
            "SELECT json_build_object('media',media)::text FROM apub_remote_posts WHERE id=$1",
            &[&note],
        )
        .await?;
        assert_eq!(row["media"], serde_json::from_str::<Value>(original)?);
        tx.commit().await?;

        toasty::sql::statement("UPDATE apub_remote_posts SET media=$2::jsonb WHERE id=$1")
            .bind(note.as_str())
            .bind(replacement)
            .exec(&mut db)
            .await?;
        store_blurhashes(&mut db, &note, &actor, new, original, enriched).await?;

        let mut tx = db.transaction().await?;
        let row = one(&mut tx, "SELECT json_build_object('content',content,'media',media)::text FROM apub_remote_posts WHERE id=$1", &[&note]).await?;
        assert_eq!(row["content"], "updated");
        assert_eq!(row["media"], serde_json::from_str::<Value>(replacement)?);
        let mut job = one(
            &mut tx,
            "SELECT json_build_object('id',id,'actor_id',actor_id,'updated_at',updated_at,
              'media',media,'active',true)::text FROM apub_remote_posts WHERE id=$1",
            &[&note],
        )
        .await?;
        tx.commit().await?;
        let mut tx = db.transaction().await?;
        job["schedule_order"] = one(
            &mut tx,
            "INSERT INTO apub_media_blurhash_queue(post_id,lease_id) VALUES($1,'current-lease')
             RETURNING to_json(schedule_order::text)::text",
            &[&note],
        )
        .await?;
        tx.commit().await?;
        let replacement_hash =
            r#"[{"url":"https://example.test/replacement.png","blurhash":"000000"}]"#;
        finish_media_blurhash(
            &mut db,
            &job,
            "expired-lease",
            Some(replacement_hash),
            &ImageRetries::new(),
            false,
        )
        .await?;
        let mut tx = db.transaction().await?;
        let unchanged = one(&mut tx,
            "SELECT json_build_object('media',p.media,'lease',q.lease_id)::text FROM apub_remote_posts p
             JOIN apub_media_blurhash_queue q ON q.post_id=p.id WHERE p.id=$1", &[&note]).await?;
        assert_eq!(unchanged["media"], job["media"]);
        assert_eq!(unchanged["lease"], "current-lease");
        tx.commit().await?;
        finish_media_blurhash(
            &mut db,
            &job,
            "current-lease",
            Some(replacement_hash),
            &ImageRetries::new(),
            false,
        )
        .await?;
        let mut tx = db.transaction().await?;
        let completed = one(&mut tx,
            "SELECT json_build_object('media',p.media,'queued',q.post_id IS NOT NULL)::text FROM apub_remote_posts p
             LEFT JOIN apub_media_blurhash_queue q ON q.post_id=p.id WHERE p.id=$1", &[&note]).await?;
        assert_eq!(
            completed["media"],
            serde_json::from_str::<Value>(replacement_hash)?
        );
        assert_eq!(completed["queued"], false);
        let mut limited_job = job.clone();
        limited_job["media"] = completed["media"].clone();
        tx.commit().await?;
        let mut tx = db.transaction().await?;
        limited_job["schedule_order"] = one(
            &mut tx,
            "INSERT INTO apub_media_blurhash_queue(post_id,lease_id) VALUES($1,'limited-lease')
             RETURNING to_json(schedule_order::text)::text",
            &[&note],
        )
        .await?;
        tx.commit().await?;
        finish_media_blurhash(
            &mut db,
            &limited_job,
            "limited-lease",
            None,
            &ImageRetries::from([("limited-image".into(), 0)]),
            true,
        )
        .await?;
        let mut tx = db.transaction().await?;
        let deferred = one(
            &mut tx,
            "SELECT json_build_object('retry',image_retry_counts,
              'deferred',lease_id IS NULL AND available_at>now())::text
             FROM apub_media_blurhash_queue WHERE post_id=$1",
            &[&note],
        )
        .await?;
        assert_eq!(deferred["retry"], json!({"limited-image":0}));
        assert_eq!(deferred["deferred"], true);
        Ok(())
    }

    #[tokio::test]
    async fn photo_and_emoji_transfer_limits_and_raster_validation() {
        assert!(
            payload(png(2 * 1024 * 1024), "image/png", false)
                .await
                .is_ok()
        );
        assert!(
            payload(png(2 * 1024 * 1024 + 1), "image/png", false)
                .await
                .is_err()
        );
        assert!(
            payload(png(8 * 1024 * 1024), "image/png", true)
                .await
                .is_ok()
        );
        assert!(
            payload(png(8 * 1024 * 1024 + 1), "image/png", true)
                .await
                .is_err()
        );
        assert!(
            payload(b"not a PNG".to_vec(), "image/png", true)
                .await
                .is_err()
        );
        assert!(payload(png(0), "image/jpeg", true).await.is_err());
        assert!(
            payload(b"<svg/>".to_vec(), "image/svg+xml", true)
                .await
                .is_err()
        );
    }
}
