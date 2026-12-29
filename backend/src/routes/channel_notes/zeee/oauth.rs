//! Dedicated public OAuth client. Authorization codes and tokens stay off the SPA.
use super::{Client, Identity, account_required, identity};
use crate::{
    auth::AuthUser,
    db::query,
    error::AppError,
    slack::crypto::{decrypt, encrypt},
    state::AppState,
};
use axum::{
    Extension, Json,
    extract::{Path, Query, State},
    response::Redirect,
};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use uuid::Uuid;

const RESOURCE: &str = "https://zeee.zli.works/api/zoo";
const CALLBACK: &str = "https://zli.chat/api/zeee/oauth/callback";

fn random() -> String {
    URL_SAFE_NO_PAD.encode(
        [
            Uuid::new_v4().as_bytes().as_slice(),
            Uuid::new_v4().as_bytes().as_slice(),
        ]
        .concat(),
    )
}
fn hash(value: &str) -> String {
    URL_SAFE_NO_PAD.encode(Sha256::digest(value.as_bytes()))
}
fn unavailable() -> AppError {
    AppError::BadGateway("AuthZ authorization failed".into())
}

#[derive(Deserialize)]
pub struct Callback {
    state: String,
    code: Option<String>,
    error: Option<String>,
    iss: Option<String>,
}

#[derive(Serialize, Deserialize)]
struct Pending {
    verifier: String,
    channel: Uuid,
    subject: String,
}
#[derive(Deserialize, Serialize)]
struct Tokens {
    access_token: String,
    refresh_token: String,
    expires_in: u64,
    token_type: String,
}

pub async fn start(
    State(state): State<AppState>,
    actor: AuthUser,
    client: Option<Extension<Client>>,
    Path(channel): Path<Uuid>,
) -> Result<Json<Value>, AppError> {
    let client = super::configured(client)?;
    let mut db = state.db.clone();
    let mut tx = db.transaction().await?;
    let owner =
        super::authorize_link(&mut tx, &actor.id, &channel.to_string(), &client.issuer).await?;
    let state = random();
    let verifier = random();
    let challenge = hash(&verifier);
    let pending = encrypt(
        &client.key,
        &serde_json::to_string(&Pending {
            verifier,
            channel,
            subject: owner.sub,
        })
        .map_err(|_| unavailable())?,
    )?;
    toasty::sql::statement(
        "INSERT INTO zeee_oauth_accounts(identity_id,state_hash,pending,pending_until,revision)
         VALUES($1,$2,$3,now()+interval '10 minutes',gen_random_uuid())
         ON CONFLICT(identity_id) DO UPDATE SET state_hash=excluded.state_hash,
         pending=excluded.pending,pending_until=excluded.pending_until",
    )
    .bind(owner.id.as_str())
    .bind(hash(&state))
    .bind(pending)
    .exec(&mut tx)
    .await?;
    tx.commit().await?;
    let mut url = reqwest::Url::parse(&format!("{}/oauth2/authorize", client.issuer))
        .map_err(|_| unavailable())?;
    url.query_pairs_mut().extend_pairs([
        ("client_id", client.client_id.as_ref()),
        ("redirect_uri", CALLBACK),
        ("response_type", "code"),
        ("resource", RESOURCE),
        ("scope", "openid profile offline_access"),
        ("prompt", "consent"),
        ("state", &state),
        ("code_challenge", &challenge),
        ("code_challenge_method", "S256"),
    ]);
    Ok(Json(json!({"authorize_url":url.as_str()})))
}

pub async fn callback(
    State(state): State<AppState>,
    client: Option<Extension<Client>>,
    Query(input): Query<Callback>,
) -> Result<Redirect, AppError> {
    let client = super::configured(client)?;
    if input
        .iss
        .as_deref()
        .is_some_and(|iss| iss != client.issuer.as_ref())
    {
        return Err(account_required());
    }
    let mut db = state.db.clone();
    let digest = hash(&input.state);
    let mut tx = db.transaction().await?;
    // Consume once before exchanging the code. A new start replaces the state hash.
    let row = query(
        &mut tx,
        "SELECT json_build_object('id',identity_id,'pending',pending,'valid',pending_until>now())::text
         FROM zeee_oauth_accounts WHERE state_hash=$1
         AND pending IS NOT NULL FOR UPDATE",
        &[&digest],
    )
    .await?
    .pop()
    .ok_or_else(account_required)?;
    toasty::sql::statement("UPDATE zeee_oauth_accounts SET pending=NULL WHERE state_hash=$1")
        .bind(digest.as_str())
        .exec(&mut tx)
        .await?;
    tx.commit().await?;
    let pending: Pending = serde_json::from_str(&decrypt(
        &client.key,
        row["pending"].as_str().ok_or_else(account_required)?,
    )?)
    .map_err(|_| account_required())?;
    let back = Redirect::to(&format!("/channels/{}?notes=active", pending.channel));
    let failure = |reason: &str, stage: &str| {
        // Only log local classifications. Provider errors can contain credentials.
        tracing::warn!(stage, reason, "Zeee authorization callback failed");
        Redirect::to(&format!(
            "/channels/{}?notes=active#zeee-{reason}",
            pending.channel
        ))
    };
    if row["valid"] != true {
        return Ok(failure("expired", "state"));
    }
    let code = match (input.code, input.error.as_deref()) {
        (Some(code), None) if !code.is_empty() => code,
        (None, Some("access_denied")) => return Ok(back),
        _ => return Ok(failure("unavailable", "authorization")),
    };
    // Once the code is exchanged, finish saving or revoking the grant even if
    // the browser closes the callback request.
    let result = tokio::spawn(async move {
        let id = row["id"].as_str().ok_or_else(|| ("identity", account_required()))?;
        let tokens = client
            .exchange(
                &pending.subject,
                &[
                    ("grant_type", "authorization_code"),
                    ("code", &code),
                    ("code_verifier", &pending.verifier),
                    ("redirect_uri", CALLBACK),
                ],
                None,
            )
            .await.map_err(|error| ("exchange", error))?;
        client
            .save_tokens(
                &mut db,
                id,
                &tokens,
                // Invalidate claims made under the old grant so a late failure
                // cannot put a reconnected account back into the retry delay.
                "WITH saved AS (
                    UPDATE zeee_oauth_accounts a SET credentials=$1,
                        expires_at=now()+$2::text::int*interval '1 second',
                        revision=gen_random_uuid(),state_hash=NULL,pending_until=NULL,refreshing_until=NULL
                    FROM user_identities i WHERE a.state_hash=$4 AND a.pending_until>now()
                      AND a.identity_id=i.id AND i.iss=$5 AND i.sub=$6 AND i.id=$3
                    RETURNING a.identity_id
                ), wake AS (
                    UPDATE channel_note_zeee_links SET next_sync_at=statement_timestamp(),attempt=NULL
                    WHERE identity_id=(SELECT identity_id FROM saved)
                )
                SELECT 'true'::text FROM saved",
                &[&digest, &client.issuer, &pending.subject],
            )
            .await.map_err(|error| ("save", error))
    })
    .await
    .map_err(|error| AppError::Internal(error.into()))?;
    Ok(match result {
        Ok(()) => back,
        Err((stage, error)) => {
            let reason = match error {
                AppError::Coded {
                    code: "ZEEE_ACCOUNT_REQUIRED",
                    ..
                } => "account",
                _ => "unavailable",
            };
            failure(reason, stage)
        }
    })
}

#[derive(Deserialize)]
pub struct DisconnectQuery {
    expected_revision: Option<Uuid>,
}

pub async fn disconnect(
    Query(input): Query<DisconnectQuery>,
    State(state): State<AppState>,
    actor: AuthUser,
    client: Option<Extension<Client>>,
) -> Result<Json<Value>, AppError> {
    let client = super::configured(client)?;
    let mut db = state.db.clone();
    // Once the account is deleted, a retry cannot recover the token for revocation.
    tokio::spawn(async move {
        let mut tx = db.transaction().await?;
        let owner = identity(&mut tx, &actor.id, &client.issuer).await?;
        // identity() locks an existing grant. If absent, do not delete a later insert.
        let old = if let Some(current) = owner.revision {
            if let Some(expected) = input.expected_revision
                && current != expected.to_string()
            {
                return Err(AppError::Conflict("Zeee authorization changed".into()));
            }
            query(
                &mut tx,
                "DELETE FROM zeee_oauth_accounts WHERE identity_id=$1
                 RETURNING json_build_object('value',credentials)::text",
                &[&owner.id],
            )
            .await?
            .pop()
        } else {
            None
        };
        tx.commit().await?;
        let confirmed = match old.as_ref().and_then(|r| r["value"].as_str()) {
            Some(value) => match client.open(value) {
                Ok(tokens) => client.revoke(&tokens.refresh_token).await,
                Err(_) => {
                    tracing::warn!("Could not decrypt Zeee credentials for revocation");
                    false
                }
            },
            None => false,
        };
        Ok(Json(
            json!({"connected":false,"revocation_confirmed":confirmed,"already_disconnected":old.is_none()}),
        ))
    })
    .await
    .map_err(|error| AppError::Internal(error.into()))?
}

fn check_response(response: reqwest::Response) -> Result<reqwest::Response, AppError> {
    match response.status().as_u16() {
        200 => Ok(response),
        400 | 401 | 403 => Err(account_required()),
        _ => Err(unavailable()),
    }
}

impl Client {
    async fn revoke(&self, refresh_token: &str) -> bool {
        let result = self
            .http
            .post(format!("{}/oauth2/revoke", self.issuer))
            .form(&[
                ("client_id", self.client_id.as_ref()),
                ("token", refresh_token),
                ("token_type_hint", "refresh_token"),
            ])
            .send()
            .await;
        let confirmed = result.is_ok_and(|response| response.status() == reqwest::StatusCode::OK);
        if !confirmed {
            tracing::warn!("AuthZ refresh token revocation could not be confirmed");
        }
        confirmed
    }

    async fn save_tokens(
        &self,
        db: &mut toasty::Db,
        id: &str,
        tokens: &Tokens,
        sql: &str,
        conditions: &[&str],
    ) -> Result<(), AppError> {
        let mut committing = None;
        let result: Result<(), AppError> = async {
            let sealed = self.seal(tokens)?;
            let expiry = tokens.expires_in.to_string();
            let mut params = vec![sealed.as_str(), expiry.as_str(), id];
            params.extend_from_slice(conditions);
            let mut tx = db.transaction().await?;
            if query(&mut tx, sql, &params).await?.is_empty() {
                return Err(account_required());
            }
            committing = Some(sealed);
            tx.commit().await?;
            Ok(())
        }
        .await;
        if let Err(error) = result {
            if let Some(sealed) = committing {
                // Lock the row so an in-flight COMMIT settles before checking its value.
                // If the database is unreachable, never revoke a potentially saved grant.
                let mut tx = db.transaction().await?;
                let rows = query(
                    &mut tx,
                    "SELECT coalesce(credentials=$2,false)::text FROM zeee_oauth_accounts
                     WHERE identity_id=$1 FOR UPDATE",
                    &[id, &sealed],
                )
                .await?;
                drop(tx);
                if rows.first() == Some(&Value::Bool(true)) {
                    return Ok(());
                }
            }
            self.revoke(&tokens.refresh_token).await;
            return Err(error);
        }
        Ok(())
    }

    fn seal(&self, tokens: &Tokens) -> Result<String, AppError> {
        encrypt(
            &self.key,
            &serde_json::to_string(tokens).map_err(|_| unavailable())?,
        )
    }
    fn open(&self, value: &str) -> Result<Tokens, AppError> {
        serde_json::from_str(&decrypt(&self.key, value)?).map_err(|_| account_required())
    }

    async fn exchange(
        &self,
        subject: &str,
        fields: &[(&str, &str)],
        mut rotation: Option<&mut bool>,
    ) -> Result<Tokens, AppError> {
        let mut params = fields.to_vec();
        params.extend([
            ("client_id", self.client_id.as_ref()),
            ("resource", RESOURCE),
        ]);
        let res = self
            .http
            .post(format!("{}/oauth2/token", self.issuer))
            .form(&params)
            .send()
            .await
            .map_err(|error| {
                if let Some(reusable) = rotation.as_deref_mut() {
                    *reusable = error.is_connect();
                }
                unavailable()
            })?;
        if let Some(reusable) = rotation.as_deref_mut() {
            *reusable = res.status() == reqwest::StatusCode::TOO_MANY_REQUESTS;
        }
        let payload: Value = check_response(res)?
            .json()
            .await
            .map_err(|_| unavailable())?;
        let refresh = payload["refresh_token"]
            .as_str()
            .filter(|s| !s.is_empty())
            .ok_or_else(account_required)?;
        let tokens = match Tokens::deserialize(&payload) {
            Ok(tokens)
                if !tokens.access_token.is_empty()
                    && tokens.token_type.eq_ignore_ascii_case("bearer")
                    && (1..=86400).contains(&tokens.expires_in) =>
            {
                tokens
            }
            _ => {
                self.revoke(refresh).await;
                return Err(account_required());
            }
        };
        let verify = || async {
            let info = self
                .http
                .get(format!("{}/oauth2/userinfo", self.issuer))
                .bearer_auth(&tokens.access_token)
                .send()
                .await
                .map_err(|_| unavailable())?;
            let info = check_response(info)?
                .json::<Value>()
                .await
                .map_err(|_| unavailable())?;
            if info["sub"].as_str() != Some(subject) {
                return Err(account_required());
            }
            Ok(())
        };
        let mut verification = verify().await;
        if rotation.is_some() && matches!(verification, Err(AppError::BadGateway(_))) {
            tokio::time::sleep(std::time::Duration::from_millis(250)).await;
            verification = verify().await;
            if matches!(verification, Err(AppError::BadGateway(_))) {
                // Keep only the rotated refresh grant. Never expose the unverified
                // access token, including to older workers reading the same row.
                return Ok(Tokens {
                    expires_in: 0,
                    access_token: String::new(),
                    ..tokens
                });
            }
        }
        if let Err(error) = verification {
            self.revoke(&tokens.refresh_token).await;
            return Err(error);
        }
        Ok(tokens)
    }

    pub(super) async fn access(
        &self,
        db: &toasty::Db,
        owner: &Identity,
    ) -> Result<String, AppError> {
        // Dropping the caller detaches the JoinHandle. The rotation must survive
        // cancellation from before the claim commits until the new token is saved.
        // The actual Zeee request stays in the caller and is still cancellable.
        let client = self.clone();
        let mut db = db.clone();
        let owner = owner.clone();
        tokio::spawn(async move { client.access_or_rotate(&mut db, &owner).await })
            .await
            .map_err(|error| AppError::Internal(error.into()))?
    }

    async fn access_or_rotate(
        &self,
        db: &mut toasty::Db,
        owner: &Identity,
    ) -> Result<String, AppError> {
        let rev = owner.revision.as_deref().ok_or_else(account_required)?;
        // The token exchange and two UserInfo attempts can take 18.25s.
        // Wait through the database lease without polling faster over time.
        let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(20);
        let mut delay_ms = 100;
        loop {
            let mut tx = db.transaction().await?;
            let row = query(
                &mut tx,
                "SELECT json_build_object('value',credentials,
                 'fresh',expires_at>now()+interval '30 seconds',
                 'busy',refreshing_until>now())::text
                 FROM zeee_oauth_accounts WHERE identity_id=$1
                 AND revision=$2::text::uuid FOR UPDATE",
                &[&owner.id, rev],
            )
            .await?
            .pop()
            .ok_or_else(account_required)?;
            if row["busy"] == true {
                tx.commit().await?;
                if tokio::time::Instant::now() >= deadline {
                    return Err(unavailable());
                }
                tokio::time::sleep(std::time::Duration::from_millis(delay_ms)).await;
                delay_ms = (delay_ms * 2).min(500);
                continue;
            }
            let old = self.open(row["value"].as_str().ok_or_else(account_required)?)?;
            if row["fresh"] == true {
                tx.commit().await?;
                return Ok(old.access_token);
            }
            // Rotation has no grace period. Never replay a refresh after an ambiguous failure.
            toasty::sql::statement(
                "UPDATE zeee_oauth_accounts SET credentials=NULL,
                refreshing_until=now()+interval '20 seconds' WHERE identity_id=$1",
            )
            .bind(owner.id.as_str())
            .exec(&mut tx)
            .await?;
            tx.commit().await?;
            let mut reusable = false;
            let result = self
                .exchange(
                    &owner.sub,
                    &[
                        ("grant_type", "refresh_token"),
                        ("refresh_token", &old.refresh_token),
                    ],
                    Some(&mut reusable),
                )
                .await;
            let tokens = match result {
                Ok(tokens) => tokens,
                Err(error) => {
                    if !reusable {
                        tracing::warn!(
                            "Zeee token rotation failed; reconnect to avoid reusing a refresh token"
                        );
                    }
                    let restore = if reusable {
                        row["value"].as_str().ok_or_else(account_required)?
                    } else {
                        ""
                    };
                    let mut tx = db.transaction().await?;
                    let rows = query(
                        &mut tx,
                        "WITH locked AS MATERIALIZED (
                            SELECT identity_id, refreshing_until FROM zeee_oauth_accounts
                            WHERE identity_id=$1 AND revision=$2::text::uuid FOR UPDATE
                         )
                         UPDATE zeee_oauth_accounts SET refreshing_until=NULL,credentials=NULLIF($3,'')
                         WHERE identity_id=(SELECT identity_id FROM locked WHERE refreshing_until>clock_timestamp())
                         RETURNING 'true'::text",
                        &[&owner.id, rev, restore],
                    )
                    .await?;
                    tx.commit().await?;
                    // The grant changed or the lease expired before the token could be restored.
                    if reusable && rows.is_empty() {
                        self.revoke(&old.refresh_token).await;
                    }
                    return Err(if rows.is_empty() {
                        account_required()
                    } else {
                        error
                    });
                }
            };
            self.save_tokens(
                db,
                &owner.id,
                &tokens,
                // Check the wall clock after locking, including time spent waiting for the row.
                "WITH locked AS MATERIALIZED (
                    SELECT identity_id, refreshing_until FROM zeee_oauth_accounts
                    WHERE identity_id=$3 AND revision=$4::text::uuid FOR UPDATE
                 )
                 UPDATE zeee_oauth_accounts SET credentials=$1,
                 expires_at=now()+$2::text::int*interval '1 second',refreshing_until=NULL
                 WHERE identity_id=(SELECT identity_id FROM locked WHERE refreshing_until>clock_timestamp())
                 RETURNING 'true'::text",
                &[rev],
            )
            .await?;
            if tokens.expires_in == 0 {
                return Err(unavailable());
            }
            return Ok(tokens.access_token);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    #[ignore = "requires migrated PostgreSQL"]
    async fn failed_token_write_revokes_the_unsaved_grant() -> anyhow::Result<()> {
        use wiremock::{
            Mock, MockServer, ResponseTemplate,
            matchers::{body_string_contains, path},
        };
        let mut db = crate::db::init_db(&crate::config::Config::from_env().database_url).await?;
        let server = MockServer::start().await;
        Mock::given(path("/oauth2/revoke"))
            .and(body_string_contains("token=unsaved"))
            .respond_with(ResponseTemplate::new(200))
            .expect(1)
            .mount(&server)
            .await;
        let client = Client::new(server.uri(), server.uri(), "test".into(), [7; 32])?;
        let tokens = Tokens {
            access_token: "access".into(),
            refresh_token: "unsaved".into(),
            expires_in: 3600,
            token_type: "Bearer".into(),
        };
        let result = client
            .save_tokens(
                &mut db,
                "test",
                &tokens,
                "SELECT ($1::text || $2::text || $3::text)::uuid::text",
                &[],
            )
            .await;
        assert!(result.is_err());
        server.verify().await;
        Ok(())
    }
}
