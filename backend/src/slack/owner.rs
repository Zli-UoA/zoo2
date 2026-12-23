use citadel_slack::{
    Error,
    owner::{self, ChannelOwnership},
};
use toasty::Transaction;

use crate::{
    apps::{one, query},
    core_import,
    error::AppError,
    routes::e2ee_channels,
};

struct Channels;

impl ChannelOwnership for Channels {
    async fn lock_links(&self, tx: &mut Transaction<'_>) -> Result<(), Error> {
        Ok(super::link::lock_links(tx).await?)
    }

    async fn suppress_app_events(&self, tx: &mut Transaction<'_>) -> Result<(), Error> {
        Ok(super::worker::suppress_app_events(tx).await?)
    }

    async fn lock_members(&self, tx: &mut Transaction<'_>, joiners: &[&str]) -> Result<(), Error> {
        Ok(e2ee_channels::lock_members_batch(tx, joiners).await?)
    }

    async fn pin_owners(
        &self,
        tx: &mut Transaction<'_>,
        candidates: &str,
    ) -> Result<Vec<String>, Error> {
        Ok(query(tx, core_import::pin_owners(), &[candidates])
            .await?
            .into_iter()
            .filter_map(|row| row["id"].as_str().map(str::to_owned))
            .collect())
    }

    async fn join_archived(
        &self,
        tx: &mut Transaction<'_>,
        team: &str,
        slack_channel: &str,
        locked: &str,
        joiners: &str,
    ) -> Result<(), Error> {
        one(
            tx,
            core_import::join_archived(),
            &[team, slack_channel, locked, joiners],
        )
        .await?;
        Ok(())
    }

    async fn set_owner(
        &self,
        tx: &mut Transaction<'_>,
        team: &str,
        slack_channel: &str,
        locked: &str,
    ) -> Result<i64, Error> {
        let changed = one(tx, core_import::set_owner(), &[team, slack_channel, locked]).await?;
        Ok(changed["changed"].as_i64().unwrap_or_default())
    }

    async fn archive_channels(
        &self,
        tx: &mut Transaction<'_>,
        pairs: &str,
        team: &str,
        job: &str,
        token: &str,
    ) -> Result<usize, Error> {
        Ok(query(
            tx,
            core_import::archive_channels(),
            &[pairs, team, job, token],
        )
        .await?
        .len())
    }
}

pub(crate) async fn record_creator(
    tx: &mut Transaction<'_>,
    team: &str,
    slack_channel: &str,
    creator: &str,
) -> Result<(), AppError> {
    Ok(owner::record_creator(tx, team, slack_channel, creator, core_import::restricted()).await?)
}

pub async fn apply(
    tx: &mut Transaction<'_>,
    team: &str,
    slack_channel: &str,
) -> Result<i64, AppError> {
    Ok(owner::apply(tx, &Channels, team, slack_channel).await?)
}

pub(crate) async fn archive_and_apply(
    tx: &mut Transaction<'_>,
    team: &str,
    archive: &[(&str, &str)],
    job: &str,
    token: &str,
) -> Result<i64, AppError> {
    Ok(owner::archive_and_apply(tx, &Channels, team, archive, job, token).await?)
}
