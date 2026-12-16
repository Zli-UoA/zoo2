//! 利用者とチャンネルのメンバーの確認（App の Shape を 1 回だけ読む）。
//!
//! 他人宛てのリマインダー（`/remind @alice …`）と `/remind block @alice` で、ユーザー名から利用者を引き、
//! 作成者と相手が同じチャンネルのメンバーかを確かめる。行を全件同期せず、Electric の subset snapshot
//! （`log=changes_only` の Shape を始めて、`subset__where` で条件に合う行だけを取る）で 1〜2 行だけ読む。
//! 読み取りは利用者の操作 1 回につき最大 2 往復 × 2（users と channel_users）で、常時の接続は持たない。
//!
//! - users: `users:read`。Bot のトークンでは全利用者の Shape（`user_name` は一意キー）。
//! - channel_users: `channels:read` と、Bot がそのチャンネルに参加していることが要る（Zoo の制約）。
//!   参加していない公開チャンネルのメンバーを App が確かめる API は、まだ Zoo に無い
//!   （計画の未決 3）。確かめられないときは [`Membership::Unknown`] を返し、他人宛ては作らない。

use serde::Deserialize;
use serde_json::{Map, Value};
use zoo_app_sdk::{Error as SdkError, Shape, ZooApp};

/// 利用者。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct User {
    pub id: String,
    pub user_name: String,
    pub is_bot: bool,
    /// 無効化（退会）されている。
    pub deactivated: bool,
}

/// チャンネル（`channels` の Shape の 1 行。Bot が参加している公開・非公開チャンネルだけが入る）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Channel {
    pub id: String,
    pub name: String,
    pub is_private: bool,
    pub is_dm: bool,
    pub archived: bool,
}

/// 名前でチャンネルを引いた結果。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ChannelLookup {
    Found(Channel),
    /// 無い。Shape は Bot が参加しているチャンネルだけを返すので、Bot が参加していないチャンネルもここに入る。
    NotFound,
    /// 確かめられない（Shape が使えない）。
    Unknown,
    /// Zoo が 403 で断った（`channels:read` が資格情報に無い。再承認の後でも、期限内の古いアクセストークンは scope が
    /// 古いままなので、資格情報を更新すると使えるようになる）。
    Denied,
}

/// チャンネルのメンバーの確認の結果。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Membership {
    /// 渡した全員がメンバー。
    AllMembers,
    /// メンバーでない人がいる。
    NotAllMembers,
    /// 確かめられない（scope が無い・Bot が参加していない・Shape が使えない）。
    Unknown,
}

#[derive(Deserialize)]
struct Subset {
    #[serde(default)]
    data: Vec<Message>,
}

#[derive(Deserialize)]
struct Message {
    #[serde(default)]
    value: Option<Map<String, Value>>,
}

/// Shape を `log=changes_only` で始め、`subset__where` に合う行を最大 `limit` 行読む。
/// 別の Shape に切り替わった（409）ときは 1 回だけ始め直す。並べ替え（`order_by`）は、その Shape が
/// 公開する列で書く（Zoo は並べ替えにも公開列の制約をかける。`channel_users` に `id` は無い）。
async fn subset(
    app: &ZooApp,
    shape: Shape,
    order_by: &str,
    base: &[(&str, &str)],
    where_clause: &str,
    values: &[&str],
    limit: usize,
) -> Result<Vec<Map<String, Value>>, SdkError> {
    let params: Map<String, Value> = values
        .iter()
        .enumerate()
        .map(|(i, v)| ((i + 1).to_string(), Value::String((*v).to_owned())))
        .collect();
    let params = Value::Object(params).to_string();
    let limit = limit.to_string();
    for _ in 0..2 {
        let mut start: Vec<(&str, &str)> = base.to_vec();
        start.extend([("log", "changes_only"), ("offset", "now")]);
        let response = app.shape(shape, &start).await?;
        let header = |name: &str| {
            response
                .headers()
                .get(name)
                .and_then(|v| v.to_str().ok())
                .map(str::to_owned)
        };
        let (Some(handle), Some(offset)) = (header("electric-handle"), header("electric-offset"))
        else {
            return Err(SdkError::Invalid("the shape response has no handle"));
        };
        drop(response);
        let mut query: Vec<(&str, &str)> = base.to_vec();
        query.extend([
            ("log", "changes_only"),
            ("handle", handle.as_str()),
            ("offset", offset.as_str()),
            ("subset__where", where_clause),
            ("subset__params", params.as_str()),
            ("subset__order_by", order_by),
            ("subset__limit", limit.as_str()),
        ]);
        let response = match app.shape(shape, &query).await {
            Err(error) if error.status() == Some(409) => continue,
            other => other?,
        };
        let body = response
            .bytes()
            .await
            .map_err(|e| SdkError::Http(e.without_url()))?;
        let subset: Subset = serde_json::from_slice(&body)
            .map_err(|_| SdkError::Invalid("the subset response is not JSON"))?;
        return Ok(subset.data.into_iter().filter_map(|m| m.value).collect());
    }
    Err(SdkError::Invalid("the shape kept changing"))
}

fn text(row: &Map<String, Value>, key: &str) -> Option<String> {
    row.get(key).and_then(Value::as_str).map(str::to_owned)
}

fn flag(row: &Map<String, Value>, key: &str) -> bool {
    match row.get(key) {
        Some(Value::Bool(b)) => *b,
        // Electric は列の値を文字で返すことがある。
        Some(Value::String(s)) => s == "true" || s == "t",
        _ => false,
    }
}

fn user(row: &Map<String, Value>) -> Option<User> {
    Some(User {
        id: text(row, "id")?,
        user_name: text(row, "user_name")?,
        is_bot: flag(row, "is_bot"),
        deactivated: flag(row, "is_deactivated")
            || text(row, "guest_kind").as_deref() == Some("deactivated"),
    })
}

/// ユーザー名から利用者を引く。一意キー（`users_user_name_key`）で引けるよう、`lower()` は使わず、
/// 書いたとおりの名前と、見つからなければ小文字にした名前の 2 回までにする。
pub async fn user_by_name(app: &ZooApp, name: &str) -> Result<Option<User>, SdkError> {
    for candidate in name_candidates(name) {
        let rows = subset(
            app,
            Shape::Users,
            "id",
            &[],
            "user_name = $1",
            &[candidate.as_str()],
            1,
        )
        .await?;
        if let Some(found) = rows.iter().find_map(user) {
            return Ok(Some(found));
        }
    }
    Ok(None)
}

/// `user_by_name` で引く順。完全一致を先に（`alice.` は `alice` と別の人）、次に小文字、最後に文の区切り
/// かもしれない末尾の `.` を除いたもの（最大 4 回の問い合わせ）。
pub fn name_candidates(name: &str) -> Vec<String> {
    let trimmed = name.trim_end_matches('.');
    let mut out: Vec<String> = Vec::new();
    for candidate in [
        name.to_owned(),
        name.to_ascii_lowercase(),
        trimmed.to_owned(),
        trimmed.to_ascii_lowercase(),
    ] {
        if !candidate.is_empty() && !out.contains(&candidate) {
            out.push(candidate);
        }
    }
    out
}

/// ID から利用者を引く。
pub async fn user_by_id(app: &ZooApp, id: &str) -> Result<Option<User>, SdkError> {
    let rows = subset(app, Shape::Users, "id", &[], "id = $1", &[id], 1).await?;
    Ok(rows.iter().find_map(user))
}

fn channel(row: &Map<String, Value>) -> Option<Channel> {
    Some(Channel {
        id: text(row, "id")?,
        name: text(row, "channel_name")?,
        is_private: flag(row, "is_private"),
        is_dm: flag(row, "is_dm"),
        archived: text(row, "archive_at").is_some(),
    })
}

/// チャンネル名（`#` なし）から、Bot が参加しているチャンネルを引く。名前は一意キー
/// （`channels_channel_name_key`）で、行は最大 1 行。`channels` の Shape は Bot が参加しているチャンネルだけを
/// 返すので、参加していないチャンネルは [`ChannelLookup::NotFound`] になる。App の再承認待ち（403
/// `APP_PENDING_APPROVAL`）だけはエラーで返す。
pub async fn channel_by_name(app: &ZooApp, name: &str) -> Result<ChannelLookup, SdkError> {
    match subset(
        app,
        Shape::Channels,
        "id",
        &[],
        "channel_name = $1",
        &[name],
        1,
    )
    .await
    {
        Ok(rows) => Ok(rows
            .iter()
            .find_map(channel)
            .map_or(ChannelLookup::NotFound, ChannelLookup::Found)),
        Err(error) if crate::zoo_error::awaiting_approval(&error) => Err(error),
        Err(error) if error.status() == Some(403) => {
            tracing::info!("zoobot was denied the channel lookup");
            Ok(ChannelLookup::Denied)
        }
        Err(error) if matches!(error.status(), Some(400 | 404)) => {
            tracing::info!(
                status = error.status().unwrap_or(0),
                "zoobot could not look up the channel"
            );
            Ok(ChannelLookup::Unknown)
        }
        Err(error) => Err(error),
    }
}

/// `users` が全員 `channel` のメンバーか。確かめられなければ `Unknown`。App の再承認待ち（403
/// `APP_PENDING_APPROVAL`）だけはエラーで返す（断る返事を記録せず、`Reminders::handle` が承認の後にもう一度操作するよう知らせる）。
pub async fn members(app: &ZooApp, channel: &str, users: &[&str]) -> Result<Membership, SdkError> {
    let where_clause = match users.len() {
        1 => "user_id = $1",
        2 => "user_id = $1 OR user_id = $2",
        _ => return Ok(Membership::Unknown),
    };
    match subset(
        app,
        Shape::ChannelUsers,
        "user_id",
        &[("channel_id", channel)],
        where_clause,
        users,
        users.len(),
    )
    .await
    {
        Ok(rows) => {
            let found: Vec<String> = rows.iter().filter_map(|r| text(r, "user_id")).collect();
            Ok(if users.iter().all(|u| found.iter().any(|f| f == u)) {
                Membership::AllMembers
            } else {
                Membership::NotAllMembers
            })
        }
        Err(error) if crate::zoo_error::awaiting_approval(&error) => Err(error),
        Err(error) => {
            tracing::info!(
                status = error.status().unwrap_or(0),
                "zoobot could not check the channel members"
            );
            Ok(Membership::Unknown)
        }
    }
}

#[cfg(test)]
mod tests {

    #[test]
    fn names_are_looked_up_exactly_first() {
        assert_eq!(
            super::name_candidates("Alice."),
            vec!["Alice.", "alice.", "Alice", "alice"]
        );
        assert_eq!(super::name_candidates("alice."), vec!["alice.", "alice"]);
        assert_eq!(super::name_candidates("bob"), vec!["bob"]);
    }
    use super::*;
    use serde_json::json;
    use wiremock::matchers::{method, path, query_param};
    use wiremock::{Mock, MockServer, ResponseTemplate};
    use zoo_app_sdk::Credentials;

    async fn mount_start(server: &MockServer, shape: &str) {
        Mock::given(method("GET"))
            .and(path(format!("/api/apps/v1/shapes/{shape}")))
            .and(query_param("offset", "now"))
            .respond_with(
                ResponseTemplate::new(200)
                    .insert_header("electric-handle", "h1")
                    .insert_header("electric-offset", "0_0")
                    .set_body_json(json!([{"headers": {"control": "up-to-date"}}])),
            )
            .mount(server)
            .await;
    }

    #[tokio::test]
    async fn finds_a_user_by_name_with_a_subset_snapshot() {
        let server = MockServer::start().await;
        mount_start(&server, "users").await;
        Mock::given(method("GET"))
            .and(path("/api/apps/v1/shapes/users"))
            .and(query_param("handle", "h1"))
            .and(query_param("subset__where", "user_name = $1"))
            .and(query_param("subset__order_by", "id"))
            .and(query_param("subset__params", r#"{"1":"alice"}"#))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                "metadata": {},
                "data": [{"key": "k", "headers": {"operation": "insert"},
                          "value": {"id": "u1", "user_name": "alice", "is_bot": false, "guest_kind": "none"}}]
            })))
            .expect(1)
            .mount(&server)
            .await;
        // 書いたとおりの名前（Alice）では見つからず、小文字で見つかる。
        Mock::given(method("GET"))
            .and(path("/api/apps/v1/shapes/users"))
            .and(query_param("subset__params", r#"{"1":"Alice"}"#))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({"data": []})))
            .expect(1)
            .mount(&server)
            .await;
        let app = ZooApp::new(server.uri(), Credentials::new("a", "r")).unwrap();
        let found = user_by_name(&app, "Alice").await.unwrap().unwrap();
        assert_eq!(found.id, "u1");
        assert!(!found.is_bot && !found.deactivated);
    }

    /// `alice.` と `alice` は別の人。完全一致で見つかれば、末尾の `.` を除いた名前では引かない。
    #[tokio::test]
    async fn a_trailing_dot_is_part_of_the_user_name() {
        let server = MockServer::start().await;
        mount_start(&server, "users").await;
        let user = |id: &str, name: &str| {
            json!({"data": [{"key": "k", "headers": {"operation": "insert"},
                "value": {"id": id, "user_name": name, "is_bot": false, "guest_kind": "none"}}]})
        };
        Mock::given(method("GET"))
            .and(path("/api/apps/v1/shapes/users"))
            .and(query_param("subset__params", r#"{"1":"alice."}"#))
            .respond_with(ResponseTemplate::new(200).set_body_json(user("u-dot", "alice.")))
            .mount(&server)
            .await;
        Mock::given(method("GET"))
            .and(path("/api/apps/v1/shapes/users"))
            .and(query_param("subset__params", r#"{"1":"alice"}"#))
            .respond_with(ResponseTemplate::new(200).set_body_json(user("u1", "alice")))
            .mount(&server)
            .await;
        Mock::given(method("GET"))
            .and(path("/api/apps/v1/shapes/users"))
            .and(query_param("subset__params", r#"{"1":"bob."}"#))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({"data": []})))
            .mount(&server)
            .await;
        Mock::given(method("GET"))
            .and(path("/api/apps/v1/shapes/users"))
            .and(query_param("subset__params", r#"{"1":"bob"}"#))
            .respond_with(ResponseTemplate::new(200).set_body_json(user("u2", "bob")))
            .mount(&server)
            .await;
        let app = ZooApp::new(server.uri(), Credentials::new("a", "r")).unwrap();
        assert_eq!(
            user_by_name(&app, "alice.").await.unwrap().unwrap().id,
            "u-dot"
        );
        // `bob.` がいなければ、文の区切りの `.` として `bob` を引く。
        assert_eq!(user_by_name(&app, "bob.").await.unwrap().unwrap().id, "u2");
    }

    #[tokio::test]
    async fn membership_is_unknown_when_the_shape_is_forbidden() {
        let server = MockServer::start().await;
        Mock::given(method("GET"))
            .and(path("/api/apps/v1/shapes/channel_users"))
            .respond_with(ResponseTemplate::new(403).set_body_json(json!({"error": "scope"})))
            .mount(&server)
            .await;
        let app = ZooApp::new(server.uri(), Credentials::new("a", "r")).unwrap();
        assert_eq!(
            members(&app, "c", &["u1", "u2"]).await.unwrap(),
            Membership::Unknown
        );
    }

    #[tokio::test]
    async fn finds_a_joined_channel_by_name() {
        let server = MockServer::start().await;
        mount_start(&server, "channels").await;
        Mock::given(method("GET"))
            .and(path("/api/apps/v1/shapes/channels"))
            .and(query_param("handle", "h1"))
            .and(query_param("subset__where", "channel_name = $1"))
            .and(query_param("subset__params", r#"{"1":"z_kashu"}"#))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                "data": [{"key": "k", "headers": {"operation": "insert"},
                          "value": {"id": "c1", "channel_name": "z_kashu", "is_private": "false",
                                    "is_dm": "false", "archive_at": null}}]
            })))
            .expect(1)
            .mount(&server)
            .await;
        let app = ZooApp::new(server.uri(), Credentials::new("a", "r")).unwrap();
        assert_eq!(
            channel_by_name(&app, "z_kashu").await.unwrap(),
            ChannelLookup::Found(Channel {
                id: "c1".into(),
                name: "z_kashu".into(),
                is_private: false,
                is_dm: false,
                archived: false,
            })
        );
    }

    #[tokio::test]
    async fn a_channel_the_bot_has_not_joined_is_not_found() {
        let server = MockServer::start().await;
        mount_start(&server, "channels").await;
        Mock::given(method("GET"))
            .and(path("/api/apps/v1/shapes/channels"))
            .and(query_param("subset__where", "channel_name = $1"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({"data": []})))
            .mount(&server)
            .await;
        let app = ZooApp::new(server.uri(), Credentials::new("a", "r")).unwrap();
        assert_eq!(
            channel_by_name(&app, "nobody").await.unwrap(),
            ChannelLookup::NotFound
        );
    }

    #[tokio::test]
    async fn the_channel_lookup_is_denied_without_the_scope() {
        let server = MockServer::start().await;
        Mock::given(method("GET"))
            .and(path("/api/apps/v1/shapes/channels"))
            .respond_with(ResponseTemplate::new(403).set_body_json(json!({"error": "scope"})))
            .mount(&server)
            .await;
        let app = ZooApp::new(server.uri(), Credentials::new("a", "r")).unwrap();
        assert_eq!(
            channel_by_name(&app, "general").await.unwrap(),
            ChannelLookup::Denied
        );
    }

    /// 再承認待ち（403 `APP_PENDING_APPROVAL`）は「確かめられない」にせず、エラーで返す。
    #[tokio::test]
    async fn membership_awaiting_approval_is_an_error() {
        let server = MockServer::start().await;
        Mock::given(method("GET"))
            .and(path("/api/apps/v1/shapes/channel_users"))
            .respond_with(ResponseTemplate::new(403).set_body_json(
                json!({"error": "awaiting approval", "code": "APP_PENDING_APPROVAL"}),
            ))
            .mount(&server)
            .await;
        let app = ZooApp::new(server.uri(), Credentials::new("a", "r")).unwrap();
        let error = members(&app, "c", &["u1", "u2"]).await.unwrap_err();
        assert!(crate::zoo_error::awaiting_approval(&error));
    }

    #[tokio::test]
    async fn reports_whether_everyone_is_a_member() {
        let server = MockServer::start().await;
        mount_start(&server, "channel_users").await;
        Mock::given(method("GET"))
            .and(path("/api/apps/v1/shapes/channel_users"))
            .and(query_param("channel_id", "c"))
            // channel_users の公開列（user_id・channel_id・joined_at）で並べる。
            .and(query_param("subset__order_by", "user_id"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                "data": [{"value": {"user_id": "u1", "channel_id": "c"}}]
            })))
            .mount(&server)
            .await;
        let app = ZooApp::new(server.uri(), Credentials::new("a", "r")).unwrap();
        assert_eq!(
            members(&app, "c", &["u1", "u2"]).await.unwrap(),
            Membership::NotAllMembers
        );
        assert_eq!(
            members(&app, "c", &["u1"]).await.unwrap(),
            Membership::AllMembers
        );
    }
}
