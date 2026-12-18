pub fn account_shortcode_username(input: &str) -> Option<&str> {
    let name = input.trim().strip_prefix(":@")?.strip_suffix(':')?;
    ((1..=80).contains(&name.len())
        && name
            .bytes()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || b"._-".contains(&c)))
    .then_some(name)
}
pub mod app_bots;
pub mod assistant_sessions;
pub mod conversation_items;
pub mod conversation_settings;
pub mod import;
pub mod message_extensions;
mod message_maintenance;
pub mod reminders;
mod resource_rows;
pub mod user_profiles;
pub mod workspace_app_policy;
pub mod workspace_directory;
pub use message_maintenance::MessageMaintenance;
mod thread_membership;
pub use resource_rows::Error as ResourceError;
pub use thread_membership::join_mentioned_thread_members;
