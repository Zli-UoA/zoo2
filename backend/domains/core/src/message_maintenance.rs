use std::future::Future;
use toasty::{Error, Transaction, sql};

/// Content maintenance for already imported messages. The caller owns the
/// transaction, backup and App event suppression.
pub trait MessageMaintenance {
    /// Replace only the original, unedited content of a live plain message.
    fn reformat_message(
        &mut self,
        id: &str,
        original: &str,
        formatted: &str,
    ) -> impl Future<Output = Result<bool, Error>> + Send;

    /// Restore the original content if the stored content still matches the backup.
    fn restore_message(
        &mut self,
        id: &str,
        formatted: &str,
        original: &str,
    ) -> impl Future<Output = Result<bool, Error>> + Send;
}

impl MessageMaintenance for Transaction<'_> {
    async fn reformat_message(
        &mut self,
        id: &str,
        original: &str,
        formatted: &str,
    ) -> Result<bool, Error> {
        let updated = sql::query("UPDATE messages SET content=$2 \
                     WHERE id=$1 AND content=$3 AND revision=0 AND card IS NULL AND components IS NULL AND deleted_at IS NULL \
                     RETURNING json_build_object('ok',true)::text")
            .bind(id)
            .bind(formatted)
            .bind(original)
            .exec(self)
            .await?;
        Ok(!updated.is_empty())
    }

    async fn restore_message(
        &mut self,
        id: &str,
        formatted: &str,
        original: &str,
    ) -> Result<bool, Error> {
        let updated = sql::query(
            "UPDATE messages SET content=$2 WHERE id=$1 AND content=$3 \
                 RETURNING json_build_object('ok',true)::text",
        )
        .bind(id)
        .bind(original)
        .bind(formatted)
        .exec(self)
        .await?;
        Ok(!updated.is_empty())
    }
}
