#[cfg(test)]
mod tests {
    use crate::activitypub::*;
    use citadel_federation::activitypub::note_identity::*;
    #[test]
    fn origin_proof_requires_exact_note_and_same_origin_author() {
        let id = "https://remote.example/notes/1";
        assert!(
            Proof::from_note(
                &json!({"id":id,"type":"Note","attributedTo":"https://remote.example/users/b"}),
                id
            )
            .unwrap()
            .matches(id, "https://remote.example/users/b")
        );
        for note in [
            json!({"id":"https://remote.example/notes/2","type":"Note","attributedTo":"https://remote.example/users/b"}),
            json!({"id":id,"type":"Note","attributedTo":"https://other.example/users/b"}),
            json!({"id":id,"type":"Person","attributedTo":"https://remote.example/users/b"}),
        ] {
            assert!(Proof::from_note(&note, id).is_err());
        }
    }
    #[tokio::test]
    #[ignore = "requires migrated PostgreSQL and ACTIVITYPUB_BASE_URL"]
    async fn canonical_origin_recovers_a_note_id_without_transferring_recipient_grants()
    -> anyhow::Result<()> {
        let config = crate::config::Config::from_env();
        let mut db = crate::db::init_db(&config.database_url).await?;
        let state = worker_context(&db.clone());
        let user = uuid::Uuid::new_v4().to_string();
        let impostor = format!("https://remote.example/users/{}", uuid::Uuid::new_v4());
        let real = format!("https://remote.example/users/{}", uuid::Uuid::new_v4());
        let id = format!("https://remote.example/notes/{}", uuid::Uuid::new_v4());
        crate::core_fixtures::user(&mut db, &user, &user).await?;
        for actor in [&impostor, &real] {
            toasty::sql::statement("INSERT INTO apub_actors(id,inbox,followers_url,user_name,display_name,key_id,public_key) VALUES($1,$1,$1,'peer','Peer',$1,'test')").bind(actor.as_str()).exec(&mut db).await?;
        }
        toasty::sql::statement("INSERT INTO apub_remote_posts(id,actor_id,content,visibility,published,updated_at) VALUES($1,$2,'Impostor','public',now(),now())").bind(id.as_str()).bind(impostor.as_str()).exec(&mut db).await?;
        toasty::sql::statement("INSERT INTO apub_remote_recipients(post_id,user_id) VALUES($1,$2)")
            .bind(id.as_str())
            .bind(user.as_str())
            .exec(&mut db)
            .await?;
        let activity = json!({"type":"Create","actor":real,"object":{"id":id,"type":"Note","attributedTo":real}});
        let canonical = json!({"id":id,"type":"Note","attributedTo":real});
        let expected_id = id.clone();
        let proof = proof_with_fetch(&state, &activity, |url| async move {
            assert_eq!(url, expected_id);
            Ok(canonical)
        })
        .await?
        .unwrap();
        let mut tx = db.transaction().await?;
        assert!(reconcile(&WORKER, &mut tx, &id, &real, Some(&proof)).await?);
        assert!(
            query(
                &mut tx,
                "SELECT '{}'::text FROM apub_remote_recipients WHERE post_id=$1",
                &[&id]
            )
            .await?
            .is_empty()
        );
        toasty::sql::statement("INSERT INTO apub_remote_posts(id,actor_id,content,visibility,published,updated_at,origin_verified) VALUES($1,$2,'Real','public',now(),now(),true)").bind(id.as_str()).bind(real.as_str()).exec(&mut tx).await?;
        tx.commit().await?;
        let forged = json!({"type":"Create","actor":impostor,"object":{"id":id,"type":"Note","attributedTo":impostor}});
        assert!(
            proof_with_fetch(&state, &forged, |_| async {
                panic!("verified origin ownership must not be replaced by another Actor")
            })
            .await
            .is_err()
        );
        let mut tx = db.transaction().await?;
        let proof = Proof::from_note(&json!({"id":id,"type":"Note","attributedTo":impostor}), &id)?;
        assert!(
            reconcile(&WORKER, &mut tx, &id, &impostor, Some(&proof))
                .await
                .is_err()
        );
        drop(tx);
        toasty::sql::statement("DELETE FROM apub_remote_posts WHERE id=$1")
            .bind(id)
            .exec(&mut db)
            .await?;
        crate::core_fixtures::remove_user(&mut db, &user).await?;
        Ok(())
    }
}
