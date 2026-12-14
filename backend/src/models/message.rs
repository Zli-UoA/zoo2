use serde::{Deserialize, Serialize};
use toasty::Model;

#[derive(Debug, Clone, Model, Serialize, Deserialize)]
#[table = "messages"]
pub struct Message {
    #[key]
    pub id: String,
    pub user_id: String,
    pub channel_id: String,
    pub content: String,
    pub card: Option<String>,
    /// メッセージ部品（Discord Components V2 形式の JSON）。信頼できる経路（Webhook、Slack の取り込み、App API）だけが書く。
    pub components: Option<String>,
    #[serde(default)]
    pub apub: bool,
    pub apub_visibility: Option<String>,
    pub created_at: jiff::civil::DateTime,
    pub updated_at: Option<jiff::civil::DateTime>,
    pub deleted_at: Option<jiff::civil::DateTime>,
    pub parent_id: Option<String>,
    pub mcp_app_name: Option<String>,
}
