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

/// 目印。`protect` は本文にもとからある `[[n]]` も目印にするので、戻すときに取り違えない。
static MARKER: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\[\[(\d+)\]\]").expect("marker"));
/// ラベルの `]` と目印の間に入った空白（改行は除く）。
static LINK_GAP: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"\][^\S\n]+\[\[(\d+)\]\]").expect("link gap"));
/// 本文の今の位置から始まる、訳させない部分（URL とメンションは `leading_url`・`mention_len`）。
static PROTECTED_HEAD: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(concat!(
        r"^(?:(?s:```.*?```)",   // コードブロック
        r"|`[^`\n]+`",           // インラインコード
        r"|\[\[\d+\]\]",         // 本文にもとからある目印
        r"|:[A-Za-z0-9_+\-]+:)", // カスタム絵文字
    ))
    .expect("protected pattern")
});
/// 閉じていない括弧の対応を探す長さ（`client-types/src/mfm.rs` の `URL_BRACKET_LOOKAHEAD` と同じ）。
const URL_BRACKET_LOOKAHEAD: usize = 1024;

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
///
/// URL とメンションの範囲は、表示（`client-types/src/mfm.rs` の `leading_url`・`link`・`mention`）と
/// 同じ規則で決める。URL に続く日本語は訳し、括弧を含む URL や `.`・`-` を含むユーザー名は途中で
/// 切らない。ラベル付きリンク `[label](url)` はラベルを訳し、宛先 `(url)` は日本語のパスも含めて残す。
pub fn protect(text: &str) -> (String, Vec<String>) {
    let mut kept = Vec::new();
    let mut out = String::with_capacity(text.len());
    let mut at = 0;
    while at < text.len() {
        let before = &text[..at];
        let rest = &text[at..];
        let len = PROTECTED_HEAD
            .find(rest)
            .map(|m| m.end())
            .or_else(|| {
                before
                    .ends_with(']')
                    .then(|| link_destination_len(rest))
                    .flatten()
            })
            .or_else(|| leading_url(rest).map(str::len))
            .or_else(|| mention_start(before).then(|| mention_len(rest)).flatten());
        let len = match len {
            Some(len) => {
                kept.push(rest[..len].to_string());
                out.push_str(&format!("[[{}]]", kept.len() - 1));
                len
            }
            None => {
                let ch = rest.chars().next().expect("non-empty rest");
                out.push(ch);
                ch.len_utf8()
            }
        };
        at += len;
    }
    (out, kept)
}

/// ラベル付きリンクの宛先 `(https://…)` の長さ（括弧を含む）。`rest` は `]` の直後。表示
/// （`client-types/src/mfm.rs` の `destination_end`）と同じく、同じ行の最初の `)` までを宛先とする。
/// 宛先の途中に空白があるもの、次のリンクの `](` を含むものはリンクではない。
fn link_destination_len(rest: &str) -> Option<usize> {
    let inner = rest.strip_prefix('(')?;
    if !(inner.starts_with("https://") || inner.starts_with("http://")) {
        return None;
    }
    let line = &inner[..inner.find('\n').unwrap_or(inner.len())];
    let close = line.find(')')?;
    let destination = &line[..close];
    if destination.contains("](") || destination.trim_end().contains(char::is_whitespace) {
        return None;
    }
    Some(close + 2)
}

/// `@` の直前の本文 `before` が、メンションを始めてよい位置か。表示（`client-types/src/mfm.rs` の
/// `is_boundary`）と同じ文字のほか、太字などの装飾（`WRAPPERS`）の中身の先頭も含める。
fn mention_start(before: &str) -> bool {
    const OPENERS: &[&str] = &["**", "~~", "<b>", "<i>", "<s>", "<small>", "<center>"];
    before
        .chars()
        .next_back()
        .is_none_or(|ch| ch.is_whitespace() || "([{<（「『\"'。、".contains(ch))
        || OPENERS.iter().any(|open| before.ends_with(open))
}

/// `rest` の先頭の `@user` または `@user@host` の長さ。末尾の `.` と `@` は文の句読点として除く
/// （`client-types/src/mfm.rs` の `mention` と同じ）。
fn mention_len(rest: &str) -> Option<usize> {
    let body = rest.strip_prefix('@')?;
    let end = body
        .find(|c: char| !(c.is_ascii_alphanumeric() || "._-@".contains(c)))
        .unwrap_or(body.len());
    let name = body[..end].trim_end_matches(['.', '@']);
    (!name.is_empty()).then_some(name.len() + 1)
}

/// `text` の先頭の `http://` か `https://` の URL（`client-types/src/mfm.rs` の `leading_url` と同じ規則）。
/// URL に使う ASCII の文字と、対応のとれた括弧までを URL とし、末尾の `.` と `,` は除く。
fn leading_url(text: &str) -> Option<&str> {
    let scheme = ["https://", "http://"]
        .into_iter()
        .find(|scheme| {
            text.get(..scheme.len())
                .is_some_and(|s| s.eq_ignore_ascii_case(scheme))
        })?
        .len();
    let mut open: Vec<(usize, char)> = Vec::new();
    let mut end = text.len();
    for (at, ch) in text.char_indices().skip(scheme) {
        if open
            .first()
            .is_some_and(|(from, _)| at - from > URL_BRACKET_LOOKAHEAD)
        {
            end = at;
            break;
        }
        let used = match ch {
            '(' | '[' => {
                open.push((at, if ch == '(' { ')' } else { ']' }));
                true
            }
            ')' | ']' => {
                let paired = open.last().is_some_and(|(_, close)| *close == ch);
                if paired {
                    open.pop();
                }
                paired
            }
            _ => ch.is_ascii_alphanumeric() || "._,/:%#@$&?!~=+-".contains(ch),
        };
        if !used {
            end = at;
            break;
        }
    }
    if let Some((at, _)) = open.first() {
        end = *at;
    }
    let url = text[..end].trim_end_matches(['.', ',']);
    (url.len() > scheme).then_some(url)
}

/// `protect` の目印を元に戻す。目印が欠けたり、重なったり、一覧にない番号があったりしたら `None`
/// （URL やコードが消えたり増えたりした訳を、成功として返さないため）。
pub fn restore(text: &str, kept: &[String]) -> Option<String> {
    // ラベル付きリンクの宛先（`protect` が `(url)` を括弧ごと目印にしたもの）は、ラベルの `]` の
    // 直後に無いとリンクにならない。訳で `] [[n]]` と空白が入ったら詰め、それでも `]` の直後に
    // 無ければ、リンクが壊れた訳として扱う。
    let is_destination = |index: usize| kept.get(index).is_some_and(|k| k.starts_with('('));
    let original = text;
    let text = LINK_GAP.replace_all(text, |caps: &regex::Captures<'_>| {
        let whole = caps.get(0).expect("match");
        let marker = &caps[0][caps[0].rfind("[[").expect("marker")..];
        if caps[1].parse::<usize>().is_ok_and(is_destination)
            && closes_label(&original[..whole.start() + 1])
        {
            format!("]{marker}")
        } else {
            caps[0].to_string()
        }
    });
    let mut seen = vec![false; kept.len()];
    for caps in MARKER.captures_iter(&text) {
        let index = caps[1].parse::<usize>().ok().filter(|i| *i < kept.len())?;
        if std::mem::replace(&mut seen[index], true) {
            return None;
        }
        let start = caps.get(0).expect("match").start();
        if is_destination(index) && !closes_label(&text[..start]) {
            return None;
        }
    }
    if seen.contains(&false) {
        return None;
    }
    Some(
        MARKER
            .replace_all(&text, |caps: &regex::Captures<'_>| {
                kept[caps[1].parse::<usize>().expect("checked marker")].clone()
            })
            .into_owned(),
    )
}

/// `prefix` が、ラベル `[label]` を閉じる `]` で終わるか。同じ行の中で、目印 `[[n]]` を
/// ひとまとまりの文字として扱い（目印の括弧は数えない）、末尾の `]` に対応する `[` があるかを見る。
fn closes_label(prefix: &str) -> bool {
    let line = &prefix[prefix.rfind('\n').map_or(0, |i| i + 1)..];
    let line = MARKER.replace_all(line, "\u{FFFC}");
    let mut open = 0usize;
    let mut last_closed = false;
    for ch in line.chars() {
        last_closed = false;
        match ch {
            '[' => open += 1,
            ']' if open > 0 => {
                open -= 1;
                last_closed = true;
            }
            _ => {}
        }
    }
    last_closed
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

/// 訳が途中で打ち切られた、または目印が欠けた・増えた。
fn incomplete() -> AppError {
    AppError::Coded {
        status: axum::http::StatusCode::BAD_GATEWAY,
        code: "TRANSLATION_INCOMPLETE",
        message: "Translation was incomplete".into(),
        extra: Default::default(),
    }
}

/// 本文を訳す。`cache_key`（受信メッセージの ID）があれば、同じメッセージ・訳先・文体で、本文も同じ
/// ときだけキャッシュから返す。編集のほか、`updated_at` を変えずに本文を書き換える処理（Slack 連携の
/// メンションの書き換えなど）があっても、古い本文の訳を返さない。
pub async fn translate(
    base_url: Option<&str>,
    text: &str,
    target_lang: &str,
    form: Option<Form>,
    cache_key: Option<String>,
) -> Result<String, AppError> {
    let base_url = base_url.ok_or_else(unavailable)?;
    // 文体は `ja` のときだけ効くので、効く文体だけをキーに入れる。
    let form = form.filter(|_| target_lang == "ja");
    let cache_key = cache_key.map(|id| format!("{id}\u{0}{target_lang}\u{0}{form:?}"));
    if let Some(key) = &cache_key
        && let Some(hit) = CACHE.lock().expect("translate cache").get(key, text)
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
    let choice = &body["choices"][0];
    let raw = choice["text"]
        .as_str()
        .ok_or_else(|| AppError::BadGateway("Translation failed".into()))?;
    // llama.cpp は終わりまで訳すと `stop` を返す。`length`（`max_tokens` で打ち切り）のほか、
    // 終了理由が無い・`null` の応答も、最後まで訳したと確かめられないので成功にしない。
    if choice["finish_reason"].as_str() != Some("stop") {
        tracing::warn!(finish_reason = %choice["finish_reason"], "translation was cut off");
        return Err(incomplete());
    }
    let Some(translated) = restore(raw.replace(ZWSP, "").trim(), &kept) else {
        tracing::warn!(
            markers = kept.len(),
            "translation dropped or duplicated markers"
        );
        return Err(incomplete());
    };
    if let Some(key) = cache_key {
        CACHE
            .lock()
            .expect("translate cache")
            .insert(key, text.to_owned(), translated.clone());
    }
    Ok(translated)
}

#[derive(Default)]
struct Cache {
    /// キー → (原文, 訳文)。
    entries: HashMap<String, (String, String)>,
    order: VecDeque<String>,
}

impl Cache {
    fn get(&self, key: &str, source: &str) -> Option<String> {
        self.entries
            .get(key)
            .filter(|(cached, _)| cached == source)
            .map(|(_, translated)| translated.clone())
    }
    fn insert(&mut self, key: String, source: String, translated: String) {
        if self
            .entries
            .insert(key.clone(), (source, translated))
            .is_none()
        {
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
        assert_eq!(restore(&protected, &kept).as_deref(), Some(text));
    }

    #[test]
    fn protects_urls_and_mentions_like_the_mfm_renderer() {
        // URL に続く日本語は訳す。括弧の対応がとれた URL は最後まで、文末の `.` は含めない。
        let (protected, kept) = protect(
            "https://example.test/aを見て https://en.wikipedia.org/wiki/A_(B). (https://x.test/c)",
        );
        assert_eq!(protected, "[[0]]を見て [[1]]. ([[2]])");
        assert_eq!(
            kept,
            [
                "https://example.test/a",
                "https://en.wikipedia.org/wiki/A_(B)",
                "https://x.test/c"
            ]
        );
        // URL 内の @@ と、本文中の温かいメンションを別の目印として保護する。
        let (protected, kept) =
            protect("HTTP://x.test/~~@@alice~~ と hTtPs://x.test/(@@bob)です @@carol");
        assert_eq!(protected, "[[0]] と [[1]]です [[2]]");
        assert_eq!(
            kept,
            [
                "HTTP://x.test/~~@@alice~~",
                "hTtPs://x.test/(@@bob)",
                "@@carol"
            ]
        );
        // ユーザー名の `.`・`-` とリモートのホストまで。文末の `.` は含めない。メールアドレスは
        // メンションではない。
        let (protected, kept) = protect("@john.doe と @bob-smith@remote.test. a@b.test");
        assert_eq!(protected, "[[0]] と [[1]]. a@b.test");
        assert_eq!(kept, ["@john.doe", "@bob-smith@remote.test"]);
    }

    #[test]
    fn keeps_link_destinations_and_mentions_inside_decorations() {
        // ラベルは訳し、宛先は日本語のパスも含めて 1 つの目印にする。
        let (protected, kept) = protect(
            "[東京の記事](https://ja.wikipedia.org/wiki/東京) と ?[隠す](https://x.test/a b)",
        );
        assert_eq!(protected, "[東京の記事][[0]] と ?[隠す]([[1]] b)");
        assert_eq!(
            kept,
            ["(https://ja.wikipedia.org/wiki/東京)", "https://x.test/a"]
        );
        // 太字などの装飾の中身の先頭にあるメンション。
        let (protected, kept) = protect("**@alice** さん、<b>@bob</b>、x@carol");
        assert_eq!(protected, "**[[0]]** さん、<b>[[1]]</b>、x@carol");
        assert_eq!(kept, ["@alice", "@bob"]);
    }

    #[test]
    fn restore_rejects_missing_duplicated_or_unknown_markers() {
        let kept = ["x".to_string(), "y".to_string()];
        assert_eq!(restore("[[1]] [[0]]", &kept).as_deref(), Some("y x"));
        assert_eq!(restore("[[0]]", &kept), None);
        assert_eq!(restore("[[0]] [[0]] [[1]]", &kept), None);
        assert_eq!(restore("[[0]] [[1]] [[2]]", &kept), None);
    }

    #[test]
    fn restore_keeps_link_destinations_next_to_their_labels() {
        let kept = ["(https://x.test/東京)".to_string(), "@bob".to_string()];
        // 訳でラベルと宛先の間に空白が入っても詰める。目印が宛先でなければ詰めない。
        assert_eq!(
            restore("[Tokyo] [[0]] [hi] [[1]]", &kept).as_deref(),
            Some("[Tokyo](https://x.test/東京) [hi] @bob")
        );
        // ラベルから離れた宛先は、リンクが壊れた訳。
        assert_eq!(restore("[Tokyo] see [[0]] [[1]]", &kept), None);
        assert_eq!(restore("[[0]] [[1]]", &kept), None);
        // ラベルと宛先の間に別の目印が入った訳も、リンクが壊れている（`]` は目印の閉じ括弧）。
        let kept = [":book:".to_string(), "(https://x.test/a)".to_string()];
        assert_eq!(restore("[Guide] [[0]] [[1]]", &kept), None);
        assert_eq!(restore("[Guide] [[0]][[1]]", &kept), None);
        // 別の目印の `[` は、ラベルの開始にならない。
        assert_eq!(restore("[[0]] Guide] [[1]]", &kept), None);
        assert_eq!(restore("[[0]] Guide][[1]]", &kept), None);
        assert_eq!(
            restore("[[0]] [Guide] [[1]]", &kept).as_deref(),
            Some(":book: [Guide](https://x.test/a)")
        );
        // ラベルの末尾が目印でも、ラベルの `]` の直後なら正しい。
        assert_eq!(
            restore("[Guide [[0]]][[1]]", &kept).as_deref(),
            Some("[Guide :book:](https://x.test/a)")
        );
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
            cache.insert(i.to_string(), "src".into(), i.to_string());
        }
        assert!(cache.get("0", "src").is_none());
        let last = CACHE_CAPACITY.to_string();
        assert_eq!(cache.get(&last, "src").as_deref(), Some("2000"));
        // 本文が変わっていたら使わない。
        assert!(cache.get(&last, "changed").is_none());
    }

    #[test]
    fn rejects_unknown_target() {
        assert!(validate_target("ko").is_ok());
        assert!(validate_target("yue").is_err());
        assert!(validate_url("http://plamo-translate:8080").is_ok());
        assert!(validate_url("http://u:p@host").is_err());
    }
}
