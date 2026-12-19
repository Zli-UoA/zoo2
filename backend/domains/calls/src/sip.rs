//! SIP line settings and connection credentials.
pub fn key(value: Option<&str>) -> Result<[u8; 32], Error> {
    parse_key(value)
        .map_err(|_| Error::ServiceUnavailable("SIP configuration is invalid".into()))?
        .ok_or_else(|| Error::ServiceUnavailable("SIP is not enabled".into()))
}
use crate::{Error, rows::query};
use aes_gcm::{
    Aes256Gcm, Nonce,
    aead::{Aead, KeyInit, Payload},
};
use base64::{Engine, engine::general_purpose::STANDARD};
use serde::Deserialize;
use serde_json::{Value, json};

async fn one(tx: &mut toasty::Transaction<'_>, sql: &str, params: &[&str]) -> Result<Value, Error> {
    Ok(query(tx, sql, params)
        .await?
        .into_iter()
        .next()
        .unwrap_or(Value::Null))
}
pub fn parse_key(value: Option<&str>) -> Result<Option<[u8; 32]>, String> {
    value
        .map(|v| {
            STANDARD
                .decode(v)
                .ok()
                .and_then(|v| v.try_into().ok())
                .ok_or_else(|| "SIP_ENCRYPTION_KEY must be base64-encoded 32 bytes".to_owned())
        })
        .transpose()
}
pub(crate) fn crypt(key: &[u8; 32], id: &str, value: &str, decrypt: bool) -> Result<String, Error> {
    let invalid = || Error::Internal(anyhow::anyhow!("SIP credential encryption failed"));
    let cipher = Aes256Gcm::new_from_slice(key).map_err(|_| invalid())?;
    if decrypt {
        let data = STANDARD.decode(value).map_err(|_| invalid())?;
        if data.len() < 28 {
            return Err(invalid());
        }
        let plain = cipher
            .decrypt(
                Nonce::from_slice(&data[..12]),
                Payload {
                    msg: &data[12..],
                    aad: id.as_bytes(),
                },
            )
            .map_err(|_| invalid())?;
        String::from_utf8(plain).map_err(|_| invalid())
    } else {
        use aes_gcm::aead::{AeadCore, OsRng};
        let nonce = Aes256Gcm::generate_nonce(&mut OsRng);
        let encrypted = cipher
            .encrypt(
                &nonce,
                Payload {
                    msg: value.as_bytes(),
                    aad: id.as_bytes(),
                },
            )
            .map_err(|_| invalid())?;
        let mut data = nonce.to_vec();
        data.extend(encrypted);
        Ok(STANDARD.encode(data))
    }
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Phone {
    #[serde(default)]
    id: Option<String>,
    name: String,
    extension: String,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct LineInput {
    name: String,
    shared: bool,
    #[serde(default = "legacy_path")]
    websocket_path: String,
    sip_domain: String,
    username: String,
    /// A missing or empty password keeps the existing password when editing. Never returned in a directory.
    password: Option<String>,
    #[serde(default)]
    phone_number: String,
    #[serde(default)]
    member_ids: Vec<String>,
    #[serde(default)]
    phones: Vec<Phone>,
}
fn legacy_path() -> String {
    "/sip/ws".into()
}
fn safe_token(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= 128
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b))
}
fn number(s: &str) -> bool {
    !s.is_empty()
        && s.strip_prefix('+').unwrap_or(s).len() <= 32
        && s.strip_prefix('+')
            .unwrap_or(s)
            .bytes()
            .all(|b| b.is_ascii_digit())
        && s != "+"
}
impl LineInput {
    pub fn validate(&self) -> Result<(), Error> {
        let path = &self.websocket_path;
        if self.name.trim().is_empty()
            || self.name.chars().count() > 100
            || !path.starts_with("/sip/")
            || path.len() > 200
            || path.contains("..")
            || !path
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"/_.-".contains(&b))
            || !safe_token(&self.sip_domain)
            || !safe_token(&self.username)
            || (!self.phone_number.is_empty() && !number(&self.phone_number))
            || self.password.as_ref().is_some_and(|p| p.len() > 1024)
            || self.member_ids.len() > 100
            || self.phones.len() > 100
            || self.phones.iter().any(|p| {
                p.name.trim().is_empty() || p.name.chars().count() > 100 || !number(&p.extension)
            })
            || (!self.shared && !self.member_ids.is_empty())
        {
            return Err(Error::BadRequest("Invalid SIP line settings".into()));
        }
        Ok(())
    }
}
pub async fn active(tx: &mut toasty::Transaction<'_>, user_id: &str) -> Result<(), Error> {
    let row=one(tx,"SELECT json_build_object('valid',EXISTS(SELECT 1 FROM users WHERE id=$1 AND NOT is_bot AND NOT is_deactivated))::text", &[user_id]).await?;
    if row["valid"] != true {
        return Err(Error::Forbidden("Active user required".into()));
    }
    Ok(())
}
fn manageable(row: &Value, user_id: &str, is_admin: bool) -> bool {
    row["owner_user_id"] == user_id || (row["owner_user_id"].is_null() && is_admin)
}
async fn locked(tx: &mut toasty::Transaction<'_>, id: &str) -> Result<Value, Error> {
    let row=one(tx,"SELECT json_build_object('id',id,'owner_user_id',owner_user_id,'password_ciphertext',password_ciphertext)::text FROM sip_lines WHERE id=$1 FOR UPDATE",&[id]).await?;
    if row.is_null() {
        return Err(Error::NotFound("SIP line not found".into()));
    }
    Ok(row)
}

pub async fn list(
    tx: &mut toasty::Transaction<'_>,
    user_id: &str,
    is_admin: bool,
) -> Result<Value, Error> {
    let lines=query(&mut *tx,"SELECT json_build_object('id',l.id,'name',l.name,'owner_user_id',l.owner_user_id,'shared',l.owner_user_id IS NULL,'websocket_path',l.websocket_path,'sip_domain',l.sip_domain,'username',l.username,'phone_number',l.phone_number,'can_manage',(l.owner_user_id=$1 OR (l.owner_user_id IS NULL AND $2='true')) IS TRUE,'can_connect',(l.owner_user_id=$1 OR EXISTS(SELECT 1 FROM sip_line_members m WHERE m.line_id=l.id AND m.user_id=$1)) IS TRUE,'member_ids',CASE WHEN l.owner_user_id IS NULL AND $2='true' THEN COALESCE((SELECT json_agg(user_id ORDER BY user_id) FROM (SELECT user_id FROM sip_line_members WHERE line_id=l.id ORDER BY user_id LIMIT 100) m),'[]'::json) ELSE '[]'::json END,'phones',COALESCE((SELECT json_agg(json_build_object('id',p.id,'name',p.name,'extension',p.extension) ORDER BY p.name) FROM (SELECT id,name,extension FROM sip_phones WHERE line_id=l.id ORDER BY extension LIMIT 100) p),'[]'::json))::text FROM sip_lines l WHERE l.id IN (SELECT id FROM sip_lines WHERE owner_user_id=$1 UNION SELECT line_id FROM sip_line_members WHERE user_id=$1 UNION SELECT id FROM sip_lines WHERE owner_user_id IS NULL AND $2='true') ORDER BY l.name,l.id",&[user_id,if is_admin{"true"}else{"false"}]).await?;
    Ok(json!({"enabled":true,"lines":lines}))
}

pub async fn save(
    tx: &mut toasty::Transaction<'_>,
    user_id: &str,
    is_admin: bool,
    existing: Option<String>,
    body: LineInput,
    encryption_key: &[u8; 32],
) -> Result<Value, Error> {
    let id = existing
        .clone()
        .unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
    // Use the same user → line → session lock order as gateway reservations.
    toasty::sql::statement("SELECT id FROM users WHERE id=$1 FOR NO KEY UPDATE")
        .bind(user_id)
        .exec(&mut *tx)
        .await?;
    let old = if existing.is_some() {
        let row = locked(&mut *tx, &id).await?;
        if !manageable(&row, user_id, is_admin) {
            return Err(Error::NotFound("SIP line not found".into()));
        }
        if row["owner_user_id"].is_null() != body.shared {
            return Err(Error::BadRequest(
                "SIP line ownership cannot be changed".into(),
            ));
        }
        Some(row)
    } else {
        None
    };
    if body.shared && !is_admin {
        return Err(Error::Forbidden(
            "Administrator required for shared lines".into(),
        ));
    }
    let password = match body.password.as_deref().filter(|s| !s.is_empty()) {
        Some(p) => crypt(encryption_key, &id, p, false)?,
        None => old
            .as_ref()
            .and_then(|o| o["password_ciphertext"].as_str())
            .ok_or_else(|| Error::BadRequest("SIP password required".into()))?
            .to_owned(),
    };
    for member in &body.member_ids {
        let valid=one(&mut *tx,"SELECT json_build_object('valid',EXISTS(SELECT 1 FROM users WHERE id=$1 AND NOT is_bot AND NOT is_deactivated))::text",&[member]).await?;
        if valid["valid"] != true {
            return Err(Error::BadRequest("SIP member is unavailable".into()));
        }
    }
    if old.is_none() {
        let count = one(
            &mut *tx,
            "SELECT json_build_object('count',count(*))::text FROM sip_lines WHERE created_by=$1",
            &[user_id],
        )
        .await?;
        if count["count"].as_i64().unwrap_or(0) >= 50 {
            return Err(Error::BadRequest("SIP line limit reached".into()));
        }
        toasty::sql::statement("INSERT INTO sip_lines(id,name,owner_user_id,websocket_path,sip_domain,username,password_ciphertext,phone_number,created_by) VALUES($1,$2,CASE WHEN $3 THEN NULL ELSE $4 END,$5,$6,$7,$8,$9,$4)")
 .bind(id.clone()).bind(body.name.trim()).bind(body.shared).bind(user_id).bind(body.websocket_path.clone()).bind(body.sip_domain.clone()).bind(body.username.clone()).bind(password).bind(body.phone_number.clone()).exec(&mut *tx).await?;
    } else {
        toasty::sql::statement("UPDATE sip_lines SET name=$2,websocket_path=$3,sip_domain=$4,username=$5,password_ciphertext=$6,phone_number=$7,updated_at=now() WHERE id=$1")
 .bind(id.clone()).bind(body.name.trim()).bind(body.websocket_path).bind(body.sip_domain).bind(body.username).bind(password).bind(body.phone_number).exec(&mut *tx).await?;
    }
    toasty::sql::statement("DELETE FROM sip_line_members WHERE line_id=$1")
        .bind(id.clone())
        .exec(&mut *tx)
        .await?;
    for member in &body.member_ids {
        toasty::sql::statement(
            "INSERT INTO sip_line_members(line_id,user_id) VALUES($1,$2) ON CONFLICT DO NOTHING",
        )
        .bind(id.clone())
        .bind(member.clone())
        .exec(&mut *tx)
        .await?;
    }
    let existing_phones = query(
        &mut *tx,
        "SELECT to_json(id)::text FROM sip_phones WHERE line_id=$1",
        &[&id],
    )
    .await?;
    let existing_ids: std::collections::HashSet<&str> =
        existing_phones.iter().filter_map(Value::as_str).collect();
    let mut phone_ids = std::collections::HashSet::new();
    for phone in &body.phones {
        if let Some(phone_id) = &phone.id {
            if !phone_ids.insert(phone_id.clone()) || !existing_ids.contains(phone_id.as_str()) {
                return Err(Error::BadRequest("Invalid or duplicate phone ID".into()));
            }
        }
    }
    toasty::sql::statement("DELETE FROM sip_phones WHERE line_id=$1")
        .bind(id.clone())
        .exec(&mut *tx)
        .await?;
    for p in body.phones {
        toasty::sql::statement(
            "INSERT INTO sip_phones(id,line_id,name,extension) VALUES($1,$2,$3,$4)",
        )
        .bind(p.id.unwrap_or_else(|| uuid::Uuid::new_v4().to_string()))
        .bind(id.clone())
        .bind(p.name.trim())
        .bind(p.extension)
        .exec(&mut *tx)
        .await?;
    }
    Ok(json!({"data":{"id":id},"txid":null}))
}

pub async fn remove(
    tx: &mut toasty::Transaction<'_>,
    user_id: &str,
    is_admin: bool,
    id: String,
) -> Result<Value, Error> {
    let row = locked(&mut *tx, &id).await?;
    if !manageable(&row, user_id, is_admin) {
        return Err(Error::NotFound("SIP line not found".into()));
    }
    toasty::sql::statement("DELETE FROM sip_lines WHERE id=$1")
        .bind(id)
        .exec(&mut *tx)
        .await?;
    Ok(json!({"data":{},"txid":null}))
}

pub struct ConnectionSettings {
    pub(crate) line: Value,
    pub(crate) password: String,
    pub(crate) ice: Value,
}

pub async fn connection_settings(
    tx: &mut toasty::Transaction<'_>,
    user_id: &str,
    id: &str,
    encryption_key: &[u8; 32],
    ice_config: &str,
    relay_only: bool,
) -> Result<ConnectionSettings, Error> {
    let row=one(&mut *tx,"SELECT json_build_object('id',id,'websocket_path',websocket_path,'sip_domain',sip_domain,'username',username,'password_ciphertext',password_ciphertext,'revision',updated_at::text)::text FROM sip_lines l WHERE id=$1 AND (owner_user_id=$2 OR (owner_user_id IS NULL AND EXISTS(SELECT 1 FROM sip_line_members WHERE line_id=l.id AND user_id=$2))) FOR SHARE OF l",&[id,user_id]).await?;
    if row.is_null() {
        return Err(Error::NotFound("SIP line not found".into()));
    }
    let password = crypt(
        encryption_key,
        id,
        row["password_ciphertext"].as_str().unwrap_or_default(),
        true,
    )?;
    // Existing ICE configuration is private and sent only on explicit connection.
    let ice: Value = serde_json::from_str(ice_config)
        .map_err(|_| Error::ServiceUnavailable("Invalid ICE configuration".into()))?;
    let has_turn = ice.as_array().is_some_and(|servers| {
        servers.iter().any(|server| {
            let is_turn = |url: &str| {
                let url = url.trim().to_ascii_lowercase();
                url.starts_with("turn:") || url.starts_with("turns:")
            };
            server["urls"].as_str().is_some_and(is_turn)
                || server["urls"]
                    .as_array()
                    .is_some_and(|urls| urls.iter().any(|u| u.as_str().is_some_and(is_turn)))
        })
    });
    if !ice.is_array() || (relay_only && !has_turn) {
        return Err(Error::ServiceUnavailable(
            "SIP requires a TURN media relay".into(),
        ));
    }
    Ok(ConnectionSettings {
        line: row,
        password,
        ice,
    })
}

pub async fn authorize(
    tx: &mut toasty::Transaction<'_>,
    user_id: &str,
    id: &str,
) -> Result<Value, Error> {
    let row = one(&mut *tx, "SELECT json_build_object('revision',updated_at::text)::text FROM sip_lines l WHERE id=$1 AND (owner_user_id=$2 OR (owner_user_id IS NULL AND EXISTS(SELECT 1 FROM sip_line_members WHERE line_id=l.id AND user_id=$2)))", &[id,user_id]).await?;
    Ok(json!({"data":row,"txid":null}))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn credentials_are_randomized_and_bound_to_line() {
        let k = [7; 32];
        let c = crypt(&k, "a", "test-password", false).unwrap();
        assert_eq!(crypt(&k, "a", &c, true).unwrap(), "test-password");
        assert_ne!(c, crypt(&k, "a", "test-password", false).unwrap());
        assert!(crypt(&k, "b", &c, true).is_err());
        assert!(crypt(&[8; 32], "a", &c, true).is_err());
        assert!(crypt(&k, "a", "short", true).is_err());
    }
    #[test]
    fn key_validation() {
        assert!(parse_key(None).unwrap().is_none());
        assert!(parse_key(Some("secret")).is_err());
        assert_eq!(
            parse_key(Some(&STANDARD.encode([1; 32]))).unwrap(),
            Some([1; 32])
        );
    }
    #[test]
    fn administrator_cannot_manage_private_line() {
        assert!(!manageable(&json!({"owner_user_id":"alice"}), "bob", true));
        assert!(manageable(&json!({"owner_user_id":null}), "bob", true));
        assert!(!manageable(&json!({"owner_user_id":null}), "bob", false));
    }
    #[test]
    fn rejects_cross_origin_and_sip_injection() {
        let mut b:LineInput=serde_json::from_value(json!({"name":"Home","shared":false,"websocket_path":"/sip/ws","sip_domain":"pbx.example","username":"alice","password":"dummy"})).unwrap();
        assert!(b.validate().is_ok());
        for p in [
            "//evil/sip/ws",
            "https://evil/ws",
            "/sip/../api/users",
            "/sip/ws?x=y",
        ] {
            b.websocket_path = p.into();
            assert!(b.validate().is_err());
        }
        b.websocket_path = "/sip/ws".into();
        b.username = "alice@evil".into();
        assert!(b.validate().is_err());
        assert!(!number("+"));
        assert!(!number("123;foo"));
    }
}
