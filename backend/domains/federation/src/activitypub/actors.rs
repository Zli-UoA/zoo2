use super::*;

pub async fn local_user(state: &Context, id: &str) -> Result<Value, AppError> {
    let mut db = state.db.clone();
    let mut tx = db.transaction().await?;
    local_user_in(&mut tx, id).await
}

pub async fn local_user_in(tx: &mut toasty::Transaction<'_>, id: &str) -> Result<Value, AppError> {
    one(tx,"SELECT json_build_object('id',u.id,'user_name',u.user_name,'display_name',COALESCE(p.display_name,u.display_name),'summary',COALESCE(p.summary,''),'avatar_url',u.avatar_url)::text FROM users u LEFT JOIN apub_profiles p ON p.user_id=u.id WHERE u.id=$1 AND NOT u.is_bot",&[id]).await
}

pub async fn add_name_emojis(
    tx: &mut toasty::Transaction<'_>,
    account: &mut Value,
    include_summary: bool,
) -> Result<(), AppError> {
    let name = string(account, "display_name")?;
    let text = if include_summary {
        format!("{name}\n{}", string(account, "summary")?)
    } else {
        name.to_owned()
    };
    let emojis = emoji::workspace_name_emojis(tx, &text).await?;
    account["emojis"] = json!(emojis);
    Ok(())
}

pub fn actor_value(user: &Value, key: &Value, actor: &str) -> Value {
    let profile_url = actor
        .rsplit_once("/api/activitypub/users/")
        .map(|(base, id)| public_profile::page_url(base, id))
        .unwrap_or_else(|| actor.to_owned());
    let mut value = json!({"@context":[CONTEXT,"https://w3id.org/security/v1",{"manuallyApprovesFollowers":"as:manuallyApprovesFollowers"}],"type":"Person","id":actor,"url":profile_url,"preferredUsername":user["user_name"],"name":user["display_name"],"summary":html_escape::encode_safe(user["summary"].as_str().unwrap_or("")).replace('\n', "<br>"),"inbox":format!("{actor}/inbox"),"outbox":format!("{actor}/outbox"),"followers":format!("{actor}/followers"),"following":format!("{actor}/following"),"manuallyApprovesFollowers":true,"publicKey":{"id":format!("{actor}#main-key"),"owner":actor,"publicKeyPem":key["public_key"]}});
    if let Some(emojis) = user["emojis"]
        .as_array()
        .filter(|emojis| !emojis.is_empty())
    {
        value["@context"]
            .as_array_mut()
            .unwrap()
            .push(json!({"Emoji":"http://joinmastodon.org/ns#Emoji"}));
        value["tag"] = json!(emojis.iter().map(emoji::as_tag).collect::<Vec<_>>());
    }
    value["icon"] = match user["avatar_url"].as_str().filter(|url| !url.is_empty()) {
        Some(url) => json!({"type":"Image","url":url}),
        None => Value::Null,
    };
    value
}
