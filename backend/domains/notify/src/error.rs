#[derive(Debug, thiserror::Error)]
pub enum Error {
    #[error("{0}")]
    BadRequest(String),
    #[error("{0}")]
    NotFound(String),
    #[error("{0}")]
    Conflict(String),
    #[error("{0}")]
    BadGateway(String),
    #[error("{0}")]
    ServiceUnavailable(String),
    #[error("Too many requests")]
    RateLimited,
    #[error(transparent)]
    Database(#[from] toasty::Error),
    #[error(transparent)]
    Internal(#[from] anyhow::Error),
}
