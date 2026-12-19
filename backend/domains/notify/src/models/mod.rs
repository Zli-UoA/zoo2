pub mod apns_revocation;
pub use apns_revocation::*;
pub mod apns_subscription;
pub use apns_subscription::*;
pub mod notification;
pub use notification::*;
pub mod push_subscription;
pub use push_subscription::*;

pub(crate) fn now_utc_millis() -> jiff::civil::DateTime {
    let now = jiff::Timestamp::now()
        .to_zoned(jiff::tz::TimeZone::UTC)
        .datetime();
    now.round(jiff::Unit::Millisecond)
        .expect("rounding to millisecond on civil::DateTime is guaranteed to succeed")
}
