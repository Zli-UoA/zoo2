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
    pub use citadel_core::import::*;
    pub fn queued_files() -> &'static str {
        if restricted() {
            "SELECT * FROM slack_private.queued_files($1,$2,$3)"
        } else {
            citadel_media::import_body("queued_files")
        }
    }
    pub fn pin_upload() -> &'static str {
        if restricted() {
            "SELECT * FROM slack_private.pin_upload($1,$2,$3,$4,$5,$6)"
        } else {
            static BODY: std::sync::OnceLock<String> = std::sync::OnceLock::new();
            BODY.get_or_init(|| {
                citadel_media::import_body("pin_upload").replace("false /* embedded */", "true")
            })
        }
    }
    pub fn attach() -> &'static str {
        if restricted() {
            "SELECT * FROM slack_private.attach($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)"
        } else {
            static BODY: std::sync::OnceLock<String> = std::sync::OnceLock::new();
            BODY.get_or_init(|| {
                citadel_media::import_body("attach").replace("false /* embedded */", "true")
            })
        }
    }
    pub fn move_files() -> &'static str {
        if restricted() {
            "SELECT * FROM slack_private.move_files($1,$2)"
        } else {
            citadel_media::import_body("move_files")
        }
    }
}

pub mod integrations;

#[cfg(test)]
#[path = "../domains/core/tests/support/fixtures.rs"]
mod core_fixtures;
#[cfg(test)]
#[path = "../domains/media/tests/support/fixtures.rs"]
mod media_fixtures;
