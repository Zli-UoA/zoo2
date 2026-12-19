use super::*;

#[tokio::test]
#[ignore = "requires migrated PostgreSQL"]
async fn pending_operation_cannot_cross_reconsent_or_republication() -> anyhow::Result<()> {
    let config = crate::config::Config::from_env();
    let mut db = crate::db::init_db(&config.database_url).await?;
    let state = AppState::new(db.clone(), config);
    let id = uuid::Uuid::new_v4().to_string();
    let user = AuthUser {
        id: id.clone(),
        user_name: id.clone(),
        display_name: id.clone(),
    };
    crate::auth::test_actor(&mut db, &id).await?;
    let mut tx = db.transaction().await?;
    super::super::test_ui_installation(&mut tx, &id).await?;
    for sql in [
        "INSERT INTO zap_versions(app_id,id,label,definition,status) VALUES($1,$1,$1,'{\"manifest\":{\"api\":2,\"entry\":\"index.html\",\"bytes\":1,\"sha256\":\"\"}}','approved')",
        "INSERT INTO zap_releases(app_id,version_id,installation_revision) VALUES($1,$1,1)",
        "INSERT INTO zap_consents(app_id,version_id,user_id) VALUES($1,$1,$1)",
    ] {
        toasty::sql::statement(sql)
            .bind(id.as_str())
            .exec(&mut tx)
            .await?;
    }
    tx.commit().await?;
    let authorize = || live_manifest(&state, &user, &id, &id);
    let (_, old) = authorize().await?;
    recheck(&state, &user, &id, &id, &old).await?;
    toasty::sql::statement("DELETE FROM zap_consents WHERE app_id=$1")
        .bind(id.as_str())
        .exec(&mut db)
        .await?;
    assert!(matches!(
        recheck(&state, &user, &id, &id, &old).await,
        Err(AppError::NotFound(_))
    ));
    toasty::sql::statement("INSERT INTO zap_consents(app_id,version_id,user_id) VALUES($1,$1,$1)")
        .bind(id.as_str())
        .exec(&mut db)
        .await?;
    let (_, current) = authorize().await?;
    assert!(matches!(
        recheck(&state, &user, &id, &id, &old).await,
        Err(AppError::NotFound(_))
    ));
    recheck(&state, &user, &id, &id, &current).await?;
    toasty::sql::statement("UPDATE zap_releases SET release_id=gen_random_uuid() WHERE app_id=$1")
        .bind(id.as_str())
        .exec(&mut db)
        .await?;
    assert!(matches!(
        recheck(&state, &user, &id, &id, &current).await,
        Err(AppError::NotFound(_))
    ));
    let (_, before_disable) = authorize().await?;
    super::super::test_reapprove(&mut db, &id).await?;
    assert!(matches!(
        recheck(&state, &user, &id, &id, &before_disable).await,
        Err(AppError::NotFound(_))
    ));
    authorize().await?;
    Ok(())
}
