use crate::digest;

pub async fn lock_registration(tx: &mut toasty::Transaction<'_>, id: &str) -> toasty::Result<()> {
    // 登録行を作る前に届いた解除も同じ端末の登録と直列化する。
    toasty::sql::query("SELECT 1::text FROM pg_advisory_xact_lock(hashtextextended($1, 0))")
        .bind(id)
        .exec(tx)
        .await?;
    Ok(())
}

// 履歴表全体を空にする場合と同じく、履歴表、容量行の順でロックする。
pub async fn prune_revocations(tx: &mut toasty::Transaction<'_>) -> toasty::Result<()> {
    toasty::sql::statement("LOCK TABLE apns_revocations IN ROW EXCLUSIVE MODE")
        .exec(tx)
        .await?;
    toasty::sql::query("SELECT id::text FROM apns_revocation_capacity WHERE id FOR UPDATE")
        .exec(tx)
        .await?;
    toasty::sql::statement(
        "WITH expired AS (
             SELECT id FROM apns_revocations
             WHERE revoked_at < (statement_timestamp() AT TIME ZONE 'UTC') - interval '11 minutes'
             ORDER BY revoked_at LIMIT 128 FOR UPDATE SKIP LOCKED
         ) DELETE FROM apns_revocations r USING expired WHERE r.id=expired.id",
    )
    .exec(tx)
    .await?;
    Ok(())
}

pub async fn invalidate_apns_registration(
    db: &mut toasty::Db,
    registration_id: &str,
    revocation_hash: &str,
    invalid_at: jiff::civil::DateTime,
) -> toasty::Result<()> {
    let mut tx = db.transaction().await?;
    lock_registration(&mut tx, registration_id).await?;
    prune_revocations(&mut tx).await?;
    // 失効後に届く登録を拒否し、実際に削除した世代は後のログアウトでも本人と認識する。
    let capability = digest(&format!("{registration_id}:{revocation_hash}"));
    toasty::sql::statement(
        "WITH removed AS (
            DELETE FROM apns_subscriptions WHERE id=$1 AND revocation_hash=$2
              AND created_at <= $3::text::timestamp RETURNING id
         ), markers AS (
            SELECT $1::text AS id UNION ALL SELECT $4::text FROM removed
         )
         INSERT INTO apns_revocations(id,revoked_at,invalidated_at)
         SELECT id, statement_timestamp() AT TIME ZONE 'UTC', $3::text::timestamp FROM markers
         ON CONFLICT (id) DO UPDATE SET revoked_at=EXCLUDED.revoked_at,
             invalidated_at=GREATEST(apns_revocations.invalidated_at, EXCLUDED.invalidated_at)
         WHERE apns_revocations.invalidated_at IS NOT NULL
            OR apns_revocations.revoked_at < (statement_timestamp() AT TIME ZONE 'UTC') - interval '11 minutes'",
    )
    .bind(registration_id)
    .bind(revocation_hash)
    .bind(invalid_at.to_string())
    .bind(capability)
    .exec(&mut tx)
    .await?;
    tx.commit().await?;
    Ok(())
}
