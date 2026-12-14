//! zoobot の状態。`/healthz` とメトリクス（`zoobot_state`）に出す。

use serde::Serialize;
use std::sync::{Arc, PoisonError, RwLock};

use crate::metrics::Metrics;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum State {
    /// 接続の設定が無い（`ZOO_URL` などが未設定）。Zoo には接続しない。
    Disabled,
    /// DB を準備し、資格情報を確かめている。
    Starting,
    /// DB に資格情報が無く、bootstrap も無い。管理者がトークンを発行して Secret に入れる必要がある。
    NoCredentials,
    /// WebSocket で接続し、イベントを受けている。
    Connected,
    /// 切断され、接続し直している。
    Reconnecting,
    /// Zoo が資格情報を拒んだ（401。失効・使用済み・期限切れ。App の無効化と、scope を狭める再承認は資格情報を
    /// 失効させる）。新しい bootstrap が要る。
    CredentialsInvalid,
    /// Zoo が 403 で断った（承認待ち以外。scope が足りないなど）。管理者が直すまで、間隔を空けて確かめ直す。
    AppDisabled,
    /// App が再承認を待っている（403 `APP_PENDING_APPROVAL`）。資格情報は有効なので捨てず（`rejected_at` を
    /// 付けない）、管理者が承認するまで間隔を空けて確かめ直し、承認の後は同じ資格情報で接続し直す。
    AwaitingApproval,
    /// 保存先（zoobot の DB）に、待っても直らない問題がある（適用済みのマイグレーションの checksum の
    /// 不一致、`ZOOBOT_TOKEN_ENCRYPTION_KEY` の変更による資格情報の復号の失敗）。最大 60 秒の間隔で
    /// 試し直し続ける。
    StorageError,
    /// 停止中（SIGTERM を受けた）。
    Stopping,
}

impl State {
    pub const ALL: [State; 10] = [
        State::Disabled,
        State::Starting,
        State::NoCredentials,
        State::Connected,
        State::Reconnecting,
        State::CredentialsInvalid,
        State::AppDisabled,
        State::AwaitingApproval,
        State::StorageError,
        State::Stopping,
    ];

    pub fn as_str(self) -> &'static str {
        match self {
            State::Disabled => "disabled",
            State::Starting => "starting",
            State::NoCredentials => "no_credentials",
            State::Connected => "connected",
            State::Reconnecting => "reconnecting",
            State::CredentialsInvalid => "credentials_invalid",
            State::AppDisabled => "app_disabled",
            State::AwaitingApproval => "awaiting_approval",
            State::StorageError => "storage_error",
            State::Stopping => "stopping",
        }
    }
}

/// 状態の共有。更新のたびにメトリクスにも反映する。
#[derive(Clone)]
pub struct Status {
    state: Arc<RwLock<State>>,
    metrics: Metrics,
}

impl Status {
    pub fn new(metrics: Metrics, initial: State) -> Self {
        metrics.set_state(initial);
        Self {
            state: Arc::new(RwLock::new(initial)),
            metrics,
        }
    }

    pub fn get(&self) -> State {
        *self.state.read().unwrap_or_else(PoisonError::into_inner)
    }

    pub fn set(&self, next: State) {
        let mut state = self.state.write().unwrap_or_else(PoisonError::into_inner);
        if *state != next {
            tracing::info!(
                from = state.as_str(),
                to = next.as_str(),
                "zoobot state changed"
            );
            *state = next;
            self.metrics.set_state(next);
        }
    }

    pub fn metrics(&self) -> &Metrics {
        &self.metrics
    }
}
