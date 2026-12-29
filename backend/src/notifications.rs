pub use citadel_notify::notifications::*;

use crate::{
    error::AppError,
    models::{Message, Notification},
    routes::e2ee_channels::Mentions,
};

fn message_input(message: &Message) -> MessageInput<'_> {
    MessageInput {
        id: &message.id,
        user_id: &message.user_id,
        content: &message.content,
        channel_id: &message.channel_id,
    }
}

pub async fn create_message_notifications(
    tx: &mut toasty::Transaction<'_>,
    message: &Message,
    actor_id: &str,
    parent_author_id: Option<&str>,
    thread_root_id: Option<&str>,
    explicit_mentions: Option<&Mentions>,
) -> Result<Vec<Notification>, AppError> {
    Ok(citadel_notify::notifications::create_message_notifications(
        tx,
        message_input(message),
        actor_id,
        parent_author_id,
        thread_root_id,
        explicit_mentions.map(|mentions| MentionsInput {
            user_ids: &mentions.user_ids,
            warm_user_ids: &mentions.warm_user_ids,
            channel: mentions.channel,
            here: mentions.here,
        }),
        |tx, root, ids| Box::pin(citadel_core::join_mentioned_thread_members(tx, root, ids)),
    )
    .await?)
}

pub async fn create_reaction_notification(
    tx: &mut toasty::Transaction<'_>,
    message: &Message,
    actor_id: &str,
) -> Result<Option<Notification>, AppError> {
    Ok(citadel_notify::notifications::create_reaction_notification(
        tx,
        message_input(message),
        actor_id,
    )
    .await?)
}
