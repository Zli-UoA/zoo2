pub mod attachment;
pub mod channel_webhook;
pub use apns_revocation::ApnsRevocation;
pub use apns_subscription::ApnsSubscription;
pub use channel_webhook::ChannelWebhook;
pub use citadel_notify::models::apns_revocation;
pub use citadel_notify::models::apns_subscription;
pub mod channel;
pub mod channel_note;
pub use channel_note::ChannelNote;
pub mod channel_user;
pub mod message;
pub mod message_reaction;
pub use citadel_notify::models::notification;
pub use citadel_notify::models::push_subscription;
pub use push_subscription::PushSubscription;
pub mod role;
pub mod user;
pub mod user_identity;
pub mod user_pinned_channel;
pub mod user_role;

pub use attachment::Attachment;
pub use channel::Channel;
pub use channel_user::ChannelUser;
pub use message::Message;
pub use message_reaction::MessageReaction;
pub use notification::Notification;
pub use role::Role;
pub use user::User;
pub use user_identity::UserIdentity;
pub use user_pinned_channel::UserPinnedChannel;
pub use user_role::UserRole;

/// 常に UTC 基準かつミリ秒精度（PostgreSQL timestamp(3) 適合）の現在日時を返す
pub fn now_utc_millis() -> jiff::civil::DateTime {
    let now = jiff::Timestamp::now()
        .to_zoned(jiff::tz::TimeZone::UTC)
        .datetime();
    now.round(jiff::Unit::Millisecond)
        .expect("rounding to millisecond on civil::DateTime is guaranteed to succeed")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_now_utc_millis_precision() {
        let dt = now_utc_millis();
        // サブミリ秒（マイクロ秒・ナノ秒）が 0 に切り捨てられているか確認
        assert_eq!(dt.subsec_nanosecond() % 1_000_000, 0);
    }
}
