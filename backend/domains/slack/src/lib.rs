use sha2::{Digest, Sha256};

/// Slack 側の識別子から決定的な UUID を作る。再取り込み・差分同期でも同じ行を指すため冪等になる。
pub fn stable_id(namespace: &str, parts: &[&str]) -> String {
    let digest = Sha256::digest(format!("slack-{namespace}:{}", parts.join(":")));
    uuid::Uuid::from_slice(&digest[..16])
        .expect("16 bytes")
        .to_string()
}

pub fn message_id(team: &str, channel: &str, ts: &str) -> String {
    stable_id("message", &[team, channel, ts])
}

pub fn channel_id(team: &str, slack_channel: &str) -> String {
    stable_id("channel", &[team, slack_channel])
}

pub fn user_id(team: &str, slack_user: &str) -> String {
    stable_id("user", &[team, slack_user])
}

pub fn reaction_id(message: &str, user: &str, emoji: &str) -> String {
    stable_id("reaction", &[message, user, emoji])
}

pub fn attachment_id(team: &str, slack_file: &str) -> String {
    stable_id("file", &[team, slack_file])
}

/// Slack の ts (`1700000000.123456`) が数値として妥当か。SQL へ渡す前に検証する。
pub fn is_valid_ts(ts: &str) -> bool {
    let mut parts = ts.splitn(2, '.');
    let secs = parts.next().unwrap_or("");
    let frac = parts.next().unwrap_or("0");
    !secs.is_empty()
        && secs.len() <= 12
        && secs.bytes().all(|b| b.is_ascii_digit())
        && !frac.is_empty()
        && frac.len() <= 9
        && frac.bytes().all(|b| b.is_ascii_digit())
}

/// 専用ロールでは同じ登録処理を権限を限定した DB 関数で行う。
pub fn register_zip(restricted: bool) -> &'static str {
    if restricted {
        return "SELECT * FROM slack_private.register_zip($1,$2,$3,$4,$5)";
    }
    include_str!("import.sql")
        .split("$command$")
        .nth(1)
        .expect("register_zip body")
}

pub fn zip_removed(restricted: bool) -> &'static str {
    if restricted {
        return "SELECT slack_private.zip_removed($1)";
    }
    include_str!("import.sql")
        .split_once("FUNCTION slack_private.zip_removed(")
        .unwrap()
        .1
        .split("$command$")
        .nth(1)
        .expect("zip_removed body")
}

pub fn record_map(restricted: bool) -> &'static str {
    if restricted {
        return "SELECT slack_private.record_map($1,$2,$3,$4)";
    }
    include_str!("import.sql")
        .split_once("FUNCTION slack_private.record_map(")
        .unwrap()
        .1
        .split("$command$")
        .nth(1)
        .expect("record_map body")
}
