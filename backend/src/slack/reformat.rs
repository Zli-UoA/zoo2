use citadel_core::MessageMaintenance as _;
use citadel_slack::{
    Error,
    reformat::{self, MessageMaintenance},
};

use crate::error::AppError;

pub use citadel_slack::reformat::{Change, Options, Report};

struct Messages;

impl MessageMaintenance for Messages {
    async fn suppress_app_events(&self, tx: &mut toasty::Transaction<'_>) -> Result<(), Error> {
        super::worker::suppress_app_events(tx)
            .await
            .map_err(|error| match error {
                AppError::Database(error) => Error::Database(error),
                AppError::NotFound(error) => Error::NotFound(error),
                AppError::Internal(error) => Error::Internal(error),
                error => Error::Internal(error.into()),
            })
    }

    async fn reformat_message(
        &self,
        tx: &mut toasty::Transaction<'_>,
        id: &str,
        original: &str,
        formatted: &str,
    ) -> Result<bool, Error> {
        Ok(tx.reformat_message(id, original, formatted).await?)
    }

    async fn restore_message(
        &self,
        tx: &mut toasty::Transaction<'_>,
        id: &str,
        formatted: &str,
        original: &str,
    ) -> Result<bool, Error> {
        Ok(tx.restore_message(id, formatted, original).await?)
    }
}

pub async fn run(
    db: &toasty::Db,
    options: &Options,
    on_change: impl FnMut(&Change) -> std::io::Result<()>,
) -> Result<Report, AppError> {
    reformat::run(db, &Messages, options, on_change)
        .await
        .map_err(Into::into)
}

pub async fn restore(db: &toasty::Db, changes: &[Change]) -> Result<usize, AppError> {
    reformat::restore(db, &Messages, changes)
        .await
        .map_err(Into::into)
}
