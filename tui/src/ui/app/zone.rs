//! タイムゾーンの自動設定と、相手の現地時刻（docs/user-status.md）。
//!
//! 自動のあいだは、起動・再開（本人のプロフィールを読んだとき、前面への復帰）と操作のときに
//! OS の IANA 名を読み直し、この端末で前回検出した値から変わったとき（初回と、アカウントに値が
//! ないときを含む）だけ `PATCH /api/users/me/profile` で送る。変わっていない端末の再開では、
//! 別の端末が後から設定した値を上書きしない。前回の検出値は設定のディレクトリに端末ごとに残す。
//! 手動にするのは Web・Android・iOS の設定（「アカウントとプロフィール」）で、TUI には設定の
//! 画面がない。手動のあいだは何も送らず、送ってもサーバーは手動の値を変えない。

use std::{
    collections::BTreeMap,
    path::PathBuf,
    time::{Duration, Instant},
};

use jiff::{Timestamp, tz::TimeZone};

use super::{App, AppEvent};
use crate::api::MyProfile;

/// 操作のたびに OS の設定を読み直す間隔の下限。
const CHECK_INTERVAL: Duration = Duration::from_secs(5);
/// 送れなかった（400 以外の失敗）ときに、次に送るまで待つ時間。
const RETRY_AFTER: Duration = Duration::from_secs(60);

/// 初回の自動設定で、全員に公開されることを伝える文。
pub(in crate::ui) fn applied_notice(zone: &str) -> String {
    format!(
        "タイムゾーンを {zone} に設定しました。タイムゾーンと現地時刻は zoo の全員に表示され、地域を推測できます。"
    )
}

/// 本人のタイムゾーンの設定。`name` が None なら未設定。
#[derive(Debug, Clone, PartialEq, Eq)]
pub(in crate::ui) struct OwnZone {
    pub(in crate::ui) name: Option<String>,
    pub(in crate::ui) automatic: bool,
}

impl OwnZone {
    /// 旧サーバーの応答（タイムゾーンがない）では None。
    fn from_profile(profile: &MyProfile) -> Option<Self> {
        Some(Self {
            name: profile.time_zone.clone(),
            automatic: profile.time_zone_automatic?,
        })
    }
}

/// 検出した値をどうするか（Web の `zoneAction` と同じ）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(in crate::ui) enum Action {
    Send,
    /// 送らずに、この端末の前回の検出値として覚える（アカウントの値と同じ）。
    Keep,
    Skip,
}

pub(in crate::ui) fn action(detected: &str, last: Option<&str>, zone: &OwnZone) -> Action {
    if !zone.automatic {
        return Action::Skip;
    }
    if zone.name.as_deref() == Some(detected) {
        return if last == Some(detected) {
            Action::Skip
        } else {
            Action::Keep
        };
    }
    if zone.name.is_none() || last != Some(detected) {
        Action::Send
    } else {
        Action::Skip
    }
}

/// OS の IANA のタイムゾーン（`TZ` か `/etc/localtime` など）。分からなければ None で、最後の
/// 有効な値を保つ。jiff は OS の値を 5 分覚えるため、読むたびに捨てて変更をすぐ拾う。
pub(in crate::ui) fn device_zone() -> Option<String> {
    jiff::tz::reset_system_time_zone_cache();
    TimeZone::try_system()
        .ok()?
        .iana_name()
        .filter(|name| !name.is_empty())
        .map(str::to_owned)
}

#[derive(Debug, Default)]
pub(in crate::ui) struct ZoneSync {
    /// 本人の設定。読むまで（と旧サーバーでは）None。
    pub(in crate::ui) zone: Option<OwnZone>,
    /// この端末で前回検出し、サーバーと合わせた値。
    last: Option<String>,
    /// 前回の検出値を残すファイル（アカウントごとの表）。テストでは None。
    path: Option<PathBuf>,
    in_flight: bool,
    /// 保存の応答で設定を受け取った回数と、取得中の本人のプロフィールを読み始めた時点の回数。
    /// タイムゾーンの保存では版が進まないので、読み始めた後の保存の値を古い取得で戻さない。
    saves: u64,
    read_saves: u64,
    checked_at: Option<Instant>,
    retry_at: Option<Instant>,
}

fn read_table(path: &PathBuf) -> BTreeMap<String, String> {
    std::fs::read(path)
        .ok()
        .and_then(|bytes| serde_json::from_slice(&bytes).ok())
        .unwrap_or_default()
}

impl App {
    /// 前回の検出値を設定のディレクトリから読む。
    pub fn restore_zone_store(&mut self, path: PathBuf) {
        self.own.zone.last = read_table(&path).remove(&self.me.id);
        self.own.zone.path = Some(path);
    }

    fn remember_detected(&mut self, detected: &str) {
        let sync = &mut self.own.zone;
        sync.last = Some(detected.to_owned());
        if let Some(path) = &sync.path {
            let mut table = read_table(path);
            table.insert(self.me.id.clone(), detected.to_owned());
            if let Some(dir) = path.parent() {
                let _ = std::fs::create_dir_all(dir);
            }
            if let Ok(json) = serde_json::to_vec(&table) {
                let _ = std::fs::write(path, json);
            }
        }
    }

    /// 本人のプロフィールの取得を始めるとき。
    pub(super) fn zone_read_started(&mut self) {
        self.own.zone.read_saves = self.own.zone.saves;
    }

    /// 本人のプロフィールの取得の応答。読み始めた後に保存していれば、その値を残す。
    pub(super) fn zone_read(&mut self, profile: &MyProfile) {
        let sync = &mut self.own.zone;
        if sync.read_saves == sync.saves
            && let Some(zone) = OwnZone::from_profile(profile)
        {
            sync.zone = Some(zone);
        }
        self.check_device_zone(true);
    }

    /// 保存の応答（ステータス・本人メニュー・タイムゾーン）。取得中の古い値より新しい。
    pub(super) fn zone_saved(&mut self, profile: &MyProfile) {
        if let Some(zone) = OwnZone::from_profile(profile) {
            self.own.zone.saves += 1;
            self.own.zone.zone = Some(zone);
        }
    }

    /// OS のタイムゾーンを読み直し、必要なら送る。`force` でなければ操作のたびの間引きをする。
    pub(super) fn check_device_zone(&mut self, force: bool) {
        if !self.own.network {
            return;
        }
        let now = Instant::now();
        let sync = &self.own.zone;
        if !force
            && sync
                .checked_at
                .is_some_and(|at| now.duration_since(at) < CHECK_INTERVAL)
        {
            return;
        }
        let Some(zone) = sync.zone.clone() else {
            return;
        };
        if !zone.automatic || sync.in_flight || sync.retry_at.is_some_and(|at| now < at) {
            return;
        }
        self.own.zone.checked_at = Some(now);
        let Some(detected) = device_zone() else {
            return;
        };
        match action(&detected, self.own.zone.last.as_deref(), &zone) {
            Action::Skip => {}
            Action::Keep => self.remember_detected(&detected),
            Action::Send => {
                self.own.zone.in_flight = true;
                let first = zone.name.is_none();
                let api = self.api.clone();
                let tx = self.app_tx.clone();
                tokio::spawn(async move {
                    // 応答が来ないまま in_flight が残ると、以後の検出を送れなくなる。
                    let save = api.update_time_zone(&detected, None);
                    let result = match tokio::time::timeout(super::status::SAVE_TIMEOUT, save).await
                    {
                        Ok(result) => result.map_err(|err| {
                            err.downcast_ref::<crate::http::ApiError>()
                                .is_some_and(|e| e.status == reqwest::StatusCode::BAD_REQUEST)
                        }),
                        Err(_) => Err(false),
                    };
                    let _ = tx.send(AppEvent::TimeZoneSaved {
                        detected,
                        first,
                        result,
                    });
                });
            }
        }
    }

    /// 検出値の保存の応答。`Err(true)` はサーバーが知らない名前（400）。
    pub(super) fn finish_time_zone(
        &mut self,
        detected: String,
        first: bool,
        result: Result<MyProfile, bool>,
    ) {
        self.own.zone.in_flight = false;
        match result {
            Ok(profile) => {
                self.zone_saved(&profile);
                self.remember_detected(&detected);
                if first && profile.time_zone.as_deref() == Some(detected.as_str()) {
                    self.notify(applied_notice(&detected));
                }
            }
            // 同じ値は、端末の設定が変わるまで送らない。
            Err(true) => self.remember_detected(&detected),
            Err(false) => self.own.zone.retry_at = Some(Instant::now() + RETRY_AFTER),
        }
    }
}

/// 相手の現地時刻。「14:05（Asia/Tokyo、UTC+09:00）」、閲覧者と日付が違えば日付も添える。端末の
/// tzdb で読めない名前は識別子だけを返す。
pub(in crate::ui) fn local_time_label(now: Timestamp, zone: &str, viewer: &TimeZone) -> String {
    let Ok(tz) = TimeZone::get(zone) else {
        return zone.to_owned();
    };
    let there = now.to_zoned(tz);
    let here = now.to_zoned(viewer.clone());
    let time = if there.date() == here.date() {
        there.strftime("%H:%M").to_string()
    } else {
        there.strftime("%-m月%-d日(%a) %H:%M").to_string()
    };
    let seconds = there.offset().seconds();
    let sign = if seconds < 0 { '-' } else { '+' };
    let minutes = seconds.unsigned_abs() / 60;
    format!(
        "{time}（{zone}、UTC{sign}{:02}:{:02}）",
        minutes / 60,
        minutes % 60
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    fn auto(name: Option<&str>) -> OwnZone {
        OwnZone {
            name: name.map(str::to_owned),
            automatic: true,
        }
    }

    #[test]
    fn a_device_sends_only_its_own_changes() {
        assert_eq!(action("Asia/Tokyo", None, &auto(None)), Action::Send);
        assert_eq!(
            action(
                "Europe/Paris",
                Some("Asia/Tokyo"),
                &auto(Some("Asia/Tokyo"))
            ),
            Action::Send
        );
        // Another device set a later value and this one did not move: keep theirs.
        assert_eq!(
            action(
                "Asia/Tokyo",
                Some("Asia/Tokyo"),
                &auto(Some("Europe/Paris"))
            ),
            Action::Skip
        );
        assert_eq!(
            action("Asia/Tokyo", None, &auto(Some("Asia/Tokyo"))),
            Action::Keep
        );
        let manual = OwnZone {
            name: Some("Asia/Tokyo".into()),
            automatic: false,
        };
        assert_eq!(
            action("Europe/Paris", Some("Asia/Tokyo"), &manual),
            Action::Skip
        );
    }

    fn at(iso: &str) -> Timestamp {
        iso.parse().unwrap()
    }

    #[test]
    fn local_time_follows_dst_the_date_line_and_quarter_hour_offsets() {
        let ny = TimeZone::get("America/New_York").unwrap();
        let label =
            |iso: &str, zone: &str, viewer: &TimeZone| local_time_label(at(iso), zone, viewer);
        // Daylight saving starts (02:00 EST -> 03:00 EDT) and ends (02:00 EDT -> 01:00 EST).
        assert_eq!(
            label("2026-03-08T06:59:00Z", "America/New_York", &ny),
            "01:59（America/New_York、UTC-05:00）"
        );
        assert_eq!(
            label("2026-03-08T07:00:00Z", "America/New_York", &ny),
            "03:00（America/New_York、UTC-04:00）"
        );
        assert_eq!(
            label("2026-11-01T06:00:00Z", "America/New_York", &ny),
            "01:00（America/New_York、UTC-05:00）"
        );
        // Across the date line the date is added.
        let pago = TimeZone::get("Pacific/Pago_Pago").unwrap();
        assert_eq!(
            label("2026-12-27T11:00:00Z", "Pacific/Kiritimati", &pago),
            "12月28日(Mon) 01:00（Pacific/Kiritimati、UTC+14:00）"
        );
        let utc = TimeZone::UTC;
        assert_eq!(
            label("2026-12-27T00:00:00Z", "Asia/Kathmandu", &utc),
            "05:45（Asia/Kathmandu、UTC+05:45）"
        );
        assert_eq!(
            label("2026-12-27T00:00:00Z", "Australia/Eucla", &utc),
            "08:45（Australia/Eucla、UTC+08:45）"
        );
        // Names this device cannot read show the identifier only.
        assert_eq!(
            label("2026-12-27T00:00:00Z", "Mars/Olympus_Mons", &utc),
            "Mars/Olympus_Mons"
        );
    }

    use crate::ui::app::AppEvent;
    use serde_json::json;
    use wiremock::{
        Mock, MockServer, ResponseTemplate,
        matchers::{method, path},
    };

    async fn next_event(events: &mut tokio::sync::mpsc::UnboundedReceiver<AppEvent>) -> AppEvent {
        tokio::time::timeout(std::time::Duration::from_secs(5), events.recv())
            .await
            .unwrap()
            .unwrap()
    }

    #[tokio::test]
    async fn the_first_zone_is_sent_once_and_says_that_everyone_sees_it() {
        // Without an OS time zone there is nothing to send (checked by the manual test below).
        let Some(device) = device_zone() else {
            return;
        };
        let server = MockServer::start().await;
        let (mut app, mut events) = crate::ui::app::tests::api_test_app(&server.uri());
        app.own.network = true;
        Mock::given(method("PATCH"))
            .and(path("/api/users/me/profile"))
            .respond_with(
                ResponseTemplate::new(200).set_body_json(
                    json!({"id":"u1","time_zone":device,"time_zone_automatic":true}),
                ),
            )
            .mount(&server)
            .await;
        let profile: MyProfile =
            serde_json::from_value(json!({"id":"u1","time_zone":null,"time_zone_automatic":true}))
                .unwrap();
        app.zone_read(&profile);
        let event = next_event(&mut events).await;
        assert!(matches!(event, AppEvent::TimeZoneSaved { .. }));
        app.on_app_event(event);
        assert_eq!(
            app.notice.as_ref().map(|(text, _)| text.clone()),
            Some(applied_notice(&device))
        );
        // Reading again (resume) or acting sends nothing more: the device did not move.
        let saved: MyProfile = serde_json::from_value(
            json!({"id":"u1","time_zone":device,"time_zone_automatic":true}),
        )
        .unwrap();
        app.zone_read(&saved);
        app.check_device_zone(true);
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        let sent: Vec<_> = server
            .received_requests()
            .await
            .unwrap()
            .into_iter()
            .filter(|r| r.method.as_str() == "PATCH")
            .map(|r| r.body_json::<serde_json::Value>().unwrap())
            .collect();
        assert_eq!(sent, vec![json!({"time_zone": device})]);
    }

    #[tokio::test]
    async fn a_manual_zone_is_left_alone_and_a_late_read_does_not_undo_a_save() {
        let server = MockServer::start().await;
        let (mut app, _events) = crate::ui::app::tests::api_test_app(&server.uri());
        app.own.network = true;
        let manual: MyProfile = serde_json::from_value(
            json!({"id":"u1","time_zone":"Mars/Unknown","time_zone_automatic":false}),
        )
        .unwrap();
        app.zone_read(&manual);
        app.check_device_zone(true);
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        assert!(
            server
                .received_requests()
                .await
                .unwrap()
                .iter()
                .all(|r| r.method.as_str() != "PATCH")
        );
        // A read started before a save answered keeps the saved setting.
        app.zone_read_started();
        let saved: MyProfile = serde_json::from_value(
            json!({"id":"u1","time_zone":"Asia/Tokyo","time_zone_automatic":false}),
        )
        .unwrap();
        app.zone_saved(&saved);
        app.zone_read(&manual);
        assert_eq!(
            app.own.zone.zone.as_ref().and_then(|z| z.name.as_deref()),
            Some("Asia/Tokyo")
        );
    }
}
