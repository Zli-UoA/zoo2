pub mod activitypub;
pub mod apns;
pub mod apps;
pub mod auth;
pub mod call_invites;
pub mod call_sfu;
pub mod call_turn;
pub mod cards;
pub mod components;
pub mod config;
pub mod db;
pub mod display_refresh;
pub mod error;
pub mod metrics;
pub mod models;
pub mod notifications;
pub mod phone_gateway;
pub mod push;
pub mod routes;
pub mod slack;
pub mod state;
pub mod storage;
pub mod telemetry;
pub mod translate;
pub mod validation;

pub mod emoji_accounts;
pub mod emoji_service;
pub mod emoji_shortcodes;
pub mod roles;

#[test]
fn domain_dependencies_and_write_ownership() {
    let status = std::process::Command::new("python3")
        .current_dir(env!("CARGO_MANIFEST_DIR"))
        .args(["-B", "test_check_domains.py"])
        .status()
        .expect("python3 is required for domain ownership checks");
    assert!(status.success(), "domain ownership check failed");
}
mod core_import {
    pub use citadel_core::import::{
        Revision, add_name, advance_version, apply_message, archive_channels, batch,
        create_channel, edit_message, fill_edited, fill_forwards, finish_zip, forwards,
        join_archived, join_creator, join_member, lookup_message, lookup_page, mark_channel,
        merge_reactions, move_batch, move_messages, move_owner, move_posts, move_reactions,
        move_reads, move_replies, pin_encryption, pin_mentions, pin_message, pin_moves, pin_owners,
        pin_sync, pin_user, pin_users, pin_zip, placeholder, profile, react, read_sync, read_zip,
        recheck_candidates, remove_history, remove_message, remove_name, restore_replies,
        restricted, rewrite_mentions, saved_message, set_owner, transfer_members, unreact,
    };
    pub fn queued_files() -> &'static str {
        citadel_media::queued_files(restricted())
    }
    pub fn pin_upload() -> &'static str {
        citadel_media::pin_upload(restricted())
    }
    pub fn attach() -> &'static str {
        citadel_media::attach(restricted())
    }
    pub fn move_files() -> &'static str {
        citadel_media::move_files(restricted())
    }
}

pub mod integrations;

#[cfg(test)]
#[path = "../domains/core/tests/support/fixtures.rs"]
mod core_fixtures;
#[cfg(test)]
#[path = "../domains/media/tests/support/fixtures.rs"]
mod media_fixtures;
