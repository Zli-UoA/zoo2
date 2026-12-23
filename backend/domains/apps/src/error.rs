use axum::{
    Json,
    http::StatusCode,
    response::{IntoResponse, Response},
};
use serde_json::json;
use thiserror::Error;

#[derive(Clone, Copy)]
pub struct ErrorKind(pub &'static str);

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
    fn from_db_error(err: toasty::Error) -> Self {
        // 1. PostgreSQL の SQLSTATE による判定
        let mut curr: Option<&(dyn std::error::Error + 'static)> = Some(&err);
        while let Some(e) = curr {
            if let Some(code) = e
                .downcast_ref::<tokio_postgres::Error>()
                .and_then(|pg_err| pg_err.code())
            {
                if *code == tokio_postgres::error::SqlState::UNIQUE_VIOLATION {
                    tracing::warn!("Database unique constraint violated (SQLSTATE 23505)");
                    return AppError::Conflict(
                        "Resource already exists or unique constraint was violated".to_string(),
                    );
                }
                if *code == tokio_postgres::error::SqlState::CHECK_VIOLATION {
                    return AppError::BadRequest("Operation violates a resource constraint".into());
                }
                if *code == tokio_postgres::error::SqlState::FOREIGN_KEY_VIOLATION {
                    tracing::warn!("Database foreign key constraint violated (SQLSTATE 23503)");
                    return AppError::BadRequest("Invalid foreign key reference".to_string());
                }
            }
            curr = e.source();
        }

        // 2. ドライバ抽象化層やエラー文字列によるフォールバック判定
        let err_str = err.to_string();
        if err_str.contains("23505")
            || err_str.contains("unique constraint")
            || err_str.contains("UNIQUE constraint")
        {
            tracing::warn!("Database unique constraint violated (fallback match)");
            return AppError::Conflict(
                "Resource already exists or unique constraint was violated".to_string(),
            );
        }
        if err_str.contains("23503")
            || err_str.contains("foreign key constraint")
            || err_str.contains("FOREIGN KEY constraint")
        {
            tracing::warn!("Database foreign key constraint violated (fallback match)");
            return AppError::BadRequest("Invalid foreign key reference".to_string());
        }

        tracing::error!("Database internal error: {:?}", err);
        AppError::Database(err)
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

impl IntoResponse for AppError {
    fn into_response(self) -> Response {
        if let AppError::Coded {
            status,
            code,
            message,
            extra,
        } = self
        {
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
            response.extensions_mut().insert(ErrorKind("coded"));
            return response;
        }
        let (status, message, kind) = self.public_error();

        let body = Json(json!({
            "error": message,
        }));

        let mut response = (status, body).into_response();
        if status == StatusCode::TOO_MANY_REQUESTS {
            response.extensions_mut().insert(ErrorKind(kind));
            response
                .headers_mut()
                .insert("retry-after", axum::http::HeaderValue::from_static("60"));
        }
        response.extensions_mut().insert(ErrorKind(kind));
        response
    }
}
