//! タイムゾーンの自動設定と、相手の現地時刻（docs/user-status.md）。
//!
//! 自動のあいだは、起動・再開（本人のプロフィールを読んだとき、前面への復帰）と操作のときに
//! OS の IANA 名を読み直し、この端末で前回検出した値から変わったとき（初回を含む）だけ `PATCH /api/users/me/profile` で送る。変わっていない端末の再開では、
//! 別の端末が後から設定した値を上書きしない。前回の検出値は設定のディレクトリに端末ごとに残す。
//! 手動にするのは Web・Android・iOS の設定（「アカウントとプロフィール」）で、TUI には設定の
//! 画面がない。手動のあいだは何も送らず、送ってもサーバーは手動の値を変えない。

use std::{
    path::{Path, PathBuf},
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
    // 前回の検出値と同じなら送らない。アカウントに値がなくても、400 で断られた値を繰り返さない
    // （値のないアカウントで前回の検出値が残るのは、断られたときだけ）。
    if last == Some(detected) {
        return Action::Skip;
    }
    // この端末で初めての検出がアカウントの値と同じなら、送らずに覚える。前回の検出値から変わった
    // なら、表示中の値と同じでも送る（タイムゾーンだけの保存は版を進めないので、表示中の値の後に
    // 別の端末が保存したかもしれない。同じ値ならサーバーは書かない）。
    if last.is_none() && zone.name.as_deref() == Some(detected) {
        Action::Keep
    } else {
        Action::Send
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
    /// 前回の検出値を残すファイル（接続先と利用者の組ごとに1つ。`record_file`）。テストでは None。
    path: Option<PathBuf>,
    in_flight: bool,
    /// 保存の応答で設定を受け取った回数と、取得中の本人のプロフィールを読み始めた時点の回数。
    /// タイムゾーンの保存では版が進まないので、読み始めた後の保存の値を古い取得で戻さない。
    saves: u64,
    read_saves: u64,
    checked_at: Option<Instant>,
    retry_at: Option<Instant>,
    /// 応答を待っている、ほかの本人のプロフィールの保存（ステータス・本人メニュー）の数。
    others: u32,
    /// テストで OS の代わりに使う検出値。
    #[cfg(test)]
    pub(in crate::ui) fixed: Option<String>,
    /// 応答を失った（確定したか分からない）検出値。再試行までに端末の設定が前回の値へ戻っても、
    /// サーバーには送った値が残っているかもしれないので、次の検出を必ず送る。
    unsure: Option<String>,
    /// タイムゾーンの保存と、ほかの保存が重なった。応答の届く順はサーバーで確定した順と限らず、
    /// タイムゾーンだけの保存では版も進まないので、全部の応答が届いたら本人のプロフィールを読み直す。
    overlapped: bool,
    /// 重なった保存の応答のゾーンを採らず、読み直しを待っている。表示中のゾーンはサーバーより古い
    /// かもしれないので、読み直しの結果が届くまで端末のゾーンと比べない（比べると、送っていない
    /// 検出を確定済みとして残しうる）。
    settling: bool,
    /// 手動のゾーンを採った回数。送信中の検出値の保存が、その後に手動を経ていたら（応答の前に
    /// 自動へ戻っていても）、失敗しても再送の対象にしない。
    manual_turns: u64,
    /// 送信中の検出値の保存を送ったときの `manual_turns`。
    sent_turns: u64,
    /// アカウントの最初のゾーンとして送った検出値（送った時点で置き、応答を失っても保つ）。公開の
    /// 案内は、応答か取得で反映を確かめたときに1回出す。
    pending_first: Option<String>,
    /// 送っている検出値。
    sending: Option<String>,
    /// 検出値の保存を送っている間に、取得（または保存の応答）が自動で示した、その送っている値。
    /// その保存の応答を失っても、反映は確かめられている。後の取得が別のゾーンを示しても、送信が
    /// 終わるまで保つ（別の端末が後で保存したゾーンを、この値で上書きしない）。
    read_while_sending: Option<String>,
}

impl ZoneSync {
    /// 保存の後のサーバーの値（取得、または重ならなかった保存の応答）が示した自動のゾーンで、送った
    /// 検出値の反映を確かめる。応答を失った検出値が反映されていたら、それを返して再送をやめる（後で
    /// 別の端末が保存したゾーンを上書きしない）。最初のゾーンとして送った値なら、それも返す（公開の
    /// 案内を1回出す）。送信中なら、その保存の応答を失っても反映済みとして覚える。
    fn confirm(&mut self, zone: &OwnZone) -> (Option<String>, Option<String>) {
        if !zone.automatic || zone.name.is_none() {
            return (None, None);
        }
        if self.in_flight && zone.name == self.sending {
            self.read_while_sending = zone.name.clone();
        }
        let mut landed = None;
        if zone.name == self.unsure {
            landed = self.unsure.take();
            self.retry_at = None;
        }
        let applied = if zone.name == self.pending_first {
            self.pending_first.take()
        } else {
            None
        };
        (landed, applied)
    }

    /// アカウントのゾーンを採る。手動になったら、応答を失った検出値と再試行の予定を捨てる（Web と
    /// 同じ）。後で別の端末が自動へ戻してそのゾーンを保存しても、古い検出値で上書きしない。
    /// 応答を失った検出値を捨てたら true（その時点の端末のゾーンを前回の値として残す）。
    fn adopt(&mut self, zone: OwnZone) -> bool {
        let mut dropped = false;
        if !zone.automatic {
            dropped = self.unsure.take().is_some();
            self.retry_at = None;
            self.pending_first = None;
            self.manual_turns += 1;
        }
        self.zone = Some(zone);
        dropped
    }
}

/// 1件の記録。ファイル名はハッシュなので、鍵も持って取り違えを防ぐ。
#[derive(serde::Serialize, serde::Deserialize)]
struct ZoneRecord {
    key: String,
    zone: String,
}

/// 鍵ごとのファイル名（FNV-1a）。接続先と利用者の組ごとにファイルを分け、別のアカウントの TUI と
/// 同じ表を読み書きして相手の記録を消さない。
fn record_file(dir: &Path, key: &str) -> PathBuf {
    let hash = key.bytes().fold(0xcbf29ce484222325u64, |hash, byte| {
        (hash ^ u64::from(byte)).wrapping_mul(0x100000001b3)
    });
    dir.join(format!("{hash:016x}.json"))
}

impl App {
    /// 前回の検出値を記録する鍵。設定のディレクトリは接続先で分かれないので、接続先と利用者の組
    /// にする（別のサーバーの同じ ID の記録で、初めての保存を省かない）。
    fn zone_store_key(&self) -> String {
        format!("{} {}", self.api_base_url.trim_end_matches('/'), self.me.id)
    }

    /// 前回の検出値を設定のディレクトリ（`dir`、記録ごとに1ファイル）から読む。
    pub fn restore_zone_store(&mut self, dir: PathBuf) {
        let key = self.zone_store_key();
        let path = record_file(&dir, &key);
        self.own.zone.last = std::fs::read(&path)
            .ok()
            .and_then(|bytes| serde_json::from_slice::<ZoneRecord>(&bytes).ok())
            .filter(|record| record.key == key)
            .map(|record| record.zone);
        self.own.zone.path = Some(path);
    }

    fn remember_detected(&mut self, detected: &str) {
        let key = self.zone_store_key();
        let sync = &mut self.own.zone;
        sync.last = Some(detected.to_owned());
        let Some(path) = &sync.path else {
            return;
        };
        let record = ZoneRecord {
            key,
            zone: detected.to_owned(),
        };
        let (Some(dir), Ok(json)) = (path.parent(), serde_json::to_vec(&record)) else {
            return;
        };
        let _ = std::fs::create_dir_all(dir);
        // 書きかけのファイルを読ませない（同じ記録を書くのは同じアカウントの TUI だけ）。
        let temp = path.with_extension(format!("{}.tmp", std::process::id()));
        if std::fs::write(&temp, json).is_ok() && std::fs::rename(&temp, path).is_err() {
            let _ = std::fs::remove_file(&temp);
        }
    }

    /// ステータス・本人メニューの保存を始めるとき。
    pub(super) fn profile_save_started(&mut self) {
        let sync = &mut self.own.zone;
        // 別のステータス・本人メニューの保存と重なっても、応答の届く順は確定した順と限らない。
        sync.overlapped |= sync.in_flight || sync.others > 0;
        sync.others += 1;
    }

    /// ステータス・本人メニューの保存の応答（失敗・時間切れを含む）を受け取ったとき。
    pub(super) fn profile_save_finished(&mut self) {
        let sync = &mut self.own.zone;
        sync.others = sync.others.saturating_sub(1);
        self.settle_zone_saves();
    }

    /// 重なった保存の応答がそろったら、どれが後に確定したかを本人のプロフィールで確かめる。
    fn settle_zone_saves(&mut self) {
        let sync = &mut self.own.zone;
        if sync.overlapped && sync.others == 0 && !sync.in_flight {
            sync.overlapped = false;
            if self.own.profile_in_flight {
                // A read already under way may have started before these saves (and is then not
                // used for the zone): read once more after it.
                self.own.profile_due = Some(Instant::now());
            } else {
                self.load_own_profile();
            }
        }
    }

    /// 送れなかった検出値を、操作を待たずに期限が来たら送り直す（毎 tick）。
    pub(super) fn retry_device_zone(&mut self) {
        if self
            .own
            .zone
            .retry_at
            .is_some_and(|at| Instant::now() >= at)
        {
            self.own.zone.retry_at = None;
            self.check_device_zone(true);
        }
    }

    /// この端末のタイムゾーン。テストでは固定の値を使う。
    fn detect_zone(&self) -> Option<String> {
        #[cfg(test)]
        if let Some(fixed) = &self.own.zone.fixed {
            return Some(fixed.clone());
        }
        device_zone()
    }

    /// 本人のプロフィールの取得を始めるとき。
    pub(super) fn zone_read_started(&mut self) {
        self.own.zone.read_saves = self.own.zone.saves;
    }

    /// 本人のプロフィールの取得の応答。読み始めた後に保存していれば、その値を残す。
    pub(super) fn zone_read(&mut self, profile: &MyProfile) {
        // 知っている版より古い取得は、ゾーンも戻さない。
        let fresh = self.own.fresh(profile, true);
        let mut dropped = false;
        let mut applied = None;
        let mut landed = None;
        let sync = &mut self.own.zone;
        if fresh && let Some(zone) = OwnZone::from_profile(profile) {
            if sync.read_saves == sync.saves {
                (landed, applied) = sync.confirm(&zone);
                dropped = sync.adopt(zone);
                sync.settling = false;
                // 送信中の保存（ステータス・本人メニュー・タイムゾーン）の応答が、この取得より前の
                // 値で後から届くかもしれない。タイムゾーンだけの保存は版を進めないので、版では比べ
                // られない。
                sync.overlapped |= sync.others > 0 || sync.in_flight;
            } else {
                // 取得の間に保存が応答した。どちらが後に確定したかは分からない（取得が別の端末の
                // 後の変更を読んだかもしれない）ので、取得のゾーンは使わずにもう1回読む。それまで
                // 表示中のゾーンと端末のゾーンを比べない。
                sync.overlapped = true;
                sync.settling = true;
            }
        } else if !fresh && sync.settling {
            // 待っている間に保存が版を進め、この取得はそれより古い: 表示中のゾーンを確かめるため
            // もう1回読む（版は戻らないので、次の取得は古くならない）。
            self.own.profile_due = Some(Instant::now());
        }
        if dropped {
            self.settle_dropped_detection();
        }
        if let Some(zone) = landed {
            self.remember_detected(&zone);
        }
        if let Some(zone) = applied {
            self.remember_detected(&zone);
            self.notify_zone(applied_notice(&zone));
        }
        self.check_device_zone(true);
        self.settle_zone_saves();
    }

    /// 保存の応答（ステータス・本人メニュー・タイムゾーン）。取得中の古い値より新しい。
    pub(super) fn zone_saved(&mut self, profile: &MyProfile) {
        // 知っている版より古い応答（後で別の端末が保存した）は、ゾーンも戻さない。
        if !self.own.fresh(profile, true) {
            return;
        }
        if let Some(zone) = OwnZone::from_profile(profile) {
            let in_read = self.own.profile_in_flight;
            let sync = &mut self.own.zone;
            sync.saves += 1;
            // ほかの保存と重なった応答は、後で確定した値か分からない（別の端末が自動へ戻す前の
            // 手動かもしれない）。表示も再送の扱いも変えず、全部の応答の後の読み直しに任せる（Web
            // の保存の応答と同じ）。
            let mut dropped = false;
            let (mut landed, mut applied): (Option<String>, Option<String>) = (None, None);
            if sync.overlapped {
                sync.settling = true;
            } else {
                // 重ならなかった応答は、取得と同じく送った検出値の反映を確かめる（ステータスの保存の
                // 応答が、応答を失った検出値を示したときも、再送して後の別の端末の値を上書きしない）。
                (landed, applied) = sync.confirm(&zone);
                // 重なりの後の応答（重なった保存はすべて応答済み）。取得中でなければサーバーの最新
                // の値で、読み直しが古い版で捨てられても待ち続けない。取得中なら、その取得が別の
                // 端末の後の変更を読んだかもしれないので、取得（と読み直し）の結果まで待つ。
                dropped = sync.adopt(zone);
                sync.settling = in_read;
            }
            if dropped {
                self.settle_dropped_detection();
            }
            if let Some(zone) = landed {
                self.remember_detected(&zone);
            }
            if let Some(zone) = applied {
                self.remember_detected(&zone);
                self.notify_zone(applied_notice(&zone));
            }
        }
    }

    /// 応答を失った検出値を、アカウントが手動を経たので待たなくなった。今の端末のゾーンを前回の
    /// 値として残し、端末のゾーンが次に変わるまで、別の端末が保存したゾーンの上に送らない。
    fn settle_dropped_detection(&mut self) {
        if let Some(now) = self.detect_zone() {
            self.remember_detected(&now);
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
        if !zone.automatic
            || sync.in_flight
            || sync.settling
            || sync.retry_at.is_some_and(|at| now < at)
        {
            return;
        }
        self.own.zone.checked_at = Some(now);
        let Some(detected) = self.detect_zone() else {
            return;
        };
        let next = if self.own.zone.unsure.is_some() {
            Action::Send
        } else {
            action(&detected, self.own.zone.last.as_deref(), &zone)
        };
        match next {
            Action::Skip => {}
            Action::Keep => self.remember_detected(&detected),
            Action::Send => {
                self.own.zone.in_flight = true;
                self.own.zone.read_while_sending = None;
                self.own.zone.sending = Some(detected.clone());
                self.own.zone.sent_turns = self.own.zone.manual_turns;
                self.own.zone.overlapped |= self.own.zone.others > 0;
                // アカウントの最初のゾーン。公開の案内は、応答か取得で反映を確かめたときに1回だけ出す。
                if zone.name.is_none() {
                    self.own.zone.pending_first = Some(detected.clone());
                }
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
                    let _ = tx.send(AppEvent::TimeZoneSaved { detected, result });
                });
            }
        }
    }

    /// 検出値の保存の応答。`Err(true)` はサーバーが知らない名前（400）。
    pub(super) fn finish_time_zone(&mut self, detected: String, result: Result<MyProfile, bool>) {
        self.own.zone.in_flight = false;
        self.own.zone.sending = None;
        self.own.zone.unsure = None;
        match result {
            Ok(profile) => {
                self.zone_saved(&profile);
                self.remember_detected(&detected);
                // 取得が先に反映を確かめていれば、案内は済んでいる。手動の応答では出さない。
                let pending = self.own.zone.pending_first.take();
                if pending.as_deref() == Some(detected.as_str())
                    && profile.time_zone_automatic == Some(true)
                    && profile.time_zone.as_deref() == Some(detected.as_str())
                {
                    self.notify_zone(applied_notice(&detected));
                }
            }
            // 同じ値は、端末の設定が変わるまで送らない。
            Err(true) => {
                self.own.zone.pending_first = None;
                self.remember_detected(&detected);
            }
            // 再試行の途中の取得が、反映を確かめていた。
            Err(false)
                if self.own.zone.read_while_sending.as_deref() == Some(detected.as_str()) =>
            {
                self.remember_detected(&detected);
            }
            // 自動の間だけ。手動のゾーン（後で自動へ戻した別の端末のゾーンも）は、この端末が
            // 取り戻すものではない。送った後に一度でも手動を経ていたら、今は自動でも同じ。
            Err(false)
                if self.own.zone.sent_turns == self.own.zone.manual_turns
                    && self
                        .own
                        .zone
                        .zone
                        .as_ref()
                        .is_some_and(|zone| zone.automatic) =>
            {
                self.own.zone.retry_at = Some(Instant::now() + RETRY_AFTER);
                self.own.zone.unsure = Some(detected);
            }
            // 待たなくなった検出値は、端末のゾーンが次に変わるまで送らない。
            Err(false) => {
                self.own.zone.pending_first = None;
                self.settle_dropped_detection();
            }
        }
        self.settle_zone_saves();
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
        // The device moved to the zone shown: sent, since another device may have saved since.
        assert_eq!(
            action(
                "Europe/Paris",
                Some("Asia/Tokyo"),
                &auto(Some("Europe/Paris"))
            ),
            Action::Send
        );
        // A zone the server refused (400) is not sent again, even while the account has none.
        assert_eq!(
            action("Mars/Olympus", Some("Mars/Olympus"), &auto(None)),
            Action::Skip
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
    async fn the_last_detection_is_kept_per_server_and_account() {
        let dir = std::env::temp_dir().join(format!("zoo2-tz-{}", uuid::Uuid::new_v4().simple()));
        let (mut a, _a) = crate::ui::app::tests::api_test_app("http://server-a.test");
        a.restore_zone_store(dir.clone());
        // Another account's TUI (another server) starts at the same time, before a writes.
        let (mut b, _b) = crate::ui::app::tests::api_test_app("http://server-b.test");
        b.restore_zone_store(dir.clone());
        assert_eq!(b.own.zone.last, None);
        a.remember_detected("Asia/Tokyo");
        let a_file = std::fs::read(a.own.zone.path.clone().unwrap()).unwrap();
        b.remember_detected("Europe/Paris");
        // Each record has its own file: b's write leaves a's record as it was.
        assert_ne!(a.own.zone.path, b.own.zone.path);
        assert_eq!(
            std::fs::read(a.own.zone.path.clone().unwrap()).unwrap(),
            a_file
        );
        // The same account on the same server finds its own again.
        let (mut again, _again) = crate::ui::app::tests::api_test_app("http://server-a.test/");
        again.restore_zone_store(dir.clone());
        assert_eq!(again.own.zone.last.as_deref(), Some("Asia/Tokyo"));
        let (mut again_b, _again_b) = crate::ui::app::tests::api_test_app("http://server-b.test");
        again_b.restore_zone_store(dir.clone());
        assert_eq!(again_b.own.zone.last.as_deref(), Some("Europe/Paris"));
        // A server with no record starts without one, so its first zone is sent.
        let (mut c, _c) = crate::ui::app::tests::api_test_app("http://server-c.test");
        c.restore_zone_store(dir.clone());
        assert_eq!(c.own.zone.last, None);
        assert_eq!(
            action("Asia/Tokyo", c.own.zone.last.as_deref(), &auto(None)),
            Action::Send
        );
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn a_read_answered_after_a_save_is_checked_again() {
        let server = MockServer::start().await;
        let (mut app, _events) = crate::ui::app::tests::api_test_app(&server.uri());
        app.own.network = true;
        app.own.profile_due = None;
        app.own.zone.zone = Some(auto(Some("Europe/Paris")));
        // This device still detects the zone it saved, so nothing more is sent.
        app.own.zone.fixed = Some("Europe/Paris".into());
        app.own.zone.last = Some("Europe/Paris".into());
        // A read starts, then a save answers with the zone it saved.
        app.zone_read_started();
        let saved: MyProfile = serde_json::from_value(
            json!({"id":"u1","time_zone":"Europe/Paris","time_zone_automatic":true}),
        )
        .unwrap();
        app.zone_saved(&saved);
        // The read found another device's later manual zone (same revision): not used as is, but
        // the server is read once more to tell which landed last.
        let read: MyProfile = serde_json::from_value(
            json!({"id":"u1","time_zone":"America/Chicago","time_zone_automatic":false}),
        )
        .unwrap();
        app.zone_read(&read);
        assert_eq!(app.own.zone.zone, Some(auto(Some("Europe/Paris"))));
        assert!(app.own.profile_in_flight);
    }

    #[tokio::test]
    async fn the_first_zone_is_sent_once_and_says_that_everyone_sees_it() {
        let device = "Asia/Kathmandu".to_owned();
        let server = MockServer::start().await;
        let (mut app, mut events) = crate::ui::app::tests::api_test_app(&server.uri());
        app.own.zone.fixed = Some("Asia/Kathmandu".into());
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
        app.own.zone.fixed = Some("Asia/Kathmandu".into());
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

    #[tokio::test]
    async fn a_failed_save_is_sent_again_after_the_pause_without_an_operation() {
        let device = "Asia/Kathmandu".to_owned();
        let server = MockServer::start().await;
        let (mut app, mut events) = crate::ui::app::tests::api_test_app(&server.uri());
        app.own.zone.fixed = Some("Asia/Kathmandu".into());
        app.own.network = true;
        Mock::given(method("PATCH"))
            .and(path("/api/users/me/profile"))
            .respond_with(ResponseTemplate::new(503))
            .up_to_n_times(1)
            .with_priority(1)
            .mount(&server)
            .await;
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
        app.on_app_event(next_event(&mut events).await);
        assert!(app.own.zone.retry_at.is_some());
        // Not yet: the tick leaves it until the pause ends.
        app.retry_device_zone();
        assert!(!app.own.zone.in_flight);
        // The pause ended (no key was pressed): the tick sends it again.
        app.own.zone.retry_at = Some(Instant::now());
        app.retry_device_zone();
        app.on_app_event(next_event(&mut events).await);
        assert_eq!(
            app.own.zone.zone.as_ref().and_then(|z| z.name.as_deref()),
            Some(device.as_str())
        );
    }

    #[tokio::test]
    async fn saves_that_overlapped_read_the_own_profile_again_once_all_answered() {
        let device = "Asia/Kathmandu".to_owned();
        let server = MockServer::start().await;
        let (mut app, mut events) = crate::ui::app::tests::api_test_app(&server.uri());
        app.own.zone.fixed = Some("Asia/Kathmandu".into());
        app.own.network = true;
        app.own.profile_due = None;
        Mock::given(method("PATCH"))
            .and(path("/api/users/me/profile"))
            .respond_with(
                ResponseTemplate::new(200).set_body_json(
                    json!({"id":"u1","time_zone":device,"time_zone_automatic":true}),
                ),
            )
            .mount(&server)
            .await;
        let gets = || async {
            server
                .received_requests()
                .await
                .unwrap()
                .into_iter()
                .filter(|r| r.method.as_str() == "GET" && r.url.path() == "/api/users/me/profile")
                .count()
        };
        // A status save is waiting when the device's zone is sent.
        app.profile_save_started();
        let profile: MyProfile =
            serde_json::from_value(json!({"id":"u1","time_zone":null,"time_zone_automatic":true}))
                .unwrap();
        app.zone_read(&profile);
        app.on_app_event(next_event(&mut events).await);
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        assert_eq!(gets().await, 0);
        // The status answer may carry the zone from before: read which one the server kept.
        app.profile_save_finished();
        assert!(app.own.profile_in_flight);
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        assert_eq!(gets().await, 1);
    }

    #[tokio::test]
    async fn overlapping_saves_read_again_after_a_read_already_under_way() {
        let device = "Asia/Kathmandu".to_owned();
        let server = MockServer::start().await;
        let (mut app, mut events) = crate::ui::app::tests::api_test_app(&server.uri());
        app.own.zone.fixed = Some("Asia/Kathmandu".into());
        app.own.network = true;
        app.own.profile_due = None;
        Mock::given(method("PATCH"))
            .and(path("/api/users/me/profile"))
            .respond_with(
                ResponseTemplate::new(200).set_body_json(
                    json!({"id":"u1","time_zone":device,"time_zone_automatic":true}),
                ),
            )
            .mount(&server)
            .await;
        // An older read is under way while the two saves overlap.
        app.zone_read_started();
        app.own.profile_in_flight = true;
        app.profile_save_started();
        let profile: MyProfile =
            serde_json::from_value(json!({"id":"u1","time_zone":null,"time_zone_automatic":true}))
                .unwrap();
        app.zone_read(&profile);
        app.on_app_event(next_event(&mut events).await);
        // The status answer arrives last and carries the zone from before the device moved.
        let stale: MyProfile = serde_json::from_value(
            json!({"id":"u1","time_zone":"Mars/Before","time_zone_automatic":true}),
        )
        .unwrap();
        app.zone_saved(&stale);
        app.profile_save_finished();
        // The read under way is not used for the zone; another one is due after it.
        assert!(app.own.profile_due.is_some());
        let old_read: MyProfile = serde_json::from_value(
            json!({"id":"u1","time_zone":"Mars/Before","time_zone_automatic":true}),
        )
        .unwrap();
        app.own.profile_in_flight = false;
        app.zone_read(&old_read);
        // The next tick reads again, after every answer; the server's value is used.
        Mock::given(method("GET"))
            .and(path("/api/users/me/profile"))
            .respond_with(
                ResponseTemplate::new(200).set_body_json(
                    json!({"id":"u1","time_zone":device,"time_zone_automatic":true}),
                ),
            )
            .mount(&server)
            .await;
        app.poll_presence();
        tokio::time::timeout(std::time::Duration::from_secs(5), async {
            while app.own.zone.zone.as_ref().and_then(|z| z.name.as_deref())
                != Some(device.as_str())
            {
                if let Ok(event) = events.try_recv() {
                    app.on_app_event(event);
                } else {
                    tokio::time::sleep(std::time::Duration::from_millis(10)).await;
                }
            }
        })
        .await
        .unwrap();
    }

    #[tokio::test]
    async fn a_read_during_a_status_save_is_checked_again_after_its_answer() {
        let server = MockServer::start().await;
        let (mut app, _events) = crate::ui::app::tests::api_test_app(&server.uri());
        app.own.zone.fixed = Some("Asia/Kathmandu".into());
        app.own.network = true;
        app.own.profile_due = None;
        // A status save is waiting while a read brings another device's newer zone.
        app.profile_save_started();
        app.zone_read_started();
        let paris: MyProfile = serde_json::from_value(
            json!({"id":"u1","time_zone":"Europe/Paris","time_zone_automatic":false}),
        )
        .unwrap();
        app.zone_read(&paris);
        // The late status answer carries the zone from before; the own profile is read again.
        let tokyo: MyProfile = serde_json::from_value(
            json!({"id":"u1","time_zone":"Asia/Tokyo","time_zone_automatic":false}),
        )
        .unwrap();
        app.zone_saved(&tokyo);
        app.profile_save_finished();
        assert!(app.own.profile_in_flight || app.own.profile_due.is_some());
    }

    #[tokio::test]
    async fn a_save_without_an_answer_sends_the_next_detection_even_if_it_went_back() {
        let device = "Asia/Kathmandu".to_owned();
        let server = MockServer::start().await;
        let (mut app, _events) = crate::ui::app::tests::api_test_app(&server.uri());
        app.own.zone.fixed = Some("Asia/Kathmandu".into());
        app.own.network = true;
        let profile: MyProfile = serde_json::from_value(
            json!({"id":"u1","time_zone":device,"time_zone_automatic":true}),
        )
        .unwrap();
        app.zone_read(&profile);
        app.remember_detected(&device);
        // A save of another zone may have landed without an answer.
        app.finish_time_zone("Mars/Moved".into(), Err(false));
        // The device is back on the account's old zone: it is sent anyway.
        app.own.zone.retry_at = Some(Instant::now());
        app.retry_device_zone();
        assert!(app.own.zone.in_flight);
    }

    #[tokio::test]
    async fn turning_manual_drops_a_detection_sent_without_an_answer() {
        let device = "Asia/Kathmandu".to_owned();
        let server = MockServer::start().await;
        let (mut app, _events) = crate::ui::app::tests::api_test_app(&server.uri());
        app.own.zone.fixed = Some(device.clone());
        app.own.network = true;
        let read = |zone: &str, automatic: bool| -> MyProfile {
            serde_json::from_value(
                json!({"id":"u1","time_zone":zone,"time_zone_automatic":automatic}),
            )
            .unwrap()
        };
        app.zone_read(&read(&device, true));
        app.remember_detected(&device);
        // A save of this device's zone may have landed without an answer.
        app.finish_time_zone(device.clone(), Err(false));
        // Another device turns the account manual, then back to automatic with its own zone.
        app.zone_read(&read("Europe/Paris", false));
        app.zone_read(&read("America/Chicago", true));
        // After the pause, this device (unchanged) does not overwrite that zone.
        if app.own.zone.retry_at.is_some() {
            app.own.zone.retry_at = Some(Instant::now());
        }
        app.retry_device_zone();
        app.check_device_zone(true);
        assert!(!app.own.zone.in_flight);
        assert_eq!(
            app.own.zone.zone.as_ref().and_then(|z| z.name.as_deref()),
            Some("America/Chicago")
        );
    }

    #[tokio::test]
    async fn a_save_that_fails_after_the_zone_turned_manual_is_not_sent_again() {
        let server = MockServer::start().await;
        let (mut app, _events) = crate::ui::app::tests::api_test_app(&server.uri());
        app.own.zone.fixed = Some("Asia/Tokyo".into());
        app.own.network = true;
        let read = |zone: &str, automatic: bool| -> MyProfile {
            serde_json::from_value(
                json!({"id":"u1","time_zone":zone,"time_zone_automatic":automatic}),
            )
            .unwrap()
        };
        app.zone_read(&read("Asia/Tokyo", true));
        app.remember_detected("Asia/Tokyo");
        // The device moves; its save is under way when the account turns manual.
        app.own.zone.fixed = Some("Europe/Paris".into());
        app.check_device_zone(true);
        assert!(app.own.zone.in_flight);
        app.zone_read(&read("Europe/Berlin", false));
        // The device is back on its last zone when the save fails; another device then turns
        // the account automatic with its own zone.
        app.own.zone.fixed = Some("Asia/Tokyo".into());
        app.finish_time_zone("Europe/Paris".into(), Err(false));
        app.zone_read(&read("America/Chicago", true));
        if app.own.zone.retry_at.is_some() {
            app.own.zone.retry_at = Some(Instant::now());
        }
        app.retry_device_zone();
        app.check_device_zone(true);
        assert!(!app.own.zone.in_flight);
        assert_eq!(
            app.own.zone.zone.as_ref().and_then(|z| z.name.as_deref()),
            Some("America/Chicago")
        );
    }

    #[tokio::test]
    async fn an_overlapping_manual_answer_keeps_the_unsure_detection_until_read_again() {
        let server = MockServer::start().await;
        let (mut app, _events) = crate::ui::app::tests::api_test_app(&server.uri());
        app.own.zone.fixed = Some("Asia/Tokyo".into());
        app.own.network = true;
        app.own.profile_in_flight = true;
        app.remember_detected("Asia/Tokyo");
        // A detection was sent without an answer, and a status save is under way.
        app.own.zone.unsure = Some("Asia/Tokyo".into());
        app.own.zone.retry_at = Some(Instant::now() + RETRY_AFTER);
        app.profile_save_started();
        let auto: MyProfile = serde_json::from_value(
            json!({"id":"u1","time_zone":"Europe/Paris","time_zone_automatic":true}),
        )
        .unwrap();
        app.zone_read(&auto);
        assert!(app.own.zone.overlapped);
        // The status answer carries the manual zone from before another device switched back.
        let stale: MyProfile = serde_json::from_value(
            json!({"id":"u1","time_zone":"Europe/Berlin","time_zone_automatic":false}),
        )
        .unwrap();
        app.zone_saved(&stale);
        // Which landed last is read again; until then the detection still counts as unsure.
        assert_eq!(app.own.zone.unsure.as_deref(), Some("Asia/Tokyo"));
        assert!(app.own.zone.retry_at.is_some());
    }

    #[tokio::test]
    async fn an_overlapping_manual_answer_before_a_failed_detection_keeps_it_unsure() {
        let server = MockServer::start().await;
        let (mut app, _events) = crate::ui::app::tests::api_test_app(&server.uri());
        app.own.zone.fixed = Some("Asia/Tokyo".into());
        app.own.network = true;
        app.own.profile_in_flight = true;
        let tokyo: MyProfile = serde_json::from_value(
            json!({"id":"u1","time_zone":"Asia/Tokyo","time_zone_automatic":true}),
        )
        .unwrap();
        app.zone_read(&tokyo);
        app.remember_detected("Asia/Tokyo");
        // The device moves; its save is under way when a status save starts.
        app.own.zone.fixed = Some("Europe/Paris".into());
        app.check_device_zone(true);
        assert!(app.own.zone.in_flight);
        app.profile_save_started();
        // The status save answers first with a manual zone from before another device's switch.
        let stale: MyProfile = serde_json::from_value(
            json!({"id":"u1","time_zone":"Europe/Berlin","time_zone_automatic":false}),
        )
        .unwrap();
        app.zone_saved(&stale);
        app.profile_save_finished();
        // The detection then fails without an answer: it may have landed, so it stays unsure
        // until the read again says which zone the server kept.
        app.finish_time_zone("Europe/Paris".into(), Err(false));
        assert_eq!(app.own.zone.unsure.as_deref(), Some("Europe/Paris"));
        assert!(app.own.zone.retry_at.is_some());
        assert_eq!(app.own.zone.zone, Some(auto(Some("Asia/Tokyo"))));
    }

    #[tokio::test]
    async fn two_overlapping_profile_saves_take_no_zone_until_read_again() {
        let server = MockServer::start().await;
        let (mut app, _events) = crate::ui::app::tests::api_test_app(&server.uri());
        app.own.profile_in_flight = true;
        app.own.profile_due = None;
        let tokyo: MyProfile = serde_json::from_value(
            json!({"id":"u1","time_zone":"Asia/Tokyo","time_zone_automatic":true}),
        )
        .unwrap();
        app.zone_read(&tokyo);
        // A status save and an own-menu save are both under way.
        app.profile_save_started();
        app.profile_save_started();
        let stale: MyProfile = serde_json::from_value(
            json!({"id":"u1","time_zone":"Europe/Berlin","time_zone_automatic":false}),
        )
        .unwrap();
        app.zone_saved(&stale);
        // Answers of overlapping saves may arrive out of order: the read again decides.
        assert_eq!(app.own.zone.zone, Some(auto(Some("Asia/Tokyo"))));
        app.profile_save_finished();
        app.profile_save_finished();
        assert!(app.own.profile_due.is_some());
    }

    #[tokio::test]
    async fn a_detection_is_not_settled_against_a_zone_shown_before_the_read_again() {
        let server = MockServer::start().await;
        let (mut app, _events) = crate::ui::app::tests::api_test_app(&server.uri());
        app.own.zone.fixed = Some("Asia/Tokyo".into());
        app.own.network = true;
        app.own.profile_in_flight = true;
        let read = |zone: &str| -> MyProfile {
            serde_json::from_value(json!({"id":"u1","time_zone":zone,"time_zone_automatic":true}))
                .unwrap()
        };
        app.zone_read(&read("Asia/Tokyo"));
        app.remember_detected("Asia/Tokyo");
        // A status save is under way when the device moves and its zone is sent.
        app.profile_save_started();
        app.own.zone.fixed = Some("Europe/Paris".into());
        app.check_device_zone(true);
        assert!(app.own.zone.in_flight);
        // The save lands; its answer overlapped, so the old zone stays until the read again.
        app.finish_time_zone("Europe/Paris".into(), Ok(read("Europe/Paris")));
        // The device is back on the zone still shown: nothing is decided against it yet.
        app.own.zone.fixed = Some("Asia/Tokyo".into());
        app.check_device_zone(true);
        assert!(!app.own.zone.in_flight);
        app.profile_save_finished();
        // The read shows the zone that landed: this device's current one is sent.
        app.zone_read_started();
        app.zone_read(&read("Europe/Paris"));
        assert!(app.own.zone.in_flight);
    }

    #[tokio::test]
    async fn a_read_again_older_than_a_later_save_reads_once_more() {
        let server = MockServer::start().await;
        let (mut app, _events) = crate::ui::app::tests::api_test_app(&server.uri());
        app.own.zone.fixed = Some("Europe/Paris".into());
        app.own.network = true;
        app.own.profile_in_flight = true;
        app.own.rev = Some(5);
        let at = |rev: i64, zone: &str| -> MyProfile {
            serde_json::from_value(json!({
                "id":"u1","profile_rev":rev,"time_zone":zone,"time_zone_automatic":true
            }))
            .unwrap()
        };
        app.zone_read(&at(5, "Europe/Paris"));
        app.remember_detected("Europe/Paris");
        // Two saves overlap; the answer of one is not taken and the zone is read again.
        app.profile_save_started();
        app.profile_save_started();
        app.zone_saved(&at(5, "Europe/Paris"));
        app.profile_save_finished();
        app.profile_save_finished();
        assert!(app.own.zone.settling);
        // A save after them answers revision 6; the read again then answers revision 5.
        app.zone_read_started();
        app.profile_save_started();
        app.zone_saved(&at(6, "Europe/Paris"));
        app.own.rev = Some(6);
        app.profile_save_finished();
        app.own.zone.fixed = Some("Asia/Tokyo".into());
        app.own.profile_due = None;
        app.zone_read(&at(5, "Europe/Paris"));
        // That read is older than the save: it is read once more rather than waiting for a read
        // nobody asks for, and the device is not compared meanwhile.
        assert!(app.own.zone.settling);
        assert!(app.own.profile_due.is_some());
        assert!(!app.own.zone.in_flight);
        app.zone_read_started();
        app.zone_read(&at(6, "Europe/Paris"));
        // The device has moved: it is sent.
        assert!(!app.own.zone.settling);
        assert!(app.own.zone.in_flight);
    }

    #[tokio::test]
    async fn a_read_whose_zone_is_discarded_does_not_settle_the_detection() {
        let server = MockServer::start().await;
        let (mut app, _events) = crate::ui::app::tests::api_test_app(&server.uri());
        app.own.zone.fixed = Some("Europe/Paris".into());
        app.own.network = true;
        app.own.profile_in_flight = true;
        let read = |zone: &str| -> MyProfile {
            serde_json::from_value(json!({"id":"u1","time_zone":zone,"time_zone_automatic":true}))
                .unwrap()
        };
        app.zone_read(&read("Europe/Paris"));
        app.remember_detected("Europe/Paris");
        // A read starts; a status save then answers with Tokyo, and the device moves there.
        app.zone_read_started();
        app.profile_save_started();
        app.zone_saved(&read("Asia/Tokyo"));
        app.profile_save_finished();
        app.own.zone.fixed = Some("Asia/Tokyo".into());
        // The read answers Chicago (another device): its zone is not taken, and Tokyo shown is
        // not compared with the device until the read again.
        app.zone_read(&read("America/Chicago"));
        assert_eq!(app.own.zone.last.as_deref(), Some("Europe/Paris"));
        app.zone_read_started();
        app.zone_read(&read("America/Chicago"));
        assert!(app.own.zone.in_flight);
    }

    #[tokio::test]
    async fn a_save_that_fails_after_a_manual_turn_and_back_is_not_sent_again() {
        let server = MockServer::start().await;
        let (mut app, _events) = crate::ui::app::tests::api_test_app(&server.uri());
        app.own.zone.fixed = Some("Asia/Tokyo".into());
        app.own.network = true;
        app.own.profile_in_flight = true;
        let read = |zone: &str, automatic: bool| -> MyProfile {
            serde_json::from_value(
                json!({"id":"u1","time_zone":zone,"time_zone_automatic":automatic}),
            )
            .unwrap()
        };
        app.zone_read(&read("Asia/Tokyo", true));
        app.remember_detected("Asia/Tokyo");
        // The device moves; its save is under way while the account turns manual, and then
        // another device turns it automatic again with its own zone.
        app.own.zone.fixed = Some("Europe/Paris".into());
        app.check_device_zone(true);
        assert!(app.own.zone.in_flight);
        app.zone_read(&read("Europe/Berlin", false));
        app.zone_read(&read("America/Chicago", true));
        // The device is back on its last zone when the save fails, now on automatic.
        app.own.zone.fixed = Some("Asia/Tokyo".into());
        app.finish_time_zone("Europe/Paris".into(), Err(false));
        assert!(app.own.zone.unsure.is_none());
        if app.own.zone.retry_at.is_some() {
            app.own.zone.retry_at = Some(Instant::now());
        }
        app.retry_device_zone();
        app.check_device_zone(true);
        assert!(!app.own.zone.in_flight);
        assert_eq!(
            app.own.zone.zone.as_ref().and_then(|z| z.name.as_deref()),
            Some("America/Chicago")
        );
    }

    #[tokio::test]
    async fn a_save_answer_during_a_read_is_not_settled_against_until_the_read() {
        let server = MockServer::start().await;
        let (mut app, _events) = crate::ui::app::tests::api_test_app(&server.uri());
        app.own.zone.fixed = Some("Europe/Paris".into());
        app.own.network = true;
        let read = |zone: &str| -> MyProfile {
            serde_json::from_value(json!({"id":"u1","time_zone":zone,"time_zone_automatic":true}))
                .unwrap()
        };
        app.own.profile_in_flight = true;
        app.zone_read(&read("Europe/Paris"));
        app.remember_detected("Europe/Paris");
        // A read is under way when a status save answers alone with Tokyo.
        app.zone_read_started();
        app.profile_save_started();
        app.zone_saved(&read("Asia/Tokyo"));
        app.profile_save_finished();
        // The device moves to Tokyo before the read answers: not settled against the answer.
        app.own.zone.fixed = Some("Asia/Tokyo".into());
        app.check_device_zone(true);
        assert_eq!(app.own.zone.last.as_deref(), Some("Europe/Paris"));
        // The read is not taken (a save answered meanwhile); the read again finds Chicago.
        app.zone_read(&read("Europe/Paris"));
        app.zone_read_started();
        app.zone_read(&read("America/Chicago"));
        assert!(app.own.zone.in_flight);
    }

    #[tokio::test]
    async fn a_failed_detection_is_not_sent_over_another_devices_zone_while_the_device_stays() {
        let server = MockServer::start().await;
        let (mut app, _events) = crate::ui::app::tests::api_test_app(&server.uri());
        app.own.zone.fixed = Some("Asia/Tokyo".into());
        app.own.network = true;
        app.own.profile_in_flight = true;
        let read = |zone: &str, automatic: bool| -> MyProfile {
            serde_json::from_value(
                json!({"id":"u1","time_zone":zone,"time_zone_automatic":automatic}),
            )
            .unwrap()
        };
        app.zone_read(&read("Asia/Tokyo", true));
        app.remember_detected("Asia/Tokyo");
        // The device moves to Paris; its save fails without an answer while automatic.
        app.own.zone.fixed = Some("Europe/Paris".into());
        app.check_device_zone(true);
        assert!(app.own.zone.in_flight);
        app.finish_time_zone("Europe/Paris".into(), Err(false));
        assert_eq!(app.own.zone.unsure.as_deref(), Some("Europe/Paris"));
        // The account turns manual, then another device turns it automatic with Chicago. The
        // device stays on Paris: nothing is sent over Chicago until its own zone changes.
        app.zone_read(&read("Europe/Berlin", false));
        app.zone_read(&read("America/Chicago", true));
        app.check_device_zone(true);
        assert!(!app.own.zone.in_flight);
        app.own.zone.fixed = Some("Asia/Kathmandu".into());
        app.check_device_zone(true);
        assert!(app.own.zone.in_flight);
    }

    #[tokio::test]
    async fn a_detection_failed_after_a_manual_turn_is_not_sent_while_the_device_stays() {
        let server = MockServer::start().await;
        let (mut app, _events) = crate::ui::app::tests::api_test_app(&server.uri());
        app.own.zone.fixed = Some("Asia/Tokyo".into());
        app.own.network = true;
        app.own.profile_in_flight = true;
        let read = |zone: &str, automatic: bool| -> MyProfile {
            serde_json::from_value(
                json!({"id":"u1","time_zone":zone,"time_zone_automatic":automatic}),
            )
            .unwrap()
        };
        app.zone_read(&read("Asia/Tokyo", true));
        app.remember_detected("Asia/Tokyo");
        app.own.zone.fixed = Some("Europe/Paris".into());
        app.check_device_zone(true);
        app.zone_read(&read("Europe/Berlin", false));
        app.zone_read(&read("America/Chicago", true));
        app.finish_time_zone("Europe/Paris".into(), Err(false));
        app.check_device_zone(true);
        assert!(!app.own.zone.in_flight);
        assert_eq!(app.own.zone.last.as_deref(), Some("Europe/Paris"));
    }

    #[tokio::test]
    async fn a_read_showing_the_first_zone_applied_after_a_lost_answer_says_it_once() {
        let server = MockServer::start().await;
        let (mut app, _events) = crate::ui::app::tests::api_test_app(&server.uri());
        app.own.zone.fixed = Some("Asia/Tokyo".into());
        app.own.network = true;
        app.own.profile_in_flight = true;
        let read = |zone: Option<&str>| -> MyProfile {
            serde_json::from_value(json!({"id":"u1","time_zone":zone,"time_zone_automatic":true}))
                .unwrap()
        };
        app.zone_read(&read(None));
        assert!(app.own.zone.in_flight);
        // The first save lands, but its answer is lost.
        app.finish_time_zone("Asia/Tokyo".into(), Err(false));
        assert!(app.notice.is_none());
        // A read shows it applied: the notice comes once, and it is not sent again.
        app.zone_read_started();
        app.zone_read(&read(Some("Asia/Tokyo")));
        assert_eq!(
            app.notice.as_ref().map(|(text, _)| text.as_str()),
            Some(applied_notice("Asia/Tokyo").as_str())
        );
        assert!(app.own.zone.unsure.is_none());
        assert!(!app.own.zone.in_flight);
        app.notice = None;
        app.zone_read_started();
        app.zone_read(&read(Some("Asia/Tokyo")));
        assert!(app.notice.is_none());
    }

    #[tokio::test]
    async fn an_answer_older_than_the_known_revision_does_not_bring_its_zone_back() {
        let server = MockServer::start().await;
        let (mut app, _events) = crate::ui::app::tests::api_test_app(&server.uri());
        app.own.rev = Some(5);
        let manual = OwnZone {
            name: Some("Asia/Tokyo".into()),
            automatic: false,
        };
        app.own.zone.zone = Some(manual.clone());
        // A save answered at revision 4 after another device saved revision 5 (read here).
        let stale: MyProfile = serde_json::from_value(json!({
            "id":"u1","profile_rev":4,"time_zone":"Asia/Kathmandu","time_zone_automatic":true
        }))
        .unwrap();
        app.zone_saved(&stale);
        assert_eq!(app.own.zone.zone, Some(manual.clone()));
        app.zone_read(&stale);
        assert_eq!(app.own.zone.zone, Some(manual.clone()));
        // The same revision (a zone-only save keeps it) is still used.
        let same: MyProfile = serde_json::from_value(json!({
            "id":"u1","profile_rev":5,"time_zone":"Europe/Paris","time_zone_automatic":false
        }))
        .unwrap();
        app.zone_saved(&same);
        assert_eq!(
            app.own.zone.zone.and_then(|z| z.name).as_deref(),
            Some("Europe/Paris")
        );
    }

    #[tokio::test]
    async fn a_read_while_the_zone_is_being_sent_is_checked_again_after_its_answer() {
        let device = "Asia/Kathmandu".to_owned();
        let server = MockServer::start().await;
        let (mut app, mut events) = crate::ui::app::tests::api_test_app(&server.uri());
        app.own.zone.fixed = Some("Asia/Kathmandu".into());
        app.own.network = true;
        app.own.profile_due = None;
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
        assert!(app.own.zone.in_flight);
        // Another device switched to a manual zone (zone-only, same revision) and it was read here
        // while this device's zone was still being sent.
        app.zone_read_started();
        let manual: MyProfile = serde_json::from_value(
            json!({"id":"u1","time_zone":"Asia/Tokyo","time_zone_automatic":false}),
        )
        .unwrap();
        app.zone_read(&manual);
        assert!(app.own.zone.overlapped);
        // The send answers last: which one the server kept is read again.
        app.on_app_event(next_event(&mut events).await);
        assert!(app.own.profile_in_flight);
    }

    /// 最初のゾーンを送り、応答を失って再試行を送った状態にする。
    async fn first_zone_retried(server: &MockServer) -> App {
        let (mut app, _events) = crate::ui::app::tests::api_test_app(&server.uri());
        app.own.zone.fixed = Some("Asia/Tokyo".into());
        app.own.network = true;
        app.zone_read(&first_read(None, true));
        assert!(app.own.zone.in_flight);
        app.finish_time_zone("Asia/Tokyo".into(), Err(false));
        app.own.zone.retry_at = Some(Instant::now());
        app.retry_device_zone();
        assert!(app.own.zone.in_flight);
        assert!(app.notice.is_none());
        app
    }

    fn first_read(zone: Option<&str>, automatic: bool) -> MyProfile {
        serde_json::from_value(json!({"id":"u1","time_zone":zone,"time_zone_automatic":automatic}))
            .unwrap()
    }

    #[tokio::test]
    async fn sending_the_first_zone_again_after_a_lost_answer_says_it_once() {
        let server = MockServer::start().await;
        let mut app = first_zone_retried(&server).await;
        app.finish_time_zone(
            "Asia/Tokyo".into(),
            Ok(first_read(Some("Asia/Tokyo"), true)),
        );
        assert_eq!(
            app.notice.as_ref().map(|(text, _)| text.as_str()),
            Some(applied_notice("Asia/Tokyo").as_str())
        );
        app.notice = None;
        app.zone_read_started();
        app.zone_read(&first_read(Some("Asia/Tokyo"), true));
        assert!(app.notice.is_none());
    }

    #[tokio::test]
    async fn a_read_confirming_the_first_zone_during_its_retry_leaves_the_answer_silent() {
        let server = MockServer::start().await;
        let mut app = first_zone_retried(&server).await;
        app.zone_read_started();
        app.zone_read(&first_read(Some("Asia/Tokyo"), true));
        assert!(app.notice.is_some());
        app.notice = None;
        // The retry answers after the read already said it.
        app.finish_time_zone(
            "Asia/Tokyo".into(),
            Ok(first_read(Some("Asia/Tokyo"), true)),
        );
        assert!(app.notice.is_none());
    }

    #[tokio::test]
    async fn a_read_confirming_the_first_zone_during_a_retry_that_fails_says_it_once() {
        let server = MockServer::start().await;
        let mut app = first_zone_retried(&server).await;
        app.zone_read_started();
        app.zone_read(&first_read(Some("Asia/Tokyo"), true));
        assert!(app.notice.is_some());
        app.notice = None;
        // The retry's answer is lost too; a later read shows the same zone.
        app.finish_time_zone("Asia/Tokyo".into(), Err(false));
        app.zone_read_started();
        app.zone_read(&first_read(Some("Asia/Tokyo"), true));
        assert!(app.notice.is_none());
    }

    #[tokio::test]
    async fn a_manual_answer_with_the_first_zone_does_not_say_it_is_detected() {
        let server = MockServer::start().await;
        let (mut app, _events) = crate::ui::app::tests::api_test_app(&server.uri());
        app.own.zone.fixed = Some("Asia/Tokyo".into());
        app.own.network = true;
        app.zone_read(&first_read(None, true));
        assert!(app.own.zone.in_flight);
        // Another device chose the same zone by hand before this save landed. The answer overlapped
        // another save, so it is not applied until the read after them.
        app.own.zone.overlapped = true;
        app.finish_time_zone(
            "Asia/Tokyo".into(),
            Ok(first_read(Some("Asia/Tokyo"), false)),
        );
        assert!(app.notice.is_none());
    }

    /// 東京で読み、パリへ動いた端末の保存の応答を失った状態にする。
    async fn paris_sent_without_an_answer(server: &MockServer) -> App {
        let (mut app, _events) = crate::ui::app::tests::api_test_app(&server.uri());
        app.own.zone.fixed = Some("Asia/Tokyo".into());
        app.own.network = true;
        app.own.profile_in_flight = true;
        app.zone_read(&first_read(Some("Asia/Tokyo"), true));
        app.remember_detected("Asia/Tokyo");
        app.own.zone.fixed = Some("Europe/Paris".into());
        app.check_device_zone(true);
        assert!(app.own.zone.in_flight);
        app.finish_time_zone("Europe/Paris".into(), Err(false));
        assert_eq!(app.own.zone.unsure.as_deref(), Some("Europe/Paris"));
        app
    }

    #[tokio::test]
    async fn a_read_showing_a_detection_applied_after_a_lost_answer_stops_sending_it() {
        let server = MockServer::start().await;
        let mut app = paris_sent_without_an_answer(&server).await;
        // A read shows Paris applied; later another device saves Chicago.
        app.zone_read_started();
        app.zone_read(&first_read(Some("Europe/Paris"), true));
        assert!(app.own.zone.unsure.is_none());
        assert!(!app.own.zone.in_flight);
        app.zone_read_started();
        app.zone_read(&first_read(Some("America/Chicago"), true));
        // The device did not move: Paris is not sent again over Chicago.
        app.own.zone.retry_at = Some(Instant::now());
        app.retry_device_zone();
        app.check_device_zone(true);
        assert!(!app.own.zone.in_flight);
    }

    #[tokio::test]
    async fn a_status_save_answer_showing_a_detection_applied_after_a_lost_answer_stops_sending_it()
    {
        let server = MockServer::start().await;
        let mut app = paris_sent_without_an_answer(&server).await;
        // A status save that did not overlap the time zone save answers with Paris applied.
        app.zone_saved(&first_read(Some("Europe/Paris"), true));
        assert!(app.own.zone.unsure.is_none());
        assert!(app.own.zone.retry_at.is_none());
        // Later another device saves Chicago: Paris is not sent again over it.
        app.zone_read_started();
        app.zone_read(&first_read(Some("America/Chicago"), true));
        app.own.zone.retry_at = Some(Instant::now());
        app.retry_device_zone();
        app.check_device_zone(true);
        assert!(!app.own.zone.in_flight);
    }

    #[tokio::test]
    async fn a_retry_whose_answer_is_lost_after_a_read_showed_it_applied_is_not_sent_again() {
        let server = MockServer::start().await;
        let mut app = paris_sent_without_an_answer(&server).await;
        app.own.zone.retry_at = Some(Instant::now());
        app.retry_device_zone();
        assert!(app.own.zone.in_flight);
        // A read shows Paris applied while the retry is on its way; then its answer is lost too.
        app.zone_read_started();
        app.zone_read(&first_read(Some("Europe/Paris"), true));
        app.finish_time_zone("Europe/Paris".into(), Err(false));
        assert!(app.own.zone.unsure.is_none());
        app.zone_read_started();
        app.zone_read(&first_read(Some("America/Chicago"), true));
        app.own.zone.retry_at = Some(Instant::now());
        app.retry_device_zone();
        app.check_device_zone(true);
        assert!(!app.own.zone.in_flight);
    }

    #[tokio::test]
    async fn a_retry_confirmed_by_a_read_stays_confirmed_after_a_later_read_of_another_zone() {
        let server = MockServer::start().await;
        let mut app = paris_sent_without_an_answer(&server).await;
        app.own.zone.retry_at = Some(Instant::now());
        app.retry_device_zone();
        assert!(app.own.zone.in_flight);
        // While the retry is on its way, a read shows Paris applied, then another device saves
        // Chicago and the next read shows it; the retry's answer is lost after that.
        app.zone_read_started();
        app.zone_read(&first_read(Some("Europe/Paris"), true));
        app.zone_read_started();
        app.zone_read(&first_read(Some("America/Chicago"), true));
        app.finish_time_zone("Europe/Paris".into(), Err(false));
        assert!(app.own.zone.unsure.is_none());
        app.own.zone.retry_at = Some(Instant::now());
        app.retry_device_zone();
        app.check_device_zone(true);
        assert!(!app.own.zone.in_flight);
    }

    #[tokio::test]
    async fn the_notice_of_an_own_menu_save_keeps_the_first_zone_notice_it_confirmed() {
        let server = MockServer::start().await;
        let (mut app, _events) = crate::ui::app::tests::api_test_app(&server.uri());
        app.own.zone.fixed = Some("Asia/Tokyo".into());
        app.own.network = true;
        app.zone_read(&first_read(None, true));
        app.finish_time_zone("Asia/Tokyo".into(), Err(false));
        assert!(app.notice.is_none());
        // Resuming notifications answers with the first zone applied: both are said, once.
        app.on_app_event(AppEvent::OwnSaved {
            seq: 0,
            action: crate::ui::app::presence::OwnAction::Resume,
            result: Ok(first_read(Some("Asia/Tokyo"), true)),
        });
        let notice = app.notice.as_ref().map(|(text, _)| text.clone()).unwrap();
        assert!(notice.contains("通知を再開しました"), "{notice}");
        assert!(notice.contains(&applied_notice("Asia/Tokyo")), "{notice}");
        // A later notice is not joined to it.
        app.notify("別の通知");
        assert_eq!(app.notice.as_ref().unwrap().0, "別の通知");
    }

    #[tokio::test]
    async fn a_key_pressed_after_the_first_zone_notice_does_not_carry_it() {
        let server = MockServer::start().await;
        let (mut app, _events) = crate::ui::app::tests::api_test_app(&server.uri());
        // The notice was shown by processing outside an answer (a read the tick handled, say).
        app.notify_zone(applied_notice("Asia/Tokyo"));
        // The next key's own notice is not joined to it.
        app.on_terminal_event(crossterm::event::Event::Key(
            crossterm::event::KeyEvent::new(
                crossterm::event::KeyCode::Char('Y'),
                crossterm::event::KeyModifiers::SHIFT,
            ),
        ));
        app.notify("絵文字を同期しています");
        assert_eq!(app.notice.as_ref().unwrap().0, "絵文字を同期しています");
    }

    #[tokio::test]
    async fn the_zone_the_device_went_back_to_is_sent_again_while_only_an_older_read_shows_it() {
        let server = MockServer::start().await;
        let mut app = paris_sent_without_an_answer(&server).await;
        // The device goes back to Tokyo, still shown from the read before Paris; that save's
        // answer is lost too. Paris may have landed, so Tokyo is sent again.
        app.own.zone.fixed = Some("Asia/Tokyo".into());
        app.own.zone.retry_at = Some(Instant::now());
        app.retry_device_zone();
        assert!(app.own.zone.in_flight);
        app.finish_time_zone("Asia/Tokyo".into(), Err(false));
        assert_eq!(app.own.zone.unsure.as_deref(), Some("Asia/Tokyo"));
        app.own.zone.retry_at = Some(Instant::now());
        app.retry_device_zone();
        assert!(app.own.zone.in_flight);
    }
}
