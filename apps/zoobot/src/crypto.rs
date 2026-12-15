//! DB に置くトークンの暗号化（AES-256-GCM）と、bootstrap の指紋（HMAC-SHA256）。

use aes_gcm::aead::{Aead, AeadCore, KeyInit, OsRng, Payload};
use aes_gcm::{Aes256Gcm, Nonce};
use hmac::{Hmac, Mac};
use sha2::Sha256;

const NONCE_LEN: usize = 12;

#[derive(Debug, thiserror::Error)]
#[error("could not decrypt the stored app credentials (was {key} changed?)", key = crate::config::TOKEN_ENCRYPTION_KEY)]
pub struct DecryptError;

#[derive(Clone)]
pub struct Cipher {
    key: [u8; 32],
}

impl std::fmt::Debug for Cipher {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("Cipher(<redacted>)")
    }
}

impl Cipher {
    pub fn new(key: [u8; 32]) -> Self {
        Self { key }
    }

    fn aead(&self) -> Aes256Gcm {
        Aes256Gcm::new(&self.key.into())
    }

    /// `nonce || ciphertext` を返す。`label` は追加認証データで、別の列の値と入れ替えられないようにする。
    pub fn encrypt(&self, label: &str, plaintext: &str) -> Vec<u8> {
        let nonce = Aes256Gcm::generate_nonce(&mut OsRng);
        let ciphertext = self
            .aead()
            .encrypt(
                &nonce,
                Payload {
                    msg: plaintext.as_bytes(),
                    aad: label.as_bytes(),
                },
            )
            .expect("AES-GCM encryption of a short token does not fail");
        let mut out = nonce.to_vec();
        out.extend(ciphertext);
        out
    }

    pub fn decrypt(&self, label: &str, bytes: &[u8]) -> Result<String, DecryptError> {
        if bytes.len() <= NONCE_LEN {
            return Err(DecryptError);
        }
        let (nonce, ciphertext) = bytes.split_at(NONCE_LEN);
        let plaintext = self
            .aead()
            .decrypt(
                Nonce::from_slice(nonce),
                Payload {
                    msg: ciphertext,
                    aad: label.as_bytes(),
                },
            )
            .map_err(|_| DecryptError)?;
        String::from_utf8(plaintext).map_err(|_| DecryptError)
    }

    /// bootstrap の更新トークンの指紋。Secret の値が DB の資格情報の元と同じかを、値を残さずに比べる。
    pub fn fingerprint(&self, refresh_token: &str) -> String {
        let mut mac =
            <Hmac<Sha256> as Mac>::new_from_slice(&self.key).expect("HMAC accepts any key length");
        mac.update(b"zoobot-bootstrap:");
        mac.update(refresh_token.as_bytes());
        mac.finalize()
            .into_bytes()
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn round_trips_and_binds_the_label() {
        let cipher = Cipher::new([7; 32]);
        let sealed = cipher.encrypt("refresh", "zoo_rt_secret");
        assert!(!String::from_utf8_lossy(&sealed).contains("zoo_rt_secret"));
        assert_eq!(cipher.decrypt("refresh", &sealed).unwrap(), "zoo_rt_secret");
        assert!(cipher.decrypt("access", &sealed).is_err());
        assert!(Cipher::new([8; 32]).decrypt("refresh", &sealed).is_err());
        assert!(cipher.decrypt("refresh", &sealed[..5]).is_err());
        assert_ne!(
            sealed,
            cipher.encrypt("refresh", "zoo_rt_secret"),
            "fresh nonce"
        );
    }

    #[test]
    fn fingerprints_depend_on_the_key_and_the_token() {
        let a = Cipher::new([1; 32]);
        assert_eq!(a.fingerprint("x"), a.fingerprint("x"));
        assert_ne!(a.fingerprint("x"), a.fingerprint("y"));
        assert_ne!(a.fingerprint("x"), Cipher::new([2; 32]).fingerprint("x"));
        assert_eq!(a.fingerprint("x").len(), 64);
    }
}
