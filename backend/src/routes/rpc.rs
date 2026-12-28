use std::sync::Arc;

use citadel_notify::keywords;
use connectrpc::{
    ConnectError, ConnectRpcService, Encodable, Limits, RequestContext, Response, ServiceRequest,
    ServiceResult,
};
use zoo_rpc::proto::zoo::keywords::v1::{
    GetNotificationKeywordsRequest, GetNotificationKeywordsResponse, KeywordService,
    NotificationKeyword, UpdateNotificationKeywordRequest, UpdateNotificationKeywordResponse,
    update_notification_keyword_request::ChangeView,
};
use zoo_rpc::proto::zoo::session::v1::{
    GetBootstrapRequest, GetBootstrapResponse, SessionService, SessionUser,
};

use crate::{auth::AuthUser, error::AppError, state::AppState};

pub(super) fn service(state: AppState) -> ConnectRpcService {
    connectrpc::Router::new()
        .add_service(Arc::new(Keywords(state.clone())))
        .add_service(Arc::new(Session(state)))
        .into_axum_service()
        .with_limits(
            Limits::default()
                .with_max_request_body_size(4096)
                .with_max_message_size(4096),
        )
}

struct Session(AppState);

struct Keywords(AppState);

fn keyword_messages(items: Vec<keywords::Keyword>) -> Vec<NotificationKeyword> {
    items
        .into_iter()
        .map(|item| NotificationKeyword {
            keyword: item.keyword,
            in_app_only: item.in_app_only,
            ..Default::default()
        })
        .collect()
}

impl KeywordService for Keywords {
    async fn get_notification_keywords<'a>(
        &'a self,
        ctx: RequestContext,
        _: ServiceRequest<'_, GetNotificationKeywordsRequest>,
    ) -> ServiceResult<impl Encodable<GetNotificationKeywordsResponse> + Send + use<'a>> {
        let actor = AuthUser::from_headers(ctx.headers(), &self.0).await?;
        let items = keywords::list(&mut self.0.db.clone(), &actor.id)
            .await
            .map_err(AppError::from)?;
        Ok(Response::new(GetNotificationKeywordsResponse {
            keywords: keyword_messages(items),
            ..Default::default()
        })
        .with_header("cache-control", "private, no-store"))
    }

    async fn update_notification_keyword<'a>(
        &'a self,
        ctx: RequestContext,
        request: ServiceRequest<'_, UpdateNotificationKeywordRequest>,
    ) -> ServiceResult<impl Encodable<UpdateNotificationKeywordResponse> + Send + use<'a>> {
        let actor = AuthUser::from_headers(ctx.headers(), &self.0).await?;
        let (word, change) = match &request.change {
            Some(ChangeView::Add(item)) => (
                item.keyword,
                keywords::Change::Add {
                    in_app_only: item.in_app_only,
                },
            ),
            Some(ChangeView::SetDelivery(item)) => (
                item.keyword,
                keywords::Change::SetDelivery {
                    in_app_only: item.in_app_only,
                },
            ),
            Some(ChangeView::Remove(word)) => (*word, keywords::Change::Remove),
            None => return Err(ConnectError::invalid_argument("Missing keyword change")),
        };
        let items = keywords::update(&mut self.0.db.clone(), &actor.id, word, change)
            .await
            .map_err(AppError::from)?;
        Ok(Response::new(UpdateNotificationKeywordResponse {
            keywords: keyword_messages(items),
            ..Default::default()
        })
        .with_header("cache-control", "private, no-store"))
    }
}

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
