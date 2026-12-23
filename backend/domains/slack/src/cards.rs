use serde::{Deserialize, Serialize};
/// 旧形式のカード（MessageCard）。旧形式の App API 入力の検証にだけ使う。
/// 保存は部品の木（`crate::components`）にする。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct MessageCard {
    pub title: String,
    #[serde(default)]
    pub description: String,
    #[serde(default)]
    pub url: String,
    #[serde(default)]
    pub source: String,
    #[serde(default)]
    pub context: String,
    #[serde(default)]
    pub author: String,
    #[serde(default)]
    pub badge: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub color: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub fields: Vec<CardField>,
}
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct CardField {
    pub title: String,
    pub value: String,
    #[serde(default)]
    pub short: bool,
    #[serde(default)]
    pub url: String,
    #[serde(default)]
    pub code: bool,
}

impl MessageCard {
    pub(crate) fn encode(&self) -> Option<String> {
        crate::ports::host()
            .ok()?
            .encode_legacy_card(serde_json::to_value(self).ok()?)
    }
}
pub(crate) fn normalize_color(value: &str) -> Option<String> {
    crate::ports::host().ok()?.normalize_color(value)
}
