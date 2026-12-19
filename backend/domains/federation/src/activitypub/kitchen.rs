//! Resolve only pairs in the bundled Emoji Kitchen catalog; no user-supplied URLs.
use super::Core;
use serde::Deserialize;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{collections::HashMap, sync::LazyLock};

#[derive(Deserialize)]
struct Catalog {
    emojis: Vec<(String, String, String)>,
    dates: Vec<String>,
    pairs: HashMap<String, usize>,
}
static CATALOG: LazyLock<Catalog> = LazyLock::new(|| {
    serde_json::from_str(include_str!(
        "../../../../../frontend/src/lib/emoji/emoji-kitchen.json"
    ))
    .expect("bundled Emoji Kitchen catalog")
});
static INDICES: LazyLock<HashMap<String, usize>> = LazyLock::new(|| {
    CATALOG
        .emojis
        .iter()
        .enumerate()
        .map(|(i, e)| (canonical(&e.0), i))
        .collect()
});

fn canonical(code: &str) -> String {
    code.split('-')
        .filter(|part| *part != "fe0f")
        .collect::<Vec<_>>()
        .join("-")
}

pub fn emoji(ports: &dyn Core, value: &str) -> Option<Value> {
    if value.len() > 256 {
        return None;
    }
    let raw = if value.starts_with("kitchen:") {
        value.to_owned()
    } else {
        format!(
            "kitchen:{}",
            value.strip_prefix(":kitchen_")?.strip_suffix(':')?
        )
    };
    let normalized = ports.normalize_emoji(&raw)?;
    let (left, right) = normalized.strip_prefix("kitchen:")?.split_once('_')?;
    let (a, b) = (
        *INDICES.get(&canonical(left))?,
        *INDICES.get(&canonical(right))?,
    );
    let (a, b) = (a.min(b), a.max(b));
    let packed = *CATALOG.pairs.get(&format!("{a}_{b}"))?;
    let (left, right) = if packed % 2 == 0 { (a, b) } else { (b, a) };
    let code = |i: usize| {
        CATALOG.emojis[i]
            .0
            .split('-')
            .map(|p| format!("u{p}"))
            .collect::<Vec<_>>()
            .join("-")
    };
    let (left, right) = (code(left), code(right));
    let date = CATALOG.dates.get(packed / 2)?;
    let url = format!(
        "https://www.gstatic.com/android/keyboard/emojikitchen/{date}/{left}/{left}_{right}.png"
    );
    let image_id = Sha256::digest(url.as_bytes())
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect::<String>();
    let mut parts = [
        canonical(&CATALOG.emojis[a].0),
        canonical(&CATALOG.emojis[b].0),
    ];
    parts.sort();
    let name = if value.starts_with(':') {
        value.to_owned()
    } else {
        format!(":kitchen_{}_{}:", parts[0], parts[1])
    };
    Some(
        json!({"id":url,"url":url,"image_id":image_id,"name":name,"local":true,"width":512,"height":512}),
    )
}

#[doc(hidden)]

pub fn content_emojis(ports: &dyn Core, content: &str) -> Vec<Value> {
    static SHORTCODE: LazyLock<regex::Regex> =
        LazyLock::new(|| regex::Regex::new(r":kitchen_[a-f0-9-]+_[a-f0-9-]+:").unwrap());
    let mut seen = std::collections::HashSet::new();
    SHORTCODE
        .find_iter(content)
        .filter_map(|m| {
            if seen.insert(m.as_str()) {
                emoji(ports, m.as_str())
            } else {
                None
            }
        })
        .collect()
}
