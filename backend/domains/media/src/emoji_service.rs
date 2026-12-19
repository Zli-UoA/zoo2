//! Read-only shared emoji catalog. The workspace table remains the migration fallback.
use crate::{Error, resource_rows::query};
use serde_json::{Value, json};
use std::{
    sync::LazyLock,
    time::{Duration, Instant},
};
use tokio::sync::Mutex;
#[derive(Default)]
struct Cache {
    origin: String,
    etag: Option<String>,
    rows: Option<Vec<Value>>,
    checked: Option<Instant>,
    /// 取得した一覧が入れ替わるたびに増える。DBへ反映済みの版を判定する。
    version: u64,
}
static CACHE: LazyLock<Mutex<Cache>> = LazyLock::new(|| Mutex::new(Cache::default()));
pub fn service_url(value: Option<&str>) -> Result<Option<reqwest::Url>, Error> {
    let Some(value) = value.filter(|s| !s.is_empty()) else {
        return Ok(None);
    };
    let url = reqwest::Url::parse(value)
        .map_err(|_| Error::BadRequest("Invalid EMOJI_SERVICE_URL".into()))?;
    if url.origin().ascii_serialization() != value || !is_service_origin(&url) {
        return Err(Error::BadRequest(
            "EMOJI_SERVICE_URL must be an HTTPS origin".into(),
        ));
    }
    Ok(Some(url))
}

fn is_service_origin(url: &reqwest::Url) -> bool {
    (url.scheme() == "https"
        || (url.scheme() == "http" && matches!(url.host_str(), Some("localhost" | "127.0.0.1"))))
        && url.has_host()
        && url.username().is_empty()
        && url.password().is_none()
        && url.path() == "/"
        && url.query().is_none()
        && url.fragment().is_none()
}

pub(crate) fn catalog_endpoint(origin: &reqwest::Url, path: &str) -> Result<reqwest::Url, Error> {
    let invalid = || Error::BadRequest("Emoji service URL must be an HTTPS origin".into());
    if !is_service_origin(origin) {
        return Err(invalid());
    }
    origin.join(path).map_err(|_| invalid())
}

pub fn write_policy(shared: bool, pause: Option<&str>) -> Result<(), Error> {
    if shared {
        return Err(Error::Forbidden(
            "Manage emojis in the shared emoji service".into(),
        ));
    }
    match pause {
        None | Some("" | "false") => Ok(()),
        Some("true") => Err(Error::ServiceUnavailable(
            "Emoji changes are paused for migration".into(),
        )),
        // A typo must not silently reopen legacy writes during the export.
        Some(_) => Err(Error::ServiceUnavailable(
            "Invalid EMOJI_WRITES_PAUSED configuration".into(),
        )),
    }
}
fn decode(value: &Value, origin: &reqwest::Url) -> Result<Vec<Value>, Error> {
    let invalid = || Error::BadGateway("Invalid shared emoji catalog".into());
    let emojis = value["emojis"].as_array().ok_or_else(invalid)?;
    let mut names = std::collections::HashSet::new();
    let name_pattern = regex::Regex::new(r"^[a-z0-9_-]{1,64}$").unwrap();
    let image_pattern = regex::Regex::new(r"^/images/[a-f0-9]{64}$").unwrap();
    emojis.iter().map(|e| {
        let name = e["name"].as_str().ok_or_else(invalid)?;
        if !name_pattern.is_match(name) { return Err(invalid()); }
        let aliases = e["aliases"].as_array().ok_or_else(invalid)?;
        for n in std::iter::once(name).chain(aliases.iter().map(|a| a.as_str().unwrap_or(""))) {
            if n.is_empty() || n.trim() != n || n.chars().count() > 100 || n.chars().any(|c| c == ':' || c.is_control()) || !names.insert(n.to_owned()) { return Err(invalid()); }
        }
        let image = e["image_url"].as_str().ok_or_else(invalid)?;
        if !image_pattern.is_match(image) || !e["category"].is_string() { return Err(invalid()); }
        let url = origin.join(image).map_err(|_| invalid())?;
        let image_id = openssl::sha::sha256(url.as_str().as_bytes()).iter().map(|b|format!("{b:02x}")).collect::<String>();
        let dimension = |key: &str| e[key].as_u64().filter(|v|(1..=4096).contains(v));
        Ok(json!({"name":name,"aliases":aliases,"category":e["category"],"url":url.as_str(),"updated_at":e["updated_at"],"created_by":"","image_id":image_id,"width":dimension("width"),"height":dimension("height")}))
    }).collect()
}
/// 共有カタログの一覧と、その一覧の版（同じ読み取りで得る）。
pub async fn refresh_shared(
    origin: Option<reqwest::Url>,
    disk: Option<String>,
) -> Result<Option<CatalogSnapshot>, Error> {
    let Some(origin) = origin else {
        return Ok(None);
    };
    let endpoint = catalog_endpoint(&origin, "/api/v1/emojis")?;
    let mut cache = CACHE.lock().await;
    let rows = refresh(
        &mut cache,
        &origin,
        endpoint,
        disk.filter(|value| !value.trim().is_empty()),
    )
    .await?;
    Ok(rows.map(|rows| CatalogSnapshot {
        rows,
        version: cache.version,
    }))
}
async fn refresh(
    cache: &mut Cache,
    origin: &reqwest::Url,
    endpoint: reqwest::Url,
    disk: Option<String>,
) -> Result<Option<Vec<Value>>, Error> {
    if cache.origin != origin.as_str() {
        *cache = Cache {
            origin: origin.to_string(),
            // Snapshots already handed to the caller can outlive this origin's cache.
            version: cache.version,
            ..Default::default()
        };
        if let Some(path) = &disk
            && tokio::fs::metadata(path)
                .await
                .is_ok_and(|m| m.len() <= 8 * 1024 * 1024)
            && let Ok(bytes) = tokio::fs::read(path).await
            && let Ok(saved) = serde_json::from_slice::<Value>(&bytes)
            && saved["origin"] == origin.as_str()
            && let Ok(rows) = decode(&saved["catalog"], origin)
        {
            cache.rows = Some(rows);
            cache.version += 1;
            cache.etag = saved["etag"].as_str().map(str::to_owned);
        }
    }
    if cache
        .checked
        .is_some_and(|t| t.elapsed() < Duration::from_secs(60))
    {
        return Ok(cache.rows.clone());
    }
    cache.checked = Some(Instant::now());
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(10))
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(|e| Error::Internal(e.into()))?;
    let mut request = client.get(endpoint);
    if let Some(etag) = &cache.etag {
        request = request.header("If-None-Match", etag);
    }
    let result = async {
        let mut response = request
            .send()
            .await
            .map_err(|_| Error::BadGateway("Emoji service unavailable".into()))?;
        if response.status() == reqwest::StatusCode::NOT_MODIFIED && cache.rows.is_some() {
            return Ok(None);
        }
        if !response.status().is_success() {
            return Err(Error::BadGateway("Emoji service unavailable".into()));
        }
        let etag = response
            .headers()
            .get("etag")
            .and_then(|v| v.to_str().ok())
            .map(str::to_owned);
        let mut bytes = Vec::new();
        while let Some(chunk) = response
            .chunk()
            .await
            .map_err(|_| Error::BadGateway("Emoji transfer failed".into()))?
        {
            if bytes.len() + chunk.len() > 8 * 1024 * 1024 {
                return Err(Error::BadGateway("Emoji catalog too large".into()));
            }
            bytes.extend_from_slice(&chunk);
        }
        let value: Value = serde_json::from_slice(&bytes)
            .map_err(|_| Error::BadGateway("Invalid emoji catalog".into()))?;
        Ok(Some((decode(&value, origin)?, etag, value)))
    }
    .await;
    match result {
        Ok(Some((rows, etag, value))) => {
            if let Some(path) = &disk {
                let snapshot = json!({"origin":origin.as_str(),"etag":etag,"catalog":value});
                let temporary = format!("{path}.{}.tmp", uuid::Uuid::new_v4());
                let saved = async {
                    if let Some(parent) = std::path::Path::new(&path)
                        .parent()
                        .filter(|p| !p.as_os_str().is_empty())
                    {
                        tokio::fs::create_dir_all(parent).await?;
                    }
                    tokio::fs::write(&temporary, snapshot.to_string()).await?;
                    tokio::fs::rename(&temporary, &path).await
                }
                .await;
                if saved.is_err() {
                    let _ = tokio::fs::remove_file(temporary).await;
                    tracing::warn!("Emoji catalog disk cache write failed");
                }
            }
            cache.rows = Some(rows);
            cache.version += 1;
            cache.etag = etag;
        }
        Ok(None) => {}
        Err(error) => {
            tracing::warn!("Shared emoji catalog refresh failed");
            if cache.rows.is_none() {
                return Err(error);
            }
        }
    }
    Ok(cache.rows.clone())
}
pub struct CatalogSnapshot {
    pub rows: Vec<Value>,
    pub version: u64,
}

pub struct CatalogChange {
    pub row: Value,
    pub kind: CatalogChangeKind,
}

pub enum CatalogChangeKind {
    Add,
    Change,
    Remove,
}

impl CatalogChangeKind {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Add => "add",
            Self::Change => "change",
            Self::Remove => "remove",
        }
    }
}

/// Replace the shared projection and return the events to publish in the same transaction.
pub async fn project_catalog(
    tx: &mut toasty::Transaction<'_>,
    source: Option<&reqwest::Url>,
    rows: &[Value],
) -> Result<Vec<CatalogChange>, Error> {
    query(tx,"SELECT '{}'::text FROM (SELECT pg_advisory_xact_lock(hashtextextended('shared-emoji-projection',0))) locked",&[]).await?;
    let old = crate::workspace_emoji::list_displayed(tx).await?;
    if source.is_some() {
        let raw = json!(rows).to_string();
        toasty::sql::statement("INSERT INTO shared_emojis(name,url,category,aliases,width,height,image_id) SELECT name,url,category,aliases,width,height,image_id FROM jsonb_to_recordset($1::jsonb) AS e(name text,url text,category text,aliases jsonb,width integer,height integer,image_id text) ON CONFLICT(name) DO UPDATE SET url=EXCLUDED.url,category=EXCLUDED.category,aliases=EXCLUDED.aliases,width=EXCLUDED.width,height=EXCLUDED.height,image_id=EXCLUDED.image_id,updated_at=now() WHERE (shared_emojis.url,shared_emojis.category,shared_emojis.aliases,shared_emojis.width,shared_emojis.height,shared_emojis.image_id) IS DISTINCT FROM (EXCLUDED.url,EXCLUDED.category,EXCLUDED.aliases,EXCLUDED.width,EXCLUDED.height,EXCLUDED.image_id)").bind(raw.clone()).exec(tx).await?;
        toasty::sql::statement("DELETE FROM shared_emojis e WHERE NOT EXISTS(SELECT 1 FROM jsonb_array_elements($1::jsonb) n WHERE n->>'name'=e.name)").bind(raw).exec(tx).await?;
    }
    toasty::sql::statement("INSERT INTO shared_emoji_source(id,url) VALUES('workspace',NULLIF($1,'')) ON CONFLICT(id) DO UPDATE SET url=EXCLUDED.url WHERE shared_emoji_source.url IS DISTINCT FROM EXCLUDED.url")
        .bind(source.map(|u|u.as_str()).unwrap_or("")).exec(tx).await?;
    let current = crate::workspace_emoji::list_displayed(tx).await?;
    let mut changes = Vec::new();
    for row in &current {
        let prior = old.iter().find(|v| v["name"] == row["name"]);
        if prior.is_none_or(|previous| {
            [
                "name", "url", "category", "aliases", "width", "height", "image_id",
            ]
            .iter()
            .any(|key| previous[*key] != row[*key])
        }) {
            changes.push(CatalogChange {
                row: row.clone(),
                kind: if prior.is_some() {
                    CatalogChangeKind::Change
                } else {
                    CatalogChangeKind::Add
                },
            });
        }
    }
    for row in old
        .iter()
        .filter(|r| !current.iter().any(|v| v["name"] == r["name"]))
    {
        changes.push(CatalogChange {
            row: row.clone(),
            kind: CatalogChangeKind::Remove,
        });
    }
    Ok(changes)
}

pub async fn uses_shared_catalog(db: &toasty::Db, origin: &reqwest::Url) -> Result<bool, Error> {
    let mut db = db.clone();
    let mut tx = db.transaction().await?;
    let rows = query(
        &mut tx,
        "SELECT row_to_json(s)::text FROM shared_emoji_source s WHERE id='workspace'",
        &[],
    )
    .await?;
    Ok(rows
        .first()
        .is_some_and(|row| row["url"] == origin.as_str()))
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn migration_pause_blocks_legacy_writes_without_selecting_a_new_catalog() {
        for pause in [None, Some(""), Some("false")] {
            assert!(write_policy(false, pause).is_ok());
        }
        for pause in [Some("true"), Some("TRUE"), Some("typo")] {
            assert!(matches!(
                write_policy(false, pause),
                Err(Error::ServiceUnavailable(_))
            ));
        }
        // Switching the catalog continues to forbid old management APIs even
        // if an operator subsequently clears the maintenance flag.
        assert!(matches!(
            write_policy(true, Some("false")),
            Err(Error::Forbidden(_))
        ));
    }
    #[test]
    fn catalog_validates_alias_namespace_and_image_origin() {
        let origin = reqwest::Url::parse("https://emoji.test").unwrap();
        let item = json!({"name":"cat","aliases":["neko","ねこ"],"category":"animals","image_url":format!("/images/{}","a".repeat(64))});
        assert_eq!(
            decode(&json!({"emojis":[item.clone()]}), &origin).unwrap()[0]["url"],
            format!("https://emoji.test/images/{}", "a".repeat(64))
        );
        assert!(decode(&json!({"emojis":[item.clone(),item.clone()]}), &origin).is_err());
        let mut bad = item;
        bad["image_url"] = json!("https://evil.test/image");
        assert!(decode(&json!({"emojis":[bad]}), &origin).is_err());
    }
    #[tokio::test]
    async fn invalid_origin_preserves_cache_and_origin_switches_advance_version() {
        use wiremock::{Mock, MockServer, ResponseTemplate, matchers::path};

        let https = reqwest::Url::parse("https://emoji.test").unwrap();
        assert_eq!(
            catalog_endpoint(&https, "/api/v1/emojis").unwrap().as_str(),
            "https://emoji.test/api/v1/emojis"
        );
        let server = MockServer::start().await;
        Mock::given(path("/api/v1/emojis"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({"emojis":[]})))
            .expect(1)
            .mount(&server)
            .await;
        let origin = reqwest::Url::parse(&server.uri()).unwrap();
        let before = refresh_shared(Some(origin.clone()), None)
            .await
            .unwrap()
            .unwrap();

        let invalid = reqwest::Url::parse("data:,test").unwrap();
        assert!(matches!(
            refresh_shared(Some(invalid), None).await,
            Err(Error::BadRequest(_))
        ));

        let after = refresh_shared(Some(origin), None).await.unwrap().unwrap();
        assert_eq!(after.rows, before.rows);
        assert_eq!(after.version, before.version);
        server.verify().await;
        let other = MockServer::start().await;
        Mock::given(path("/api/v1/emojis"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({"emojis":[]})))
            .expect(1)
            .mount(&other)
            .await;
        let switched = refresh_shared(Some(reqwest::Url::parse(&other.uri()).unwrap()), None)
            .await
            .unwrap()
            .unwrap();
        assert!(switched.version > before.version);

        server.reset().await;
        Mock::given(path("/api/v1/emojis"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                "emojis":[{"name":"cat","aliases":[],"category":"animals","image_url":format!("/images/{}","a".repeat(64))}]
            })))
            .expect(1)
            .mount(&server)
            .await;
        let returned = refresh_shared(Some(reqwest::Url::parse(&server.uri()).unwrap()), None)
            .await
            .unwrap()
            .unwrap();
        assert!(returned.version > switched.version);
        assert_eq!(returned.rows[0]["name"], "cat");
    }

    #[tokio::test]
    async fn cache_revalidates_and_retains_last_success_on_failure_and_restart() {
        use wiremock::{
            Mock, MockServer, ResponseTemplate,
            matchers::{header, method, path},
        };
        let server = MockServer::start().await;
        let origin = reqwest::Url::parse(&server.uri()).unwrap();
        let value = json!({"emojis":[{"name":"cat","aliases":["neko","ねこ"],"category":"animals","image_url":format!("/images/{}","a".repeat(64))}]});
        let endpoint = catalog_endpoint(&origin, "/api/v1/emojis").unwrap();
        let file = std::env::temp_dir().join(format!("emoji-cache-{}.json", uuid::Uuid::new_v4()));
        let disk = Some(file.to_string_lossy().to_string());
        Mock::given(method("GET"))
            .and(path("/api/v1/emojis"))
            .respond_with(
                ResponseTemplate::new(200)
                    .set_body_json(&value)
                    .insert_header("ETag", "\"one\""),
            )
            .expect(1)
            .mount(&server)
            .await;
        let mut cache = Cache::default();
        let expected = refresh(&mut cache, &origin, endpoint.clone(), disk.clone())
            .await
            .unwrap();
        assert!(expected.as_ref().is_some_and(|r| r.len() == 1));
        let version = cache.version;
        server.reset().await;
        cache.checked = None;
        Mock::given(method("GET"))
            .and(header("If-None-Match", "\"one\""))
            .respond_with(ResponseTemplate::new(304))
            .expect(1)
            .mount(&server)
            .await;
        assert_eq!(
            refresh(&mut cache, &origin, endpoint.clone(), disk.clone())
                .await
                .unwrap(),
            expected
        );
        assert_eq!(cache.version, version);
        server.reset().await;
        Mock::given(method("GET"))
            .respond_with(ResponseTemplate::new(503))
            .mount(&server)
            .await;
        cache.checked = None;
        assert_eq!(
            refresh(&mut cache, &origin, endpoint.clone(), disk.clone())
                .await
                .unwrap(),
            expected
        );
        let mut restarted = Cache::default();
        assert_eq!(
            refresh(&mut restarted, &origin, endpoint.clone(), disk)
                .await
                .unwrap(),
            expected
        );
        let mut empty = Cache::default();
        assert!(refresh(&mut empty, &origin, endpoint, None).await.is_err());
        let _ = tokio::fs::remove_file(file).await;
    }
}
