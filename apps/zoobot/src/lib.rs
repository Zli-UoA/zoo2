//! zoo2 のワークスペース標準 App（zoobot）。Zoo へ WebSocket で接続する外部 App。
//!
//! 骨組みの段階では、イベントをログとメトリクスに記録して ACK するだけ。コマンドなどの機能は後続の PR で足す。
//! 構成と運用は `apps/zoobot/README.md` を参照。

pub mod config;
pub mod crypto;
pub mod health;
pub mod metrics;
pub mod runtime;
pub mod schedule;
pub mod state;
pub mod store;

pub use config::Config;
pub use runtime::{Running, start};
pub use state::State;
