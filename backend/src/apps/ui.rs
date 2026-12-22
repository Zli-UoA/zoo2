use crate::error::AppError;
use serde_json::Value;
pub fn validate_blocks(value: &Value) -> Result<(), AppError> {
    Ok(citadel_apps::ui::validate_blocks(
        value,
        |card: crate::cards::MessageCard| {
            card.encode()?;
            Ok(())
        },
    )?)
}
#[cfg(test)]
mod tests {
    #[test]
    fn validates_read_only_card_blocks() {
        let card = serde_json::json!([{"type":"card","card":{
            "title":"Deployment", "color":"#2da44e", "fields":[
                {"title":"Commit", "value":"abc1234", "short":true, "code":true,
                 "url":"https://github.com/Org/Repo/commit/abc1234"}
            ]
        }}]);
        assert!(super::validate_blocks(&card).is_ok());
        let mut unsafe_card = card.clone();
        unsafe_card[0]["card"]["fields"][0]["url"] = serde_json::json!("javascript:alert(1)");
        assert!(super::validate_blocks(&unsafe_card).is_err());
        let mut too_many = card;
        too_many[0]["card"]["fields"] =
            serde_json::json!(vec![serde_json::json!({"title":"x","value":"v"}); 11]);
        assert!(super::validate_blocks(&too_many).is_err());
    }
}
