use std::sync::Arc;

use connectrpc::{
    ConnectError, ConnectRpcService, Encodable, Limits, RequestContext, Response, ServiceRequest,
    ServiceResult,
};
use zoo_rpc::proto::zoo::session::v1::{
    GetBootstrapRequest, GetBootstrapResponse, SessionService, SessionUser,
};

use crate::{auth::AuthUser, state::AppState};

pub(super) fn service(state: AppState) -> ConnectRpcService {
    connectrpc::Router::new()
        .add_service(Arc::new(Session(state)))
        .into_axum_service()
        .with_limits(
            Limits::default()
                .with_max_request_body_size(4096)
                .with_max_message_size(4096),
        )
}

struct Session(AppState);

impl SessionService for Session {
    async fn get_bootstrap<'a>(
        &'a self,
        ctx: RequestContext,
        _: ServiceRequest<'_, GetBootstrapRequest>,
    ) -> ServiceResult<impl Encodable<GetBootstrapResponse> + Send + use<'a>> {
        let actor = AuthUser::from_headers(ctx.headers(), &self.0)
            .await
            .map_err(ConnectError::from)?;
        let me = super::users::bootstrap_user(&self.0, &actor)
            .await
            .map_err(ConnectError::from)?;
        let user = SessionUser {
            id: me.user.id,
            user_name: me.user.user_name,
            display_name: me.user.display_name,
            is_bot: me.user.is_bot,
            created_at: me.user.created_at,
            updated_at: me.user.updated_at,
            is_admin: me.is_admin,
            ..Default::default()
        };
        Ok(Response::new(GetBootstrapResponse {
            self_: user.into(),
            ..Default::default()
        })
        .with_header("cache-control", "private, no-store"))
    }
}
