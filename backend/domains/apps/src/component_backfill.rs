use toasty::{Result, Transaction};

pub async fn backfill_unfurl_components(
    tx: &mut Transaction<'_>,
    key: &str,
    components: &str,
) -> Result<u64> {
    toasty::sql::statement(
        "UPDATE app_link_unfurls SET components=$2
         WHERE message_id=$1::jsonb->>0 AND installation_id=$1::jsonb->>1
           AND url=$1::jsonb->>2 AND components IS NULL",
    )
    .bind(key)
    .bind(components)
    .exec(tx)
    .await
}

pub async fn backfill_ui_document(
    tx: &mut Transaction<'_>,
    id: &str,
    document: &str,
) -> Result<u64> {
    toasty::sql::statement(
        "UPDATE app_ui SET document=$2 WHERE id=$1 AND NOT document::jsonb ? 'components'",
    )
    .bind(id)
    .bind(document)
    .exec(tx)
    .await
}

/// Restore only rows that still hold the backfilled value.
pub async fn restore_unfurl_components(
    tx: &mut Transaction<'_>,
    key: &str,
    backfilled: &str,
) -> Result<u64> {
    toasty::sql::statement(
        "UPDATE app_link_unfurls SET components=NULL
         WHERE message_id=$1::jsonb->>0 AND installation_id=$1::jsonb->>1
           AND url=$1::jsonb->>2 AND components=$2",
    )
    .bind(key)
    .bind(backfilled)
    .exec(tx)
    .await
}

pub async fn restore_ui_document(
    tx: &mut Transaction<'_>,
    id: &str,
    backfilled: &str,
    old: &str,
) -> Result<u64> {
    toasty::sql::statement("UPDATE app_ui SET document=$3 WHERE id=$1 AND document=$2")
        .bind(id)
        .bind(backfilled)
        .bind(old)
        .exec(tx)
        .await
}
