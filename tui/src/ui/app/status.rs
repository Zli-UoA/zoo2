//! 自分のステータスの編集と、ユーザーの詳細（docs/user-status.md）。
//!
//! 保存は `PATCH /api/users/me/profile` の 1 回だけで、文・絵文字・期限を必ず一緒に送る。
//! 表示は users Shape の行から作り、保存後の反映も Shape で受け取る。Shape に反映されるまでは、
//! 保存の応答を次の編集の初期値にする（Web の LiveUserStatus と同じ）。どの保存が反映されたかは、
//! 値ではなくサーバーが付ける `profile_rev` で判定し、保存には編集を始めた版を `base_rev` で送る。

use jiff::{Timestamp, ToSpan, Zoned, civil::DateTime, tz::TimeZone};
use zoo2_client_core::mfm::resolve_emoji;

use super::{App, AppEvent, Focus, KeyCode, KeyEvent, KeyModifiers, Mode};
use crate::api::{MyProfile, ProfileConflict};
use crate::electric::ShapeId;
use crate::ui::app::SidebarItem;

/// 保存の応答を待つ上限。過ぎたら失敗として入力を残し、もう一度保存できるようにする（Web と同じ）。
/// 待つのをやめた要求は捨てるので、遅れて届いた応答が古い値を戻すことはない。
pub(super) const SAVE_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(15);

/// `PgUp`・`PgDn` で動かす行数。
const STATUS_SCROLL_ROWS: isize = 4;

/// 文と絵文字の上限（Unicode のスカラー値の数。サーバーと同じ）。
pub(in crate::ui) const STATUS_MAX_CHARS: usize = 100;

/// 期限の選択肢。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(in crate::ui) enum Expiry {
    /// 今の期限（UTC）を維持する。
    Keep(DateTime),
    HalfHour,
    Hour,
    /// 端末のタイムゾーンでの次の 0 時。
    EndOfToday,
    Never,
}

impl Expiry {
    pub(in crate::ui) fn label(self) -> &'static str {
        match self {
            Expiry::Keep(_) => "現在の期限を維持",
            Expiry::HalfHour => "30分後",
            Expiry::Hour => "1時間後",
            Expiry::EndOfToday => "今日の終わり",
            Expiry::Never => "自動で解除しない",
        }
    }

    /// `now` の時点での期限（UTC）。期限なしは None。
    pub(in crate::ui) fn at(self, now: Timestamp) -> Option<Timestamp> {
        match self {
            Expiry::Keep(at) => at.to_zoned(TimeZone::UTC).ok().map(|at| at.timestamp()),
            Expiry::HalfHour => Some(now + 30.minutes()),
            Expiry::Hour => Some(now + 1.hour()),
            Expiry::EndOfToday => {
                let local = now.to_zoned(TimeZone::system());
                let tomorrow = local.date().tomorrow().ok()?;
                tomorrow
                    .to_zoned(TimeZone::system())
                    .ok()
                    .map(|at| at.timestamp())
            }
            Expiry::Never => None,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub(in crate::ui) enum Field {
    #[default]
    Emoji,
    Text,
    Expiry,
}

/// 自分のステータス（保存した形のまま。期限は UTC）と、その値の `profile_rev`。編集の初期値に使う。
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct OwnStatus {
    emoji: String,
    text: String,
    expires_at: Option<DateTime>,
    rev: i64,
}

impl OwnStatus {
    fn from_user(user: &zoo2_client_core::electric::rows::User) -> Self {
        OwnStatus {
            emoji: user.status_emoji.clone(),
            text: user.status_text.clone(),
            expires_at: user.status_expires_at,
            rev: user.profile_rev,
        }
    }

    /// `GET`・`PATCH /api/users/me/profile` の応答。読めない期限は、Shape の行と同じく出さない。
    pub(super) fn from_profile(profile: &MyProfile) -> Self {
        let raw = profile
            .status_expires_at
            .as_deref()
            .filter(|value| !value.is_empty());
        let expires_at = raw.and_then(zoo2_client_core::notify::parse_timestamptz);
        let rev = profile.profile_rev.unwrap_or(0);
        if raw.is_some() && expires_at.is_none() {
            return OwnStatus {
                rev,
                ..OwnStatus::default()
            };
        }
        OwnStatus {
            emoji: profile.status_emoji.clone().unwrap_or_default(),
            text: profile.status_text.clone().unwrap_or_default(),
            expires_at,
            rev,
        }
    }

    #[cfg(test)]
    pub(in crate::ui) fn for_test(emoji: &str, text: &str, expires_at: Option<DateTime>) -> Self {
        OwnStatus {
            emoji: emoji.into(),
            text: text.into(),
            expires_at,
            rev: 0,
        }
    }

    /// 表示用の絵文字・本文・期限（UTC）。
    pub(in crate::ui) fn parts(&self) -> (&str, &str, Option<DateTime>) {
        (&self.emoji, &self.text, self.expires_at)
    }

    /// `now`（UTC）の時点で見えるもの。期限切れなら空にする（版は残す）。
    pub(in crate::ui) fn live(self, now: DateTime) -> Self {
        if self.expires_at.is_some_and(|at| at <= now) {
            OwnStatus {
                rev: self.rev,
                ..OwnStatus::default()
            }
        } else {
            self
        }
    }

    /// 版の新しい方。同じ版なら `self`（Shape の行を先に渡す。期限切れの清掃は版を変えないため）。
    fn newer(self, other: Option<OwnStatus>) -> OwnStatus {
        match other {
            Some(other) if other.rev > self.rev => other,
            _ => self,
        }
    }
}

/// 保存の失敗。
#[derive(Debug)]
pub enum SaveError {
    /// 409 `profile_conflict`。保存されている版が編集を開いた値の版と違った（いつ・なぜ更新されたかは分からない）。今の自分のプロフィール。
    Conflict(Box<MyProfile>),
    Failed(String),
}

/// 保存されている版が、編集を開いた値の版より新しかったときの知らせ（Web の `userStatus.conflict` と同じ）。
/// サーバーは保存の時点で版の違いを判定するだけなので、いつ・なぜ更新されたか（編集を開く前に届いていなかった
/// 別の端末の保存、編集中の保存、待つのをやめた自分の先の保存）は断定しない。
const CONFLICT_MESSAGE: &str = "保存されているプロフィールが、この編集で読み込んだものより新しくなっていました。現在の値を確かめて、もう一度保存してください。";

/// 消す保存が 409 になったが、保存されている今のステータスがすでに空だったときの知らせ（Web の
/// `userStatus.alreadyCleared` と同じ）。
const ALREADY_CLEARED_MESSAGE: &str = "ステータスはすでに解除されています。";

/// 枠に入らない表示の位置（`PgUp`・`PgDn`）。ステータスの編集とユーザーの詳細で使う。
#[derive(Debug, Default)]
pub(in crate::ui) struct Scroll {
    /// 既定の位置からずらした行数。0 なら既定の位置。
    pub(in crate::ui) offset: isize,
    /// 最後に描いたときの既定の先頭行・先頭行・先頭行の上限（`PgUp`・`PgDn` を範囲内に収める）。
    pub(in crate::ui) drawn: std::cell::Cell<(usize, usize, usize)>,
}

impl Scroll {
    /// `PgUp`・`PgDn` なら位置を動かして true を返す。
    fn on_key(&mut self, code: KeyCode) -> bool {
        let step = match code {
            KeyCode::PageUp => -STATUS_SCROLL_ROWS,
            KeyCode::PageDown => STATUS_SCROLL_ROWS,
            _ => return false,
        };
        let (anchor, first, last) = self.drawn.get();
        let next = first.saturating_add_signed(step).min(last);
        self.offset = next as isize - anchor as isize;
        true
    }
}

/// 名簿（users Shape）にいない相手の詳細で読むステータス。共通のチャンネルがない相手は名簿に
/// いないので、開いたときだけ `GET /api/users/{id}/profile` で読み、それまでは「未設定」ではなく
/// 読み込み中と示す。
#[derive(Debug, Default)]
pub(in crate::ui) struct Outside {
    /// 取得の番号。閉じたあとや開き直したあとの古い応答を捨てる。
    seq: u64,
    /// 対象の相手と、その取得の状態。
    pub(in crate::ui) current: Option<(String, OutsideState)>,
    /// 詳細を開いている相手と、そのタイムゾーンの取得の状態。名簿にはタイムゾーンがないので、
    /// 名簿にいる相手も開いたときに 1 回読む（ステータスは名簿の値をすぐ示す）。
    pub(in crate::ui) zone: Option<(String, ZoneRead)>,
    /// 詳細を開いている相手が、最後に確かめたとき名簿にいたなら、その相手。名簿から外れるたびに
    /// （外れた後に戻って、また外れたときも）読んだ値と取得中の応答を捨てて読み直す。
    rostered: Option<String>,
}

/// 相手のタイムゾーンの取得の状態。
#[derive(Debug, Clone, PartialEq, Eq)]
pub(in crate::ui) enum ZoneRead {
    Loading,
    /// 読めなかった。`r` で読み直す（未設定とは示さない）。
    Failed,
    /// 読んだ値。未設定なら None で、時刻の行を出さない。
    Loaded(Option<String>),
}

#[derive(Debug, Clone)]
pub(in crate::ui) enum OutsideState {
    /// 名簿の初回同期を待っている（行が届いていないだけの相手を読まないため）。読み込み中と示す。
    WaitingRoster,
    Loading,
    Failed,
    /// 表示名と、読んだステータス（期限は表示の時点で判定する）。
    Loaded {
        name: Option<String>,
        status: OwnStatus,
    },
}

#[derive(Debug, Default)]
pub(in crate::ui) struct Editor {
    pub(in crate::ui) emoji: String,
    pub(in crate::ui) text: String,
    pub(in crate::ui) field: Field,
    pub(in crate::ui) choices: Vec<Expiry>,
    pub(in crate::ui) choice: usize,
    /// 保存の応答を待っている。編集を閉じても残し、応答までは次の保存を始めない（あとから
    /// 送った保存が先に確定して、前の保存に上書きされないように）。
    pub(in crate::ui) busy: bool,
    /// 保存の応答を待つ間に開こうとした。応答が届いたら開く。
    reopen: bool,
    /// 待っている保存が、ステータスを消す保存（`Ctrl+D`、または文も絵文字も空の `Enter`）か。
    clearing: bool,
    /// 保存の失敗。入力は残す。
    pub(in crate::ui) error: Option<String>,
    /// 保存の番号。閉じたあとや、やり直したあとの古い応答を捨てる。
    seq: u64,
    /// サーバーが答えたうちで最も新しい自分のプロフィール（保存の応答と、409 で届いた今の値）。
    /// Shape の自分の行がこの版に届くまで、次の編集の初期値にする。最も新しいものだけを持てば
    /// よい（それ以上の版の行が届けば、それまでの保存はすべて反映済み）。閉じたあとの応答も使う。
    known: Option<OwnStatus>,
    /// 編集を始めた値の版。保存で `base_rev` として送る。
    base_rev: i64,
    /// 409 で届いた、サーバーに今保存されている値。入力の下に示し、`Ctrl+R` で入力に写す。
    pub(in crate::ui) conflict: Option<OwnStatus>,
    /// 狭い端末での表示位置（409 の後の今の値や、下書きを `PgUp`・`PgDn` で見る）。
    pub(in crate::ui) view: Scroll,
    /// Shape に自分の行がなく、本人のプロフィールの取得（在席と共有）を待っているか。
    fetching: bool,
    /// テストで短くする保存の上限。None なら [`SAVE_TIMEOUT`]。
    save_timeout: Option<std::time::Duration>,
}

/// 入力から端末の制御文字を除く（改行・タブは空白にする）。
fn clean(input: &str) -> String {
    input
        .chars()
        .filter_map(|c| match c {
            '\n' | '\r' | '\t' => Some(' '),
            c if c.is_control() => None,
            c => Some(c),
        })
        .collect()
}

impl Editor {
    fn open(&mut self, status: OwnStatus) {
        let OwnStatus {
            emoji,
            text,
            expires_at,
            rev,
        } = status;
        *self = Editor {
            emoji: clean(&emoji),
            text: clean(&text),
            seq: self.seq,
            known: self.known.take(),
            base_rev: rev,
            // 開いたら、それより前に始めた取得の応答は使わない（待つのをやめる）。
            fetching: false,
            save_timeout: self.save_timeout,
            ..Editor::default()
        };
        if let Some(at) = expires_at {
            self.choices.push(Expiry::Keep(at));
        }
        self.choices.extend([
            Expiry::HalfHour,
            Expiry::Hour,
            Expiry::EndOfToday,
            Expiry::Never,
        ]);
        // 期限があれば維持し、なければ自動で解除しない（Web と同じ）。
        self.choice = if expires_at.is_some() {
            0
        } else {
            self.choices.len() - 1
        };
    }

    pub(in crate::ui) fn expiry(&self) -> Expiry {
        self.choices
            .get(self.choice)
            .copied()
            .unwrap_or(Expiry::Never)
    }

    fn has_status(&self) -> bool {
        !self.emoji.trim().is_empty() || !self.text.trim().is_empty()
    }

    /// 保存できない理由。
    pub(in crate::ui) fn issue(&self, now: Timestamp) -> Option<&'static str> {
        if self.text.trim().chars().count() > STATUS_MAX_CHARS {
            return Some("ステータスは100文字までです。");
        }
        let emoji = self.emoji.trim();
        if emoji.chars().count() > STATUS_MAX_CHARS {
            return Some("絵文字は100文字までです。");
        }
        // Web などで選んだ Emoji Kitchen は、2つの実在する絵文字の組なら、そのまま残して保存できる。
        let kitchen = emoji.starts_with("kitchen:");
        if kitchen && zoo2_client_core::electric::rows::kitchen_label(emoji).is_none() {
            return Some("Emoji Kitchen の絵文字を読み取れません。");
        }
        if !emoji.is_empty() && !kitchen && resolve_emoji(emoji).is_none() {
            return Some("絵文字を読み取れません（例: 🎉、tada、:name:）。");
        }
        if self.has_status() && self.expiry().at(now).is_some_and(|at| at <= now) {
            return Some("期限が過ぎています。期限を選び直してください。");
        }
        None
    }

    fn push(&mut self, input: &str) {
        let input = clean(input);
        match self.field {
            Field::Emoji => self.emoji.push_str(&input),
            Field::Text => self.text.push_str(&input),
            Field::Expiry => return,
        }
        self.error = None;
    }

    fn step_choice(&mut self, delta: isize) {
        let len = self.choices.len().max(1) as isize;
        self.choice = (self.choice as isize + delta).rem_euclid(len) as usize;
        self.error = None;
    }

    fn step_field(&mut self, forward: bool) {
        self.field = match (self.field, forward) {
            (Field::Emoji, true) | (Field::Expiry, false) => Field::Text,
            (Field::Text, true) | (Field::Emoji, false) => Field::Expiry,
            (Field::Expiry, true) | (Field::Text, false) => Field::Emoji,
        };
    }
}

/// 一覧に添える絵文字。長いカスタム絵文字の名前は先頭だけにする。
pub(in crate::ui) fn short_emoji(label: &str) -> String {
    const MAX: usize = 16;
    if label.chars().count() <= MAX {
        label.to_owned()
    } else {
        let head: String = label.chars().take(MAX - 1).collect();
        format!("{head}…")
    }
}

/// 端末の時計で、今の UTC の時刻（ステータスの期限との比較に使う）。
pub(in crate::ui) fn now_utc() -> DateTime {
    Timestamp::now().to_zoned(TimeZone::UTC).datetime()
}

impl App {
    /// 自分のステータスの編集を開く。保存した値が Shape に反映される前なら保存の応答から、
    /// それ以外は Shape の自分の行から始める。Shape の同期前は開かない（空の値から始めると、
    /// 本文だけを直して保存したときに、サーバーの絵文字と期限まで消してしまう）。
    pub(super) fn open_status_editor(&mut self) {
        if self.status_editor.busy {
            self.status_editor.reopen = true;
            self.notify("前の保存を待っています。終わったら開きます");
            return;
        }
        // 自分の行が先に届いていても、同期が終わるまでは古い値かもしれない。
        if !self.store.is_synced(&ShapeId::Users) {
            self.notify("ユーザー一覧を読み込み中です。読み込み後に開いてください");
            return;
        }
        let now = now_utc();
        let known = self.status_editor.known.clone();
        // 本人メニューの保存や前面への復帰で読んだ本人のプロフィールも、版で比べる（Shape に
        // 届く前に開いても、自分の直前の保存より古い値から始めない）。同じ版なら Shape。
        let read = self.own.profile.as_ref().map(OwnStatus::from_profile);
        let status = match self.store.user(&self.me.id).map(OwnStatus::from_user) {
            Some(own) => own.newer(read).newer(known),
            // ゲストや、チャンネルに参加していないユーザーは共有の Shape にいない。在席の処理が
            // 読んだ本人のプロフィール（起動時と前面への復帰時に読む）と保存の応答のうち、版の
            // 新しい方から始める。読めていなければ、その取得を 1 つだけ待つ。別の端末での後の
            // 変更は、保存が 409 になって分かる。
            None => match &self.own.profile {
                Some(profile) => OwnStatus::from_profile(profile).newer(known),
                None => return self.fetch_own_status(),
            },
        };
        self.status_editor.open(status.live(now));
        self.mode = Mode::StatusEditor;
    }

    /// Shape にない自分のステータスを、在席の処理と共有する `GET /api/users/me/profile` の
    /// 取得で読み、編集を開く。取得中ならその完了を待ち、別の要求は出さない。
    fn fetch_own_status(&mut self) {
        self.status_editor.fetching = true;
        self.load_own_profile();
    }

    /// 本人のプロフィールの取得が終わったとき（`finish_own_profile` から）。
    pub(super) fn finish_own_status(&mut self, result: Result<MyProfile, String>) {
        let editor = &mut self.status_editor;
        // 取得中に Shape から開いていたら、この応答は古いかもしれないので捨てる（編集中の値と、
        // 進行中の保存を残す）。
        if !editor.fetching {
            return;
        }
        editor.fetching = false;
        if editor.busy {
            return;
        }
        // 待つ間に別の画面へ移っていたら開かない。
        let waiting = match &self.mode {
            Mode::Normal => true,
            Mode::UserDetail { user_id } => *user_id == self.me.id,
            _ => false,
        };
        match result {
            Ok(profile) if waiting => {
                let status = OwnStatus::from_profile(&profile).newer(editor.known.clone());
                editor.open(status.live(now_utc()));
                self.mode = Mode::StatusEditor;
            }
            Ok(_) => {}
            Err(err) => self.notify(format!(
                "ステータスを読み込めないため、編集を開けません: {err}"
            )),
        }
    }

    /// サーバーが答えた自分のプロフィールを覚える（版の新しい方だけを残す）。
    pub(super) fn learn_own_status(&mut self, status: OwnStatus) {
        let editor = &mut self.status_editor;
        editor.known = Some(match editor.known.take() {
            Some(known) => known.newer(Some(status)),
            None => status,
        });
    }

    /// 詳細を開くユーザー。選択中のメッセージの投稿者、1 対 1 DM の相手、自分の順に選ぶ。
    pub(super) fn open_user_detail(&mut self) {
        let author = self.focused_message().and_then(|(channel_id, message_id)| {
            self.store
                .message(&channel_id, &message_id)
                .map(|message| message.user_id.clone())
        });
        let channel_id = match self.focus {
            Focus::Sidebar => match self.sidebar_items().get(self.sidebar_index) {
                Some(SidebarItem::Channel(id) | SidebarItem::Pinned(id)) => Some(id.clone()),
                _ => None,
            },
            _ => self.current.clone(),
        };
        let peer = channel_id
            .and_then(|id| self.store.channel(&id))
            .and_then(|channel| self.store.dm_peer(channel, &self.me.id))
            .map(str::to_owned);
        let user_id = author.or(peer).unwrap_or_else(|| self.me.id.clone());
        self.user_detail = Scroll::default();
        self.load_outside(&user_id);
        self.mode = Mode::UserDetail { user_id };
    }

    /// 相手のプロフィールを 1 回読む。名簿にいない相手はステータスも、名簿にいる相手は
    /// タイムゾーンだけを使う（ステータスは Shape の行）。自分は相手のプロフィールではなく、本人の
    /// 設定を読み直す（別の端末でのタイムゾーンだけの変更は版を進めないため）。
    fn load_outside(&mut self, user_id: &str) {
        self.outside.seq += 1;
        self.outside.zone = None;
        self.outside.rostered = self
            .store
            .user(user_id)
            .is_some()
            .then(|| user_id.to_owned());
        if user_id == self.me.id {
            self.outside.current = None;
            // タイムゾーンだけの保存は版を進めないので、別の端末での変更はここで読む。
            if self.own.profile_in_flight {
                self.own.profile_due = Some(std::time::Instant::now());
            } else {
                self.load_own_profile();
            }
            return;
        }
        if self.store.user(user_id).is_some() {
            self.outside.current = None;
            self.outside.zone = Some((user_id.to_owned(), ZoneRead::Loading));
            self.spawn_profile_read(user_id);
            return;
        }
        // 起動直後は、共同チャンネルの相手の行がまだ届いていないだけかもしれない。同期を待つ。
        if !self.store.is_synced(&ShapeId::Users) {
            self.outside.current = Some((user_id.to_owned(), OutsideState::WaitingRoster));
            return;
        }
        self.outside.current = Some((user_id.to_owned(), OutsideState::Loading));
        self.spawn_profile_read(user_id);
    }

    fn spawn_profile_read(&mut self, user_id: &str) {
        let seq = self.outside.seq;
        let api = self.api.clone();
        let tx = self.app_tx.clone();
        let id = user_id.to_owned();
        tokio::spawn(async move {
            let result = api.user_profile(&id).await.map_err(|err| err.to_string());
            let _ = tx.send(AppEvent::OutsideProfileLoaded { seq, result });
        });
    }

    /// 名簿が届いたとき。同期を待っていた相手が同期後も名簿にいなければ読む（いれば名簿の値を使う）。
    /// 名簿にいる相手として開いた詳細の相手が名簿から外れたら（最後の共通チャンネルを離れた。ゲスト
    /// は閲覧できなくなる）、読んだ値も取得中の応答も捨て、名簿にいない相手として読み直す。
    pub(super) fn resume_outside(&mut self) {
        if let Some((id, OutsideState::WaitingRoster)) = &self.outside.current
            && self.store.is_synced(&ShapeId::Users)
        {
            let id = id.clone();
            self.load_outside(&id);
            return;
        }
        if let Mode::UserDetail { user_id } = &self.mode
            && *user_id != self.me.id
            && self.store.is_synced(&ShapeId::Users)
        {
            let id = user_id.clone();
            if self.store.user(&id).is_some() {
                // 名簿に戻った。次に外れたときも読み直す。
                self.outside.rostered = Some(id);
            } else if self.outside.rostered.as_deref() == Some(id.as_str()) {
                self.load_outside(&id);
            }
        }
    }

    pub(super) fn finish_outside(&mut self, seq: u64, result: Result<MyProfile, String>) {
        if seq != self.outside.seq {
            return;
        }
        if let Mode::UserDetail { user_id } = &self.mode {
            match &result {
                Ok(profile) => {
                    self.outside.zone =
                        Some((user_id.clone(), ZoneRead::Loaded(profile.time_zone.clone())));
                }
                // 名簿にいる相手は、時刻の行に失敗と再試行を示す（名簿にいない相手はステータスの行が示す）。
                // 読み始めた後に名簿に加わった相手も、今は名簿のステータスを示すので時刻の行に示す。
                // 読み込み中の時刻の行も失敗と再試行に変える。同期済みの名簿から外れた相手は
                // resume_outside で読み直すので、ここに来るのは名簿の shape を読み直している間だけ。
                Err(_) => {
                    let loading = matches!(
                        &self.outside.zone,
                        Some((id, ZoneRead::Loading)) if id == user_id
                    );
                    if loading || self.store.user(user_id).is_some() {
                        self.outside.zone = Some((user_id.clone(), ZoneRead::Failed));
                    }
                }
            }
        }
        if let Some((_, state)) = &mut self.outside.current {
            *state = match result {
                Ok(profile) => OutsideState::Loaded {
                    name: profile
                        .display_name
                        .clone()
                        .filter(|name| !name.is_empty())
                        .or(profile.user_name.clone()),
                    status: OwnStatus::from_profile(&profile),
                },
                Err(_) => OutsideState::Failed,
            };
        }
    }

    pub(super) fn on_user_detail_key(&mut self, key: KeyEvent, user_id: String) {
        // 狭い端末で枠に入らない本文の続きと期限を見る。
        if self.user_detail.on_key(key.code) {
            return;
        }
        match key.code {
            KeyCode::Char('s') if user_id == self.me.id => self.open_status_editor(),
            KeyCode::Char('A') if user_id == self.me.id => self.open_own_menu(),
            KeyCode::Char('r')
                if matches!(
                    &self.outside.current,
                    Some((id, OutsideState::Failed)) if *id == user_id
                ) || matches!(
                    &self.outside.zone,
                    Some((id, ZoneRead::Failed)) if *id == user_id
                ) =>
            {
                self.load_outside(&user_id)
            }
            KeyCode::Esc | KeyCode::Char('q' | 'U') | KeyCode::Enter => {
                // 閉じたあとに届いた応答は使わない。
                self.outside.seq += 1;
                self.outside.current = None;
                self.outside.zone = None;
                self.mode = Mode::Normal;
            }
            _ => {}
        }
    }

    pub(super) fn on_status_paste(&mut self, text: &str) {
        if !self.status_editor.busy {
            self.status_editor.push(text);
        }
    }

    pub(super) fn on_status_key(&mut self, key: KeyEvent) {
        let editor = &mut self.status_editor;
        if key.code == KeyCode::Esc {
            // 保存中に閉じても、保存は待ち続ける（結果は通知に出す）。
            self.mode = Mode::Normal;
            return;
        }
        // 狭い端末で枠に入らない行（409 の後の今の値や、下書き）を見る。
        if editor.view.on_key(key.code) {
            return;
        }
        if editor.busy {
            return;
        }
        let ctrl = key.modifiers.contains(KeyModifiers::CONTROL);
        match key.code {
            KeyCode::Char('d') if ctrl => self.save_status(true),
            // 409 の後に示した今の値を入力に写す。期限は押した時点で判定し、切れていれば未設定。
            KeyCode::Char('r') if ctrl => {
                if let Some(current) = editor.conflict.take() {
                    editor.open(current.live(now_utc()));
                }
            }
            KeyCode::Enter => self.save_status(false),
            KeyCode::Tab | KeyCode::Down => editor.step_field(true),
            KeyCode::BackTab | KeyCode::Up => editor.step_field(false),
            KeyCode::Left if editor.field == Field::Expiry => editor.step_choice(-1),
            KeyCode::Right | KeyCode::Char(' ') if editor.field == Field::Expiry => {
                editor.step_choice(1)
            }
            KeyCode::Backspace => {
                match editor.field {
                    Field::Emoji => editor.emoji.pop(),
                    Field::Text => editor.text.pop(),
                    Field::Expiry => None,
                };
                editor.error = None;
            }
            KeyCode::Char(c)
                if !key
                    .modifiers
                    .intersects(KeyModifiers::CONTROL | KeyModifiers::ALT) =>
            {
                editor.push(c.encode_utf8(&mut [0; 4]));
            }
            _ => {}
        }
    }

    /// 保存する。`clear` なら文・絵文字・期限をすべて消す。
    fn save_status(&mut self, clear: bool) {
        let editor = &mut self.status_editor;
        let now = Timestamp::now();
        let (text, emoji, expires_at) = if clear {
            (String::new(), String::new(), None)
        } else {
            if let Some(issue) = editor.issue(now) {
                editor.error = Some(issue.into());
                return;
            }
            let emoji = editor.emoji.trim();
            let emoji = if emoji.is_empty() {
                String::new()
            } else {
                resolve_emoji(emoji).unwrap_or_else(|| emoji.to_owned())
            };
            let text = editor.text.trim().to_owned();
            // 文も絵文字もなければ、期限も残さない。
            let expires_at = (!text.is_empty() || !emoji.is_empty())
                .then(|| editor.expiry().at(now))
                .flatten()
                .map(|at| at.to_string());
            (text, emoji, expires_at)
        };
        self.profile_save_started();
        let editor = &mut self.status_editor;
        editor.busy = true;
        // 文も絵文字も空の保存は、Enter でも Ctrl+D と同じくステータスを消す保存として扱う。
        editor.clearing = text.is_empty() && emoji.is_empty();
        editor.error = None;
        editor.seq += 1;
        let seq = editor.seq;
        // 編集を始めた値の版。待つのをやめた保存が実は確定していても、次の保存は 409 になり、
        // 黙って上書きしない。
        let base_rev = editor.base_rev;
        let api = self.api.clone();
        let tx = self.app_tx.clone();
        let limit = editor.save_timeout.unwrap_or(SAVE_TIMEOUT);
        tokio::spawn(async move {
            let saving = api.update_status(&text, &emoji, expires_at, base_rev);
            let result = match tokio::time::timeout(limit, saving).await {
                Ok(Ok(profile)) => Ok((clear, profile)),
                Ok(Err(err)) => Err(match err.downcast_ref::<ProfileConflict>() {
                    Some(conflict) => SaveError::Conflict(Box::new(conflict.profile.clone())),
                    None => SaveError::Failed(err.to_string()),
                }),
                Err(_) => Err(SaveError::Failed(
                    "応答がありません。もう一度保存してください".into(),
                )),
            };
            let _ = tx.send(AppEvent::StatusSaved { seq, result });
        });
    }

    pub(super) fn finish_status(&mut self, seq: u64, result: Result<(bool, MyProfile), SaveError>) {
        self.apply_status_answer(seq, result);
        // After the answer took effect, so a read it starts is newer than this answer.
        self.profile_save_finished();
    }

    fn apply_status_answer(&mut self, seq: u64, result: Result<(bool, MyProfile), SaveError>) {
        let result = match result {
            Ok((cleared, profile)) => {
                // 応答は本人のプロフィール全体（在席の設定と通知の一時停止を含む）。
                self.learn_own_profile(&profile);
                self.learn_own_status(OwnStatus::from_profile(&profile));
                Ok(cleared)
            }
            Err(SaveError::Conflict(profile)) if seq == self.status_editor.seq => {
                self.learn_own_profile(&profile);
                // 遅れて届いた 409 より新しい版（その間に共有の取得・Shape・保存で知った値）があれば、
                // そちらを今の値として示し、次の保存もその版から送る。同じ版なら応答。
                let read = self.own.profile.as_ref().map(OwnStatus::from_profile);
                let shape = self.store.user(&self.me.id).map(OwnStatus::from_user);
                let current = OwnStatus::from_profile(&profile)
                    .newer(read)
                    .newer(shape)
                    .newer(self.status_editor.known.clone());
                // 今の値を自分の値にし、入力は残す。次の保存はこの版から（確認してから保存し直す）。
                // 今の値は入力の横に示す（本文や絵文字を見ずに保存し直して、戻してしまわないように）。
                let editor = &mut self.status_editor;
                editor.base_rev = current.rev;
                // 今の値が見える既定の位置に戻す。
                editor.view.offset = 0;
                let live = current.clone().live(now_utc());
                let (emoji, text, _) = live.parts();
                let unset = emoji.is_empty() && text.is_empty();
                let message = if editor.clearing {
                    // 消す保存は消す保存のまま。入力を空にし、もう一度保存しても消える（消す前の値を
                    // 戻さない）ようにする。
                    editor.emoji.clear();
                    editor.text.clear();
                    editor.choice = editor.choices.len().saturating_sub(1);
                    editor.field = Field::Emoji;
                    if unset {
                        // 比べるものがない。すでに空なので、今の値は示さない。
                        editor.conflict = None;
                        ALREADY_CLEARED_MESSAGE
                    } else {
                        editor.conflict = Some(current.clone());
                        CONFLICT_MESSAGE
                    }
                } else {
                    editor.conflict = Some(current.clone());
                    CONFLICT_MESSAGE
                };
                self.learn_own_status(current);
                Err(message.to_owned())
            }
            Err(SaveError::Conflict(profile)) => {
                // 捨てた保存の応答。今の値だけを覚える。
                self.learn_own_profile(&profile);
                self.learn_own_status(OwnStatus::from_profile(&profile));
                Err(CONFLICT_MESSAGE.to_owned())
            }
            Err(SaveError::Failed(err)) => Err(format!("保存できませんでした: {err}")),
        };
        let editor = &mut self.status_editor;
        if seq != editor.seq {
            return;
        }
        editor.busy = false;
        if self.mode != Mode::StatusEditor {
            match result {
                Ok(_) => self.notify("ステータスを保存しました"),
                Err(err) => self.notify(format!("ステータス: {err}")),
            }
            let waiting = match &self.mode {
                Mode::Normal => true,
                Mode::UserDetail { user_id } => *user_id == self.me.id,
                _ => false,
            };
            if std::mem::take(&mut self.status_editor.reopen) && waiting {
                self.open_status_editor();
            }
            return;
        }
        match result {
            Ok(cleared) => {
                self.mode = Mode::Normal;
                self.notify(if cleared {
                    "ステータスを消しました"
                } else {
                    "ステータスを保存しました"
                });
            }
            Err(err) => editor.error = Some(err),
        }
    }
}

/// ステータスの期限を端末のタイムゾーンで「HH:MM まで」にする（今日でなければ日付も付ける）。
pub(in crate::ui) fn expiry_label(at: DateTime) -> String {
    let Some(local) = super::super::timeline::local(at) else {
        return String::new();
    };
    let today = Zoned::now().date();
    format!(
        "{} まで",
        zoo2_client_core::timestamps::message_timestamp(local.datetime(), today)
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::electric::{Batch, Change, ShapeEvent, ShapeId};
    use crossterm::event::Event;
    use serde_json::{Value, json};
    use tokio::time::{Duration, timeout};
    use wiremock::{
        Mock, MockServer, ResponseTemplate,
        matchers::{method, path},
    };

    /// 起動時の取得（絵文字など）を除いた、ステータスの保存の要求。
    /// プロフィールを読んだ回数（ほかの要求は数えない）。
    async fn profile_reads(server: &MockServer) -> usize {
        server
            .received_requests()
            .await
            .unwrap()
            .into_iter()
            .filter(|request| request.url.path().ends_with("/profile"))
            .count()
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

    fn press(app: &mut App, code: KeyCode) {
        app.on_terminal_event(Event::Key(KeyEvent::new(code, KeyModifiers::NONE)));
    }

    fn feed_me(app: &mut App, row: Value) {
        app.on_shape(ShapeEvent::Batch(
            ShapeId::Users,
            Batch {
                reset: false,
                changes: vec![Change::Upsert {
                    key: "u1".into(),
                    row: row.as_object().unwrap().clone(),
                }],
                up_to_date: true,
            },
        ));
    }

    async fn settle(app: &mut App, events: &mut tokio::sync::mpsc::UnboundedReceiver<AppEvent>) {
        timeout(Duration::from_secs(5), async {
            while app.status_editor.busy {
                app.on_app_event(events.recv().await.unwrap());
            }
        })
        .await
        .unwrap();
    }

    #[tokio::test]
    async fn status_editor_saves_all_three_fields_and_keeps_input_on_failure() {
        let server = MockServer::start().await;
        let (mut app, mut events) = super::super::tests::api_test_app(&server.uri());
        feed_me(&mut app, json!({"id":"u1","user_name":"alice"}));
        Mock::given(method("PATCH"))
            .and(path("/api/users/me/profile"))
            .respond_with(ResponseTemplate::new(400).set_body_json(json!({"error":"bad"})))
            .up_to_n_times(1)
            .mount(&server)
            .await;
        Mock::given(method("PATCH"))
            .and(path("/api/users/me/profile"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                "id":"u1","status_text":"会議中","status_emoji":"📅","status_expires_at":null,
                "profile_rev":1
            })))
            .mount(&server)
            .await;

        press(&mut app, KeyCode::Char('s'));
        assert_eq!(app.mode, Mode::StatusEditor);
        app.on_terminal_event(Event::Paste("📅".into()));
        press(&mut app, KeyCode::Tab);
        app.on_terminal_event(Event::Paste("会議中".into()));
        press(&mut app, KeyCode::Tab);
        // 自動で解除しない → 30分後
        press(&mut app, KeyCode::Right);
        assert_eq!(app.status_editor.expiry(), Expiry::HalfHour);
        press(&mut app, KeyCode::Enter);
        settle(&mut app, &mut events).await;
        assert_eq!(app.mode, Mode::StatusEditor);
        assert!(app.status_editor.error.is_some());
        assert_eq!(app.status_editor.text, "会議中");

        press(&mut app, KeyCode::Enter);
        settle(&mut app, &mut events).await;
        assert_eq!(app.mode, Mode::Normal);

        let requests = patches(&server).await;
        assert_eq!(requests.len(), 2);
        let body = &requests[1];
        let object = body.as_object().unwrap();
        assert_eq!(object.len(), 4, "{body}");
        // 編集を始めた値の版（まだ一度も保存していないので 0）。
        assert_eq!(body["base_rev"], 0);
        assert_eq!(body["status_text"], "会議中");
        assert_eq!(body["status_emoji"], "📅");
        let at: Timestamp = body["status_expires_at"].as_str().unwrap().parse().unwrap();
        let minutes = (at - Timestamp::now()).total(jiff::Unit::Minute).unwrap();
        assert!((29.0..=30.0).contains(&minutes), "{minutes}");
    }

    #[tokio::test]
    async fn status_editor_clears_and_rejects_long_or_unknown_input() {
        let server = MockServer::start().await;
        let (mut app, mut events) = super::super::tests::api_test_app(&server.uri());
        feed_me(
            &mut app,
            json!({"id":"u1","user_name":"alice","status_text":"休暇中","status_emoji":"🌴",
                "status_expires_at":"2099-01-01 00:00:00+00","profile_rev":"3"}),
        );
        Mock::given(method("PATCH"))
            .and(path("/api/users/me/profile"))
            .respond_with(
                ResponseTemplate::new(200).set_body_json(json!({"id":"u1","profile_rev":4})),
            )
            .mount(&server)
            .await;
        press(&mut app, KeyCode::Char('s'));
        assert_eq!(app.status_editor.text, "休暇中");
        assert!(matches!(app.status_editor.expiry(), Expiry::Keep(_)));
        assert_eq!(app.status_editor.expiry().label(), "現在の期限を維持");

        press(&mut app, KeyCode::Tab);
        app.on_terminal_event(Event::Paste("あ".repeat(STATUS_MAX_CHARS)));
        press(&mut app, KeyCode::Enter);
        assert!(!app.status_editor.busy);
        assert_eq!(
            app.status_editor.error.as_deref(),
            Some("ステータスは100文字までです。")
        );
        app.status_editor.text.clear();
        press(&mut app, KeyCode::BackTab);
        app.status_editor.emoji = "not an emoji".into();
        press(&mut app, KeyCode::Enter);
        assert!(
            app.status_editor
                .error
                .as_deref()
                .unwrap()
                .contains("絵文字")
        );
        assert!(patches(&server).await.is_empty());

        app.on_terminal_event(Event::Key(KeyEvent::new(
            KeyCode::Char('d'),
            KeyModifiers::CONTROL,
        )));
        settle(&mut app, &mut events).await;
        assert_eq!(app.mode, Mode::Normal);
        assert_eq!(
            patches(&server).await[0],
            json!({"status_text":"","status_emoji":"","status_expires_at":null,"base_rev":3})
        );
    }

    #[tokio::test]
    async fn status_editor_waits_for_the_roster_and_reads_the_profile_without_an_own_row() {
        let server = MockServer::start().await;
        let (mut app, mut events) = super::super::tests::api_test_app(&server.uri());
        Mock::given(method("GET"))
            .and(path("/api/users/me/profile"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                "id":"u1","status_text":"休暇中","status_emoji":"🌴",
                "status_expires_at":"2099-01-01T00:00:00Z"
            })))
            .expect(1)
            .mount(&server)
            .await;
        // 同期前は、空の値から編集を始めない。
        press(&mut app, KeyCode::Char('s'));
        assert_eq!(app.mode, Mode::Normal);
        assert!(app.notice.as_ref().unwrap().0.contains("読み込み中"));

        // 同期後も自分の行がない（ゲストなど）なら、自分のプロフィールを読んでから開く。
        app.on_shape(ShapeEvent::Batch(
            ShapeId::Users,
            Batch {
                reset: false,
                changes: vec![],
                up_to_date: true,
            },
        ));
        press(&mut app, KeyCode::Char('s'));
        press(&mut app, KeyCode::Char('s'));
        assert_eq!(app.mode, Mode::Normal);
        timeout(Duration::from_secs(5), async {
            while app.mode != Mode::StatusEditor {
                app.on_app_event(events.recv().await.unwrap());
            }
        })
        .await
        .unwrap();
        assert_eq!(app.status_editor.emoji, "🌴");
        assert_eq!(app.status_editor.text, "休暇中");
        assert!(matches!(app.status_editor.expiry(), Expiry::Keep(_)));
    }

    #[tokio::test]
    async fn status_editor_shares_the_own_profile_read_of_the_presence_code() {
        let server = MockServer::start().await;
        let (mut app, mut events) = super::super::tests::api_test_app(&server.uri());
        Mock::given(method("GET"))
            .and(path("/api/users/me/profile"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                "id":"u1","status_text":"休暇中","status_emoji":"🌴","presence_override":"auto"
            })))
            .expect(1)
            .mount(&server)
            .await;
        app.on_shape(ShapeEvent::Batch(
            ShapeId::Users,
            Batch {
                reset: false,
                changes: vec![],
                up_to_date: true,
            },
        ));
        // 起動時の在席の処理が本人のプロフィールを読んでいる間に、編集を開こうとする。
        app.load_own_profile();
        press(&mut app, KeyCode::Char('s'));
        assert_eq!(app.mode, Mode::Normal);
        timeout(Duration::from_secs(5), async {
            while app.mode != Mode::StatusEditor {
                app.on_app_event(events.recv().await.unwrap());
            }
        })
        .await
        .unwrap();
        assert_eq!(app.status_editor.text, "休暇中");
        assert_eq!(app.own.manual_away, Some(false));
        // 閉じて開き直しても、読んだ値を使い、取り直さない。
        press(&mut app, KeyCode::Esc);
        assert_eq!(app.mode, Mode::Normal);
        press(&mut app, KeyCode::Char('s'));
        assert_eq!(app.mode, Mode::StatusEditor);
        assert_eq!(app.status_editor.emoji, "🌴");
        let reads = server
            .received_requests()
            .await
            .unwrap()
            .into_iter()
            .filter(|r| r.method.as_str() == "GET" && r.url.path() == "/api/users/me/profile")
            .count();
        assert_eq!(reads, 1);
    }

    #[tokio::test]
    async fn without_an_own_row_a_newer_profile_read_replaces_the_saved_value() {
        let server = MockServer::start().await;
        let (mut app, mut events) = super::super::tests::api_test_app(&server.uri());
        app.on_shape(ShapeEvent::Batch(
            ShapeId::Users,
            Batch {
                reset: false,
                changes: vec![],
                up_to_date: true,
            },
        ));
        Mock::given(method("GET"))
            .and(path("/api/users/me/profile"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                "id":"u1","status_text":"A","status_emoji":"","presence_override":"auto","profile_rev":0
            })))
            .up_to_n_times(1)
            .mount(&server)
            .await;
        Mock::given(method("PATCH"))
            .and(path("/api/users/me/profile"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                "id":"u1","status_text":"B","status_emoji":"","status_expires_at":null,"profile_rev":1
            })))
            .mount(&server)
            .await;
        // 起動時の読み込みが、保存より前に始まり保存の後に届く。
        app.load_own_profile();
        press(&mut app, KeyCode::Char('s'));
        timeout(Duration::from_secs(5), async {
            while app.mode != Mode::StatusEditor {
                app.on_app_event(events.recv().await.unwrap());
            }
        })
        .await
        .unwrap();
        press(&mut app, KeyCode::Tab);
        press(&mut app, KeyCode::Backspace);
        app.on_terminal_event(Event::Paste("B".into()));
        press(&mut app, KeyCode::Enter);
        settle(&mut app, &mut events).await;
        press(&mut app, KeyCode::Char('s'));
        assert_eq!(app.status_editor.text, "B");
        press(&mut app, KeyCode::Esc);

        // 別の端末が C にした後（版 2）、前面への復帰で読み直したら、保存の応答（版 1）ではなく C から始める。
        Mock::given(method("GET"))
            .and(path("/api/users/me/profile"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                "id":"u1","status_text":"C","status_emoji":"","presence_override":"auto","profile_rev":2
            })))
            .mount(&server)
            .await;
        app.load_own_profile();
        timeout(Duration::from_secs(5), async {
            while app
                .own
                .profile
                .as_ref()
                .and_then(|p| p.status_text.as_deref())
                != Some("C")
            {
                app.on_app_event(events.recv().await.unwrap());
            }
        })
        .await
        .unwrap();
        press(&mut app, KeyCode::Char('s'));
        assert_eq!(app.status_editor.text, "C");
    }

    #[tokio::test]
    async fn reediting_before_the_shape_catches_up_starts_from_the_saved_value() {
        let server = MockServer::start().await;
        let (mut app, mut events) = super::super::tests::api_test_app(&server.uri());
        let row = |text: &str, rev: i64| {
            json!({"id":"u1","user_name":"alice","status_text":text,"status_emoji":"📅",
                "profile_rev":rev.to_string()})
        };
        feed_me(&mut app, row("A", 0));
        Mock::given(method("PATCH"))
            .and(path("/api/users/me/profile"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                "id":"u1","status_text":"B","status_emoji":"📅","status_expires_at":null,
                "profile_rev":1
            })))
            .mount(&server)
            .await;
        press(&mut app, KeyCode::Char('s'));
        press(&mut app, KeyCode::Tab);
        press(&mut app, KeyCode::Backspace);
        app.on_terminal_event(Event::Paste("B".into()));
        press(&mut app, KeyCode::Enter);
        settle(&mut app, &mut events).await;
        assert_eq!(app.mode, Mode::Normal);

        // Shape はまだ A。開き直したら保存した B から始める（A で上書きしない）。
        press(&mut app, KeyCode::Char('s'));
        assert_eq!(app.status_editor.text, "B");
        press(&mut app, KeyCode::Esc);

        // 反映後に別の端末が C にしたら、Shape の C から始め、その版から保存する。
        feed_me(&mut app, row("B", 1));
        feed_me(&mut app, row("C", 2));
        press(&mut app, KeyCode::Char('s'));
        assert_eq!(app.status_editor.text, "C");
        assert_eq!(app.status_editor.base_rev, 2);
    }

    #[tokio::test]
    async fn the_editor_starts_from_a_newer_own_profile_than_the_shape_row() {
        let server = MockServer::start().await;
        let (mut app, _events) = super::super::tests::api_test_app(&server.uri());
        feed_me(
            &mut app,
            json!({"id":"u1","user_name":"alice","status_text":"A","status_emoji":"📅",
                "profile_rev":"3"}),
        );
        // The own menu saved a pause (revision 4) before the Shape caught up; its answer carries
        // the status as of that revision.
        app.learn_own_profile(
            &serde_json::from_value(json!({
                "id":"u1","status_text":"B","status_emoji":"🌴","status_expires_at":null,
                "presence_override":"auto","dnd_until":null,"profile_rev":4
            }))
            .unwrap(),
        );
        press(&mut app, KeyCode::Char('s'));
        assert_eq!(app.status_editor.text, "B");
        assert_eq!(app.status_editor.base_rev, 4);
        press(&mut app, KeyCode::Esc);
        // At the same revision the Shape row wins (the expiry cleanup changes it without one).
        feed_me(
            &mut app,
            json!({"id":"u1","user_name":"alice","status_text":"","status_emoji":"",
                "profile_rev":"4"}),
        );
        press(&mut app, KeyCode::Char('s'));
        assert_eq!(app.status_editor.text, "");
    }

    #[tokio::test]
    async fn status_editor_does_not_open_when_the_own_row_arrives_before_the_sync_ends() {
        let server = MockServer::start().await;
        let (mut app, _events) = super::super::tests::api_test_app(&server.uri());
        app.on_shape(ShapeEvent::Batch(
            ShapeId::Users,
            Batch {
                reset: false,
                changes: vec![Change::Upsert {
                    key: "u1".into(),
                    row: json!({"id":"u1","user_name":"alice","status_text":"古いかも"})
                        .as_object()
                        .unwrap()
                        .clone(),
                }],
                up_to_date: false,
            },
        ));
        press(&mut app, KeyCode::Char('s'));
        assert_eq!(app.mode, Mode::Normal);
        assert!(app.notice.as_ref().unwrap().0.contains("読み込み中"));
    }

    #[tokio::test]
    async fn saves_settle_by_revision_even_when_a_save_returns_to_the_earlier_value() {
        let server = MockServer::start().await;
        let (mut app, mut events) = super::super::tests::api_test_app(&server.uri());
        let row = |text: &str, rev: i64| json!({"id":"u1","user_name":"alice","status_text":text,"profile_rev":rev.to_string()});
        feed_me(&mut app, row("A", 0));
        // A → B → A と保存する（2回目で保存前と同じ値に戻る）。
        for (text, rev) in [("B", 1), ("A", 2)] {
            Mock::given(method("PATCH"))
                .and(path("/api/users/me/profile"))
                .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                    "id":"u1","status_text":text,"status_emoji":"","status_expires_at":null,
                    "profile_rev":rev
                })))
                .up_to_n_times(1)
                .mount(&server)
                .await;
            press(&mut app, KeyCode::Char('s'));
            press(&mut app, KeyCode::Tab);
            app.status_editor.text = text.into();
            press(&mut app, KeyCode::Enter);
            settle(&mut app, &mut events).await;
            assert_eq!(app.mode, Mode::Normal);
        }
        let bases: Vec<Value> = patches(&server)
            .await
            .iter()
            .map(|body| body["base_rev"].clone())
            .collect();
        assert_eq!(bases, [json!(0), json!(1)]);
        let reopen = |app: &mut App| {
            press(app, KeyCode::Char('s'));
            let text = app.status_editor.text.clone();
            press(app, KeyCode::Esc);
            text
        };
        // 1回目の保存の B（版 1）が届いても、後の A（版 2）から始める。
        feed_me(&mut app, row("B", 1));
        assert_eq!(reopen(&mut app), "A");
        feed_me(&mut app, row("A", 2));
        assert_eq!(reopen(&mut app), "A");
        // 反映後は Shape に従う（別の端末での D）。
        feed_me(&mut app, row("D", 3));
        assert_eq!(reopen(&mut app), "D");
    }

    #[tokio::test]
    async fn a_conflicting_save_keeps_the_input_and_saves_again_from_the_current_revision() {
        let server = MockServer::start().await;
        let (mut app, mut events) = super::super::tests::api_test_app(&server.uri());
        feed_me(
            &mut app,
            json!({"id":"u1","user_name":"alice","status_text":"A","profile_rev":"0"}),
        );
        Mock::given(method("PATCH"))
            .and(path("/api/users/me/profile"))
            .respond_with(ResponseTemplate::new(409).set_body_json(json!({
                "error":"profile_conflict","code":"profile_conflict",
                "profile":{"id":"u1","status_text":"別端末","status_emoji":"","profile_rev":5}
            })))
            .up_to_n_times(1)
            .mount(&server)
            .await;
        Mock::given(method("PATCH"))
            .and(path("/api/users/me/profile"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                "id":"u1","status_text":"B","status_emoji":"","profile_rev":6
            })))
            .mount(&server)
            .await;
        press(&mut app, KeyCode::Char('s'));
        app.status_editor.text = "B".into();
        press(&mut app, KeyCode::Enter);
        settle(&mut app, &mut events).await;
        assert_eq!(app.mode, Mode::StatusEditor);
        assert_eq!(app.status_editor.text, "B");
        assert_eq!(app.status_editor.error.as_deref(), Some(CONFLICT_MESSAGE));
        // サーバーの今の値を入力の横に示す。
        let shown = app.status_editor.conflict.clone().unwrap();
        assert_eq!(shown.parts().1, "別端末");

        press(&mut app, KeyCode::Enter);
        settle(&mut app, &mut events).await;
        assert_eq!(app.mode, Mode::Normal);
        let bases: Vec<Value> = patches(&server)
            .await
            .iter()
            .map(|body| body["base_rev"].clone())
            .collect();
        assert_eq!(bases, [json!(0), json!(5)]);
    }

    #[tokio::test]
    async fn a_late_conflict_shows_a_newer_profile_read_meanwhile() {
        let (mut app, _events) = super::super::tests::api_test_app("http://127.0.0.1:9");
        feed_me(
            &mut app,
            json!({"id":"u1","user_name":"alice","status_text":"A","profile_rev":"0"}),
        );
        press(&mut app, KeyCode::Char('s'));
        app.status_editor.text = "B".into();
        // 保存を送った（応答は遅れる）。
        app.status_editor.seq += 1;
        app.status_editor.busy = true;
        let seq = app.status_editor.seq;
        // その間に、別の端末が版3を保存し、共有の取得が読んだ（取得の応答と同じく覚える）。
        let read: MyProfile = serde_json::from_value(json!({
            "id":"u1","status_text":"版3","status_emoji":"","profile_rev":3
        }))
        .unwrap();
        app.learn_own_profile(&read);
        app.learn_own_status(OwnStatus::from_profile(&read));
        // 版2の 409 が後から届いた: 知っている版3を今の値として示し、次の保存も版3から送る。
        app.finish_status(
            seq,
            Err(SaveError::Conflict(
                serde_json::from_value(json!({
                    "id":"u1","status_text":"版2","status_emoji":"","profile_rev":2
                }))
                .unwrap(),
            )),
        );
        assert_eq!(app.status_editor.error.as_deref(), Some(CONFLICT_MESSAGE));
        assert_eq!(app.status_editor.conflict.clone().unwrap().parts().1, "版3");
        assert_eq!(app.status_editor.base_rev, 3);
    }

    #[tokio::test]
    async fn a_rejected_clear_empties_the_input_so_saving_again_clears() {
        // Ctrl+D と、文と絵文字を手で消してからの Enter のどちらも消す保存。
        for (current, already, by_enter) in [
            ("別端末", false, false),
            ("", true, false),
            ("別端末", false, true),
            ("", true, true),
        ] {
            let server = MockServer::start().await;
            let (mut app, mut events) = super::super::tests::api_test_app(&server.uri());
            feed_me(
                &mut app,
                json!({"id":"u1","user_name":"alice","status_text":"A","status_emoji":"🍵","profile_rev":"0"}),
            );
            Mock::given(method("PATCH"))
                .and(path("/api/users/me/profile"))
                .respond_with(ResponseTemplate::new(409).set_body_json(json!({
                    "error":"profile_conflict","code":"profile_conflict",
                    "profile":{"id":"u1","status_text":current,"status_emoji":"","profile_rev":5}
                })))
                .up_to_n_times(1)
                .mount(&server)
                .await;
            Mock::given(method("PATCH"))
                .and(path("/api/users/me/profile"))
                .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                    "id":"u1","status_text":"","status_emoji":"","profile_rev":6
                })))
                .mount(&server)
                .await;
            press(&mut app, KeyCode::Char('s'));
            assert_eq!(app.status_editor.text, "A");
            if by_enter {
                app.status_editor.text.clear();
                app.status_editor.emoji.clear();
                press(&mut app, KeyCode::Enter);
            } else {
                app.on_terminal_event(crossterm::event::Event::Key(KeyEvent::new(
                    KeyCode::Char('d'),
                    KeyModifiers::CONTROL,
                )));
            }
            settle(&mut app, &mut events).await;
            assert_eq!(app.mode, Mode::StatusEditor);
            // 消す前の値は入力に残さない。
            assert_eq!(app.status_editor.text, "");
            assert_eq!(app.status_editor.emoji, "");
            assert_eq!(app.status_editor.expiry(), Expiry::Never);
            if already {
                assert_eq!(
                    app.status_editor.error.as_deref(),
                    Some(ALREADY_CLEARED_MESSAGE)
                );
                assert!(app.status_editor.conflict.is_none());
            } else {
                assert_eq!(app.status_editor.error.as_deref(), Some(CONFLICT_MESSAGE));
                assert_eq!(
                    app.status_editor.conflict.clone().unwrap().parts().1,
                    current
                );
            }
            // もう一度保存すると、今の版から消す保存を送る。
            press(&mut app, KeyCode::Enter);
            settle(&mut app, &mut events).await;
            assert_eq!(app.mode, Mode::Normal);
            let sent = patches(&server).await;
            assert_eq!(sent.len(), 2);
            assert_eq!(sent[1]["status_text"], "");
            assert_eq!(sent[1]["status_emoji"], "");
            assert_eq!(sent[1]["status_expires_at"], Value::Null);
            assert_eq!(sent[1]["base_rev"], 5);
        }
    }

    #[tokio::test]
    async fn the_detail_waits_for_the_roster_sync_before_reading_a_profile() {
        let server = MockServer::start().await;
        let (mut app, mut events) = super::super::tests::api_test_app(&server.uri());
        Mock::given(method("GET"))
            .and(path("/api/users/u9/profile"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                "id":"u9","user_name":"dave","display_name":"Dave","status_text":"出張中"
            })))
            .mount(&server)
            .await;
        let users = |app: &mut App, rows: Vec<(&str, Value)>, up_to_date: bool| {
            app.on_shape(ShapeEvent::Batch(
                ShapeId::Users,
                Batch {
                    reset: false,
                    changes: rows
                        .into_iter()
                        .map(|(key, row)| Change::Upsert {
                            key: key.into(),
                            row: row.as_object().unwrap().clone(),
                        })
                        .collect(),
                    up_to_date,
                },
            ));
        };
        assert!(!app.store.is_synced(&ShapeId::Users));
        for id in ["u8", "u9"] {
            app.load_outside(id);
            assert!(matches!(
                &app.outside.current,
                Some((_, OutsideState::WaitingRoster))
            ));
        }
        // 同期の途中では読まない。
        users(&mut app, vec![], false);
        tokio::time::sleep(Duration::from_millis(50)).await;
        assert_eq!(profile_reads(&server).await, 0);
        // u8 は同期で届いた。名簿の値を使い、読まない。
        app.load_outside("u8");
        users(
            &mut app,
            vec![(
                "u8",
                json!({"id":"u8","user_name":"erin","status_text":"在宅"}),
            )],
            true,
        );
        assert!(app.outside.current.is_none());
        // ステータスは名簿の値を使う。名簿にないタイムゾーンだけを 1 回読む。
        timeout(Duration::from_secs(5), async {
            while events
                .try_recv()
                .map(|event| app.on_app_event(event))
                .is_err()
            {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .unwrap();
        assert_eq!(profile_reads(&server).await, 1);
        // u9 は同期の後もいないので、1 回読む。
        app.outside.current = None;
        app.load_outside("u9");
        assert!(matches!(
            &app.outside.current,
            Some((_, OutsideState::Loading))
        ));
        timeout(Duration::from_secs(5), async {
            loop {
                if let Ok(event) = events.try_recv() {
                    app.on_app_event(event);
                    break;
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .unwrap();
        assert!(matches!(
            &app.outside.current,
            Some((_, OutsideState::Loaded { .. }))
        ));
        assert_eq!(profile_reads(&server).await, 2);
    }

    #[tokio::test]
    async fn the_detail_reads_the_time_zone_that_the_roster_does_not_carry() {
        let server = MockServer::start().await;
        let (mut app, mut events) = super::super::tests::api_test_app(&server.uri());
        feed_me(&mut app, json!({"id":"u1","user_name":"alice"}));
        app.on_shape(ShapeEvent::Batch(
            ShapeId::Users,
            Batch {
                reset: false,
                changes: vec![Change::Upsert {
                    key: "u8".into(),
                    row: json!({"id":"u8","user_name":"erin","status_text":"在宅"})
                        .as_object()
                        .unwrap()
                        .clone(),
                }],
                up_to_date: true,
            },
        ));
        Mock::given(method("GET"))
            .and(path("/api/users/u8/profile"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                "id":"u8","status_text":"古い値","time_zone":"Asia/Kathmandu"
            })))
            .mount(&server)
            .await;
        app.user_detail = Scroll::default();
        app.load_outside("u8");
        app.mode = Mode::UserDetail {
            user_id: "u8".into(),
        };
        // 読むまでは読み込み中と示す。
        assert_eq!(app.outside.zone, Some(("u8".into(), ZoneRead::Loading)));
        timeout(Duration::from_secs(5), async {
            while events
                .try_recv()
                .map(|event| app.on_app_event(event))
                .is_err()
            {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .unwrap();
        assert_eq!(
            app.outside.zone,
            Some(("u8".into(), ZoneRead::Loaded(Some("Asia/Kathmandu".into()))))
        );
        // ステータスは名簿の値のまま。
        assert!(app.outside.current.is_none());
        // 自分の詳細は本人の設定を使い、読まない。
        app.load_outside("u1");
        assert!(app.outside.zone.is_none());
        assert_eq!(profile_reads(&server).await, 1);
    }

    async fn next_outside(
        app: &mut App,
        events: &mut tokio::sync::mpsc::UnboundedReceiver<AppEvent>,
    ) {
        timeout(Duration::from_secs(5), async {
            loop {
                if let Ok(event) = events.try_recv() {
                    app.on_app_event(event);
                    break;
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .unwrap();
    }

    #[tokio::test]
    async fn a_failed_time_zone_read_of_a_roster_member_can_be_retried() {
        let server = MockServer::start().await;
        let (mut app, mut events) = super::super::tests::api_test_app(&server.uri());
        feed_me(&mut app, json!({"id":"u1","user_name":"alice"}));
        app.on_shape(ShapeEvent::Batch(
            ShapeId::Users,
            Batch {
                reset: false,
                changes: vec![Change::Upsert {
                    key: "u8".into(),
                    row: json!({"id":"u8","user_name":"erin","status_text":"在宅"})
                        .as_object()
                        .unwrap()
                        .clone(),
                }],
                up_to_date: true,
            },
        ));
        Mock::given(method("GET"))
            .and(path("/api/users/u8/profile"))
            .respond_with(ResponseTemplate::new(503))
            .up_to_n_times(1)
            .with_priority(1)
            .mount(&server)
            .await;
        Mock::given(method("GET"))
            .and(path("/api/users/u8/profile"))
            .respond_with(
                ResponseTemplate::new(200)
                    .set_body_json(json!({"id":"u8","time_zone":"Asia/Kathmandu"})),
            )
            .mount(&server)
            .await;
        app.user_detail = Scroll::default();
        app.load_outside("u8");
        app.mode = Mode::UserDetail {
            user_id: "u8".into(),
        };
        next_outside(&mut app, &mut events).await;
        assert_eq!(app.outside.zone, Some(("u8".into(), ZoneRead::Failed)));
        // The status stays the roster's; `r` reads the time zone again.
        assert!(app.outside.current.is_none());
        app.on_user_detail_key(
            KeyEvent::new(KeyCode::Char('r'), KeyModifiers::NONE),
            "u8".into(),
        );
        assert_eq!(app.outside.zone, Some(("u8".into(), ZoneRead::Loading)));
        next_outside(&mut app, &mut events).await;
        assert_eq!(
            app.outside.zone,
            Some(("u8".into(), ZoneRead::Loaded(Some("Asia/Kathmandu".into()))))
        );
    }

    #[tokio::test]
    async fn opening_the_own_detail_reads_the_own_profile_for_a_zone_changed_elsewhere() {
        let server = MockServer::start().await;
        let (mut app, mut events) = super::super::tests::api_test_app(&server.uri());
        feed_me(&mut app, json!({"id":"u1","user_name":"alice"}));
        Mock::given(method("GET"))
            .and(path("/api/users/me/profile"))
            .respond_with(ResponseTemplate::new(200).set_body_json(
                json!({"id":"u1","time_zone":"Asia/Tokyo","time_zone_automatic":false}),
            ))
            .mount(&server)
            .await;
        app.own.profile_in_flight = false;
        app.own.profile_due = None;
        // Another device chose a zone by hand: the revision stays, so nothing else reads it.
        app.load_outside("u1");
        assert!(app.own.profile_in_flight);
        loop {
            let event = tokio::time::timeout(std::time::Duration::from_secs(5), events.recv())
                .await
                .unwrap()
                .unwrap();
            let done = matches!(event, AppEvent::OwnProfileLoaded { .. });
            app.on_app_event(event);
            if done {
                break;
            }
        }
        let zone = app.own.zone.zone.clone().unwrap();
        assert_eq!(zone.name.as_deref(), Some("Asia/Tokyo"));
        assert!(!zone.automatic);
        // While a read is under way, another one follows it.
        app.own.profile_in_flight = true;
        app.load_outside("u1");
        assert!(app.own.profile_due.is_some());
    }

    #[tokio::test]
    async fn a_failed_read_of_someone_who_left_the_roster_meanwhile_can_be_retried() {
        let server = MockServer::start().await;
        let (mut app, mut events) = super::super::tests::api_test_app(&server.uri());
        feed_me(&mut app, json!({"id":"u1","user_name":"alice"}));
        let row = |id: &str| {
            json!({"id":id,"user_name":"judy"})
                .as_object()
                .unwrap()
                .clone()
        };
        app.on_shape(ShapeEvent::Batch(
            ShapeId::Users,
            Batch {
                reset: false,
                changes: vec![Change::Upsert {
                    key: "u7".into(),
                    row: row("u7"),
                }],
                up_to_date: true,
            },
        ));
        Mock::given(method("GET"))
            .and(path("/api/users/u7/profile"))
            .respond_with(ResponseTemplate::new(503))
            .mount(&server)
            .await;
        app.user_detail = Scroll::default();
        app.load_outside("u7");
        app.mode = Mode::UserDetail {
            user_id: "u7".into(),
        };
        assert_eq!(app.outside.zone, Some(("u7".into(), ZoneRead::Loading)));
        // The last shared channel is left before the read fails.
        app.on_shape(ShapeEvent::Batch(
            ShapeId::Users,
            Batch {
                reset: false,
                changes: vec![Change::Delete { key: "u7".into() }],
                up_to_date: true,
            },
        ));
        // Read again as someone outside the roster; that read fails too, and can be retried.
        next_outside(&mut app, &mut events).await;
        next_outside(&mut app, &mut events).await;
        assert!(matches!(
            &app.outside.current,
            Some((id, OutsideState::Failed)) if id == "u7"
        ));
        assert!(app.outside.zone.is_none());
        app.on_user_detail_key(
            KeyEvent::new(KeyCode::Char('r'), KeyModifiers::NONE),
            "u7".into(),
        );
        assert!(matches!(
            &app.outside.current,
            Some((_, OutsideState::Loading))
        ));
    }

    #[tokio::test]
    async fn leaving_the_last_shared_channel_drops_what_was_read_and_reads_again() {
        let server = MockServer::start().await;
        let (mut app, mut events) = super::super::tests::api_test_app(&server.uri());
        feed_me(&mut app, json!({"id":"u1","user_name":"alice"}));
        app.on_shape(ShapeEvent::Batch(
            ShapeId::Users,
            Batch {
                reset: false,
                changes: vec![Change::Upsert {
                    key: "u6".into(),
                    row: json!({"id":"u6","user_name":"ivan"})
                        .as_object()
                        .unwrap()
                        .clone(),
                }],
                up_to_date: true,
            },
        ));
        Mock::given(method("GET"))
            .and(path("/api/users/u6/profile"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                "id":"u6","status_text":"在宅","time_zone":"Asia/Kathmandu"
            })))
            .up_to_n_times(1)
            .mount(&server)
            .await;
        app.user_detail = Scroll::default();
        app.load_outside("u6");
        app.mode = Mode::UserDetail {
            user_id: "u6".into(),
        };
        next_outside(&mut app, &mut events).await;
        assert_eq!(
            app.outside.zone,
            Some(("u6".into(), ZoneRead::Loaded(Some("Asia/Kathmandu".into()))))
        );
        // The viewer (a guest) leaves the last shared channel: no longer allowed to see them.
        Mock::given(method("GET"))
            .and(path("/api/users/u6/profile"))
            .respond_with(ResponseTemplate::new(404))
            .mount(&server)
            .await;
        app.on_shape(ShapeEvent::Batch(
            ShapeId::Users,
            Batch {
                reset: false,
                changes: vec![Change::Delete { key: "u6".into() }],
                up_to_date: true,
            },
        ));
        // What was read is not shown any more, and it is read again through the profile API.
        assert!(app.outside.zone.is_none());
        next_outside(&mut app, &mut events).await;
        assert!(app.outside.zone.is_none());
        assert!(matches!(
            &app.outside.current,
            Some((id, OutsideState::Failed)) if id == "u6"
        ));
        assert_eq!(profile_reads(&server).await, 2);
    }

    #[tokio::test]
    async fn leaving_the_roster_again_after_coming_back_drops_what_was_read_again() {
        let server = MockServer::start().await;
        let (mut app, mut events) = super::super::tests::api_test_app(&server.uri());
        feed_me(&mut app, json!({"id":"u1","user_name":"alice"}));
        let roster = |app: &mut App, change: Change| {
            app.on_shape(ShapeEvent::Batch(
                ShapeId::Users,
                Batch {
                    reset: false,
                    changes: vec![change],
                    up_to_date: true,
                },
            ));
        };
        let join = || Change::Upsert {
            key: "u6".into(),
            row: json!({"id":"u6","user_name":"ivan"})
                .as_object()
                .unwrap()
                .clone(),
        };
        roster(&mut app, join());
        Mock::given(method("GET"))
            .and(path("/api/users/u6/profile"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                "id":"u6","status_text":"在宅","time_zone":"Asia/Kathmandu"
            })))
            .mount(&server)
            .await;
        app.user_detail = Scroll::default();
        app.load_outside("u6");
        app.mode = Mode::UserDetail {
            user_id: "u6".into(),
        };
        next_outside(&mut app, &mut events).await;
        // They leave the roster (read again as someone outside it), come back, and the read answers.
        roster(&mut app, Change::Delete { key: "u6".into() });
        roster(&mut app, join());
        next_outside(&mut app, &mut events).await;
        assert_eq!(
            app.outside.zone,
            Some(("u6".into(), ZoneRead::Loaded(Some("Asia/Kathmandu".into()))))
        );
        // Leaving again drops what was read again, and reads once more.
        roster(&mut app, Change::Delete { key: "u6".into() });
        assert!(app.outside.zone.is_none());
        next_outside(&mut app, &mut events).await;
        assert_eq!(profile_reads(&server).await, 3);
    }

    #[tokio::test]
    async fn a_failed_read_of_someone_who_joined_the_roster_meanwhile_can_be_retried() {
        let server = MockServer::start().await;
        let (mut app, mut events) = super::super::tests::api_test_app(&server.uri());
        feed_me(&mut app, json!({"id":"u1","user_name":"alice"}));
        Mock::given(method("GET"))
            .and(path("/api/users/u9/profile"))
            .respond_with(ResponseTemplate::new(503))
            .mount(&server)
            .await;
        app.user_detail = Scroll::default();
        // Outside the roster when opened: the whole profile is read.
        app.load_outside("u9");
        app.mode = Mode::UserDetail {
            user_id: "u9".into(),
        };
        assert!(app.outside.zone.is_none());
        // They share a channel now, before the read fails.
        app.on_shape(ShapeEvent::Batch(
            ShapeId::Users,
            Batch {
                reset: false,
                changes: vec![Change::Upsert {
                    key: "u9".into(),
                    row: json!({"id":"u9","user_name":"ivan"})
                        .as_object()
                        .unwrap()
                        .clone(),
                }],
                up_to_date: true,
            },
        ));
        next_outside(&mut app, &mut events).await;
        // The roster's status is shown; the time zone line tells the failure and `r` reads again.
        assert_eq!(app.outside.zone, Some(("u9".into(), ZoneRead::Failed)));
        app.on_user_detail_key(
            KeyEvent::new(KeyCode::Char('r'), KeyModifiers::NONE),
            "u9".into(),
        );
        assert_eq!(app.outside.zone, Some(("u9".into(), ZoneRead::Loading)));
    }

    #[tokio::test]
    async fn the_detail_of_someone_outside_the_roster_loads_their_status_and_can_retry() {
        let server = MockServer::start().await;
        let (mut app, mut events) = super::super::tests::api_test_app(&server.uri());
        // 名簿の同期が終わってから開く（同期前は読まずに待つ）。
        feed_me(&mut app, json!({"id":"u1","user_name":"alice"}));
        Mock::given(method("GET"))
            .and(path("/api/users/u9/profile"))
            .respond_with(ResponseTemplate::new(500))
            .up_to_n_times(1)
            .mount(&server)
            .await;
        Mock::given(method("GET"))
            .and(path("/api/users/u9/profile"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                "id":"u9","user_name":"dave","display_name":"Dave",
                "status_text":"出張中","status_emoji":"🚄",
                "status_expires_at":"2099-01-01T00:00:00Z"
            })))
            .mount(&server)
            .await;
        let next = |app: &mut App, events: &mut tokio::sync::mpsc::UnboundedReceiver<AppEvent>| {
            let event = events.try_recv();
            if let Ok(event) = event {
                app.on_app_event(event);
                true
            } else {
                false
            }
        };
        app.user_detail = Scroll::default();
        app.load_outside("u9");
        app.mode = Mode::UserDetail {
            user_id: "u9".into(),
        };
        assert!(matches!(
            app.outside.current,
            Some((_, OutsideState::Loading))
        ));
        timeout(Duration::from_secs(5), async {
            while !next(&mut app, &mut events) {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .unwrap();
        assert!(matches!(
            app.outside.current,
            Some((_, OutsideState::Failed))
        ));
        press(&mut app, KeyCode::Char('r'));
        timeout(Duration::from_secs(5), async {
            while !next(&mut app, &mut events) {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .unwrap();
        let Some((_, OutsideState::Loaded { name, status })) = &app.outside.current else {
            panic!("{:?}", app.outside.current);
        };
        assert_eq!(name.as_deref(), Some("Dave"));
        assert_eq!(status.parts().1, "出張中");
        // 名簿にいる相手と自分は読まない。
        app.load_outside("u1");
        assert!(app.outside.current.is_none());
    }

    #[tokio::test]
    async fn ctrl_r_copies_the_status_saved_elsewhere_into_the_input_after_a_conflict() {
        let server = MockServer::start().await;
        let (mut app, mut events) = super::super::tests::api_test_app(&server.uri());
        feed_me(
            &mut app,
            json!({"id":"u1","user_name":"alice","status_text":"A","profile_rev":"0"}),
        );
        Mock::given(method("PATCH"))
            .and(path("/api/users/me/profile"))
            .respond_with(ResponseTemplate::new(409).set_body_json(json!({
                "error":"profile_conflict",
                "profile":{"id":"u1","status_text":"移動中","status_emoji":"🚃",
                    "status_expires_at":"2099-01-01T00:00:00Z","profile_rev":5}
            })))
            .up_to_n_times(1)
            .mount(&server)
            .await;
        Mock::given(method("PATCH"))
            .and(path("/api/users/me/profile"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                "id":"u1","status_text":"移動中","status_emoji":"🚃","profile_rev":6
            })))
            .mount(&server)
            .await;
        press(&mut app, KeyCode::Char('s'));
        app.status_editor.text = "会議中".into();
        press(&mut app, KeyCode::Enter);
        settle(&mut app, &mut events).await;
        assert!(app.status_editor.conflict.is_some());

        app.on_terminal_event(Event::Key(KeyEvent::new(
            KeyCode::Char('r'),
            KeyModifiers::CONTROL,
        )));
        assert!(app.status_editor.conflict.is_none());
        assert!(app.status_editor.error.is_none());
        assert_eq!(app.status_editor.emoji, "🚃");
        assert_eq!(app.status_editor.text, "移動中");
        // 期限は写した値の期限を維持する。
        assert!(matches!(app.status_editor.expiry(), Expiry::Keep(_)));
        press(&mut app, KeyCode::Enter);
        settle(&mut app, &mut events).await;
        assert_eq!(app.mode, Mode::Normal);
        let second = &patches(&server).await[1];
        assert_eq!(second["base_rev"], 5);
        assert_eq!(second["status_text"], "移動中");
        assert_eq!(second["status_emoji"], "🚃");
        assert_eq!(second["status_expires_at"], "2099-01-01T00:00:00Z");
    }

    #[tokio::test]
    async fn closing_while_saving_waits_for_the_answer_before_the_next_save() {
        let server = MockServer::start().await;
        let (mut app, mut events) = super::super::tests::api_test_app(&server.uri());
        feed_me(
            &mut app,
            json!({"id":"u1","user_name":"alice","status_text":"A","status_emoji":"📅"}),
        );
        Mock::given(method("PATCH"))
            .and(path("/api/users/me/profile"))
            .respond_with(
                ResponseTemplate::new(200)
                    .set_body_json(json!({
                        "id":"u1","status_text":"B","status_emoji":"📅","status_expires_at":null,
                        "profile_rev":1
                    }))
                    .set_delay(Duration::from_millis(300)),
            )
            .mount(&server)
            .await;
        press(&mut app, KeyCode::Char('s'));
        app.status_editor.text = "B".into();
        press(&mut app, KeyCode::Enter);
        assert!(app.status_editor.busy);
        press(&mut app, KeyCode::Esc);
        assert_eq!(app.mode, Mode::Normal);
        // 応答までは開き直さない（次の保存を送れない）。
        press(&mut app, KeyCode::Char('s'));
        assert_eq!(app.mode, Mode::Normal);
        assert!(app.notice.as_ref().unwrap().0.contains("待って"));
        settle(&mut app, &mut events).await;
        // 応答が届いたら、保存した値から開く。
        assert_eq!(app.mode, Mode::StatusEditor);
        assert_eq!(app.status_editor.text, "B");
        assert_eq!(patches(&server).await.len(), 1);
    }

    #[tokio::test]
    async fn a_profile_read_started_before_opening_from_the_shape_is_ignored() {
        let server = MockServer::start().await;
        let (mut app, mut events) = super::super::tests::api_test_app(&server.uri());
        Mock::given(method("GET"))
            .and(path("/api/users/me/profile"))
            .respond_with(
                ResponseTemplate::new(200)
                    .set_body_json(json!({"id":"u1","status_text":"A","status_emoji":""}))
                    .set_delay(Duration::from_millis(200)),
            )
            .mount(&server)
            .await;
        Mock::given(method("PATCH"))
            .and(path("/api/users/me/profile"))
            .respond_with(
                ResponseTemplate::new(200)
                    .set_body_json(
                        json!({"id":"u1","status_text":"B","status_emoji":"","profile_rev":1}),
                    )
                    .set_delay(Duration::from_millis(600)),
            )
            .mount(&server)
            .await;
        // 同期済みで自分の行がないので、プロフィールを読み始める。
        app.on_shape(ShapeEvent::Batch(
            ShapeId::Users,
            Batch {
                reset: false,
                changes: vec![],
                up_to_date: true,
            },
        ));
        press(&mut app, KeyCode::Char('s'));
        assert_eq!(app.mode, Mode::Normal);
        // 読み終わる前に自分の行が届き、そこから開いて B を保存し、保存中に閉じる。
        feed_me(
            &mut app,
            json!({"id":"u1","user_name":"alice","status_text":"A"}),
        );
        press(&mut app, KeyCode::Char('s'));
        assert_eq!(app.mode, Mode::StatusEditor);
        app.status_editor.text = "B".into();
        press(&mut app, KeyCode::Enter);
        press(&mut app, KeyCode::Esc);
        timeout(Duration::from_secs(5), async {
            loop {
                let event = events.recv().await.unwrap();
                let read = matches!(event, AppEvent::OwnProfileLoaded { .. });
                app.on_app_event(event);
                if read {
                    break;
                }
            }
        })
        .await
        .unwrap();
        // 古い読み取りで開き直したり、保存中の状態を消したりしない。
        assert_eq!(app.mode, Mode::Normal);
        assert!(app.status_editor.busy);
        settle(&mut app, &mut events).await;
        press(&mut app, KeyCode::Char('s'));
        assert_eq!(app.status_editor.text, "B");
    }

    #[tokio::test]
    async fn a_stalled_save_gives_up_and_keeps_the_input() {
        let server = MockServer::start().await;
        let (mut app, mut events) = super::super::tests::api_test_app(&server.uri());
        feed_me(&mut app, json!({"id":"u1","user_name":"alice"}));
        Mock::given(method("PATCH"))
            .and(path("/api/users/me/profile"))
            .respond_with(
                ResponseTemplate::new(200)
                    .set_body_json(json!({"id":"u1","status_text":"会議中"}))
                    .set_delay(Duration::from_secs(5)),
            )
            .mount(&server)
            .await;
        app.status_editor.save_timeout = Some(Duration::from_millis(100));
        press(&mut app, KeyCode::Char('s'));
        app.status_editor.text = "会議中".into();
        press(&mut app, KeyCode::Enter);
        assert!(app.status_editor.busy);
        settle(&mut app, &mut events).await;
        assert_eq!(app.mode, Mode::StatusEditor);
        assert_eq!(app.status_editor.text, "会議中");
        assert!(
            app.status_editor
                .error
                .as_deref()
                .unwrap()
                .contains("応答がありません")
        );
    }

    #[tokio::test]
    async fn custom_emoji_codes_are_sent_as_text_and_expired_status_is_not_prefilled() {
        let server = MockServer::start().await;
        let (mut app, _events) = super::super::tests::api_test_app(&server.uri());
        feed_me(
            &mut app,
            json!({"id":"u1","user_name":"alice","status_text":"古い","status_emoji":"🌴",
                "status_expires_at":"2000-01-01 00:00:00+00"}),
        );
        press(&mut app, KeyCode::Char('s'));
        assert_eq!(app.status_editor.text, "");
        assert_eq!(app.status_editor.expiry(), Expiry::Never);
        app.status_editor.emoji = ":@bob:".into();
        assert_eq!(app.status_editor.issue(Timestamp::now()), None);
        // Web で選んだ Emoji Kitchen を残したまま、本文や期限を変えられる。
        app.status_editor.emoji = "kitchen:1f431_1f600".into();
        assert_eq!(app.status_editor.issue(Timestamp::now()), None);
        app.status_editor.emoji = "kitchen:".into();
        assert!(app.status_editor.issue(Timestamp::now()).is_some());
        press(&mut app, KeyCode::Esc);
        assert_eq!(app.mode, Mode::Normal);
    }
}
