//! Read-only Asterisk realtime projection.
use crate::{Error, rows::query};
use serde_json::Value;
use std::collections::HashMap;
async fn one(tx: &mut toasty::Transaction<'_>, sql: &str, params: &[&str]) -> Result<Value, Error> {
    Ok(query(tx, sql, params)
        .await?
        .into_iter()
        .next()
        .unwrap_or(Value::Null))
}

fn encoded(row: &[(&str, String)]) -> String {
    let mut url = reqwest::Url::parse("http://localhost/").unwrap();
    let mut form = url.query_pairs_mut();
    for (key, value) in row {
        form.append_pair(key, value);
    }
    drop(form);
    // res_config_curl uses ast_uri_http, which does not decode + as a space.
    url.query().unwrap_or("").replace('+', "%20")
}
// Realtime expands appdata into a 512-byte buffer. Expand contact lists only
// in the image's ZooDialContacts application, outside both dialplan buffers.
fn contact_dialplan(endpoint: &str, seconds: u8) -> (&'static str, String) {
    (
        "Gosub",
        format!("zoo-dial-contacts,s,1({endpoint},{seconds})"),
    )
}
fn endpoint_id(id: &str) -> Option<(&str, &str)> {
    let (kind, id) = id.split_once('-')?;
    if !matches!(kind, "line" | "home" | "phone" | "auth") || uuid::Uuid::parse_str(id).is_err() {
        return None;
    }
    Some((kind, id))
}
pub async fn lookup(
    db: &mut toasty::Db,
    table: &str,
    operation: &str,
    fields: HashMap<String, String>,
    encryption_key: Option<&str>,
) -> Result<String, Error> {
    if !matches!(table, "endpoints" | "auths" | "aors" | "extensions")
        || !matches!(operation, "single" | "multi" | "require")
    {
        return Err(Error::NotFound("Unknown PBX projection".into()));
    }
    if operation == "require" {
        return Ok("0".to_owned());
    }
    #[derive(serde::Deserialize)]
    struct Line {
        id: String,
        sip_domain: String,
        username: String,
        password_ciphertext: String,
    }

    let mut tx = db.transaction().await?;
    let result = if table == "extensions" {
        let context = fields.get("context").map(String::as_str).unwrap_or("");
        let (home, id) = if let Some(id) = context.strip_prefix("zoo-home-") {
            (true, id)
        } else {
            (false, context.strip_prefix("zoo-line-").unwrap_or(""))
        };
        if uuid::Uuid::parse_str(id).is_err() {
            return Ok(String::new());
        }
        let line=one(&mut tx,"SELECT json_build_object('id',l.id)::text FROM sip_lines l LEFT JOIN users u ON u.id=l.owner_user_id WHERE l.id=$1 AND (l.owner_user_id IS NULL OR (NOT u.is_deactivated AND NOT u.is_bot))", &[id]).await?;
        if line.is_null() {
            return Ok(String::new());
        }
        let exten = fields.get("exten").map(String::as_str).unwrap_or("");
        let priority = fields.get("priority").map(String::as_str).unwrap_or("1");
        let data = if home && exten == "s" {
            Some(contact_dialplan(&format!("line-{id}"), 60))
        } else if !home {
            let phone=one(&mut tx,"SELECT json_build_object('id',id)::text FROM sip_phones WHERE line_id=$1 AND extension=$2 LIMIT 1", &[id,exten]).await?;
            phone["id"]
                .as_str()
                .map(|id| contact_dialplan(&format!("phone-{id}"), 30))
                .or_else(|| {
                    let digits = exten.strip_prefix('+').unwrap_or(exten);
                    (!digits.is_empty()
                        && digits.len() <= 32
                        && digits.bytes().all(|b| b.is_ascii_digit()))
                    .then(|| {
                        (
                            "Dial",
                            format!("PJSIP/${{FILTER(0-9+,${{EXTEN}})}}@home-{id},60"),
                        )
                    })
                })
        } else {
            None
        };
        match (priority, data) {
            ("1", Some((app, data))) => encoded(&[
                ("context", context.into()),
                ("exten", exten.into()),
                ("priority", "1".into()),
                ("app", app.into()),
                ("appdata", data),
            ]),
            ("2", Some(_)) => encoded(&[
                ("context", context.into()),
                ("exten", exten.into()),
                ("priority", "2".into()),
                ("app", "Hangup".into()),
                ("appdata", String::new()),
            ]),
            _ => String::new(),
        }
    } else {
        let Some(id) = fields.get("id") else {
            return Ok(String::new());
        };
        let Some((kind, uuid)) = endpoint_id(id) else {
            return Ok(String::new());
        };
        let line = if kind == "phone" {
            one(&mut tx,"SELECT json_build_object('id',l.id,'sip_domain',l.sip_domain,'username',l.username,'password_ciphertext',l.password_ciphertext)::text FROM sip_phones p JOIN sip_lines l ON l.id=p.line_id LEFT JOIN users u ON u.id=l.owner_user_id WHERE p.id=$1 AND (l.owner_user_id IS NULL OR (NOT u.is_deactivated AND NOT u.is_bot))", &[uuid]).await?
        } else {
            one(&mut tx,"SELECT json_build_object('id',l.id,'sip_domain',l.sip_domain,'username',l.username,'password_ciphertext',l.password_ciphertext)::text FROM sip_lines l LEFT JOIN users u ON u.id=l.owner_user_id WHERE l.id=$1 AND (l.owner_user_id IS NULL OR (NOT u.is_deactivated AND NOT u.is_bot))", &[uuid]).await?
        };
        if line.is_null() {
            return Ok(String::new());
        }
        let line: Line = serde_json::from_value(line).map_err(|e| Error::Internal(e.into()))?;
        let line_id = &line.id;
        match table {
            "endpoints" if kind != "auth" => encoded(&[
                ("id", id.clone()),
                ("transport", "transport-tcp".into()),
                ("aors", id.clone()),
                ("auth", format!("auth-{line_id}")),
                (
                    "context",
                    if kind == "home" {
                        "zoo-home"
                    } else {
                        "zoo-call"
                    }
                    .into(),
                ),
                ("set_var", format!("ZOO_LINE_ID={line_id}")),
                ("disallow", "all".into()),
                ("allow", "ulaw,alaw".into()),
                ("direct_media", "no".into()),
                ("force_rport", "yes".into()),
                ("rewrite_contact", "yes".into()),
                ("rtp_symmetric", "yes".into()),
                ("identify_by", "username".into()),
            ]),
            "aors" if kind != "auth" => encoded(&[
                ("id", id.clone()),
                (
                    "max_contacts",
                    if kind == "line" { "128" } else { "1" }.into(),
                ),
                (
                    "remove_existing",
                    if kind == "line" { "no" } else { "yes" }.into(),
                ),
                ("qualify_frequency", "0".into()),
                ("default_expiration", "60".into()),
                ("maximum_expiration", "120".into()),
            ]),
            "auths" if kind == "auth" => {
                let password = super::sip::crypt(
                    &super::sip::key(encryption_key)?,
                    line_id,
                    &line.password_ciphertext,
                    true,
                )?;
                encoded(&[
                    ("id", id.clone()),
                    ("auth_type", "userpass".into()),
                    ("username", line.username),
                    ("realm", line.sip_domain),
                    ("password", password),
                ])
            }
            _ => String::new(),
        }
    };
    Ok(result)
}
#[test]
fn projection_bounds() {
    assert!(endpoint_id("line-550e8400-e29b-41d4-a716-446655440000").is_some());
    assert!(endpoint_id("line-../auths").is_none());
    assert_eq!(
        encoded(&[("password", "a&b=c\n alpha+beta".into())]),
        "password=a%26b%3Dc%0A%20alpha%2Bbeta"
    );
}
