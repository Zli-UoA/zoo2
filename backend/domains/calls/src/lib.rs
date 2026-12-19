pub mod call_invites;
pub mod call_sfu;
pub mod call_turn;
pub mod calls;
mod error;
pub mod pbx;
pub mod phone_gateway;
pub mod phone_sessions;
mod rows;
pub mod sfu_sessions;
pub mod sip;

pub use error::Error;

use serde_json::Value;
pub fn sanitize_ice_servers(servers: Vec<Value>) -> Vec<Value> {
    servers
        .into_iter()
        .filter_map(|server| {
            let Value::Object(mut obj) = server else {
                return None;
            };
            let urls: Vec<String> = match obj.get("urls")? {
                Value::String(u) => vec![u.clone()],
                Value::Array(list) => list
                    .iter()
                    .filter_map(|u| u.as_str().map(str::to_string))
                    .collect(),
                _ => return None,
            };
            // TURN は username と credential が組で要る（欠けた TURN をブラウザに渡すと、
            // RTCPeerConnection の生成そのものが失敗する）。欠けていれば TURN の URL を捨てる。
            let has_credentials = ["username", "credential"].iter().all(|k| {
                obj.get(*k)
                    .and_then(Value::as_str)
                    .is_some_and(|v| !v.is_empty())
            });
            let urls: Vec<Value> = urls
                .into_iter()
                .filter(|u| is_ice_url(u) && !uses_port_53(u))
                .filter(|u| has_credentials || !is_turn_url(u))
                .map(Value::String)
                .collect();
            if urls.is_empty() {
                return None;
            }
            obj.insert("urls".into(), Value::Array(urls));
            // username と credential 以外（Cloudflare が将来足す項目）は渡さない。
            obj.retain(|k, v| match k.as_str() {
                "urls" => true,
                "username" | "credential" => v.is_string(),
                _ => false,
            });
            Some(Value::Object(obj))
        })
        .collect()
}

fn is_turn_url(url: &str) -> bool {
    let lower = url.to_ascii_lowercase();
    lower.starts_with("turn:") || lower.starts_with("turns:")
}

pub fn has_turn_url(server: &Value) -> bool {
    server["urls"]
        .as_array()
        .is_some_and(|urls| urls.iter().filter_map(Value::as_str).any(is_turn_url))
}

/// `stun:host[:port]`・`turn:host[:port][?transport=udp|tcp]` の形か（RFC 7064・7065）。
/// ホストが空のものなど、形の崩れた URL を 1 つでもブラウザに渡すと、`RTCPeerConnection` の生成そのものが
/// 失敗し、直接つながる相手とも話せなくなるので、ここで捨てる。
fn is_ice_url(url: &str) -> bool {
    let Some((scheme, rest)) = url.split_once(':') else {
        return false;
    };
    let scheme = scheme.to_ascii_lowercase();
    let turn = match scheme.as_str() {
        "stun" | "stuns" => false,
        "turn" | "turns" => true,
        _ => return false,
    };
    let (authority, query) = match rest.split_once('?') {
        Some((a, q)) => (a, Some(q)),
        None => (rest, None),
    };
    if let Some(query) = query {
        // STUN にクエリはない。TURN は transport だけ。
        let transport = query.to_ascii_lowercase();
        if !turn || !matches!(transport.as_str(), "transport=udp" | "transport=tcp") {
            return false;
        }
    }
    let (host, port): (&str, Option<&str>) = if let Some(after) = authority.strip_prefix('[') {
        // IPv6 のリテラル
        let Some((addr, tail)) = after.split_once(']') else {
            return false;
        };
        if addr.parse::<std::net::Ipv6Addr>().is_err() {
            return false;
        }
        match tail {
            "" => (addr, None),
            _ => match tail.strip_prefix(':') {
                Some(port) => (addr, Some(port)),
                None => return false,
            },
        }
    } else {
        let (host, port) = match authority.split_once(':') {
            Some((h, p)) => (h, Some(p)),
            None => (authority, None),
        };
        let valid_label = |label: &str| {
            !label.is_empty()
                && !label.starts_with('-')
                && !label.ends_with('-')
                && label.chars().all(|c| c.is_ascii_alphanumeric() || c == '-')
        };
        // 完全修飾の末尾の `.`（`turn.cloudflare.com.`）は 1 つだけ許す。途中の空のラベルは許さない。
        let name = host.strip_suffix('.').unwrap_or(host);
        if name.is_empty() || name.len() > 253 || !name.split('.').all(valid_label) {
            return false;
        }
        (host, port)
    };
    if host.is_empty() {
        return false;
    }
    port.is_none_or(|p| {
        !p.is_empty()
            && p.chars().all(|c| c.is_ascii_digit())
            && p.parse::<u16>().is_ok_and(|n| n > 0)
    })
}

/// `turn:host:53?transport=udp` のように、ポートが 53 の URL か。
fn uses_port_53(url: &str) -> bool {
    let without_query = url.split('?').next().unwrap_or(url);
    without_query
        .rsplit_once(':')
        .is_some_and(|(_, port)| port == "53")
}

#[test]
fn ice_url_requires_host_and_valid_port() {
    for ok in [
        "stun:stun.cloudflare.com:3478",
        "stun:stun.cloudflare.com",
        "turn:turn.cloudflare.com:3478?transport=udp",
        "TURNS:turn.cloudflare.com:443?transport=tcp",
        "turn:[2606:4700::1]:3478",
        "turn:192.0.2.1:80?transport=tcp",
        "turn:turn.cloudflare.com.:3478?transport=udp",
        "stun:stun.cloudflare.com.",
    ] {
        assert!(is_ice_url(ok), "{ok}");
    }
    for bad in [
        "turn:",
        "turns:?transport=tcp",
        "turn::3478",
        "turn:host:",
        "turn:host:0",
        "turn:host:65536",
        "turn:bad host:3478",
        "turn:-bad.example",
        "turn:a..b",
        "turn:.",
        "turn:host..:3478",
        "turn:.host:3478",
        "turn:[not-ipv6]:3478",
        "turn:host:3478?transport=sctp",
        "stun:host:3478?transport=udp",
        "https://not-ice.example",
    ] {
        assert!(!is_ice_url(bad), "{bad}");
    }
}
