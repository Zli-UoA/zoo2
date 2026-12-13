//! Prometheus のメトリクス（`/metrics`）。ラベルの値は有限の集合だけにする（イベント名は既知の一覧）。

use prometheus::{
    Encoder, Histogram, HistogramOpts, IntCounter, IntCounterVec, IntGauge, IntGaugeVec, Opts,
    Registry, TextEncoder,
};

use crate::state::State;

#[derive(Clone)]
pub struct Metrics {
    registry: Registry,
    pub state: IntGaugeVec,
    pub socket_connected: IntGauge,
    pub socket_connections: IntCounter,
    pub socket_disconnects: IntCounterVec,
    pub events: IntCounterVec,
    pub redeliveries: IntCounter,
    pub ack_delay: Histogram,
    pub last_ack: IntGauge,
    pub handlers_in_flight: IntGauge,
    pub credentials_valid: IntGauge,
    pub refresh_expires: IntGauge,
    pub credentials_unsaved: IntGauge,
    pub refreshes: IntCounterVec,
    pub credential_checks: IntCounterVec,
    pub reminder_commands: IntCounterVec,
    pub reminder_confirmed: IntCounter,
    pub reminder_fires: IntCounterVec,
    pub reminder_fire_delay: Histogram,
    pub reminder_deferred: IntCounter,
}

impl Default for Metrics {
    fn default() -> Self {
        Self::new()
    }
}

impl Metrics {
    pub fn new() -> Self {
        let registry = Registry::new();
        let register = |collector: Box<dyn prometheus::core::Collector>| {
            registry
                .register(collector)
                .expect("metric names are unique");
        };
        let build = IntGaugeVec::new(
            Opts::new("zoobot_build_info", "zoobot の版（値は常に 1）"),
            &["version"],
        )
        .unwrap();
        build.with_label_values(&[env!("CARGO_PKG_VERSION")]).set(1);
        register(Box::new(build));

        let state = IntGaugeVec::new(
            Opts::new(
                "zoobot_state",
                "いまの状態（該当する state だけ 1）。disabled・no_credentials・credentials_invalid・awaiting_approval・app_disabled・storage_error は人の対応が要る",
            ),
            &["state"],
        )
        .unwrap();
        register(Box::new(state.clone()));
        let socket_connected = IntGauge::new(
            "zoobot_socket_connected",
            "Zoo への WebSocket が接続中なら 1",
        )
        .unwrap();
        register(Box::new(socket_connected.clone()));
        let socket_connections =
            IntCounter::new("zoobot_socket_connections_total", "WebSocket の接続の回数").unwrap();
        register(Box::new(socket_connections.clone()));
        let socket_disconnects = IntCounterVec::new(
            Opts::new(
                "zoobot_socket_disconnects_total",
                "接続していた WebSocket が切れた回数（reason=error は通信の失敗・無応答、closed はサーバーや停止による切断）",
            ),
            &["reason"],
        )
        .unwrap();
        register(Box::new(socket_disconnects.clone()));
        let events = IntCounterVec::new(
            Opts::new(
                "zoobot_events_total",
                "受け取った配信（result=acked は ACK した、not_acked は処理に失敗して ACK しなかった、ack_dropped は処理したが ACK の前に切断した）",
            ),
            &["type", "result"],
        )
        .unwrap();
        register(Box::new(events.clone()));
        let redeliveries = IntCounter::new(
            "zoobot_event_redeliveries_total",
            "再送（attempt が 2 以上）の配信を ACK した回数",
        )
        .unwrap();
        register(Box::new(redeliveries.clone()));
        let ack_delay = Histogram::with_opts(
            HistogramOpts::new(
                "zoobot_event_ack_delay_seconds",
                "イベントの発生から ACK を送るまでの時間（配信の有効期限 24 時間まで）",
            )
            .buckets(vec![
                0.1, 0.25, 0.5, 1.0, 2.5, 5.0, 10.0, 30.0, 60.0, 300.0, 900.0, 3600.0, 21600.0,
                86400.0,
            ]),
        )
        .unwrap();
        register(Box::new(ack_delay.clone()));
        let last_ack = IntGauge::new(
            "zoobot_last_ack_timestamp_seconds",
            "最後に ACK を送った時刻（UNIX 秒。まだ無ければ 0）",
        )
        .unwrap();
        register(Box::new(last_ack.clone()));
        let handlers_in_flight =
            IntGauge::new("zoobot_event_handlers_in_flight", "処理中の配信の数").unwrap();
        register(Box::new(handlers_in_flight.clone()));
        let credentials_valid = IntGauge::new(
            "zoobot_credentials_valid",
            "最後の確認で Zoo が資格情報を受け付けたなら 1",
        )
        .unwrap();
        register(Box::new(credentials_valid.clone()));
        let refresh_expires = IntGauge::new(
            "zoobot_credential_refresh_expires_timestamp_seconds",
            "いまの更新トークンが切れる見込みの時刻（受け取ってから 30 日。UNIX 秒。資格情報が無ければ 0）",
        )
        .unwrap();
        register(Box::new(refresh_expires.clone()));
        let credentials_unsaved = IntGauge::new(
            "zoobot_credentials_unsaved",
            "Zoo で更新した資格情報を DB に保存できていないなら 1（メモリで使い続け、保存をやり直している）",
        )
        .unwrap();
        register(Box::new(credentials_unsaved.clone()));
        let refreshes = IntCounterVec::new(
            Opts::new(
                "zoobot_credential_refreshes_total",
                "資格情報の更新（result=refreshed は Zoo で交換、unsaved は交換したが DB に保存できなかった、adopted は別のプロセスの更新を DB から採用、rejected は Zoo が拒否、error はそのほかの失敗）",
            ),
            &["result"],
        )
        .unwrap();
        register(Box::new(refreshes.clone()));
        let credential_checks = IntCounterVec::new(
            Opts::new(
                "zoobot_credential_checks_total",
                "定期的な資格情報の確認（GET /auth）の結果",
            ),
            &["result"],
        )
        .unwrap();
        register(Box::new(credential_checks.clone()));
        let reminder_commands = IntCounterVec::new(
            Opts::new(
                "zoobot_reminder_commands_total",
                "/remind の実行（command は help・list・done・snooze・delete・tz・block・unblock・create_self・create_channel・create_user）",
            ),
            &["command"],
        )
        .unwrap();
        register(Box::new(reminder_commands.clone()));
        let reminder_confirmed = IntCounter::new(
            "zoobot_reminder_confirmed_total",
            "期限を確定して発火の記録を作った回数",
        )
        .unwrap();
        register(Box::new(reminder_confirmed.clone()));
        let reminder_fires = IntCounterVec::new(
            Opts::new(
                "zoobot_reminder_fires_total",
                "発火の投稿（result=posted は投稿した、retry は時間をおいて試し直す、failed はあきらめた、paused は App の再承認待ちで数えずに持ち越した、cancelled は投稿の前に止めた）",
            ),
            &["result"],
        )
        .unwrap();
        register(Box::new(reminder_fires.clone()));
        let reminder_fire_delay = Histogram::with_opts(
            HistogramOpts::new(
                "zoobot_reminder_fire_delay_seconds",
                "発火の予定の時刻から投稿できるまでの時間",
            )
            .buckets(vec![
                1.0, 5.0, 15.0, 30.0, 60.0, 300.0, 900.0, 3600.0, 21600.0, 86400.0,
            ]),
        )
        .unwrap();
        register(Box::new(reminder_fire_delay.clone()));
        let reminder_deferred = IntCounter::new(
            "zoobot_reminder_deferred_total",
            "App の再承認待ちで続けられなかった操作（ACK して、承認の後に操作した人へ Bot DM で知らせる）",
        )
        .unwrap();
        register(Box::new(reminder_deferred.clone()));

        Self {
            registry,
            state,
            socket_connected,
            socket_connections,
            socket_disconnects,
            events,
            redeliveries,
            ack_delay,
            last_ack,
            handlers_in_flight,
            credentials_valid,
            refresh_expires,
            credentials_unsaved,
            refreshes,
            credential_checks,
            reminder_commands,
            reminder_confirmed,
            reminder_fires,
            reminder_fire_delay,
            reminder_deferred,
        }
    }

    pub fn set_state(&self, current: State) {
        for state in State::ALL {
            self.state
                .with_label_values(&[state.as_str()])
                .set(i64::from(state == current));
        }
    }

    /// ラベルに使うイベント名。既知の一覧に無いものは `other` にまとめる（ラベルの数を抑える）。
    pub fn event_label(event_type: &str) -> &str {
        if zoo_app_sdk::EVENT_TYPES.contains(&event_type) {
            event_type
        } else {
            "other"
        }
    }

    pub fn render(&self) -> String {
        let mut buffer = Vec::new();
        TextEncoder::new()
            .encode(&self.registry.gather(), &mut buffer)
            .expect("text encoding of metrics does not fail");
        String::from_utf8(buffer).expect("metrics text is UTF-8")
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn renders_one_hot_state_and_bounded_event_labels() {
        let metrics = Metrics::new();
        metrics.set_state(State::Connected);
        metrics
            .events
            .with_label_values(&[Metrics::event_label("message.created"), "acked"])
            .inc();
        metrics
            .events
            .with_label_values(&[Metrics::event_label("made.up"), "acked"])
            .inc();
        let text = metrics.render();
        assert!(text.contains("zoobot_state{state=\"connected\"} 1"));
        assert!(text.contains("zoobot_state{state=\"reconnecting\"} 0"));
        assert!(text.contains("zoobot_events_total{result=\"acked\",type=\"message.created\"} 1"));
        assert!(text.contains("zoobot_events_total{result=\"acked\",type=\"other\"} 1"));
        assert!(text.contains("zoobot_build_info{version=\""));
    }
}
