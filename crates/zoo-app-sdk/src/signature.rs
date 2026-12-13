//! HTTP 配信の署名の検証（TypeScript の SDK の `verifySignature`）。

use hmac::{Hmac, Mac};
use sha2::Sha256;
use std::time::{SystemTime, UNIX_EPOCH};

/// 時刻のずれの許容（秒）。
const TOLERANCE_SECS: u64 = 300;

/// JSON として読む前の生の本文を検証する。`x-zoo-timestamp`・`x-zoo-signature` を渡す。
/// 署名は `v1:<timestamp>:<raw body>` の HMAC-SHA256 で、時刻は 5 分のずれまで許す。
/// `secret` が空なら（設定の漏れ）、だれでも署名を作れるので常に `false` を返す。
pub fn verify_signature(secret: &str, timestamp: &str, body: &[u8], signature: &str) -> bool {
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_secs());
    verify_signature_at(secret, timestamp, body, signature, now)
}

/// [`verify_signature`] の現在時刻（UNIX 秒）を指定する版。
pub fn verify_signature_at(
    secret: &str,
    timestamp: &str,
    body: &[u8],
    signature: &str,
    now: u64,
) -> bool {
    if secret.is_empty() {
        return false;
    }
    if timestamp.is_empty() || !timestamp.bytes().all(|b| b.is_ascii_digit()) {
        return false;
    }
    let Ok(sent) = timestamp.parse::<u64>() else {
        return false;
    };
    if sent.abs_diff(now) > TOLERANCE_SECS {
        return false;
    }
    let Some(expected) = signature.strip_prefix("v1=").and_then(decode_hex) else {
        return false;
    };
    let Ok(mut mac) = Hmac::<Sha256>::new_from_slice(secret.as_bytes()) else {
        return false;
    };
    mac.update(b"v1:");
    mac.update(timestamp.as_bytes());
    mac.update(b":");
    mac.update(body);
    mac.verify_slice(&expected).is_ok()
}

/// 小文字の 16 進 64 文字だけを受け付ける（TypeScript の SDK と同じ）。
fn decode_hex(hex: &str) -> Option<Vec<u8>> {
    if hex.len() != 64 {
        return None;
    }
    let digit = |b: u8| match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        _ => None,
    };
    hex.as_bytes()
        .chunks(2)
        .map(|pair| Some(digit(pair[0])? << 4 | digit(pair[1])?))
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sign(secret: &str, timestamp: &str, body: &[u8]) -> String {
        let mut mac = Hmac::<Sha256>::new_from_slice(secret.as_bytes()).unwrap();
        mac.update(format!("v1:{timestamp}:").as_bytes());
        mac.update(body);
        let bytes = mac.finalize().into_bytes();
        let hex: String = bytes.iter().map(|b| format!("{b:02x}")).collect();
        format!("v1={hex}")
    }

    #[test]
    fn verifies_raw_bodies_and_rejects_stale_or_modified_payloads() {
        let (secret, ts, body) = ("test signing secret", "1793059200", br#"{"event":"hello"}"#);
        let sig = sign(secret, ts, body);
        let now = 1_793_059_200;
        let check =
            |secret: &str, body: &[u8], now: u64| verify_signature_at(secret, ts, body, &sig, now);
        assert!(check(secret, body, now));
        assert!(check(secret, body, now + 300));
        assert!(!check(secret, b"{\"event\":\"hello\"} ", now));
        assert!(!check(secret, body, now + 301));
        assert!(!check(secret, body, now - 301));
        assert!(!check("other", body, now));
    }

    #[test]
    fn rejects_malformed_timestamps_and_signatures() {
        let (secret, body) = ("s", b"{}");
        let sig = sign(secret, "100", body);
        let check = |ts: &str, sig: &str| verify_signature_at(secret, ts, body, sig, 100);
        assert!(check("100", &sig));
        assert!(!check("+100", &sig));
        assert!(!check("", &sig));
        assert!(!check("100", &sig.to_uppercase()));
        assert!(!check("100", &sig[3..]));
        assert!(!check("100", &format!("{sig}00")));
    }

    #[test]
    fn rejects_an_empty_secret_even_with_a_matching_signature() {
        let (ts, body) = ("100", b"{}");
        let sig = sign("", ts, body);
        assert!(!verify_signature_at("", ts, body, &sig, 100));
    }
}
