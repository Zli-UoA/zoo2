pub(crate) fn record_slack_import_step(step: &str, status: &'static str, duration_secs: f64) {
    if let Ok(host) = crate::ports::host() {
        host.record_step(step, status, duration_secs);
    }
}
