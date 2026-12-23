use std::time::Duration;
use uuid::Uuid;

use crate::{
    Attachment, Error,
    storage::{generate_presigned_get_url, generate_presigned_put_url},
};

/// 危険な実行ファイル・スクリプトなどのアップロードを拒否する
pub fn validate_upload_mime(content_type: &str) -> Result<(), Error> {
    if content_type.is_empty() {
        return Err(Error::BadRequest("content_type cannot be empty".into()));
    }

    if content_type.len() > 128 {
        return Err(Error::BadRequest(
            "content_type exceeds maximum length of 128 characters".into(),
        ));
    }

    // 制御文字や改行 (\r, \n, \0 等) の混入禁止 (Header Injection 防止)
    if content_type.chars().any(|c| c.is_ascii_control()) {
        return Err(Error::BadRequest(
            "content_type contains invalid control characters".into(),
        ));
    }

    let lower = content_type.to_ascii_lowercase();
    let mut segments = lower.split(';');
    let base_mime = segments.next().unwrap_or("").trim();

    // RFC 6838 準拠の type/subtype 形式検証
    let parts: Vec<&str> = base_mime.split('/').collect();
    if parts.len() != 2 || parts[0].is_empty() || parts[1].is_empty() {
        return Err(Error::BadRequest(format!(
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
        return Err(Error::BadRequest(format!(
            "Invalid characters in content_type: {content_type}"
        )));
    }

    // セミコロン以降のパラメータがある場合 (例: charset=utf-8) の検証
    for param in segments {
        let param = param.trim();
        if param.is_empty() {
            return Err(Error::BadRequest(format!(
                "Invalid empty parameter in content_type: {content_type}"
            )));
        }
        let kv: Vec<&str> = param.splitn(2, '=').collect();
        if kv.len() != 2 || !is_valid_token(kv[0].trim()) {
            return Err(Error::BadRequest(format!(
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
            return Err(Error::BadRequest(format!(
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
        return Err(Error::BadRequest(format!(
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

pub fn validate_upload<'a>(
    file_name: &'a str,
    file_size: i64,
    content_type: &str,
    max_file_size: u64,
) -> Result<&'a str, Error> {
    // ファイル名バリデーション
    if file_name.chars().any(|c| c.is_control()) {
        return Err(Error::BadRequest(
            "file_name contains invalid control characters".into(),
        ));
    }
    let file_name = file_name.trim();
    if file_name.is_empty() {
        return Err(Error::BadRequest("file_name cannot be empty".into()));
    }
    if file_name.chars().count() > 255 {
        return Err(Error::BadRequest("file_name exceeds 255 characters".into()));
    }
    if file_name.ends_with('.') {
        return Err(Error::BadRequest(
            "file_name cannot end with a period".into(),
        ));
    }
    if is_disallowed_extension(file_name) {
        return Err(Error::BadRequest("File extension not allowed".into()));
    }

    // ファイルサイズバリデーション
    if file_size <= 0 {
        return Err(Error::BadRequest("file_size must be positive".into()));
    }
    if file_size as u64 > max_file_size {
        return Err(Error::BadRequest(format!(
            "file_size exceeds maximum allowed size ({} bytes)",
            max_file_size
        )));
    }

    validate_upload_mime(content_type)?;

    Ok(file_name)
}
pub struct AttachmentStorage<'a> {
    pub client: &'a aws_sdk_s3::Client,
    pub bucket: &'a str,
    pub expiry: Duration,
    pub public_endpoint: Option<&'a str>,
}

pub struct AttachmentUpload {
    pub uploader_id: String,
    pub channel_id: String,
    pub file_name: String,
    pub file_size: i64,
    pub content_type: String,
    pub is_sensitive: bool,
}

#[derive(Debug, serde::Serialize)]
pub struct PresignedAttachment {
    pub attachment_id: String,
    pub upload_url: String,
    pub storage_key: String,
}

pub async fn presign_upload(
    db: &mut toasty::Db,
    storage: AttachmentStorage<'_>,
    upload: AttachmentUpload,
) -> Result<PresignedAttachment, Error> {
    let attachment_id = Uuid::new_v4().to_string();
    let storage_key = format!("attachments/{}/{attachment_id}", upload.channel_id);

    let upload_url = generate_presigned_put_url(
        storage.client,
        storage.bucket,
        &storage_key,
        upload.file_size,
        &upload.content_type,
        storage.expiry,
        storage.public_endpoint,
    )
    .await?;

    // Base the immutability window on a time after the signature has been issued.
    let created_at = jiff::Timestamp::now()
        .to_zoned(jiff::tz::TimeZone::UTC)
        .datetime()
        .round(jiff::Unit::Millisecond)
        .expect("rounding a UTC civil time to milliseconds");

    // 先行 DB レコード作成 (message_id は None)
    toasty::create!(Attachment {
        id: attachment_id.clone(),
        message_id: None,
        uploader_id: upload.uploader_id,
        channel_id: upload.channel_id,
        file_name: upload.file_name,
        file_size: upload.file_size,
        content_type: upload.content_type,
        storage_key: storage_key.clone(),
        width: None,
        height: None,
        blurhash: None,
        is_sensitive: upload.is_sensitive,
        created_at,
    })
    .exec(db)
    .await?;

    Ok(PresignedAttachment {
        attachment_id,
        upload_url,
        storage_key,
    })
}
pub struct AttachmentUrls {
    pub download_url: String,
    pub thumbnail_url: Option<String>,
    pub immutable: bool,
}

pub async fn presign_download(
    storage: AttachmentStorage<'_>,
    attachment: &Attachment,
    now: jiff::civil::DateTime,
) -> Result<AttachmentUrls, Error> {
    let download_url = generate_presigned_get_url(
        storage.client,
        storage.bucket,
        &attachment.storage_key,
        &attachment.content_type,
        &attachment.file_name,
        storage.expiry,
        storage.public_endpoint,
    )
    .await?;

    use crate::home_images::{THUMBNAIL_EDGE, THUMBNAIL_MIME, cached_stored_thumbnail_key};
    let immutable = original_is_immutable(attachment, now);
    let thumbnail = if attachment
        .width
        .unwrap_or_default()
        .max(attachment.height.unwrap_or_default())
        > THUMBNAIL_EDGE as i32
    {
        cached_stored_thumbnail_key(
            storage.client,
            storage.bucket,
            &attachment.storage_key,
            immutable,
        )
        .await
    } else {
        None
    };
    let thumbnail_url = if let Some(thumbnail) = thumbnail {
        generate_presigned_get_url(
            storage.client,
            storage.bucket,
            &thumbnail,
            THUMBNAIL_MIME,
            "thumbnail.webp",
            storage.expiry,
            storage.public_endpoint,
        )
        .await
        .ok()
    } else {
        None
    };

    Ok(AttachmentUrls {
        download_url,
        thumbnail_url,
        immutable,
    })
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
