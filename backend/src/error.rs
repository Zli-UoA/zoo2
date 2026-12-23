use axum::{
    Json,
    http::StatusCode,
    response::{IntoResponse, Response},
};
use serde_json::json;
use thiserror::Error;

#[derive(Debug, Error)]
pub enum AppError {
    #[error("Rate limit exceeded")]
    RateLimited,
    #[error("Database error: {0}")]
    Database(toasty::Error),

    #[error("Not found: {0}")]
    NotFound(String),

    #[error("Bad request: {0}")]
    BadRequest(String),

    #[error("Conflict: {0}")]
    Conflict(String),

    #[error("Forbidden: {0}")]
    Forbidden(String),

    #[error("Unauthorized: {0}")]
    Unauthorized(String),

    #[error("Bad gateway: {0}")]
    BadGateway(String),

    #[error("Service unavailable: {0}")]
    ServiceUnavailable(String),

    #[error("Internal server error: {0}")]
    Internal(#[from] anyhow::Error),

    /// 機械判定用の `code` と追加のフィールドを持つエラー（docs/e2ee.md の「エラー」）。
    /// 応答は `{"error": message, "code": code, ...extra}`。429 で `extra` に `retry_after`（秒）があれば、
    /// `Retry-After` ヘッダーにも同じ値を入れる。
    #[error("{code}: {message}")]
    Coded {
        status: StatusCode,
        code: &'static str,
        message: String,
        extra: serde_json::Map<String, serde_json::Value>,
    },
}

impl AppError {
    /// `toasty::Error` からドメイン/HTTP レイヤーのエラーへ適切に分類する
    pub fn from_db_error(err: toasty::Error) -> Self {
        citadel_apps::AppError::from(err).into()
    }

    /// `toasty::Error` が PostgreSQL の deadlock_detected (40P01) かどうか
    pub fn is_deadlock_detected(err: &toasty::Error) -> bool {
        let mut curr: Option<&(dyn std::error::Error + 'static)> = Some(err);
        while let Some(e) = curr {
            if e.downcast_ref::<tokio_postgres::Error>()
                .and_then(|pg_err| pg_err.code())
                .is_some_and(|code| *code == tokio_postgres::error::SqlState::T_R_DEADLOCK_DETECTED)
            {
                return true;
            }
            curr = e.source();
        }

        let err_str = err.to_string();
        err_str.contains("40P01") || err_str.contains("deadlock detected")
    }

    /// `toasty::Error` が PostgreSQL の lock_not_available (55P03) かどうか。
    /// 返信のルート行ロック待ちに `SET LOCAL lock_timeout` を設けたときの早期失敗に使う。
    pub fn is_lock_timeout(err: &toasty::Error) -> bool {
        let mut curr: Option<&(dyn std::error::Error + 'static)> = Some(err);
        while let Some(e) = curr {
            if e.downcast_ref::<tokio_postgres::Error>()
                .and_then(|pg_err| pg_err.code())
                .is_some_and(|code| *code == tokio_postgres::error::SqlState::LOCK_NOT_AVAILABLE)
            {
                return true;
            }
            curr = e.source();
        }
        err.to_string().contains("55P03") || err.to_string().contains("lock not available")
    }

    /// `toasty::Error` が statement_timeout (57014) かどうか。
    /// ルート行ロックの待ち全体を制限するために使う。
    pub fn is_statement_timeout(err: &toasty::Error) -> bool {
        let mut curr: Option<&(dyn std::error::Error + 'static)> = Some(err);
        while let Some(e) = curr {
            if e.downcast_ref::<tokio_postgres::Error>()
                .and_then(|pg_err| pg_err.code())
                .is_some_and(|code| *code == tokio_postgres::error::SqlState::QUERY_CANCELED)
            {
                return true;
            }
            curr = e.source();
        }
        err.to_string().contains("57014") || err.to_string().contains("canceling statement")
    }

    /// `toasty::Error` が UNIQUE 制約違反かどうか、および指定された制約名（オプション）に合致するか判定する
    pub fn is_unique_violation(err: &toasty::Error, constraint_name: Option<&str>) -> bool {
        let mut curr: Option<&(dyn std::error::Error + 'static)> = Some(err);
        while let Some(e) = curr {
            if let Some(db_err) = e
                .downcast_ref::<tokio_postgres::Error>()
                .and_then(|pg_err| pg_err.as_db_error())
                .filter(|db_err| {
                    *db_err.code() == tokio_postgres::error::SqlState::UNIQUE_VIOLATION
                })
            {
                return match (constraint_name, db_err.constraint()) {
                    (Some(expected), Some(actual)) => actual == expected,
                    (Some(_), None) => false,
                    (None, _) => true,
                };
            }
            curr = e.source();
        }

        let err_str = err.to_string();
        let is_unique = err_str.contains("23505")
            || err_str.contains("unique constraint")
            || err_str.contains("UNIQUE constraint");

        if !is_unique {
            return false;
        }

        match constraint_name {
            Some(expected) => err_str.contains(expected),
            None => true,
        }
    }
}

impl From<toasty::Error> for AppError {
    fn from(err: toasty::Error) -> Self {
        Self::from_db_error(err)
    }
}

impl AppError {
    fn public_error(&self) -> (StatusCode, String, &'static str) {
        match self {
            AppError::RateLimited => (
                StatusCode::TOO_MANY_REQUESTS,
                "Rate limit exceeded".to_string(),
                "rate_limited",
            ),
            AppError::Unauthorized(msg) => (StatusCode::UNAUTHORIZED, msg.clone(), "unauthorized"),
            AppError::BadGateway(msg) => (StatusCode::BAD_GATEWAY, msg.clone(), "bad_gateway"),
            AppError::ServiceUnavailable(msg) => (
                StatusCode::SERVICE_UNAVAILABLE,
                msg.clone(),
                "service_unavailable",
            ),
            AppError::Conflict(msg) => (StatusCode::CONFLICT, msg.clone(), "conflict"),
            AppError::Forbidden(msg) => (StatusCode::FORBIDDEN, msg.clone(), "forbidden"),
            AppError::BadRequest(msg) => (StatusCode::BAD_REQUEST, msg.clone(), "bad_request"),
            AppError::NotFound(msg) => (StatusCode::NOT_FOUND, msg.clone(), "not_found"),
            AppError::Database(_) => (
                StatusCode::INTERNAL_SERVER_ERROR,
                "Database operation failed".to_string(),
                "database",
            ),
            AppError::Internal(err) => {
                tracing::error!("Internal error: {:?}", err);
                (
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "Internal server error".to_string(),
                    "internal",
                )
            }
            AppError::Coded {
                status, message, ..
            } => (*status, message.clone(), "coded"),
        }
    }
}

impl From<AppError> for connectrpc::ConnectError {
    fn from(error: AppError) -> Self {
        use axum::http::{HeaderMap, HeaderValue, header};
        use connectrpc::{ErrorCode, ErrorDetail};
        use connectrpc_types::google::rpc::{ErrorInfo, RetryInfo};

        let (status, message, kind) = error.public_error();
        crate::metrics::record_app_error(crate::telemetry::service_name(), kind);
        let code = match status {
            StatusCode::UNAUTHORIZED => ErrorCode::Unauthenticated,
            StatusCode::FORBIDDEN => ErrorCode::PermissionDenied,
            StatusCode::NOT_FOUND => ErrorCode::NotFound,
            StatusCode::BAD_REQUEST | StatusCode::UNPROCESSABLE_ENTITY => {
                ErrorCode::InvalidArgument
            }
            StatusCode::CONFLICT => ErrorCode::FailedPrecondition,
            StatusCode::TOO_MANY_REQUESTS => ErrorCode::ResourceExhausted,
            StatusCode::BAD_GATEWAY | StatusCode::SERVICE_UNAVAILABLE => ErrorCode::Unavailable,
            _ => ErrorCode::Internal,
        };
        let mut result = Self::new(code, message);
        let mut retry_after = (status == StatusCode::TOO_MANY_REQUESTS).then_some(60);
        if let AppError::Coded { code, extra, .. } = error {
            result = result.with_detail(ErrorDetail::from_message(
                "google.rpc.ErrorInfo",
                &ErrorInfo {
                    reason: code.into(),
                    domain: "zoo".into(),
                    ..Default::default()
                },
            ));
            retry_after = extra
                .get("retry_after")
                .and_then(serde_json::Value::as_u64)
                .or(retry_after);
        }
        if let Some(seconds) = retry_after {
            let mut headers = HeaderMap::new();
            if let Ok(value) = HeaderValue::from_str(&seconds.to_string()) {
                headers.insert(header::RETRY_AFTER, value);
            }
            result = result.with_headers(headers);
            if let Ok(seconds) = i64::try_from(seconds) {
                result = result.with_detail(ErrorDetail::from_message(
                    "google.rpc.RetryInfo",
                    &RetryInfo {
                        retry_delay: Some(buffa_types::google::protobuf::Duration {
                            seconds,
                            ..Default::default()
                        })
                        .into(),
                        ..Default::default()
                    },
                ));
            }
        }
        result
    }
}

impl IntoResponse for AppError {
    fn into_response(self) -> Response {
        let service = crate::telemetry::service_name();
        if let AppError::Coded {
            status,
            code,
            message,
            extra,
        } = self
        {
            crate::metrics::record_app_error(service, "coded");
            let retry_after = extra.get("retry_after").and_then(serde_json::Value::as_u64);
            let mut body = extra;
            body.insert("error".into(), message.into());
            body.insert("code".into(), code.into());
            let mut response = (status, Json(serde_json::Value::Object(body))).into_response();
            // retry_after は必要な経路だけが明示する。429 は既存どおり既定60秒。
            let retry_after =
                retry_after.or_else(|| (status == StatusCode::TOO_MANY_REQUESTS).then_some(60));
            if let Some(value) = retry_after {
                let value = value.to_string();
                if let Ok(value) = axum::http::HeaderValue::from_str(&value) {
                    response.headers_mut().insert("retry-after", value);
                }
            }
            return response;
        }
        let (status, message, kind) = self.public_error();

        crate::metrics::record_app_error(service, kind);

        let body = Json(json!({
            "error": message,
        }));

        let mut response = (status, body).into_response();
        if status == StatusCode::TOO_MANY_REQUESTS {
            response
                .headers_mut()
                .insert("retry-after", axum::http::HeaderValue::from_static("60"));
        }
        response
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_error_status_codes() {
        let unauthorized = AppError::Unauthorized("invalid token".into()).into_response();
        assert_eq!(unauthorized.status(), StatusCode::UNAUTHORIZED);

        let bad_gateway = AppError::BadGateway("upstream down".into()).into_response();
        assert_eq!(bad_gateway.status(), StatusCode::BAD_GATEWAY);

        let not_found = AppError::NotFound("item 123".into()).into_response();
        assert_eq!(not_found.status(), StatusCode::NOT_FOUND);

        let bad_request = AppError::BadRequest("invalid".into()).into_response();
        assert_eq!(bad_request.status(), StatusCode::BAD_REQUEST);

        let conflict = AppError::Conflict("duplicate".into()).into_response();
        assert_eq!(conflict.status(), StatusCode::CONFLICT);

        let forbidden = AppError::Forbidden("access denied".into()).into_response();
        assert_eq!(forbidden.status(), StatusCode::FORBIDDEN);
    }

    #[test]
    fn connect_rate_limits_keep_retry_after_and_typed_details() {
        use base64::{Engine as _, engine::general_purpose::STANDARD_NO_PAD};
        use buffa::Message;
        use connectrpc_types::google::rpc::{ErrorInfo, RetryInfo};

        let error = connectrpc::ConnectError::from(AppError::Coded {
            status: StatusCode::TOO_MANY_REQUESTS,
            code: "E2EE_RATE_LIMITED",
            message: "slow down".into(),
            extra: serde_json::Map::from_iter([("retry_after".into(), 42.into())]),
        });

        assert_eq!(error.code, connectrpc::ErrorCode::ResourceExhausted);
        assert_eq!(error.response_headers()["retry-after"], "42");
        let retry = error
            .details
            .iter()
            .find(|detail| detail.type_url == "google.rpc.RetryInfo")
            .unwrap();
        assert_eq!(
            RetryInfo::decode_from_slice(
                &STANDARD_NO_PAD
                    .decode(retry.value.as_ref().unwrap())
                    .unwrap()
            )
            .unwrap()
            .retry_delay
            .seconds,
            42
        );
        let reason = error
            .details
            .iter()
            .find(|detail| detail.type_url == "google.rpc.ErrorInfo")
            .unwrap();
        assert_eq!(
            ErrorInfo::decode_from_slice(
                &STANDARD_NO_PAD
                    .decode(reason.value.as_ref().unwrap())
                    .unwrap()
            )
            .unwrap()
            .reason,
            "E2EE_RATE_LIMITED"
        );
    }

    #[tokio::test]
    async fn coded_errors_carry_code_extra_fields_and_retry_after() {
        let mut extra = serde_json::Map::new();
        extra.insert("retry_after".into(), 42.into());
        let response = AppError::Coded {
            status: StatusCode::TOO_MANY_REQUESTS,
            code: "E2EE_RATE_LIMITED",
            message: "slow down".into(),
            extra,
        }
        .into_response();
        assert_eq!(response.status(), StatusCode::TOO_MANY_REQUESTS);
        assert_eq!(response.headers()["retry-after"], "42");
        let body = axum::body::to_bytes(response.into_body(), usize::MAX)
            .await
            .unwrap();
        let body: serde_json::Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(
            body,
            json!({"error": "slow down", "code": "E2EE_RATE_LIMITED", "retry_after": 42})
        );
    }
}

impl From<citadel_media::Error> for AppError {
    fn from(error: citadel_media::Error) -> Self {
        use citadel_media::Error;
        match error {
            Error::RateLimited => Self::RateLimited,
            Error::Database(value) => Self::from(value),
            Error::NotFound(value) => Self::NotFound(value),
            Error::BadRequest(value) => Self::BadRequest(value),
            Error::Forbidden(value) => Self::Forbidden(value),
            Error::BadGateway(value) => Self::BadGateway(value),
            Error::ServiceUnavailable(value) => Self::ServiceUnavailable(value),
            Error::Internal(value) => Self::Internal(value),
        }
    }
}

impl From<citadel_notify::Error> for AppError {
    fn from(error: citadel_notify::Error) -> Self {
        use citadel_notify::Error;
        match error {
            Error::BadRequest(message) => Self::BadRequest(message),
            Error::NotFound(message) => Self::NotFound(message),
            Error::Conflict(message) => Self::Conflict(message),
            Error::BadGateway(message) => Self::BadGateway(message),
            Error::ServiceUnavailable(message) => Self::ServiceUnavailable(message),
            Error::RateLimited => Self::RateLimited,
            Error::Database(error) => Self::from(error),
            Error::Internal(error) => Self::Internal(error),
        }
    }
}

impl From<citadel_calls::Error> for AppError {
    fn from(error: citadel_calls::Error) -> Self {
        use citadel_calls::Error;
        match error {
            Error::Database(value) => Self::from(value),
            Error::InsertPresence(error) if Self::is_unique_violation(&error, None) => {
                Self::Conflict("Session ID is already in use".into())
            }
            Error::InsertPresence(error) => Self::from(error),
            Error::NotFound(value) => Self::NotFound(value),
            Error::BadRequest(value) => Self::BadRequest(value),
            Error::Conflict(value) => Self::Conflict(value),
            Error::Forbidden(value) => Self::Forbidden(value),
            Error::BadGateway(value) => Self::BadGateway(value),
            Error::ServiceUnavailable(value) => Self::ServiceUnavailable(value),
            Error::Internal(value) => Self::Internal(value),
            Error::SfuUnsupported => Self::Coded {
                status: StatusCode::CONFLICT,
                code: "CALL_SFU_UNSUPPORTED",
                message: "This call uses an SFU. Update the app to join.".into(),
                extra: Default::default(),
            },
        }
    }
}

impl From<citadel_zap::Error> for AppError {
    fn from(error: citadel_zap::Error) -> Self {
        use citadel_zap::Error;
        match error {
            Error::Database(value) => Self::from(value),
            Error::RateLimited => Self::RateLimited,
            Error::BadRequest(value) => Self::BadRequest(value),
            Error::Forbidden(value) => Self::Forbidden(value),
            Error::NotFound(value) => Self::NotFound(value),
            Error::Conflict(value) => Self::Conflict(value),
            Error::BadGateway(value) => Self::BadGateway(value),
            Error::Internal(value) => Self::Internal(value),
        }
    }
}

impl From<citadel_apps::AppError> for AppError {
    fn from(error: citadel_apps::AppError) -> Self {
        match error {
            citadel_apps::AppError::RateLimited => Self::RateLimited,
            citadel_apps::AppError::Database(value) => Self::Database(value),
            citadel_apps::AppError::NotFound(value) => Self::NotFound(value),
            citadel_apps::AppError::BadRequest(value) => Self::BadRequest(value),
            citadel_apps::AppError::Conflict(value) => Self::Conflict(value),
            citadel_apps::AppError::Forbidden(value) => Self::Forbidden(value),
            citadel_apps::AppError::Unauthorized(value) => Self::Unauthorized(value),
            citadel_apps::AppError::BadGateway(value) => Self::BadGateway(value),
            citadel_apps::AppError::ServiceUnavailable(value) => Self::ServiceUnavailable(value),
            citadel_apps::AppError::Internal(value) => Self::Internal(value),
            citadel_apps::AppError::Coded {
                status,
                code,
                message,
                extra,
            } => Self::Coded {
                status,
                code,
                message,
                extra,
            },
        }
    }
}

impl From<AppError> for citadel_apps::AppError {
    fn from(error: AppError) -> Self {
        match error {
            AppError::RateLimited => Self::RateLimited,
            AppError::Database(value) => Self::Database(value),
            AppError::NotFound(value) => Self::NotFound(value),
            AppError::BadRequest(value) => Self::BadRequest(value),
            AppError::Conflict(value) => Self::Conflict(value),
            AppError::Forbidden(value) => Self::Forbidden(value),
            AppError::Unauthorized(value) => Self::Unauthorized(value),
            AppError::BadGateway(value) => Self::BadGateway(value),
            AppError::ServiceUnavailable(value) => Self::ServiceUnavailable(value),
            AppError::Internal(value) => Self::Internal(value),
            AppError::Coded {
                status,
                code,
                message,
                extra,
            } => Self::Coded {
                status,
                code,
                message,
                extra,
            },
        }
    }
}

impl From<citadel_slack::Error> for AppError {
    fn from(error: citadel_slack::Error) -> Self {
        use citadel_slack::Error;
        match error {
            Error::RateLimited => Self::RateLimited,
            Error::Forbidden(error) => Self::Forbidden(error),
            Error::BadGateway(error) => Self::BadGateway(error),
            Error::ServiceUnavailable(error) => Self::ServiceUnavailable(error),
            Error::Coded {
                status,
                code,
                message,
                extra,
            } => Self::Coded {
                status,
                code,
                message,
                extra,
            },
            Error::Unauthorized(error) => Self::Unauthorized(error),
            Error::BadRequest(error) => Self::BadRequest(error),
            Error::Conflict(error) => Self::Conflict(error),
            Error::Database(error) => AppError::from(error),
            Error::NotFound(error) => AppError::NotFound(error),
            Error::Internal(error) => AppError::Internal(error),
        }
    }
}

impl From<AppError> for citadel_slack::Error {
    fn from(error: AppError) -> Self {
        match error {
            AppError::Database(error) => Self::Database(error),
            AppError::NotFound(error) => Self::NotFound(error),
            AppError::Internal(error) => Self::Internal(error),
            AppError::BadRequest(error) => Self::BadRequest(error),
            AppError::Conflict(error) => Self::Conflict(error),
            AppError::Unauthorized(error) => Self::Unauthorized(error),
            AppError::RateLimited => Self::RateLimited,
            AppError::Forbidden(error) => Self::Forbidden(error),
            AppError::BadGateway(error) => Self::BadGateway(error),
            AppError::ServiceUnavailable(error) => Self::ServiceUnavailable(error),
            AppError::Coded {
                status,
                code,
                message,
                extra,
            } => Self::Coded {
                status,
                code,
                message,
                extra,
            },
        }
    }
}
