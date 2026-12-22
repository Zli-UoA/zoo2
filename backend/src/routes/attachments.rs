use axum::{
    Json, Router,
    extract::{Path, State},
    routing::{get, post},
};
use citadel_media::attachment_upload::{
    AttachmentStorage, AttachmentUpload, AttachmentUrls, presign_download, presign_upload,
    validate_upload,
};
pub use citadel_media::attachment_upload::{
    PresignedAttachment as PresignAttachmentResponse, is_disallowed_extension,
};
use serde::{Deserialize, Serialize};
use std::time::Duration;
use uuid::Uuid;

use crate::{
    auth::AuthUser,
    error::AppError,
    models::{Attachment, Channel, ChannelUser, Message, now_utc_millis},
    routes::response::ApiResponse,
    state::AppState,
};

#[derive(Debug, Deserialize)]
pub struct PresignAttachmentRequest {
    pub channel_id: String,
    pub file_name: String,
    pub file_size: i64,
    pub content_type: String,
}

#[derive(Debug, Serialize)]
pub struct AttachmentUrlResponse {
    pub id: String,
    pub download_url: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub thumbnail_url: Option<String>,
    pub file_name: String,
    pub file_size: i64,
    pub content_type: String,
    pub width: Option<i32>,
    pub height: Option<i32>,
    pub blurhash: Option<String>,
    /// Whether the original object (and so its thumbnail) can no longer be replaced.
    /// Only then may a client reuse a body it saved under an earlier
    /// signed URL of the same path (the Web Service Worker, #945). Omitted while it can still
    /// change, so older clients and responses read as "do not reuse".
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub immutable: bool,
}

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/api/attachments/presign", post(presign_attachment))
        .route("/api/attachments/{id}/url", get(get_attachment_url))
        .layer(axum::middleware::map_response(
            crate::routes::response::sensitive,
        ))
}

async fn presign_attachment(
    State(state): State<AppState>,
    auth_user: AuthUser,
    Json(payload): Json<PresignAttachmentRequest>,
) -> Result<Json<ApiResponse<PresignAttachmentResponse>>, AppError> {
    // チャンネル ID 検証
    Uuid::parse_str(&payload.channel_id).map_err(|_| {
        AppError::BadRequest(format!(
            "channel_id is not a valid UUID: {}",
            payload.channel_id
        ))
    })?;

    let file_name = validate_upload(
        &payload.file_name,
        payload.file_size,
        &payload.content_type,
        state.config.s3.max_file_size,
    )?;

    let mut db = state.db.clone();

    // チャンネルの存在・アーカイブ・閲覧権限の確認
    let channel = Channel::get_by_id(&mut db, payload.channel_id.as_str())
        .await
        .map_err(|err| {
            if err.is_record_not_found() {
                AppError::NotFound(format!("Channel not found: {}", payload.channel_id))
            } else {
                AppError::from(err)
            }
        })?;

    if channel.deleted_at.is_some() {
        return Err(AppError::NotFound(format!(
            "Channel not found: {}",
            payload.channel_id
        )));
    }

    // チャンネル参加メンバーシップの確認 (アーカイブ判定より前に実施し、非公開チャンネルの存在漏洩を防止)
    let is_guest = crate::apps::events::guest_in_db(&mut db, &auth_user.id).await?;
    let membership = ChannelUser::filter(
        ChannelUser::fields()
            .channel_id()
            .eq(payload.channel_id.as_str())
            .and(ChannelUser::fields().user_id().eq(auth_user.id.as_str())),
    )
    .first()
    .exec(&mut db)
    .await?;

    if membership.is_none() {
        if channel.is_private || is_guest {
            return Err(AppError::NotFound(format!(
                "Channel not found: {}",
                payload.channel_id
            )));
        } else {
            return Err(AppError::Forbidden(
                "Must be a member of the channel to attach files".into(),
            ));
        }
    }

    // 暗号化チャンネルには、クライアントで暗号化した添付だけを受け付ける（#364）。本当のファイル名と
    // MIME は Megolm で暗号化した本文に入るので、サーバーには決まった値だけを渡させる（MIME の検証と
    // 画像の処理もしない）。非公開チャンネルの存在を漏らさないよう、メンバーの確認のあとで判定する。
    if channel.encrypted {
        crate::routes::e2ee_channels::check_encrypted_attachment(file_name, &payload.content_type)?;
    }
    if channel.archive_at.is_some() {
        return Err(AppError::BadRequest(
            "Cannot attach files to an archived channel".into(),
        ));
    }

    {
        let mut tx = db.transaction().await?;
        crate::apps::events::posting(
            &mut tx,
            &auth_user.id,
            &payload.channel_id,
            state.config.dev_auth_enabled,
        )
        .await?;
        tx.commit().await?;
    }

    let response = presign_upload(
        &mut db,
        AttachmentStorage {
            client: &state.s3_client,
            bucket: &state.config.s3.bucket,
            expiry: Duration::from_secs(state.config.s3.presigned_put_expiry_secs),
            public_endpoint: state.config.s3.public_endpoint.as_deref(),
        },
        AttachmentUpload {
            uploader_id: auth_user.id,
            channel_id: payload.channel_id,
            file_name: file_name.to_owned(),
            file_size: payload.file_size,
            content_type: payload.content_type,
            is_sensitive: channel.is_nsfw,
        },
    )
    .await?;

    // message_id IS NULL のレコードは Shape プロキシで除外されるため txid は None を返却
    Ok(Json(ApiResponse::new(response, None)))
}

async fn get_attachment_url(
    State(state): State<AppState>,
    auth_user: AuthUser,
    Path(id): Path<String>,
) -> Result<Json<ApiResponse<AttachmentUrlResponse>>, AppError> {
    Uuid::parse_str(&id)
        .map_err(|_| AppError::BadRequest(format!("attachment id is not a valid UUID: {id}")))?;

    let mut db = state.db.clone();

    let attachment = Attachment::get_by_id(&mut db, id.as_str())
        .await
        .map_err(|err| {
            if err.is_record_not_found() {
                AppError::NotFound(format!("Attachment not found: {id}"))
            } else {
                AppError::from(err)
            }
        })?;

    // チャンネルの存在・未削除・閲覧権限の確認
    let channel = Channel::get_by_id(&mut db, attachment.channel_id.as_str())
        .await
        .map_err(|err| {
            if err.is_record_not_found() {
                AppError::NotFound(format!("Channel not found: {}", attachment.channel_id))
            } else {
                AppError::from(err)
            }
        })?;

    if channel.deleted_at.is_some() {
        return Err(AppError::NotFound(format!(
            "Channel not found: {}",
            attachment.channel_id
        )));
    }

    if channel.is_private || crate::apps::events::guest_in_db(&mut db, &auth_user.id).await? {
        let membership = ChannelUser::filter(
            ChannelUser::fields()
                .channel_id()
                .eq(attachment.channel_id.as_str())
                .and(ChannelUser::fields().user_id().eq(auth_user.id.as_str())),
        )
        .first()
        .exec(&mut db)
        .await?;

        if membership.is_none() {
            return Err(AppError::NotFound(format!("Attachment not found: {id}")));
        }
    }

    // 紐付け状態によるアクセス制御
    match &attachment.message_id {
        None => {
            // 未紐付けの添付（投稿前プレビュー用途）: アップロード本人のみ取得可能
            if attachment.uploader_id != auth_user.id {
                return Err(AppError::NotFound(format!("Attachment not found: {id}")));
            }
        }
        Some(msg_id) => {
            // 紐付け済み添付: 親メッセージの論理削除状態を確認
            let message = Message::get_by_id(&mut db, msg_id.as_str())
                .await
                .map_err(|err| {
                    if err.is_record_not_found() {
                        AppError::NotFound(format!("Attachment not found: {id}"))
                    } else {
                        AppError::from(err)
                    }
                })?;

            if message.deleted_at.is_some() {
                return Err(AppError::NotFound(format!("Attachment not found: {id}")));
            }
        }
    }

    let AttachmentUrls {
        download_url,
        thumbnail_url,
        immutable,
    } = presign_download(
        AttachmentStorage {
            client: &state.s3_client,
            bucket: &state.config.s3.bucket,
            expiry: Duration::from_secs(state.config.s3.presigned_get_expiry_secs),
            public_endpoint: state.config.s3.public_endpoint.as_deref(),
        },
        &attachment,
        now_utc_millis(),
    )
    .await?;

    Ok(Json(ApiResponse::new(
        AttachmentUrlResponse {
            id: attachment.id,
            download_url,
            thumbnail_url,
            file_name: attachment.file_name,
            file_size: attachment.file_size,
            content_type: attachment.content_type,
            width: attachment.width,
            height: attachment.height,
            blurhash: attachment.blurhash,
            immutable,
        },
        None,
    )))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn url_response_reports_immutable_only_when_true() {
        let response = |immutable| AttachmentUrlResponse {
            id: "a".into(),
            download_url: "https://storage.test/a".into(),
            thumbnail_url: None,
            file_name: "photo.png".into(),
            file_size: 1,
            content_type: "image/png".into(),
            width: None,
            height: None,
            blurhash: None,
            immutable,
        };
        let replaceable = serde_json::to_value(response(false)).unwrap();
        assert!(replaceable.get("immutable").is_none());
        let fixed = serde_json::to_value(response(true)).unwrap();
        assert_eq!(fixed["immutable"], serde_json::json!(true));
    }
}
