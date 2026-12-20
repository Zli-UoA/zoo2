use super::{hash, human, one, query, secret};
use crate::{AppError, AppState, AuthUser, ports::Identity};
use axum::{
    Form, Json, Router,
    extract::{
        DefaultBodyLimit, FromRequestParts, Query, State,
        rejection::{FormRejection, JsonRejection, QueryRejection},
    },
    http::{HeaderValue, StatusCode, request::Parts},
    middleware,
    response::{IntoResponse, Redirect, Response},
    routing::{get, post},
};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use regex::Regex;
use reqwest::Url;
use serde::Deserialize;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::sync::LazyLock;

const ISSUER: &str = "https://api.zli.chat";
const RESOURCE: &str = "https://api.zli.chat/mcp";
const CLIENT_LABEL: &str = "MCP";
const MAX_CLIENT_NAME_CHARS: usize = 80;
const MAX_STATE_BYTES: usize = 4 * 1024;
const SCOPES: [&str; 3] = ["channels:read", "messages:read", "messages:write"];
const MAX_REFRESH_ROTATIONS: i64 = 4096;

pub fn public_routes() -> Router<AppState> {
    Router::new()
        .route(
            "/.well-known/oauth-protected-resource/mcp",
            get(resource_metadata),
        )
        .route(
            "/.well-known/oauth-authorization-server",
            get(server_metadata),
        )
        .route("/mcp/oauth/register", post(register))
        .route("/mcp/oauth/authorize", get(authorize))
        .route("/mcp/oauth/token", post(token))
        .route("/mcp/oauth/revoke", post(revoke))
        .layer(DefaultBodyLimit::max(16 * 1024))
        .layer(middleware::map_response(no_store))
}

pub fn consent_routes() -> Router<AppState> {
    Router::new()
        .route("/api/mcp/oauth/consent", get(consent_info).post(consent))
        .layer(DefaultBodyLimit::max(16 * 1024))
        .layer(middleware::map_response(no_store))
}

async fn no_store(mut response: Response) -> Response {
    response
        .headers_mut()
        .insert("cache-control", HeaderValue::from_static("no-store"));
    response
        .headers_mut()
        .insert("referrer-policy", HeaderValue::from_static("no-referrer"));
    response
}

async fn resource_metadata() -> Json<Value> {
    Json(json!({
        "resource": RESOURCE, "authorization_servers": [ISSUER],
        "scopes_supported": SCOPES, "bearer_methods_supported": ["header"],
    }))
}

async fn server_metadata() -> Json<Value> {
    Json(json!({
        "issuer": ISSUER,
        "authorization_endpoint": format!("{ISSUER}/mcp/oauth/authorize"),
        "token_endpoint": format!("{ISSUER}/mcp/oauth/token"),
        "registration_endpoint": format!("{ISSUER}/mcp/oauth/register"),
        "revocation_endpoint": format!("{ISSUER}/mcp/oauth/revoke"),
        "response_types_supported": ["code"],
        "grant_types_supported": ["authorization_code", "refresh_token"],
        "token_endpoint_auth_methods_supported": ["none"],
        "revocation_endpoint_auth_methods_supported": ["none"],
        "code_challenge_methods_supported": ["S256"],
        "authorization_response_iss_parameter_supported": true,
        "scopes_supported": SCOPES,
    }))
}

#[derive(Debug)]
struct OAuthError(&'static str);
impl IntoResponse for OAuthError {
    fn into_response(self) -> Response {
        let status = if self.0 == "server_error" {
            StatusCode::INTERNAL_SERVER_ERROR
        } else if self.0 == "temporarily_unavailable" {
            StatusCode::SERVICE_UNAVAILABLE
        } else {
            StatusCode::BAD_REQUEST
        };
        (status, Json(json!({"error": self.0}))).into_response()
    }
}

fn database_error(error: impl std::fmt::Display) -> OAuthError {
    // Keep credentials, request values and database diagnostics out of responses and logs.
    let _ = error;
    OAuthError("server_error")
}

fn grant_error(error: AppError) -> OAuthError {
    match error {
        AppError::NotFound(_) => OAuthError("invalid_grant"),
        other => database_error(other),
    }
}

fn valid_redirect(value: &str) -> bool {
    if value.len() > 1024 {
        return false;
    }
    let Ok(url) = Url::parse(value) else {
        return false;
    };
    let loopback = matches!(url.host_str(), Some("localhost" | "127.0.0.1" | "[::1]"));
    (url.scheme() == "https" || url.scheme() == "http" && loopback)
        && url.host_str().is_some()
        && url.username().is_empty()
        && url.password().is_none()
        && url.fragment().is_none()
        && !url
            .query_pairs()
            .any(|(name, _)| matches!(name.as_ref(), "code" | "state" | "iss" | "error"))
}

fn registered_redirect(registered: &str, requested: &str) -> bool {
    if registered == requested {
        return true;
    }
    fn without_port<'a>(uri: &'a str, loopback: &str) -> Option<&'a str> {
        let (scheme, authority_and_path) = uri.split_once("://")?;
        if !scheme.eq_ignore_ascii_case("http") {
            return None;
        }
        let rest = authority_and_path.strip_prefix(loopback)?;
        let suffix = match rest.strip_prefix(':') {
            Some(port_and_path) => port_and_path.trim_start_matches(|c: char| c.is_ascii_digit()),
            None => rest,
        };
        (suffix.is_empty() || suffix.starts_with(['/', '?'])).then_some(suffix)
    }
    ["127.0.0.1", "[::1]"].iter().any(|loopback| {
        without_port(registered, loopback)
            .is_some_and(|suffix| without_port(requested, loopback) == Some(suffix))
    })
}

#[derive(Deserialize)]
struct Registration {
    redirect_uris: Vec<String>,
    client_name: Option<Value>,
    token_endpoint_auth_method: Option<String>,
    grant_types: Option<Vec<String>>,
    response_types: Option<Vec<String>>,
}

fn self_reported_name(value: &Value) -> Option<&str> {
    static FORBIDDEN: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"[\p{C}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]")
            .expect("forbidden characters in MCP client names")
    });
    static VISIBLE: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"[\p{L}\p{N}\p{P}\p{S}]").expect("visible characters"));
    let name = value.as_str()?;
    if FORBIDDEN.is_match(name) {
        return None;
    }
    let name = name.trim();
    (name != CLIENT_LABEL
        && name.chars().count() <= MAX_CLIENT_NAME_CHARS
        && VISIBLE.is_match(name))
    .then_some(name)
}

async fn register(
    State(state): State<AppState>,
    input: Result<Json<Registration>, JsonRejection>,
) -> Result<(StatusCode, Json<Value>), OAuthError> {
    let Json(input) = input.map_err(|_| OAuthError("invalid_client_metadata"))?;
    if !(1..=8).contains(&input.redirect_uris.len())
        || !input
            .redirect_uris
            .iter()
            .all(|value| valid_redirect(value))
    {
        return Err(OAuthError("invalid_redirect_uri"));
    }
    if input
        .token_endpoint_auth_method
        .as_deref()
        .is_some_and(|v| v != "none")
        || input.grant_types.as_ref().is_some_and(|v| {
            v.is_empty()
                || !v.iter().any(|g| g == "authorization_code")
                || v.iter()
                    .any(|g| !matches!(g.as_str(), "authorization_code" | "refresh_token"))
        })
        || input
            .response_types
            .as_ref()
            .is_some_and(|v| v.as_slice() != ["code"])
    {
        return Err(OAuthError("invalid_client_metadata"));
    }
    let allows_refresh = input
        .grant_types
        .as_ref()
        .is_some_and(|types| types.iter().any(|value| value == "refresh_token"));
    let label = input
        .client_name
        .as_ref()
        .and_then(self_reported_name)
        .unwrap_or(CLIENT_LABEL);
    let id = secret("zoo_mcp_client_");
    let mut db = state.db.clone();
    let mut tx = db.transaction().await.map_err(database_error)?;
    if query(&mut tx,
        "UPDATE mcp_oauth_registration_capacity SET used=used+1 WHERE singleton AND used<100000 RETURNING '{}'::text",
        &[],
    ).await.map_err(database_error)?.is_empty() {
        return Err(OAuthError("temporarily_unavailable"));
    }
    // A registration's name is immutable for the lifetime of its grants.
    toasty::sql::statement("INSERT INTO mcp_oauth_clients(id,redirect_uris,allows_refresh,expires_at,display_name) VALUES($1,$2,$3,now()+interval '90 days',$4)")
        .bind(&id).bind(json!(input.redirect_uris).to_string()).bind(allows_refresh).bind(label).exec(&mut tx).await.map_err(database_error)?;
    tx.commit().await.map_err(database_error)?;
    let grant_types = if allows_refresh {
        vec!["authorization_code", "refresh_token"]
    } else {
        vec!["authorization_code"]
    };
    Ok((
        StatusCode::CREATED,
        Json(json!({
            "client_id": id, "client_name": label, "redirect_uris": input.redirect_uris,
            "token_endpoint_auth_method": "none",
            "grant_types": grant_types,
            "response_types": ["code"]
        })),
    ))
}

#[derive(Deserialize)]
struct Authorization {
    client_id: String,
    redirect_uri: String,
    response_type: String,
    resource: String,
    scope: Option<String>,
    state: Option<String>,
    code_challenge: String,
    code_challenge_method: String,
}

impl Authorization {
    fn scopes(&self) -> Result<Vec<&str>, OAuthError> {
        let scopes: Vec<_> = self
            .scope
            .as_deref()
            .unwrap_or("channels:read messages:read")
            .split_ascii_whitespace()
            .collect();
        if scopes.is_empty()
            || scopes.len() > SCOPES.len()
            || scopes
                .iter()
                .enumerate()
                .any(|(i, scope)| !SCOPES.contains(scope) || scopes[..i].contains(scope))
        {
            return Err(OAuthError("invalid_scope"));
        }
        Ok(scopes)
    }

    async fn client_name(
        &self,
        tx: &mut toasty::Transaction<'_>,
    ) -> Result<Option<String>, OAuthError> {
        if self.resource != RESOURCE {
            return Err(OAuthError("invalid_target"));
        }
        if self.response_type != "code"
            || self.code_challenge_method != "S256"
            || self.code_challenge.len() != 43
            || !self
                .code_challenge
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"-_".contains(&b))
            || self
                .state
                .as_ref()
                .is_some_and(|v| v.len() > MAX_STATE_BYTES)
            || !valid_redirect(&self.redirect_uri)
        {
            return Err(OAuthError("invalid_request"));
        }
        let client = one(tx, "SELECT json_build_object('redirects',redirect_uris::jsonb,'name',display_name)::text FROM mcp_oauth_clients WHERE id=$1 AND expires_at>now()", &[&self.client_id])
            .await.map_err(|e| if matches!(e, AppError::NotFound(_)) { OAuthError("invalid_client") } else { database_error(e) })?;
        if !client["redirects"].as_array().is_some_and(|values| {
            values.iter().any(|v| {
                v.as_str()
                    .is_some_and(|value| registered_redirect(value, &self.redirect_uri))
            })
        }) {
            return Err(OAuthError("invalid_request"));
        }
        Ok(self_reported_name(&client["name"]).map(str::to_owned))
    }

    fn callback(&self, key: &str, value: &str) -> Result<Url, OAuthError> {
        let mut uri = Url::parse(&self.redirect_uri).map_err(database_error)?;
        uri.query_pairs_mut()
            .append_pair(key, value)
            .append_pair("iss", ISSUER);
        if let Some(state) = &self.state {
            uri.query_pairs_mut().append_pair("state", state);
        }
        Ok(uri)
    }
}

async fn authorize(
    State(state): State<AppState>,
    input: Result<Query<Authorization>, QueryRejection>,
) -> Result<Redirect, OAuthError> {
    let Query(input) = input.map_err(|_| OAuthError("invalid_request"))?;
    let mut db = state.db.clone();
    let mut tx = db.transaction().await.map_err(database_error)?;
    input.client_name(&mut tx).await?;
    let scopes = match input.scopes() {
        Ok(scopes) => scopes,
        Err(error) => return Ok(Redirect::to(input.callback("error", error.0)?.as_str())),
    };
    let mut url = Url::parse("https://zli.chat/apps-authorize").expect("constant consent URL");
    url.query_pairs_mut()
        .append_pair("mcp", "1")
        .append_pair("client_id", &input.client_id)
        .append_pair("redirect_uri", &input.redirect_uri)
        .append_pair("response_type", &input.response_type)
        .append_pair("resource", RESOURCE)
        .append_pair("scope", &scopes.join(" "))
        .append_pair("code_challenge", &input.code_challenge)
        .append_pair("code_challenge_method", "S256");
    if let Some(state) = input.state.as_ref() {
        url.query_pairs_mut().append_pair("state", state);
    }
    Ok(Redirect::to(url.as_str()))
}

async fn consent_info(
    State(state): State<AppState>,
    actor: AuthUser,
    input: Result<Query<Authorization>, QueryRejection>,
) -> Result<Json<Value>, OAuthError> {
    let Query(input) = input.map_err(|_| OAuthError("invalid_request"))?;
    let mut db = state.db.clone();
    let mut tx = db.transaction().await.map_err(database_error)?;
    human(&mut tx, &actor)
        .await
        .map_err(|_| OAuthError("access_denied"))?;
    let name = input.client_name(&mut tx).await?;
    let scopes = input.scopes()?;
    Ok(Json(
        json!({ "name": CLIENT_LABEL, "self_reported_name": name, "scopes": scopes, "redirect_uri": input.redirect_uri }),
    ))
}

#[derive(Deserialize)]
struct Decision {
    #[serde(flatten)]
    authorization: Authorization,
    approved: bool,
    scopes: Vec<String>,
    // Older consent screens preselected every requested scope.
    #[serde(default)]
    confirm_write: bool,
    confirm_client_name: Option<String>,
}

async fn consent(
    State(state): State<AppState>,
    actor: AuthUser,
    Json(input): Json<Decision>,
) -> Result<Json<Value>, OAuthError> {
    let mut db = state.db.clone();
    let mut tx = db.transaction().await.map_err(database_error)?;
    human(&mut tx, &actor)
        .await
        .map_err(|_| OAuthError("access_denied"))?;
    let auth = &input.authorization;
    let name = auth.client_name(&mut tx).await?;
    let requested = auth.scopes()?;
    let redirect = if input.approved {
        if input.scopes.is_empty()
            || input.scopes.len() > requested.len()
            || input.scopes.iter().enumerate().any(|(i, scope)| {
                !requested.contains(&scope.as_str())
                    || input.scopes[..i].contains(scope)
                    || (scope == "messages:write" && !input.confirm_write)
            })
        {
            return Err(OAuthError("invalid_scope"));
        }
        if input.scopes.iter().any(|scope| scope == "messages:write")
            && name.is_some()
            && input.confirm_client_name != name
        {
            // A consent screen from before name display cannot approve a named write grant.
            return Err(OAuthError("invalid_request"));
        }
        let code = secret("zoo_mcp_code_");
        let inserted = toasty::sql::statement("INSERT INTO mcp_oauth_grants(code_hash,client_id,user_id,redirect_uri,code_challenge,resource,scopes,code_expires_at,expires_at) SELECT $1,id,$3,$4,$5,$6,$7,now()+interval '5 minutes',least(expires_at,now()+interval '30 days') FROM mcp_oauth_clients WHERE id=$2 AND expires_at>now()")
            .bind(hash(&code)).bind(&auth.client_id).bind(&actor.id).bind(&auth.redirect_uri)
            .bind(&auth.code_challenge).bind(RESOURCE).bind(json!(input.scopes).to_string())
            .exec(&mut tx).await.map_err(database_error)?;
        if inserted != 1 {
            return Err(OAuthError("invalid_client"));
        }
        tx.commit().await.map_err(database_error)?;
        auth.callback("code", &code)?
    } else {
        auth.callback("error", "access_denied")?
    };
    Ok(Json(json!({ "redirect_uri": redirect.as_str() })))
}

#[derive(Deserialize)]
struct TokenRequest {
    grant_type: String,
    client_id: String,
    resource: String,
    code: Option<String>,
    code_verifier: Option<String>,
    redirect_uri: Option<String>,
    refresh_token: Option<String>,
    scope: Option<String>,
}

async fn token(
    State(state): State<AppState>,
    input: Result<Form<TokenRequest>, FormRejection>,
) -> Result<Json<Value>, OAuthError> {
    let Form(input) = input.map_err(|_| OAuthError("invalid_request"))?;
    if input.resource != RESOURCE {
        return Err(OAuthError("invalid_target"));
    }
    let mut db = state.db.clone();
    let mut tx = db.transaction().await.map_err(database_error)?;
    let grant = match input.grant_type.as_str() {
        "authorization_code" => {
            let (Some(code), Some(verifier), Some(redirect)) =
                (&input.code, &input.code_verifier, &input.redirect_uri)
            else {
                return Err(OAuthError("invalid_request"));
            };
            if !(43..=128).contains(&verifier.len())
                || !verifier
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b"-._~".contains(&b))
            {
                return Err(OAuthError("invalid_grant"));
            }
            let challenge = URL_SAFE_NO_PAD.encode(Sha256::digest(verifier.as_bytes()));
            one(&mut tx, "UPDATE mcp_oauth_grants g SET used_at=now() FROM mcp_oauth_clients c, users u
                WHERE c.id=g.client_id AND c.expires_at>now() AND u.id=g.user_id AND NOT u.is_deactivated AND NOT u.is_bot
                AND g.code_hash=$1 AND g.client_id=$2 AND g.redirect_uri=$3 AND g.code_challenge=$4 AND g.resource=$5
                AND g.used_at IS NULL AND g.revoked_at IS NULL AND g.code_expires_at>now() AND g.expires_at>now()
                RETURNING json_build_object('id',g.code_hash,'scopes',g.scopes::jsonb,'allows_refresh',c.allows_refresh)::text",
                &[&hash(code), &input.client_id, redirect, &challenge, RESOURCE]).await.map_err(grant_error)?
        }
        "refresh_token" => {
            let refresh = hash(
                input
                    .refresh_token
                    .as_deref()
                    .ok_or(OAuthError("invalid_request"))?,
            );
            let grant = one(&mut tx, "SELECT json_build_object('id',g.code_hash,'scopes',g.scopes::jsonb,'rotations',g.rotations,'allows_refresh',c.allows_refresh)::text
                FROM mcp_oauth_credentials t JOIN mcp_oauth_grants g ON g.code_hash=t.grant_hash
                JOIN mcp_oauth_clients c ON c.id=g.client_id JOIN users u ON u.id=g.user_id
                WHERE t.refresh_hash=$1 AND g.client_id=$2 AND g.resource=$3 AND g.revoked_at IS NULL
                AND g.expires_at>now() AND c.expires_at>now() AND c.allows_refresh AND NOT u.is_deactivated AND NOT u.is_bot
                FOR UPDATE OF g", &[&refresh, &input.client_id, RESOURCE]).await.map_err(grant_error)?;
            let id = grant["id"].as_str().ok_or(OAuthError("server_error"))?;
            let rotated = query(&mut tx, "UPDATE mcp_oauth_credentials SET rotated_at=now() WHERE refresh_hash=$1 AND rotated_at IS NULL RETURNING '{}'::text", &[&refresh]).await.map_err(database_error)?;
            if rotated.is_empty() {
                toasty::sql::statement(
                    "UPDATE mcp_oauth_grants SET revoked_at=now() WHERE code_hash=$1",
                )
                .bind(id)
                .exec(&mut tx)
                .await
                .map_err(database_error)?;
                tx.commit().await.map_err(database_error)?;
                return Err(OAuthError("invalid_grant"));
            }
            let rotations = grant["rotations"]
                .as_i64()
                .ok_or(OAuthError("server_error"))?;
            if rotations >= MAX_REFRESH_ROTATIONS {
                return Err(OAuthError("invalid_grant"));
            }
            toasty::sql::statement(
                "UPDATE mcp_oauth_grants SET rotations=rotations+1 WHERE code_hash=$1",
            )
            .bind(id)
            .exec(&mut tx)
            .await
            .map_err(database_error)?;
            grant
        }
        _ => return Err(OAuthError("unsupported_grant_type")),
    };
    let mut scopes: Vec<String> =
        serde_json::from_value(grant["scopes"].clone()).map_err(database_error)?;
    if let Some(requested) = input.scope.as_ref() {
        let narrowed: Vec<_> = requested
            .split_ascii_whitespace()
            .map(str::to_owned)
            .collect();
        if narrowed.is_empty()
            || narrowed.len() > scopes.len()
            || narrowed
                .iter()
                .enumerate()
                .any(|(i, value)| !scopes.contains(value) || narrowed[..i].contains(value))
        {
            return Err(OAuthError("invalid_scope"));
        }
        scopes = narrowed;
    }
    let id = grant["id"].as_str().ok_or(OAuthError("server_error"))?;
    let access = secret("zoo_mcp_at_");
    let refresh = (grant["allows_refresh"] == true).then(|| secret("zoo_mcp_rt_"));
    let refresh_hash = refresh.as_deref().map(hash).unwrap_or_default();
    let expiry = one(&mut tx, "INSERT INTO mcp_oauth_credentials(access_hash,refresh_hash,grant_hash,expires_at,retain_until)
        SELECT $1,NULLIF($2::text,''),code_hash,least(expires_at,now()+interval '15 minutes'),
          CASE WHEN $2='' THEN least(expires_at,now()+interval '15 minutes') ELSE expires_at END
        FROM mcp_oauth_grants WHERE code_hash=$3
        RETURNING to_json(floor(extract(epoch from expires_at-now()))::integer)::text",
        &[&hash(&access), &refresh_hash, id]).await.map_err(database_error)?;
    let expires_in = expiry.as_i64().ok_or(OAuthError("server_error"))?;
    // Scope can only narrow over the lifetime of a refresh family.
    toasty::sql::statement("UPDATE mcp_oauth_grants SET scopes=$2 WHERE code_hash=$1")
        .bind(id)
        .bind(json!(scopes).to_string())
        .exec(&mut tx)
        .await
        .map_err(database_error)?;
    tx.commit().await.map_err(database_error)?;
    let mut response = json!({"access_token":access,"token_type":"Bearer","expires_in":expires_in,"scope":scopes.join(" ")});
    if let Some(refresh) = refresh {
        response["refresh_token"] = json!(refresh);
    }
    Ok(Json(response))
}

#[derive(Deserialize)]
struct Revocation {
    client_id: String,
    token: String,
}

async fn revoke(
    State(state): State<AppState>,
    input: Result<Form<Revocation>, FormRejection>,
) -> Result<StatusCode, OAuthError> {
    let Form(input) = input.map_err(|_| OAuthError("invalid_request"))?;
    let mut db = state.db.clone();
    toasty::sql::statement(
        "UPDATE mcp_oauth_grants AS g SET revoked_at=now()
        FROM mcp_oauth_credentials AS t WHERE g.code_hash=t.grant_hash AND g.client_id=$1
        AND g.resource=$2 AND (t.access_hash=$3 OR t.refresh_hash=$3) AND g.revoked_at IS NULL",
    )
    .bind(input.client_id)
    .bind(RESOURCE)
    .bind(hash(&input.token))
    .exec(&mut db)
    .await
    .map_err(database_error)?;
    Ok(StatusCode::OK)
}

pub struct McpUser {
    actor: Identity,
    client: String,
    scopes: Vec<String>,
    expires_at: i64,
    client_label: String,
}

impl McpUser {
    pub fn actor(&self) -> &Identity {
        &self.actor
    }

    pub fn into_actor(self) -> Identity {
        self.actor
    }

    pub fn client_label(&self) -> &str {
        &self.client_label
    }

    pub fn credentials(&self) -> Value {
        json!({"client_id": self.client, "scopes": self.scopes, "expires_at": self.expires_at})
    }

    pub fn require(&self, scope: &str) -> Result<(), AppError> {
        if self.scopes.iter().any(|value| value == scope) {
            Ok(())
        } else {
            Err(AppError::Forbidden(format!("Missing scope: {scope}")))
        }
    }
}

impl<S: Send + Sync> FromRequestParts<S> for McpUser
where
    crate::ports::CredentialDb: axum::extract::FromRef<S>,
{
    type Rejection = AppError;
    async fn from_request_parts(parts: &mut Parts, state: &S) -> Result<Self, Self::Rejection> {
        let crate::ports::CredentialDb(mut db) = axum::extract::FromRef::from_ref(state);
        let unauthorized = || AppError::Unauthorized("Invalid or expired MCP token".into());
        let bearer = parts
            .headers
            .get("authorization")
            .and_then(|v| v.to_str().ok())
            .and_then(|v| v.strip_prefix("Bearer "))
            .and_then(|v| v.strip_prefix("zoo_mcp_at_"))
            .filter(|v| v.len() == 64 && v.bytes().all(|b| b.is_ascii_hexdigit()))
            .ok_or_else(unauthorized)?;
        let mut tx = db.transaction().await?;
        let value = one(&mut tx, "SELECT json_build_object('id',u.id,'client',c.id,'name',c.display_name,'scopes',g.scopes::jsonb,'expires_at',floor(extract(epoch from least(t.expires_at,g.expires_at,c.expires_at)))::bigint)::text
            FROM mcp_oauth_credentials t JOIN mcp_oauth_grants g ON g.code_hash=t.grant_hash
            JOIN mcp_oauth_clients c ON c.id=g.client_id JOIN users u ON u.id=g.user_id
            WHERE t.access_hash=$1 AND t.rotated_at IS NULL AND t.expires_at>now() AND g.revoked_at IS NULL
            AND g.expires_at>now() AND g.resource=$2 AND c.expires_at>now() AND NOT u.is_deactivated AND NOT u.is_bot",
            &[&hash(&format!("zoo_mcp_at_{bearer}")), RESOURCE]).await.map_err(|e| if matches!(e, AppError::NotFound(_)) { unauthorized() } else { e })?;
        Ok(Self {
            actor: Identity {
                id: value["id"].as_str().ok_or_else(unauthorized)?.to_owned(),
                user_name: String::new(),
                display_name: String::new(),
            },
            client: value["client"]
                .as_str()
                .ok_or_else(unauthorized)?
                .to_owned(),
            client_label: self_reported_name(&value["name"])
                .unwrap_or(CLIENT_LABEL)
                .to_owned(),
            expires_at: value["expires_at"].as_i64().ok_or_else(unauthorized)?,
            scopes: serde_json::from_value(value["scopes"].clone())
                .map_err(|e| AppError::Internal(e.into()))?,
        })
    }
}

// No grant can outlive its client. Token rows, including rotated tokens used to detect
// replay, are retained only until the grant expires. Each pass selects at most 2048
// indexed rows per table before checking dependencies, even with skewed histories.
pub async fn cleanup(state: AppState) {
    let mut ticks = tokio::time::interval(std::time::Duration::from_secs(60));
    ticks.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    loop {
        ticks.tick().await;
        let mut db = state.db.clone();
        for sql in [
            "WITH batch AS MATERIALIZED (
             SELECT access_hash FROM mcp_oauth_credentials WHERE retain_until < now()
             ORDER BY retain_until, access_hash LIMIT 2048 FOR UPDATE SKIP LOCKED)
             DELETE FROM mcp_oauth_credentials t USING batch WHERE t.access_hash=batch.access_hash",
            "WITH batch AS MATERIALIZED (
             SELECT code_hash FROM mcp_oauth_grants WHERE expires_at < now()
             ORDER BY expires_at, code_hash LIMIT 2048 FOR UPDATE SKIP LOCKED)
             DELETE FROM mcp_oauth_grants g USING batch WHERE g.code_hash=batch.code_hash
             AND NOT EXISTS(SELECT 1 FROM mcp_oauth_credentials t WHERE t.grant_hash=g.code_hash)",
            "WITH batch AS MATERIALIZED (
             SELECT id FROM mcp_oauth_clients WHERE expires_at < now()
             ORDER BY expires_at, id LIMIT 2048 FOR UPDATE SKIP LOCKED)
             , deleted AS (
             DELETE FROM mcp_oauth_clients c USING batch WHERE c.id=batch.id
             AND NOT EXISTS(SELECT 1 FROM mcp_oauth_grants g WHERE g.client_id=c.id)
             RETURNING c.id)
             UPDATE mcp_oauth_registration_capacity SET used=used-(SELECT count(*) FROM deleted)
             WHERE singleton AND EXISTS(SELECT 1 FROM deleted)",
        ] {
            if toasty::sql::statement(sql).exec(&mut db).await.is_err() {
                tracing::warn!("MCP OAuth expiry cleanup failed");
                break;
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn client_name_has_a_visible_bounded_single_line() {
        for value in [
            Value::Null,
            json!(42),
            json!(""),
            json!("　 "),
            json!("MCP"),
            json!("記".repeat(81)),
            json!("\tName"),
            json!("Name\u{0000}"),
            json!("Name\u{0085}"),
            json!("Name\u{2028} continued"),
            json!("Name\u{202e}"),
            json!("\u{115f}"),
            json!("\u{0301}"),
        ] {
            assert_eq!(self_reported_name(&value), None, "{value:?}");
        }
        let longest_name = "記".repeat(80);
        assert_eq!(
            self_reported_name(&json!(&longest_name)),
            Some(longest_name.as_str())
        );
        assert_eq!(
            self_reported_name(&json!("  記録 <Tool> & 🐈　")),
            Some("記録 <Tool> & 🐈")
        );
    }
}
