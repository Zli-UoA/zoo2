use axum::{
    extract::Request,
    http::{HeaderValue, header},
    middleware::Next,
    response::Response,
};
use serde::{Deserialize, Serialize};

#[derive(Clone, Copy)]
pub(crate) enum CachePolicy {
    Sensitive,
    PrivateRevalidate,
}

impl CachePolicy {
    pub(crate) fn apply(self, mut response: Response) -> Response {
        let cache_control = match self {
            Self::Sensitive => "private, no-store",
            Self::PrivateRevalidate => "private, no-cache",
        };
        response.headers_mut().insert(
            header::CACHE_CONTROL,
            HeaderValue::from_static(cache_control),
        );
        if matches!(self, Self::PrivateRevalidate) {
            let headers = response.headers_mut();
            for name in ["Authorization", "X-Dev-User"] {
                let already_varies = headers
                    .get_all(header::VARY)
                    .iter()
                    .filter_map(|value| value.to_str().ok())
                    .flat_map(|value| value.split(','))
                    .any(|value| value.trim() == "*" || value.trim().eq_ignore_ascii_case(name));
                if !already_varies {
                    headers.append(header::VARY, HeaderValue::from_static(name));
                }
            }
        }
        response.extensions_mut().insert(self);
        response
    }
}

pub(crate) async fn sensitive(response: Response) -> Response {
    CachePolicy::Sensitive.apply(response)
}

// Keep explicitly selected policies and existing route-specific headers, e.g. Electric.
pub(crate) async fn api_cache_default(request: Request, next: Next) -> Response {
    let path = request.uri().path();
    let api = path == "/api" || path.starts_with("/api/") || path == "/.well-known/webfinger";
    let response = next.run(request).await;
    if api && !response.headers().contains_key(header::CACHE_CONTROL) {
        return sensitive(response).await;
    }
    response
}

pub(crate) fn json_etag(body: &[u8]) -> String {
    format!(
        "\"{}\"",
        openssl::sha::sha256(body)
            .iter()
            .map(|byte| format!("{byte:02x}"))
            .collect::<String>()
    )
}

/// 書き込み系 REST API の共通レスポンスエンベロープ
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ApiResponse<T> {
    pub data: T,
    pub txid: Option<String>,
}

impl<T> ApiResponse<T> {
    pub fn new(data: T, txid: impl Into<Option<String>>) -> Self {
        Self {
            data,
            txid: txid.into(),
        }
    }
}
