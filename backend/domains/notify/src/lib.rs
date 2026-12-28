mod apns_registration;

pub use apns_registration::{invalidate_apns_registration, lock_registration, prune_revocations};

use sha2::{Digest, Sha256};
pub fn digest(value: &str) -> String {
    Sha256::digest(value.as_bytes())
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}

pub fn is_hex(value: &str, minimum: usize, maximum: usize) -> bool {
    (minimum..=maximum).contains(&value.len())
        && value.len().is_multiple_of(2)
        && value
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

mod missed_calls;
pub use missed_calls::{MissedCall, record_missed_calls};

mod federated;
pub use federated::*;

mod channel_events;
pub(crate) use channel_events::insert_channel_notifications;

pub mod apns;
mod context;
mod error;
pub mod keywords;
pub mod models;
pub mod notifications;
pub mod push;
mod rows;
pub use error::Error;
#[cfg(test)]
mod test_db;

pub mod settings;
