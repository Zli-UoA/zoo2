use std::sync::Arc;

use crate::auth::Authenticate;
use crate::{
    S3Config, SlackConfig,
    ports::{Host, with_host},
};
use axum::{Router, extract::Request, middleware};

#[derive(Clone)]
pub struct WorkerState {
    pub(crate) db: toasty::Db,
    pub(crate) s3_client: aws_sdk_s3::Client,
    pub(crate) config: WorkerSettings,
}

#[derive(Clone)]
pub(crate) struct WorkerSettings {
    pub(crate) s3: S3Config,
    pub(crate) slack: SlackConfig,
    pub(crate) dev_auth_enabled: bool,
}

impl WorkerState {
    pub fn new(
        db: toasty::Db,
        s3_client: aws_sdk_s3::Client,
        s3: S3Config,
        slack: SlackConfig,
        dev_auth_enabled: bool,
    ) -> Self {
        Self {
            db,
            s3_client,
            config: WorkerSettings {
                s3,
                slack,
                dev_auth_enabled,
            },
        }
    }
}

#[derive(Clone)]
pub(crate) struct AppState {
    worker: WorkerState,
    pub(crate) authenticate: Arc<dyn Authenticate>,
}

impl std::ops::Deref for AppState {
    type Target = WorkerState;
    fn deref(&self) -> &Self::Target {
        &self.worker
    }
}

impl AppState {
    pub(crate) fn worker_state(&self) -> WorkerState {
        let mut worker = self.worker.clone();
        worker.config.slack.client_id = None;
        worker.config.slack.client_secret = None;
        worker.config.slack.signing_secret = None;
        worker.config.slack.oauth_redirect_url = None;
        worker
    }
}

pub(crate) fn with_host_layer<S: Clone + Send + Sync + 'static>(
    router: Router<S>,
    host: &'static dyn Host,
) -> Router<S> {
    router.layer(middleware::from_fn(
        move |request: Request, next: middleware::Next| async move {
            with_host(host, next.run(request)).await
        },
    ))
}

pub fn router<S: Clone + Send + Sync + 'static>(
    worker: WorkerState,
    authenticate: Arc<dyn Authenticate>,
    host: &'static dyn Host,
) -> Router<S> {
    with_host_layer(
        Router::new()
            .merge(crate::api_import::router())
            .merge(crate::import::router())
            .merge(crate::link::router())
            .layer(middleware::map_response(move |response| {
                host.no_store(response)
            }))
            .merge(crate::events::router()),
        host,
    )
    .with_state(AppState {
        worker,
        authenticate,
    })
}
