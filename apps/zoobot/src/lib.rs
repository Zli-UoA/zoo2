//! zoo2 のワークスペース標準 App（zoobot）。Zoo へ WebSocket で接続する外部 App。
//!
//! リマインダー（`/remind`。[`reminders`]）を処理し、それ以外のイベントはログとメトリクスに記録して ACK する。
//! 構成と運用は `apps/zoobot/README.md` を参照。

pub mod config;
pub mod crypto;
pub mod health;
pub mod metrics;
pub mod reminders;
pub mod runtime;
pub mod schedule;
pub mod state;
pub mod store;
pub mod zoo_error;

pub use config::Config;
pub use runtime::{Running, start};
pub use state::State;
