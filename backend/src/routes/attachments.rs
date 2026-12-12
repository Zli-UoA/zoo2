use axum::{
    Json, Router,
    extract::{Path, State},
    routing::{get, post},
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
    storage::{generate_presigned_get_url, generate_presigned_put_url},
};

#[derive(Debug, Deserialize)]
pub struct PresignAttachmentRequest {
    pub channel_id: String,
    pub file_name: String,
    pub file_size: i64,
    pub content_type: String,
}

#[derive(Debug, Serialize)]
pub struct PresignAttachmentResponse {
    pub attachment_id: String,
    pub upload_url: String,
    pub storage_key: String,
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
    /// Whether the original object (and so its thumbnail) can no longer be replaced
    /// ([`original_is_immutable`]). Only then may a client reuse a body it saved under an earlier
    /// signed URL of the same path (the Web Service Worker, #945). Omitted while it can still
    /// change, so older clients and responses read as "do not reuse".
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub immutable: bool,
}

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/api/attachments/presign", post(presign_attachment))
        .route("/api/attachments/{id}/url", get(get_attachment_url))
}

/// 危険な実行ファイル・スクリプトなどのアップロードを拒否する
pub(crate) fn validate_upload_mime(content_type: &str) -> Result<(), AppError> {
    if content_type.is_empty() {
        return Err(AppError::BadRequest("content_type cannot be empty".into()));
    }

    if content_type.len() > 128 {
        return Err(AppError::BadRequest(
            "content_type exceeds maximum length of 128 characters".into(),
        ));
    }

    // 制御文字や改行 (\r, \n, \0 等) の混入禁止 (Header Injection 防止)
    if content_type.chars().any(|c| c.is_ascii_control()) {
        return Err(AppError::BadRequest(
            "content_type contains invalid control characters".into(),
        ));
    }

    let lower = content_type.to_ascii_lowercase();
    let mut segments = lower.split(';');
    let base_mime = segments.next().unwrap_or("").trim();

    // RFC 6838 準拠の type/subtype 形式検証
    let parts: Vec<&str> = base_mime.split('/').collect();
    if parts.len() != 2 || parts[0].is_empty() || parts[1].is_empty() {
        return Err(AppError::BadRequest(format!(
            "Invalid content_type format (expected type/subtype): {content_type}"
        )));
    }

    let is_valid_token = |s: &str| {
        !s.is_empty()
            && s.chars().all(|c| {
                c.is_ascii_alphanumeric()
                    || matches!(c, '!' | '#' | '$' | '&' | '^' | '_' | '.' | '+' | '-')
            })
    };

    if !is_valid_token(parts[0]) || !is_valid_token(parts[1]) {
        return Err(AppError::BadRequest(format!(
            "Invalid characters in content_type: {content_type}"
        )));
    }

    // セミコロン以降のパラメータがある場合 (例: charset=utf-8) の検証
    for param in segments {
        let param = param.trim();
        if param.is_empty() {
            return Err(AppError::BadRequest(format!(
                "Invalid empty parameter in content_type: {content_type}"
            )));
        }
        let kv: Vec<&str> = param.splitn(2, '=').collect();
        if kv.len() != 2 || !is_valid_token(kv[0].trim()) {
            return Err(AppError::BadRequest(format!(
                "Invalid parameter format in content_type: {content_type}"
            )));
        }
        let val = kv[1].trim();
        let is_valid_val = if val.starts_with('"') && val.ends_with('"') && val.len() >= 2 {
            val[1..val.len() - 1]
                .chars()
                .all(|c| c.is_ascii_graphic() || c == ' ')
        } else {
            is_valid_token(val)
        };
        if !is_valid_val {
            return Err(AppError::BadRequest(format!(
                "Invalid parameter value in content_type: {content_type}"
            )));
        }
    }

    // 実行可能ファイルや危険な拡張フォーマットのブロック
    if matches!(
        base_mime,
        "application/x-msdownload"
            | "application/x-executable"
            | "application/x-dosexec"
            | "application/x-msdos-program"
            | "application/x-sharedlib"
            | "application/x-batch"
            | "application/x-sh"
    ) {
        return Err(AppError::BadRequest(format!(
            "Disallowed content-type: {base_mime}"
        )));
    }

    Ok(())
}

const DISALLOWED_UPLOAD_EXTENSIONS: &[&str] = &[
    "exe", "com", "scr", "msi", "dll", "so", "dylib", "bat", "cmd", "sh",
];

pub fn is_disallowed_extension(file_name: &str) -> bool {
    let trimmed = file_name.trim_end_matches(|c: char| c == '.' || c.is_whitespace());
    let lower = trimmed.to_ascii_lowercase();
    let ext = lower.rsplit('.').next().unwrap_or("");
    DISALLOWED_UPLOAD_EXTENSIONS.contains(&ext)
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

    // ファイル名バリデーション
    if payload.file_name.chars().any(|c| c.is_control()) {
        return Err(AppError::BadRequest(
            "file_name contains invalid control characters".into(),
        ));
    }
    let file_name = payload.file_name.trim();
    if file_name.is_empty() {
        return Err(AppError::BadRequest("file_name cannot be empty".into()));
    }
    if file_name.chars().count() > 255 {
        return Err(AppError::BadRequest(
            "file_name exceeds 255 characters".into(),
        ));
    }
    if file_name.ends_with('.') {
        return Err(AppError::BadRequest(
            "file_name cannot end with a period".into(),
        ));
    }
    if is_disallowed_extension(file_name) {
        return Err(AppError::BadRequest("File extension not allowed".into()));
    }

    // ファイルサイズバリデーション
    if payload.file_size <= 0 {
        return Err(AppError::BadRequest("file_size must be positive".into()));
    }
    if payload.file_size as u64 > state.config.s3.max_file_size {
        return Err(AppError::BadRequest(format!(
            "file_size exceeds maximum allowed size ({} bytes)",
            state.config.s3.max_file_size
        )));
    }

    validate_upload_mime(&payload.content_type)?;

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

    let attachment_id = Uuid::new_v4().to_string();
    let storage_key = format!("attachments/{}/{attachment_id}", payload.channel_id);

    let upload_url = generate_presigned_put_url(
        &state.s3_client,
        &state.config.s3.bucket,
        &storage_key,
        payload.file_size,
        &payload.content_type,
        Duration::from_secs(state.config.s3.presigned_put_expiry_secs),
        state.config.s3.public_endpoint.as_deref(),
    )
    .await?;

    let now = now_utc_millis();

    // 先行 DB レコード作成 (message_id は None)
    toasty::create!(Attachment {
        id: attachment_id.clone(),
        message_id: None,
        uploader_id: auth_user.id,
        channel_id: payload.channel_id,
        file_name: file_name.to_string(),
        file_size: payload.file_size,
        content_type: payload.content_type,
        storage_key: storage_key.clone(),
        width: None,
        height: None,
        blurhash: None,
        is_sensitive: channel.is_nsfw,
        created_at: now,
    })
    .exec(&mut db)
    .await?;

    // message_id IS NULL のレコードは Shape プロキシで除外されるため txid は None を返却
    Ok(Json(ApiResponse::new(
        PresignAttachmentResponse {
            attachment_id,
            upload_url,
            storage_key,
        },
        None,
    )))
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

    let download_url = generate_presigned_get_url(
        &state.s3_client,
        &state.config.s3.bucket,
        &attachment.storage_key,
        &attachment.content_type,
        &attachment.file_name,
        Duration::from_secs(state.config.s3.presigned_get_expiry_secs),
        state.config.s3.public_endpoint.as_deref(),
    )
    .await?;

    use super::home_images::{THUMBNAIL_EDGE, THUMBNAIL_MIME, cached_stored_thumbnail_key};
    let immutable = original_is_immutable(&attachment, now_utc_millis());
    let thumbnail = if attachment
        .width
        .unwrap_or_default()
        .max(attachment.height.unwrap_or_default())
        > THUMBNAIL_EDGE as i32
    {
        cached_stored_thumbnail_key(
            &state.s3_client,
            &state.config.s3.bucket,
            &attachment.storage_key,
            immutable,
        )
        .await
    } else {
        None
    };
    let thumbnail_url = if let Some(thumbnail) = thumbnail {
        generate_presigned_get_url(
            &state.s3_client,
            &state.config.s3.bucket,
            &thumbnail,
            THUMBNAIL_MIME,
            "thumbnail.webp",
            Duration::from_secs(state.config.s3.presigned_get_expiry_secs),
            state.config.s3.public_endpoint.as_deref(),
        )
        .await
        .ok()
    } else {
        None
    };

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

/// The longest lifetime a presigned upload URL can have (`Config::validate`, the SigV4 limit).
/// The configured lifetime may have been shortened after a URL was issued, so the judgement
/// below does not rely on it.
const MAX_PRESIGNED_PUT_EXPIRY_SECS: i64 = 604_800;

/// Whether the attachment's original object can no longer be replaced. Uploads go through a
/// presigned PUT URL issued together with the row, so once that URL has surely expired only the
/// server writes the object. Objects under `home-images/` are written by the server itself.
fn original_is_immutable(attachment: &Attachment, now: jiff::civil::DateTime) -> bool {
    if attachment.storage_key.starts_with("home-images/") {
        return true;
    }
    // One extra minute absorbs clock differences between the backend and the database.
    let Ok(window) = jiff::Span::new()
        .seconds(MAX_PRESIGNED_PUT_EXPIRY_SECS)
        .checked_add(jiff::Span::new().minutes(1))
    else {
        return false;
    };
    attachment
        .created_at
        .checked_add(window)
        .is_ok_and(|closed_at| closed_at < now)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn attachment(storage_key: &str, created_at: jiff::civil::DateTime) -> Attachment {
        Attachment {
            id: Uuid::new_v4().to_string(),
            message_id: Some(Uuid::new_v4().to_string()),
            uploader_id: "user".into(),
            channel_id: Uuid::new_v4().to_string(),
            file_name: "photo.png".into(),
            file_size: 1,
            content_type: "image/png".into(),
            storage_key: storage_key.into(),
            is_sensitive: false,
            width: Some(2000),
            height: Some(1000),
            blurhash: None,
            created_at,
        }
    }

    #[test]
    fn original_is_immutable_only_after_the_upload_url_expires() {
        let created = jiff::civil::date(2026, 12, 1).at(12, 0, 0, 0);
        let uploaded = attachment("attachments/c/a", created);
        let after = |seconds: i64| {
            created
                .checked_add(jiff::Span::new().seconds(seconds))
                .unwrap()
        };
        assert!(!original_is_immutable(&uploaded, created));
        // 設定の有効期間を短くしても、発行済みの URL は最長 7 日有効なので、それまでは上書きできるとみなす。
        assert!(!original_is_immutable(&uploaded, after(961)));
        assert!(!original_is_immutable(&uploaded, after(604_800 + 60)));
        assert!(original_is_immutable(&uploaded, after(604_800 + 61)));
        assert!(original_is_immutable(
            &attachment("home-images/x", created),
            created
        ));
    }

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

    #[test]
    fn test_validate_upload_mime_valid() {
        assert!(validate_upload_mime("image/png").is_ok());
        assert!(validate_upload_mime("image/jpeg").is_ok());
        assert!(validate_upload_mime("application/pdf").is_ok());
        assert!(validate_upload_mime("text/plain; charset=utf-8").is_ok());
        assert!(validate_upload_mime("application/json; version=1").is_ok());
    }

    #[test]
    fn test_validate_upload_mime_disallowed_executables() {
        assert!(validate_upload_mime("application/x-msdownload").is_err());
        assert!(validate_upload_mime("application/x-executable").is_err());
        assert!(validate_upload_mime("application/x-sh").is_err());
    }

    #[test]
    fn test_validate_upload_mime_malformed_and_injection() {
        assert!(validate_upload_mime("").is_err());
        assert!(validate_upload_mime("image").is_err());
        assert!(validate_upload_mime("image/").is_err());
        assert!(validate_upload_mime("/png").is_err());
        assert!(validate_upload_mime("image/png\r\nInjected: true").is_err());
        assert!(validate_upload_mime("image/png; invalid token @!").is_err());
    }

    #[test]
    fn test_is_disallowed_extension() {
        assert!(is_disallowed_extension("malicious.exe"));
        assert!(is_disallowed_extension("script.bat"));
        assert!(is_disallowed_extension("install.cmd"));
        assert!(is_disallowed_extension("run.sh"));
        assert!(is_disallowed_extension("setup.msi"));
        assert!(is_disallowed_extension("library.dll"));
        assert!(is_disallowed_extension("lib.so"));
        assert!(is_disallowed_extension("lib.dylib"));
        assert!(is_disallowed_extension("screen.scr"));
        assert!(is_disallowed_extension("command.com"));
        assert!(is_disallowed_extension("TEST.EXE"));
        assert!(is_disallowed_extension("malware.exe."));
        assert!(is_disallowed_extension("malware.exe. "));
        assert!(is_disallowed_extension("malware.exe.."));
        assert!(is_disallowed_extension("script.bat. . "));

        assert!(!is_disallowed_extension("document.pdf"));
        assert!(!is_disallowed_extension("photo.png"));
        assert!(!is_disallowed_extension("image.jpeg"));
        assert!(!is_disallowed_extension("archive.tar.gz"));
        assert!(!is_disallowed_extension("no_extension"));
    }
}
