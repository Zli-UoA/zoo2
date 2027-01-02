//! 在席と通知の一時停止（docs/user-status.md の「在席の判定と配信」「本人メニューと通知の一時停止」）。
//!
//! - 自分の在席: 対話セッションが動く間（端末のフォーカスが外れても）30 秒ごとに
//!   `POST /api/presence/heartbeat` を送り、無操作 60 分までの残り秒数を添える。
//! - 相手の在席: 画面に出している相手（サイドバーの 1 対 1 DM、`U` の詳細）を、
//!   1 つの処理で 30 秒ごとにまとめて `POST /api/presence/query` で照会する。
//! - 本人メニュー（`A`）: 手動の離席・自動への復帰と、通知の一時停止・再開。

use std::{
    collections::{HashMap, HashSet},
    time::{Duration, Instant, SystemTime},
};

use jiff::{Timestamp, ToSpan, tz::TimeZone};

use super::status::{SAVE_TIMEOUT, SaveError};
use super::{App, AppEvent, KeyCode, KeyEvent, Mode, SidebarItem};
use crate::api::{MyProfile, PresenceRow, PresenceTarget, ProfileConflict};

/// 最終操作からこの時間が過ぎたら送信を止める（次の操作まで）。
pub(in crate::ui) const IDLE_LIMIT: Duration = Duration::from_secs(60 * 60);
/// heartbeat の間隔。
pub(in crate::ui) const HEARTBEAT_INTERVAL: Duration = Duration::from_secs(30);
/// サーバーが 1 回の heartbeat で在席を延ばす長さ。最後の成功からこれを過ぎたら
/// （ジョブの停止やスリープの後）、次の操作まで送信を再開しない。
pub(in crate::ui) const LEASE: Duration = Duration::from_secs(90);
/// 相手の照会の間隔と、失敗時に延ばす上限。
pub(in crate::ui) const QUERY_INTERVAL: Duration = Duration::from_secs(30);
pub(in crate::ui) const QUERY_MAX_DELAY: Duration = Duration::from_secs(5 * 60);
/// 対象が変わったときの追加の照会は、この間隔に 1 回まで。
pub(in crate::ui) const QUERY_CHANGE_GAP: Duration = Duration::from_secs(5);
/// 1 回の照会の対象の上限（サーバーと同じ）。
pub(in crate::ui) const QUERY_LIMIT: usize = 100;
/// 本人の設定の読み直しに失敗したときの待ち時間。
const PROFILE_RETRY: Duration = Duration::from_secs(60);
/// 本人の設定の取得の期限（認証の準備から本文まで）。
const PROFILE_TIMEOUT: Duration = Duration::from_secs(15);
/// 本人メニューの保存が 409 `profile_conflict` になったとき（Web の `userStatus.settingConflict`
/// と同じ）。別の端末の保存か、待つのをやめた自分の先の保存かは分からないため、原因を断定しない。
const OWN_CONFLICT_MESSAGE: &str = "保存されている設定が、表示していたものより新しくなっていました。今の設定を表示しています。もう一度選んでください";

/// 実効の在席。不明は `None` で表す（点を出さない）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(in crate::ui) enum Presence {
    Active,
    Away,
}

impl Presence {
    pub(in crate::ui) fn parse(value: &str) -> Option<Self> {
        match value {
            "active" => Some(Presence::Active),
            "away" => Some(Presence::Away),
            _ => None,
        }
    }

    /// 一覧に添える記号。
    pub(in crate::ui) fn mark(self) -> &'static str {
        match self {
            Presence::Active => "●",
            Presence::Away => "○",
        }
    }

    pub(in crate::ui) fn label(self) -> &'static str {
        match self {
            Presence::Active => "アクティブ",
            Presence::Away => "離席中",
        }
    }
}

fn elapsed(since: SystemTime, now: SystemTime) -> Duration {
    // 時計が戻ったときは 0 とみなす。
    now.duration_since(since).unwrap_or(Duration::ZERO)
}

/// 認証の準備を待った後、`now` に heartbeat を送るなら残り秒数を返す。待つ間に無操作 60 分か、
/// 最後に受理された送信 `last_success` からの 90 秒を過ぎていたら None（送らない。古い active で
/// リースを延ばさず、次の操作で再開する）。期限の後の操作は `Heartbeat::input` が
/// `last_success` を消すので送る。
pub(in crate::ui) fn send_now(
    last_input: SystemTime,
    last_success: Option<SystemTime>,
    now: SystemTime,
) -> Option<u32> {
    if elapsed(last_input, now) >= IDLE_LIMIT
        || last_success.is_some_and(|at| elapsed(at, now) > LEASE)
    {
        return None;
    }
    Some(remaining_at(last_input, now))
}

/// 最後の操作 `last_input` から、`now` に送る heartbeat の無操作 60 分までの残り秒数（1..=3600）。
pub(in crate::ui) fn remaining_at(last_input: SystemTime, now: SystemTime) -> u32 {
    (IDLE_LIMIT.saturating_sub(elapsed(last_input, now)))
        .as_secs()
        .clamp(1, IDLE_LIMIT.as_secs()) as u32
}

/// 自分の heartbeat の送信判定。時刻は壁時計（スリープ中も進む）で数える。
#[derive(Debug)]
pub(in crate::ui) struct Heartbeat {
    last_input: SystemTime,
    last_attempt: Option<SystemTime>,
    /// 最後に受理された heartbeat を送った時刻。サーバーの期限はこの時刻から数える
    /// （応答を処理した時刻ではない）。
    last_success: Option<SystemTime>,
    /// 送信中の heartbeat を送った時刻。
    in_flight: Option<SystemTime>,
    /// 送信中の heartbeat がサーバーで延ばす長さ（送った残り秒数と 90 秒の短い方）。
    extension: Duration,
    /// 最後に終えた送信の応答が、その延長の切れる前に届いたか。
    answered_in_time: bool,
    /// 無操作 60 分か、最後の成功から 90 秒を過ぎて止めた。次の操作で再開する。
    halted: bool,
    /// 間隔を待たずに送る（「アクティブに変更」の直後）。送信中なら、その完了後に送る。
    forced: bool,
    /// 送信中のものが `forced` で始めた送信か。本人の操作から送るので、前の成功からの 90 秒では
    /// 止めない（スリープをまたいだ古い成功や、期限の直前の「アクティブに変更」）。
    sending_forced: bool,
}

impl Heartbeat {
    /// 起動を最初の操作として数える。
    pub(in crate::ui) fn new(now: SystemTime) -> Self {
        Self {
            last_input: now,
            last_attempt: None,
            last_success: None,
            in_flight: None,
            extension: LEASE,
            answered_in_time: false,
            halted: false,
            forced: false,
            sending_forced: false,
        }
    }

    /// 送信を止めている、または次の判定で止める状態か（無操作 60 分・最後の成功から 90 秒超）。
    fn lapsed(&self, now: SystemTime) -> bool {
        self.halted
            || elapsed(self.last_input, now) >= IDLE_LIMIT
            || self.last_success.is_some_and(|at| elapsed(at, now) > LEASE)
    }

    /// 本人の操作（キー・貼り付け・マウス）。止めていた（止めるはずだった）なら、
    /// tick を待たずに直ちに送れるようにし、true を返す。
    pub(in crate::ui) fn input(&mut self, now: SystemTime) -> bool {
        let lapsed = self.lapsed(now);
        if lapsed {
            self.halted = false;
            self.last_attempt = None;
            self.last_success = None;
            // A request sent before the lapse (a sleep with it in flight) is still out: its
            // success would bring back the old send time and halt again. Send once more right
            // after it finishes, past the interval and the lapse.
            if self.in_flight.is_some() {
                self.forced = true;
            }
        }
        self.last_input = now;
        lapsed
    }

    /// サーバーの在席の期限が切れているか（成功がない、または最後の成功から 90 秒超）。
    pub(in crate::ui) fn lease_over(&self, now: SystemTime) -> bool {
        self.last_success.is_none_or(|at| elapsed(at, now) > LEASE)
    }

    /// 「アクティブに変更」: その操作を起点に数え直し、間隔を待たずに送る。
    pub(in crate::ui) fn wake(&mut self, now: SystemTime) {
        let _ = self.input(now);
        self.forced = true;
    }

    /// 送るなら無操作 60 分までの残り秒数（1..=3600）を返し、送信中にする。
    pub(in crate::ui) fn start(&mut self, now: SystemTime) -> Option<u32> {
        if self.in_flight.is_some() {
            return None;
        }
        if !self.forced {
            if self.lapsed(now) {
                self.halted = true;
            }
            if self.halted
                || self
                    .last_attempt
                    .is_some_and(|at| elapsed(at, now) < HEARTBEAT_INTERVAL)
            {
                return None;
            }
        }
        let remaining = remaining_at(self.last_input, now);
        self.sending_forced = self.forced;
        self.forced = false;
        self.in_flight = Some(now);
        self.extension = Duration::from_secs(u64::from(remaining)).min(LEASE);
        self.last_attempt = Some(now);
        Some(remaining)
    }

    /// 最後の操作の時刻（送信の残り秒数を、実際に送る時刻で数え直すため）。
    pub(in crate::ui) fn last_input(&self) -> SystemTime {
        self.last_input
    }

    /// 実際に送る時刻にリースを確かめ直す起点（最後に受理された送信の時刻）。本人の操作から
    /// 始めた送信（`forced`）は、前の成功からの 90 秒では止めないので None。
    pub(in crate::ui) fn lease_for_send(&self) -> Option<SystemTime> {
        if self.sending_forced {
            None
        } else {
            self.last_success
        }
    }

    /// 認証を待つ間に期限が切れ、送らなかった。送信中を終え、切れていれば次の操作まで止める。
    pub(in crate::ui) fn skip(&mut self, now: SystemTime) {
        self.in_flight = None;
        if !self.forced && self.lapsed(now) {
            self.halted = true;
        }
    }

    /// 送信の完了。受理された送信のリースが今も残っているか（応答の在席を表示してよいか）を返す。
    /// スリープなどで送信から 90 秒を過ぎて届いた応答は、サーバーではもう切れている。
    /// `sent` は認証の準備を待った後に実際に送った時刻と残り秒数（送る前に失敗したら None）。
    /// サーバーの期限・延長と次の定期の送信は、`start` の時刻ではなくこの時刻から数える。
    pub(in crate::ui) fn finish(
        &mut self,
        now: SystemTime,
        sent: Option<(SystemTime, u32)>,
        ok: bool,
    ) -> bool {
        let Some(started) = self.in_flight.take() else {
            return false;
        };
        let sent = match sent {
            Some((at, seconds)) => {
                self.extension = Duration::from_secs(u64::from(seconds)).min(LEASE);
                if self.last_attempt.is_none_or(|last| last < at) {
                    self.last_attempt = Some(at);
                }
                at.max(started)
            }
            None => started,
        };
        self.answered_in_time = ok && elapsed(sent, now) <= self.extension;
        if !ok {
            return false;
        }
        if self.last_success.is_none_or(|at| at < sent) {
            self.last_success = Some(sent);
        }
        elapsed(sent, now) <= LEASE
    }

    pub(in crate::ui) fn halted(&self) -> bool {
        self.halted
    }

    /// 最後に終えた送信の応答が、その送信の延長（送った残り秒数と 90 秒の短い方）が切れる前に
    /// 届いたか。切れた後の応答は、その間に読んだ自動の離席より古いことがあるので表示に使わない。
    pub(in crate::ui) fn answered_in_time(&self) -> bool {
        self.answered_in_time
    }
}

/// 照会の対象を、優先順のまま重複を除き、自分を除いて上限までにする。
pub(in crate::ui) fn batch(
    targets: impl IntoIterator<Item = PresenceTarget>,
    me: &str,
) -> Vec<PresenceTarget> {
    let mut seen = HashSet::new();
    targets
        .into_iter()
        .filter(|target| target.user_id != me && seen.insert(target.user_id.clone()))
        .take(QUERY_LIMIT)
        .collect()
}

/// 相手の在席の照会。セッションで 1 つだけ持つ。
#[derive(Debug)]
pub(in crate::ui) struct Presences {
    states: HashMap<String, Presence>,
    /// 最後に照会した対象。
    asked: Vec<PresenceTarget>,
    in_flight: bool,
    next: Option<Instant>,
    delay: Duration,
    last_start: Option<Instant>,
    seq: u64,
    /// 接続が切れている（heartbeat が届かなかった）間。
    offline: bool,
    /// 照会中の要求。前面から外れたときと切断で中止する（応答を使わないだけでなく、通信も
    /// 止め、復帰後の照会と並べない）。
    task: Option<tokio::task::AbortHandle>,
}

impl Default for Presences {
    fn default() -> Self {
        Self {
            states: HashMap::new(),
            asked: Vec::new(),
            in_flight: false,
            next: None,
            delay: QUERY_INTERVAL,
            last_start: None,
            seq: 0,
            offline: false,
            task: None,
        }
    }
}

impl Presences {
    pub(in crate::ui) fn get(&self, user_id: &str) -> Option<Presence> {
        self.states.get(user_id).copied()
    }

    /// 照会するなら番号と対象を返す。`targets` は `batch` 済みのもの。
    pub(in crate::ui) fn start(
        &mut self,
        now: Instant,
        targets: Vec<PresenceTarget>,
    ) -> Option<(u64, Vec<PresenceTarget>)> {
        // 接続が切れている間は、期限が来ても対象が増えても読まない（heartbeat が届くまで）。
        if self.in_flight || self.offline || targets.is_empty() {
            return None;
        }
        let due = self.next.is_none_or(|next| now >= next);
        // 対象の追加は 5 秒に 1 回まで。失敗で間隔を延ばしている間は待つ。
        let changed = targets.iter().any(|target| !self.asked.contains(target))
            && self.delay == QUERY_INTERVAL
            && self
                .last_start
                .is_none_or(|at| now.duration_since(at) >= QUERY_CHANGE_GAP);
        if !due && !changed {
            return None;
        }
        self.in_flight = true;
        self.last_start = Some(now);
        self.seq += 1;
        self.asked = targets.clone();
        Some((self.seq, targets))
    }

    /// 結果を反映する。失敗したら対象を不明にし、間隔を倍にする（5 分まで）。
    pub(in crate::ui) fn finish(
        &mut self,
        now: Instant,
        seq: u64,
        result: Result<Vec<PresenceRow>, ()>,
    ) {
        if seq != self.seq || !self.in_flight {
            return;
        }
        self.in_flight = false;
        self.task = None;
        // 今の対象にない相手の値は捨てる（次に出したときに古い値を見せない）。
        let asked: HashSet<&str> = self.asked.iter().map(|t| t.user_id.as_str()).collect();
        self.states.clear();
        match result {
            Ok(rows) => {
                self.delay = QUERY_INTERVAL;
                // 結果にない相手（存在しない・閲覧できない）は不明。
                for row in rows {
                    if let (true, Some(presence)) = (
                        asked.contains(row.user_id.as_str()),
                        Presence::parse(&row.presence),
                    ) {
                        self.states.insert(row.user_id, presence);
                    }
                }
            }
            Err(()) => {
                self.delay = (self.delay * 2).min(QUERY_MAX_DELAY);
            }
        }
        self.next = Some(now + self.delay);
    }

    /// 今の対象（`batch` 済み）にいない相手を忘れる。表示を閉じた相手は不明に戻し、閉じる前に
    /// 始めた照会の応答も使わない（同じ相手を開き直したら、その後に始めた照会で読む）。
    pub(in crate::ui) fn retarget(&mut self, targets: &[PresenceTarget]) {
        let shown: HashSet<&str> = targets.iter().map(|t| t.user_id.as_str()).collect();
        self.states.retain(|user, _| shown.contains(user.as_str()));
        self.asked.retain(|t| shown.contains(t.user_id.as_str()));
    }

    /// 照会の要求を始めた。
    pub(in crate::ui) fn track(&mut self, task: tokio::task::AbortHandle) {
        self.task = Some(task);
    }

    /// 照会中の要求を中止し、その応答を使わない。
    fn cancel(&mut self) {
        if let Some(task) = self.task.take() {
            task.abort();
        }
        if self.in_flight {
            self.in_flight = false;
            self.seq += 1;
        }
    }

    /// 前面から外れた。照会中の要求を中止する（復帰後に始めた照会の応答だけを使う）。
    pub(in crate::ui) fn pause(&mut self) {
        self.cancel();
    }

    /// 前面に戻ったら、待たずに読み直す（失敗で延ばした間隔は保つ）。
    pub(in crate::ui) fn wake(&mut self) {
        if self.delay == QUERY_INTERVAL {
            self.next = None;
        }
    }

    /// 接続が切れた（heartbeat が届かなかった）。照会の最中でなくても、切断前の値を点のまま
    /// 残さないよう相手を全員不明にする。照会中の応答は使わない。
    pub(in crate::ui) fn disconnected(&mut self) {
        self.states.clear();
        self.cancel();
        self.offline = true;
    }

    /// 接続が戻った（heartbeat が届いた）。切断中に不明にした相手を、次の tick で読み直す。
    /// 接続が戻った（heartbeat が届いた）。切れていたなら true。
    pub(in crate::ui) fn reconnected(&mut self) -> bool {
        let was_offline = std::mem::take(&mut self.offline);
        if was_offline {
            self.delay = QUERY_INTERVAL;
            self.next = None;
        }
        was_offline
    }

    #[cfg(test)]
    pub(in crate::ui) fn delay(&self) -> Duration {
        self.delay
    }
}

/// 本人メニューの操作。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum OwnAction {
    /// 手動の離席。
    Away,
    /// 自動判定に戻す（「アクティブに変更」）。
    Auto,
    /// 通知を分だけ止める。
    Pause(i64),
    Resume,
}

impl OwnAction {
    pub(in crate::ui) fn label(self) -> &'static str {
        match self {
            OwnAction::Away => "ログイン状態を離席中に変更",
            OwnAction::Auto => "アクティブに変更",
            OwnAction::Pause(30) => "通知を一時停止: 30分",
            OwnAction::Pause(60) => "通知を一時停止: 1時間",
            OwnAction::Pause(_) => "通知を一時停止: 2時間",
            OwnAction::Resume => "通知を再開",
        }
    }
}

/// 本人メニューの状態。
#[derive(Debug, Default)]
pub(in crate::ui) struct OwnMenu {
    /// 選んでいる操作。選択肢が変わっても（通知の停止が切れて「通知を再開」が消える、別の
    /// 端末で手動の離席が変わる）、番号ではなく操作で覚え、別の操作を実行しない。
    pub(in crate::ui) choice: Option<OwnAction>,
    /// 保存中。メニューを閉じても応答が来るまで続け、その間は次の保存を送らない。
    pub(in crate::ui) busy: bool,
    pub(in crate::ui) error: Option<String>,
    /// 開いた時点（読めていなければ最初に読めた時点、409 で今の設定を示した後はその時点）の
    /// 本人の設定の版。保存の `base_rev` にする。開いている間に別の端末の保存を読んでいても、
    /// 見ていた版から送るので、新しい設定（延ばした停止など）を黙って打ち消さず 409 になる。
    pub(in crate::ui) rev: Option<i64>,
    seq: u64,
    /// テストで短くする保存の上限。None なら [`SAVE_TIMEOUT`]。
    pub(in crate::ui) save_timeout: Option<Duration>,
}

impl OwnMenu {
    /// 選んでいる操作の位置（開く前の既定は先頭）。選んだ操作が選択肢から消えていれば None。
    pub(in crate::ui) fn selected(&self, actions: &[OwnAction]) -> Option<usize> {
        match self.choice {
            None => (!actions.is_empty()).then_some(0),
            Some(choice) => actions.iter().position(|action| *action == choice),
        }
    }
}

/// 自分の在席と通知の一時停止。
#[derive(Debug)]
pub(in crate::ui) struct Own {
    pub(in crate::ui) heartbeat: Heartbeat,
    pub(in crate::ui) presences: Presences,
    pub(in crate::ui) menu: OwnMenu,
    /// 自分の実効の在席（heartbeat の応答か本人の設定から）。
    pub(in crate::ui) presence: Option<Presence>,
    /// 手動で離席にしているか。未取得なら None。
    pub(in crate::ui) manual_away: Option<bool>,
    pub(in crate::ui) dnd_until: Option<Timestamp>,
    /// 本人の設定の世代。保存のたびに進め、古い取得や heartbeat の応答で上書きしない。
    generation: u64,
    /// 本人の設定を読む時刻。None なら次の復帰まで読まない。
    pub(super) profile_due: Option<Instant>,
    pub(super) profile_in_flight: bool,
    /// 最後の取得が失敗した。
    profile_failed: bool,
    /// 取得中に、読み直しを求められた（接続の復帰・メニュー・前面への復帰）。取得の完了時に、
    /// その時点で古いかを判断して、もう 1 回読む。
    profile_again: bool,
    /// 最後に読んだ（または保存の応答で受け取った）本人のプロフィール。Shape に自分の行が
    /// ないとき、ステータスの編集はこれを使い、同じものを取り直さない。
    pub(in crate::ui) profile: Option<MyProfile>,
    /// 知っている最も新しい本人のプロフィールの版（`profile_rev`）。本人メニューの保存で
    /// `base_rev` として送り、これより古い取得の応答は使わない。旧サーバーでは None。
    pub(in crate::ui) rev: Option<i64>,
    /// 名簿 Shape の自分の行で、読み直しを決めた最後の版（同じ版で何度も読まない）。
    shape_rev: Option<i64>,
    /// 受理された heartbeat の数と、取得中の本人の設定を読み始めた時点の数。読み始めた後の
    /// heartbeat の在席を、古い設定の在席で上書きしない。
    beats: u64,
    profile_beats: u64,
    /// この端末の送信が止まって自分の点を不明にした（手動の離席中は、離席のまま示した）回数と、
    /// 読み始めた時点の数。読み始めた後に不明にしていたら、取得の自動の在席で点を付けない。
    /// 取得が手動の離席を終えていても、離席の点を残さず不明にする。
    cleared: u64,
    profile_cleared: u64,
    /// 「アクティブに変更」の直後の heartbeat の結果を通知する（その世代の応答だけ）。
    confirm_auto: Option<u64>,
    /// 在席の送信・照会と本人の設定の取得をするか。単体テストでは、要求を数えるほかの
    /// テストに混ざらないよう既定で止め、在席のテストだけで有効にする。
    pub(in crate::ui) network: bool,
    /// タイムゾーンの自動設定（docs/user-status.md）。
    pub(in crate::ui) zone: super::zone::ZoneSync,
    /// テストで短くする本人の設定の取得の期限。None なら [`PROFILE_TIMEOUT`]。
    pub(in crate::ui) profile_timeout: Option<Duration>,
}

impl Default for Own {
    fn default() -> Self {
        Self {
            heartbeat: Heartbeat::new(SystemTime::now()),
            presences: Presences::default(),
            menu: OwnMenu::default(),
            presence: None,
            manual_away: None,
            dnd_until: None,
            generation: 0,
            profile_due: Some(Instant::now()),
            profile_in_flight: false,
            profile_failed: false,
            profile_again: false,
            profile: None,
            beats: 0,
            profile_beats: 0,
            cleared: 0,
            profile_cleared: 0,
            rev: None,
            shape_rev: None,
            confirm_auto: None,
            network: !cfg!(test),
            zone: Default::default(),
            profile_timeout: None,
        }
    }
}

impl Own {
    /// `now` に通知を止めていれば、その期限。
    pub(in crate::ui) fn dnd_at(&self, now: Timestamp) -> Option<Timestamp> {
        self.dnd_until.filter(|until| *until > now)
    }

    /// 本人メニューの選択肢。
    pub(in crate::ui) fn actions(&self, now: Timestamp) -> Vec<OwnAction> {
        let mut actions = vec![if self.manual_away == Some(true) {
            OwnAction::Auto
        } else {
            OwnAction::Away
        }];
        actions.extend([
            OwnAction::Pause(30),
            OwnAction::Pause(60),
            OwnAction::Pause(120),
        ]);
        if self.dnd_at(now).is_some() {
            actions.push(OwnAction::Resume);
        }
        actions
    }

    /// 本人の設定の取得を始めた時点を覚える（その後の heartbeat と点の不明を、取得より新しく扱う）。
    pub(in crate::ui) fn mark_read_start(&mut self) {
        self.profile_beats = self.beats;
        self.profile_cleared = self.cleared;
    }

    /// `profile` の版が、知っている版より古くないか。版が分からなければ `fallback`（旧サーバー）。
    pub(super) fn fresh(&self, profile: &MyProfile, fallback: bool) -> bool {
        match (profile.profile_rev, self.rev) {
            (Some(rev), Some(known)) => rev >= known,
            (Some(_), None) => true,
            (None, _) => fallback,
        }
    }

    /// 応答の本人のプロフィールを、知っている値として覚える。
    fn remember(&mut self, profile: &MyProfile) {
        self.profile = Some(profile.clone());
        if let Some(rev) = profile.profile_rev {
            self.rev = Some(self.rev.map_or(rev, |known| known.max(rev)));
        }
    }

    /// `keep_presence`: 読み始めた後に heartbeat が受理されたので、その在席を残す。
    fn apply_profile(&mut self, profile: &MyProfile, keep_presence: bool) {
        if let Some(value) = profile.presence_override.as_deref() {
            self.manual_away = Some(value == "away");
        }
        if self.manual_away == Some(true) {
            self.presence = Some(Presence::Away);
        } else if !keep_presence
            && let Some(presence) = profile.presence.as_deref().and_then(Presence::parse)
        {
            // 接続が切れている（heartbeat が届かない）間は、保存・409・取得の応答でも自動の点を
            // 戻さない（不明のまま）。手動の設定・通知の一時停止・版は使う。
            self.presence = (!self.presences.offline).then_some(presence);
        }
        self.dnd_until = profile
            .dnd_until
            .as_deref()
            .and_then(|value| value.parse::<Timestamp>().ok());
    }
}

/// 通知の一時停止の期限を端末の時刻で「HH:MM」にする。
pub(in crate::ui) fn clock_label(at: Timestamp) -> String {
    at.to_zoned(TimeZone::system())
        .strftime("%H:%M")
        .to_string()
}

impl App {
    /// 端末のキー・貼り付け・マウスの操作。
    pub(super) fn record_input(&mut self) {
        if self.own.heartbeat.input(SystemTime::now()) {
            // 期限が切れていた。送信が成功するまで、自分の点は不明にする。
            self.forget_own_presence();
        }
        self.poll_heartbeat();
        self.check_device_zone(false);
    }

    /// この端末の在席の報告が止まった・失効したとき。他の端末が動いているかもしれないので、
    /// 自分の点は不明にする。手動の離席は全端末で維持するので、離席のまま示す。
    fn forget_own_presence(&mut self) {
        if self.own.presence.is_none() {
            return;
        }
        // 不明は、取得中の本人の設定より新しい。その応答の自動の在席で点をまた付けない。手動の
        // 離席中は離席のまま示すが、取得がその離席を終えていたら不明にする。
        self.own.cleared += 1;
        if self.own.manual_away != Some(true) {
            self.own.presence = None;
        }
    }

    /// ステータスの保存の応答（409 の今の値を含む）。応答は本人のプロフィール全体なので、在席の
    /// 設定と通知の一時停止もこの版に合わせる（次の本人メニューの保存が、自分の保存で 409 に
    /// ならないように）。
    pub(super) fn learn_own_profile(&mut self, profile: &MyProfile) {
        self.zone_saved(profile);
        if self.own.fresh(profile, true) {
            // A heartbeat sent before this answer may carry an older manual setting.
            self.own.generation += 1;
            self.own.apply_profile(profile, true);
            self.own.remember(profile);
        }
    }

    /// 毎 tick の在席の処理。
    pub(super) fn poll_presence(&mut self) {
        if !self.own.network {
            return;
        }
        self.poll_heartbeat();
        self.retry_device_zone();
        self.poll_own_profile();
        if self.terminal_active {
            self.poll_presence_query();
        }
    }

    fn poll_heartbeat(&mut self) {
        if !self.own.network {
            return;
        }
        if self.own.heartbeat.start(SystemTime::now()).is_none() {
            // この端末の送信が止まったら、自分の点は不明にする（他の端末が動いている
            // かもしれないため、アクティブのまま残さない）。手動の離席は維持する。
            if self.own.heartbeat.halted() {
                self.forget_own_presence();
            }
            return;
        }
        let generation = self.own.generation;
        let api = self.api.clone();
        let tx = self.app_tx.clone();
        // 残り秒数と期限は、認証の準備（トークンの更新）を待った後に実際に送る時刻で数える。
        // 待つ間にリースが切れていたら送らない。
        let last_input = self.own.heartbeat.last_input();
        let last_success = self.own.heartbeat.lease_for_send();
        tokio::spawn(async move {
            let (sent, result) = api
                .presence_heartbeat(move |at| send_now(last_input, last_success, at))
                .await;
            let result = match result {
                Ok(Some(reply)) => Ok(reply),
                Ok(None) => {
                    let _ = tx.send(AppEvent::HeartbeatSkipped { generation });
                    return;
                }
                Err(_) => Err(()),
            };
            let _ = tx.send(AppEvent::HeartbeatDone {
                generation,
                sent,
                result,
            });
        });
    }

    /// 認証を待つ間に期限が切れて送らなかった。止めたなら自分の点を不明にする（手動の離席は
    /// 維持する）。送信中に頼まれた「アクティブに変更」は続けて送る。
    pub(super) fn skip_heartbeat(&mut self, generation: u64) {
        self.own.heartbeat.skip(SystemTime::now());
        if self.own.heartbeat.halted() {
            self.forget_own_presence();
        }
        // 「アクティブに変更」の送信は期限では止めないが、待っている知らせは残さない。送らな
        // かったのが変更より前に始めた送信なら、変更の後の送信の結果を待つ。
        if self.own.confirm_auto == Some(generation) {
            self.own.confirm_auto = None;
            self.notify("自動判定に戻しましたが、在席を更新できませんでした".to_owned());
        }
        self.poll_heartbeat();
    }

    pub(super) fn finish_heartbeat(
        &mut self,
        generation: u64,
        sent: Option<(SystemTime, u32)>,
        result: Result<crate::api::HeartbeatReply, ()>,
    ) {
        let now = SystemTime::now();
        let alive = self.own.heartbeat.finish(now, sent, result.is_ok());
        if result.is_ok() {
            // 表示に使える応答だけを、取得中の本人の設定より新しいものとして数える（延長の
            // 切れた後に届いた応答で、その取得が読んだ自動の離席を捨てさせない）。
            if alive && self.own.heartbeat.answered_in_time() {
                self.own.beats += 1;
            }
            // 接続が戻ったら、分からないままの本人の設定を読み直す（Web の online と同じ）。
            if self.own.presences.reconnected() {
                self.retry_own_profile();
            }
        } else {
            // Web の offline と同じく、相手の在席も不明にする（戻ったら読み直す）。
            self.own.presences.disconnected();
        }
        if !alive && self.own.heartbeat.lease_over(now) {
            // 失敗したか、送信から 90 秒を過ぎて届いた応答。サーバーではもう切れているので
            // アクティブには戻さない。
            self.forget_own_presence();
            // 受理された応答が期限の後に届いた（両方を送ったままスリープした）なら、不明は
            // 期限の前に始めた本人の設定の取得より新しい。その取得の古い active を使わせない。
            // 短い延長が切れただけで表示に使わない応答は、ここでは数えない。
            if result.is_ok() {
                self.own.beats += 1;
            }
        }
        // 延長の切れた後に届いた応答は、その間に読んだ本人の設定（自動の離席）を上書きしない。
        if alive
            && self.own.heartbeat.answered_in_time()
            && generation == self.own.generation
            && let Ok(reply) = &result
            && let Some(manual) = reply.presence.as_deref().and_then(Presence::parse)
        {
            // `presence` は手動の離席中（他の端末で設定した場合も）だけ away。点は実効の在席
            // （行ロックを待つ間に期限が切れた自動の離席も away）。旧サーバーは `presence` だけ。
            let shown = reply
                .effective_presence
                .as_deref()
                .and_then(Presence::parse)
                .unwrap_or(manual);
            self.own.presence = Some(shown);
            self.own.manual_away = Some(manual == Presence::Away);
        }
        if self.own.confirm_auto == Some(generation) {
            self.own.confirm_auto = None;
            self.notify(match result {
                Ok(_) => "ログイン状態をアクティブにしました".to_owned(),
                Err(()) => "自動判定に戻しましたが、在席を更新できませんでした".to_owned(),
            });
        }
        // 送信中に待たせた「アクティブに変更」の送信を続けて送る。
        self.poll_heartbeat();
    }

    /// 本人の設定（手動の離席・通知の一時停止）を、起動時と前面への復帰時に読む。
    fn poll_own_profile(&mut self) {
        let now = Instant::now();
        // 名簿 Shape の自分の行が知っている版より新しい（別の端末の保存）。Shape には手動の離席と
        // 通知の一時停止がないので、本人のプロフィールを 1 回読む（取得中なら、その後に読む）。
        if let (Some(shape), Some(known)) = (
            self.store.user(&self.me.id).map(|user| user.profile_rev),
            self.own.rev,
        ) && shape > known
            && self.own.shape_rev.is_none_or(|asked| asked < shape)
        {
            self.own.shape_rev = Some(shape);
            self.own.profile_due = Some(now);
        }
        if self.own.profile_in_flight || self.own.profile_due.is_none_or(|due| now < due) {
            return;
        }
        // 成功したら、次の復帰まで読まない。
        self.own.profile_due = None;
        self.own.profile_in_flight = true;
        self.own.mark_read_start();
        self.zone_read_started();
        let generation = self.own.generation;
        let api = self.api.clone();
        let tx = self.app_tx.clone();
        let limit = self.own.profile_timeout.unwrap_or(PROFILE_TIMEOUT);
        tokio::spawn(async move {
            // 認証の準備（トークンの更新待ち）から本文を読み終えるまでを 15 秒で打ち切る（Web と
            // 同じ）。期限切れも失敗として扱い、取得中の状態を残さない。
            let result = match tokio::time::timeout(limit, api.my_profile()).await {
                Ok(result) => result.map_err(|err| err.to_string()),
                Err(_) => Err("応答がありません".to_owned()),
            };
            let _ = tx.send(AppEvent::OwnProfileLoaded { generation, result });
        });
    }

    pub(super) fn finish_own_profile(
        &mut self,
        generation: u64,
        result: Result<MyProfile, String>,
    ) {
        self.own.profile_in_flight = false;
        self.own.profile_failed = result.is_err();
        match &result {
            Ok(profile) => {
                // 読み始めた後に保存が確定していたら、版が古いので使わない（旧サーバーでは、
                // 読み始めた後に本人メニューで保存していたら使わない）。
                if self.own.fresh(profile, generation == self.own.generation) {
                    // 読み始めた後に受理された heartbeat の在席は残す。ただし、表示している設定
                    // より新しい版が手動の離席を終えていたら（別の端末で自動判定に戻した）、
                    // その離席から来ていた点も古いので、読んだ在席を使う。手動の設定は版が新しい
                    // かぎり、常に読んだものを使う（`apply_profile`）。
                    let newer = match (profile.profile_rev, self.own.rev) {
                        (Some(rev), Some(known)) => rev > known,
                        (Some(_), None) => true,
                        (None, _) => false,
                    };
                    let ended_away = newer
                        && self.own.manual_away == Some(true)
                        && profile.presence_override.as_deref() == Some("auto");
                    let after_beat = self.own.beats != self.own.profile_beats;
                    let keep_presence = after_beat && !ended_away;
                    let manual = self.own.manual_away;
                    let lamp = self.own.presence;
                    self.own.apply_profile(profile, keep_presence);
                    if after_beat && !newer {
                        // 同じ版（または版のない旧サーバー）の取得は、読み始めた後に受理された
                        // heartbeat より古い。その heartbeat の手動の設定と点をどちらも戻さない
                        // （取得の手動の離席で点だけ away にすると、メニューと食い違う）。
                        self.own.manual_away = manual;
                        self.own.presence = lamp;
                    } else if newer
                        && self.own.manual_away.is_some()
                        && self.own.manual_away != Some(manual.unwrap_or(false))
                    {
                        // 新しい版が手動の設定を変えた（別の端末の保存）。それより前に送った
                        // heartbeat の応答は古い設定から答えるので、表示に使わない。最初の取得
                        // でも、まだ何も示していなければ自動判定として比べる（起動時に送った
                        // heartbeat の応答が、取得の見つけた手動の離席を戻さない）。
                        self.own.generation += 1;
                    }
                    if self.own.cleared != self.own.profile_cleared
                        && self.own.manual_away != Some(true)
                    {
                        self.own.presence = None;
                    }
                    self.own.remember(profile);
                    // 読めないまま開いたメニューは、最初に読めた設定を示し始める。
                    if self.mode == Mode::OwnMenu && self.own.menu.rev.is_none() {
                        self.own.menu.rev = self.own.rev;
                    }
                }
                // 起動と再開で読んだ設定から、OS のタイムゾーンを確かめる。
                self.zone_read(profile);
            }
            Err(_) => self.own.profile_due = Some(Instant::now() + PROFILE_RETRY),
        }
        // 取得中に読み直しを求められていたら、この取得の後で古いか（失敗した、まだ読めていない、
        // 名簿 Shape に自分の行がない）を判断して、もう 1 回読む。
        if std::mem::take(&mut self.own.profile_again) && self.own_profile_stale() {
            self.own.profile_due = Some(Instant::now());
        }
        // この取得を待っているステータスの編集を開く。
        self.finish_own_status(result);
    }

    /// 本人の設定が古いかもしれないか。最後の取得が失敗したか、まだ読めていないか、名簿 Shape に
    /// 自分の行がない（別の端末の保存を版で知れない）。
    fn own_profile_stale(&self) -> bool {
        self.own.profile_failed
            || self.own.profile.is_none()
            || self.store.user(&self.me.id).is_none()
    }

    /// 接続が戻ったとき。古いかもしれない本人の設定を読み直す（取得中なら、その完了後に判断する）。
    fn retry_own_profile(&mut self) {
        if self.own.profile_in_flight {
            self.own.profile_again = true;
        } else if self.own_profile_stale() {
            self.own.profile_due = Some(Instant::now());
        }
    }

    /// 本人のプロフィールを今すぐ読む。取得中なら、その完了後に、古ければもう 1 回読む
    /// （要求は 1 つだけ）。
    pub(super) fn load_own_profile(&mut self) {
        if self.own.profile_in_flight {
            self.own.profile_again = true;
        } else {
            self.own.profile_due = Some(Instant::now());
            self.poll_own_profile();
        }
    }

    /// 前面に戻ったとき。相手の照会と本人の設定を読み直す（取得中なら、その完了後に、古ければ
    /// もう 1 回読む）。
    pub(super) fn wake_presence(&mut self) {
        self.own.presences.wake();
        if self.own.profile_in_flight {
            self.own.profile_again = true;
        } else {
            self.own.profile_due = Some(Instant::now());
        }
    }

    /// 画面に出している相手。`U` の詳細、サイドバーで見えている 1 対 1 DM、スクロールの外の DM の順。
    /// 100 人を超えると、画面外の DM が見えている行の席を取らない。
    pub(in crate::ui) fn presence_targets(&self) -> Vec<PresenceTarget> {
        let mut dms: Vec<PresenceTarget> = Vec::new();
        for item in self.sidebar_items() {
            let (SidebarItem::Channel(id) | SidebarItem::Pinned(id)) = item else {
                continue;
            };
            if let Some(peer) = self
                .store
                .channel(&id)
                .and_then(|channel| self.store.dm_peer(channel, &self.me.id))
            {
                dms.push(PresenceTarget {
                    user_id: peer.to_owned(),
                    channel_id: Some(id),
                });
            }
        }
        let mut targets = Vec::new();
        if let Mode::UserDetail { user_id } = &self.mode {
            // ゲストは共有するチャンネルを添える。DM があればそれを、なければ開いているチャンネル。
            let channel_id = dms
                .iter()
                .find(|dm| &dm.user_id == user_id)
                .and_then(|dm| dm.channel_id.clone())
                .or_else(|| self.current.clone());
            targets.push(PresenceTarget {
                user_id: user_id.clone(),
                channel_id,
            });
        }
        // 安定な並べ替え: 見えている行が先、それぞれの中はサイドバーの順。
        dms.sort_by_key(|dm| {
            !dm.channel_id
                .as_ref()
                .is_some_and(|id| self.sidebar_visible.contains(id))
        });
        targets.extend(dms);
        batch(targets, &self.me.id)
    }

    fn poll_presence_query(&mut self) {
        let targets = self.presence_targets();
        self.own.presences.retarget(&targets);
        let Some((seq, targets)) = self.own.presences.start(Instant::now(), targets) else {
            return;
        };
        let api = self.api.clone();
        let tx = self.app_tx.clone();
        let task = tokio::spawn(async move {
            let result = api.query_presence(&targets).await.map_err(|_| ());
            let _ = tx.send(AppEvent::PresenceQueried { seq, result });
        });
        self.own.presences.track(task.abort_handle());
    }

    /// 表示する在席。自分は heartbeat と本人の設定、相手は照会の結果。
    pub(in crate::ui) fn presence_of(&self, user_id: &str) -> Option<Presence> {
        if user_id == self.me.id {
            self.own.presence
        } else {
            self.own.presences.get(user_id)
        }
    }

    pub(super) fn open_own_menu(&mut self) {
        // 開いた時点の先頭の操作を選ぶ。別の端末で手動の離席が変わって先頭が入れ替わっても、
        // 見ていた操作と違うものを実行しない。
        self.own.menu.choice = self.own.actions(Timestamp::now()).first().copied();
        self.own.menu.rev = self.own.rev;
        // 保存は読んだ本人の設定の版（`base_rev`）から送る。まだ読めていなければ読む。
        // 名簿 Shape に自分の行がない（参加チャンネルがない）ときは、別の端末の保存を版で
        // 知れないので、開くたびに読む。
        if self.own.profile.is_none() || self.store.user(&self.me.id).is_none() {
            self.load_own_profile();
        }
        // 前の保存が続いていれば、保存中のまま開く（応答が来るまで次の保存は送らない）。
        if !self.own.menu.busy {
            self.own.menu.error = None;
        }
        self.mode = Mode::OwnMenu;
    }

    pub(super) fn on_own_menu_key(&mut self, key: KeyEvent) {
        let menu = &mut self.own.menu;
        if matches!(key.code, KeyCode::Esc | KeyCode::Char('q' | 'A')) {
            // 保存中に閉じても、保存は続く。結果は通知に出す。
            self.mode = Mode::Normal;
            return;
        }
        if menu.busy {
            return;
        }
        let actions = self.own.actions(Timestamp::now());
        let menu = &mut self.own.menu;
        let selected = menu.selected(&actions);
        match key.code {
            KeyCode::Char('j') | KeyCode::Down => {
                let next = selected.map_or(0, |i| (i + 1) % actions.len());
                menu.choice = Some(actions[next]);
            }
            KeyCode::Char('k') | KeyCode::Up => {
                let next = selected.map_or(actions.len() - 1, |i| {
                    (i + actions.len() - 1) % actions.len()
                });
                menu.choice = Some(actions[next]);
            }
            // 本人の設定を読むまでは保存しない。版がないまま送ると、待つのをやめた先の保存が
            // 後から確定していた場合に、それを黙って上書きしてしまう（旧サーバーは版を返さない
            // ので、読めていれば版なしで送る）。
            KeyCode::Enter if self.own.profile.is_none() => {
                menu.error =
                    Some("設定を読み込んでいます。読み込み後にもう一度選んでください".into());
                self.load_own_profile();
            }
            KeyCode::Enter => match selected {
                Some(i) => self.save_own(actions[i]),
                // 選んでいた操作が消えた（停止の期限が過ぎたなど）。別の操作は実行しない。
                None => {
                    menu.error = Some("選んでいた操作はもうありません。選び直してください".into());
                }
            },
            _ => {}
        }
    }

    fn save_own(&mut self, action: OwnAction) {
        // 結果を知らせるのは最後の操作だけ。前の「アクティブに変更」の heartbeat の結果は、後から
        // 届いても知らせない（後の操作の成功の後に、前の操作の失敗を出さない）。
        self.own.confirm_auto = None;
        self.profile_save_started();
        let menu = &mut self.own.menu;
        menu.busy = true;
        menu.error = None;
        menu.seq += 1;
        let seq = menu.seq;
        let base_rev = menu.rev.or(self.own.rev);
        let api = self.api.clone();
        let tx = self.app_tx.clone();
        let now = Timestamp::now();
        let limit = self.own.menu.save_timeout.unwrap_or(SAVE_TIMEOUT);
        tokio::spawn(async move {
            let saving = async {
                match action {
                    OwnAction::Away => api.set_presence_override("away", base_rev).await,
                    OwnAction::Auto => api.set_presence_override("auto", base_rev).await,
                    OwnAction::Pause(minutes) => {
                        let until = (now + minutes.minutes()).to_string();
                        api.set_dnd_until(Some(until), base_rev).await
                    }
                    OwnAction::Resume => api.set_dnd_until(None, base_rev).await,
                }
            };
            // 応答のない保存は 15 秒で失敗にする（ステータスの保存と同じ）。後から確定していても、
            // 次の保存は知っている版を送るので 409 になり、黙って上書きしない。
            let result = match tokio::time::timeout(limit, saving).await {
                Ok(result) => result.map_err(|err| match err.downcast_ref::<ProfileConflict>() {
                    Some(conflict) => SaveError::Conflict(Box::new(conflict.profile.clone())),
                    None => SaveError::Failed(err.to_string()),
                }),
                Err(_) => Err(SaveError::Failed("応答がありません".into())),
            };
            let _ = tx.send(AppEvent::OwnSaved {
                seq,
                action,
                result,
            });
        });
    }

    pub(super) fn finish_own(
        &mut self,
        seq: u64,
        action: OwnAction,
        result: Result<MyProfile, SaveError>,
    ) {
        self.apply_own_answer(seq, action, result);
        // Every save sends one answer, also one the menu no longer waits for. After the answer
        // took effect, so a read it starts is newer than this answer.
        self.profile_save_finished();
    }

    fn apply_own_answer(
        &mut self,
        seq: u64,
        action: OwnAction,
        result: Result<MyProfile, SaveError>,
    ) {
        if seq != self.own.menu.seq {
            return;
        }
        self.own.menu.busy = false;
        let current = self.mode == Mode::OwnMenu;
        match &result {
            Ok(profile) => self.zone_saved(profile),
            Err(SaveError::Conflict(profile)) => self.zone_saved(profile),
            Err(SaveError::Failed(_)) => {}
        }
        let profile = match result {
            Ok(profile) => profile,
            Err(SaveError::Conflict(profile)) => {
                // 表示していた版のあとに保存が確定していた（別の端末か、待つのをやめた自分の先の
                // 保存かは分からない）。何も変えていないので、今の設定を表示して
                // 選び直してもらう（届くまでに、より新しい版を読んでいたらそちらを残す）。
                if self.own.fresh(&profile, true) {
                    self.own.generation += 1;
                    self.own.apply_profile(&profile, false);
                    self.own.remember(&profile);
                    self.learn_own_status(super::status::OwnStatus::from_profile(&profile));
                }
                if current {
                    // 今の設定を示したので、選び直した操作はこの版から送る。
                    self.own.menu.rev = self.own.rev;
                    self.own.menu.error = Some(OWN_CONFLICT_MESSAGE.to_owned());
                } else {
                    self.notify(OWN_CONFLICT_MESSAGE);
                }
                return;
            }
            Err(SaveError::Failed(err)) if current => {
                self.own.menu.error = Some(format!("変更できませんでした: {err}"));
                return;
            }
            Err(SaveError::Failed(err)) => {
                self.notify(format!("変更できませんでした: {err}"));
                return;
            }
        };
        // 保存は閉じたあとでも反映されているので、結果は取り込む。ただし、届くまでに別の端末の
        // より新しい版を読んでいたら、この応答（と操作に伴う設定の変更）でそれを戻さない。
        let fresh = self.own.fresh(&profile, true);
        if fresh {
            self.own.remember(&profile);
            self.learn_own_status(super::status::OwnStatus::from_profile(&profile));
            self.own.generation += 1;
            self.own.apply_profile(&profile, false);
            match action {
                OwnAction::Away => {
                    self.own.manual_away = Some(true);
                    self.own.presence = Some(Presence::Away);
                }
                OwnAction::Auto => {
                    self.own.manual_away = Some(false);
                    // 自動判定に戻したら、この操作を起点に直ちに在席を更新する。結果は応答後に知らせる。
                    self.own.heartbeat.wake(SystemTime::now());
                    if current {
                        self.own.confirm_auto = Some(self.own.generation);
                    }
                    self.poll_heartbeat();
                }
                OwnAction::Pause(_) | OwnAction::Resume => {}
            }
        }
        if current {
            self.mode = Mode::Normal;
        }
        let message = match action {
            OwnAction::Away => Some("ログイン状態を離席中にしました".to_owned()),
            // heartbeat の結果を待って知らせる。
            OwnAction::Auto if fresh && current => None,
            OwnAction::Auto => Some("自動判定に戻しました".to_owned()),
            OwnAction::Pause(_) => Some(match self.own.dnd_at(Timestamp::now()) {
                Some(until) if fresh => format!("通知を {} まで止めました", clock_label(until)),
                _ => "通知を止めました".to_owned(),
            }),
            OwnAction::Resume => Some("通知を再開しました".to_owned()),
        };
        if let Some(message) = message {
            self.notify(message);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::electric::{Batch, Change, ShapeEvent, ShapeId};
    use crossterm::event::{Event, KeyModifiers};
    use serde_json::{Value, json};
    use tokio::time::timeout;
    use wiremock::{
        Mock, MockServer, ResponseTemplate,
        matchers::{body_json, method, path},
    };

    fn at(base: SystemTime, secs: u64) -> SystemTime {
        base + Duration::from_secs(secs)
    }

    #[test]
    fn heartbeat_sends_the_time_left_every_30_seconds() {
        let t0 = SystemTime::UNIX_EPOCH + Duration::from_secs(1_000_000);
        let mut beat = Heartbeat::new(t0);
        assert_eq!(beat.start(t0), Some(3600));
        // 送信中は次を送らない。
        assert_eq!(beat.start(at(t0, 40)), None);
        beat.finish(at(t0, 1), None, true);
        assert_eq!(beat.start(at(t0, 29)), None);
        assert_eq!(beat.start(at(t0, 30)), Some(3570));
        beat.finish(at(t0, 30), None, true);
        // 操作は残りを数え直すが、間隔は待つ。
        let _ = beat.input(at(t0, 45));
        assert_eq!(beat.start(at(t0, 50)), None);
        assert_eq!(beat.start(at(t0, 60)), Some(3585));
    }

    #[test]
    fn heartbeat_stops_after_an_hour_idle_and_resumes_on_input() {
        let t0 = SystemTime::UNIX_EPOCH + Duration::from_secs(1_000_000);
        let mut beat = Heartbeat::new(t0);
        let mut now = t0;
        // 59 分 50 秒の時点の送信は、残り 10 秒だけ延ばす。
        while elapsed(t0, now) < Duration::from_secs(3560) {
            if beat.start(now).is_some() {
                beat.finish(now, None, true);
            }
            now += Duration::from_secs(10);
        }
        assert_eq!(beat.start(at(t0, 3590)), Some(10));
        beat.finish(at(t0, 3590), None, true);
        assert_eq!(beat.start(at(t0, 3620)), None);
        assert!(beat.halted());
        assert_eq!(beat.start(at(t0, 3650)), None);
        // 次の操作で直ちに送る。
        let _ = beat.input(at(t0, 4000));
        assert_eq!(beat.start(at(t0, 4000)), Some(3600));
    }

    #[test]
    fn heartbeat_waits_for_input_after_a_gap_longer_than_the_lease() {
        let t0 = SystemTime::UNIX_EPOCH + Duration::from_secs(1_000_000);
        let mut beat = Heartbeat::new(t0);
        assert!(beat.start(t0).is_some());
        beat.finish(t0, None, true);
        // 90 秒以内の遅れなら続ける。
        assert_eq!(beat.start(at(t0, 90)), Some(3510));
        beat.finish(at(t0, 90), None, true);
        // スリープなどで 90 秒を超えたら、操作まで送らない。
        assert_eq!(beat.start(at(t0, 181)), None);
        assert!(beat.halted());
        assert_eq!(beat.start(at(t0, 300)), None);
        let _ = beat.input(at(t0, 400));
        assert_eq!(beat.start(at(t0, 400)), Some(3600));
    }

    #[test]
    fn heartbeat_resumes_on_the_first_input_after_a_lapse_before_the_tick() {
        let t0 = SystemTime::UNIX_EPOCH + Duration::from_secs(1_000_000);
        let mut beat = Heartbeat::new(t0);
        assert!(beat.start(t0).is_some());
        beat.finish(t0, None, true);
        // スリープから戻り、tick より先にキー入力が届く。
        let _ = beat.input(at(t0, 200));
        assert_eq!(beat.start(at(t0, 200)), Some(3600));
        assert!(!beat.halted());
    }

    #[test]
    fn heartbeat_wake_counts_from_the_operation_and_follows_the_one_in_flight() {
        let t0 = SystemTime::UNIX_EPOCH + Duration::from_secs(1_000_000);
        let mut beat = Heartbeat::new(t0);
        assert!(beat.start(t0).is_some());
        // 送信中の「アクティブに変更」は、完了を待ってから間隔を待たずに送る。
        beat.wake(at(t0, 5));
        assert_eq!(beat.start(at(t0, 5)), None);
        beat.finish(at(t0, 6), None, true);
        assert_eq!(beat.start(at(t0, 6)), Some(3599));
        beat.finish(at(t0, 6), None, true);
        // 90 秒を過ぎて止めたあとでも、変更の操作で再開する。
        assert_eq!(beat.start(at(t0, 200)), None);
        assert!(beat.halted());
        beat.wake(at(t0, 300));
        assert_eq!(beat.start(at(t0, 300)), Some(3600));
    }

    #[tokio::test]
    async fn a_skipped_send_from_before_set_active_leaves_its_confirmation_to_the_next_send() {
        let (mut app, _events) = super::super::tests::api_test_app("http://127.0.0.1:9");
        let now = SystemTime::now();
        // 定期の送信が認証を待つ間に「アクティブに変更」を保存した（世代 1 の知らせを待つ）。
        app.own.heartbeat = Heartbeat::new(now);
        assert!(app.own.heartbeat.start(now).is_some());
        app.own.generation = 1;
        app.own.confirm_auto = Some(1);
        app.own.heartbeat.wake(now);
        // 前の送信（世代 0）が期限切れで送られなかった。知らせは、続けて送る送信の結果で出す。
        app.on_app_event(AppEvent::HeartbeatSkipped { generation: 0 });
        assert_eq!(app.own.confirm_auto, Some(1));
        assert!(app.notice.is_none());
        // 変更の後の送信が送られなかったら、待たずに知らせる。
        app.on_app_event(AppEvent::HeartbeatSkipped { generation: 1 });
        assert_eq!(app.own.confirm_auto, None);
        assert!(
            app.notice
                .as_ref()
                .is_some_and(|(text, _)| text.contains("更新できませんでした"))
        );
    }

    #[test]
    fn a_send_started_by_an_operation_is_not_stopped_by_an_older_success() {
        let t0 = SystemTime::UNIX_EPOCH + Duration::from_secs(1_000_000);
        // スリープをまたいで送信中のまま 200 秒後に操作し、その後にスリープ前の送信の成功が
        // 届いた。続けて送る送信は、その古い成功から 90 秒を過ぎていても送る。
        let mut beat = Heartbeat::new(t0);
        assert!(beat.start(t0).is_some());
        assert!(beat.lease_for_send().is_none());
        assert!(beat.finish(at(t0, 1), None, true));
        assert!(beat.start(at(t0, 30)).is_some());
        assert_eq!(beat.lease_for_send(), Some(t0));
        assert!(beat.input(at(t0, 200)));
        beat.finish(at(t0, 201), None, true);
        assert!(beat.start(at(t0, 201)).is_some());
        assert_eq!(beat.lease_for_send(), None);
        assert_eq!(
            send_now(at(t0, 200), beat.lease_for_send(), at(t0, 205)),
            Some(3595)
        );
        beat.finish(at(t0, 206), Some((at(t0, 205), 3595)), true);
        // 定期の送信は、最後の成功から数える。
        assert!(beat.start(at(t0, 235)).is_some());
        assert_eq!(beat.lease_for_send(), Some(at(t0, 205)));
        beat.finish(at(t0, 236), Some((at(t0, 235), 3565)), true);
        // 期限の直前の「アクティブに変更」も、認証を待つ間に 90 秒を過ぎても送る。
        beat.wake(at(t0, 320));
        assert!(beat.start(at(t0, 320)).is_some());
        assert_eq!(beat.lease_for_send(), None);
    }

    #[tokio::test]
    async fn own_presence_becomes_unknown_when_this_device_stops_sending() {
        let (mut app, _events) = super::super::tests::api_test_app("http://127.0.0.1:9");
        app.own.network = true;
        app.own.presence = Some(Presence::Active);
        app.own.manual_away = Some(false);
        let long_ago = SystemTime::now() - IDLE_LIMIT - Duration::from_secs(1);
        app.own.heartbeat = Heartbeat::new(long_ago);
        app.poll_heartbeat();
        assert_eq!(app.presence_of(&app.me.id.clone()), None);
        // 手動の離席は全端末で維持するので、離席のまま示す。
        app.own.presence = Some(Presence::Away);
        app.own.manual_away = Some(true);
        app.poll_heartbeat();
        assert_eq!(app.own.presence, Some(Presence::Away));
    }

    #[tokio::test]
    async fn own_presence_becomes_unknown_when_reports_lapse_or_fail_past_the_lease() {
        let (mut app, _events) = super::super::tests::api_test_app("http://127.0.0.1:9");
        let now = SystemTime::now();
        app.own.manual_away = Some(false);
        app.own.presence = Some(Presence::Active);
        app.own.heartbeat = Heartbeat::new(now - Duration::from_secs(200));
        assert!(
            app.own
                .heartbeat
                .start(now - Duration::from_secs(200))
                .is_some()
        );
        app.own
            .heartbeat
            .finish(now - Duration::from_secs(200), None, true);
        // スリープから戻った最初のキー入力で、送信の成功までは不明にする。
        app.record_input();
        assert_eq!(app.own.presence, None);
        // 期限切れの後の送信が失敗しても、アクティブには戻さない。
        app.own.presence = Some(Presence::Active);
        app.finish_heartbeat(0, None, Err(()));
        assert_eq!(app.own.presence, None);
        // 手動の離席は維持する。
        app.own.manual_away = Some(true);
        app.own.presence = Some(Presence::Away);
        app.finish_heartbeat(0, None, Err(()));
        assert_eq!(app.own.presence, Some(Presence::Away));
    }

    /// heartbeat の応答（`effective`: 実効の在席。None は旧サーバー）。
    fn beat(presence: &str, effective: Option<&str>) -> crate::api::HeartbeatReply {
        crate::api::HeartbeatReply {
            presence: Some(presence.into()),
            effective_presence: effective.map(Into::into),
        }
    }

    /// 今送った heartbeat の応答を処理する。
    fn answer_heartbeat(app: &mut App, result: Result<crate::api::HeartbeatReply, ()>) {
        let now = SystemTime::now();
        app.own.heartbeat.wake(now);
        assert!(app.own.heartbeat.start(now).is_some());
        app.finish_heartbeat(0, None, result);
    }

    #[test]
    fn heartbeat_counts_the_lease_from_the_send_not_the_answer() {
        let t0 = SystemTime::UNIX_EPOCH + Duration::from_secs(1_000_000);
        let mut beat = Heartbeat::new(t0);
        assert!(beat.start(t0).is_some());
        assert!(beat.finish(at(t0, 1), None, true));
        assert!(beat.start(at(t0, 30)).is_some());
        // サーバーは送信の直後に受理したが、スリープを挟んで応答の処理が 90 秒を過ぎた。
        assert!(!beat.finish(at(t0, 200), None, true));
        assert!(beat.lease_over(at(t0, 200)));
        // 送信から数えて期限が切れているので、次の操作まで再開しない。
        assert_eq!(beat.start(at(t0, 200)), None);
        assert!(beat.halted());
        let _ = beat.input(at(t0, 210));
        assert_eq!(beat.start(at(t0, 210)), Some(3600));
    }

    #[test]
    fn heartbeat_counts_the_lease_and_the_interval_from_the_send_after_the_auth_wait() {
        let t0 = SystemTime::UNIX_EPOCH + Duration::from_secs(1_000_000);
        let mut beat = Heartbeat::new(t0);
        assert!(beat.start(t0).is_some());
        // トークンの更新を 60 秒待ってから送り（残り 3540 秒）、40 秒後に応答が届いた。
        // サーバーの期限は送った時から数えるので、まだ切れていない。
        assert!(beat.finish(at(t0, 100), Some((at(t0, 60), 3540)), true));
        assert!(beat.answered_in_time());
        assert!(!beat.lease_over(at(t0, 150)));
        assert!(beat.lease_over(at(t0, 151)));
        // 次の定期の送信も、実際に送った時から 30 秒後。
        assert_eq!(beat.start(at(t0, 89)), None);
        assert!(beat.start(at(t0, 90)).is_some());
        // 送る前に失敗したら、送信を決めた時刻のまま。
        assert!(!beat.finish(at(t0, 95), None, false));
        assert!(beat.lease_over(at(t0, 151)));
    }

    #[test]
    fn a_heartbeat_whose_lease_ran_out_during_the_auth_wait_is_not_sent() {
        let t0 = SystemTime::UNIX_EPOCH + Duration::from_secs(1_000_000);
        // 最後の成功から 90 秒以内なら送り、残りは送る時刻で数える。
        assert_eq!(send_now(t0, Some(t0), at(t0, 90)), Some(3510));
        // 認証を待つ間に 90 秒を過ぎた。古い active でリースを延ばさない。
        assert_eq!(send_now(t0, Some(t0), at(t0, 91)), None);
        // 無操作 60 分を過ぎた。
        assert_eq!(send_now(t0, None, at(t0, 3600)), None);
        // 送らなかった送信は送信中を終え、期限が切れていれば次の操作まで止める。
        let mut beat = Heartbeat::new(t0);
        assert!(beat.start(t0).is_some());
        assert!(beat.finish(at(t0, 1), Some((t0, 3600)), true));
        assert!(beat.start(at(t0, 30)).is_some());
        beat.skip(at(t0, 100));
        assert!(beat.halted());
        assert_eq!(beat.start(at(t0, 100)), None);
        assert!(beat.input(at(t0, 110)));
        assert_eq!(beat.start(at(t0, 110)), Some(3600));
    }

    #[tokio::test]
    async fn only_the_latest_own_operation_reports_its_outcome() {
        let (mut app, _events) = super::super::tests::api_test_app("http://127.0.0.1:9");
        // "Set active" was saved and its heartbeat is in flight when the user sets away again.
        let generation = app.own.generation;
        app.own.confirm_auto = Some(generation);
        app.save_own(OwnAction::Away);
        // The earlier heartbeat fails after that: no message about the earlier operation.
        app.finish_heartbeat(generation, None, Err(()));
        assert!(app.notice.is_none(), "{:?}", app.notice);
    }

    #[tokio::test]
    async fn the_own_settings_are_read_once_more_after_a_read_that_failed_while_reconnecting() {
        let (mut app, _events) = super::super::tests::api_test_app("http://127.0.0.1:9");
        // The read started while disconnected; the connection comes back (a heartbeat answers)
        // before the read fails. It reads once more right after, not 60 seconds later.
        app.own.presences.disconnected();
        app.own.profile_due = None;
        app.own.profile_in_flight = true;
        app.own.mark_read_start();
        let generation = app.own.generation;
        answer_heartbeat(&mut app, Ok(beat("active", Some("active"))));
        app.finish_own_profile(generation, Err("offline".into()));
        assert!(app.own.profile_due.is_some_and(|due| due <= Instant::now()));
        // A read asked for from the menu during a read that then answers: judged as of its end.
        // Without an own row in the roster, it reads once more; a failed one also does.
        app.own.profile_due = None;
        app.own.profile_in_flight = true;
        app.load_own_profile();
        let auto: MyProfile =
            serde_json::from_value(json!({"presence":"active","presence_override":"auto"}))
                .unwrap();
        app.finish_own_profile(app.own.generation, Ok(auto));
        assert!(app.own.profile_due.is_some_and(|due| due <= Instant::now()));
    }

    #[tokio::test]
    async fn a_heartbeat_sent_before_the_first_read_does_not_undo_the_manual_away_it_found() {
        let (mut app, _events) = super::super::tests::api_test_app("http://127.0.0.1:9");
        let now = SystemTime::now();
        // 起動時の heartbeat（自動判定の設定から答える）を送った後、別の端末で手動の離席に
        // した（版 2）。最初の取得がそれを見つけてから、heartbeat の応答が届く。
        app.own.heartbeat = Heartbeat::new(now);
        assert!(app.own.heartbeat.start(now).is_some());
        let generation = app.own.generation;
        app.own.profile_in_flight = true;
        app.own.mark_read_start();
        let away: MyProfile = serde_json::from_value(
            json!({"presence":"away","presence_override":"away","profile_rev":2}),
        )
        .unwrap();
        app.finish_own_profile(generation, Ok(away));
        assert_eq!(app.own.manual_away, Some(true));
        app.finish_heartbeat(generation, None, Ok(beat("active", Some("active"))));
        assert_eq!(app.own.manual_away, Some(true));
        assert_eq!(app.own.presence, Some(Presence::Away));
    }

    #[tokio::test]
    async fn a_heartbeat_answered_after_its_short_extension_does_not_override_a_read_away() {
        let (mut app, _events) = super::super::tests::api_test_app("http://127.0.0.1:9");
        let now = SystemTime::now();
        let sent = now - Duration::from_secs(8);
        // 無操作の期限まで残り 5 秒で送った heartbeat（サーバーは 5 秒だけ延ばす）。
        app.own.heartbeat = Heartbeat::new(sent - (IDLE_LIMIT - Duration::from_secs(5)));
        assert_eq!(app.own.heartbeat.start(sent), Some(5));
        // 5 秒の延長が切れた後に読んだ本人の設定は、自動の離席。
        let away: MyProfile =
            serde_json::from_value(json!({"presence":"away","presence_override":"auto"})).unwrap();
        app.finish_own_profile(0, Ok(away));
        assert_eq!(app.own.presence, Some(Presence::Away));
        // 送信から 8 秒後に届いた active の応答では、アクティブに戻さない。
        app.finish_heartbeat(0, None, Ok(beat("active", Some("active"))));
        assert_eq!(app.own.presence, Some(Presence::Away));
        assert_eq!(app.own.manual_away, Some(false));
        // 送信中に本人の設定の取得が始まり、延長の切れた後に heartbeat、その後に取得の応答が
        // 届いても、取得が読んだ自動の離席を使う。
        app.own.presence = Some(Presence::Active);
        let sent = SystemTime::now() - Duration::from_secs(8);
        app.own.heartbeat = Heartbeat::new(sent - (IDLE_LIMIT - Duration::from_secs(5)));
        assert_eq!(app.own.heartbeat.start(sent), Some(5));
        app.own.profile_in_flight = true;
        app.own.mark_read_start();
        app.finish_heartbeat(0, None, Ok(beat("active", Some("active"))));
        let away: MyProfile =
            serde_json::from_value(json!({"presence":"away","presence_override":"auto"})).unwrap();
        app.finish_own_profile(0, Ok(away));
        assert_eq!(app.own.presence, Some(Presence::Away));
        // 延長の切れる前に届いた応答は使う。
        let sent = SystemTime::now();
        app.own.heartbeat = Heartbeat::new(sent);
        assert!(app.own.heartbeat.start(sent).is_some());
        app.finish_heartbeat(0, None, Ok(beat("active", Some("active"))));
        assert_eq!(app.own.presence, Some(Presence::Active));
    }

    #[tokio::test]
    async fn a_heartbeat_answered_after_the_lease_does_not_bring_back_active() {
        let (mut app, _events) = super::super::tests::api_test_app("http://127.0.0.1:9");
        let now = SystemTime::now();
        let sent = now - Duration::from_secs(200);
        app.own.manual_away = Some(false);
        app.own.presence = Some(Presence::Active);
        app.own.heartbeat = Heartbeat::new(sent);
        assert!(app.own.heartbeat.start(sent).is_some());
        // 期限の前に本人の設定の取得も始めていた。
        app.own.profile_in_flight = true;
        app.own.mark_read_start();
        // 200 秒前に送った heartbeat の成功が、スリープからの復帰後に処理される。
        app.finish_heartbeat(0, None, Ok(beat("active", None)));
        assert_eq!(app.own.presence, None);
        // その後に届いた、期限の前に読んだ active でも、アクティブに戻さない。
        let active: MyProfile =
            serde_json::from_value(json!({"presence":"active","presence_override":"auto"}))
                .unwrap();
        app.finish_own_profile(0, Ok(active));
        assert_eq!(app.own.presence, None);
        // 送信の再開も、次の本人の操作を待つ。
        assert_eq!(app.own.heartbeat.start(now), None);
        assert!(app.own.heartbeat.halted());
    }

    #[tokio::test]
    async fn a_profile_read_from_before_the_own_lamp_was_cleared_does_not_light_it_again() {
        let (mut app, _events) = super::super::tests::api_test_app("http://127.0.0.1:9");
        let active = || -> MyProfile {
            serde_json::from_value(
                json!({"presence":"active","presence_override":"auto","dnd_until":null}),
            )
            .unwrap()
        };
        // 送信の失敗が期限を越えて点を不明にした（接続断）後に、その前に始めた取得が届く。
        let sent = SystemTime::now() - Duration::from_secs(200);
        app.own.manual_away = Some(false);
        app.own.presence = Some(Presence::Active);
        app.own.heartbeat = Heartbeat::new(sent);
        assert!(app.own.heartbeat.start(sent).is_some());
        app.own.profile_in_flight = true;
        app.own.mark_read_start();
        app.finish_heartbeat(0, None, Err(()));
        assert_eq!(app.own.presence, None);
        app.finish_own_profile(0, Ok(active()));
        assert_eq!(app.own.presence, None);
        // ほかの設定は使う。
        assert_eq!(app.own.manual_away, Some(false));
        assert!(app.own.profile.is_some());

        // 無操作で送信が止まって点を不明にした後に届いた取得も同じ。
        app.own.presence = Some(Presence::Active);
        app.own.profile_in_flight = true;
        app.own.mark_read_start();
        app.forget_own_presence();
        app.finish_own_profile(0, Ok(active()));
        assert_eq!(app.own.presence, None);
        // 不明にする前に始めていない取得は、接続が戻っていれば（heartbeat が届いた）そのまま使う。
        // 切断の間に届いた取得は、自動の点を付けない。
        app.own.profile_in_flight = true;
        app.own.mark_read_start();
        app.finish_own_profile(0, Ok(active()));
        assert_eq!(app.own.presence, None);
        app.own.presences.reconnected();
        app.own.profile_in_flight = true;
        app.own.mark_read_start();
        app.finish_own_profile(0, Ok(active()));
        assert_eq!(app.own.presence, Some(Presence::Active));

        // 手動の離席中に送信が止まり（離席のまま示す）、その前に始めた取得が手動の離席を終えて
        // いた（別の端末で自動判定に戻した）。離席の点を残さず、取得の自動の在席も使わない。
        app.own.manual_away = Some(true);
        app.own.presence = Some(Presence::Away);
        app.own.profile_in_flight = true;
        app.own.mark_read_start();
        app.forget_own_presence();
        assert_eq!(app.own.presence, Some(Presence::Away));
        app.finish_own_profile(0, Ok(active()));
        assert_eq!(app.own.manual_away, Some(false));
        assert_eq!(app.own.presence, None);
    }

    #[tokio::test]
    async fn a_newer_read_shows_its_manual_setting_over_a_heartbeat_answered_meanwhile() {
        let (mut app, _events) = super::super::tests::api_test_app("http://127.0.0.1:9");
        let profile = |presence: &str, manual: &str, rev: i64| -> MyProfile {
            serde_json::from_value(
                json!({"presence":presence,"presence_override":manual,"profile_rev":rev}),
            )
            .unwrap()
        };
        app.finish_own_profile(0, Ok(profile("active", "auto", 1)));
        // A read starts, a heartbeat answers active (automatic), then the read answers with
        // manual away set on another device (revision 2): manual away is shown.
        app.own.profile_in_flight = true;
        app.own.mark_read_start();
        answer_heartbeat(&mut app, Ok(beat("active", None)));
        app.finish_own_profile(0, Ok(profile("away", "away", 2)));
        assert_eq!(app.own.manual_away, Some(true));
        assert_eq!(app.own.presence, Some(Presence::Away));
        // Back to automatic on another device (revision 3) while a heartbeat answered away (the
        // manual away it saw): the lamp from that ended manual away is not kept.
        app.own.profile_in_flight = true;
        app.own.mark_read_start();
        answer_heartbeat(&mut app, Ok(beat("away", None)));
        app.finish_own_profile(0, Ok(profile("active", "auto", 3)));
        assert_eq!(app.own.manual_away, Some(false));
        assert_eq!(app.own.presence, Some(Presence::Active));
        // A newer read with the same automatic setting keeps the heartbeat's lamp.
        app.own.profile_in_flight = true;
        app.own.mark_read_start();
        answer_heartbeat(&mut app, Ok(beat("active", None)));
        app.finish_own_profile(0, Ok(profile("away", "auto", 4)));
        assert_eq!(app.own.presence, Some(Presence::Active));
    }

    #[tokio::test]
    async fn a_same_revision_read_keeps_the_manual_setting_of_a_later_heartbeat() {
        let (mut app, _events) = super::super::tests::api_test_app("http://127.0.0.1:9");
        let profile = |presence: &str, manual: &str, rev: i64| -> MyProfile {
            serde_json::from_value(
                json!({"presence":presence,"presence_override":manual,"profile_rev":rev}),
            )
            .unwrap()
        };
        app.finish_own_profile(0, Ok(profile("active", "auto", 1)));
        // A read of revision 1 starts; manual away is saved on another device and the next
        // heartbeat reports it; then the read (revision 1, automatic) answers.
        app.own.profile_in_flight = true;
        app.own.mark_read_start();
        answer_heartbeat(&mut app, Ok(beat("away", None)));
        assert_eq!(app.own.manual_away, Some(true));
        app.finish_own_profile(0, Ok(profile("active", "auto", 1)));
        assert_eq!(app.own.manual_away, Some(true));
        assert_eq!(app.own.presence, Some(Presence::Away));
        // The menu offers going back to automatic, matching the lamp.
        assert_eq!(
            app.own.actions(Timestamp::now()).first(),
            Some(&OwnAction::Auto)
        );

        // The reverse: a read of revision 1 starts while manually away; another device goes
        // back to automatic and the next heartbeat answers active; then the read (revision 1,
        // manual away) answers. Both the setting and the lamp stay as the heartbeat left them.
        app.own.profile_in_flight = true;
        app.own.mark_read_start();
        answer_heartbeat(&mut app, Ok(beat("active", Some("active"))));
        assert_eq!(app.own.manual_away, Some(false));
        assert_eq!(app.own.presence, Some(Presence::Active));
        app.finish_own_profile(0, Ok(profile("away", "away", 1)));
        assert_eq!(app.own.manual_away, Some(false));
        assert_eq!(app.own.presence, Some(Presence::Active));
        assert_eq!(
            app.own.actions(Timestamp::now()).first(),
            Some(&OwnAction::Away)
        );
    }

    #[tokio::test]
    async fn a_heartbeat_sent_before_a_newer_manual_setting_does_not_undo_it() {
        let (mut app, _events) = super::super::tests::api_test_app("http://127.0.0.1:9");
        let profile = |presence: &str, manual: &str, rev: i64| -> MyProfile {
            serde_json::from_value(
                json!({"presence":presence,"presence_override":manual,"profile_rev":rev}),
            )
            .unwrap()
        };
        app.finish_own_profile(0, Ok(profile("active", "auto", 1)));
        // A heartbeat is sent (automatic); another device sets manual away (revision 2) and a
        // read shows it before the heartbeat's answer arrives.
        let sent = app.own.generation;
        let now = SystemTime::now();
        app.own.heartbeat.wake(now);
        assert!(app.own.heartbeat.start(now).is_some());
        app.own.profile_in_flight = true;
        app.own.mark_read_start();
        app.finish_own_profile(0, Ok(profile("away", "away", 2)));
        assert_eq!(app.own.manual_away, Some(true));
        app.finish_heartbeat(sent, None, Ok(beat("active", Some("active"))));
        assert_eq!(app.own.manual_away, Some(true));
        assert_eq!(app.own.presence, Some(Presence::Away));
    }

    #[tokio::test]
    async fn a_hanging_own_profile_read_is_given_up_after_its_time_limit() {
        let server = MockServer::start().await;
        let (mut app, mut events) = super::super::tests::api_test_app(&server.uri());
        app.own.network = true;
        app.own.profile_timeout = Some(Duration::from_millis(200));
        Mock::given(method("GET"))
            .and(path("/api/users/me/profile"))
            .respond_with(
                ResponseTemplate::new(200)
                    .set_body_json(json!({"id":"u1","presence_override":"auto"}))
                    .set_delay(Duration::from_secs(30)),
            )
            .mount(&server)
            .await;
        app.load_own_profile();
        assert!(app.own.profile_in_flight);
        timeout(Duration::from_secs(5), async {
            while app.own.profile_in_flight {
                app.on_app_event(events.recv().await.unwrap());
            }
        })
        .await
        .unwrap();
        // Failed like any read: retried later, nothing kept in flight.
        assert!(app.own.profile.is_none());
        assert!(app.own.profile_due.is_some());
    }

    #[tokio::test]
    async fn an_older_profile_read_keeps_a_newer_heartbeat_and_follows_manual_away() {
        let (mut app, _events) = super::super::tests::api_test_app("http://127.0.0.1:9");
        let profile = |presence: &str, manual: &str| -> MyProfile {
            serde_json::from_value(json!({"presence":presence,"presence_override":manual})).unwrap()
        };
        // 起動時の設定の取得中に heartbeat が受理され、その後に古い設定が届く。
        app.own.profile_in_flight = true;
        app.own.mark_read_start();
        answer_heartbeat(&mut app, Ok(beat("active", None)));
        app.finish_own_profile(0, Ok(profile("away", "auto")));
        assert_eq!(app.own.presence, Some(Presence::Active));
        assert_eq!(app.own.manual_away, Some(false));
        // 他の端末で手動の離席にすると、heartbeat は away を返す。
        answer_heartbeat(&mut app, Ok(beat("away", None)));
        assert_eq!(app.own.manual_away, Some(true));
        assert_eq!(app.own.actions(Timestamp::now())[0], OwnAction::Auto);
    }

    #[tokio::test]
    async fn a_heartbeat_whose_lease_ran_out_while_it_waited_is_not_manual_away() {
        let (mut app, _events) = super::super::tests::api_test_app("http://127.0.0.1:9");
        app.own.manual_away = Some(false);
        // 行ロックを待つ間に期限が切れた: 点は離席、手動の離席ではない。
        answer_heartbeat(&mut app, Ok(beat("active", Some("away"))));
        assert_eq!(app.own.presence, Some(Presence::Away));
        assert_eq!(app.own.manual_away, Some(false));
        assert_ne!(app.own.actions(Timestamp::now())[0], OwnAction::Auto);
        // 手動の離席は `presence` で分かる。
        answer_heartbeat(&mut app, Ok(beat("away", Some("away"))));
        assert_eq!(app.own.manual_away, Some(true));
        assert_eq!(app.own.actions(Timestamp::now())[0], OwnAction::Auto);
    }

    fn target(user: &str, channel: Option<&str>) -> PresenceTarget {
        PresenceTarget {
            user_id: user.into(),
            channel_id: channel.map(Into::into),
        }
    }

    #[test]
    fn batch_dedupes_skips_me_and_caps_at_100() {
        let mut targets = vec![target("u1", None), target("u2", Some("d1"))];
        targets.extend((0..150).map(|i| target(&format!("x{i}"), None)));
        targets.push(target("u2", Some("d9")));
        let batch = batch(targets, "u1");
        assert_eq!(batch.len(), QUERY_LIMIT);
        assert_eq!(batch[0], target("u2", Some("d1")));
        assert_eq!(batch.iter().filter(|t| t.user_id == "u2").count(), 1);
        assert!(batch.iter().all(|t| t.user_id != "u1"));
    }

    #[test]
    fn query_runs_every_30_seconds_coalesces_changes_and_backs_off() {
        let t0 = Instant::now();
        let mut presences = Presences::default();
        let row = |user: &str, presence: &str| PresenceRow {
            user_id: user.into(),
            presence: presence.into(),
        };
        assert!(presences.start(t0, Vec::new()).is_none());
        let (seq, _) = presences.start(t0, vec![target("u2", None)]).unwrap();
        // 1 件だけ飛ばす。
        assert!(presences.start(t0, vec![target("u3", None)]).is_none());
        presences.finish(t0, seq, Ok(vec![row("u2", "active"), row("zz", "away")]));
        assert_eq!(presences.get("u2"), Some(Presence::Active));
        assert_eq!(presences.get("zz"), None);
        // 同じ対象は 30 秒待つ。
        assert!(
            presences
                .start(t0 + Duration::from_secs(29), vec![target("u2", None)])
                .is_none()
        );
        // 対象が増えたら、5 秒空けて追加で照会する。
        let both = vec![target("u2", None), target("u3", None)];
        assert!(
            presences
                .start(t0 + Duration::from_secs(4), both.clone())
                .is_none()
        );
        let (seq, asked) = presences.start(t0 + Duration::from_secs(5), both).unwrap();
        assert_eq!(asked.len(), 2);
        // 失敗したら不明にして、間隔を倍にする（5 分まで）。
        let mut now = t0 + Duration::from_secs(5);
        presences.finish(now, seq, Err(()));
        assert_eq!(presences.get("u2"), None);
        assert_eq!(presences.delay(), Duration::from_secs(60));
        for expected in [120, 240, 300, 300] {
            assert!(
                presences
                    .start(
                        now + presences.delay() - Duration::from_secs(1),
                        vec![target("u4", None)]
                    )
                    .is_none()
            );
            now += presences.delay();
            let (seq, _) = presences.start(now, vec![target("u4", None)]).unwrap();
            presences.finish(now, seq, Err(()));
            assert_eq!(presences.delay(), Duration::from_secs(expected));
        }
        now += presences.delay();
        let (seq, _) = presences.start(now, vec![target("u4", None)]).unwrap();
        presences.finish(now, seq, Ok(vec![row("u4", "away")]));
        assert_eq!(presences.delay(), QUERY_INTERVAL);
        assert_eq!(presences.get("u4"), Some(Presence::Away));
    }

    #[tokio::test]
    async fn a_failed_heartbeat_forgets_the_others_and_the_next_one_reads_them_again() {
        let (mut app, _events) = super::super::tests::api_test_app("http://127.0.0.1:9");
        let t0 = Instant::now();
        let (seq, _) = app
            .own
            .presences
            .start(t0, vec![target("u2", None)])
            .unwrap();
        app.own.presences.finish(
            t0,
            seq,
            Ok(vec![PresenceRow {
                user_id: "u2".into(),
                presence: "active".into(),
            }]),
        );
        assert_eq!(app.presence_of("u2"), Some(Presence::Active));
        // 照会の最中でなくても、接続が切れたら相手の点を消す。
        answer_heartbeat(&mut app, Err(()));
        assert_eq!(app.presence_of("u2"), None);
        // 切れている間は、照会の期限を過ぎても、対象が増えても読まない。
        let later = t0 + Duration::from_secs(600);
        assert!(
            app.own
                .presences
                .start(later, vec![target("u2", None)])
                .is_none()
        );
        let more = vec![target("u2", None), target("u3", None)];
        assert!(app.own.presences.start(later, more).is_none());
        assert_eq!(app.presence_of("u2"), None);
        // 戻ったら、間隔を待たずに読み直す。
        answer_heartbeat(&mut app, Ok(beat("active", None)));
        assert!(
            app.own
                .presences
                .start(later, vec![target("u2", None)])
                .is_some()
        );
    }

    fn press(app: &mut App, code: KeyCode) {
        app.on_terminal_event(Event::Key(KeyEvent::new(code, KeyModifiers::NONE)));
    }

    async fn patches(server: &MockServer) -> Vec<Value> {
        server
            .received_requests()
            .await
            .unwrap()
            .into_iter()
            .filter(|request| {
                request.method.as_str() == "PATCH" && request.url.path() == "/api/users/me/profile"
            })
            .map(|request| request.body_json().unwrap())
            .collect()
    }

    async fn heartbeats(server: &MockServer) -> Vec<Value> {
        server
            .received_requests()
            .await
            .unwrap()
            .into_iter()
            .filter(|request| request.url.path() == "/api/presence/heartbeat")
            .map(|request| request.body_json().unwrap())
            .collect()
    }

    /// The own settings were read (an older server without revisions).
    fn read_own(app: &mut App) {
        app.own.profile =
            Some(serde_json::from_value(json!({"id":"u1","presence_override":"auto"})).unwrap());
    }

    async fn settle(app: &mut App, events: &mut tokio::sync::mpsc::UnboundedReceiver<AppEvent>) {
        timeout(Duration::from_secs(5), async {
            while app.own.menu.busy {
                app.on_app_event(events.recv().await.unwrap());
            }
        })
        .await
        .unwrap();
    }

    async fn read_settled(
        app: &mut App,
        events: &mut tokio::sync::mpsc::UnboundedReceiver<AppEvent>,
    ) {
        timeout(Duration::from_secs(5), async {
            while app.own.profile_in_flight {
                app.on_app_event(events.recv().await.unwrap());
            }
        })
        .await
        .unwrap();
    }

    #[tokio::test]
    async fn own_menu_sends_away_auto_and_dnd_and_keeps_state_on_failure() {
        let server = MockServer::start().await;
        let (mut app, mut events) = super::super::tests::api_test_app(&server.uri());
        read_own(&mut app);
        app.own.network = true;
        Mock::given(method("POST"))
            .and(path("/api/presence/heartbeat"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({"presence":"active"})))
            .mount(&server)
            .await;
        Mock::given(method("PATCH"))
            .and(path("/api/users/me/profile"))
            .and(body_json(json!({"presence":"away"})))
            .respond_with(ResponseTemplate::new(500).set_body_json(json!({"error":"boom"})))
            .up_to_n_times(1)
            .mount(&server)
            .await;
        Mock::given(method("PATCH"))
            .and(path("/api/users/me/profile"))
            .and(body_json(json!({"presence":"away"})))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                "id":"u1","presence":"away","presence_override":"away","dnd_until":null
            })))
            .mount(&server)
            .await;
        Mock::given(method("PATCH"))
            .and(path("/api/users/me/profile"))
            .and(body_json(json!({"presence":"auto"})))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                "id":"u1","presence":"active","presence_override":"auto","dnd_until":null
            })))
            .mount(&server)
            .await;
        let until = (Timestamp::now() + 1.hour()).to_string();
        Mock::given(method("PATCH"))
            .and(path("/api/users/me/profile"))
            .and(wiremock::matchers::body_string_contains("dnd_until\":\""))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                "id":"u1","presence":"active","presence_override":"auto","dnd_until":until
            })))
            .mount(&server)
            .await;
        Mock::given(method("PATCH"))
            .and(path("/api/users/me/profile"))
            .and(body_json(json!({"dnd_until":null})))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                "id":"u1","presence":"active","presence_override":"auto","dnd_until":null
            })))
            .mount(&server)
            .await;

        // 離席: 失敗しても開いたまま、もう一度 Enter で保存できる。
        press(&mut app, KeyCode::Char('A'));
        assert_eq!(app.mode, Mode::OwnMenu);
        assert_eq!(app.own.actions(Timestamp::now())[0], OwnAction::Away);
        press(&mut app, KeyCode::Enter);
        settle(&mut app, &mut events).await;
        assert_eq!(app.mode, Mode::OwnMenu);
        assert!(
            app.own
                .menu
                .error
                .as_deref()
                .unwrap()
                .contains("変更できませんでした")
        );
        // 起動時の heartbeat の応答が先に届けば、自動（Some(false)）と分かる。
        assert_ne!(app.own.manual_away, Some(true));
        press(&mut app, KeyCode::Enter);
        settle(&mut app, &mut events).await;
        assert_eq!(app.mode, Mode::Normal);
        assert_eq!(app.own.manual_away, Some(true));
        assert_eq!(app.own.presence, Some(Presence::Away));

        // アクティブに変更したら、直ちに heartbeat を送る。
        press(&mut app, KeyCode::Char('A'));
        assert_eq!(app.own.actions(Timestamp::now())[0], OwnAction::Auto);
        let before = heartbeats(&server).await.len();
        press(&mut app, KeyCode::Enter);
        settle(&mut app, &mut events).await;
        assert_eq!(app.own.manual_away, Some(false));
        // 起動時の heartbeat が送信中でも、その完了後に送り、結果を知らせる。
        timeout(Duration::from_secs(5), async {
            while app.own.confirm_auto.is_some() {
                app.on_app_event(events.recv().await.unwrap());
            }
        })
        .await
        .unwrap();
        assert_eq!(
            app.notice.as_ref().map(|(text, _)| text.as_str()),
            Some("ログイン状態をアクティブにしました")
        );
        // 保存の後に送った heartbeat の応答で、点もアクティブに戻す。
        assert_eq!(app.own.presence, Some(Presence::Active));
        let sent = heartbeats(&server).await;
        assert!(sent.len() > before);
        let remaining = sent.last().unwrap()["remaining_seconds"].as_u64().unwrap();
        assert!((3590..=3600).contains(&remaining), "{remaining}");

        // 通知の一時停止（1時間）と再開。
        press(&mut app, KeyCode::Char('A'));
        press(&mut app, KeyCode::Char('j'));
        press(&mut app, KeyCode::Char('j'));
        press(&mut app, KeyCode::Enter);
        settle(&mut app, &mut events).await;
        assert!(app.own.dnd_at(Timestamp::now()).is_some());
        press(&mut app, KeyCode::Char('A'));
        let actions = app.own.actions(Timestamp::now());
        assert_eq!(actions.last(), Some(&OwnAction::Resume));
        press(&mut app, KeyCode::Char('k'));
        press(&mut app, KeyCode::Enter);
        settle(&mut app, &mut events).await;
        assert_eq!(app.own.dnd_at(Timestamp::now()), None);

        let bodies = patches(&server).await;
        assert_eq!(bodies[0], json!({"presence":"away"}));
        assert_eq!(bodies[1], json!({"presence":"away"}));
        assert_eq!(bodies[2], json!({"presence":"auto"}));
        let sent: Timestamp = bodies[3]["dnd_until"].as_str().unwrap().parse().unwrap();
        let minutes = (sent - Timestamp::now()).total(jiff::Unit::Minute).unwrap();
        assert!((59.0..=60.0).contains(&minutes), "{minutes}");
        assert_eq!(bodies[3].as_object().unwrap().len(), 1);
        assert_eq!(bodies[4], json!({"dnd_until":null}));
    }

    #[tokio::test]
    async fn own_menu_sends_the_known_revision_and_adopts_the_current_settings_on_conflict() {
        let server = MockServer::start().await;
        let (mut app, mut events) = super::super::tests::api_test_app(&server.uri());
        let until = (Timestamp::now() + 2.hours()).to_string();
        Mock::given(method("GET"))
            .and(path("/api/users/me/profile"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                "id":"u1","presence":"active","presence_override":"auto","dnd_until":null,
                "profile_rev":3
            })))
            .mount(&server)
            .await;
        // 別の端末が先に通知を止めていた（版 4）。
        Mock::given(method("PATCH"))
            .and(path("/api/users/me/profile"))
            .respond_with(ResponseTemplate::new(409).set_body_json(json!({
                "error":"profile_conflict",
                "profile":{"id":"u1","presence":"active","presence_override":"auto",
                    "dnd_until":until,"profile_rev":4}
            })))
            .mount(&server)
            .await;
        app.load_own_profile();
        timeout(Duration::from_secs(5), async {
            while app.own.rev != Some(3) {
                app.on_app_event(events.recv().await.unwrap());
            }
        })
        .await
        .unwrap();
        // 離席を選ぶと、表示していた版から送る。
        press(&mut app, KeyCode::Char('A'));
        press(&mut app, KeyCode::Enter);
        settle(&mut app, &mut events).await;
        assert_eq!(
            patches(&server).await,
            vec![json!({"presence":"away","base_rev":3})]
        );
        // 何も変えず、今の設定（通知の一時停止）を表示して、選び直してもらう。
        assert_eq!(app.mode, Mode::OwnMenu);
        assert!(
            app.own
                .menu
                .error
                .as_deref()
                .unwrap()
                .contains("表示していたものより新しくなっていました")
        );
        assert_eq!(app.own.rev, Some(4));
        assert!(app.own.dnd_at(Timestamp::now()).is_some());
        assert_ne!(app.own.manual_away, Some(true));
        // 古い版の読み込みが後から届いても、戻さない。
        app.finish_own_profile(
            app.own.generation,
            Ok(serde_json::from_value(json!({
                "id":"u1","presence_override":"auto","dnd_until":null,"profile_rev":3
            }))
            .unwrap()),
        );
        assert!(app.own.dnd_at(Timestamp::now()).is_some());
    }

    #[test]
    fn an_old_success_after_a_wake_does_not_halt_the_resumed_sender() {
        let t0 = SystemTime::UNIX_EPOCH + Duration::from_secs(1_000_000);
        let mut beat = Heartbeat::new(t0);
        assert!(beat.start(t0).is_some());
        beat.finish(t0, None, true);
        assert!(beat.start(at(t0, 30)).is_some());
        // Slept with that request in flight; the first input after waking resumes sending.
        assert!(beat.input(at(t0, 230)));
        assert_eq!(beat.start(at(t0, 230)), None);
        // The old request succeeds afterwards: send again at once instead of halting.
        assert!(!beat.finish(at(t0, 231), None, true));
        assert!(beat.start(at(t0, 231)).is_some());
        assert!(!beat.halted());
    }

    #[tokio::test]
    async fn a_status_save_answer_outdates_heartbeats_already_in_flight() {
        let (mut app, _events) = super::super::tests::api_test_app("http://127.0.0.1:9");
        // A heartbeat is in flight (sent now, asking for the full lease).
        let now = SystemTime::now();
        assert!(app.own.heartbeat.start(now).is_some());
        let generation = app.own.generation;
        // Another device set manual away; the status save answers it.
        app.learn_own_profile(
            &serde_json::from_value(json!({
                "id":"u1","presence":"away","presence_override":"away","profile_rev":2
            }))
            .unwrap(),
        );
        assert_eq!(app.own.manual_away, Some(true));
        // A heartbeat sent before that answers from before the change, within its lease.
        app.finish_heartbeat(generation, Some((now, 90)), Ok(beat("active", None)));
        assert!(app.own.heartbeat.answered_in_time());
        assert_eq!(app.own.manual_away, Some(true));
        assert_eq!(app.own.presence, Some(Presence::Away));
    }

    #[tokio::test]
    async fn a_save_or_conflict_answered_while_offline_keeps_the_own_lamp_unknown() {
        let (mut app, _events) = super::super::tests::api_test_app("http://127.0.0.1:9");
        app.own.presence = Some(Presence::Active);
        app.own.rev = Some(1);
        // heartbeat が届かなくなった（接続が切れた）。
        app.on_app_event(AppEvent::HeartbeatDone {
            sent: None,
            generation: app.own.generation,
            result: Err(()),
        });
        app.own.presence = None;
        let until = (Timestamp::now() + 1.hour())
            .round(jiff::Unit::Second)
            .unwrap();
        let profile = |rev: i64, dnd: Option<String>| -> MyProfile {
            serde_json::from_value(json!({
                "id":"u1","presence":"active","presence_override":"auto",
                "dnd_until":dnd,"profile_rev":rev
            }))
            .unwrap()
        };
        // 切断の前に送った通知の停止の保存が、切断の後に届いた。
        app.own.menu.seq = 1;
        app.on_app_event(AppEvent::OwnSaved {
            seq: 1,
            action: OwnAction::Pause(60),
            result: Ok(profile(2, Some(until.to_string()))),
        });
        assert_eq!(app.own.presence, None);
        assert_eq!(app.own.dnd_at(Timestamp::now()), Some(until));
        assert_eq!(app.own.rev, Some(2));
        // 409 の応答も同じ（設定と版は使い、自動の点は戻さない）。
        app.own.menu.seq = 2;
        app.on_app_event(AppEvent::OwnSaved {
            seq: 2,
            action: OwnAction::Resume,
            result: Err(SaveError::Conflict(Box::new(profile(3, None)))),
        });
        assert_eq!(app.own.presence, None);
        assert_eq!(app.own.dnd_at(Timestamp::now()), None);
        assert_eq!(app.own.rev, Some(3));
    }

    #[tokio::test]
    async fn own_menu_does_not_run_another_action_when_the_chosen_one_is_gone() {
        let server = MockServer::start().await;
        let (mut app, _events) = super::super::tests::api_test_app(&server.uri());
        read_own(&mut app);
        app.own.dnd_until = Some(Timestamp::now() + 1.hour());
        press(&mut app, KeyCode::Char('A'));
        for _ in 0..4 {
            press(&mut app, KeyCode::Char('j'));
        }
        assert_eq!(app.own.menu.choice, Some(OwnAction::Resume));
        // The pause runs out while the menu is open: "resume" is no longer offered.
        app.own.dnd_until = Some(Timestamp::now() - 1.second());
        press(&mut app, KeyCode::Enter);
        assert!(!app.own.menu.busy);
        assert!(
            app.own
                .menu
                .error
                .as_deref()
                .unwrap()
                .contains("選び直して")
        );
        tokio::time::sleep(Duration::from_millis(50)).await;
        assert!(patches(&server).await.is_empty());
        // Choosing again starts from the list as it is now.
        press(&mut app, KeyCode::Char('k'));
        assert_eq!(app.own.menu.choice, Some(OwnAction::Pause(120)));
    }

    #[tokio::test]
    async fn own_menu_keeps_one_save_at_a_time_across_closing_and_gives_up_after_the_limit() {
        let server = MockServer::start().await;
        let (mut app, mut events) = super::super::tests::api_test_app(&server.uri());
        read_own(&mut app);
        app.own.menu.save_timeout = Some(Duration::from_millis(200));
        Mock::given(method("PATCH"))
            .and(path("/api/users/me/profile"))
            .respond_with(
                ResponseTemplate::new(200)
                    .set_body_json(json!({"id":"u1","presence_override":"away"}))
                    .set_delay(Duration::from_secs(3)),
            )
            .mount(&server)
            .await;
        press(&mut app, KeyCode::Char('A'));
        press(&mut app, KeyCode::Enter);
        assert!(app.own.menu.busy);
        // Closing and opening again does not let a second save start meanwhile.
        press(&mut app, KeyCode::Esc);
        press(&mut app, KeyCode::Char('A'));
        assert!(app.own.menu.busy);
        press(&mut app, KeyCode::Enter);
        settle(&mut app, &mut events).await;
        assert_eq!(patches(&server).await.len(), 1);
        // No answer within the limit: a failure the user can retry.
        assert_eq!(app.mode, Mode::OwnMenu);
        assert!(
            app.own
                .menu
                .error
                .as_deref()
                .unwrap()
                .contains("応答がありません")
        );
    }

    #[tokio::test]
    async fn own_menu_reads_the_settings_before_the_first_save() {
        let server = MockServer::start().await;
        let (mut app, mut events) = super::super::tests::api_test_app(&server.uri());
        Mock::given(method("GET"))
            .and(path("/api/users/me/profile"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                "id":"u1","presence_override":"auto","dnd_until":null,"profile_rev":7
            })))
            .mount(&server)
            .await;
        Mock::given(method("PATCH"))
            .and(path("/api/users/me/profile"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                "id":"u1","presence_override":"away","dnd_until":null,"profile_rev":8
            })))
            .mount(&server)
            .await;
        // Opening reads the settings; choosing before they arrive sends nothing.
        press(&mut app, KeyCode::Char('A'));
        assert!(app.own.profile_in_flight);
        press(&mut app, KeyCode::Enter);
        assert!(!app.own.menu.busy);
        assert!(
            app.own
                .menu
                .error
                .as_deref()
                .unwrap()
                .contains("読み込んでいます")
        );
        timeout(Duration::from_secs(5), async {
            while app.own.profile_in_flight {
                app.on_app_event(events.recv().await.unwrap());
            }
        })
        .await
        .unwrap();
        // Then the save carries the revision read.
        press(&mut app, KeyCode::Enter);
        settle(&mut app, &mut events).await;
        assert_eq!(
            patches(&server).await,
            vec![json!({"presence":"away","base_rev":7})]
        );
    }

    #[tokio::test]
    async fn own_menu_does_not_swap_the_first_action_under_the_cursor() {
        let server = MockServer::start().await;
        let (mut app, _events) = super::super::tests::api_test_app(&server.uri());
        read_own(&mut app);
        app.own.manual_away = Some(false);
        press(&mut app, KeyCode::Char('A'));
        assert_eq!(app.own.menu.choice, Some(OwnAction::Away));
        // Another device sets manual away: the first action becomes "set active".
        app.own.manual_away = Some(true);
        press(&mut app, KeyCode::Enter);
        assert!(!app.own.menu.busy);
        assert!(
            app.own
                .menu
                .error
                .as_deref()
                .unwrap()
                .contains("選び直して")
        );
        tokio::time::sleep(Duration::from_millis(50)).await;
        assert!(patches(&server).await.is_empty());
    }

    #[tokio::test]
    async fn own_menu_saves_from_the_revision_it_showed_and_keeps_a_newer_pause() {
        let server = MockServer::start().await;
        let (mut app, mut events) = super::super::tests::api_test_app(&server.uri());
        let soon: Timestamp = (Timestamp::now() + 30.minutes())
            .round(jiff::Unit::Second)
            .unwrap();
        let later: Timestamp = (Timestamp::now() + 2.hours())
            .round(jiff::Unit::Second)
            .unwrap();
        let profile = |until: Timestamp, rev: i64| -> MyProfile {
            serde_json::from_value(json!({
                "id":"u1","presence_override":"auto","dnd_until":until.to_string(),"profile_rev":rev
            }))
            .unwrap()
        };
        let newer = json!({
            "id":"u1","presence_override":"auto","dnd_until":later.to_string(),"profile_rev":6
        });
        Mock::given(method("PATCH"))
            .and(path("/api/users/me/profile"))
            .respond_with(ResponseTemplate::new(409).set_body_json(json!({
                "error":"profile_conflict","code":"profile_conflict","profile":newer
            })))
            .mount(&server)
            .await;
        // Paused for 30 minutes (revision 5) when the menu opens.
        app.finish_own_profile(app.own.generation, Ok(profile(soon, 5)));
        press(&mut app, KeyCode::Char('A'));
        app.own.menu.choice = Some(OwnAction::Resume);
        // Another device lengthens the pause to 2 hours, and this client reads it.
        app.finish_own_profile(app.own.generation, Ok(profile(later, 6)));
        assert_eq!(app.own.rev, Some(6));
        press(&mut app, KeyCode::Enter);
        settle(&mut app, &mut events).await;
        // Sent from revision 5: the server refuses instead of cancelling the newer pause.
        assert_eq!(
            patches(&server).await,
            vec![json!({"dnd_until":null,"base_rev":5})]
        );
        assert_eq!(app.own.dnd_at(Timestamp::now()), Some(later));
        assert_eq!(app.own.menu.error.as_deref(), Some(OWN_CONFLICT_MESSAGE));
        // Chosen again after the conflict showed the current settings: from that revision.
        assert_eq!(app.own.menu.rev, Some(6));
    }

    #[tokio::test]
    async fn own_menu_answers_older_than_a_read_do_not_bring_back_old_settings() {
        let server = MockServer::start().await;
        let (mut app, _events) = super::super::tests::api_test_app(&server.uri());
        let until: Timestamp = (Timestamp::now() + 2.hours())
            .round(jiff::Unit::Second)
            .unwrap();
        // A read on coming back to the front already has revision 5 (paused on another device).
        app.finish_own_profile(
            app.own.generation,
            Ok(serde_json::from_value(json!({
                "id":"u1","presence_override":"auto","dnd_until":until.to_string(),"profile_rev":5
            }))
            .unwrap()),
        );
        app.mode = Mode::OwnMenu;
        app.own.menu.busy = true;
        let seq = app.own.menu.seq;
        // The answer of this device's earlier save (revision 4) arrives afterwards.
        app.finish_own(
            seq,
            OwnAction::Away,
            Ok(serde_json::from_value(json!({
                "id":"u1","presence":"away","presence_override":"away","dnd_until":null,
                "profile_rev":4
            }))
            .unwrap()),
        );
        assert_eq!(app.mode, Mode::Normal);
        assert!(app.notice.is_some());
        assert_eq!(app.own.rev, Some(5));
        assert_eq!(app.own.dnd_at(Timestamp::now()), Some(until));
        assert_ne!(app.own.manual_away, Some(true));
        // A conflict answered with an older revision does not either.
        app.mode = Mode::OwnMenu;
        app.finish_own(
            seq,
            OwnAction::Resume,
            Err(SaveError::Conflict(Box::new(
                serde_json::from_value(json!({
                    "id":"u1","presence_override":"auto","dnd_until":null,"profile_rev":3
                }))
                .unwrap(),
            ))),
        );
        assert_eq!(app.own.dnd_at(Timestamp::now()), Some(until));
        assert!(app.own.menu.error.is_some());
    }

    #[tokio::test]
    async fn the_own_menu_reads_the_settings_again_while_the_shape_has_no_own_row() {
        let server = MockServer::start().await;
        let (mut app, mut events) = super::super::tests::api_test_app(&server.uri());
        Mock::given(method("GET"))
            .and(path("/api/users/me/profile"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                "id":"u1","presence_override":"auto","dnd_until":null,"profile_rev":1
            })))
            .mount(&server)
            .await;
        let read = |app: &mut App| {
            app.open_own_menu();
            app.own.profile_in_flight
        };
        app.load_own_profile();
        read_settled(&mut app, &mut events).await;
        assert!(app.own.profile.is_some());
        // 参加チャンネルがない利用者は、名簿 Shape に自分の行がない。別の端末で通知を止めても
        // 版が届かないので、本人メニューを開くたびに読む。
        assert!(read(&mut app));
        read_settled(&mut app, &mut events).await;
        // 自分の行が届いたら、新しい版が読み直しを決める（開いただけでは読まない）。
        app.on_shape(ShapeEvent::Batch(
            ShapeId::Users,
            Batch {
                reset: false,
                changes: vec![Change::Upsert {
                    key: "u1".into(),
                    row: json!({"id":"u1","user_name":"alice","profile_rev":"1"})
                        .as_object()
                        .unwrap()
                        .clone(),
                }],
                up_to_date: true,
            },
        ));
        assert!(!read(&mut app));
        // 最後のチャンネルを退出して、自分の行が名簿 Shape から消えた。開くたびにまた読む。
        app.on_shape(ShapeEvent::Batch(
            ShapeId::Users,
            Batch {
                reset: false,
                changes: vec![Change::Delete { key: "u1".into() }],
                up_to_date: true,
            },
        ));
        assert!(read(&mut app));
    }

    #[tokio::test]
    async fn a_newer_own_row_in_the_shape_reads_the_private_settings_once() {
        let server = MockServer::start().await;
        let (mut app, mut events) = super::super::tests::api_test_app(&server.uri());
        let until = (Timestamp::now() + 1.hour())
            .round(jiff::Unit::Second)
            .unwrap();
        Mock::given(method("GET"))
            .and(path("/api/users/me/profile"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                "id":"u1","presence_override":"auto","dnd_until":until.to_string(),
                "profile_rev":4
            })))
            .mount(&server)
            .await;
        app.own.profile_due = None;
        app.own.rev = Some(3);
        let feed = |app: &mut App, rev: &str| {
            app.on_shape(ShapeEvent::Batch(
                ShapeId::Users,
                Batch {
                    reset: false,
                    changes: vec![Change::Upsert {
                        key: "u1".into(),
                        row: json!({"id":"u1","user_name":"alice","profile_rev":rev})
                            .as_object()
                            .unwrap()
                            .clone(),
                    }],
                    up_to_date: true,
                },
            ));
        };
        // The same revision (this device's own save) reads nothing.
        feed(&mut app, "3");
        app.poll_own_profile();
        assert!(!app.own.profile_in_flight);
        // Another device paused notifications: the Shape shows revision 4.
        feed(&mut app, "4");
        app.poll_own_profile();
        assert!(app.own.profile_in_flight);
        timeout(Duration::from_secs(5), async {
            while app.own.profile_in_flight {
                app.on_app_event(events.recv().await.unwrap());
            }
        })
        .await
        .unwrap();
        assert_eq!(app.own.dnd_at(Timestamp::now()), Some(until));
        app.poll_own_profile();
        assert!(!app.own.profile_in_flight);
        let reads = server
            .received_requests()
            .await
            .unwrap()
            .iter()
            .filter(|r| r.method.as_str() == "GET" && r.url.path() == "/api/users/me/profile")
            .count();
        assert_eq!(reads, 1);
    }

    #[tokio::test]
    async fn a_reopened_user_does_not_take_the_answer_of_a_query_from_before_closing() {
        let (mut app, _events) = super::super::tests::api_test_app("http://127.0.0.1:9");
        let detail = |app: &mut App| {
            app.mode = Mode::UserDetail {
                user_id: "u3".into(),
            };
        };
        detail(&mut app);
        let (seq, _) = app
            .own
            .presences
            .start(Instant::now(), app.presence_targets())
            .unwrap();
        // 照会中に u3 の詳細を閉じて、開き直した（tick ごとに対象を見直す）。
        app.mode = Mode::Normal;
        app.poll_presence_query();
        detail(&mut app);
        app.poll_presence_query();
        app.on_app_event(AppEvent::PresenceQueried {
            seq,
            result: Ok(vec![PresenceRow {
                user_id: "u3".into(),
                presence: "active".into(),
            }]),
        });
        // 閉じる前に始めた照会の応答は使わず、開き直した後の照会で読む。
        assert_eq!(app.own.presences.get("u3"), None);
        let later = Instant::now() + Duration::from_secs(5);
        assert!(
            app.own
                .presences
                .start(later, app.presence_targets())
                .is_some()
        );
    }

    #[tokio::test]
    async fn losing_focus_or_the_connection_stops_the_query_in_flight() {
        let server = MockServer::start().await;
        let (mut app, mut events) = super::super::tests::api_test_app(&server.uri());
        Mock::given(method("POST"))
            .and(path("/api/presence/query"))
            .respond_with(
                ResponseTemplate::new(200)
                    .set_body_json(json!({"users":[{"user_id":"u3","presence":"active"}]}))
                    .set_delay(Duration::from_millis(300)),
            )
            .mount(&server)
            .await;
        app.mode = Mode::UserDetail {
            user_id: "u3".into(),
        };
        let answered = async |events: &mut tokio::sync::mpsc::UnboundedReceiver<AppEvent>| {
            tokio::time::sleep(Duration::from_millis(800)).await;
            let mut answers = 0;
            while let Ok(event) = events.try_recv() {
                if matches!(event, AppEvent::PresenceQueried { .. }) {
                    answers += 1;
                }
            }
            answers
        };
        // 前面から外れたら、照会中の要求を中止する（復帰後の照会と並べない）。
        app.poll_presence_query();
        app.on_terminal_event(Event::FocusLost);
        assert_eq!(answered(&mut events).await, 0);
        // 接続が切れた（heartbeat が届かなかった）ときも同じ。
        app.own.presences.wake();
        app.poll_presence_query();
        app.on_app_event(AppEvent::HeartbeatDone {
            sent: None,
            generation: app.own.generation,
            result: Err(()),
        });
        assert_eq!(answered(&mut events).await, 0);
    }

    #[tokio::test]
    async fn a_query_started_before_the_terminal_lost_focus_is_not_used_after_it_returns() {
        let (mut app, _events) = super::super::tests::api_test_app("http://127.0.0.1:9");
        let asked = vec![target("u2", None)];
        let (seq, _) = app
            .own
            .presences
            .start(Instant::now(), asked.clone())
            .unwrap();
        app.on_terminal_event(Event::FocusLost);
        app.on_terminal_event(Event::FocusGained);
        // 前面から外れる前に始めた照会の応答（その後に相手が離席したかもしれない）。
        app.on_app_event(AppEvent::PresenceQueried {
            seq,
            result: Ok(vec![PresenceRow {
                user_id: "u2".into(),
                presence: "active".into(),
            }]),
        });
        assert_eq!(app.own.presences.get("u2"), None);
        // 前面に戻ったら、古い応答から 30 秒待たずに、新しい照会をすぐ始める。
        assert!(app.own.presences.start(Instant::now(), asked).is_some());
    }

    #[tokio::test]
    async fn presence_query_names_dm_peers_and_the_detail_user_with_channels() {
        let server = MockServer::start().await;
        let (mut app, mut events) = super::super::tests::api_test_app(&server.uri());
        app.own.network = true;
        Mock::given(method("POST"))
            .and(path("/api/presence/query"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                "users":[{"user_id":"u2","presence":"active"},{"user_id":"u3","presence":"away"}]
            })))
            .mount(&server)
            .await;
        let batch = |rows: Vec<(&str, Value)>| Batch {
            reset: false,
            changes: rows
                .into_iter()
                .map(|(key, row)| Change::Upsert {
                    key: key.into(),
                    row: row.as_object().unwrap().clone(),
                })
                .collect(),
            up_to_date: true,
        };
        app.on_shape(ShapeEvent::Batch(
            ShapeId::Users,
            batch(vec![
                (
                    "u1",
                    json!({"id":"u1","user_name":"alice","display_name":"Alice"}),
                ),
                (
                    "u2",
                    json!({"id":"u2","user_name":"bob","display_name":"Bob"}),
                ),
                (
                    "u3",
                    json!({"id":"u3","user_name":"carol","display_name":"Carol"}),
                ),
            ]),
        ));
        app.on_shape(ShapeEvent::Batch(
            ShapeId::Channels,
            batch(vec![(
                "d1",
                json!({"id":"d1","channel_name":"dm:u1:u2","is_private":"t","is_dm":"t"}),
            )]),
        ));
        app.on_shape(ShapeEvent::Batch(
            ShapeId::ChannelUsers,
            batch(vec![
                ("a", json!({"user_id":"u1","channel_id":"d1"})),
                ("b", json!({"user_id":"u2","channel_id":"d1"})),
            ]),
        ));
        app.mode = Mode::UserDetail {
            user_id: "u3".into(),
        };
        app.current = Some("c9".into());
        assert_eq!(
            app.presence_targets(),
            vec![target("u3", Some("c9")), target("u2", Some("d1"))]
        );
        app.poll_presence_query();
        timeout(Duration::from_secs(5), async {
            while app.own.presences.get("u2").is_none() {
                app.on_app_event(events.recv().await.unwrap());
            }
        })
        .await
        .unwrap();
        assert_eq!(app.presence_of("u2"), Some(Presence::Active));
        assert_eq!(app.presence_of("u3"), Some(Presence::Away));
        let queries: Vec<Value> = server
            .received_requests()
            .await
            .unwrap()
            .into_iter()
            .filter(|request| request.url.path() == "/api/presence/query")
            .map(|request| request.body_json().unwrap())
            .collect();
        assert_eq!(
            queries,
            vec![json!({"users":[
                {"user_id":"u3","channel_id":"c9"},
                {"user_id":"u2","channel_id":"d1"},
            ]})]
        );
    }
}
