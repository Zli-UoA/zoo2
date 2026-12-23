#[derive(Debug, thiserror::Error)]
pub enum Error {
    #[error("Database error: {0}")]
    Database(toasty::Error),
    #[error("Bad request: {0}")]
    BadRequest(String),
    #[error("Conflict: {0}")]
    Conflict(String),
    #[error("Unauthorized: {0}")]
    Unauthorized(String),
    #[error("Not found: {0}")]
    NotFound(String),
    #[error("Rate limit exceeded")]
    RateLimited,
    #[error("Forbidden: {0}")]
    Forbidden(String),
    #[error("Bad gateway: {0}")]
    BadGateway(String),
    #[error("Service unavailable: {0}")]
    ServiceUnavailable(String),
    #[error("{code}: {message}")]
    Coded {
        status: axum::http::StatusCode,
        code: &'static str,
        message: String,
        extra: serde_json::Map<String, serde_json::Value>,
    },
    #[error("Internal server error: {0}")]
    Internal(#[from] anyhow::Error),
}

impl From<toasty::Error> for Error {
    fn from(error: toasty::Error) -> Self {
        match crate::ports::host() {
            Ok(host) => host.classify_database_error(error),
            Err(_) => Self::Database(error),
        }
    }
}

impl axum::response::IntoResponse for Error {
    fn into_response(self) -> axum::response::Response {
        match crate::ports::host() {
            Ok(host) => host.error_response(self),
            Err(_) => axum::http::StatusCode::INTERNAL_SERVER_ERROR.into_response(),
        }
    }
}

pub(crate) type AppError = Error;

pub(crate) fn plaintext_forbidden() -> Error {
    Error::Coded {
        status: axum::http::StatusCode::BAD_REQUEST,
        code: "E2EE_PLAINTEXT_FORBIDDEN",
        message: "Plaintext and encrypted fields cannot be mixed in this channel".into(),
        extra: serde_json::Map::new(),
    }
}
