use std::time::Duration;

use anyhow::{Context, Result};
use connectrpc::client::{BoxFuture, CallOptions, ClientBody, ClientConfig, ClientTransport};
use zoo_rpc::proto::zoo::session::v1::{GetBootstrapRequest, SessionServiceClient};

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

impl ApiClient {
    /// Fetch the signed-in user over binary Connect using the current account credentials.
    pub async fn get_bootstrap(&self) -> Result<Me> {
        let url = url::Url::parse(&format!("{}/api/rpc", self.base_url))?;
        if matches!(&self.credentials, Credentials::Bearer(_)) {
            anyhow::ensure!(is_secure_transport(&url), "Insecure API URL");
        }
        let client = SessionServiceClient::new(
            RpcTransport(self.http.clone()),
            ClientConfig::new(url.as_str().parse()?).proto(),
        );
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
        let user = client
            .get_bootstrap_with_options(GetBootstrapRequest::default(), options)
            .await
            .map_err(|error| {
                if error.code == connectrpc::ErrorCode::Unauthenticated {
                    HttpError::Unauthorized.into()
                } else {
                    anyhow::Error::from(error)
                }
            })?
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
