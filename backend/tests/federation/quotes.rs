#[cfg(test)]
mod tests {
    use crate::activitypub::*;
    use citadel_federation::activitypub::quotes::*;

    #[tokio::test]
    async fn optional_fetches_run_separately_and_do_not_queue_beyond_capacity() {
        let gate = std::sync::Arc::new(tokio::sync::Semaphore::new(0));
        let mut handles = Vec::new();
        for _ in 0..4 {
            let gate = gate.clone();
            handles.push(
                spawn_resolution_task(async move {
                    let _permit = gate.acquire().await.unwrap();
                })
                .expect("the first four optional fetches are admitted"),
            );
        }
        assert!(spawn_resolution_task(async {}).is_none());
        gate.add_permits(4);
        for handle in handles {
            handle.await.unwrap();
        }
        spawn_resolution_task(async {})
            .expect("completed work releases capacity")
            .await
            .unwrap();
    }

    #[tokio::test]
    async fn only_the_same_signer_is_deduplicated() {
        let original = "https://quoted.example/notes/id";
        let first = claim_quote(original, "first").await.unwrap();
        assert!(claim_quote(original, "first").await.is_none());
        assert!(claim_quote(original, "second").await.is_some());
        drop(first);
        assert!(claim_quote(original, "first").await.is_some());
    }

    #[tokio::test]
    #[ignore = "requires migrated PostgreSQL and ACTIVITYPUB_BASE_URL"]
    async fn followers_only_quotes_are_cached_per_authorized_signer() -> anyhow::Result<()> {
        let config = crate::config::Config::from_env();
        let mut db = crate::db::init_db(&config.database_url).await?;
        let state = worker_context(&db.clone());
        let user = uuid::Uuid::new_v4().to_string();
        let other = uuid::Uuid::new_v4().to_string();
        let author = format!("https://quoted.example/users/{}", uuid::Uuid::new_v4());
        let id = format!("{author}/notes/original");
        let followers = format!("{author}/followers");
        for recipient in [&user, &other] {
            crate::core_fixtures::user(&mut db, &recipient, &recipient).await?;
        }
        toasty::sql::statement("INSERT INTO apub_actors(id,inbox,followers_url,user_name,display_name,key_id,public_key) VALUES($1,$1,$2,'author','Author',$1,'cached')")
            .bind(author.as_str()).bind(followers.as_str()).exec(&mut db).await?;
        let note = json!({"id":id,"type":"Note","attributedTo":author,"content":"Followers only","published":"2026-01-02T00:00:00Z","to":[followers],"inReplyTo":{"id":format!("{author}/notes/parent")}});
        assert!(
            reposts::store_quoted_note(&state, &user, &id, &note)
                .await
                .is_err()
        );
        toasty::sql::statement("INSERT INTO apub_follows(user_id,actor_id,direction,activity_id,accepted) VALUES($1,$2,'outgoing',$2,true)")
            .bind(user.as_str()).bind(author.as_str()).exec(&mut db).await?;
        let mut direct = note.clone();
        direct["to"] = json!([actor_id(&user)?]);
        assert!(
            reposts::store_quoted_note(&state, &user, &id, &direct)
                .await
                .is_err()
        );
        // A private response older than an unverified public Inbox copy cannot promote it.
        let stale_id = format!("{author}/notes/stale");
        let mut stale_response = note.clone();
        stale_response["id"] = json!(stale_id);
        toasty::sql::statement("INSERT INTO apub_remote_posts(id,actor_id,content,visibility,published,updated_at) VALUES($1,$2,'Unverified public copy','public','2026-01-01','2026-01-03')")
            .bind(stale_id.as_str()).bind(author.as_str()).exec(&mut db).await?;
        reposts::store_quoted_note(&state, &user, &stale_id, &stale_response).await?;
        let mut tx = db.transaction().await?;
        assert!(!known_original(&mut tx, &user, &stale_id).await?);
        let stale = one(
            &mut tx,
            "SELECT row_to_json(p)::text FROM apub_remote_posts p WHERE id=$1",
            &[&stale_id],
        )
        .await?;
        assert_eq!(stale["origin_verified"], false);
        assert_eq!(stale["content"], "Unverified public copy");
        drop(tx);
        reposts::store_quoted_note(&state, &user, &id, &note).await?;

        toasty::sql::statement("INSERT INTO apub_follows(user_id,actor_id,direction,activity_id,accepted) VALUES($1,$2,'outgoing',$3,true)")
            .bind(other.as_str()).bind(author.as_str()).bind(format!("{author}/second-follow")).exec(&mut db).await?;
        let quote_id = format!("{author}/notes/quote");
        toasty::sql::statement("INSERT INTO apub_remote_posts(id,actor_id,content,visibility,published,updated_at,quote_uri) VALUES($1,$2,'Quote','public',now(),now(),$3)")
            .bind(quote_id.as_str()).bind(author.as_str()).bind(id.as_str()).exec(&mut db).await?;
        let mut tx = db.transaction().await?;
        assert!(known_original(&mut tx, &user, &id).await?);
        assert!(!known_original(&mut tx, &other, &id).await?);
        let post = one(
            &mut tx,
            "SELECT row_to_json(p)::text FROM apub_quote_originals p WHERE id=$1",
            &[&id],
        )
        .await?;
        assert_eq!(post["parent_id"], format!("{author}/notes/parent"));
        assert!(
            query(
                &mut tx,
                "SELECT '{}'::text FROM apub_remote_recipients WHERE post_id=$1",
                &[&id]
            )
            .await?
            .is_empty()
        );
        let mut rows = [json!({"id":quote_id})];
        decorate(&WORKER, &mut tx, &user, &mut rows).await?;
        assert_eq!(rows[0]["quote"]["post"]["content"], "Followers only");
        decorate(&WORKER, &mut tx, &other, &mut rows).await?;
        assert!(rows[0]["quote"]["post"].is_null());
        toasty::sql::statement("UPDATE apub_follows SET accepted=false WHERE user_id=$1 AND actor_id=$2 AND direction='outgoing'")
            .bind(user.as_str()).bind(author.as_str()).exec(&mut tx).await?;
        decorate(&WORKER, &mut tx, &user, &mut rows).await?;
        assert!(rows[0]["quote"]["post"].is_null());
        tx.rollback().await?;
        reposts::store_quoted_note(&state, &other, &id, &note).await?;
        let mut tx = db.transaction().await?;
        assert!(known_original(&mut tx, &other, &id).await?);
        decorate(&WORKER, &mut tx, &other, &mut rows).await?;
        assert_eq!(rows[0]["quote"]["post"]["content"], "Followers only");
        tx.rollback().await?;

        let mut tx = db.transaction().await?;
        let actor = one(
            &mut tx,
            "SELECT row_to_json(a)::text FROM apub_actors a WHERE id=$1",
            &[&author],
        )
        .await?;
        drop(tx);
        let duplicate = json!({"id":format!("{author}/unchanged-update"),"type":"Update","actor":author,"object":note});
        inbox::receive_verified(&state, &other, &actor, &duplicate).await?;
        let mut tx = db.transaction().await?;
        assert!(known_original(&mut tx, &user, &id).await?);
        drop(tx);

        let mut corrected = note.clone();
        corrected["content"] = json!("Corrected without updated");
        let correction = json!({"id":format!("{author}/correction"),"type":"Update","actor":author,"object":corrected});
        inbox::receive_verified(&state, &other, &actor, &correction).await?;
        let mut tx = db.transaction().await?;
        for recipient in [&user, &other] {
            assert!(!known_original(&mut tx, recipient, &id).await?);
            decorate(&WORKER, &mut tx, recipient, &mut rows).await?;
            assert!(rows[0]["quote"]["post"].is_null());
        }
        drop(tx);
        reposts::store_quoted_note(&state, &user, &id, &corrected).await?;
        let mut tx = db.transaction().await?;
        decorate(&WORKER, &mut tx, &user, &mut rows).await?;
        assert_eq!(
            rows[0]["quote"]["post"]["content"],
            "Corrected without updated"
        );
        assert!(!known_original(&mut tx, &other, &id).await?);
        drop(tx);

        let mut revised = note.clone();
        revised["content"] = json!("Updated before Create");
        revised["updated"] = json!("2026-01-02T01:00:00Z");
        let early_update = json!({"id":format!("{author}/early-update"),"type":"Update","actor":author,"object":revised});
        inbox::receive_verified(&state, &other, &actor, &early_update).await?;
        reposts::store_quoted_note(&state, &user, &id, &note).await?;
        let mut tx = db.transaction().await?;
        assert!(
            query(
                &mut tx,
                "SELECT '{}'::text FROM apub_remote_posts WHERE id=$1",
                &[&id]
            )
            .await?
            .is_empty()
        );
        assert!(!known_original(&mut tx, &user, &id).await?);
        assert!(!known_original(&mut tx, &other, &id).await?);
        drop(tx);
        reposts::store_quoted_note(&state, &user, &id, &revised).await?;
        let mut tx = db.transaction().await?;
        decorate(&WORKER, &mut tx, &user, &mut rows).await?;
        assert_eq!(rows[0]["quote"]["post"]["content"], "Updated before Create");
        assert!(!known_original(&mut tx, &other, &id).await?);
        drop(tx);

        let mut inbox_note = note.clone();
        inbox_note["content"] = json!("Delivered public copy");
        inbox_note["to"] = json!([PUBLIC]);
        let create = json!({"id":format!("{author}/create"),"type":"Create","actor":author,"object":inbox_note});
        inbox::receive_verified(&state, &other, &actor, &create).await?;
        let mut tx = db.transaction().await?;
        let delivered = one(&mut tx, "SELECT row_to_json(r)::text FROM apub_remote_recipients r WHERE post_id=$1 AND user_id=$2", &[&id,&other]).await?;
        assert_eq!(delivered["parent_id"], format!("{author}/notes/parent"));
        drop(tx);
        let mut fetched_update = note.clone();
        fetched_update["content"] = json!("New private copy");
        fetched_update["published"] = json!("2026-01-01T00:00:00Z");
        fetched_update["updated"] = json!("2026-01-02T12:00:00Z");
        reposts::store_quoted_note(&state, &user, &id, &fetched_update).await?;
        let mut tx = db.transaction().await?;
        let delivered_copy = one(
            &mut tx,
            "SELECT row_to_json(p)::text FROM apub_remote_posts p WHERE id=$1",
            &[&id],
        )
        .await?;
        assert_eq!(delivered_copy["content"], "Delivered public copy");
        assert_eq!(delivered_copy["visibility"], "public");
        decorate(&WORKER, &mut tx, &other, &mut rows).await?;
        assert!(rows[0]["quote"]["post"].is_null());
        decorate(&WORKER, &mut tx, &user, &mut rows).await?;
        assert_eq!(rows[0]["quote"]["post"]["content"], "New private copy");
        assert!(
            rows[0]["quote"]["post"]["created_at"]
                .as_str()
                .unwrap()
                .starts_with("2026-01-01")
        );
        drop(tx);

        // A newer Inbox version has a narrower audience and must hide old grants.
        let local_parent = uuid::Uuid::new_v4().to_string();
        crate::core_fixtures::public_quote_parent(&mut db, &local_parent, &other).await?;
        let mut direct_update = note.clone();
        direct_update["content"] = json!("Direct reply");
        direct_update["to"] = json!([actor_id(&other)?]);
        direct_update["updated"] = json!("2026-01-03T00:00:00Z");
        direct_update["inReplyTo"] = json!(format!(
            "{}/api/activitypub/notes/{local_parent}",
            base_url()?
        ));
        let update = json!({"id":format!("{author}/update"),"type":"Update","actor":author,"object":direct_update});
        inbox::receive_verified(&state, &other, &actor, &update).await?;
        reposts::store_quoted_note(&state, &other, &id, &note).await?;
        let mut same_timestamp = note.clone();
        same_timestamp["updated"] = direct_update["updated"].clone();
        same_timestamp["inReplyTo"] = direct_update["inReplyTo"].clone();
        reposts::store_quoted_note(&state, &other, &id, &same_timestamp).await?;
        let mut tx = db.transaction().await?;
        for recipient in [&user, &other] {
            assert!(!known_original(&mut tx, recipient, &id).await?);
            decorate(&WORKER, &mut tx, recipient, &mut rows).await?;
            assert!(rows[0]["quote"]["post"].is_null());
        }
        let post = one(
            &mut tx,
            "SELECT row_to_json(p)::text FROM apub_remote_posts p WHERE id=$1",
            &[&id],
        )
        .await?;
        assert_eq!(post["content"], "Direct reply");
        tx.rollback().await?;

        let mut without_updated = note.clone();
        without_updated["published"] = json!("2026-01-04T00:00:00Z");
        reposts::store_quoted_note(&state, &user, &id, &without_updated).await?;
        let mut public = without_updated.clone();
        public["to"] = json!([PUBLIC]);
        public["content"] = json!("Public again with the same timestamp");
        reposts::store_public_note(&state, &user, &id, &public).await?;
        let mut tx = db.transaction().await?;
        assert!(
            reposts::remote_repost_target(&mut tx, &id, true)
                .await?
                .is_some()
        );
        for recipient in [&user, &other] {
            decorate(&WORKER, &mut tx, recipient, &mut rows).await?;
            assert_eq!(rows[0]["quote"]["post"]["content"], public["content"]);
        }
        drop(tx);
        let mut revised_public = public.clone();
        revised_public["content"] = json!("Corrected public copy");
        let public_update = json!({"id":format!("{author}/public-correction"),"type":"Update","actor":author,"object":revised_public});
        inbox::receive_verified(&state, &other, &actor, &public_update).await?;
        reposts::store_public_note(&state, &user, &id, &public).await?;
        let mut tx = db.transaction().await?;
        assert!(!known_original(&mut tx, &other, &id).await?);
        assert!(
            reposts::remote_repost_target(&mut tx, &id, false)
                .await?
                .is_none()
        );
        drop(tx);
        reposts::store_public_note(&state, &user, &id, &revised_public).await?;
        let mut tx = db.transaction().await?;
        decorate(&WORKER, &mut tx, &other, &mut rows).await?;
        assert_eq!(
            rows[0]["quote"]["post"]["content"],
            revised_public["content"]
        );
        drop(tx);

        let restricted_again = json!({"id":format!("{author}/restricted-again"),"type":"Update","actor":author,"object":without_updated});
        inbox::receive_verified(&state, &other, &actor, &restricted_again).await?;
        // An older public GET completing after the restrictive Update cannot publish it again.
        reposts::store_public_note(&state, &user, &id, &public).await?;
        let mut tx = db.transaction().await?;
        assert!(
            reposts::remote_repost_target(&mut tx, &id, false)
                .await?
                .is_none()
        );
        for recipient in [&user, &other] {
            decorate(&WORKER, &mut tx, recipient, &mut rows).await?;
            assert!(rows[0]["quote"]["post"].is_null());
        }
        drop(tx);

        // A fresh private response at that timestamp cannot revive a previous signer's grant.
        reposts::store_quoted_note(&state, &other, &id, &without_updated).await?;
        let mut tx = db.transaction().await?;
        assert!(!known_original(&mut tx, &user, &id).await?);
        decorate(&WORKER, &mut tx, &other, &mut rows).await?;
        assert_eq!(
            rows[0]["quote"]["post"]["content"],
            without_updated["content"]
        );
        drop(tx);

        // Only the Note's audience authorizes quotes, even if the envelope reaches former followers.
        let mut narrower = without_updated.clone();
        narrower["to"] = json!([actor_id(&other)?]);
        let envelope = json!({"id":format!("{author}/narrower"),"type":"Update","actor":author,"to":[followers],"object":narrower});
        inbox::receive_verified(&state, &other, &actor, &envelope).await?;
        reposts::store_quoted_note(&state, &user, &id, &without_updated).await?;
        let mut tx = db.transaction().await?;
        assert!(!known_original(&mut tx, &user, &id).await?);
        assert!(!known_original(&mut tx, &other, &id).await?);
        assert!(
            reposts::remote_repost_target(&mut tx, &id, false)
                .await?
                .is_none()
        );
        drop(tx);

        // A signed correction to a delivered private Note must beat the old Inbox payload.
        let delivered_id = format!("{author}/notes/delivered");
        let mut delivered_note = note.clone();
        delivered_note["id"] = json!(delivered_id);
        let delivered_create = json!({"id":format!("{author}/deliver-private"),"type":"Create","actor":author,"object":delivered_note});
        inbox::receive_verified(&state, &other, &actor, &delivered_create).await?;
        // The first quote lookup may occur after an equal-time Inbox correction.
        let mut before_first_fetch = delivered_note.clone();
        before_first_fetch["content"] = json!("Corrected before first fetch");
        let first_correction = json!({"id":format!("{author}/correct-before-fetch"),"type":"Update","actor":author,"object":before_first_fetch});
        inbox::receive_verified(&state, &other, &actor, &first_correction).await?;
        reposts::store_quoted_note(&state, &user, &delivered_id, &delivered_note).await?;
        let mut tx = db.transaction().await?;
        assert!(!known_original(&mut tx, &user, &delivered_id).await?);
        drop(tx);
        reposts::store_quoted_note(&state, &user, &delivered_id, &before_first_fetch).await?;
        let mut tx = db.transaction().await?;
        assert!(known_original(&mut tx, &user, &delivered_id).await?);
        drop(tx);
        toasty::sql::statement("UPDATE apub_remote_posts SET quote_uri=$2 WHERE id=$1")
            .bind(quote_id.as_str())
            .bind(delivered_id.as_str())
            .exec(&mut db)
            .await?;
        let mut delivered_correction = delivered_note.clone();
        delivered_correction["content"] = json!("Corrected delivered private Note");
        let delivered_update = json!({"id":format!("{author}/correct-delivered"),"type":"Update","actor":author,"object":delivered_correction});
        inbox::receive_verified(&state, &other, &actor, &delivered_update).await?;
        reposts::store_quoted_note(&state, &user, &delivered_id, &delivered_note).await?;
        let mut tx = db.transaction().await?;
        assert!(!known_original(&mut tx, &user, &delivered_id).await?);
        drop(tx);
        reposts::store_quoted_note(&state, &user, &delivered_id, &delivered_correction).await?;
        let mut tx = db.transaction().await?;
        decorate(&WORKER, &mut tx, &user, &mut rows).await?;
        assert_eq!(
            rows[0]["quote"]["post"]["content"],
            delivered_correction["content"]
        );
        let delivered_copy = one(
            &mut tx,
            "SELECT json_build_object('content',content)::text FROM apub_remote_posts WHERE id=$1",
            &[&delivered_id],
        )
        .await?;
        assert_eq!(delivered_copy["content"], delivered_note["content"]);
        drop(tx);

        let narrowed_id = format!("{author}/notes/narrowed-before-fetch");
        let mut originally_followers = note.clone();
        originally_followers["id"] = json!(narrowed_id);
        let create = json!({"id":format!("{author}/create-before-narrow"),"type":"Create","actor":author,"object":originally_followers});
        inbox::receive_verified(&state, &other, &actor, &create).await?;
        let mut narrow = originally_followers.clone();
        narrow["to"] = json!([actor_id(&other)?]);
        let update = json!({"id":format!("{author}/narrow-before-fetch"),"type":"Update","actor":author,"to":[followers],"object":narrow});
        inbox::receive_verified(&state, &other, &actor, &update).await?;
        reposts::store_quoted_note(&state, &user, &narrowed_id, &originally_followers).await?;
        let mut tx = db.transaction().await?;
        assert!(!known_original(&mut tx, &user, &narrowed_id).await?);
        drop(tx);

        let conflicting_actor = format!("{author}/other-actor");
        let conflicting_id = format!("{author}/notes/conflicting-observation");
        toasty::sql::statement("INSERT INTO apub_actors(id,inbox,followers_url,user_name,display_name,key_id,public_key) VALUES($1,$1,$1,'peer','Peer',$1,'cached')")
            .bind(conflicting_actor.as_str()).exec(&mut db).await?;
        toasty::sql::statement("INSERT INTO apub_quote_originals(id,actor_id,content,published,updated_at,emojis,media,superseded,observed_audience) VALUES($1,$2,'Unverified observation','2026-01-01','2026-01-03','[]','[]',true,'direct')")
            .bind(conflicting_id.as_str()).bind(conflicting_actor.as_str()).exec(&mut db).await?;
        let mut canonical = note.clone();
        canonical["id"] = json!(conflicting_id);
        reposts::store_quoted_note(&state, &user, &conflicting_id, &canonical).await?;
        let mut tx = db.transaction().await?;
        assert!(known_original(&mut tx, &user, &conflicting_id).await?);
        drop(tx);

        let conflicting_public_id = format!("{author}/notes/conflicting-public-observation");
        toasty::sql::statement("INSERT INTO apub_quote_originals(id,actor_id,content,published,updated_at,emojis,media,superseded,observed_audience) VALUES($1,$2,'Unverified observation','2026-01-01','2026-01-03','[]','[]',true,'direct')")
            .bind(conflicting_public_id.as_str()).bind(conflicting_actor.as_str()).exec(&mut db).await?;
        let mut canonical_public = note.clone();
        canonical_public["id"] = json!(conflicting_public_id);
        canonical_public["to"] = json!([PUBLIC]);
        reposts::store_public_note(&state, &user, &conflicting_public_id, &canonical_public)
            .await?;
        toasty::sql::statement("UPDATE apub_remote_posts SET quote_uri=$2 WHERE id=$1")
            .bind(quote_id.as_str())
            .bind(conflicting_public_id.as_str())
            .exec(&mut db)
            .await?;
        let mut tx = db.transaction().await?;
        assert!(
            reposts::remote_repost_target(&mut tx, &conflicting_public_id, true)
                .await?
                .is_some()
        );
        decorate(&WORKER, &mut tx, &other, &mut rows).await?;
        assert_eq!(
            rows[0]["quote"]["post"]["content"],
            canonical_public["content"]
        );
        drop(tx);
        canonical_public["to"] = json!([followers]);
        let restrict = json!({"id":format!("{author}/restrict-conflicting-public"),"type":"Update","actor":author,"object":canonical_public});
        inbox::receive_verified(&state, &other, &actor, &restrict).await?;
        let mut tx = db.transaction().await?;
        assert!(
            reposts::remote_repost_target(&mut tx, &conflicting_public_id, false)
                .await?
                .is_none()
        );
        assert!(
            reposts::remote_repost_target(&mut tx, &conflicting_public_id, true)
                .await?
                .is_none()
        );
        decorate(&WORKER, &mut tx, &other, &mut rows).await?;
        assert!(rows[0]["quote"]["post"].is_null());
        drop(tx);

        for (sql, key) in [
            (
                "DELETE FROM apub_quote_originals WHERE id=$1",
                &conflicting_public_id,
            ),
            (
                "DELETE FROM apub_remote_posts WHERE id=$1",
                &conflicting_public_id,
            ),
            (
                "DELETE FROM apub_quote_originals WHERE id=$1",
                &conflicting_id,
            ),
            ("DELETE FROM apub_actors WHERE id=$1", &conflicting_actor),
            ("DELETE FROM apub_quote_originals WHERE id=$1", &narrowed_id),
            ("DELETE FROM apub_remote_posts WHERE id=$1", &narrowed_id),
            (
                "DELETE FROM apub_quote_originals WHERE id=$1",
                &delivered_id,
            ),
            ("DELETE FROM apub_remote_posts WHERE id=$1", &delivered_id),
        ] {
            toasty::sql::statement(sql)
                .bind(key.as_str())
                .exec(&mut db)
                .await?;
        }
        crate::core_fixtures::remove_user(&mut db, &user).await?;
        crate::core_fixtures::remove_user(&mut db, &other).await?;
        for (sql, key) in [
            ("DELETE FROM apub_remote_posts WHERE id=$1", &quote_id),
            ("DELETE FROM apub_remote_posts WHERE id=$1", &stale_id),
            ("DELETE FROM apub_remote_posts WHERE id=$1", &id),
            ("DELETE FROM apub_quote_originals WHERE id=$1", &id),
            ("DELETE FROM apub_actors WHERE id=$1", &author),
        ] {
            toasty::sql::statement(sql)
                .bind(key.as_str())
                .exec(&mut db)
                .await?;
        }
        Ok(())
    }

    #[tokio::test]
    #[ignore = "requires migrated PostgreSQL and ACTIVITYPUB_BASE_URL"]
    async fn quote_originals_require_origin_and_public_audience_before_storage()
    -> anyhow::Result<()> {
        let config = crate::config::Config::from_env();
        let mut db = crate::db::init_db(&config.database_url).await?;
        let state = worker_context(&db.clone());
        let author = format!("https://quoted.example/users/{}", uuid::Uuid::new_v4());
        let id = format!("{author}/notes/original");
        toasty::sql::statement("INSERT INTO apub_actors(id,inbox,followers_url,user_name,display_name,key_id,public_key) VALUES($1,$1,$1,'author','Author',$1,'cached')").bind(author.as_str()).exec(&mut db).await?;
        toasty::sql::statement("INSERT INTO apub_remote_posts(id,actor_id,content,visibility,published,updated_at) VALUES($1,$2,'Unverified cached content','public','2026-01-01','2026-01-01')").bind(id.as_str()).bind(author.as_str()).exec(&mut db).await?;
        let note = json!({"id":id,"type":"Note","attributedTo":author,"content":"Canonical original","published":"2026-01-02T00:00:00Z","to":[PUBLIC]});
        reposts::store_public_note(&state, "unused", &id, &note).await?;
        let mut tx = db.transaction().await?;
        let stored = one(&mut tx,"SELECT json_build_object('content',content,'verified',origin_verified,'published',published::date)::text FROM apub_remote_posts WHERE id=$1",&[&id]).await?;
        assert_eq!(stored["content"], "Canonical original");
        assert_eq!(stored["verified"], true);
        assert_eq!(stored["published"], "2026-01-02");
        drop(tx);
        let mut private = note.clone();
        private["to"] = json!([]);
        let mut impostor = note.clone();
        impostor["attributedTo"] = json!("https://impostor.example/users/a");
        let mut other_id = note.clone();
        other_id["id"] = json!(format!("{author}/different"));
        for invalid in [private, impostor, other_id] {
            assert!(
                reposts::store_public_note(&state, "unused", &id, &invalid)
                    .await
                    .is_err()
            );
        }
        toasty::sql::statement("UPDATE apub_remote_posts SET deleted_at=now() WHERE id=$1")
            .bind(id.as_str())
            .exec(&mut db)
            .await?;
        reposts::store_public_note(&state, "unused", &id, &note).await?;
        let mut tx = db.transaction().await?;
        assert_eq!(one(&mut tx,"SELECT json_build_object('deleted',deleted_at IS NOT NULL)::text FROM apub_remote_posts WHERE id=$1",&[&id]).await?["deleted"],true);
        Ok(())
    }
}
