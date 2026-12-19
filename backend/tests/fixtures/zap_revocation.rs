use super::*;

#[tokio::test]
#[ignore = "requires migrated PostgreSQL"]
async fn pending_operation_cannot_cross_reconsent_or_republication() -> anyhow::Result<()> {
    let config = crate::config::Config::from_env();
    let mut db = crate::db::init_db(&config.database_url).await?;
    let source = db.clone();
    let id = uuid::Uuid::new_v4().to_string();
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
    let authorize = || OutboundAuthorization::load(&source, &ZapTransport, &id, &id, &id);
    let wrong_version = serde_json::from_value(json!({
        "version": "another-version",
        "url": "https://example.org",
        "method": "GET",
    }))?;
    assert!(matches!(
        zap::network(&ZapTransport, authorize().await?, wrong_version).await,
        Err(AppError::NotFound(_))
    ));

    let old = authorize().await?;
    old.recheck(&ZapTransport).await?;
    toasty::sql::statement("DELETE FROM zap_consents WHERE app_id=$1")
        .bind(id.as_str())
        .exec(&mut db)
        .await?;
    assert!(matches!(
        old.recheck(&ZapTransport).await,
        Err(AppError::NotFound(_))
    ));
    toasty::sql::statement("INSERT INTO zap_consents(app_id,version_id,user_id) VALUES($1,$1,$1)")
        .bind(id.as_str())
        .exec(&mut db)
        .await?;
    let current = authorize().await?;
    assert!(matches!(
        old.recheck(&ZapTransport).await,
        Err(AppError::NotFound(_))
    ));
    current.recheck(&ZapTransport).await?;
    toasty::sql::statement("UPDATE zap_releases SET release_id=gen_random_uuid() WHERE app_id=$1")
        .bind(id.as_str())
        .exec(&mut db)
        .await?;
    assert!(matches!(
        current.recheck(&ZapTransport).await,
        Err(AppError::NotFound(_))
    ));
    let before_disable = authorize().await?;
    super::super::test_reapprove(&mut db, &id).await?;
    assert!(matches!(
        before_disable.recheck(&ZapTransport).await,
        Err(AppError::NotFound(_))
    ));
    authorize().await?;
    Ok(())
}
