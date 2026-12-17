use base64::{Engine, engine::general_purpose::STANDARD};
pub fn digest(body: &[u8]) -> String {
    format!("SHA-256={}", STANDARD.encode(openssl::sha::sha256(body)))
}
