use base64::{Engine, engine::general_purpose::STANDARD};

/// A sample of the due delivery and image queues, capped at 101.
pub const QUEUE_DUE_SQL: &str = include_str!("queue_due.sql");

pub fn digest(body: &[u8]) -> String {
    format!("SHA-256={}", STANDARD.encode(openssl::sha::sha256(body)))
}
