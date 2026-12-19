mod repository;

use base64::{Engine, engine::general_purpose::STANDARD};

/// A sample of the due delivery and image queues, capped at 101.
pub const QUEUE_DUE_SQL: &str = include_str!("queue_due.sql");

pub fn digest(body: &[u8]) -> String {
    format!("SHA-256={}", STANDARD.encode(openssl::sha::sha256(body)))
}

/// Claim the next ordered delivery in the caller's transaction.
/// Commit before sending, or roll back when shutting down.
pub async fn claim_delivery(
    tx: &mut toasty::Transaction<'_>,
) -> Result<Option<serde_json::Value>, toasty::Error> {
    repository::claim_delivery(tx).await
}

/// Record a result only if the delivery still has the claimed attempt number.
pub async fn complete_delivery(
    tx: &mut toasty::Transaction<'_>,
    id: &str,
    attempts: i64,
    status: u16,
    permanent_error: bool,
) -> Result<(), toasty::Error> {
    repository::complete_delivery(tx, id, attempts, status, permanent_error).await
}

/// Save a validated pattern after the caller has authorized the workspace administrator.
pub async fn update_channel_pattern(
    tx: &mut toasty::Transaction<'_>,
    pattern: &str,
) -> Result<Option<serde_json::Value>, toasty::Error> {
    repository::update_channel_pattern(tx, pattern).await
}
mod post_delivery;
pub use post_delivery::enqueue_post_update;

pub mod activitypub;
mod error;
pub use error::Error;
