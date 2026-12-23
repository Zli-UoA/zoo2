pub(crate) use crate::rows::{one, query};
use crate::{Error, auth::AuthUser, ports::host};

pub(crate) async fn human(tx: &mut toasty::Transaction<'_>, user: &AuthUser) -> Result<(), Error> {
    host()?.human(tx, &user.id).await
}

pub(crate) mod events {
    pub(crate) async fn guest(
        tx: &mut toasty::Transaction<'_>,
        user: &str,
    ) -> Result<bool, crate::Error> {
        crate::ports::host()?.guest(tx, user).await
    }
}
