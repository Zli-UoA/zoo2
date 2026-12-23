use crate::error::AppError;

pub use citadel_slack::crypto::{OAuthState, sign_state, verify_state};

pub fn encrypt(key: &[u8; 32], plaintext: &str) -> Result<String, AppError> {
    Ok(citadel_slack::crypto::encrypt(key, plaintext)?)
}

pub fn decrypt(key: &[u8; 32], encoded: &str) -> Result<String, AppError> {
    Ok(citadel_slack::crypto::decrypt(key, encoded)?)
}
