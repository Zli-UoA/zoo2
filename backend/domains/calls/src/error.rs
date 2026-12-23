use thiserror::Error;
#[derive(Debug, Error)]
pub enum Error {
    #[error("Database error: {0}")]
    Database(toasty::Error),
    #[error("Failed to insert call presence: {0}")]
    InsertPresence(toasty::Error),

    #[error("Not found: {0}")]
    NotFound(String),

    #[error("Bad request: {0}")]
    BadRequest(String),

    #[error("Conflict: {0}")]
    Conflict(String),

    #[error("Forbidden: {0}")]
    Forbidden(String),

    #[error("Bad gateway: {0}")]
    BadGateway(String),

    #[error("Service unavailable: {0}")]
    ServiceUnavailable(String),

    #[error("Internal server error: {0}")]
    Internal(#[from] anyhow::Error),

    #[error("The client does not support SFU rooms")]
    SfuUnsupported,
}

impl From<toasty::Error> for Error {
    fn from(error: toasty::Error) -> Self {
        Self::Database(error)
    }
}
