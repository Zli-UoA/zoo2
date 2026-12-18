//! Core fixtures shared with Slack's embedded integration tests.
#![cfg(test)]

#[path = "slack_accounts.rs"]
mod slack_accounts;
#[path = "slack_conversations.rs"]
mod slack_conversations;

pub(crate) use slack_accounts::*;
pub(crate) use slack_conversations::*;
