#[cfg(test)]
mod tests {
    use crate::activitypub::*;
    use citadel_federation::activitypub::outbox::*;
    use std::time::Instant;

    #[tokio::test]
    #[ignore = "requires a migrated PostgreSQL database"]
    async fn gone_recheck_retires_only_the_observed_version() -> anyhow::Result<()> {
        let config = crate::config::Config::from_env();
        let mut db = crate::db::init_db(&config.database_url).await?;
        let actor = format!("https://{}.test/actor", uuid::Uuid::new_v4());
        let id = format!("{actor}/posts/1");
        toasty::sql::statement("INSERT INTO apub_actors(id,inbox,followers_url,user_name,display_name,key_id,public_key) VALUES($1,$1,$1,'remote','Remote',$1,'dummy')")
            .bind(actor.as_str()).exec(&mut db).await?;
        toasty::sql::statement("INSERT INTO apub_remote_posts(id,actor_id,content,visibility,published,updated_at,origin_verified) VALUES($1,$2,'history','public','2026-01-01','2026-01-02',true)")
            .bind(id.as_str()).bind(actor.as_str()).exec(&mut db).await?;
        let state = worker_context(&db);
        let version = cached_public_notes(&state, &actor).await?[0]["row_version"]
            .as_str()
            .unwrap()
            .to_owned();
        let mut writer = state.db.clone();
        toasty::sql::statement(
            "UPDATE apub_remote_posts SET content='edited',visibility='unlisted' WHERE id=$1",
        )
        .bind(id.as_str())
        .exec(&mut writer)
        .await?;
        retire_cached(&state, &actor, &id, &version).await?;
        let visible = cached_visible_notes(&state, &json!([id]).to_string()).await?;
        assert_eq!(visible.len(), 1);
        let current = string(&visible[0], "row_version")?;
        retire_cached(&state, &actor, &id, current).await?;
        assert!(
            cached_visible_notes(&state, &json!([id]).to_string())
                .await?
                .is_empty()
        );
        let mut db = state.db.clone();
        let mut tx = db.transaction().await?;
        one(
            &mut tx,
            "SELECT '{}'::text FROM apub_remote_tombstones WHERE id=$1 AND actor_id=$2",
            &[&id, &actor],
        )
        .await?;
        Ok(())
    }

    #[tokio::test]
    #[ignore = "requires a migrated PostgreSQL database"]
    async fn nonpublic_origin_observation_hides_only_matching_current_note() -> anyhow::Result<()> {
        let config = crate::config::Config::from_env();
        let mut db = crate::db::init_db(&config.database_url).await?;
        let actor = format!("https://{}.test/actor", uuid::Uuid::new_v4());
        let id = format!("{actor}/posts/1");
        toasty::sql::statement("INSERT INTO apub_actors(id,inbox,followers_url,user_name,display_name,key_id,public_key) VALUES($1,$1,$1,'remote','Remote',$1,'dummy')")
            .bind(actor.as_str()).exec(&mut db).await?;
        toasty::sql::statement("INSERT INTO apub_remote_posts(id,actor_id,content,visibility,published,updated_at,origin_verified) VALUES($1,$2,'history','public','2026-01-01','2026-01-02',true)")
            .bind(id.as_str()).bind(actor.as_str()).exec(&mut db).await?;
        let state = worker_context(&db);
        let mut note = json!({"id":id,"type":"Note","attributedTo":actor,"published":"2026-01-01T00:00:00Z","to":[format!("{actor}/followers")]});
        observe_note(&state, "unused", &actor, &id, &note).await?;
        note["updated"] = json!("2026-01-02T00:00:00Z");
        note["id"] = json!(format!("{id}/wrong"));
        observe_note(&state, "unused", &actor, &id, &note).await?;
        assert_eq!(cached_public_notes(&state, &actor).await?.len(), 1);
        note["id"] = json!(id);
        observe_note(&state, "unused", &actor, &id, &note).await?;
        assert!(cached_public_notes(&state, &actor).await?.is_empty());
        Ok(())
    }

    #[tokio::test]
    #[ignore = "requires a migrated PostgreSQL database"]
    async fn unlisted_refresh_preserves_receipts_and_rejects_delayed_inbox_update()
    -> anyhow::Result<()> {
        let config = crate::config::Config::from_env();
        let mut db = crate::db::init_db(&config.database_url).await?;
        let actor = format!("https://{}.test/actor", uuid::Uuid::new_v4());
        let id = format!("{actor}/posts/1");
        let user = uuid::Uuid::new_v4().to_string();
        crate::core_fixtures::user(&mut db, &user, &user).await?;
        toasty::sql::statement("INSERT INTO apub_actors(id,inbox,followers_url,user_name,display_name,key_id,public_key) VALUES($1,$1,$1,'remote','Remote',$1,'dummy')")
            .bind(actor.as_str()).exec(&mut db).await?;
        toasty::sql::statement("INSERT INTO apub_follows(user_id,actor_id,direction,activity_id,accepted) VALUES($1,$2,'outgoing',$2,true)")
            .bind(user.as_str()).bind(actor.as_str()).exec(&mut db).await?;
        toasty::sql::statement("INSERT INTO apub_remote_posts(id,actor_id,content,visibility,published,updated_at,origin_verified) VALUES($1,$2,'listed','public','2026-01-01','2026-01-01',true)")
            .bind(id.as_str()).bind(actor.as_str()).exec(&mut db).await?;
        toasty::sql::statement("INSERT INTO apub_remote_recipients(post_id,user_id) VALUES($1,$2)")
            .bind(id.as_str())
            .bind(user.as_str())
            .exec(&mut db)
            .await?;
        toasty::sql::statement("INSERT INTO apub_quote_originals(id,actor_id,content,published,updated_at,emojis,media,superseded,superseded_by_public,observed_audience) SELECT id,actor_id,content,published,updated_at,'[]','[]',true,true,'public' FROM apub_remote_posts WHERE id=$1")
            .bind(id.as_str()).exec(&mut db).await?;
        let state = worker_context(&db.clone());
        let mut note = json!({"id":id,"type":"Note","attributedTo":actor,"published":"2026-01-01T00:00:00Z","updated":"2026-01-01T00:00:00Z","cc":[PUBLIC],"content":"unlisted version"});
        note["attributedTo"] = json!({"id":actor});
        note["updated"] = json!("2026-01-03T00:00:00Z");
        let mut oversized = note.clone();
        oversized["content"] = json!("x".repeat(129 * 1024));
        assert!(matches!(
            observe_note(&state, &user, &actor, &id, &oversized).await,
            Err(citadel_federation::Error::BadRequest(_))
        ));
        assert!(cached_public_notes(&state, &actor).await?.is_empty());
        assert_eq!(
            cached_pending_notes(&state, &actor, MAX_NOTES).await?[0]["id"],
            id
        );
        let mut stale_unlisted = note.clone();
        stale_unlisted["updated"] = json!("2026-01-02T00:00:00Z");
        observe_note(&state, &user, &actor, &id, &stale_unlisted).await?;
        let remote_actor = json!({"id":actor,"followers_url":actor});
        let stale_update = json!({"id":format!("{actor}/updates/stale-unlisted"),"type":"Update","actor":actor,"object":stale_unlisted});
        inbox::receive_verified(&state, &user, &remote_actor, &stale_update).await?;
        assert_eq!(
            cached_pending_notes(&state, &actor, MAX_NOTES).await?[0]["id"],
            id
        );
        let later_pending = format!("{id}/later");
        toasty::sql::statement("INSERT INTO apub_remote_posts(id,actor_id,content,visibility,published,updated_at,origin_verified,origin_unlisted_at) VALUES($1,$2,'old','public','2026-01-01','2026-01-01',true,'2026-01-04')")
            .bind(later_pending.as_str()).bind(actor.as_str()).exec(&mut db).await?;
        let first_pending = cached_pending_notes(&state, &actor, 1).await?;
        assert_eq!(first_pending.len(), 1);
        assert_eq!(first_pending[0]["id"], id);
        assert_eq!(cached_pending_notes(&state, &actor, 1).await?[0]["id"], id);
        advance_pending_cursor(&actor, string(&first_pending[0], "pending_at")?, &id);
        assert_eq!(
            cached_pending_notes(&state, &actor, 1).await?[0]["id"],
            later_pending
        );
        let last_pending = cached_pending_notes(&state, &actor, 1).await?;
        advance_pending_cursor(
            &actor,
            string(&last_pending[0], "pending_at")?,
            &later_pending,
        );
        assert_eq!(cached_pending_notes(&state, &actor, 1).await?[0]["id"], id);
        observe_note(&state, &user, &actor, &id, &note).await?;
        assert!(cached_public_notes(&state, &actor).await?.is_empty());
        let snapshot = |version: &str, audience: &str| {
            json!({
                "id": id, "type": "Note", "attributedTo": actor, "published": "2026-01-01T00:00:00Z",
                "updated": version, "to": [audience], "content": "newer"
            })
        };
        {
            let mut tx = db.transaction().await?;
            let row = one(&mut tx, "SELECT json_build_object('content',p.content,'visibility',p.visibility,'hidden',r.post_deleted)::text FROM apub_remote_posts p JOIN apub_remote_recipients r ON r.post_id=p.id WHERE p.id=$1 AND r.user_id=$2", &[&id,&user]).await?;
            assert_eq!(row["content"], "unlisted version");
            assert_eq!(row["visibility"], "unlisted");
            assert_eq!(row["hidden"], false);
        }
        toasty::sql::statement("INSERT INTO apub_remote_posts(id,actor_id,content,visibility,published,updated_at)
            SELECT $1||'/unverified/'||n,$2,'unverified','unlisted','2026-01-01','2026-01-01' FROM generate_series(1,24) n")
            .bind(id.as_str()).bind(actor.as_str()).exec(&mut db).await?;
        let mut displayed: Vec<_> = (1..=24).map(|n| format!("{id}/unverified/{n}")).collect();
        displayed.push(id.clone());
        let eligible = cached_visible_notes(&state, &json!(displayed).to_string()).await?;
        assert_eq!(eligible.len(), 1);
        assert_eq!(select_rechecks(eligible, MAX_NOTES)[0]["id"], id);
        let mut old_public = snapshot("2026-01-01T00:00:00Z", PUBLIC);
        old_public["content"] = json!("listed");
        observe_note(&state, &user, &actor, &id, &old_public).await?;
        assert!(cached_public_notes(&state, &actor).await?.is_empty());
        let remote = json!({"id":actor,"followers_url":actor});
        let old_update = json!({"id":format!("{actor}/updates/old-public"),"type":"Update","actor":actor,"object":old_public});
        inbox::receive_verified(&state, &user, &remote, &old_update).await?;
        {
            let mut tx = db.transaction().await?;
            one(&mut tx, "SELECT '{}'::text FROM apub_remote_posts WHERE id=$1 AND visibility='unlisted' AND NOT audience_hidden", &[&id]).await?;
        }
        let mut edited = snapshot("2026-01-04T00:00:00Z", &actor);
        edited["cc"] = json!([PUBLIC]);
        let edit = json!({"id":format!("{actor}/updates/ordinary"),"type":"Update","actor":actor,"object":edited});
        inbox::receive_verified(&state, &user, &remote, &edit).await?;
        {
            let mut tx = db.transaction().await?;
            one(&mut tx, "SELECT '{}'::text FROM apub_remote_posts p JOIN apub_remote_recipients r ON r.post_id=p.id WHERE p.id=$1 AND r.user_id=$2 AND p.visibility='unlisted' AND p.content='newer' AND NOT r.post_deleted", &[&id,&user]).await?;
            assert!(
                reposts::remote_repost_target(&mut tx, &id, true)
                    .await?
                    .is_some()
            );
        }
        let coeval_private = snapshot("2026-01-04T00:00:00Z", &actor);
        let update = json!({"id":format!("{actor}/updates/coeval"),"type":"Update","actor":actor,"object":coeval_private});
        inbox::receive_verified(&state, &user, &remote, &update).await?;
        {
            let mut tx = db.transaction().await?;
            one(
                &mut tx,
                "SELECT '{}'::text FROM apub_remote_posts WHERE id=$1 AND audience_hidden",
                &[&id],
            )
            .await?;
        }
        let mut replay = snapshot("2026-01-04T00:00:00Z", &actor);
        replay["cc"] = json!([PUBLIC]);
        let update = json!({"id":format!("{actor}/updates/replay"),"type":"Update","actor":actor,"object":replay});
        inbox::receive_verified(&state, &user, &remote, &update).await?;
        {
            let mut tx = db.transaction().await?;
            one(
                &mut tx,
                "SELECT '{}'::text FROM apub_remote_posts WHERE id=$1 AND audience_hidden",
                &[&id],
            )
            .await?;
        }
        let private = snapshot("2026-01-06T00:00:00Z", &actor);
        observe_note(&state, &user, &actor, &id, &private).await?;
        let mut stale = snapshot("2026-01-05T00:00:00Z", &actor);
        stale["cc"] = json!([PUBLIC]);
        let activity = json!({"id":format!("{actor}/updates/old"),"type":"Update","actor":actor,"object":stale});
        inbox::receive_verified(
            &state,
            &user,
            &json!({"id":actor,"followers_url":actor}),
            &activity,
        )
        .await?;
        let mut tx = db.transaction().await?;
        let row = one(&mut tx, "SELECT json_build_object('body',p.content,'hidden',p.audience_hidden,'receipt_hidden',r.post_deleted)::text FROM apub_remote_posts p JOIN apub_remote_recipients r ON r.post_id=p.id WHERE p.id=$1 AND r.user_id=$2", &[&id,&user]).await?;
        assert_eq!(row["body"], "newer");
        assert_eq!(row["hidden"], true);
        assert_eq!(row["receipt_hidden"], true);
        Ok(())
    }

    #[test]
    fn rechecks_rotate_after_the_cooldown() {
        let prefix = uuid::Uuid::new_v4().to_string();
        let posts: Vec<_> = (0..24)
            .map(|n| json!({"id":format!("{prefix}/{n}")}))
            .collect();
        let first = select_rechecks(posts.clone(), 23);
        assert_eq!(first.len(), 23);
        // Simulate each previously selected ID becoming eligible again.
        {
            let mut recent = RECENT.lock().unwrap();
            for post in &first {
                let key = format!("note:{}", post["id"].as_str().unwrap());
                recent.insert(key, Instant::now() - COOLDOWN);
            }
        }
        let next = select_rechecks(posts.clone(), 23);
        assert_eq!(next.len(), 23);
        assert_eq!(next[0], posts[23]);
    }

    #[test]
    fn resolves_only_the_requested_create_and_its_own_origin() {
        let actor = "https://remote.example/users/alice";
        let activity = "https://remote.example/activities/1";
        let id = "https://remote.example/notes/1";
        let mut document = json!({"id":activity,"type":"Create","actor":actor,"object":id});
        assert_eq!(referenced_note(&document, actor, activity), Some(id));
        assert_eq!(referenced_note(&document, actor, id), None);
        document["object"] = json!("https://elsewhere.example/notes/1");
        assert_eq!(referenced_note(&document, actor, activity), None);
        document["actor"] = json!("https://remote.example/users/bob");
        document["object"] = json!(id);
        assert_eq!(referenced_note(&document, actor, activity), None);
    }

    #[test]
    fn selects_only_same_origin_note_candidates() {
        let actor = "https://remote.example/users/alice";
        let id = "https://remote.example/notes/1";
        assert_eq!(
            note_id(
                &json!({"type":"Create","actor":actor,"object":{"id":id}}),
                actor
            ),
            Some(id)
        );
        assert_eq!(note_id(&json!(id), actor), Some(id));
        assert_eq!(
            note_id(&json!({"type":"Announce","actor":actor,"object":id}), actor),
            None
        );
        assert_eq!(
            note_id(&json!({"type":"Create","actor":"other","object":id}), actor),
            None
        );
        assert_eq!(
            note_id(&json!("https://another.example/notes/1"), actor),
            None
        );
    }
}
