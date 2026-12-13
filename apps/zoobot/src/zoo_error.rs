//! Zoo の答えのうち、zoobot が経路によらず同じに扱うもの。

use zoo_app_sdk::Error as SdkError;

/// Zoo が、有効な資格情報に App の再承認待ちを知らせるエラーコード（403。docs/apps.md の「標準 App」）。
pub const PENDING_APPROVAL: &str = "APP_PENDING_APPROVAL";

/// App が再承認を待っているための拒否（403 `APP_PENDING_APPROVAL`）か。資格情報は有効で、承認の後に同じ要求が
/// 通るので、恒久的な拒否（[`crate::reminders::is_permanent`]）にも、資格情報の失効にもしない。接続（セッション）は
/// `awaiting_approval` で待ち、リマインダーの発火・失敗の通知は試行の回数に数えずに持ち越す。イベントの処理は
/// ここで止まると、ACK して操作した人への知らせを残し、承認の後に Bot DM へ送る（再承認は未 ACK の配信を
/// 期限切れにし、Zoo は再送しないため。[`crate::reminders::Reminders::handle`]）。
pub fn awaiting_approval(error: &SdkError) -> bool {
    error.status() == Some(403) && error.api().and_then(|api| api.code()) == Some(PENDING_APPROVAL)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::reminders::{dm_unusable, is_permanent};
    use serde_json::json;

    fn api(status: u16, body: serde_json::Value) -> SdkError {
        zoo_app_sdk::ZooError {
            status,
            message: "refused".into(),
            body,
            retry_after: None,
        }
        .into()
    }

    /// 再承認待ちの 403 だけを一時的な拒否にし、ほかの 403（権限・DM）はこれまでどおり恒久的にする。
    #[test]
    fn only_the_pending_approval_403_is_temporary() {
        let pending = api(403, json!({"error": "x", "code": PENDING_APPROVAL}));
        assert!(awaiting_approval(&pending));
        assert!(!is_permanent(&pending));
        assert!(!dm_unusable(&pending));
        let forbidden = api(403, json!({"error": "x", "code": "POSTING_RESTRICTED"}));
        assert!(!awaiting_approval(&forbidden));
        assert!(is_permanent(&forbidden));
        assert!(dm_unusable(&forbidden));
        // コードが同じでも 403 以外は承認待ちとみなさない。
        assert!(!awaiting_approval(&api(
            401,
            json!({"code": PENDING_APPROVAL})
        )));
    }
}
