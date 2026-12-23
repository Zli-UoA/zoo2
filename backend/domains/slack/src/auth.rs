use crate::{Error, ports::host, state::AppState};
use axum::{
    extract::FromRequestParts,
    http::{HeaderMap, request::Parts},
};

#[async_trait::async_trait]
pub trait Authenticate: Send + Sync {
    async fn user_id(&self, headers: &HeaderMap) -> Result<String, Error>;
}

pub(crate) struct AuthUser {
    pub(crate) id: String,
}

impl FromRequestParts<AppState> for AuthUser {
    type Rejection = Error;
    async fn from_request_parts(
        parts: &mut Parts,
        state: &AppState,
    ) -> Result<Self, Self::Rejection> {
        Ok(Self {
            id: state.authenticate.user_id(&parts.headers).await?,
        })
    }
}

pub(crate) mod rbac {
    pub(crate) async fn is_workspace_admin(
        tx: &mut toasty::Transaction<'_>,
        user: &str,
        dev_auth_enabled: bool,
    ) -> Result<bool, crate::Error> {
        crate::ports::host()?
            .is_workspace_admin(tx, user, dev_auth_enabled)
            .await
    }
}

pub(crate) fn sanitize_for_user_name(candidate: &str, fallback: &str) -> String {
    host()
        .map(|h| h.sanitize_user_name(candidate, fallback))
        .unwrap_or_else(|_| fallback.to_string())
}
pub(crate) fn sanitize_for_display_name(candidate: &str, fallback: &str) -> String {
    host()
        .map(|h| h.sanitize_display_name(candidate, fallback))
        .unwrap_or_else(|_| fallback.to_string())
}
pub(crate) fn is_mention_boundary(value: char) -> bool {
    host().is_ok_and(|h| h.is_mention_boundary(value))
}
