use std::time::Duration;

use anyhow::{Context, Result};
use connectrpc::client::{BoxFuture, CallOptions, ClientBody, ClientConfig, ClientTransport};
use zoo_rpc::proto::zoo::{
    keywords::v1::{
        GetNotificationKeywordsRequest, KeywordServiceClient, NotificationKeyword as WireKeyword,
        UpdateNotificationKeywordRequest, update_notification_keyword_request::Change,
    },
    session::v1::{GetBootstrapRequest, SessionServiceClient},
};

use super::{ApiClient, Me};
use crate::{
    config::is_secure_transport,
    http::{Credentials, HttpError},
};

/// Reuse the existing connection pool and redirect policy.
#[derive(Clone)]
struct RpcTransport(reqwest::Client);

impl ClientTransport for RpcTransport {
    type ResponseBody = reqwest::Body;
    type Error = reqwest::Error;

    fn send(
        &self,
        request: http::Request<ClientBody>,
    ) -> BoxFuture<'static, Result<http::Response<Self::ResponseBody>, Self::Error>> {
        let http = self.0.clone();
        Box::pin(async move {
            let request = request.map(reqwest::Body::wrap).try_into()?;
            http.execute(request).await.map(Into::into)
        })
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct NotificationKeyword {
    pub word: String,
    pub in_app_only: bool,
}

pub enum KeywordChange {
    Add(NotificationKeyword),
    SetDelivery(NotificationKeyword),
    Remove(String),
}

impl From<NotificationKeyword> for WireKeyword {
    fn from(entry: NotificationKeyword) -> Self {
        Self {
            keyword: entry.word,
            in_app_only: entry.in_app_only,
            ..Default::default()
        }
    }
}

fn rpc_error(error: connectrpc::ConnectError) -> anyhow::Error {
    if error.code == connectrpc::ErrorCode::Unauthenticated {
        HttpError::Unauthorized.into()
    } else {
        error.into()
    }
}

impl ApiClient {
    async fn rpc(&self) -> Result<(RpcTransport, ClientConfig, CallOptions)> {
        let url = url::Url::parse(&format!("{}/api/rpc", self.base_url))?;
        if matches!(&self.credentials, Credentials::Bearer(_)) {
            anyhow::ensure!(is_secure_transport(&url), "Insecure API URL");
        }
        let config = ClientConfig::new(url.as_str().parse()?).proto();
        let options = CallOptions::default().with_timeout(Duration::from_secs(8));
        let options = match &self.credentials {
            Credentials::Dev(id) => options.try_with_header("x-dev-user", id.as_str())?,
            Credentials::Bearer(source) => {
                let mut value =
                    http::HeaderValue::from_str(&format!("Bearer {}", source.bearer().await?))?;
                value.set_sensitive(true);
                options.try_with_header(http::header::AUTHORIZATION, value)?
            }
        };
        Ok((RpcTransport(self.http.clone()), config, options))
    }

    /// The response is the full current list. Each write touches only the specified word.
    pub async fn notification_keywords(
        &self,
        change: Option<KeywordChange>,
    ) -> Result<Vec<NotificationKeyword>> {
        let (http, config, options) = self.rpc().await?;
        let client = KeywordServiceClient::new(http, config);
        let rows = if let Some(change) = change {
            let change = match change {
                KeywordChange::Add(entry) => Change::Add(Box::new(entry.into())),
                KeywordChange::SetDelivery(entry) => Change::SetDelivery(Box::new(entry.into())),
                KeywordChange::Remove(word) => Change::Remove(word),
            };
            let request = UpdateNotificationKeywordRequest {
                change: Some(change),
                ..Default::default()
            };
            client
                .update_notification_keyword_with_options(request, options)
                .await
                .map_err(rpc_error)?
                .into_owned()
                .keywords
        } else {
            client
                .get_notification_keywords_with_options(
                    GetNotificationKeywordsRequest::default(),
                    options,
                )
                .await
                .map_err(rpc_error)?
                .into_owned()
                .keywords
        };
        Ok(rows
            .into_iter()
            .map(|entry| NotificationKeyword {
                word: entry.keyword,
                in_app_only: entry.in_app_only,
            })
            .collect())
    }

    /// Fetch the signed-in user over binary Connect using the current account credentials.
    pub async fn get_bootstrap(&self) -> Result<Me> {
        let (http, config, options) = self.rpc().await?;
        let user = SessionServiceClient::new(http, config)
            .get_bootstrap_with_options(GetBootstrapRequest::default(), options)
            .await
            .map_err(rpc_error)?
            .into_owned()
            .self_
            .into_option()
            .context("Bootstrap response has no user")?;
        anyhow::ensure!(!user.id.is_empty(), "Bootstrap user has no ID");
        Ok(Me {
            id: user.id,
            user_name: user.user_name,
            display_name: user.display_name,
            is_admin: user.is_admin,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use wiremock::{
        Mock, MockServer, ResponseTemplate,
        matchers::{header, method, path},
    };

    #[tokio::test]
    async fn bootstrap_sends_connect_protobuf_to_the_internal_api() -> Result<()> {
        let server = MockServer::start().await;
        // GetBootstrapResponse { self: { id: "alice", is_admin: true } }.
        let body = b"\x0a\x09\x0a\x05alice\x38\x01";
        Mock::given(method("POST"))
            .and(path("/api/rpc/zoo.session.v1.SessionService/GetBootstrap"))
            .and(header("content-type", "application/proto"))
            .and(header("x-dev-user", "alice"))
            .respond_with(
                ResponseTemplate::new(200).set_body_raw(body.to_vec(), "application/proto"),
            )
            .expect(1)
            .mount(&server)
            .await;
        let api = ApiClient::new(
            crate::http::client(),
            &server.uri(),
            Credentials::Dev("alice".into()),
        );

        let me = api.get_bootstrap().await?;
        assert_eq!(me.id, "alice");
        assert!(me.is_admin);
        Ok(())
    }

    #[tokio::test]
    async fn bootstrap_sends_dev_credentials_over_lan_http() -> Result<()> {
        // Route the LAN URL to a local stand-in so the test needs no LAN server.
        let proxy = MockServer::start().await;
        Mock::given(method("POST"))
            .and(path("/api/rpc/zoo.session.v1.SessionService/GetBootstrap"))
            .and(header("x-dev-user", "alice"))
            .respond_with(
                ResponseTemplate::new(200)
                    .set_body_raw(b"\x0a\x07\x0a\x05alice".to_vec(), "application/proto"),
            )
            .expect(1)
            .mount(&proxy)
            .await;
        let http = reqwest::Client::builder()
            .proxy(reqwest::Proxy::http(proxy.uri())?)
            .build()?;
        let api = ApiClient::new(
            http,
            "http://192.168.1.10:3000",
            Credentials::Dev("alice".into()),
        );

        assert_eq!(api.get_bootstrap().await?.id, "alice");
        Ok(())
    }
}
