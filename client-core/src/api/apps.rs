//! App のコマンド・ショートカット・部品の操作（docs/apps.md の「対話画面・ファイル・リンク」）。
//!
//! コマンドの一覧は、`/` の補完を開いたときに 1 回だけ取る（Web の `useChannelCommands` と同じ）。
//! メッセージのショートカットの一覧も、選ぶ画面を開いたときに 1 回だけ取る。どちらもポーリングしない。

use anyhow::Result;
use reqwest::Method;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use super::{ApiClient, segment};

/// コマンド・ショートカット・部品の操作の POST の期限。サーバーはイベントを積むだけで、App の応答は
/// 待たない（数件の主キー参照と挿入）ので、10 秒の読み取りの上限に、書き込みの余裕を足した値にする。
/// 認証の準備（トークンの更新）から応答の本文を読み終えるまでを、この 1 つの期限に入れる。送ったあとに
/// 期限を過ぎても、サーバーでは実行されていることがある。
const APP_INVOKE_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(15);

/// 要求をサーバーに届けなかった。App では実行されていない。
#[derive(Debug, thiserror::Error)]
pub enum NotSent {
    /// 認証の準備（トークンの更新など）が期限までに終わらなかった。
    #[error("認証の準備が間に合いませんでした")]
    Credentials,
    /// サーバーに接続できなかった（要求の送信を始める前）。
    #[error("サーバーに接続できませんでした")]
    Connect,
}

/// 要求を送り始めたあとに、バックエンドの結果を受け取れなかった。サーバーはイベントを積んでから応答する
/// ので、App では実行されているかもしれない。
#[derive(Debug, thiserror::Error)]
pub enum Uncertain {
    /// 期限切れ・切断・成功の応答の本文の欠落。
    #[error("応答を受け取れませんでした: {0}")]
    Response(#[source] reqwest::Error),
    /// 途中のゲートウェイ（リバースプロキシ）が 502・504 で答えた。バックエンドが要求を受けて処理した
    /// あとに、接続が切れたか時間切れになったことがある。
    #[error("サーバーの結果を受け取れませんでした (HTTP {0})")]
    Gateway(reqwest::StatusCode),
}

/// Web の `String.prototype.trim` と `\s` が空白とみなす文字（ECMAScript の WhiteSpace と
/// LineTerminator）。Rust の `char::is_whitespace` との違いは、U+FEFF（BOM）を含み、U+0085 を含まない
/// こと。コマンドの判定を Web とそろえるために使う。
pub fn is_web_whitespace(c: char) -> bool {
    c == '\u{feff}' || (c.is_whitespace() && c != '\u{85}')
}

/// Web の `String.prototype.trim` と同じく、前後の空白を除く。
pub fn trim_like_web(text: &str) -> &str {
    text.trim_matches(is_web_whitespace)
}

/// `GET /api/apps/commands?channel_id=` の 1 件。同じ名前のコマンドが複数の App にあれば、App ごとに並ぶ。
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub struct AppCommand {
    pub app_id: String,
    pub app_name: String,
    pub name: String,
}

/// メッセージのショートカット（`GET /api/apps` の、承認済みの App の manifest の `message_shortcuts`）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MessageShortcut {
    pub app_id: String,
    pub app_name: String,
    pub name: String,
}

/// コマンドとショートカットに添える、利用者の端末のタイムゾーンと表示言語（docs/apps.md の
/// 「対話イベントの共通の値」）。サーバーはイベントの `data.client_timezone`・`data.client_locale` に写す。
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
pub struct AppClientContext {
    /// IANA 名（例 `Asia/Tokyo`）。分からなければ送らない（App は既定のタイムゾーンを使う）。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub client_timezone: Option<String>,
    /// BCP 47（例 `ja`）。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub client_locale: Option<String>,
}

impl AppClientContext {
    /// OS のタイムゾーン（`TZ` かシステムの設定）と、クライアントの表示言語。
    pub fn system(locale: &str) -> Self {
        let timezone = jiff::tz::TimeZone::try_system()
            .ok()
            .and_then(|tz| tz.iana_name().map(str::to_owned));
        Self::new(timezone.as_deref(), locale)
    }

    /// サーバーが 400 にする形（長さと使える文字。`backend/domains/apps/src/ui.rs` の `client_context`）の値は
    /// 送らない。送らなければ、App は既定のタイムゾーン・言語を使う。
    pub fn new(timezone: Option<&str>, locale: &str) -> Self {
        Self {
            client_timezone: timezone.filter(|tz| valid_timezone(tz)).map(str::to_owned),
            client_locale: Some(locale)
                .filter(|locale| valid_locale(locale))
                .map(str::to_owned),
        }
    }

    fn extend(&self, body: &mut Value) {
        if let (Value::Object(body), Ok(Value::Object(context))) =
            (body, serde_json::to_value(self))
        {
            body.extend(context);
        }
    }
}

fn valid_timezone(tz: &str) -> bool {
    !tz.is_empty()
        && tz.len() <= 64
        && !tz.starts_with('/')
        && !tz.contains("..")
        && tz
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'/' | b'_' | b'-' | b'+'))
}

fn valid_locale(locale: &str) -> bool {
    !locale.is_empty()
        && locale.len() <= 35
        && locale
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || c == b'-')
}

/// 本文が App のコマンド（`/名前 引数`）なら、名前と引数を返す。Web の `MessagePane` の `runCommand`
/// （`^/([a-zA-Z0-9_-]+)(?:\s+([\s\S]*))?$`）と同じ判定で、前後の空白は除いてから見る。空白は
/// Web と同じもの（[`is_web_whitespace`]。先頭の BOM も除く）。
pub fn parse_app_command(content: &str) -> Option<(&str, &str)> {
    let rest = trim_like_web(content).strip_prefix('/')?;
    let end = rest
        .find(|c: char| !(c.is_ascii_alphanumeric() || c == '_' || c == '-'))
        .unwrap_or(rest.len());
    let (name, after) = rest.split_at(end);
    if name.is_empty() {
        return None;
    }
    // 名前の直後は、終わりか空白だけ（`/a.b` や `/a/b` はコマンドではない）。
    if !after.is_empty() && !after.starts_with(is_web_whitespace) {
        return None;
    }
    Some((name, after.trim_start_matches(is_web_whitespace)))
}

/// 一覧の取得の期限。読み取りの 10 秒の上限（`ApiClient::send`）は要求を送ってからにしか掛からない
/// ので、認証の準備も含めて同じ 10 秒にする。
const LIST_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(10);

async fn within_list_timeout<T>(fetch: impl std::future::Future<Output = Result<T>>) -> Result<T> {
    tokio::time::timeout(LIST_TIMEOUT, fetch)
        .await
        .map_err(|_| anyhow::anyhow!("一覧の取得が期限までに終わりませんでした"))?
}

impl ApiClient {
    /// このチャンネルで実行できるコマンド（`GET /api/apps/commands`）。
    pub async fn app_commands(&self, channel_id: &str) -> Result<Vec<AppCommand>> {
        within_list_timeout(self.get(&format!(
            "/api/apps/commands?channel_id={}",
            segment(channel_id)
        )))
        .await
    }

    /// 名前でコマンドを実行する（`POST /api/apps/commands/{name}`）。このチャンネルにそのコマンドが
    /// なければ 404、同じ名前のコマンドが複数の App にあれば 409。
    pub async fn run_app_command(
        &self,
        channel_id: &str,
        name: &str,
        text: &str,
        context: &AppClientContext,
    ) -> Result<Value> {
        let mut body = json!({ "channel_id": channel_id, "text": text });
        context.extend(&mut body);
        let path = format!("/api/apps/commands/{}", segment(name));
        self.post_within(&path, body, APP_INVOKE_TIMEOUT).await
    }

    /// App を指定してコマンドを実行する（`POST /api/apps/{id}/invoke` の `command`）。同じ名前のコマンドが
    /// 複数の App にあるとき、補完で選んだ App に送る。
    pub async fn invoke_app_command(
        &self,
        app_id: &str,
        channel_id: &str,
        name: &str,
        text: &str,
        context: &AppClientContext,
    ) -> Result<Value> {
        self.invoke(
            app_id,
            json!({
                "kind": "command",
                "name": name,
                "channel_id": channel_id,
                "values": { "text": text },
            }),
            context,
        )
        .await
    }

    /// 承認済みの App のメッセージのショートカット（`GET /api/apps`）。App 名、名前の順に並べる。
    pub async fn message_shortcuts(&self) -> Result<Vec<MessageShortcut>> {
        let apps: Vec<Value> = within_list_timeout(self.get("/api/apps")).await?;
        let mut shortcuts: Vec<MessageShortcut> = apps
            .iter()
            .filter(|app| app["status"] == "installed")
            .flat_map(|app| {
                let app_id = app["id"].as_str().unwrap_or_default().to_owned();
                let app_name = app["name"].as_str().unwrap_or_default().to_owned();
                app["manifest"]["message_shortcuts"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter_map(Value::as_str)
                    .map(move |name| MessageShortcut {
                        app_id: app_id.clone(),
                        app_name: app_name.clone(),
                        name: name.to_owned(),
                    })
            })
            .filter(|shortcut| !shortcut.app_id.is_empty())
            .collect();
        shortcuts.sort_by(|a, b| {
            (&a.app_name, &a.name, &a.app_id).cmp(&(&b.app_name, &b.name, &b.app_id))
        });
        Ok(shortcuts)
    }

    /// メッセージのショートカットを実行する（`POST /api/apps/{id}/invoke` の `shortcut`）。App には本文を
    /// 渡さない。メッセージの ID・チャンネル・投稿者の ID・投稿日時・リンクと、実行した利用者の ID・
    /// 管理者か・タイムゾーン・言語が届く。
    pub async fn invoke_message_shortcut(
        &self,
        shortcut: &MessageShortcut,
        channel_id: &str,
        message_id: &str,
        context: &AppClientContext,
    ) -> Result<Value> {
        self.invoke(
            &shortcut.app_id,
            json!({
                "kind": "shortcut",
                "name": shortcut.name,
                "channel_id": channel_id,
                "message_id": message_id,
            }),
            context,
        )
        .await
    }

    /// メッセージ部品のボタン・選択肢を押したことをアプリへ送る（`/api/apps/{id}/invoke` の `action`）。
    pub async fn invoke_app_action(
        &self,
        app_id: &str,
        channel_id: &str,
        message_id: &str,
        custom_id: &str,
        value: Value,
        context: &AppClientContext,
    ) -> Result<Value> {
        self.invoke(
            app_id,
            json!({
                "kind": "action",
                "channel_id": channel_id,
                "message_id": message_id,
                "action_id": custom_id,
                "values": { custom_id: value },
            }),
            context,
        )
        .await
    }

    async fn invoke(
        &self,
        app_id: &str,
        mut body: Value,
        context: &AppClientContext,
    ) -> Result<Value> {
        context.extend(&mut body);
        let path = format!("/api/apps/{}/invoke", segment(app_id));
        self.post_within(&path, body, APP_INVOKE_TIMEOUT).await
    }

    /// 認証の準備から応答の本文を読み終えるまでを、`timeout` の 1 つの期限で POST する。送る前に期限を
    /// 過ぎたか、接続できなければ [`NotSent`]（実行されていない）。送り始めたあとの期限切れ・切断と、
    /// ゲートウェイの 502・504、成功の応答の本文の欠落は [`Uncertain`]
    /// （実行されたかもしれない）。トークンの更新は、呼び出し側を取り消しても続く（`TokenManager`）。
    async fn post_within(
        &self,
        path: &str,
        body: Value,
        timeout: std::time::Duration,
    ) -> Result<Value> {
        let deadline = tokio::time::Instant::now() + timeout;
        let request = self
            .http
            .request(Method::POST, format!("{}{path}", self.base_url))
            .header(reqwest::header::ACCEPT, "application/json")
            .json(&body);
        let request = tokio::time::timeout_at(deadline, self.credentials.apply(request))
            .await
            .map_err(|_| NotSent::Credentials)??;
        let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
        if remaining.is_zero() {
            return Err(NotSent::Credentials.into());
        }
        // 接続できなかったときだけ、送っていないと言える。送り始めたあとの失敗（期限切れ・切断）と、
        // 成功の応答の本文を読めなかったときは、実行されたかもしれない。
        let response = match request.timeout(remaining).send().await {
            Ok(response) => response,
            Err(err) if err.is_connect() => return Err(NotSent::Connect.into()),
            Err(err) => return Err(Uncertain::Response(err).into()),
        };
        // ゲートウェイの 502・504 は、バックエンドで実行したかどうか分からない（状態は残す）。
        let status = response.status();
        let gateway = matches!(
            status,
            reqwest::StatusCode::BAD_GATEWAY | reqwest::StatusCode::GATEWAY_TIMEOUT
        );
        // そのほかの、サーバーが状態で答えた失敗（4xx・5xx）は、実行されていない。
        let response = crate::http::error_for_status(response)
            .await
            .map_err(|err| {
                if gateway {
                    err.context(Uncertain::Gateway(status))
                } else {
                    err
                }
            })?;
        response
            .json()
            .await
            .map_err(|err| Uncertain::Response(err).into())
    }
}

#[cfg(test)]
mod tests {
    use wiremock::{
        Mock, MockServer, ResponseTemplate,
        matchers::{body_json, method, path, query_param},
    };

    use super::*;
    use crate::http::{ApiError, BearerSource, Credentials};

    fn client(server: &MockServer) -> ApiClient {
        ApiClient::new(
            reqwest::Client::new(),
            &server.uri(),
            Credentials::Dev("u1".into()),
        )
    }

    fn context() -> AppClientContext {
        AppClientContext::new(Some("Asia/Tokyo"), "ja")
    }

    #[test]
    fn parses_commands_like_the_web_client() {
        assert_eq!(parse_app_command("/remind"), Some(("remind", "")));
        assert_eq!(
            parse_app_command("  /remind  明日 9時 資料\n2行目 "),
            Some(("remind", "明日 9時 資料\n2行目"))
        );
        assert_eq!(parse_app_command("/a_b-1 x"), Some(("a_b-1", "x")));
        for text in [
            "/",
            "/ remind",
            "remind",
            "/re.mind",
            "/a/b",
            "x /remind",
            "/リマインド",
        ] {
            assert_eq!(parse_app_command(text), None, "{text}");
        }
    }

    #[test]
    fn context_drops_values_the_server_would_reject() {
        assert_eq!(
            context(),
            AppClientContext {
                client_timezone: Some("Asia/Tokyo".into()),
                client_locale: Some("ja".into()),
            }
        );
        assert_eq!(
            AppClientContext::new(Some("Etc/GMT+9"), "en-US").client_timezone,
            Some("Etc/GMT+9".into())
        );
        for tz in ["", "/etc/localtime", "../x", "Asia/Tokyo ", &"A".repeat(65)] {
            assert_eq!(
                AppClientContext::new(Some(tz), "ja").client_timezone,
                None,
                "{tz}"
            );
        }
        assert_eq!(AppClientContext::new(None, "ja_JP").client_locale, None);
        // タイムゾーンが分からなければ、キーを送らない（サーバーは null として扱う）。
        assert_eq!(
            serde_json::to_value(AppClientContext::new(None, "ja")).unwrap(),
            json!({ "client_locale": "ja" })
        );
    }

    #[tokio::test]
    async fn lists_and_runs_commands_with_the_client_context() {
        let server = MockServer::start().await;
        Mock::given(method("GET"))
            .and(path("/api/apps/commands"))
            .and(query_param("channel_id", "c 1"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!([
                {"app_id": "a1", "app_name": "Zoo Bot", "name": "remind"}
            ])))
            .expect(1)
            .mount(&server)
            .await;
        Mock::given(method("POST"))
            .and(path("/api/apps/commands/remind"))
            .and(body_json(json!({
                "channel_id": "c1",
                "text": "明日 9時",
                "client_timezone": "Asia/Tokyo",
                "client_locale": "ja",
            })))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({"event_id": "e1"})))
            .expect(1)
            .mount(&server)
            .await;
        Mock::given(method("POST"))
            .and(path("/api/apps/a1/invoke"))
            .and(body_json(json!({
                "kind": "command",
                "name": "remind",
                "channel_id": "c1",
                "values": {"text": "list"},
                "client_timezone": "Asia/Tokyo",
                "client_locale": "ja",
            })))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({"event_id": "e2"})))
            .expect(1)
            .mount(&server)
            .await;
        let api = client(&server);
        assert_eq!(
            api.app_commands("c 1").await.unwrap(),
            vec![AppCommand {
                app_id: "a1".into(),
                app_name: "Zoo Bot".into(),
                name: "remind".into(),
            }]
        );
        api.run_app_command("c1", "remind", "明日 9時", &context())
            .await
            .unwrap();
        api.invoke_app_command("a1", "c1", "remind", "list", &context())
            .await
            .unwrap();
    }

    #[tokio::test]
    async fn missing_command_is_a_404() {
        let server = MockServer::start().await;
        Mock::given(method("POST"))
            .and(path("/api/apps/commands/nope"))
            .respond_with(ResponseTemplate::new(404).set_body_json(json!({
                "error": "Command not installed in this channel"
            })))
            .mount(&server)
            .await;
        let err = client(&server)
            .run_app_command("c1", "nope", "", &context())
            .await
            .unwrap_err();
        assert_eq!(
            ApiError::status_of(&err),
            Some(reqwest::StatusCode::NOT_FOUND)
        );
    }

    #[tokio::test]
    async fn message_shortcuts_come_from_installed_apps_only() {
        let server = MockServer::start().await;
        Mock::given(method("GET"))
            .and(path("/api/apps"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!([
                {"id": "a2", "name": "Zoo Bot", "status": "installed",
                 "manifest": {"message_shortcuts": ["remind_me", "archive"]}},
                {"id": "a1", "name": "Alpha", "status": "installed",
                 "manifest": {"message_shortcuts": ["save"]}},
                {"id": "a3", "name": "Pending", "status": "pending",
                 "manifest": {"message_shortcuts": ["x"]}},
                {"id": "a4", "name": "No shortcuts", "status": "installed", "manifest": {}},
            ])))
            .mount(&server)
            .await;
        Mock::given(method("POST"))
            .and(path("/api/apps/a2/invoke"))
            .and(body_json(json!({
                "kind": "shortcut",
                "name": "remind_me",
                "channel_id": "c1",
                "message_id": "m1",
                "client_timezone": "Asia/Tokyo",
                "client_locale": "ja",
            })))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({"event_id": "e1"})))
            .expect(1)
            .mount(&server)
            .await;
        let api = client(&server);
        let shortcuts = api.message_shortcuts().await.unwrap();
        let names: Vec<_> = shortcuts
            .iter()
            .map(|s| (s.app_name.as_str(), s.name.as_str()))
            .collect();
        assert_eq!(
            names,
            [
                ("Alpha", "save"),
                ("Zoo Bot", "archive"),
                ("Zoo Bot", "remind_me")
            ]
        );
        api.invoke_message_shortcut(&shortcuts[2], "c1", "m1", &context())
            .await
            .unwrap();
    }

    #[test]
    fn web_whitespace_matches_the_web_client() {
        // 先頭の BOM（貼り付けで入る）は、Web の trim と同じく除く。
        assert_eq!(
            parse_app_command("\u{feff}/remind 明日"),
            Some(("remind", "明日"))
        );
        assert_eq!(
            parse_app_command("/remind\u{feff}明日\u{3000}"),
            Some(("remind", "明日"))
        );
        // U+0085 は Web の空白ではないので、名前の直後にあればコマンドではない。
        assert_eq!(parse_app_command("/remind\u{85}明日"), None);
        assert_eq!(trim_like_web("\u{feff} x \u{a0}"), "x");
    }

    /// 認証の準備が終わらないトークン。
    struct SlowBearer;

    impl BearerSource for SlowBearer {
        fn bearer(
            &self,
        ) -> std::pin::Pin<Box<dyn std::future::Future<Output = Result<String>> + Send + '_>>
        {
            Box::pin(std::future::pending())
        }
    }

    #[tokio::test]
    async fn the_deadline_includes_waiting_for_credentials() {
        let server = MockServer::start().await;
        Mock::given(method("POST"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({"event_id": "e"})))
            .expect(0)
            .mount(&server)
            .await;
        let api = ApiClient::new(
            reqwest::Client::new(),
            &server.uri(),
            Credentials::Bearer(std::sync::Arc::new(SlowBearer)),
        );
        let started = std::time::Instant::now();
        let err = api
            .post_within(
                "/api/apps/commands/remind",
                json!({}),
                std::time::Duration::from_millis(200),
            )
            .await
            .unwrap_err();
        assert!(
            matches!(err.downcast_ref::<NotSent>(), Some(NotSent::Credentials)),
            "{err:?}"
        );
        assert!(started.elapsed() < std::time::Duration::from_secs(5));
    }

    #[tokio::test]
    async fn a_slow_response_counts_against_the_same_deadline() {
        let server = MockServer::start().await;
        Mock::given(method("POST"))
            .respond_with(
                ResponseTemplate::new(200)
                    .set_body_json(json!({"event_id": "e"}))
                    .set_delay(std::time::Duration::from_secs(10)),
            )
            .mount(&server)
            .await;
        let api = client(&server);
        let err = api
            .post_within(
                "/api/apps/commands/remind",
                json!({}),
                std::time::Duration::from_millis(300),
            )
            .await
            .unwrap_err();
        assert!(err.downcast_ref::<NotSent>().is_none());
        assert!(err.downcast_ref::<Uncertain>().is_some(), "{err:?}");
        assert!(
            err.chain().any(|cause| cause
                .downcast_ref::<reqwest::Error>()
                .is_some_and(reqwest::Error::is_timeout)),
            "{err:?}"
        );
    }

    #[tokio::test]
    async fn an_unreachable_server_is_not_sent() {
        // 空いているポートを取ってから閉じ、接続できない宛先にする。
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        drop(listener);
        let api = ApiClient::new(reqwest::Client::new(), &base, Credentials::Dev("u1".into()));
        let err = api
            .post_within("/api/apps/commands/remind", json!({}), APP_INVOKE_TIMEOUT)
            .await
            .unwrap_err();
        assert!(
            matches!(err.downcast_ref::<NotSent>(), Some(NotSent::Connect)),
            "{err:?}"
        );
    }

    /// 要求を読んでから、`reply` を返して接続を閉じるサーバー。
    async fn closing_server(reply: &'static [u8]) -> String {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        tokio::spawn(async move {
            while let Ok((mut socket, _)) = listener.accept().await {
                let mut buf = vec![0; 8192];
                let _ = socket.read(&mut buf).await;
                let _ = socket.write_all(reply).await;
                let _ = socket.shutdown().await;
            }
        });
        base
    }

    #[tokio::test]
    async fn a_dropped_connection_after_sending_is_uncertain() {
        for reply in [
            // 応答の前に切れた。
            &b""[..],
            // 成功の応答の本文が途中で切れた。
            &b"HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: 100\r\n\r\n{\"event"[..],
        ] {
            let base = closing_server(reply).await;
            let api = ApiClient::new(reqwest::Client::new(), &base, Credentials::Dev("u1".into()));
            let err = api
                .post_within("/api/apps/commands/remind", json!({}), APP_INVOKE_TIMEOUT)
                .await
                .unwrap_err();
            assert!(err.downcast_ref::<Uncertain>().is_some(), "{err:?}");
            assert!(err.downcast_ref::<NotSent>().is_none(), "{err:?}");
        }
    }

    #[tokio::test]
    async fn gateway_errors_are_uncertain() {
        for status in [502, 504] {
            let server = MockServer::start().await;
            Mock::given(method("POST"))
                .respond_with(ResponseTemplate::new(status).set_body_string("gateway"))
                .mount(&server)
                .await;
            let err = client(&server)
                .post_within("/api/apps/commands/remind", json!({}), APP_INVOKE_TIMEOUT)
                .await
                .unwrap_err();
            assert!(
                matches!(err.downcast_ref::<Uncertain>(), Some(Uncertain::Gateway(s)) if s.as_u16() == status),
                "{err:?}"
            );
            assert!(err.downcast_ref::<NotSent>().is_none(), "{err:?}");
            // 状態は残す。
            assert_eq!(ApiError::status_of(&err).map(|s| s.as_u16()), Some(status));
        }
    }

    #[tokio::test]
    async fn a_status_error_is_a_plain_failure() {
        let server = MockServer::start().await;
        Mock::given(method("POST"))
            .respond_with(ResponseTemplate::new(409).set_body_json(json!({"error": "x"})))
            .mount(&server)
            .await;
        let err = client(&server)
            .post_within("/api/apps/commands/remind", json!({}), APP_INVOKE_TIMEOUT)
            .await
            .unwrap_err();
        assert!(err.downcast_ref::<Uncertain>().is_none(), "{err:?}");
        assert!(err.downcast_ref::<NotSent>().is_none(), "{err:?}");
        assert_eq!(
            ApiError::status_of(&err),
            Some(reqwest::StatusCode::CONFLICT)
        );
    }
}
