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
/// 期限を過ぎても、サーバーでは実行されていることがある。
const APP_INVOKE_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(15);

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

    /// サーバーが 400 にする形（長さと使える文字。`backend/src/apps/ui.rs` の `client_context`）の値は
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
/// （`^/([a-zA-Z0-9_-]+)(?:\s+([\s\S]*))?$`）と同じ判定で、前後の空白は除いてから見る。
pub fn parse_app_command(content: &str) -> Option<(&str, &str)> {
    let rest = content.trim().strip_prefix('/')?;
    let end = rest
        .find(|c: char| !(c.is_ascii_alphanumeric() || c == '_' || c == '-'))
        .unwrap_or(rest.len());
    let (name, after) = rest.split_at(end);
    if name.is_empty() {
        return None;
    }
    // 名前の直後は、終わりか空白だけ（`/a.b` や `/a/b` はコマンドではない）。
    if !after.is_empty() && !after.starts_with(char::is_whitespace) {
        return None;
    }
    Some((name, after.trim_start()))
}

impl ApiClient {
    /// このチャンネルで実行できるコマンド（`GET /api/apps/commands`）。
    pub async fn app_commands(&self, channel_id: &str) -> Result<Vec<AppCommand>> {
        self.get(&format!(
            "/api/apps/commands?channel_id={}",
            segment(channel_id)
        ))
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
        Ok(self
            .send_with_timeout(Method::POST, &path, Some(body), Some(APP_INVOKE_TIMEOUT))
            .await?
            .json()
            .await?)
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
        let apps: Vec<Value> = self.get("/api/apps").await?;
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
        Ok(self
            .send_with_timeout(Method::POST, &path, Some(body), Some(APP_INVOKE_TIMEOUT))
            .await?
            .json()
            .await?)
    }
}

#[cfg(test)]
mod tests {
    use wiremock::{
        Mock, MockServer, ResponseTemplate,
        matchers::{body_json, method, path, query_param},
    };

    use super::*;
    use crate::http::{ApiError, Credentials};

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
}
