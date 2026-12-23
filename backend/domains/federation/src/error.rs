use thiserror::Error;

#[derive(Debug, Error)]
pub enum Error {
    #[error("Rate limit exceeded")]
    RateLimited,
    #[error("Database error: {0}")]
    Database(#[from] toasty::Error),
    #[error("Not found: {0}")]
    NotFound(String),
    #[error("Bad request: {0}")]
    BadRequest(String),
    #[error("Forbidden: {0}")]
    Forbidden(String),
    #[error("Unauthorized: {0}")]
    Unauthorized(String),
    #[error("Bad gateway: {0}")]
    BadGateway(String),
    #[error("Service unavailable: {0}")]
    ServiceUnavailable(String),
    #[error("Internal server error: {0}")]
    Internal(#[from] anyhow::Error),
    #[error("Unsupported federated image: {0}")]
    UnsupportedImage(String),
    #[error("Federation adapter failed: {0}")]
    Adapter(#[source] anyhow::Error),
}
