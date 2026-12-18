//! HTTP Signature canonicalization is provided by http-signature-normalization.
use super::*;
use base64::{Engine, engine::general_purpose::STANDARD};
use http_signature_normalization::Config;
use openssl::{
    hash::MessageDigest,
    pkey::PKey,
    sign::{Signer, Verifier},
};
use std::{
    collections::BTreeMap,
    time::{Duration, SystemTime},
};

pub use citadel_federation::digest;
fn signature_config() -> Config {
    Config::new()
        .mastodon_compat()
        .require_header("(request-target)")
        .set_expiration(Duration::from_secs(300))
}
pub fn sign_headers(
    method: &str,
    url: &reqwest::Url,
    body: Option<&[u8]>,
    actor: &str,
    pem: &str,
) -> Result<BTreeMap<String, String>, AppError> {
    let mut headers = BTreeMap::from([
        ("host".into(), url.authority().to_string()),
        ("date".into(), httpdate::fmt_http_date(SystemTime::now())),
    ]);
    if let Some(body) = body {
        headers.insert("digest".into(), digest(body));
    }
    let config = if body.is_some() {
        signature_config().require_digest()
    } else {
        signature_config()
    };
    let signed = config
        .begin_sign(method, &target(url), headers.clone())
        .map_err(internal)?
        .sign(
            format!("{actor}#main-key"),
            |text| -> Result<String, AppError> {
                let key = PKey::private_key_from_pem(pem.as_bytes()).map_err(internal)?;
                let mut signer = Signer::new(MessageDigest::sha256(), &key).map_err(internal)?;
                signer.update(text.as_bytes()).map_err(internal)?;
                Ok(STANDARD.encode(signer.sign_to_vec().map_err(internal)?))
            },
        )?;
    headers.insert("signature".into(), signed.signature_header());
    Ok(headers)
}
fn target(url: &reqwest::Url) -> String {
    match url.query() {
        Some(q) => format!("{}?{q}", url.path()),
        None => url.path().into(),
    }
}
pub fn verify_headers(
    headers: &axum::http::HeaderMap,
    target: &str,
    body: &[u8],
    actor: &Value,
) -> Result<(), AppError> {
    let invalid = || AppError::Unauthorized("Invalid ActivityPub HTTP signature".into());
    let signature = validate_envelope(headers, target, body)?;
    if signature.key_id() != string(actor, "key_id")? {
        return Err(invalid());
    }
    let key = PKey::public_key_from_pem(string(actor, "public_key")?.as_bytes())
        .map_err(|_| invalid())?;
    let signature_bytes = STANDARD
        .decode(signature.signature())
        .map_err(|_| invalid())?;
    let mut verifier = Verifier::new(MessageDigest::sha256(), &key).map_err(internal)?;
    verifier
        .update(signature.signing_string().as_bytes())
        .map_err(internal)?;
    if !verifier.verify(&signature_bytes).map_err(|_| invalid())? {
        return Err(invalid());
    }
    Ok(())
}

pub async fn safe_client(url: &reqwest::Url) -> Result<reqwest::Client, AppError> {
    if url.scheme() != "https"
        || url.host_str().is_none()
        || !url.username().is_empty()
        || url.password().is_some()
        || url.fragment().is_some()
        || url.port_or_known_default() != Some(443)
    {
        return Err(AppError::BadRequest(
            "Federation requires an HTTPS URL on port 443".into(),
        ));
    }
    let host = url.host_str().unwrap();
    let addresses = resolve_public_https(host).await?;
    reqwest::Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .resolve_to_addrs(host, &addresses)
        .timeout(Duration::from_secs(15))
        .connect_timeout(Duration::from_secs(5))
        .build()
        .map_err(internal)
}

pub(crate) async fn resolve_public_https(
    host: &str,
) -> Result<Vec<std::net::SocketAddr>, AppError> {
    let addresses: Vec<_> =
        tokio::time::timeout(Duration::from_secs(5), tokio::net::lookup_host((host, 443)))
            .await
            .map_err(|_| AppError::BadGateway("Federation DNS lookup timed out".into()))?
            .map_err(|_| AppError::BadGateway("Federation DNS lookup failed".into()))?
            .collect();
    if addresses.is_empty()
        || addresses
            .iter()
            .any(|a| !crate::apps::delivery::public_ip(a.ip()))
    {
        return Err(AppError::BadRequest(
            "Federation endpoint must resolve to public addresses".into(),
        ));
    }
    Ok(addresses)
}
pub async fn request(
    state: &impl FederationStore,
    user: Option<&str>,
    method: reqwest::Method,
    raw_url: &str,
    payload: Option<&Value>,
) -> Result<reqwest::Response, AppError> {
    let url = reqwest::Url::parse(raw_url)
        .map_err(|_| AppError::BadRequest("Invalid federation URL".into()))?;
    if bridge::enabled() {
        if method != reqwest::Method::GET || payload.is_some() {
            return Err(AppError::ServiceUnavailable(
                "Delivery requires federation worker".into(),
            ));
        }
        return bridge::call(bridge::Command::Get {
            user: user.map(str::to_owned),
            url: url.to_string(),
        })
        .await;
    }
    let client = safe_client(&url).await?;
    request_with_client(state, user, method, &url, payload, &client).await
}
// Keep the signed request builder shared with the loopback transport test.
pub(super) async fn request_with_client(
    state: &impl FederationStore,
    user: Option<&str>,
    method: reqwest::Method,
    url: &reqwest::Url,
    payload: Option<&Value>,
    client: &reqwest::Client,
) -> Result<reqwest::Response, AppError> {
    let body = payload.map(Value::to_string);
    let mut req = client
        .request(method.clone(), url.clone())
        .header("Accept", CONTENT_TYPE)
        .header("User-Agent", "Zoo-ActivityPub/1.0");
    if let Some(user) = user {
        let key = local_keys(state, user).await?;
        for (k, v) in sign_headers(
            method.as_str(),
            url,
            body.as_deref().map(str::as_bytes),
            &actor_id(user)?,
            string(&key, "private_key")?,
        )? {
            req = req.header(k, v);
        }
    }
    if let Some(body) = body {
        req = req.header("Content-Type", CONTENT_TYPE).body(body);
    }
    req.send()
        .await
        .map_err(|_| AppError::BadGateway("Federation request failed".into()))
}
pub async fn fetch_json(
    state: &impl FederationStore,
    user: Option<&str>,
    url: &str,
) -> Result<Value, AppError> {
    fetch_json_limit(state, user, url, 256 * 1024).await
}
// Unknown Announce originals can briefly be unavailable while their Create is being published.
// Retry only transport failures and transient HTTP statuses; never bypass origin validation.
pub(super) async fn fetch_json_with_retry(
    state: &impl FederationStore,
    user: Option<&str>,
    url: &str,
) -> Result<Value, AppError> {
    retry_json_request(|| request(state, user, reqwest::Method::GET, url, None)).await
}

// Includes DNS, signed GETs, backoff and reading the final response body. Keep the
// shared Inbox permit no longer than a single attempt's former worst-case budget.
const ANNOUNCE_FETCH_TIMEOUT: Duration = Duration::from_secs(20);

pub(super) async fn retry_json_request<F, Fut>(mut fetch: F) -> Result<Value, AppError>
where
    F: FnMut() -> Fut,
    Fut: std::future::Future<Output = Result<reqwest::Response, AppError>>,
{
    let deadline = tokio::time::Instant::now() + ANNOUNCE_FETCH_TIMEOUT;
    tokio::time::timeout_at(deadline, async {
        for attempt in 0..3 {
            let response = fetch().await;
            let retry = match &response {
                Ok(response) => matches!(response.status().as_u16(), 502..=504),
                Err(AppError::BadGateway(_)) => true,
                _ => false,
            };
            if !retry || attempt == 2 {
                return read_json(response?, 256 * 1024).await;
            }
            let backoff = Duration::from_millis(250 * (1 << attempt));
            let delay = response
                .as_ref()
                .ok()
                .and_then(|response| response.headers().get(reqwest::header::RETRY_AFTER))
                .and_then(|value| value.to_str().ok())
                .and_then(retry_after)
                .unwrap_or(backoff)
                .max(backoff);
            // Do not retry earlier than requested or hold an Inbox slot just to
            // wait beyond the budget. Leave a later attempt to the sender's redelivery.
            if delay >= deadline.saturating_duration_since(tokio::time::Instant::now()) {
                return Err(AppError::BadGateway(
                    "Announce original retry deferred".into(),
                ));
            }
            drop(response);
            tokio::time::sleep(delay).await;
        }
        unreachable!()
    })
    .await
    .map_err(|_| AppError::BadGateway("Announce original fetch timed out".into()))?
}

fn retry_after(value: &str) -> Option<Duration> {
    let value = value.trim();
    value
        .parse::<u64>()
        .ok()
        .map(Duration::from_secs)
        .or_else(|| {
            httpdate::parse_http_date(value).ok().map(|date| {
                date.duration_since(SystemTime::now())
                    .unwrap_or(Duration::ZERO)
            })
        })
}

pub(super) async fn fetch_json_limit(
    state: &impl FederationStore,
    user: Option<&str>,
    url: &str,
    limit: usize,
) -> Result<Value, AppError> {
    let response = request(state, user, reqwest::Method::GET, url, None).await?;
    read_json(response, limit).await
}
pub(super) async fn read_json(
    mut response: reqwest::Response,
    limit: usize,
) -> Result<Value, AppError> {
    if !response.status().is_success() {
        return Err(AppError::BadGateway("Remote resource unavailable".into()));
    }
    let mut data = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(internal)? {
        if data.len() + chunk.len() > limit {
            return Err(AppError::BadGateway("Remote document too large".into()));
        }
        data.extend_from_slice(&chunk);
    }
    serde_json::from_slice(&data).map_err(|_| AppError::BadGateway("Invalid remote JSON".into()))
}

pub fn validate_envelope(
    headers: &axum::http::HeaderMap,
    target: &str,
    body: &[u8],
) -> Result<http_signature_normalization::verify::Unverified, AppError> {
    let invalid = || AppError::Unauthorized("Invalid ActivityPub HTTP signature".into());
    let date = headers
        .get("date")
        .and_then(|v| v.to_str().ok())
        .and_then(|v| httpdate::parse_http_date(v).ok())
        .ok_or_else(invalid)?;
    if SystemTime::now()
        .duration_since(date)
        .unwrap_or_else(|e| e.duration())
        > Duration::from_secs(300)
    {
        return Err(invalid());
    }
    let expected = openssl::sha::sha256(body);
    let supplied = headers
        .get("digest")
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.strip_prefix("SHA-256="))
        .and_then(|v| STANDARD.decode(v).ok())
        .ok_or_else(invalid)?;
    if supplied.len() != expected.len() || !openssl::memcmp::eq(&expected, &supplied) {
        return Err(invalid());
    }
    let map = headers
        .iter()
        .filter_map(|(k, v)| v.to_str().ok().map(|v| (k.to_string(), v.to_string())))
        .collect();
    let signature = signature_config()
        .require_digest()
        .begin_verify("POST", target, map)
        .map_err(|_| invalid())?;
    Ok(signature)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn signatures_bind_body_target_and_key() -> anyhow::Result<()> {
        let key = PKey::from_rsa(openssl::rsa::Rsa::generate(2048)?)?;
        let private = String::from_utf8(key.private_key_to_pem_pkcs8()?)?;
        let public = String::from_utf8(key.public_key_to_pem()?)?;
        let url = reqwest::Url::parse("https://remote.example/inbox?key=value")?;
        let actor = "https://zoo.example/users/alice";
        let body = br#"{"type":"Follow"}"#;
        let signed = sign_headers("POST", &url, Some(body), actor, &private)?;
        let headers: axum::http::HeaderMap = signed
            .iter()
            .map(|(k, v)| {
                Ok((
                    axum::http::HeaderName::from_bytes(k.as_bytes())?,
                    axum::http::HeaderValue::from_str(v)?,
                ))
            })
            .collect::<Result<_, anyhow::Error>>()?;
        let actor = json!({"key_id":format!("{actor}#main-key"),"public_key":public});
        assert!(verify_headers(&headers, "/inbox?key=value", body, &actor).is_ok());
        assert!(verify_headers(&headers, "/other", body, &actor).is_err());
        assert!(verify_headers(&headers, "/inbox?key=value", b"tampered", &actor).is_err());
        let mut invalid = headers.clone();
        invalid.insert(
            "digest",
            axum::http::HeaderValue::from_static("SHA-256=AA=="),
        );
        assert!(verify_headers(&invalid, "/inbox?key=value", body, &actor).is_err());
        let mut expired = headers.clone();
        expired.insert(
            "date",
            axum::http::HeaderValue::from_static("Thu, 01 Jan 1970 00:00:00 GMT"),
        );
        assert!(verify_headers(&expired, "/inbox?key=value", body, &actor).is_err());
        Ok(())
    }
    #[tokio::test]
    async fn rejects_non_public_destinations() {
        for url in [
            "https://127.0.0.1/inbox",
            "https://10.0.0.1/inbox",
            "http://example.com/inbox",
            "https://example.com:8443/inbox",
            "https://user:pass@example.com/inbox",
        ] {
            assert!(
                safe_client(&reqwest::Url::parse(url).unwrap())
                    .await
                    .is_err(),
                "{url}"
            );
        }
    }
}

#[cfg(test)]
mod announce_fetch_tests {
    use super::*;
    use wiremock::{Mock, MockServer, ResponseTemplate, matchers::method};

    #[tokio::test]
    async fn retries_server_failure_before_reading_the_original_note() {
        let server = MockServer::start().await;
        Mock::given(method("GET"))
            .respond_with(ResponseTemplate::new(503))
            .up_to_n_times(1)
            .expect(1)
            .mount(&server)
            .await;
        Mock::given(method("GET"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({"type":"Note"})))
            .with_priority(6)
            .expect(1)
            .mount(&server)
            .await;
        let client = reqwest::Client::new();
        let result = retry_json_request(|| async {
            client
                .get(server.uri())
                .send()
                .await
                .map_err(|_| AppError::BadGateway("Network failure".into()))
        })
        .await
        .unwrap();
        assert_eq!(result["type"], "Note");
    }

    #[tokio::test]
    async fn stops_after_three_transient_failures() {
        let server = MockServer::start().await;
        Mock::given(method("GET"))
            .respond_with(ResponseTemplate::new(503))
            .expect(3)
            .mount(&server)
            .await;
        let client = reqwest::Client::new();
        assert!(
            retry_json_request(|| async {
                client
                    .get(server.uri())
                    .send()
                    .await
                    .map_err(|_| AppError::BadGateway("Network failure".into()))
            })
            .await
            .is_err()
        );
    }

    #[tokio::test]
    async fn does_not_retry_permanent_errors_rate_limits_or_invalid_json() {
        for status in [403, 404, 429, 500, 501, 505, 200] {
            let server = MockServer::start().await;
            Mock::given(method("GET"))
                .respond_with(ResponseTemplate::new(status).set_body_string("invalid JSON"))
                .expect(1)
                .mount(&server)
                .await;
            let client = reqwest::Client::new();
            assert!(
                retry_json_request(|| async {
                    client
                        .get(server.uri())
                        .send()
                        .await
                        .map_err(|_| AppError::BadGateway("Network failure".into()))
                })
                .await
                .is_err()
            );
        }
    }

    #[tokio::test]
    async fn retries_network_errors_but_not_url_policy_rejections() {
        let mut calls = 0;
        let result = retry_json_request(|| {
            calls += 1;
            std::future::ready(Err(AppError::BadGateway("Network failure".into())))
        })
        .await;
        assert!(result.is_err());
        assert_eq!(calls, 3);
        calls = 0;
        let result = retry_json_request(|| {
            calls += 1;
            std::future::ready(Err(AppError::BadRequest("Private address".into())))
        })
        .await;
        assert!(result.is_err());
        assert_eq!(calls, 1);
    }

    #[tokio::test(start_paused = true)]
    async fn a_stalled_request_times_out_within_the_total_budget() {
        let start = tokio::time::Instant::now();
        let result = retry_json_request(|| async {
            tokio::time::sleep(Duration::from_secs(60)).await;
            Err(AppError::BadGateway("Slow origin".into()))
        })
        .await;
        assert!(
            matches!(result, Err(AppError::BadGateway(message)) if message == "Announce original fetch timed out")
        );
        assert_eq!(start.elapsed(), ANNOUNCE_FETCH_TIMEOUT);
    }

    #[tokio::test(start_paused = true)]
    async fn retries_share_one_deadline_instead_of_resetting_the_budget() {
        let start = tokio::time::Instant::now();
        let mut calls = 0;
        let result = retry_json_request(|| {
            calls += 1;
            async {
                tokio::time::sleep(Duration::from_secs(8)).await;
                Err(AppError::BadGateway("Slow origin".into()))
            }
        })
        .await;
        assert!(matches!(result, Err(AppError::BadGateway(_))));
        assert_eq!(calls, 3);
        assert_eq!(start.elapsed(), ANNOUNCE_FETCH_TIMEOUT);
    }

    #[tokio::test(start_paused = true)]
    async fn response_body_reads_share_the_same_deadline() {
        let start = tokio::time::Instant::now();
        let result = retry_json_request(|| {
            let body = reqwest::Body::wrap_stream(futures_util::stream::once(async {
                tokio::time::sleep(Duration::from_secs(60)).await;
                Ok::<_, std::io::Error>(b"{}".as_slice())
            }));
            std::future::ready(Ok(axum::http::Response::new(body).into()))
        })
        .await;
        assert!(matches!(result, Err(AppError::BadGateway(_))));
        assert_eq!(start.elapsed(), ANNOUNCE_FETCH_TIMEOUT);
    }

    #[tokio::test(start_paused = true)]
    async fn retries_wait_for_retry_after_instead_of_the_shorter_backoff() {
        let start = tokio::time::Instant::now();
        let mut attempts = Vec::new();
        let result = retry_json_request(|| {
            attempts.push(start.elapsed());
            std::future::ready(Ok(axum::http::Response::builder()
                .status(503)
                .header("retry-after", "2")
                .body("")
                .unwrap()
                .into()))
        })
        .await;
        assert!(result.is_err());
        assert_eq!(
            attempts,
            [
                Duration::ZERO,
                Duration::from_secs(2),
                Duration::from_secs(4)
            ]
        );
    }

    #[tokio::test(start_paused = true)]
    async fn long_retry_after_returns_without_holding_the_inbox_permit() {
        for retry_after in [
            "30".to_owned(),
            httpdate::fmt_http_date(SystemTime::now() + Duration::from_secs(60)),
        ] {
            let start = tokio::time::Instant::now();
            let mut calls = 0;
            let result = retry_json_request(|| {
                calls += 1;
                std::future::ready(Ok(axum::http::Response::builder()
                    .status(503)
                    .header("retry-after", &retry_after)
                    .body("")
                    .unwrap()
                    .into()))
            })
            .await;
            assert!(
                matches!(result, Err(AppError::BadGateway(message)) if message == "Announce original retry deferred")
            );
            assert_eq!(calls, 1);
            assert_eq!(start.elapsed(), Duration::ZERO);
        }
    }

    #[test]
    fn retry_after_understands_http_dates_and_ignores_invalid_values() {
        let now = SystemTime::now();
        let delay = retry_after(&httpdate::fmt_http_date(now + Duration::from_secs(5))).unwrap();
        assert!(delay > Duration::from_secs(3) && delay <= Duration::from_secs(5));
        assert_eq!(
            retry_after(&httpdate::fmt_http_date(now - Duration::from_secs(5))),
            Some(Duration::ZERO)
        );
        for invalid in ["invalid", "-1", "1.5"] {
            assert_eq!(retry_after(invalid), None);
        }
    }
}
