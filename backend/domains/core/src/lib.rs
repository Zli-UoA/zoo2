pub fn account_shortcode_username(input: &str) -> Option<&str> {
    let name = input.trim().strip_prefix(":@")?.strip_suffix(':')?;
    ((1..=80).contains(&name.len())
        && name
            .bytes()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || b"._-".contains(&c)))
    .then_some(name)
}
pub mod import;

mod message_maintenance;
pub use message_maintenance::MessageMaintenance;
mod thread_membership;
pub use thread_membership::join_mentioned_thread_members;
