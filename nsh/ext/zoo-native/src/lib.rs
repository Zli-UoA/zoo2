//! Zoo's shared Rust pieces for the NSH client.
//!
//! The MFM parser is the same `zoo2-client-types` parser the TUI uses, so the NSH
//! client renders the same syntax (bold, code, links, mentions, emoji shortcodes,
//! quotes and plain sections) without a separate TypeScript implementation.

mod e2ee;

pub use e2ee::E2eeStore;

use std::collections::{HashMap, HashSet};
use std::sync::{LazyLock, RwLock};

use base64::Engine as _;
use base64::engine::general_purpose::STANDARD as BASE64;
use nsh_core::prelude::*;
use serde_json::{Value, json};
use zoo2_client_types::accounts::AccountProfiles;
use zoo2_client_types::mfm;

static ACCOUNT_PROFILES: LazyLock<RwLock<AccountProfiles>> =
    LazyLock::new(|| RwLock::new(AccountProfiles::new()));

/// Shared Zoo logic available to the TSX app.
#[module]
pub struct Zoo;

#[module]
impl Zoo {
    /// Computes plaintext `mentions` for an encrypted message from its MFM body.
    pub fn encrypted_mentions(content: String, users: String) -> String {
        let parsed: Value = serde_json::from_str(&users).unwrap_or(Value::Null);
        let pairs: Vec<(&str, &str)> = parsed
            .as_object()
            .into_iter()
            .flat_map(|map| map.iter())
            .filter_map(|(id, name)| Some((id.as_str(), name.as_str()?)))
            .collect();
        let mentions = zoo2_client_types::mentions::encrypted_mentions(&content, pairs);
        json!({
            "user_ids": mentions.user_ids,
            "warm_user_ids": mentions.warm_user_ids,
            "channel": mentions.channel,
            "here": mentions.here,
        })
        .to_string()
    }

    /// Renders a valid BlurHash placeholder as a 32×32 PNG `data:` URL, or `null` when it is malformed.
    pub fn blurhash_data_url(hash: String) -> Option<String> {
        if !valid_blurhash(&hash) {
            return None;
        }
        let pixels = blurhash::decode(&hash, 32, 32, 1.0).ok()?;
        let image = image::RgbaImage::from_raw(32, 32, pixels)?;
        let mut png = Vec::new();
        let mut cursor = std::io::Cursor::new(&mut png);
        image::DynamicImage::ImageRgba8(image)
            .write_to(&mut cursor, image::ImageFormat::Png)
            .ok()?;
        Some(format!("data:image/png;base64,{}", BASE64.encode(&png)))
    }

    /// Replaces the shortcode dictionary and custom emoji names used by the MFM parser.
    pub fn set_emoji_catalog(shortcodes: String, custom: String) -> bool {
        let shortcodes: HashMap<String, String> =
            serde_json::from_str(&shortcodes).unwrap_or_default();
        let custom: HashSet<String> = serde_json::from_str::<Vec<String>>(&custom)
            .unwrap_or_default()
            .into_iter()
            .collect();
        mfm::set_emoji_catalog(shortcodes, custom);
        true
    }

    /// Replaces the AuthZ account directory used to resolve `:@name:` and mentions.
    /// Accepts either the `/api/emoji-accounts` object or a plain array of accounts.
    pub fn set_account_profiles(accounts: String) -> bool {
        #[derive(serde::Deserialize)]
        struct Directory {
            accounts: Vec<zoo2_client_types::accounts::AccountProfile>,
        }
        let parsed =
            serde_json::from_str::<Vec<zoo2_client_types::accounts::AccountProfile>>(&accounts)
                .or_else(|_| serde_json::from_str::<Directory>(&accounts).map(|d| d.accounts));
        let Ok(list) = parsed else {
            return false;
        };
        let mut profiles = AccountProfiles::new();
        for profile in list {
            if !profile.username.is_empty() {
                profiles.insert(profile.username.clone(), profile);
            }
        }
        *ACCOUNT_PROFILES.write().unwrap() = profiles;
        true
    }

    /// Reads the first QR code in a PNG, JPEG, GIF or WebP image and returns its bytes.
    /// `None` when the image can't be read or contains no readable QR code.
    pub fn decode_qr_image(bytes: Vec<u8>) -> Option<Vec<u8>> {
        let image = image::load_from_memory(&bytes).ok()?.to_luma8();
        let mut prepared = rqrr::PreparedImage::prepare(image);
        for grid in prepared.detect_grids() {
            let mut out = Vec::new();
            if grid.decode_to(&mut out).is_ok() && !out.is_empty() {
                return Some(out);
            }
        }
        None
    }

    /// Parses this app's channel and message links in MFM content using the shared parser.
    pub fn parse_channel_link(href: String, app_base_url: String) -> Option<String> {
        let target = zoo2_client_types::links::parse_channel_link(&href, &app_base_url)?;
        serde_json::to_string(&json!({
            "channelId": target.channel_id,
            "messageId": target.message_id,
            "threadId": target.thread_id,
        }))
        .ok()
    }

    /// Lists embedded, bare and fetch-target links for an MFM body using the shared rules.
    pub fn channel_link_plan(content: String, app_base_url: String) -> String {
        use zoo2_client_types::links;
        fn with_url(links: Vec<(String, links::LinkTarget)>) -> Vec<Value> {
            links
                .into_iter()
                .map(|(url, target)| {
                    json!({
                        "url": url,
                        "channelId": target.channel_id,
                        "messageId": target.message_id,
                        "threadId": target.thread_id,
                    })
                })
                .collect()
        }
        fn targets(links: Vec<links::LinkTarget>) -> Vec<Value> {
            links
                .into_iter()
                .map(|target| {
                    json!({
                        "channelId": target.channel_id,
                        "messageId": target.message_id,
                        "threadId": target.thread_id,
                    })
                })
                .collect()
        }
        let embedded = links::embedded_links(&content, &app_base_url);
        let bare = links::bare_links(&content, &app_base_url);
        let all = links::app_links(&content, &app_base_url);
        let fetch = links::fetch_targets(&content, &app_base_url, &embedded, &all);
        json!({
            "embedded": with_url(embedded),
            "bare": with_url(bare),
            "all": with_url(all),
            "fetch": targets(fetch),
        })
        .to_string()
    }

    /// Plain-text excerpt for a linked message card, without MFM markup or link destinations.
    pub fn channel_link_excerpt(content: String) -> String {
        zoo2_client_types::links::excerpt(&content)
    }

    /// Parses MFM into lines of styled spans as JSON.
    pub fn parse_mfm(content: String, me: String) -> String {
        let me = (!me.is_empty()).then_some(me.as_str());
        let parsed = {
            let profiles = ACCOUNT_PROFILES.read().unwrap();
            mfm::parse_rich_with_accounts(&content, me, &profiles)
        };
        let lines: Vec<serde_json::Value> = parsed
            .into_iter()
            .map(|line| {
                let heading = line.heading;
                let code_block_id = line.code_block.as_ref().map(|block| block.id);
                let code_language = line.code_block.as_ref().map(|block| block.language.clone());
                json!({
                    "headingLevel": heading,
                    "codeBlockId": code_block_id,
                    "codeLanguage": code_language,
                    "spans": line
                        .spans
                        .into_iter()
                        .map(|span| {
                            let effects: Vec<serde_json::Value> = span
                                .effects
                                .into_iter()
                                .map(|effect| {
                                    let args: serde_json::Map<String, Value> = effect
                                        .args
                                        .into_iter()
                                        .map(|(key, value)| (key, Value::String(value)))
                                        .collect();
                                    json!({
                                        "id": effect.id,
                                        "name": effect.name,
                                        "args": args,
                                    })
                                })
                                .collect();
                            json!({
                                "content": span.content,
                                "tone": match span.style.tone {
                                    mfm::Tone::Default => "default",
                                    mfm::Tone::Code => "code",
                                    mfm::Tone::Link => "link",
                                    mfm::Tone::Mention => "mention",
                                    mfm::Tone::Hashtag => "hashtag",
                                    mfm::Tone::Math => "math",
                                    mfm::Tone::Quote => "quote",
                                },
                                "bold": span.style.bold,
                                "italic": span.style.italic,
                                "underlined": span.style.underlined,
                                "crossedOut": span.style.crossed_out,
                                "dim": span.style.dim,
                                "reversed": span.style.reversed,
                                "center": span.style.center,
                                "href": span.href,
                                "bare": span.bare,
                                "silent": span.silent,
                                "avatarUrl": span.avatar_url,
                                "avatarFallback": span.avatar_fallback,
                                "accountName": span.account_name,
                                "mathBlock": span.math_block,
                                "rubyReading": span.ruby_reading,
                                "rubyStart": span.ruby_start,
                                "unixTime": span.unix_time,
                                "effects": effects,
                            })
                        })
                        .collect::<Vec<_>>(),
                })
            })
            .collect();
        serde_json::to_string(&lines).unwrap_or_else(|_| "[]".to_owned())
    }
}

// BlurHash uses base83 and 1..=9 components on each axis (6..=166 bytes).
fn valid_blurhash(hash: &str) -> bool {
    const BASE83: &[u8] =
        b"0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz#$%*+,-.:;=?@[]^_{|}~";
    let bytes = hash.as_bytes();
    if !(6..=166).contains(&bytes.len()) || !bytes.iter().all(|b| BASE83.contains(b)) {
        return false;
    }
    let size = BASE83.iter().position(|b| *b == bytes[0]).unwrap();
    size <= 80 && bytes.len() == 4 + 2 * (size % 9 + 1) * (size / 9 + 1)
}

#[native_module("zoo-native")]
fn native(registry: &mut Registry) {
    registry.module::<Zoo>();
    registry.class::<E2eeStore>();
}

#[cfg(test)]
mod tests {
    use super::Zoo;

    #[test]
    fn decodes_binary_qr_from_png() {
        let data = b"MATRIX\x02\x00\x00\x04\x00\xff\x01binary-qr-payload\xfe";
        let code = qrcodegen::QrCode::encode_segments(
            &[qrcodegen::QrSegment::make_bytes(data)],
            qrcodegen::QrCodeEcc::Medium,
        )
        .expect("QR をエンコードできる");
        let size = code.size() as u32;
        let border = 4u32;
        let scale = 4u32;
        let dim = (size + border * 2) * scale;
        let mut image = image::GrayImage::from_pixel(dim, dim, image::Luma([255]));
        for y in 0..size {
            for x in 0..size {
                if code.get_module(x as i32, y as i32) {
                    for dy in 0..scale {
                        for dx in 0..scale {
                            image.put_pixel(
                                (x + border) * scale + dx,
                                (y + border) * scale + dy,
                                image::Luma([0]),
                            );
                        }
                    }
                }
            }
        }
        let mut png = Vec::new();
        let mut cursor = std::io::Cursor::new(&mut png);
        image::DynamicImage::ImageLuma8(image)
            .write_to(&mut cursor, image::ImageFormat::Png)
            .expect("PNG にできる");
        assert_eq!(Zoo::decode_qr_image(png).as_deref(), Some(data.as_slice()));
        assert_eq!(Zoo::decode_qr_image(b"not an image".to_vec()), None);
    }

    #[test]
    fn renders_valid_blurhash_as_data_url_png() {
        use base64::Engine as _;
        let url = Zoo::blurhash_data_url("LEHV6nWB2yk8pyo0adR*.7kCMdnj".to_string())
            .expect("valid blurhash");
        assert!(url.starts_with("data:image/png;base64,"));
        let encoded = url.strip_prefix("data:image/png;base64,").unwrap();
        let png = super::BASE64.decode(encoded).expect("base64 PNG");
        let image = image::load_from_memory(&png).expect("PNG").to_rgba8();
        assert_eq!(image.dimensions(), (32, 32));
        assert!(
            image
                .pixels()
                .any(|pixel| pixel.0 != image.get_pixel(0, 0).0),
            "the BlurHash decodes to a varying preview, not a single color"
        );
        assert_eq!(
            Zoo::blurhash_data_url("LEHV6nWB2yk8pyo0adR*.7kCMdnj".to_string()),
            Some(url)
        );
        for invalid in [
            "",
            "short",
            "!EHV6nWB2yk8pyo0adR*.7kCMdnj",
            "LEHV6nWB2yk8pyo0adR*.7kCMdnjx",
        ] {
            assert_eq!(Zoo::blurhash_data_url(invalid.to_string()), None);
        }
        let too_long = format!("{}{}", "0000", "0".repeat(163));
        assert_eq!(Zoo::blurhash_data_url(too_long), None);
    }

    #[test]
    fn parses_rich_mfm_with_accounts_math_and_ruby() {
        assert!(Zoo::set_account_profiles(
            r#"[{"username":"alice","display_name":"AuthZ Name","avatar_url":"https://emoji.example/a"}]"#
                .to_owned()
        ));
        let parsed: serde_json::Value = serde_json::from_str(&Zoo::parse_mfm(
            "\\(x^2\\) \\[\\frac{a}{b}\\] $[ruby 漢字 かんじ] :@alice: @alice".to_owned(),
            String::new(),
        ))
        .unwrap();
        let spans = parsed[0]["spans"].as_array().unwrap();
        let math: Vec<_> = spans.iter().filter(|span| span["tone"] == "math").collect();
        assert_eq!(math.len(), 2);
        assert_eq!(math[0]["mathBlock"], false);
        assert_eq!(math[1]["mathBlock"], true);
        assert!(
            spans
                .iter()
                .any(|span| span["rubyReading"] == "かんじ" && span["content"] == "漢字")
        );
        let account = spans
            .iter()
            .find(|span| span["accountName"] == "alice" && span["content"] == ":@alice:")
            .expect("account emoji span");
        assert_eq!(account["avatarUrl"], "https://emoji.example/a");
        assert_eq!(account["avatarFallback"], "A");
        let mention = spans
            .iter()
            .find(|span| span["accountName"] == "alice" && span["content"] == "◉")
            .expect("mention icon span");
        assert_eq!(mention["avatarUrl"], "https://emoji.example/a");
        let rich: serde_json::Value = serde_json::from_str(&Zoo::parse_mfm(
            "# Heading #\n$[jelly.speed=2s **hi**] $[unknown raw]\n```rust\nfn main() {}\n```"
                .to_owned(),
            String::new(),
        ))
        .unwrap();
        assert_eq!(rich[0]["headingLevel"], 1);
        assert_eq!(rich[0]["spans"][0]["content"], "Heading");
        let effect = &rich[1]["spans"][0]["effects"][0];
        assert_eq!(effect["name"], "jelly");
        assert_eq!(effect["args"]["speed"], "2s");
        assert_eq!(effect["args"]["alternate"], serde_json::Value::Null);
        assert_eq!(rich[1]["spans"][0]["content"], "hi");
        assert_eq!(rich[1]["spans"][2]["content"], "$[unknown raw]");
        assert_eq!(rich[2]["codeBlockId"], 1);
        assert_eq!(rich[2]["codeLanguage"], "rust");
        assert_eq!(rich[2]["spans"][0]["content"], "fn main() {}");
        let centered: serde_json::Value = serde_json::from_str(&Zoo::parse_mfm(
            "<center>中央</center> $[unixtime 0] $[clickable.ev=ping open]".to_owned(),
            String::new(),
        ))
        .unwrap();
        let extra = centered[0]["spans"].as_array().unwrap();
        assert_eq!(extra[0]["content"], "中央");
        assert_eq!(extra[0]["center"], true);
        assert!(
            extra
                .iter()
                .any(|span| span["unixTime"] == 0 && span["center"] == false)
        );
        assert!(
            extra
                .iter()
                .any(|span| span["content"] == "open" && span["effects"][0]["name"] == "clickable")
        );
        assert!(!Zoo::set_account_profiles("not json".to_owned()));
        assert!(Zoo::set_account_profiles("[]".to_owned()));
        let reset: serde_json::Value =
            serde_json::from_str(&Zoo::parse_mfm(":@alice:".to_owned(), String::new())).unwrap();
        assert_eq!(
            reset[0]["spans"][0]["avatarFallback"],
            serde_json::Value::Null
        );
    }

    #[test]
    fn channel_link_plan_uses_shared_rules_and_excerpts() {
        let base = "https://zoo.example";
        let plan: serde_json::Value = serde_json::from_str(&Zoo::channel_link_plan(
            "https://zoo.example/channels/c2?message=m3 `https://zoo.example/channels/code` \
             ?[quiet](https://zoo.example/channels/quiet) \
             [label](https://zoo.example/channels/c2?thread=t1) \
             https://example.com/x <plain>https://zoo.example/channels/plain</plain> \
             https://zoo.example/channels/c3"
                .to_owned(),
            base.to_owned(),
        ))
        .unwrap();
        let embedded: Vec<_> = plan["embedded"]
            .as_array()
            .unwrap()
            .iter()
            .map(|entry| entry["channelId"].as_str().unwrap())
            .collect();
        assert_eq!(embedded, ["c2", "c2"]);
        let bare: Vec<_> = plan["bare"]
            .as_array()
            .unwrap()
            .iter()
            .map(|entry| entry["channelId"].as_str().unwrap())
            .collect();
        assert_eq!(bare, ["c2", "c3"]);
        let message = &plan["embedded"][0];
        assert_eq!(message["messageId"], "m3");
        assert_eq!(message["threadId"], serde_json::Value::Null);
        assert_eq!(plan["embedded"][1]["threadId"], "t1");
        let fetch: Vec<_> = plan["fetch"]
            .as_array()
            .unwrap()
            .iter()
            .map(|entry| {
                entry["messageId"]
                    .as_str()
                    .or_else(|| entry["threadId"].as_str())
                    .unwrap_or("")
            })
            .collect();
        assert_eq!(fetch, ["m3", "t1"]);
        let target: serde_json::Value = serde_json::from_str(
            &Zoo::parse_channel_link(
                "https://zoo.example/channels/c2?message=m3".to_owned(),
                base.to_owned(),
            )
            .unwrap(),
        )
        .unwrap();
        assert_eq!(target["channelId"], "c2");
        assert_eq!(target["messageId"], "m3");
        assert!(
            Zoo::parse_channel_link(
                "https://other.example/channels/c2".to_owned(),
                base.to_owned()
            )
            .is_none()
        );
        assert_eq!(
            Zoo::channel_link_excerpt(
                "**太字** [リンク](https://example.com/x) `a`\n```rs\ncode\n```".to_owned()
            ),
            "太字 リンク a code"
        );
    }
}
