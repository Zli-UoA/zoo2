use crate::{Error, context::Message, models::Notification, rows};
use serde::{Deserialize, Serialize};
use toasty::Transaction;

#[derive(Serialize)]
struct MessagePreview {
    id: String,
    user_id: String,
    content: String,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    has_forwards: bool,
}

#[derive(Serialize)]
struct PreviewReaction {
    user_id: String,
    emoji: String,
}

#[derive(Serialize)]
pub struct NotificationContext {
    message: Option<MessagePreview>,
    reactions: Vec<PreviewReaction>,
}

#[derive(Deserialize)]
struct ReactionRow {
    id: String,
    user_id: String,
    emoji: String,
    created_at: jiff::civil::DateTime,
}

/// Load a preview after the caller authorizes access to the notification and channel.
pub async fn notification_context(
    tx: &mut Transaction<'_>,
    notification: &Notification,
) -> Result<NotificationContext, Error> {
    let message = match notification.message_id.as_deref() {
        Some(id) => Message::find(tx, id).await?.filter(|message| {
            message.channel_id == notification.channel_id && message.deleted_at.is_none()
        }),
        None => None,
    };
    let Some(message) = message else {
        return Ok(NotificationContext {
            message: None,
            reactions: Vec::new(),
        });
    };

    let reactions = if notification.notification_type == "reaction" {
        let mut reactions: Vec<ReactionRow> = rows::query(tx,
            "SELECT json_build_object('id',id,'user_id',user_id,'emoji',emoji,'created_at',created_at)::text FROM message_reactions WHERE message_id=$1",
            &[&message.id],
        ).await?.into_iter().map(serde_json::from_value)
            .collect::<Result<_, _>>().map_err(|error| Error::Internal(error.into()))?;
        // The avatar badge uses the latest actor's most recent remaining reaction.
        reactions.sort_by(|a, b| {
            b.created_at
                .cmp(&a.created_at)
                .then_with(|| b.id.cmp(&a.id))
        });
        reactions
            .into_iter()
            .map(|row| PreviewReaction {
                user_id: row.user_id,
                emoji: row.emoji,
            })
            .collect()
    } else {
        Vec::new()
    };
    let has_forwards = rows::one(tx,
        "SELECT json_build_object('has', forwarded_message_ids IS NOT NULL AND jsonb_typeof(forwarded_message_ids) = 'array' AND jsonb_array_length(forwarded_message_ids) > 0)::text FROM messages WHERE id = $1",
        &[&message.id],
    ).await?["has"] == true;
    Ok(NotificationContext {
        message: Some(MessagePreview {
            id: message.id,
            user_id: message.user_id,
            // Include one extra character so the client can detect truncation.
            content: message.content.chars().take(281).collect(),
            has_forwards,
        }),
        reactions,
    })
}
