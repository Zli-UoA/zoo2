//! メッセージ翻訳。PLaMo 3 Translate を動かす llama.cpp server（`TRANSLATE_URL`）を呼ぶ。
//!
//! - プロンプトはモデルの README が本番で勧める PFML3 形式で組み、Completions API（`/v1/completions`）に渡す。
//! - 本文の中のメンション・絵文字・URL・コードは訳させずに残すため、番号付きの目印に置き換えてから訳し、
//!   訳文で元に戻す（`protect` / `restore`）。
//! - 本文に PFML3 の特殊トークンと同じ文字列があると、llama.cpp はそれを特殊トークンとして読む。
//!   指示を差し込めないよう、`<|` の間にゼロ幅スペースを挟んでから渡し、訳文からは取り除く。
//! - CPU で動かすので、同時に訳す数を `MAX_CONCURRENT` に抑え、受信メッセージの訳文はメモリにキャッシュする。
//!   訳文は DB に保存しない。
use std::{
    collections::{HashMap, VecDeque},
    sync::{LazyLock, Mutex},
    time::Duration,
};

use regex::Regex;
use serde_json::{Value, json};
use tokio::sync::Semaphore;

use crate::error::AppError;

/// 訳先として受け付ける言語（PLaMo 3 Translate の言語コード）。UI の 7 ロケールはこのどれかに対応づける。
pub const TARGET_LANGS: &[&str] = &["ja", "en", "zh-hans", "zh-hant", "ko"];
/// 一度に訳せる本文の上限（文字数）。メッセージ本文の上限より小さい長文は、CPU では時間がかかりすぎる。
pub const MAX_TEXT_CHARS: usize = 4000;
/// 同時に訳す数の上限。llama.cpp server の `--parallel` と合わせる。
pub const MAX_CONCURRENT: usize = 2;
/// 訳文のキャッシュの件数。
const CACHE_CAPACITY: usize = 2000;
/// 生成するトークン数の上限。
const MAX_TOKENS: usize = 2048;
/// 同時実行の空きを待つ時間。
const PERMIT_WAIT: Duration = Duration::from_secs(3);

static PERMITS: Semaphore = Semaphore::const_new(MAX_CONCURRENT);
static CACHE: LazyLock<Mutex<Cache>> = LazyLock::new(|| Mutex::new(Cache::default()));
static CLIENT: LazyLock<reqwest::Client> = LazyLock::new(|| {
    reqwest::Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(Duration::from_secs(5))
        .timeout(Duration::from_secs(30))
        .build()
        .expect("translate HTTP client")
});

/// 訳させない部分。上から順に置き換える（コードブロックの中の URL などを二重に置き換えない）。
static PROTECTED: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(concat!(
        r"(?s)```.*?```",                        // コードブロック
        r"|`[^`\n]+`",                           // インラインコード
        r"|https?://[^\s<>()\[\]]+",             // URL
        r"|@[A-Za-z0-9_]+(?:@[A-Za-z0-9.\-]+)?", // メンション（リモートを含む）
        r"|:[A-Za-z0-9_+\-]+:",                  // カスタム絵文字
    ))
    .expect("protected pattern")
});
static MARKER: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\[\[(\d+)\]\]").expect("marker"));
/// 本文にもとからある `[[n]]` も、戻すときに取り違えないよう目印にする。
static MARKER_OR_PROTECTED: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(&format!("{}|{}", MARKER.as_str(), PROTECTED.as_str())).expect("protect pattern")
});

#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Form {
    Plain,
    Polite,
}

pub fn validate_url(url: &str) -> Result<(), String> {
    let parsed = reqwest::Url::parse(url).map_err(|_| "Invalid TRANSLATE_URL")?;
    if !matches!(parsed.scheme(), "http" | "https")
        || parsed.host_str().is_none()
        || !parsed.username().is_empty()
        || parsed.password().is_some()
        || parsed.query().is_some()
        || parsed.fragment().is_some()
    {
        return Err(
            "TRANSLATE_URL must be an HTTP(S) URL without credentials, query or fragment".into(),
        );
    }
    Ok(())
}

pub fn validate_target(lang: &str) -> Result<(), AppError> {
    if TARGET_LANGS.contains(&lang) {
        Ok(())
    } else {
        Err(AppError::BadRequest(format!(
            "target_lang must be one of {}",
            TARGET_LANGS.join(", ")
        )))
    }
}

/// 訳させない部分を `[[n]]` に置き換える。戻り値は置き換えた本文と、元の文字列の一覧。
pub fn protect(text: &str) -> (String, Vec<String>) {
    let mut kept = Vec::new();
    let replaced = MARKER_OR_PROTECTED.replace_all(text, |caps: &regex::Captures<'_>| {
        kept.push(caps[0].to_string());
        format!("[[{}]]", kept.len() - 1)
    });
    (replaced.into_owned(), kept)
}

/// `protect` の目印を元に戻す。訳文で目印が落ちたり重複したりしても、一覧にない番号はそのまま残す。
pub fn restore(text: &str, kept: &[String]) -> String {
    MARKER
        .replace_all(text, |caps: &regex::Captures<'_>| {
            caps[1]
                .parse::<usize>()
                .ok()
                .and_then(|i| kept.get(i))
                .cloned()
                .unwrap_or_else(|| caps[0].to_string())
        })
        .into_owned()
}

const ZWSP: char = '\u{200B}';

fn escape_special(text: &str) -> String {
    text.replace("<|", &format!("<{ZWSP}|"))
}

/// PFML3 のプロンプト。`<|plamo:bos|>` は llama.cpp が付けるので入れない。
pub fn build_prompt(text: &str, target_lang: &str, form: Option<Form>) -> String {
    let form = match (target_lang, form) {
        ("ja", Some(Form::Plain)) => "<|plamo:key|>form<|plamo:val|>plain",
        ("ja", Some(Form::Polite)) => "<|plamo:key|>form<|plamo:val|>polite",
        _ => "",
    };
    format!(
        "<|plamo:tag|>dataset<|plamo:msg|>translation\
         <|plamo:tag|>input<|plamo:msg|>{}\
         <|plamo:tag|>output<|plamo:key|>lang<|plamo:val|>{target_lang}{form}<|plamo:msg|>",
        escape_special(text)
    )
}

fn unavailable() -> AppError {
    AppError::ServiceUnavailable("Translation is unavailable".into())
}

/// 本文を訳す。`cache_key` があれば、同じキーの訳文をキャッシュから返す。
pub async fn translate(
    base_url: Option<&str>,
    text: &str,
    target_lang: &str,
    form: Option<Form>,
    cache_key: Option<String>,
) -> Result<String, AppError> {
    let base_url = base_url.ok_or_else(unavailable)?;
    if let Some(key) = &cache_key
        && let Some(hit) = CACHE.lock().expect("translate cache").get(key)
    {
        return Ok(hit);
    }
    if text.trim().is_empty() {
        return Ok(String::new());
    }
    let (protected, kept) = protect(text);
    // 空きを少しだけ待つ。それでも空かなければ 429 にして、待ち行列を伸ばさない。
    let _permit = tokio::time::timeout(PERMIT_WAIT, PERMITS.acquire())
        .await
        .map_err(|_| AppError::RateLimited)?
        .map_err(|_| unavailable())?;
    let response = CLIENT
        .post(format!("{}/v1/completions", base_url.trim_end_matches('/')))
        .json(&json!({
            "prompt": build_prompt(&protected, target_lang, form),
            "temperature": 0,
            "max_tokens": MAX_TOKENS,
            "stop": ["<|plamo:tag|>", "<|plamo:bos|>"],
        }))
        .send()
        .await
        .map_err(|e| {
            tracing::warn!(error = %e, "translate request failed");
            AppError::BadGateway("Translation server did not respond".into())
        })?;
    if !response.status().is_success() {
        tracing::warn!(status = %response.status(), "translate server returned an error");
        return Err(AppError::BadGateway("Translation failed".into()));
    }
    let body: Value = response
        .json()
        .await
        .map_err(|_| AppError::BadGateway("Translation failed".into()))?;
    let raw = body["choices"][0]["text"]
        .as_str()
        .ok_or_else(|| AppError::BadGateway("Translation failed".into()))?;
    let translated = restore(raw.replace(ZWSP, "").trim(), &kept);
    if let Some(key) = cache_key {
        CACHE
            .lock()
            .expect("translate cache")
            .insert(key, translated.clone());
    }
    Ok(translated)
}

#[derive(Default)]
struct Cache {
    entries: HashMap<String, String>,
    order: VecDeque<String>,
}

impl Cache {
    fn get(&self, key: &str) -> Option<String> {
        self.entries.get(key).cloned()
    }
    fn insert(&mut self, key: String, value: String) {
        if self.entries.insert(key.clone(), value).is_none() {
            self.order.push_back(key);
        }
        while self.order.len() > CACHE_CAPACITY {
            if let Some(old) = self.order.pop_front() {
                self.entries.remove(&old);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn protect_and_restore_round_trip() {
        let text =
            "@alice see https://example.com/a?b=1 and `code` :party: [[0]]\n```\nlet x = 1;\n```";
        let (protected, kept) = protect(text);
        assert_eq!(protected, "[[0]] see [[1]] and [[2]] [[3]] [[4]]\n[[5]]");
        assert_eq!(restore(&protected, &kept), text);
    }

    #[test]
    fn restore_keeps_unknown_markers() {
        assert_eq!(restore("[[0]] [[9]]", &["x".into()]), "x [[9]]");
    }

    #[test]
    fn prompt_escapes_special_tokens() {
        let prompt = build_prompt("a<|plamo:tag|>b", "en", None);
        assert!(prompt.contains("a<\u{200B}|plamo:tag|>b"));
        assert!(prompt.ends_with("<|plamo:val|>en<|plamo:msg|>"));
    }

    #[test]
    fn form_only_for_japanese() {
        assert!(build_prompt("x", "ja", Some(Form::Polite)).contains("form<|plamo:val|>polite"));
        assert!(!build_prompt("x", "en", Some(Form::Polite)).contains("form"));
    }

    #[test]
    fn cache_evicts_oldest() {
        let mut cache = Cache::default();
        for i in 0..=CACHE_CAPACITY {
            cache.insert(i.to_string(), i.to_string());
        }
        assert!(cache.get("0").is_none());
        assert_eq!(
            cache.get(&CACHE_CAPACITY.to_string()).as_deref(),
            Some("2000")
        );
    }

    #[test]
    fn rejects_unknown_target() {
        assert!(validate_target("ko").is_ok());
        assert!(validate_target("yue").is_err());
        assert!(validate_url("http://plamo-translate:8080").is_ok());
        assert!(validate_url("http://u:p@host").is_err());
    }
}
