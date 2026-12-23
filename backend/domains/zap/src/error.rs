use thiserror::Error;

#[derive(Debug, Error)]
pub enum Error {
    #[error("Rate limit exceeded")]
    RateLimited,
    #[error("Bad request: {0}")]
    BadRequest(String),
    #[error("Forbidden: {0}")]
    Forbidden(String),
    #[error("Not found: {0}")]
    NotFound(String),
    #[error("Conflict: {0}")]
    Conflict(String),
    #[error("Bad gateway: {0}")]
    BadGateway(String),
    #[error("Database error: {0}")]
    Database(#[from] toasty::Error),
    #[error("Internal server error: {0}")]
    Internal(#[from] anyhow::Error),
}
