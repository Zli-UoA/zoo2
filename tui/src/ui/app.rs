//! 画面の状態とキー操作。描画は `view.rs`、通信は `api` と `electric` に任せる。

use std::{
    collections::{HashMap, HashSet},
    future::Future,
    sync::Arc,
    time::{Duration, Instant},
};

use crossterm::event::{Event, KeyCode, KeyEvent, KeyEventKind, KeyModifiers};
use tokio::{sync::mpsc, task::JoinHandle};
use tui_textarea::TextArea;
use zoo2_client_core::{
    api::{AppCommand, MessageShortcut},
    links::{self, EncryptionCheck, LinkState, LinkTarget, LinkedFetch},
    omikuji,
    poll::PollGate,
};

use super::e2ee_chat::{
    self, ChannelEncryption, CreateForm, CreateKind, Decryptions, RowKey, Shown,
};
use super::global_search::{self, GlobalSearch};
use super::links::{BodyLinks, DrawCache, LinkView};
use super::{compose_format, forwards};
use crate::{
    api::{ApiClient, Me, NotificationLevel, ReadState, ThreadSummary, TypingUser, stale_revision},
    e2ee::{
        send::{self, ChannelSender, SendContext},
        store::{Decryption, EncryptedRow, RecipientSummary},
    },
    electric::{
        self, Batch, LOAD_TIMEOUT, LinkedCache, LinkedEvent, LinkedKey, ShapeEvent, ShapeId,
    },
    http::{ApiError, Credentials},
    store::Store,
};

pub(super) mod commands;
mod inbox;
mod keywords;
pub(super) mod presence;
pub(super) mod status;
pub(super) mod zone;

const NOTICE_TTL: Duration = Duration::from_secs(6);
/// 暗号化したメッセージを、本文の代わりに出すところ（スレッドの一覧など）。
const EMOJI_CATALOG_INTERVAL: Duration = Duration::from_secs(24 * 60 * 60);
const ENCRYPTED_PLACEHOLDER: &str = "🔒 暗号化されたメッセージ";
/// `on_tick` の間隔。`ui::run` の interval と合わせる。
/// まだ作っていない自分自身との DM の、サイドバーでの表示。
pub const SELF_DM_LABEL: &str = "@自分（メモ）";
pub const TICK: Duration = Duration::from_millis(500);
/// 入力中の通知は2秒に1回まで送り、3秒止まったら取り消す。
const TYPING_SEND_INTERVAL: Duration = Duration::from_secs(2);
const TYPING_IDLE: Duration = Duration::from_secs(3);
/// 長いメッセージの中を1回で動かす行数。
const INNER_SCROLL_STEP: usize = 10;
pub(super) const REPLY_DRAFT_KEEPS_PLACE: &str =
    "書きかけの返信があるため、移動していません。送信するか消してから開いてください";

/// [`App::follow_link`] で開いて、まだチャンネルの行で確かめていない行き先。
struct PendingLink {
    channel_id: String,
    message_id: String,
    /// 実際の親を知らないまま開いたときの、手がかりの親（`?thread=`）。
    hint_root: Option<String>,
    /// 開いたときに実際の親を知らなかった。分かるまで、`message_id` と `hint_root` のスレッドには
    /// 書き込まない。
    parent_unknown: bool,
    /// 行き先が分かったら表示を切り替える。利用者が自分で移動したら偽にする。
    follow: bool,
}

/// チャンネルの本同期の行を待っている状態。開いているチャンネルのリンク先は、本同期の行だけを使う。
#[derive(Clone, Copy)]
enum SyncWait {
    /// この時刻から待っている。
    Since(Instant),
    /// 同期が停止した。
    Stopped,
}

/// 非同期の API 呼び出しから画面に返す結果。
#[derive(Debug)]
pub enum AppEvent {
    KeywordResult(Option<Vec<crate::api::NotificationKeyword>>),
    /// ステータスの保存の結果（保存の番号, 消したかと保存した値 / 失敗）。
    StatusSaved {
        seq: u64,
        result: Result<(bool, crate::api::MyProfile), status::SaveError>,
    },
    /// heartbeat の結果（本人の設定の世代, 応答）。
    /// 認証の準備を待つ間にリースか無操作の期限が切れ、heartbeat を送らなかった。
    HeartbeatSkipped {
        generation: u64,
    },
    HeartbeatDone {
        generation: u64,
        /// 認証を待った後に実際に送った時刻と残り秒数（送る前に失敗したら None）。
        sent: Option<(std::time::SystemTime, u32)>,
        result: Result<crate::api::HeartbeatReply, ()>,
    },
    /// 相手の在席の照会の結果。
    PresenceQueried {
        seq: u64,
        result: Result<Vec<crate::api::PresenceRow>, ()>,
    },
    /// 本人の設定（手動の離席・通知の一時停止）の取得。
    OwnProfileLoaded {
        generation: u64,
        result: Result<crate::api::MyProfile, String>,
    },
    /// 端末が検出したタイムゾーンの保存の結果。`Err(true)` はサーバーが知らない名前（400）。
    TimeZoneSaved {
        detected: String,
        result: Result<crate::api::MyProfile, bool>,
    },
    /// 本人メニューの保存の結果。
    OwnSaved {
        seq: u64,
        action: presence::OwnAction,
        result: Result<crate::api::MyProfile, status::SaveError>,
    },
    /// 名簿にいない相手のプロフィールの取得の結果（取得の番号, プロフィール / 失敗の文）。
    OutsideProfileLoaded {
        seq: u64,
        result: Result<crate::api::MyProfile, String>,
    },
    NoticesWritten(Vec<String>, bool),
    Forwards(u64, Vec<(String, forwards::Source)>),
    ForwardSent(String, bool),
    Notice(String),
    /// 自分自身との DM の作成の失敗（作成要求の番号, 明確な拒否か, メッセージ）。
    SelfDmFailed {
        seq: u64,
        definite_rejection: bool,
        message: String,
    },
    /// DM 作成の失敗（作成要求の番号, 明確な拒否か, メッセージ）。
    CreateDmFailed {
        seq: u64,
        definite_rejection: bool,
        message: String,
    },
    /// 暗号化の切り替え結果が不明な DM を開き直したときの主 DB 確認結果（`GET /api/channels/{id}`）。
    DmEncryptionChecked {
        channel_id: String,
        plain_name: String,
        /// この確認を開始した時点の暗号化切り替え世代。古い応答で新しい保留を解除しない。
        check_gen: u64,
        /// `Ok((returned_channel_id, returned_channel_name, encrypted))` は主 DB の確定結果、
        /// `Err(message)` は確認失敗。
        result: Result<(String, String, bool), String>,
    },
    /// 自分自身との DM の作成の成功。選び直しや別のチャンネルを開いたあとの古い応答では開かない。
    SelfDmCreated {
        seq: u64,
        channel_id: String,
        channel_name: String,
        requested_encryption: bool,
        encrypted: bool,
        /// 要求開始時点の暗号化切り替え世代。古い平文応答で後続の送信保留を解除しない。
        encrypt_dm_gen: u64,
    },
    /// 本文のリンクが指すメッセージの取得の結果と、届けた購読の番号。
    Linked(u64, LinkedEvent),
    AccountProfiles(zoo2_client_core::store::AccountProfiles),
    /// 取得できた分だけ入れ替える（標準辞書とカスタム一覧は独立して更新する）。
    EmojiCatalog {
        shortcodes: Option<HashMap<String, String>>,
        custom: Option<HashSet<String>>,
    },
    /// 送信に失敗した本文を、送り先と一緒に入力欄へ戻すか、戻せないときは保存しておく。
    RestoreDraft {
        channel_id: String,
        target: Target,
        content: String,
        /// 暗号化したメッセージの編集を始めたときの版（#361）。下書きと一緒に戻す。
        edit_base: Option<u64>,
        /// 補完で選んだコマンドの App。下書きと一緒に戻す（Web の `Composer` と同じ）。
        command: Option<commands::CommandChoice>,
        /// 戻す理由（App のコマンドの失敗など）。下書きを入力欄に戻せず保存するときも、保存の案内と
        /// 一緒に出す（別の通知にすると、保存の案内で上書きされる）。
        reason: Option<String>,
    },
    /// 名前で実行したコマンドが、このチャンネルになかった（404）。暗号化を確かめ直してから、普通の
    /// 投稿として送る。
    CommandNotFound {
        channel_id: String,
        target: Target,
        content: String,
    },
    ReadStates(Vec<ReadState>),
    Threads {
        requested_at: Instant,
        threads: Vec<ThreadSummary>,
        archived: bool,
        append: bool,
        next_cursor: Option<String>,
    },
    ThreadRequestFinished {
        archived: bool,
    },
    ThreadsFailed {
        requested_at: Instant,
        archived: bool,
        append: bool,
        message: String,
    },
    ThreadsChanged {
        reopened: Option<String>,
    },
    /// 移行中、未移行の子スレッドへの返信がサーバーで最上位へ正規化された。
    ThreadRedirected {
        from: String,
        to: String,
    },
    ThreadLeft(String),
    /// 全文検索の 1 ページ（`generation` が今のものと違えば捨てる）。
    SearchResults {
        generation: u64,
        append: bool,
        page: crate::api::SearchPage,
    },
    SearchFailed {
        generation: u64,
        message: String,
    },
    ReadStatesPollFinished,
    EmojiPollFinished,
    /// カスタム絵文字の確認が終わった。`etag` は次回の `If-None-Match` に使う。
    EmojiCatalogChecked {
        etag: Option<String>,
        /// カスタム一覧の確認に成功した。標準辞書が失敗しても、一覧とETagは保存する。
        custom_ok: bool,
        /// カスタム一覧と標準辞書の両方に成功した。失敗なら1分後に再試行する。
        ok: bool,
    },
    TypingPollFinished,
    /// GitHub Releases に新しい版がある。
    UpdateAvailable(String),
    Typing {
        channel_id: String,
        parent_id: Option<String>,
        users: Vec<TypingUser>,
    },
    /// 暗号化の画面の裏の処理の結果（#360）。
    Encryption(super::encryption::EncryptionEvent),
    /// 端末と検証の画面の裏の処理の結果（#362）。
    Devices(super::devices::DevicesEvent),
    /// 他のユーザーの検証の知らせ（#368）。
    Verification(crate::e2ee::verification::VerificationEvent),
    /// 暗号化したメッセージの復号の結果（メッセージ ID、行の版、結果）と、そのときの暗号ストアの
    /// 受信用セッションの数え（#361）。
    Decrypted {
        channel_id: String,
        results: Vec<(String, RowKey, Decryption)>,
        generation: Option<u64>,
    },
    /// 暗号化チャンネルの配布先を判定し直した（#361）。
    Recipients {
        channel_id: String,
        summary: RecipientSummary,
    },
    /// 暗号ストアに記録した、暗号化チャンネルの ID と、保存できずに記録し直すもの（#361）。
    KnownEncryptedChannels {
        known: Vec<String>,
        failed: Vec<String>,
    },
    /// 暗号化したメッセージの編集が 409 `E2EE_STALE_REVISION` になった（#361）。今の版の本文が
    /// 送ろうとした本文と同じなら、応答をなくしただけなので成功として扱う。
    EditConflict {
        channel_id: String,
        message_id: String,
        current_revision: u64,
        content: String,
        edit_base: Option<u64>,
    },
    /// ピン留めの並びの版（`GET /api/channel-pins` または書き込みの応答）。
    PinsVersion(i64),
    /// ピン留め・解除の書き込みが終わった。`op` が最新の操作のときだけ、重ねた表示を片づける。
    PinFinished {
        channel_id: String,
        op: u64,
        succeeded: bool,
    },
    /// チャンネルか DM を作った（#361）。開く。`encrypted` は応答の値。
    Created {
        /// 作成要求の番号。あとから別の作成を選んでいたら、古い応答では開かない。
        seq: u64,
        channel_id: String,
        channel_name: String,
        requested_encryption: bool,
        encrypted: bool,
        /// 要求開始時点の暗号化切り替え世代。古い平文応答で後続の送信保留を解除しない。
        encrypt_dm_gen: u64,
    },
    /// `/` の補完に出す、App のコマンドの一覧（`generation` が今の補完のものと違えば捨てる）。
    AppCommands {
        generation: u64,
        result: Result<Vec<AppCommand>, String>,
    },
    /// メッセージのショートカットの一覧（`generation` が今の画面のものと違えば捨てる）。
    MessageShortcuts {
        generation: u64,
        result: Result<Vec<MessageShortcut>, String>,
    },
    /// 通知レベルの変更が終わった。失敗したときは、最後に確定した値まで戻す。
    NotificationLevelFinished {
        channel_id: String,
        /// 送信した値。
        level: NotificationLevel,
        /// 開始時に振った操作 ID。最新の操作だけが保留や選択値を戻す。
        op_id: u64,
        succeeded: bool,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Focus {
    Sidebar,
    Messages,
    Thread,
}

/// 応答待ちのピン留め・解除。`settled` は書き込みが成功し、Shape への反映を待っている状態。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct PendingPin {
    pinned: bool,
    op: u64,
    settled: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SidebarItem {
    Channel(String),
    /// サイドバー先頭のピン留め。通常の一覧にも同じチャンネルが出る。
    Pinned(String),
    Thread {
        channel_id: String,
        id: String,
        /// ピン留めの行の下に出すスレッドか。通常の一覧にも同じスレッドが出るので、選択位置を区別する。
        pinned: bool,
    },
    MoreThreads {
        archived: bool,
    },
    /// まだ作っていない、自分自身との DM（メモ用）。開くと作る。作った後は通常の DM の行になる。
    SelfDm,
}

fn newline_modifier(key: KeyEvent) -> bool {
    key.modifiers
        .intersects(KeyModifiers::ALT | KeyModifiers::SHIFT)
}

/// キャレットを `cursor` に、選択があれば起点からキャレットまでを選択した状態にする。
fn restore_cursor(
    composer: &mut TextArea<'static>,
    cursor: (usize, usize),
    selection: Option<((usize, usize), (usize, usize))>,
) {
    let jump = |composer: &mut TextArea<'static>, (row, col): (usize, usize)| {
        composer.move_cursor(tui_textarea::CursorMove::Jump(row as u16, col as u16));
    };
    composer.cancel_selection();
    match selection {
        Some((anchor, caret)) => {
            jump(composer, anchor);
            composer.start_selection();
            jump(composer, caret);
        }
        None => jump(composer, cursor),
    }
}

/// 書式を当てる前の入力欄の状態。
#[derive(Clone)]
struct FormatUndo {
    before: Vec<String>,
    cursor: (usize, usize),
    /// 選択の起点とキャレット（逆向きの選択を戻せるように、向きを持つ）。
    selection: Option<((usize, usize), (usize, usize))>,
    /// 切り取り・コピーした文字列（`Ctrl+Y` で貼る）。
    yank: String,
    /// 適用した書式（`None` は App のコマンドの補完の確定）。
    format: Option<compose_format::Format>,
    /// その適用が記号を付けた（外したのではない）か。
    added: bool,
    /// 適用後の本文。そのあとに書き足していなければ、戻せる。
    after: Vec<String>,
    /// 適用後のキャレットと選択（やり直したあとに戻す）。
    after_cursor: (usize, usize),
    after_selection: Option<((usize, usize), (usize, usize))>,
    /// 適用前と適用後の、補完で選んだコマンドの App。取り消し・やり直しで本文と一緒に戻す（別の
    /// チャンネルへ移っていれば、`drop_stale_command_choice` が捨てる）。
    command_before: Option<commands::CommandChoice>,
    command_after: Option<commands::CommandChoice>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Mode {
    Forward(forwards::Form),
    Normal,
    /// 元旦のおみくじ。
    Omikuji,
    /// 入力欄に書いている。
    Insert,
    /// リアクションの絵文字 (ショートコードか絵文字そのもの) を入力している。
    React {
        message_id: String,
        input: String,
    },
    /// 削除の確認。
    ConfirmDelete {
        message_id: String,
    },
    /// チャンネル名で絞り込む。
    Search(String),
    /// 全文検索（状態は `App::global_search`）。
    GlobalSearch,
    Help {
        scroll: usize,
    },
    Keywords,
    /// 自分のステータスを編集する（状態は `App::status_editor`）。
    StatusEditor,
    /// ユーザーの詳細（表示名、ユーザー名、ステータスと期限）。
    UserDetail {
        user_id: String,
    },
    /// 本人メニュー（在席の手動切替と通知の一時停止。状態は `App::own`）。
    OwnMenu,
    /// 通知の未読 Shape に含まれる、メッセージを開ける通知。
    Inbox {
        index: usize,
    },
    /// 暗号化の画面（初回設定と解錠。#360）。
    Encryption,
    /// 端末と検証の画面（端末一覧と失効、他のユーザーの検証、鍵スロット。#362）。
    Devices,
    /// チャンネルか DM を作る（#361）。
    Create(CreateForm),
    /// 1 対 1 DM（セルフ DM を含む）を暗号化で開く前の確認。
    ConfirmEncryptDm(EncryptDmConfirm),
    /// 暗号化チャンネルの配布先の詳細（#361）。`scroll` 行目から出す。
    Recipients {
        scroll: usize,
    },
    /// 選択中のメッセージにアプリ内リンクがいくつもあるとき、開くものを選ぶ。
    Links {
        targets: Vec<LinkTarget>,
        index: usize,
    },
    /// 選択中のメッセージに使う、App のメッセージのショートカットを選ぶ。
    Shortcuts(commands::ShortcutPicker),
    /// 暗号化チャンネルで、コマンドの形の本文を本文として投稿してよいか確かめる。
    ConfirmCommandPost(commands::CommandPostConfirm),
}

/// 1 対 1 DM を暗号化する前の確認画面の状態。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EncryptDmConfirm {
    pub target_id: String,
    pub self_dm: bool,
    pub label: String,
    /// ローカルで平文 DM を確認できているときのチャンネル ID。
    pub plain_channel_id: Option<String>,
    /// 暗号化要求の完了・再確認まで平文送信を止める対象 DM 名（`dm:{a}:{b}`）。
    pub plain_channel_name: String,
    /// 確認画面の先頭行（`j` / `k` でスクロールする）。
    pub scroll: usize,
    /// 末尾（確定のキー案内）まで表示したか。描画時に更新し、`true` のときだけ `y` を受け付ける。
    pub read: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct PendingEncryptDm {
    token: String,
    channel_id: Option<String>,
    plain_name: String,
}

impl PendingEncryptDm {
    fn as_record(&self) -> crate::e2ee::store::PendingEncryptDmRecord {
        crate::e2ee::store::PendingEncryptDmRecord {
            token: self.token.clone(),
            channel_id: self.channel_id.clone(),
            dm_name: self.plain_name.clone(),
        }
    }
}

/// 入力欄の送り先。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Target {
    Channel,
    Reply(String),
    Edit(String),
}

/// 送信に失敗し、入力欄に戻せなかった本文。`R` で入力欄に戻して送り直す。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FailedDraft {
    pub channel_id: String,
    pub target: Target,
    pub content: String,
    /// 暗号化したメッセージの編集を始めたときの版（#361）。戻したときの競合の確かめに使う。
    pub edit_base: Option<u64>,
    /// 補完で選んだコマンドの App。`R` で下書きと一緒に戻す。
    pub command: Option<commands::CommandChoice>,
}

pub struct ThreadView {
    pub root_id: String,
    pub selected: Option<String>,
    pub scroll: usize,
    /// 選択中のメッセージがペインより長いときの、メッセージ内の表示位置。
    pub inner_scroll: usize,
}

pub struct App {
    pub api: ApiClient,
    http: reqwest::Client,
    api_base_url: String,
    credentials: Credentials,
    pub me: Me,
    pub store: Store,
    /// 一度 `encrypted = true` を見たチャンネル。Channels の再同期で行が消えても暗号化として扱う。
    known_encrypted_channels: HashSet<String>,
    /// 暗号化 DM の切替要求を送信中で、応答を待っている対象（要求番号 -> 対象）。
    in_flight_encrypt_dms: HashMap<u64, PendingEncryptDm>,
    /// 暗号化 DM の切替要求が通信失敗等で結果不明となり、暗号化完了または主 DB 確認まで
    /// 平文送信を止めている要求記録（要求ごとの `token` 付き）と旧形式のチャンネル ID・`dm:` 名。
    uncertain_encrypt_entries: Vec<crate::e2ee::store::PendingEncryptDmRecord>,
    uncertain_encrypt_channels: HashSet<String>,
    uncertain_encrypt_dm_names: HashSet<String>,
    /// `pending-encrypt-dms.json` を読めなかった（暗号ストア読み込み後も平文送信を止め続ける）。
    pending_encrypt_unreadable: bool,
    /// 1 対 1 DM（`dm:{a}:{b}`）ごとの暗号化要求・結果不明化世代。
    /// 別の DM の操作で他の DM の状態確認を無効化せず、同一 DM の古い平文応答だけを無視する。
    encrypt_dm_gens: HashMap<String, u64>,
    /// 主 DB への暗号化状態再確認が進行中のチャンネル ID とその確認世代。
    checking_encrypt_dms: HashMap<String, u64>,
    channels_resyncing: bool,
    /// `resync_channels()` 開始後に新スナップショットで観測した Channels のシェイプキー集合。
    /// `up_to_date` 到達時にこの集合にない旧行を除去する。
    channels_resync_keys: Option<HashSet<String>>,
    channels_sync_gen: u64,
    channels_shape_tx: mpsc::UnboundedSender<(u64, ShapeEvent)>,
    channels_shape_rx: mpsc::UnboundedReceiver<(u64, ShapeEvent)>,
    pub(super) subscriptions: HashMap<ShapeId, JoinHandle<()>>,
    shape_tx: mpsc::UnboundedSender<ShapeEvent>,
    app_tx: mpsc::UnboundedSender<AppEvent>,

    pub focus: Focus,
    /// 自分自身との DM を選んでから、どれかのチャンネルが開くまで。開く先が決まる（失敗を含む）までは、
    /// 直前のチャンネルへ入力・投稿しない。
    self_dm_pending: bool,
    /// 最後に選んだ作成（チャンネル・DM・自分自身との DM）の番号。応答はこの番号と一致するときだけ開く。
    pub(crate) create_seq: u64,
    pub mode: Mode,
    /// 元日だけ入る。おみくじを開ける日の年。
    pub omikuji_year: Option<i16>,
    /// おみくじを自動で開いた記録を置くディレクトリ。起動時に渡されなければ保存しない。
    omikuji_dir: Option<std::path::PathBuf>,
    /// 起動時の初期化が済んだか。テストで App::new だけを使うときは日付の再判定をしない。
    omikuji_initialized: bool,
    /// その年の自動表示を確認したか。操作中のモードでは保留し、通常モードに戻ってから判定する。
    omikuji_checked_year: Option<i16>,
    pub sidebar_index: usize,
    /// 最後に描いたサイドバーで、枠の内側に見えていたチャンネル。
    pub(in crate::ui) sidebar_visible: HashSet<String>,
    pub active_threads: Vec<ThreadSummary>,
    pub archived_threads: Vec<ThreadSummary>,
    /// 遅れた取得結果で、再開後の一覧を上書きしないための取得開始時刻。
    threads_requested_at: [Option<Instant>; 2],
    thread_in_flight: [bool; 2],
    thread_pending: [Option<bool>; 2],
    thread_states: HashMap<String, (bool, Instant)>,
    /// 再同期中は部分スナップショットの件数で一覧を減らさない。
    message_resync_counts: HashMap<String, HashMap<String, usize>>,
    locally_reopened_threads: HashMap<String, jiff::civil::DateTime>,
    pub thread_cursors: [Option<String>; 2],
    thread_has_additional_pages: [bool; 2],
    pub thread_failed_append: [Option<bool>; 2],
    pub current: Option<String>,
    /// 選択中のルートメッセージ。None なら最新を追う。
    pub selected: Option<String>,
    pub scroll: usize,
    /// 選択中のメッセージがペインより長いときの、メッセージ内の表示位置。
    pub inner_scroll: usize,
    pub thread: Option<ThreadView>,
    /// 全文検索の語と結果。閉じても残し、開き直したときに続きから使う。
    pub global_search: GlobalSearch,
    /// 直近の描画でタイムラインに出ていた最も新しいメッセージ (チャンネル, メッセージ)。
    /// 既読はここまでしか進めない。
    pub visible_bodies: HashSet<String>,
    pub(super) unread_messages: Vec<String>,
    pub(super) keywords: keywords::Editor,
    pub(super) status_editor: status::Editor,
    /// 自分の在席・通知の一時停止と、相手の在席の照会。
    pub(super) own: presence::Own,
    /// ユーザーの詳細の表示位置（狭い端末で `PgUp`・`PgDn`）。
    pub(super) user_detail: status::Scroll,
    /// 名簿にいない相手の詳細で読むステータス。
    pub(super) outside: status::Outside,
    notice_since: HashMap<String, Instant>,
    notice_sent: HashSet<String>,
    notice_failed: HashSet<String>,
    notice_busy: bool,
    pub newest_shown: Option<(String, String)>,
    pub composer: TextArea<'static>,
    /// 入力欄の書式のツールバー (`Ctrl+T`) を開いている。
    pub format_bar: bool,
    /// 入力欄の先頭の `/` で開く、App のコマンドの補完。
    pub command_menu: Option<commands::CommandMenu>,
    /// コマンドとショートカットの一覧の取得に振る番号（古い結果を捨てる）。
    command_generation: u64,
    /// 補完で選んだコマンドの App（同じ名前のコマンドが複数の App にあるとき、この App で実行する）。
    /// 本文がそのコマンドでなくなったか、別のチャンネルへ移ったら捨てる。
    command_choice: Option<commands::CommandChoice>,
    /// 暗号化チャンネルで、コマンドの形の本文を本文として投稿することを案内したチャンネル（補完の案内か、
    /// 送信を一度止めた案内）。案内せずに、App 宛てのつもりの引数をチャンネルに投稿しない。
    pub(super) encrypted_command: commands::EncryptedCommandState,
    /// 進行中の、コマンドかショートカットの一覧の取得。補完・画面を閉じたときと取り直すときに中断する。
    app_listing: Option<JoinHandle<()>>,
    /// コマンド・ショートカットに添えるタイムゾーンと言語を固定する（テスト用）。`None` なら、実行の
    /// たびに OS のタイムゾーンを読む。
    fixed_app_context: Option<zoo2_client_core::api::AppClientContext>,
    /// 入力欄の表示の先頭の行と、左端の桁（キャレットが見えるように送る）。
    pub composer_scroll: (usize, usize),
    /// 直前の書式の適用を 1 回の `Ctrl+U` で戻すための、適用前の入力欄。
    format_undo: Option<FormatUndo>,
    /// 書式を `Ctrl+U` で戻した直後の状態。`Ctrl+R` で 1 操作でやり直し、選択と次の `Ctrl+U` も復元する。
    format_redo: Option<FormatUndo>,
    pub target: Target,
    /// 送信に失敗した本文。古い順。
    pub failed_drafts: Vec<FailedDraft>,
    pub notice: Option<(String, Instant)>,
    /// 同じイベントの処理で出した、タイムゾーンの公開の案内。1回しか出さないので、同じ処理の後の
    /// 通知（保存の成功など）で上書きせず、その通知に添える。端末の操作・tick・Shape・AppEvent の
    /// 処理の始めに消し、別の処理の通知には添えない。
    zone_notice: Option<String>,
    /// 新しい版があれば、その版。ステータス行に出し続ける。
    pub update_available: Option<String>,
    pub should_quit: bool,

    /// 未読のあるチャンネル。
    pub unread: HashSet<String>,
    /// ピン留めの並びの版。書き込みのたびに更新し、409 のときは取り直す。
    pub pin_version: i64,
    /// 応答待ち（または Shape への反映待ち）のピン留め・解除。Store の並びに重ねて、操作の直後から表示する。
    pin_pending: HashMap<String, PendingPin>,
    pin_op_seq: u64,
    /// チャンネルごとに送信中の通知レベル。別チャンネルの操作では消さない。
    notification_level_pending: HashMap<String, NotificationLevel>,
    /// チャンネルごとの未完了の PATCH の数。0 になってはじめて Shape を正本に戻せる。
    notification_level_in_flight: HashMap<String, usize>,
    /// チャンネルごとに最後に選んだ通知レベル。Shape が古くてもこの値から次を計算する。
    notification_level_selected: HashMap<String, NotificationLevel>,
    /// チャンネルごとに最後に確定した通知レベル（成功した値、初期値は Store の値）。
    /// 連続で失敗しても未保存の値を戻り先にしないため、ここを正本にする。
    notification_level_confirmed: HashMap<String, NotificationLevel>,
    /// 同じチャンネルへの PATCH を入力順に直列化するロック。別チャンネルは互いにブロックしない。
    notification_level_locks: HashMap<String, Arc<tokio::sync::Mutex<()>>>,
    /// 通知レベルの操作に振る ID。同じ値を連続で送っても完了を区別できる。
    notification_level_next_op_id: u64,
    /// チャンネルごとの最新の操作 ID。古い操作の完了で状態を戻さないための照合に使う。
    notification_level_latest_op: HashMap<String, u64>,
    /// チャンネルごとに既読を送った最新メッセージ。同じ位置を何度も送らない。
    marked_read: HashMap<String, String>,
    /// 開いているチャンネルで入力中のユーザー。キーはスレッドの親 (None はタイムライン)。
    pub typing: HashMap<Option<String>, Vec<TypingUser>>,
    typing_session: String,
    /// 入力中を通知している送り先と、最後に送った時刻。
    typing_sent: Option<(String, Option<String>, Instant)>,
    last_keystroke: Option<Instant>,
    ticks: u64,
    terminal_active: bool,
    read_poll: PollGate,
    emoji_poll: PollGate,
    /// カスタム絵文字は変わらない前提で、24時間に1回だけ ETag で再検証する（失敗時は1分後）。
    emoji_catalog_next: Option<Instant>,
    emoji_catalog_running: bool,
    emoji_etag: Option<String>,
    emoji_shortcodes: HashMap<String, String>,
    emoji_custom: HashSet<String>,
    emoji_checked_at: i64,
    /// 一覧の保存先。テストでは `None`（保存しない）。
    emoji_cache: Option<std::path::PathBuf>,
    typing_poll: PollGate,
    /// 本文のアプリ内リンクの、リンク先の取得。
    pub links: LinkedCache,
    pub(super) forwards: forwards::Cache,
    pub(super) parsed_links: super::links::ParsedLinks,
    /// リンクで開いた、まだ同期していない行き先。返信と分かればスレッドを開く。
    pending_link: Option<PendingLink>,
    /// チャンネルごとの、本同期の待ち始めと停止。
    sync_waits: HashMap<String, SyncWait>,
    /// 暗号化の画面と、その裏の処理。
    pub encryption: super::encryption::Encryption,
    /// 端末と検証の画面と、その裏の処理（#362、#368）。
    pub devices: super::devices::Devices,
    /// 検証の期限切れと送り直しを最後に確かめた時刻。
    verification_tick: Option<Instant>,
    /// 暗号化したメッセージの復号の結果（#361）。
    pub decryptions: Decryptions,
    /// 暗号化チャンネルごとの、最後に判定した配布先（送信画面に出す。#361）。
    pub recipients: HashMap<String, RecipientSummary>,
    /// 暗号化チャンネルへの送信の直列化と、知っている epoch（#361）。
    channel_sender: ChannelSender,
    /// 入力欄の暗号化したメッセージの編集を始めたときの版（メッセージ ID と版。#361）。下書きを
    /// 戻すときは、下書きと一緒に保存した版に戻す。
    edit_base: Option<(String, u64)>,
    /// `state.json` の暗号化チャンネルの記録を読めなかった（暗号ストアから読むまで平文で送らない）。
    known_encrypted_unreadable: bool,
    /// 暗号ストアの置き場所（暗号化チャンネルの記録を、その場で書く）。
    crypto_root: Option<std::path::PathBuf>,
    /// 暗号ストアに記録していない、`encrypted = true` を見たチャンネル（#361）。
    unrecorded_encrypted: HashSet<String>,
    /// 暗号ストアの記録を読んだか。
    known_encrypted_loaded: bool,
    /// 記録を読んだ暗号ストア（開き直したら読み直す）。
    known_encrypted_store: Option<usize>,
    known_encrypted_in_flight: bool,
}

impl App {
    pub fn new(
        api: ApiClient,
        http: reqwest::Client,
        api_base_url: String,
        credentials: Credentials,
        me: Me,
        shape_tx: mpsc::UnboundedSender<ShapeEvent>,
        app_tx: mpsc::UnboundedSender<AppEvent>,
    ) -> Self {
        crate::mfm::set_emoji_catalog(HashMap::new(), HashSet::new());
        let encryption =
            super::encryption::Encryption::new(api.clone(), http.clone(), app_tx.clone());
        let devices = super::devices::Devices::new(api.clone(), http.clone(), app_tx.clone());
        let (channels_shape_tx, channels_shape_rx) = mpsc::unbounded_channel();
        let mut app = Self {
            encryption,
            devices,
            verification_tick: None,
            api,
            http,
            api_base_url,
            credentials,
            me,
            store: Store::default(),
            known_encrypted_channels: HashSet::new(),
            in_flight_encrypt_dms: HashMap::new(),
            uncertain_encrypt_entries: Vec::new(),
            uncertain_encrypt_channels: HashSet::new(),
            uncertain_encrypt_dm_names: HashSet::new(),
            pending_encrypt_unreadable: false,
            encrypt_dm_gens: HashMap::new(),
            checking_encrypt_dms: HashMap::new(),
            channels_resyncing: false,
            channels_resync_keys: None,
            channels_sync_gen: 0,
            channels_shape_tx,
            channels_shape_rx,
            subscriptions: HashMap::new(),
            shape_tx,
            app_tx,
            focus: Focus::Sidebar,
            self_dm_pending: false,
            create_seq: 0,
            mode: Mode::Normal,
            omikuji_year: None,
            omikuji_dir: None,
            omikuji_initialized: false,
            omikuji_checked_year: None,
            sidebar_index: 0,
            sidebar_visible: HashSet::new(),
            active_threads: Vec::new(),
            archived_threads: Vec::new(),
            threads_requested_at: [None, None],
            thread_in_flight: [false; 2],
            thread_pending: [None; 2],
            thread_states: HashMap::new(),
            message_resync_counts: HashMap::new(),
            locally_reopened_threads: HashMap::new(),
            thread_cursors: [None, None],
            thread_has_additional_pages: [false; 2],
            thread_failed_append: [None, None],
            global_search: GlobalSearch::default(),
            current: None,
            selected: None,
            scroll: 0,
            inner_scroll: 0,
            thread: None,
            visible_bodies: HashSet::new(),
            notice_since: HashMap::new(),
            notice_sent: HashSet::new(),
            unread_messages: Vec::new(),
            keywords: keywords::Editor::default(),
            status_editor: status::Editor::default(),
            own: presence::Own::default(),
            user_detail: status::Scroll::default(),
            outside: status::Outside::default(),
            notice_failed: HashSet::new(),
            notice_busy: false,
            newest_shown: None,
            composer: new_composer(),
            format_bar: false,
            command_menu: None,
            command_generation: 0,
            command_choice: None,
            encrypted_command: Default::default(),
            app_listing: None,
            fixed_app_context: None,
            composer_scroll: (0, 0),
            format_undo: None,
            format_redo: None,
            target: Target::Channel,
            failed_drafts: Vec::new(),
            notice: None,
            zone_notice: None,
            update_available: None,
            should_quit: false,
            unread: HashSet::new(),
            pin_version: 0,
            pin_pending: HashMap::new(),
            pin_op_seq: 0,
            notification_level_pending: HashMap::new(),
            notification_level_in_flight: HashMap::new(),
            notification_level_selected: HashMap::new(),
            notification_level_confirmed: HashMap::new(),
            notification_level_locks: HashMap::new(),
            notification_level_next_op_id: 0,
            notification_level_latest_op: HashMap::new(),
            marked_read: HashMap::new(),
            typing: HashMap::new(),
            typing_session: uuid::Uuid::new_v4().to_string(),
            typing_sent: None,
            last_keystroke: None,
            ticks: 0,
            terminal_active: true,
            read_poll: PollGate::new(Duration::from_secs(10), Duration::from_secs(10)),
            emoji_poll: PollGate::new(Duration::from_secs(60), Duration::from_secs(60)),
            emoji_catalog_next: None,
            emoji_catalog_running: false,
            emoji_etag: None,
            emoji_shortcodes: HashMap::new(),
            emoji_custom: HashSet::new(),
            emoji_checked_at: 0,
            emoji_cache: None,
            typing_poll: PollGate::new(Duration::from_millis(1500), Duration::from_secs(5)),
            decryptions: Decryptions::default(),
            recipients: HashMap::new(),
            channel_sender: ChannelSender::default(),
            edit_base: None,
            known_encrypted_unreadable: false,
            crypto_root: None,
            unrecorded_encrypted: HashSet::new(),
            known_encrypted_loaded: false,
            known_encrypted_store: None,
            known_encrypted_in_flight: false,
            links: Default::default(),
            forwards: Default::default(),
            parsed_links: Default::default(),
            pending_link: None,
            sync_waits: HashMap::new(),
        };
        for id in [
            ShapeId::Channels,
            ShapeId::Users,
            ShapeId::ChannelUsers,
            ShapeId::Notifications,
            ShapeId::ChannelNotificationSettings,
            ShapeId::UserPinnedChannels,
        ] {
            app.subscribe(id);
        }
        app.refresh_pin_version();
        app
    }

    /// 元日ならおみくじを開けるようにする。そのアカウントでまだ見ていなければ、最初の一回だけ開く。
    pub fn initialize_omikuji(
        &mut self,
        today: jiff::civil::Date,
        config_dir: Option<&std::path::Path>,
    ) {
        self.omikuji_dir = config_dir.map(std::path::Path::to_path_buf);
        self.omikuji_initialized = true;
        self.omikuji_checked_year = None;
        self.refresh_omikuji(today);
    }

    /// 今日が元日かを判定し直し、元日なら未表示のアカウントにだけ自動で開く。
    /// 日付が変わって元日でなくなったら、開いていたおみくじを閉じて入口も消す。
    /// 入力中や作成中の画面では割り込まず、通常モードに戻ってから改めて判定する。
    fn refresh_omikuji(&mut self, today: jiff::civil::Date) {
        let year = omikuji::new_year(today);
        if year != self.omikuji_year {
            self.omikuji_year = year;
            self.omikuji_checked_year = None;
        }
        let Some(year) = year else {
            if matches!(self.mode, Mode::Omikuji) {
                self.mode = Mode::Normal;
            }
            return;
        };
        if self.omikuji_checked_year == Some(year) {
            return;
        }
        if !matches!(self.mode, Mode::Normal) || self.devices.has_open_verification() {
            return;
        }
        self.omikuji_checked_year = Some(year);
        let path = self
            .omikuji_dir
            .as_ref()
            .map(|dir| dir.join("omikuji.json"));
        let seen = path
            .as_deref()
            .is_some_and(|path| read_omikuji_seen(path, &self.me.id) == Some(year));
        if !seen {
            self.mode = Mode::Omikuji;
            self.record_omikuji_seen(year);
        }
    }

    fn record_omikuji_seen(&self, year: i16) {
        if let Some(path) = self
            .omikuji_dir
            .as_ref()
            .map(|dir| dir.join("omikuji.json"))
        {
            write_omikuji_seen(&path, &self.me.id, year);
        }
    }

    fn subscribe(&mut self, id: ShapeId) {
        if self
            .subscriptions
            .get(&id)
            .is_some_and(|task| !task.is_finished())
        {
            return;
        }
        if id == ShapeId::Channels {
            self.channels_resync_keys = None;
            if self.subscriptions.contains_key(&ShapeId::Channels) {
                self.store.apply(
                    &ShapeId::Channels,
                    Batch {
                        reset: true,
                        ..Default::default()
                    },
                );
            }
            self.spawn_channels_subscription();
            return;
        }
        if let ShapeId::Messages(channel_id) = &id {
            self.begin_message_resync(channel_id);
            // 本同期が同じ行を持つので、リンク先を取る購読は閉じる。取得できた結果は、同期が
            // そろうまで使う。
            self.links.close(channel_id);
        }
        // 止まった購読を作り直すときは最初から取り直すので、止まっていた間の行は捨てる。
        // 物理削除された行は新しいスナップショットに現れないため、捨てないと残り続ける。
        if self.subscriptions.contains_key(&id) {
            self.store.apply(
                &id,
                Batch {
                    reset: true,
                    ..Default::default()
                },
            );
        }
        if let ShapeId::Messages(channel_id) = &id {
            self.sync_waits
                .insert(channel_id.clone(), SyncWait::Since(Instant::now()));
        }
        let task = if id == ShapeId::Notifications {
            electric::spawn_unread_notifications(
                self.http.clone(),
                &self.api_base_url,
                self.credentials.clone(),
                self.shape_tx.clone(),
            )
        } else {
            electric::spawn(
                self.http.clone(),
                &self.api_base_url,
                self.credentials.clone(),
                id.clone(),
                self.shape_tx.clone(),
            )
        };
        self.subscriptions.insert(id, task);
    }

    pub fn notify(&mut self, message: impl Into<String>) {
        let mut message = message.into();
        if let Some(zone) = &self.zone_notice
            && *zone != message
        {
            message = format!("{message}。{zone}");
        }
        self.notice = Some((message, Instant::now()));
    }

    /// タイムゾーンの公開の案内を出す。同じイベントの処理の後の通知は、これを添えて出す。
    pub(in crate::ui) fn notify_zone(&mut self, message: String) {
        self.zone_notice = Some(message.clone());
        self.notify(message);
    }

    /// API を裏で呼び、失敗したら通知に出す。成功の結果はシェイプで届く。
    fn spawn_api<T, F>(&self, label: &'static str, call: F)
    where
        F: Future<Output = anyhow::Result<T>> + Send + 'static,
    {
        let tx = self.app_tx.clone();
        tokio::spawn(async move {
            if let Err(err) = call.await {
                let _ = tx.send(AppEvent::Notice(format!("{label}に失敗しました: {err}")));
            }
        });
    }

    fn begin_message_resync(&mut self, channel_id: &str) {
        let mut counts = self.store.reply_counts(channel_id);
        // チャンネル切替でStoreが空でも、一覧で確認済みの件数を保持する。
        for thread in self
            .threads()
            .filter(|thread| thread.channel_id == channel_id)
        {
            if thread.reply_count > 0 {
                counts
                    .entry(thread.id.clone())
                    .or_insert(thread.reply_count as usize);
            }
        }
        self.message_resync_counts
            .entry(channel_id.to_owned())
            .or_default()
            .extend(counts);
    }

    pub fn on_shape(&mut self, event: ShapeEvent) {
        // 公開の案内は、それを出した処理の中の通知にだけ添える。
        self.zone_notice = None;
        let refresh_inbox = match &event {
            ShapeEvent::Batch(
                id @ (ShapeId::Notifications
                | ShapeId::Channels
                | ShapeId::Users
                | ShapeId::ChannelUsers),
                batch,
            ) => {
                batch.reset
                    || !batch.changes.is_empty()
                    || (batch.up_to_date && !self.store.is_synced(id))
            }
            ShapeEvent::Failed(ShapeId::Notifications, _) => true,
            _ => false,
        };
        let users_batch = matches!(&event, ShapeEvent::Batch(ShapeId::Users, _));
        let selected = self.sidebar_items().get(self.sidebar_index).cloned();
        let mut destinations_changed = matches!(&event,
            ShapeEvent::Batch(ShapeId::Channels | ShapeId::Users | ShapeId::ChannelUsers, batch)
                if batch.reset || !batch.changes.is_empty()
        );
        let mut completed_resync = false;
        let previous_reply_counts = match &event {
            ShapeEvent::Batch(ShapeId::Messages(channel_id), batch) => {
                if batch.reset
                    || (batch.up_to_date && self.message_resync_counts.contains_key(channel_id))
                {
                    // 同期途中に一覧応答・ローカル補完で追加された行も確定時に判定する。
                    self.begin_message_resync(channel_id);
                }
                if batch.up_to_date && self.message_resync_counts.contains_key(channel_id) {
                    completed_resync = true;
                    self.message_resync_counts.remove(channel_id)
                } else if self.message_resync_counts.contains_key(channel_id) {
                    None
                } else {
                    Some(self.store.reply_counts(channel_id))
                }
            }
            _ => None,
        };
        // この行で本同期がそろうかもしれないチャンネル。
        let syncing = match &event {
            ShapeEvent::Batch(id @ ShapeId::Messages(channel_id), batch) => {
                if batch.has_ciphertext() {
                    destinations_changed = !self.links.has_ciphertext(channel_id);
                    self.links.saw_ciphertext(channel_id);
                }
                let synced = self.store.is_synced(id);
                // そろっていた行を取り直すときは、ここから待ち直す。停止の知らせのあとに行が届くのは、
                // 前の購読の知らせが遅れて届いた場合なので、停止を取り消す。
                let stopped = matches!(self.sync_waits.get(channel_id), Some(SyncWait::Stopped));
                if stopped || (synced && batch.reset) {
                    self.sync_waits
                        .insert(channel_id.clone(), SyncWait::Since(Instant::now()));
                }
                (!synced).then(|| channel_id.clone())
            }
            _ => None,
        };
        let changed_messages = match &event {
            ShapeEvent::Batch(ShapeId::Messages(channel_id), batch) => Some((
                channel_id.clone(),
                batch
                    .changes
                    .iter()
                    .filter_map(|change| match change {
                        electric::Change::Upsert { row, .. } => {
                            row.get("id")?.as_str().map(str::to_owned)
                        }
                        _ => None,
                    })
                    .collect::<Vec<_>>(),
            )),
            _ => None,
        };
        match event {
            ShapeEvent::Batch(id, batch) => {
                let is_channels = matches!(id, ShapeId::Channels);
                let is_notification_settings = matches!(id, ShapeId::ChannelNotificationSettings);
                if is_channels {
                    let batch_reset = batch.reset;
                    let batch_up_to_date = batch.up_to_date;
                    if let Some(seen) = &mut self.channels_resync_keys {
                        if batch_reset {
                            seen.clear();
                        }
                        for change in &batch.changes {
                            match change {
                                electric::Change::Upsert { key, .. } => {
                                    seen.insert(key.clone());
                                }
                                electric::Change::Delete { key } => {
                                    seen.remove(key);
                                }
                            }
                        }
                    }
                    self.store.apply(&id, batch);
                    if batch_reset {
                        self.channels_resyncing = true;
                    }
                    let encrypted_channels: Vec<(String, String)> = self
                        .store
                        .channels()
                        .into_iter()
                        .filter(|channel| channel.encrypted)
                        .map(|channel| (channel.id.clone(), channel.channel_name.clone()))
                        .collect();
                    let mut record_failed = false;
                    for (channel_id, channel_name) in encrypted_channels {
                        let plain_name = channel_name
                            .strip_prefix("edm:")
                            .map(|rest| format!("dm:{rest}"));
                        let was_unknown = !self.known_encrypted_channels.contains(&channel_id);
                        let has_pending =
                            self.is_uncertain_encrypt_dm(&channel_id, plain_name.as_deref());
                        if !was_unknown && !has_pending {
                            continue;
                        }
                        // 暗号化済みの記録を先に永続化し、書けたときだけ保留記録を外す。
                        let persisted = self.record_encrypted(&channel_id).is_ok();
                        if self.known_encrypted_channels.insert(channel_id.clone()) {
                            self.unrecorded_encrypted.insert(channel_id.clone());
                        }
                        if persisted {
                            if has_pending {
                                let names: Vec<&str> = plain_name.as_deref().into_iter().collect();
                                self.clear_encrypted_pending_dm(
                                    None,
                                    &[channel_id.as_str()],
                                    &names,
                                );
                            }
                        } else if has_pending {
                            record_failed = true;
                        }
                    }
                    if record_failed {
                        self.notify("暗号化の記録を保存できませんでした。送信は止めたままにします");
                    }
                    if batch_up_to_date {
                        if let Some(seen) = self.channels_resync_keys.take()
                            && self.store.retain_channel_keys(&seen)
                        {
                            destinations_changed = true;
                        }
                        if self.channels_resyncing {
                            // Electric は主 DB より遅れて古い平文行を返し得るため、平文行だけでは
                            // uncertain_encrypt_* を解除しない（暗号化行の到着または主 DB の応答でのみ解除する）。
                            self.channels_resyncing = false;
                        }
                    }
                } else {
                    if id == ShapeId::Notifications {
                        if batch.reset {
                            self.notice_sent.clear();
                            self.notice_since.clear();
                            self.notice_failed.clear();
                        }
                        for change in &batch.changes {
                            if let electric::Change::Delete { key } = change
                                && let Some(row) = self.store.notification_by_key(key)
                            {
                                self.notice_sent.remove(&row.id);
                                self.notice_since.remove(&row.id);
                                self.notice_failed.remove(&row.id);
                            }
                        }
                    }
                    self.store.apply(&id, batch);
                }
                if id == ShapeId::UserPinnedChannels && !self.pin_pending.is_empty() {
                    // 書き込みが成功した操作は、Shape に反映されたら Store の並びに任せる。
                    let store = &self.store;
                    self.pin_pending.retain(|channel_id, pending| {
                        !pending.settled || store.is_pinned(channel_id) != pending.pinned
                    });
                }
                if is_notification_settings {
                    // 未完了の PATCH がある間は Store が一致しても選択値を消さない。
                    // 連打で選んだ値が Store の古い値に戻ると、一致を理由に解除され、
                    // あとから反映された値を基準に次の値を送ってしまうため。
                    let store = &self.store;
                    let me_id = &self.me.id;
                    let in_flight = &self.notification_level_in_flight;
                    self.notification_level_selected
                        .retain(|channel_id, level| {
                            in_flight.contains_key(channel_id)
                                || store.notification_level(channel_id, me_id) != *level
                        });
                }
                if matches!(id, ShapeId::Messages(_)) {
                    self.decryptions.dirty = true;
                }
            }
            ShapeEvent::Failed(id, err) => {
                if id == ShapeId::Notifications {
                    self.store.apply(
                        &id,
                        Batch {
                            reset: true,
                            changes: vec![],
                            up_to_date: false,
                        },
                    );
                    self.notice_sent.clear();
                    self.notice_since.clear();
                }
                let mut notice = format!("同期を停止しました ({id:?}): {err}");
                if id == ShapeId::Channels {
                    self.channels_resyncing = false;
                    self.channels_resync_keys = None;
                }
                if let ShapeId::Messages(channel_id) = &id {
                    self.sync_waits
                        .insert(channel_id.clone(), SyncWait::Stopped);
                    // 権限を失ったかもしれないので、リンク先として覚えた内容も出さない。
                    self.links.reject(channel_id);
                    if self.abandon_pending_link(channel_id) {
                        notice.push_str("。リンク先を確認できないので、開き直してください");
                    }
                }
                self.notify(notice);
            }
        }
        if refresh_inbox {
            self.refresh_inbox();
        }
        if users_batch {
            self.resume_outside();
        }
        // 本同期の行がそろったら、リンク先として覚えた結果は古くなるので捨てる。
        if let Some(channel_id) = syncing
            && self.synced_channel(&channel_id)
        {
            self.links.forget(&channel_id);
        }
        let store = &self.store;
        self.locally_reopened_threads
            .retain(|root_id, reopened_at| {
                !store.channels().iter().any(|channel| {
                    store.message(&channel.id, root_id).is_some_and(|root| {
                        root.thread_archive_at.is_some_and(|at| at > *reopened_at)
                    })
                })
            });
        let changed_channel = changed_messages
            .as_ref()
            .map(|(channel_id, _)| channel_id.clone());
        if let Some((channel_id, ids)) = changed_messages {
            for id in ids {
                if let Some(root) = self.store.message(&channel_id, &id) {
                    let relevant = root.thread_archive_at.is_some()
                        || self.thread_states.contains_key(&id)
                        || self.threads().any(|thread| thread.id == id)
                        || self
                            .thread
                            .as_ref()
                            .is_some_and(|thread| thread.root_id == id);
                    if relevant {
                        let archived = root.thread_archive_at.is_some_and(|at| {
                            self.locally_reopened_threads
                                .get(&id)
                                .is_none_or(|reopened| at > *reopened)
                        });
                        let reopened = !archived
                            && self
                                .thread_states
                                .get(&id)
                                .is_some_and(|(was_archived, _)| *was_archived);
                        self.thread_states
                            .insert(id.clone(), (archived, Instant::now()));
                        if reopened {
                            self.ensure_active_thread(&id);
                        }
                    }
                }
            }
        }
        // 返信の同期で件数が変わった親は、一覧GETの成功を待たず補正する。
        if let (Some(before), Some(channel_id)) = (previous_reply_counts, changed_channel) {
            let after = self.store.reply_counts(&channel_id);
            for thread in self
                .active_threads
                .iter_mut()
                .chain(self.archived_threads.iter_mut())
            {
                if thread.channel_id == channel_id
                    && (completed_resync || before.get(&thread.id) != after.get(&thread.id))
                {
                    thread.reply_count = after.get(&thread.id).copied().unwrap_or(0) as u64;
                    self.thread_states
                        .entry(thread.id.clone())
                        .and_modify(|(_, updated)| *updated = Instant::now())
                        .or_insert((thread.thread_archive_at.is_some(), Instant::now()));
                }
            }
            // 最後の返信が消えた行は除外する。返信の到着待ちで0件の補完行は残す。
            self.active_threads.retain(|thread| {
                thread.channel_id != channel_id
                    || !before.contains_key(&thread.id)
                    || after.contains_key(&thread.id)
            });
        }
        if let Some(channel_id) = self.current.clone() {
            self.follow_pending_link(&channel_id);
        }
        self.restore_sidebar_selection(selected);
        if destinations_changed {
            self.refresh_forward_destinations();
        }
        // チャンネルの行が暗号化に変わったら、開いている補完と選んだ App を確かめ直す。
        self.refresh_command_state();
    }

    pub fn on_app_event(&mut self, event: AppEvent) {
        // 公開の案内は、それを出した処理の中の通知にだけ添える（前の処理や、後の端末の操作に添えない）。
        self.zone_notice = None;
        self.apply_app_event(event);
        self.zone_notice = None;
        // 暗号化の状態が変わったかもしれないので、開いている補完と選んだ App を確かめ直す。
        self.refresh_command_state();
    }

    fn apply_app_event(&mut self, event: AppEvent) {
        match event {
            AppEvent::KeywordResult(result) => self.finish_keywords(result),
            AppEvent::StatusSaved { seq, result } => self.finish_status(seq, result),
            AppEvent::HeartbeatDone {
                generation,
                sent,
                result,
            } => self.finish_heartbeat(generation, sent, result),
            AppEvent::HeartbeatSkipped { generation } => self.skip_heartbeat(generation),
            AppEvent::PresenceQueried { seq, result } => {
                self.own.presences.finish(Instant::now(), seq, result)
            }
            AppEvent::OwnProfileLoaded { generation, result } => {
                self.finish_own_profile(generation, result)
            }
            AppEvent::OwnSaved {
                seq,
                action,
                result,
            } => self.finish_own(seq, action, result),
            AppEvent::OutsideProfileLoaded { seq, result } => self.finish_outside(seq, result),
            AppEvent::TimeZoneSaved { detected, result } => self.finish_time_zone(detected, result),
            AppEvent::NoticesWritten(ids, ok) => {
                self.notice_busy = false;
                if !ok {
                    for id in ids {
                        self.notice_sent.remove(&id);
                        self.notice_failed.insert(id);
                    }
                    self.notify("通知の既読を保存できませんでした");
                }
            }
            AppEvent::Forwards(generation, items) => {
                self.forwards.apply(generation, items, Instant::now())
            }
            AppEvent::ForwardSent(request, ok) => {
                if let Mode::Forward(form) = &mut self.mode
                    && form.request_id == request
                {
                    form.sending = false;
                    if ok {
                        self.mode = Mode::Normal;
                        self.notify("メッセージを転送しました");
                    } else {
                        self.notify("転送できませんでした。もう一度お試しください");
                    }
                }
            }
            AppEvent::AccountProfiles(profiles) => {
                self.store.account_profiles = profiles;
            }
            AppEvent::Encryption(event) => self.encryption.on_event(event),
            AppEvent::Devices(event) => self.devices.on_event(event),
            AppEvent::AppCommands { generation, result } => {
                self.on_app_commands(generation, result)
            }
            AppEvent::CommandNotFound {
                channel_id,
                target,
                content,
            } => self.on_command_not_found(channel_id, target, content),
            AppEvent::MessageShortcuts { generation, result } => {
                self.on_message_shortcuts(generation, result)
            }
            AppEvent::Verification(event) => self.on_verification(event),
            AppEvent::Decrypted {
                channel_id,
                results,
                generation,
            } => {
                self.decryptions.in_flight = false;
                if let Some(generation) = generation {
                    self.decryptions.generations.insert(channel_id, generation);
                }
                for (message_id, row, decryption) in results {
                    self.decryptions.apply(&message_id, row, decryption);
                }
            }
            AppEvent::Recipients {
                channel_id,
                summary,
            } => {
                self.recipients.insert(channel_id, summary);
            }
            AppEvent::Linked(generation, event) => {
                let new_ciphertext = matches!(&event, LinkedEvent::Ciphertext { channel_id }
                    if !self.links.has_ciphertext(channel_id));
                self.links.apply(generation, event);
                if new_ciphertext {
                    self.refresh_forward_destinations();
                }
            }
            AppEvent::KnownEncryptedChannels { known, failed } => {
                self.known_encrypted_in_flight = false;
                self.known_encrypted_loaded = true;
                self.known_encrypted_channels.extend(known);
                self.unrecorded_encrypted.extend(failed);
                self.refresh_forward_destinations();
            }
            AppEvent::EditConflict {
                channel_id,
                message_id,
                current_revision,
                content,
                edit_base,
            } => {
                let applied = self
                    .store
                    .message(&channel_id, &message_id)
                    .and_then(|message| self.decryptions.editable(message))
                    .is_some_and(|(shown, revision)| {
                        revision == current_revision && shown.body == content
                    });
                if !applied {
                    self.notify(
                        "このメッセージはほかの場所で編集されました。読み込み直してから編集してください",
                    );
                    self.on_app_event(AppEvent::RestoreDraft {
                        channel_id,
                        target: Target::Edit(message_id),
                        content,
                        edit_base,
                        command: None,
                        reason: None,
                    });
                }
            }
            AppEvent::Created {
                seq,
                channel_id,
                channel_name,
                requested_encryption,
                encrypted,
                encrypt_dm_gen,
            } => {
                self.settle_encrypt_dm_success(
                    seq,
                    &channel_id,
                    &channel_name,
                    requested_encryption,
                    encrypted,
                    encrypt_dm_gen,
                );
                // 最後に選んだ作成の応答だけが開く（古い応答で送り先を変えない）。
                let open = seq == self.create_seq;
                self.finish_created(
                    channel_id,
                    &channel_name,
                    requested_encryption,
                    encrypted,
                    open,
                );
            }
            AppEvent::CreateDmFailed {
                seq,
                definite_rejection,
                message,
            } => {
                self.settle_encrypt_dm_failure(seq, definite_rejection, message);
            }
            AppEvent::DmEncryptionChecked {
                channel_id,
                plain_name,
                check_gen,
                result,
            } => {
                if self.checking_encrypt_dms.get(&channel_id) == Some(&check_gen) {
                    self.checking_encrypt_dms.remove(&channel_id);
                }
                let has_newer_in_flight = self.in_flight_encrypt_dms.values().any(|pending| {
                    pending.channel_id.as_deref() == Some(channel_id.as_str())
                        || pending.plain_name == plain_name
                });
                let current_gen = self.dm_encrypt_gen(&plain_name);
                match result {
                    Ok((returned_id, returned_name, encrypted)) => {
                        if encrypted {
                            let persisted = self.record_encrypted(&returned_id).is_ok()
                                && (channel_id == returned_id
                                    || self.record_encrypted(&channel_id).is_ok());
                            if self.known_encrypted_channels.insert(returned_id.clone()) {
                                self.unrecorded_encrypted.insert(returned_id.clone());
                            }
                            if channel_id != returned_id
                                && self.known_encrypted_channels.insert(channel_id.clone())
                            {
                                self.unrecorded_encrypted.insert(channel_id.clone());
                            }
                            if persisted {
                                if check_gen == current_gen && !has_newer_in_flight {
                                    self.clear_encrypted_pending_dm(
                                        None,
                                        &[channel_id.as_str(), returned_id.as_str()],
                                        &[plain_name.as_str()],
                                    );
                                }
                            } else {
                                self.notify(
                                    "暗号化の記録を保存できませんでした。送信は止めたままにします",
                                );
                            }
                            self.refresh_forward_destinations();
                        } else if returned_name.starts_with("edm:") {
                            // `edm:` 名なのに `encrypted: false` の格下げ応答では保留を解除せず警告する。
                            self.notify(e2ee_chat::DOWNGRADED);
                        } else if check_gen == current_gen && !has_newer_in_flight {
                            // 元の暗号化 POST がサーバー側でまだロック待ち・処理中の可能性があるため、
                            // 平文の GET 応答だけでは保留を解除しない（暗号化完了の確認でのみ解除する）。
                            self.notify(
                                "この DM はまだ暗号化を確認できていないため、平文送信を止めています。暗号化 DM をもう一度開き直してください",
                            );
                        }
                    }
                    Err(err) => {
                        self.notify(format!(
                            "暗号化状態の確認に失敗しました（{err}）。DM を開き直すと再確認します"
                        ));
                    }
                }
            }
            AppEvent::Threads {
                requested_at,
                threads,
                archived,
                append,
                next_cursor,
            } => {
                let scope = usize::from(archived);
                if self.threads_requested_at[scope].is_some_and(|last| requested_at < last) {
                    return;
                }
                // 別種別の新しい応答で確定した項目を、古い応答で移動しない。
                let threads: Vec<_> = threads
                    .into_iter()
                    .filter(|thread| {
                        !self
                            .thread_states
                            .get(&thread.id)
                            .is_some_and(|(_, last)| requested_at < *last)
                    })
                    .collect();
                let mut selected = self.sidebar_items().get(self.sidebar_index).cloned();
                if append
                    && matches!(selected, Some(SidebarItem::MoreThreads { archived: scope }) if scope == archived)
                    && let Some(first) = threads.first()
                {
                    selected = Some(SidebarItem::Thread {
                        channel_id: first.channel_id.clone(),
                        id: first.id.clone(),
                        pinned: false,
                    });
                }
                self.thread_has_additional_pages[scope] = append || threads.len() > 100;
                let incoming_ids: HashSet<_> =
                    threads.iter().map(|thread| thread.id.clone()).collect();
                for thread in &threads {
                    if thread.thread_archive_at.is_some() {
                        self.locally_reopened_threads.remove(&thread.id);
                    }
                    self.thread_states.insert(
                        thread.id.clone(),
                        (thread.thread_archive_at.is_some(), requested_at),
                    );
                }
                let (current, other) = if archived {
                    (&mut self.archived_threads, &mut self.active_threads)
                } else {
                    (&mut self.active_threads, &mut self.archived_threads)
                };
                other.retain(|entry| !incoming_ids.contains(&entry.id));
                if append {
                    current.retain(|entry| !incoming_ids.contains(&entry.id));
                } else {
                    current.retain(|entry| {
                        self.thread_states
                            .get(&entry.id)
                            .is_some_and(|(_, updated)| *updated > requested_at)
                    });
                }
                if append {
                    current.extend(threads);
                } else {
                    let mut refreshed = threads;
                    refreshed.append(current);
                    *current = refreshed;
                }
                // Shapeで確認した状態は、購読停止や一覧からの除外でも保持する。
                self.thread_cursors[scope] = next_cursor;
                self.thread_failed_append[scope] = None;
                self.threads_requested_at[scope] = Some(requested_at);
                self.restore_sidebar_selection(selected);
            }
            AppEvent::ThreadRequestFinished { archived } => {
                let scope = usize::from(archived);
                self.thread_in_flight[scope] = false;
                if let Some(append) = self.thread_pending[scope].take() {
                    self.fetch_thread_page(archived, append);
                }
            }
            AppEvent::ThreadsFailed {
                requested_at,
                archived,
                append,
                message,
            } => {
                let scope = usize::from(archived);
                if self.threads_requested_at[scope].is_some_and(|last| requested_at < last) {
                    return;
                }
                self.threads_requested_at[scope] = Some(requested_at);
                self.thread_failed_append[scope] = Some(append);
                self.notify(format!(
                    "スレッド一覧を取得できませんでした: {message}。一覧の再試行を選んでください"
                ));
            }
            AppEvent::SearchResults {
                generation,
                append,
                page,
            } => self.global_search.apply(generation, append, page),
            AppEvent::SearchFailed {
                generation,
                message,
            } => self.global_search.fail(generation, message),
            AppEvent::ThreadLeft(id) => {
                // 退出の応答を待つあいだにカーソルを動かしていても、同じ行に残す（行が消えて添字がずれるため）。
                let selected = self.selected_sidebar_item();
                self.active_threads.retain(|thread| thread.id != id);
                self.archived_threads.retain(|thread| thread.id != id);
                self.restore_sidebar_selection(selected);
                self.threads_requested_at = [Some(Instant::now()); 2];
                self.refresh_threads();
            }
            AppEvent::ThreadRedirected { from, to } => {
                // 一覧にない `from` の一時の行が消える（`to` が一覧にあれば、その行が代わりになる）と、
                // 添字がずれるので、カーソルは同じ行に残す。
                let selected = self.selected_sidebar_item();
                if let Some(thread) = self.thread.as_mut().filter(|t| t.root_id == from) {
                    thread.root_id = to.clone();
                    thread.selected = None;
                    thread.scroll = 0;
                    thread.inner_scroll = 0;
                }
                if self.target == Target::Reply(from) {
                    self.target = Target::Reply(to);
                }
                self.restore_sidebar_selection(selected);
            }
            AppEvent::ThreadsChanged { reopened } => {
                // 再Openしたスレッドの行が増えて添字がずれるので、カーソルは同じ行に残す。
                let selected = self.selected_sidebar_item();
                if let Some(id) = reopened {
                    self.locally_reopened_threads.insert(
                        id.clone(),
                        jiff::Timestamp::now()
                            .to_zoned(jiff::tz::TimeZone::UTC)
                            .datetime(),
                    );
                    self.thread_states
                        .insert(id.clone(), (false, Instant::now()));
                    self.ensure_active_thread(&id);
                }
                self.restore_sidebar_selection(selected);
                // 書き込み前の一覧で、確定済みの状態を上書きしない。
                self.threads_requested_at = [Some(Instant::now()); 2];
                self.refresh_threads();
            }
            AppEvent::EmojiCatalog { shortcodes, custom } => {
                if let Some(shortcodes) = shortcodes {
                    self.emoji_shortcodes = shortcodes;
                }
                if let Some(custom) = custom {
                    self.emoji_custom = custom;
                }
                crate::mfm::set_emoji_catalog(
                    self.emoji_shortcodes.clone(),
                    self.emoji_custom.clone(),
                );
            }
            AppEvent::NotificationLevelFinished {
                channel_id,
                level,
                op_id,
                succeeded,
            } => {
                // 未完了件数はすべての完了で減らす。最新でない操作の完了でも数を合わせないと、
                // 最後の PATCH が終わっても Shape を正本に戻せなくなる。
                if let Some(count) = self.notification_level_in_flight.get_mut(&channel_id) {
                    if *count <= 1 {
                        self.notification_level_in_flight.remove(&channel_id);
                    } else {
                        *count -= 1;
                    }
                }
                // 値だけで照合すると、同じ値を連続で送ったときに古い操作の完了が
                // 最新の操作の保留や選択値を消してしまう。ID が最新のときだけ状態を戻す。
                let is_latest =
                    self.notification_level_latest_op.get(&channel_id).copied() == Some(op_id);
                if is_latest && self.notification_level_pending.get(&channel_id) == Some(&level) {
                    self.notification_level_pending.remove(&channel_id);
                }
                if succeeded {
                    // 成功した値だけがサーバーに保存された。Shape が遅れていても失敗時の戻り先はこれ。
                    self.notification_level_confirmed
                        .insert(channel_id.clone(), level);
                } else if is_latest
                    && self.notification_level_selected.get(&channel_id) == Some(&level)
                {
                    // 失敗した値のあとに別の操作がなければ、最後に確定した値へ戻す。
                    // 途中の未保存の値を戻すと、連続失敗のあと実際の設定からずれてしまう。
                    let confirmed = self
                        .notification_level_confirmed
                        .get(&channel_id)
                        .copied()
                        .unwrap_or_else(|| self.store.notification_level(&channel_id, &self.me.id));
                    self.notification_level_selected
                        .insert(channel_id.clone(), confirmed);
                }
                // すべての PATCH が終わったら、Store と一致する選択値を解除する。
                // Shape が先に届いて解除できなかった場合でもここで正本に戻せる。
                if !self.notification_level_in_flight.contains_key(&channel_id)
                    && self.notification_level_selected.get(&channel_id)
                        == Some(&self.store.notification_level(&channel_id, &self.me.id))
                {
                    self.notification_level_selected.remove(&channel_id);
                }
            }
            AppEvent::Notice(message) => self.notify(message),
            AppEvent::SelfDmCreated {
                seq,
                channel_id,
                channel_name,
                requested_encryption,
                encrypted,
                encrypt_dm_gen,
            } => {
                self.settle_encrypt_dm_success(
                    seq,
                    &channel_id,
                    &channel_name,
                    requested_encryption,
                    encrypted,
                    encrypt_dm_gen,
                );
                // 選び直し（平文→暗号化など）や、待つ間に別のチャンネルを開いたあとの古い応答では開かない。
                let open = seq == self.create_seq && self.self_dm_pending;
                self.finish_created(
                    channel_id,
                    &channel_name,
                    requested_encryption,
                    encrypted,
                    open,
                );
            }
            AppEvent::SelfDmFailed {
                seq,
                definite_rejection,
                message,
            } => {
                // 失敗しても、別のチャンネルを開くか再試行に成功するまでは、直前のチャンネルへ書かせない。
                self.settle_encrypt_dm_failure(seq, definite_rejection, message);
            }
            AppEvent::RestoreDraft {
                channel_id,
                target,
                content,
                edit_base,
                command,
                reason,
            } => {
                // 入力欄に書きかけの本文があるか別のチャンネルにいるときは、上書きせずに取っておく。
                if self.current.as_deref() == Some(channel_id.as_str()) && self.composer.is_empty()
                {
                    self.replace_composer(composer_with(&content));
                    self.set_edit_base(&target, edit_base);
                    self.target = target;
                    self.command_choice = command;
                    // 戻した本文から補完を出し直す（409 の案内どおり、すぐに App を選べるように）。
                    self.sync_command_menu();
                    if let Some(reason) = reason {
                        self.notify(format!("{reason}（下書きを入力欄に戻しました）"));
                    }
                } else {
                    self.failed_drafts.push(FailedDraft {
                        channel_id,
                        target,
                        content,
                        edit_base,
                        command,
                    });
                    let saved = format!(
                        "送れなかった本文を保存しました ({}件)。R で入力欄に戻せます",
                        self.failed_drafts.len()
                    );
                    self.notify(match reason {
                        Some(reason) => format!("{reason}。{saved}"),
                        None => saved,
                    });
                }
            }
            AppEvent::ReadStatesPollFinished => self.read_poll.finish(Instant::now(), true),
            AppEvent::EmojiPollFinished => self.emoji_poll.finish(Instant::now(), true),
            AppEvent::EmojiCatalogChecked {
                etag,
                custom_ok,
                ok,
            } => {
                self.emoji_catalog_running = false;
                if custom_ok {
                    self.emoji_etag = etag.or(self.emoji_etag.take());
                    // 標準辞書が失敗した確認は「確認済み」にしない（再起動後すぐ取り直す）。
                    if ok {
                        self.emoji_checked_at = jiff::Timestamp::now().as_second();
                    }
                    self.save_emoji_catalog();
                }
                self.emoji_catalog_next = Some(
                    Instant::now()
                        + if ok {
                            EMOJI_CATALOG_INTERVAL
                        } else {
                            Duration::from_secs(60)
                        },
                );
            }
            AppEvent::PinsVersion(version) => self.pin_version = version,
            AppEvent::PinFinished {
                channel_id,
                op,
                succeeded,
            } => {
                if let Some(pending) = self.pin_pending.get_mut(&channel_id)
                    && pending.op == op
                {
                    // 失敗したら重ねた表示を外して元に戻す。成功しても Shape が届くまでは重ねたままにし、
                    // 応答と Shape の間で行が一瞬消えないようにする。
                    if !succeeded || self.store.is_pinned(&channel_id) == pending.pinned {
                        self.pin_pending.remove(&channel_id);
                    } else {
                        pending.settled = true;
                    }
                }
            }
            AppEvent::TypingPollFinished => self.typing_poll.finish(
                Instant::now(),
                self.typing.values().any(|users| !users.is_empty()) || self.typing_sent.is_some(),
            ),
            AppEvent::ReadStates(states) => {
                self.unread = states
                    .into_iter()
                    .filter(|state| state.has_unread)
                    .map(|state| state.channel_id)
                    .collect();
                // 開いているチャンネルは既読を送り直す。
                if let Some(channel_id) = &self.current
                    && self.unread.contains(channel_id)
                {
                    self.marked_read.remove(channel_id);
                }
                self.mark_current_read();
            }
            AppEvent::UpdateAvailable(version) => self.update_available = Some(version),
            AppEvent::Typing {
                channel_id,
                parent_id,
                users,
            } => {
                if self.terminal_active && self.current.as_deref() == Some(channel_id.as_str()) {
                    self.typing.insert(parent_id, users);
                }
            }
        }
    }

    /// 端末の管理のタスクと OIDC の設定を、暗号化の画面につなぐ（#360）。
    pub fn attach_encryption(&mut self, context: super::encryption::E2eeContext) {
        // 暗号ストアを開く前から、記録した暗号化チャンネルを暗号化として扱う（開くまでの平文の送信を止める）。
        // 記録を読めなかったときは、暗号ストアから読めるまで平文で送らない（記録がないものとして送ると、
        // 暗号化チャンネルの格下げを見逃すため）。
        self.crypto_root = context.crypto_root.clone();
        if let Some(root) = &context.crypto_root {
            match crate::e2ee::store::read_encrypted_channels(root, &self.me.id) {
                Ok(ids) => self.known_encrypted_channels.extend(ids),
                Err(_) => self.known_encrypted_unreadable = true,
            }
            match crate::e2ee::store::read_pending_encrypt_dms(root, &self.me.id) {
                Ok(snapshot) => {
                    self.uncertain_encrypt_entries.extend(snapshot.entries);
                    self.uncertain_encrypt_channels
                        .extend(snapshot.legacy_channel_ids);
                    self.uncertain_encrypt_dm_names
                        .extend(snapshot.legacy_dm_names);
                }
                Err(_) => self.pending_encrypt_unreadable = true,
            }
        }
        let mut context = context;
        if let Some(events) = context.events.take() {
            self.devices.attach(
                context.oidc.clone(),
                context.stores.clone(),
                Some(events.device_limit),
            );
            // 端末の管理のタスクが受け取った検証のメッセージを、検証の処理に渡す。
            if let Some(sas) = self.devices.sas.clone() {
                let mut verifications = events.verifications;
                tokio::spawn(async move {
                    while let Some(messages) = verifications.recv().await {
                        sas.handle_messages(messages);
                    }
                });
            }
        } else {
            self.devices
                .attach(context.oidc.clone(), context.stores.clone(), None);
        }
        self.encryption.attach(context);
    }

    /// 他のユーザーの検証の知らせ。届いた要求は前面に出す。入力の途中などでは、キー操作を奪わないよう、
    /// ステータス行で知らせて `D` で開いてもらう。
    fn on_verification(&mut self, event: crate::e2ee::verification::VerificationEvent) {
        let fresh = self.devices.on_verification(event);
        if fresh && !matches!(self.mode, Mode::Normal | Mode::Devices) {
            self.devices.sas_open = None;
            self.notify("検証の要求が届いています（D で開く）");
        }
    }

    /// 暗号化チャンネル（削除されていないもの）を共有する相手（Web の `useEncryptedPeers`）。
    pub fn encrypted_peers(&self) -> Vec<String> {
        let me = self.me.id.as_str();
        let mut peers: Vec<String> = self
            .store
            .channels()
            .into_iter()
            .filter(|channel| channel.encrypted && self.store.is_member(&channel.id, me))
            .flat_map(|channel| self.store.channel_members(&channel.id))
            .map(|user| user.id.clone())
            .filter(|id| id != me)
            .collect();
        peers.sort();
        peers.dedup();
        peers
    }

    pub fn on_tick(&mut self) {
        // 公開の案内は、それを出した処理の中の通知にだけ添える。
        self.zone_notice = None;
        if self.omikuji_initialized {
            self.refresh_omikuji(jiff::Zoned::now().date());
        }
        self.encryption.on_tick(self.mode == Mode::Encryption);
        if self
            .verification_tick
            .is_none_or(|at| at.elapsed() >= crate::e2ee::verification::TICK_INTERVAL)
        {
            self.verification_tick = Some(Instant::now());
            self.devices.on_tick();
        }
        self.sync_known_encrypted();
        self.request_decryptions();
        self.sync_links();
        if self.terminal_active {
            for archived in [false, true] {
                let scope = usize::from(archived);
                if !self.thread_in_flight[scope]
                    && let Some(append) = self.thread_pending[scope].take()
                {
                    self.fetch_thread_page(archived, append);
                }
            }
        }
        if self.terminal_active && !self.thread_in_flight[0] && self.ticks.is_multiple_of(120) {
            self.refresh_threads();
        }
        if self.terminal_active && self.emoji_poll.start(Instant::now()) {
            let api = self.api.clone();
            let tx = self.app_tx.clone();
            tokio::spawn(async move {
                let profiles = api.account_profiles().await.unwrap_or_default();
                let _ = tx.send(AppEvent::AccountProfiles(profiles));
                let _ = tx.send(AppEvent::EmojiPollFinished);
            });
        }
        self.poll_emoji_catalog(false);
        if self
            .notice
            .as_ref()
            .is_some_and(|(_, at)| at.elapsed() > NOTICE_TTL)
        {
            self.notice = None;
        }
        self.refresh_read_states();
        self.poll_typing();
        if self
            .last_keystroke
            .is_some_and(|at| at.elapsed() > TYPING_IDLE)
        {
            self.stop_typing();
        }
        self.mark_current_read();
        self.poll_presence();
        self.ticks += 1;
    }

    fn refresh_read_states(&mut self) {
        if !self.terminal_active || !self.read_poll.start(Instant::now()) {
            return;
        }
        let api = self.api.clone();
        let tx = self.app_tx.clone();
        tokio::spawn(async move {
            // 一時的な失敗は次の取得で回復するので、通知しない。
            if let Ok(states) = api.read_states().await {
                let _ = tx.send(AppEvent::ReadStates(states));
            }
            let _ = tx.send(AppEvent::ReadStatesPollFinished);
        });
    }

    fn refresh_threads(&mut self) {
        self.fetch_thread_page(false, false);
    }

    fn fetch_thread_page(&mut self, archived: bool, append: bool) {
        let scope = usize::from(archived);
        if self.thread_in_flight[scope] || !self.terminal_active {
            // A refresh supersedes an append; repeat notifications collapse to one request.
            self.thread_pending[scope] =
                Some(self.thread_pending[scope].unwrap_or(append) && append);
            return;
        }
        self.thread_in_flight[scope] = true;
        let api = self.api.clone();
        let tx = self.app_tx.clone();
        let cursor = if append {
            self.thread_cursors[usize::from(archived)].clone()
        } else {
            None
        };
        let rebuild = !append && self.thread_has_additional_pages[usize::from(archived)];
        let through = if rebuild {
            self.thread_cursors[usize::from(archived)].clone()
        } else {
            None
        };
        let requested_at = Instant::now();
        tokio::spawn(async move {
            let result = async {
                let mut page = api
                    .thread_page(archived, cursor.as_deref(), through.as_deref())
                    .await?;
                let mut items = page.items;
                let mut seen_cursors = HashSet::new();
                while let Some(next) = if rebuild {
                    page.next_cursor.take()
                } else {
                    None
                } {
                    anyhow::ensure!(seen_cursors.insert(next.clone()), "Repeated thread cursor");
                    page = api
                        .thread_page(archived, Some(&next), through.as_deref())
                        .await?;
                    items.extend(page.items);
                }
                Ok::<_, anyhow::Error>((items, if rebuild { through } else { page.next_cursor }))
            }
            .await;
            match result {
                Ok((threads, next_cursor)) => {
                    let _ = tx.send(AppEvent::Threads {
                        requested_at,
                        threads,
                        archived,
                        append,
                        next_cursor,
                    });
                }
                Err(error) => {
                    let _ = tx.send(AppEvent::ThreadsFailed {
                        requested_at,
                        archived,
                        append,
                        message: error.to_string(),
                    });
                }
            }
            let _ = tx.send(AppEvent::ThreadRequestFinished { archived });
        });
    }

    /// 再開成功・購読で確認した再開を、一覧の再取得を待たず反映する。
    fn ensure_active_thread(&mut self, id: &str) {
        // Reopening alone is not joining. Only the participant-filtered API
        // may add a persistent entry; the viewed Open thread has its own row.
        if let Some(thread) = self
            .active_threads
            .iter_mut()
            .find(|thread| thread.id == id)
        {
            thread.thread_archive_at = None;
        }
    }

    pub fn threads(&self) -> impl Iterator<Item = &ThreadSummary> {
        self.active_threads
            .iter()
            .chain(self.archived_threads.iter())
    }

    pub fn thread_is_archived(&self, channel_id: &str, root_id: &str) -> bool {
        if let Some(reopened_at) = self.locally_reopened_threads.get(root_id) {
            return self
                .store
                .message(channel_id, root_id)
                .and_then(|root| root.thread_archive_at)
                .is_some_and(|archived_at| archived_at > *reopened_at);
        }
        if let Some((archived, _)) = self.thread_states.get(root_id) {
            return *archived;
        }
        self.threads()
            .any(|thread| thread.id == root_id && thread.thread_archive_at.is_some())
            || self
                .store
                .message(channel_id, root_id)
                .is_some_and(|root| root.thread_archive_at.is_some())
    }

    /// 一覧外の一時表示にも、描画と検索で同じ本文を使う。
    pub fn thread_content(&self, channel_id: &str, id: &str) -> Option<&str> {
        // 暗号化したスレッドの親は、復号できた本文を出す（一覧の本文はサーバーにないので空）。
        if let Some(root) = self.store.message(channel_id, id)
            && root.ciphertext.is_some()
        {
            return Some(match self.decryptions.shown(root, true) {
                Shown::Decrypted { message, .. } => message.body.as_str(),
                _ => ENCRYPTED_PLACEHOLDER,
            });
        }
        if self.known_encrypted_channels.contains(channel_id)
            && self
                .threads()
                .any(|thread| thread.id == id && thread.content.is_empty())
        {
            return Some(ENCRYPTED_PLACEHOLDER);
        }
        self.threads()
            .find(|thread| thread.id == id && thread.channel_id == channel_id)
            .map(|thread| thread.content.as_str())
            .or_else(|| {
                self.store
                    .message(channel_id, id)
                    .map(|root| root.content.as_str())
            })
    }

    fn can_change_message(&mut self, message_id: &str) -> bool {
        let Some(channel_id) = self.current.as_deref() else {
            return false;
        };
        let root_id = self
            .store
            .message(channel_id, message_id)
            .and_then(|message| message.parent_id.as_deref())
            .unwrap_or(message_id);
        let archived = self.thread_is_archived(channel_id, root_id)
            || (self.focus == Focus::Thread
                && self
                    .thread
                    .as_ref()
                    .is_some_and(|thread| self.thread_is_archived(channel_id, &thread.root_id)));
        if archived {
            self.notify("アーカイブ済みスレッドの変更は再開後に行ってください");
        }
        !archived
    }

    /// チャンネルの下に出すスレッドの行。通常の一覧とピン留めで、同じスレッドを同じ並びで出す。
    /// 参加していないチャンネルは、閲覧中の1件だけを出す。
    fn thread_rows(&self, channel_id: &str, pinned: bool) -> Vec<SidebarItem> {
        let joined = self
            .store
            .channel(channel_id)
            .is_some_and(|channel| !channel.is_dm)
            && self.store.is_member(channel_id, &self.me.id);
        let row = |id: &str| SidebarItem::Thread {
            channel_id: channel_id.to_owned(),
            id: id.to_owned(),
            pinned,
        };
        let mut rows: Vec<SidebarItem> = self
            .threads()
            .filter(|thread| {
                joined
                    && thread.channel_id == channel_id
                    && !self.thread_is_archived(channel_id, &thread.id)
            })
            .map(|thread| row(&thread.id))
            .collect();
        if self.current.as_deref() == Some(channel_id)
            && let Some(thread) = &self.thread
        {
            let selected = row(&thread.root_id);
            if !rows.contains(&selected)
                && self.store.message(channel_id, &thread.root_id).is_some()
                && !self.thread_is_archived(channel_id, &thread.root_id)
                && !self.store.replies(channel_id, &thread.root_id).is_empty()
            {
                rows.push(selected);
            }
        }
        rows
    }

    /// 自分自身との DM（平文・暗号化を問わず）をまだ持っていないとき、サイドバーに作成用の行を出すか。
    /// 一覧の同期が終わってから出す（作成済みなのに、同期前に重複して見えないように）。
    fn needs_self_dm_row(&self) -> bool {
        let me = self.me.id.as_str();
        let plain = format!("dm:{me}:{me}");
        let encrypted = format!("edm:{me}:{me}");
        self.store.is_synced(&ShapeId::Channels)
            && self.store.is_synced(&ShapeId::ChannelUsers)
            && !self.store.channels().iter().any(|channel| {
                channel.is_dm
                    && (channel.channel_name == plain || channel.channel_name == encrypted)
                    && self.store.is_member(&channel.id, me)
            })
    }

    pub fn sidebar_items(&self) -> Vec<SidebarItem> {
        let mut items = Vec::new();
        // ピン留めは先頭に出す。アーカイブ中は通常の一覧だけに残す（アンアーカイブで戻る）。
        // 通常のチャンネルには、通常の一覧と同じスレッドを下に出す（DM には出さない）。
        for pin in self.shown_pinned_ids() {
            let visible = self.store.channel(&pin).is_some_and(|channel| {
                channel.deleted_at.is_none() && channel.archive_at.is_none()
            });
            if visible {
                items.push(SidebarItem::Pinned(pin.clone()));
                let is_dm = self
                    .store
                    .channel(&pin)
                    .is_some_and(|channel| channel.is_dm);
                if !is_dm {
                    items.extend(self.thread_rows(&pin, true));
                }
            }
        }
        for channel in self.store.channels() {
            items.push(SidebarItem::Channel(channel.id.clone()));
            items.extend(self.thread_rows(&channel.id, false));
        }
        if self.needs_self_dm_row() {
            items.push(SidebarItem::SelfDm);
        }
        for archived in [false, true] {
            if !archived
                && (self.thread_cursors[usize::from(archived)].is_some()
                    || self.thread_failed_append[usize::from(archived)].is_some())
            {
                items.push(SidebarItem::MoreThreads { archived });
            }
        }
        items
    }

    /// カーソルがある行。一時のスレッドの行が増減する操作の前に控えて、あとで `restore_sidebar_selection` に渡す。
    fn selected_sidebar_item(&self) -> Option<SidebarItem> {
        self.sidebar_items().get(self.sidebar_index).cloned()
    }

    fn restore_sidebar_selection(&mut self, selected: Option<SidebarItem>) {
        let items = self.sidebar_items();
        self.sidebar_index = selected
            .and_then(|selected| items.iter().position(|item| *item == selected))
            .unwrap_or_else(|| self.sidebar_index.min(items.len().saturating_sub(1)));
    }

    fn reopen_thread(&mut self) {
        let id = match self.focus {
            Focus::Sidebar => match self.sidebar_items().get(self.sidebar_index) {
                Some(SidebarItem::Thread { id, .. }) => Some(id.clone()),
                _ => None,
            },
            Focus::Thread => self.thread.as_ref().map(|thread| thread.root_id.clone()),
            _ => None,
        };
        let Some(id) = id else { return };
        if self.wait_for_link(&id) {
            return;
        }
        let api = self.api.clone();
        let tx = self.app_tx.clone();
        self.spawn_api("スレッドの再開", async move {
            api.unarchive_thread(&id).await?;
            // POST の成否だけを再開結果とし、一覧取得は画面側で再試行する。
            let _ = tx.send(AppEvent::ThreadsChanged { reopened: Some(id) });
            Ok(())
        });
    }

    pub fn notice_deadline(&self) -> Option<Instant> {
        if self.notice_busy {
            return None;
        }
        self.notice_since
            .values()
            .min()
            .map(|time| *time + Duration::from_millis(400))
    }

    pub fn read_visible_notifications(&mut self, now: Instant) {
        let active = self.terminal_active
            && matches!(self.mode, Mode::Normal | Mode::Insert)
            && !self.devices.has_open_verification()
            && !(self.mode == Mode::Insert
                && self
                    .command_menu
                    .as_ref()
                    .is_some_and(|menu| !menu.dismissed))
            && self.inbox_ready()
            && self.current.as_ref().is_some_and(|c| {
                self.store.is_synced(&ShapeId::Messages(c.clone()))
                    && self.can_read_channel_notice(c)
            });
        if !active {
            self.notice_failed.clear();
            self.notice_since.clear();
            return;
        }
        // A failed write may retry on the next exposure, never on every redraw.
        self.notice_failed.retain(|id| {
            self.store.notification(id).is_some_and(|row| {
                Some(&row.channel_id) == self.current.as_ref()
                    && row
                        .message_id
                        .as_ref()
                        .is_some_and(|m| self.visible_bodies.contains(m))
            })
        });
        let mut visible = HashMap::new();
        let mut ready = Vec::new();
        let Some(channel) = self.current.as_ref() else {
            return;
        };
        for row in self
            .visible_bodies
            .iter()
            .flat_map(|message| self.store.unread_for_message(channel, message))
        {
            let id = &row.id;
            if row.user_id != self.me.id
                || row.notification_type == "missed_call"
                || row.notification_type.starts_with("follow_")
                || self.notice_sent.contains(id)
                || self.notice_failed.contains(id)
            {
                continue;
            }
            let since = self.notice_since.get(id).copied().unwrap_or(now);
            if !self.notice_busy && now.duration_since(since) >= Duration::from_millis(400) {
                ready.push(id.clone());
            } else {
                visible.insert(id.clone(), since);
            }
        }
        self.notice_since = visible;
        if !ready.is_empty() {
            self.notice_busy = true;
            self.notice_sent.extend(ready.iter().cloned());
            let api = self.api.clone();
            let tx = self.app_tx.clone();
            tokio::spawn(async move {
                let ok = api.read_notifications(&ready).await.is_ok();
                let _ = tx.send(AppEvent::NoticesWritten(ready, ok));
            });
        }
    }

    /// 開いているチャンネルの最新のルートメッセージまで既読にする。参加していないチャンネルは
    /// backend が既読を持たないので送らない。
    fn mark_current_read(&mut self) {
        let Some(channel_id) = self.current.clone() else {
            return;
        };
        if !self.terminal_active
            || !self.store.is_synced(&ShapeId::Messages(channel_id.clone()))
            || !self.store.is_member(&channel_id, &self.me.id)
        {
            return;
        }
        let Some(latest) = self.store.latest_root(&channel_id).map(|m| m.id.clone()) else {
            return;
        };
        // 古いメッセージを読み返している間は、画面に出ていない新着を既読にしない。
        // backend は既読位置を戻さないので、表示してから送る。
        if self.newest_shown.as_ref() != Some(&(channel_id.clone(), latest.clone())) {
            return;
        }
        self.unread.remove(&channel_id);
        if self.marked_read.get(&channel_id) == Some(&latest) {
            return;
        }
        self.marked_read.insert(channel_id.clone(), latest.clone());
        let api = self.api.clone();
        tokio::spawn(async move {
            let _ = api.mark_read(&channel_id, &latest).await;
        });
    }

    /// タイムラインと、開いているスレッドの入力中ユーザーを取得する。
    fn poll_typing(&mut self) {
        if !self.terminal_active {
            return;
        }
        let Some(channel_id) = self.current.clone() else {
            return;
        };
        if !self.store.is_member(&channel_id, &self.me.id) {
            return;
        }
        if self
            .store
            .channel(&channel_id)
            .is_some_and(|channel| channel.archive_at.is_some() || channel.deleted_at.is_some())
        {
            self.typing.clear();
            return;
        }
        let mut scopes = vec![None];
        if let Some(thread) = &self.thread {
            scopes.push(Some(thread.root_id.clone()));
        }
        if !self.typing_poll.start(Instant::now()) {
            return;
        }
        let api = self.api.clone();
        let tx = self.app_tx.clone();
        tokio::spawn(async move {
            for parent_id in scopes {
                if let Ok(users) = api.typing(&channel_id, parent_id.as_deref()).await {
                    let _ = tx.send(AppEvent::Typing {
                        channel_id: channel_id.clone(),
                        parent_id,
                        users,
                    });
                }
            }
            let _ = tx.send(AppEvent::TypingPollFinished);
        });
    }

    /// 文字を入力したときに呼ぶ。送り先が変わったら、前の送り先の入力中を取り消す。
    fn touch_typing(&mut self) {
        let (Some(channel_id), parent_id) = (
            self.current.clone(),
            match &self.target {
                Target::Channel => None,
                Target::Reply(root_id) => Some(root_id.clone()),
                Target::Edit(_) => return,
            },
        ) else {
            return;
        };
        self.last_keystroke = Some(Instant::now());
        if let Some((sent_channel, sent_parent, at)) = &self.typing_sent {
            let same = *sent_channel == channel_id && *sent_parent == parent_id;
            if same && at.elapsed() < TYPING_SEND_INTERVAL {
                return;
            }
            if !same {
                self.stop_typing();
                self.last_keystroke = Some(Instant::now());
            }
        }
        if self.typing_sent.is_none() {
            self.typing_poll.wake();
        }
        self.send_typing(&channel_id, parent_id.clone(), true);
        self.typing_sent = Some((channel_id, parent_id, Instant::now()));
    }

    fn stop_typing(&mut self) {
        self.last_keystroke = None;
        if let Some((channel_id, parent_id, _)) = self.typing_sent.take() {
            self.send_typing(&channel_id, parent_id, false);
        }
    }

    fn send_typing(&self, channel_id: &str, parent_id: Option<String>, active: bool) {
        let api = self.api.clone();
        let channel_id = channel_id.to_string();
        let session = self.typing_session.clone();
        tokio::spawn(async move {
            let _ = api
                .set_typing(&channel_id, parent_id.as_deref(), &session, active)
                .await;
        });
    }

    /// 前回の一覧・ETag・確認時刻を端末から復元する。期限内なら起動直後の取得を省く。
    pub fn restore_emoji_catalog(&mut self, path: std::path::PathBuf) {
        if let Some(saved) = super::emoji_cache::load(&path, &self.api_base_url, &self.me.id) {
            self.emoji_custom = super::emoji_cache::custom_set(&saved);
            self.emoji_shortcodes = saved.shortcodes;
            self.emoji_etag = saved.etag;
            self.emoji_checked_at = saved.checked_at;
            crate::mfm::set_emoji_catalog(self.emoji_shortcodes.clone(), self.emoji_custom.clone());
            let elapsed = (jiff::Timestamp::now().as_second() - saved.checked_at).max(0) as u64;
            if let Some(remaining) =
                EMOJI_CATALOG_INTERVAL.checked_sub(Duration::from_secs(elapsed))
                && !remaining.is_zero()
            {
                self.emoji_catalog_next = Some(Instant::now() + remaining);
            }
        }
        self.emoji_cache = Some(path);
    }

    fn save_emoji_catalog(&self) {
        if let Some(path) = &self.emoji_cache {
            super::emoji_cache::save(
                path,
                &super::emoji_cache::Snapshot {
                    server: self.api_base_url.clone(),
                    user: self.me.id.clone(),
                    etag: self.emoji_etag.clone(),
                    checked_at: self.emoji_checked_at,
                    custom: self.emoji_custom.iter().cloned().collect(),
                    shortcodes: self.emoji_shortcodes.clone(),
                },
            );
        }
    }

    /// カスタム絵文字の一覧を、ETag で再検証する。`force` は手動の同期（Y）で、共有カタログの
    /// 再検証も依頼し、期限を待たない。進行中の取得には重ねない。
    fn poll_emoji_catalog(&mut self, force: bool) {
        let due = self
            .emoji_catalog_next
            .is_none_or(|next| Instant::now() >= next);
        if self.emoji_catalog_running || !(force || (self.terminal_active && due)) {
            return;
        }
        self.emoji_catalog_running = true;
        let api = self.api.clone();
        let tx = self.app_tx.clone();
        let etag = self.emoji_etag.clone();
        tokio::spawn(async move {
            if force && api.sync_emojis().await.is_err() {
                let _ = tx.send(AppEvent::EmojiCatalogChecked {
                    etag: None,
                    custom_ok: false,
                    ok: false,
                });
                return;
            }
            // カスタム一覧のETagが同じでも、標準辞書は独立して取り直す（失敗は1分後に再試行）。
            let custom = api.emoji_names_if_changed(etag.as_deref()).await;
            let shortcodes = api.emoji_shortcodes().await;
            let custom_ok = custom.is_ok();
            let ok = custom_ok && shortcodes.is_ok();
            let (names, etag) = match custom {
                Ok(Some((names, etag))) => (Some(names), etag),
                _ => (None, None),
            };
            let _ = tx.send(AppEvent::EmojiCatalog {
                shortcodes: shortcodes.ok(),
                custom: names,
            });
            let _ = tx.send(AppEvent::EmojiCatalogChecked {
                etag,
                custom_ok,
                ok,
            });
        });
    }

    pub fn on_terminal_event(&mut self, event: Event) {
        // 公開の案内は、それを出した処理の中の通知にだけ添える。
        self.zone_notice = None;
        if matches!(event, Event::FocusLost | Event::FocusGained) {
            self.notice_since.clear();
            self.terminal_active = matches!(event, Event::FocusGained);
            if self.terminal_active {
                if self.mode == Mode::Keywords {
                    self.request_keywords(None);
                }
                self.refresh_threads();
                self.read_poll.wake();
                self.emoji_poll.wake();
                self.typing_poll.wake();
                self.wake_presence();
            } else {
                self.own.presences.pause();
                self.forwards.clear();
                self.stop_typing();
                self.typing.clear();
            }
            return;
        }
        // 本人の操作として在席を更新する（内容は送らない）。
        match &event {
            Event::Key(key) if key.kind == KeyEventKind::Press => self.record_input(),
            Event::Paste(_) | Event::Mouse(_) => self.record_input(),
            _ => {}
        }
        let key = match event {
            Event::Key(key) => key,
            Event::Paste(text) => return self.on_paste(&text),
            _ => return,
        };
        if key.kind != KeyEventKind::Press {
            return;
        }
        if key.modifiers.contains(KeyModifiers::CONTROL) && key.code == KeyCode::Char('c') {
            self.should_quit = true;
            return;
        }
        // 前面に出した他のユーザーの検証は、ほかの画面より先にキーを受け取る。
        if matches!(self.mode, Mode::Normal | Mode::Devices) && self.devices.has_open_verification()
        {
            self.devices.on_verification_key(key);
            return;
        }
        match self.mode.clone() {
            Mode::Normal => self.on_normal_key(key),
            Mode::Inbox { index } => self.on_inbox_key(key, index),
            Mode::Keywords => self.on_keyword_key(key),
            Mode::StatusEditor => self.on_status_key(key),
            Mode::UserDetail { user_id } => self.on_user_detail_key(key, user_id),
            Mode::OwnMenu => self.on_own_menu_key(key),
            Mode::Forward(form) => self.on_forward_key(key, form),
            Mode::Links { targets, index } => self.on_links_key(key, targets, index),
            Mode::Shortcuts(picker) => self.on_shortcuts_key(key, picker),
            Mode::ConfirmCommandPost(confirm) => self.on_command_post_key(key, confirm),
            Mode::Insert => self.on_insert_key(key),
            Mode::ConfirmDelete { message_id } => {
                if matches!(key.code, KeyCode::Char('y' | 'Y'))
                    && self.can_change_message(&message_id)
                {
                    // スレッドの親を消したら、スレッドも閉じる。
                    if self
                        .thread
                        .as_ref()
                        .is_some_and(|thread| thread.root_id == message_id)
                    {
                        self.close_thread();
                    }
                    let api = self.api.clone();
                    let tx = self.app_tx.clone();
                    self.spawn_api("削除", async move {
                        api.delete_message(&message_id).await?;
                        let _ = tx.send(AppEvent::ThreadsChanged { reopened: None });
                        Ok(())
                    });
                }
                self.mode = Mode::Normal;
            }
            Mode::Search(query) => self.on_search_key(key, query),
            Mode::GlobalSearch => self.on_global_search_key(key),
            Mode::React { message_id, input } => self.on_react_key(key, message_id, input),
            Mode::Omikuji => {
                if matches!(
                    key.code,
                    KeyCode::Enter | KeyCode::Esc | KeyCode::Char('q') | KeyCode::Char('O')
                ) {
                    self.mode = Mode::Normal;
                }
            }
            Mode::Help { scroll } => {
                self.mode = match key.code {
                    KeyCode::Char('j') | KeyCode::Down => Mode::Help {
                        scroll: scroll.saturating_add(1),
                    },
                    KeyCode::Char('k') | KeyCode::Up => Mode::Help {
                        scroll: scroll.saturating_sub(1),
                    },
                    KeyCode::Char('g') | KeyCode::Home => Mode::Help { scroll: 0 },
                    KeyCode::Char('G') | KeyCode::End => Mode::Help { scroll: usize::MAX },
                    _ => Mode::Normal,
                };
            }
            Mode::Encryption => {
                let user_id = self.me.id.clone();
                if !self.encryption.on_key(key, &user_id) {
                    self.mode = Mode::Normal;
                }
            }
            Mode::Devices => {
                // 読み直し（`r`）では、同期が進んで増えた、暗号化チャンネルを共有する相手も取り直す。
                if key.code == KeyCode::Char('r') {
                    self.devices.set_peers(self.encrypted_peers());
                }
                if !self.devices.on_key(key) {
                    self.mode = Mode::Normal;
                }
            }
            Mode::Create(form) => self.on_create_key(key, form),
            Mode::ConfirmEncryptDm(mut confirm) => match key.code {
                KeyCode::Char('n' | 'N' | 'q') | KeyCode::Esc => {
                    self.mode = Mode::Normal;
                }
                KeyCode::Char('j') | KeyCode::Down => {
                    confirm.scroll += 1;
                    confirm.read = false;
                    self.mode = Mode::ConfirmEncryptDm(confirm);
                }
                KeyCode::Char('k') | KeyCode::Up => {
                    confirm.scroll = confirm.scroll.saturating_sub(1);
                    confirm.read = false;
                    self.mode = Mode::ConfirmEncryptDm(confirm);
                }
                KeyCode::Char('y' | 'Y') if confirm.read => {
                    self.mode = Mode::Normal;
                    let pending = PendingEncryptDm {
                        token: uuid::Uuid::new_v4().to_string(),
                        channel_id: confirm.plain_channel_id,
                        plain_name: confirm.plain_channel_name,
                    };
                    // 送出直後に終了・クラッシュしても再起動後に平文送信を止められるよう、
                    // POST /api/dms を送る前に対象を端末へ永続化する。保存できなければ送出しない。
                    if let Err(err) = self.persist_add_pending_encrypt_dm(&pending) {
                        self.notify(format!(
                            "暗号化 DM の保留記録を保存できないため、切り替えを中止しました: {err}"
                        ));
                        return;
                    }
                    self.bump_dm_encrypt_gen(&pending.plain_name);
                    let seq = if confirm.self_dm {
                        self.create_self_dm(true)
                    } else {
                        self.start_create_dm(vec![confirm.target_id], true)
                    };
                    self.in_flight_encrypt_dms.insert(seq, pending);
                }
                KeyCode::Enter if !confirm.read => {
                    confirm.scroll += 1;
                    confirm.read = false;
                    self.mode = Mode::ConfirmEncryptDm(confirm);
                }
                _ => {
                    self.mode = Mode::ConfirmEncryptDm(confirm);
                }
            },
            Mode::Recipients { scroll } => {
                let last = super::view::recipient_details(self)
                    .map_or(0, |lines| lines.len().saturating_sub(1));
                self.mode = match key.code {
                    KeyCode::Char('j') | KeyCode::Down => Mode::Recipients {
                        scroll: (scroll + 1).min(last),
                    },
                    KeyCode::Char('k') | KeyCode::Up => Mode::Recipients {
                        scroll: scroll.saturating_sub(1),
                    },
                    KeyCode::Char('g') | KeyCode::Home => Mode::Recipients { scroll: 0 },
                    KeyCode::Char('G') | KeyCode::End => Mode::Recipients { scroll: last },
                    KeyCode::Esc | KeyCode::Char('q') | KeyCode::Char('V') => Mode::Normal,
                    _ => Mode::Recipients { scroll },
                };
            }
        }
    }

    fn on_normal_key(&mut self, key: KeyEvent) {
        match key.code {
            KeyCode::Char('q') => self.should_quit = true,
            KeyCode::Char('?') => self.mode = Mode::Help { scroll: 0 },
            KeyCode::Char('O') if self.omikuji_year.is_some() => {
                self.mode = Mode::Omikuji;
                if let Some(year) = self.omikuji_year {
                    self.record_omikuji_seen(year);
                }
            }
            KeyCode::Char('n') => self.mode = Mode::Inbox { index: 0 },
            KeyCode::Char('K') => {
                self.mode = Mode::Keywords;
                self.request_keywords(None);
            }
            KeyCode::Char('s') => self.open_status_editor(),
            KeyCode::Char('U') => self.open_user_detail(),
            KeyCode::Char('A') => self.open_own_menu(),
            KeyCode::Char('E') => {
                self.mode = Mode::Encryption;
                self.encryption.open();
            }
            KeyCode::Char('D') => {
                self.mode = Mode::Devices;
                let peers = self.encrypted_peers();
                self.devices.open(peers);
                // 知らせただけの検証の要求があれば、前面に出す。
                if !self.devices.has_open_verification() {
                    self.devices.sas_open = self
                        .devices
                        .sas_entries
                        .iter()
                        .find(|(_, entry)| !entry.view.finished())
                        .map(|(txn, _)| txn.clone());
                }
            }
            KeyCode::Tab => self.cycle_focus(true),
            KeyCode::BackTab => self.cycle_focus(false),
            // ピン留めの並び替えは Alt+↑↓ と [ / ]。通常の選択移動より先に判定する。
            KeyCode::Up if key.modifiers.contains(KeyModifiers::ALT) => self.move_pinned(-1),
            KeyCode::Down if key.modifiers.contains(KeyModifiers::ALT) => self.move_pinned(1),
            KeyCode::Char('[') => self.move_pinned(-1),
            KeyCode::Char(']') => self.move_pinned(1),
            KeyCode::Char('j') | KeyCode::Down => self.move_selection(1),
            KeyCode::Char('k') | KeyCode::Up => self.move_selection(-1),
            KeyCode::Char('g') | KeyCode::Home => self.move_selection(isize::MIN),
            KeyCode::Char('G') | KeyCode::End => self.move_selection(isize::MAX),
            KeyCode::Char('d') if key.modifiers.contains(KeyModifiers::CONTROL) => {
                self.scroll_inside(true)
            }
            KeyCode::Char('f') if key.modifiers.contains(KeyModifiers::CONTROL) => {
                self.mode = Mode::GlobalSearch
            }
            KeyCode::Char('u') if key.modifiers.contains(KeyModifiers::CONTROL) => {
                self.scroll_inside(false)
            }
            KeyCode::PageDown => self.scroll_inside(true),
            KeyCode::PageUp => self.scroll_inside(false),
            KeyCode::Enter => self.activate(),
            KeyCode::Esc => self.back(),
            KeyCode::Char('i') => self.start_compose(),
            KeyCode::Char('e') => self.start_edit(),
            KeyCode::Char('d') => self.confirm_delete(),
            KeyCode::Char('r') => {
                if let Some((_, message_id)) = self.focused_message()
                    && self.can_change_message(&message_id)
                {
                    self.mode = Mode::React {
                        message_id,
                        input: String::new(),
                    };
                }
            }
            KeyCode::Char('p') => self.toggle_pin(),
            // J はピン留め行でもチャンネル参加。並び替えは [ / ] と Alt+↑↓ に分ける。
            KeyCode::Char('J') => self.join_or_leave(true),
            KeyCode::Char('L') => self.join_or_leave(false),
            KeyCode::Char('N') => self.cycle_notification_level(),
            KeyCode::Char('Y') => {
                self.poll_emoji_catalog(true);
                self.notify("絵文字を同期しています");
            }
            KeyCode::Char('/') => self.mode = Mode::Search(String::new()),
            KeyCode::Char('S') => self.mode = Mode::GlobalSearch,
            KeyCode::Char('R') => self.restore_failed_draft(),
            KeyCode::Char('u') => self.reopen_thread(),
            KeyCode::Char('f') => self.start_forward(),
            KeyCode::Char('o') => self.open_link(),
            KeyCode::Char('a') => self.open_message_shortcuts(),
            KeyCode::Char('c') => self.mode = Mode::Create(CreateForm::channel()),
            KeyCode::Char('m') => self.mode = Mode::Create(CreateForm::dm()),
            KeyCode::Char('V') => {
                if self
                    .current
                    .as_ref()
                    .is_some_and(|id| self.recipients.contains_key(id))
                {
                    self.mode = Mode::Recipients { scroll: 0 };
                } else {
                    self.notify("まだ配布先を判定していません。暗号化チャンネルに送ると判定します");
                }
            }
            _ => {}
        }
    }

    /// チャンネルか DM の作成の入力欄（#361）。Tab で公開範囲（暗号化するか）を切り替える。
    fn on_create_key(&mut self, key: KeyEvent, mut form: CreateForm) {
        match key.code {
            KeyCode::Esc => {
                self.mode = Mode::Normal;
                return;
            }
            KeyCode::Enter => {
                self.mode = Mode::Normal;
                self.create(form);
                return;
            }
            KeyCode::Tab | KeyCode::BackTab => form.toggle(),
            KeyCode::Backspace => {
                form.input.pop();
            }
            KeyCode::Char(c) if !key.modifiers.contains(KeyModifiers::CONTROL) => {
                form.input.push(c)
            }
            _ => {}
        }
        self.mode = Mode::Create(form);
    }

    /// 1 対 1 DM（セルフ DM を含む）の平文名 `dm:{a}:{b}` と暗号化名 `edm:{a}:{b}` を返す。
    fn one_to_one_dm_names(&self, target_id: &str) -> (String, String) {
        let (a, b) = if self.me.id.as_str() < target_id {
            (self.me.id.as_str(), target_id)
        } else {
            (target_id, self.me.id.as_str())
        };
        (format!("dm:{a}:{b}"), format!("edm:{a}:{b}"))
    }

    /// 既存の暗号化 1 対 1 DM（セルフ DM を含む）がローカル一覧で確認できているか。
    /// 退出済みの平文 DM や初回同期前は一覧に現れないため、暗号化済みと確定できる場合だけ確認を省略する。
    fn has_existing_encrypted_1on1_dm(&self, target_id: &str) -> bool {
        let (_, enc_name) = self.one_to_one_dm_names(target_id);
        self.store.channels().iter().any(|channel| {
            channel.is_dm
                && channel.deleted_at.is_none()
                && channel.encrypted
                && channel.channel_name == enc_name
        })
    }

    /// ローカル一覧にある平文 1 対 1 DM のチャンネル ID（見つからなければ `None`）。
    fn existing_plain_1on1_dm_id(&self, target_id: &str) -> Option<String> {
        let (plain_name, _) = self.one_to_one_dm_names(target_id);
        self.store
            .channels()
            .iter()
            .find(|channel| {
                channel.is_dm
                    && channel.deleted_at.is_none()
                    && !channel.encrypted
                    && channel.channel_name == plain_name
            })
            .map(|channel| channel.id.clone())
    }

    fn is_uncertain_encrypt_dm(&self, channel_id: &str, channel_name: Option<&str>) -> bool {
        self.uncertain_encrypt_channels.contains(channel_id)
            || channel_name.is_some_and(|name| self.uncertain_encrypt_dm_names.contains(name))
            || self.uncertain_encrypt_entries.iter().any(|entry| {
                entry.channel_id.as_deref() == Some(channel_id)
                    || channel_name.is_some_and(|name| entry.dm_name == name)
            })
    }

    fn is_pending_encrypt_dm(&self, channel_id: &str) -> bool {
        if self.pending_encrypt_unreadable {
            return true;
        }
        let channel_name = self
            .store
            .channel(channel_id)
            .map(|channel| channel.channel_name.as_str());
        if self.is_uncertain_encrypt_dm(channel_id, channel_name) {
            return true;
        }
        self.in_flight_encrypt_dms.values().any(|pending| {
            pending.channel_id.as_deref() == Some(channel_id)
                || channel_name.is_some_and(|name| pending.plain_name == name)
        })
    }

    fn dm_encrypt_gen(&self, plain_name: &str) -> u64 {
        self.encrypt_dm_gens.get(plain_name).copied().unwrap_or(0)
    }

    fn bump_dm_encrypt_gen(&mut self, plain_name: &str) -> u64 {
        let next = self.dm_encrypt_gen(plain_name) + 1;
        self.encrypt_dm_gens.insert(plain_name.to_owned(), next);
        next
    }

    fn plain_dm_name_for(&self, channel_name: &str) -> Option<String> {
        if channel_name.starts_with("dm:") {
            Some(channel_name.to_owned())
        } else {
            channel_name
                .strip_prefix("edm:")
                .map(|rest| format!("dm:{rest}"))
        }
    }

    fn persist_add_pending_encrypt_dm(&self, pending: &PendingEncryptDm) -> anyhow::Result<()> {
        if self.pending_encrypt_unreadable {
            anyhow::bail!("暗号化 DM の保留記録を読めません");
        }
        let Some(root) = &self.crypto_root else {
            anyhow::bail!("暗号化 DM の保留記録の保存先が設定されていません");
        };
        crate::e2ee::store::add_pending_encrypt_dm(root, &self.me.id, &pending.as_record())
    }

    fn clear_encrypted_pending_dm(
        &mut self,
        token: Option<&str>,
        channel_ids: &[&str],
        dm_names: &[&str],
    ) {
        self.uncertain_encrypt_entries.retain(|entry| {
            let token_match = token.is_some_and(|t| entry.token == t);
            let id_match = entry
                .channel_id
                .as_deref()
                .is_some_and(|id| channel_ids.contains(&id));
            let name_match = dm_names.contains(&entry.dm_name.as_str());
            !(token_match || id_match || name_match)
        });
        for id in channel_ids {
            self.uncertain_encrypt_channels.remove(*id);
        }
        for name in dm_names {
            self.uncertain_encrypt_dm_names.remove(*name);
        }
        if let Some(root) = &self.crypto_root {
            let _ = crate::e2ee::store::clear_encrypted_pending_encrypt_dms(
                root,
                &self.me.id,
                token,
                channel_ids,
                dm_names,
            );
        }
    }

    fn settle_encrypt_dm_success(
        &mut self,
        seq: u64,
        channel_id: &str,
        channel_name: &str,
        requested_encryption: bool,
        encrypted: bool,
        _started_encrypt_gen: u64,
    ) {
        let pending = self.in_flight_encrypt_dms.remove(&seq);
        let downgraded = (requested_encryption && !encrypted)
            || (channel_name.starts_with("edm:") && !encrypted);
        // 暗号化要求への平文応答、または `edm:` 名なのに `encrypted: false` の格下げ応答では
        // 平文送信の保留を解除しない。
        if downgraded {
            let plain_name = self
                .plain_dm_name_for(channel_name)
                .or_else(|| pending.as_ref().map(|p| p.plain_name.clone()))
                .unwrap_or_else(|| channel_name.to_owned());
            let record = match pending {
                Some(pending) => crate::e2ee::store::PendingEncryptDmRecord {
                    token: pending.token,
                    channel_id: Some(channel_id.to_owned()),
                    dm_name: pending.plain_name,
                },
                None => crate::e2ee::store::PendingEncryptDmRecord {
                    token: uuid::Uuid::new_v4().to_string(),
                    channel_id: Some(channel_id.to_owned()),
                    dm_name: plain_name,
                },
            };
            if let Some(root) = &self.crypto_root {
                let _ = crate::e2ee::store::add_pending_encrypt_dm(root, &self.me.id, &record);
            }
            self.uncertain_encrypt_entries.push(record);
            self.refresh_forward_destinations();
            return;
        }
        let plain_key = self
            .plain_dm_name_for(channel_name)
            .or_else(|| pending.as_ref().map(|p| p.plain_name.clone()))
            .or_else(|| {
                self.store
                    .channel(channel_id)
                    .and_then(|c| self.plain_dm_name_for(&c.channel_name))
            });
        // 未完了の暗号化要求が残っている可能性があるため、平文応答では保留を解除しない。
        if !encrypted {
            return;
        }
        // 暗号化済みの記録を先に永続化し、書けたときだけ保留記録を外す。
        // 失敗したときは保留を残し、再起動後に平文が送られるのを防ぐ。
        let mut ids = vec![channel_id];
        if let Some(id) = pending.as_ref().and_then(|p| p.channel_id.as_deref())
            && id != channel_id
        {
            ids.push(id);
        }
        let persisted = ids.iter().all(|id| self.record_encrypted(id).is_ok());
        for id in &ids {
            if self.known_encrypted_channels.insert((*id).to_owned()) {
                self.unrecorded_encrypted.insert((*id).to_owned());
            }
        }
        if persisted {
            let mut names = Vec::new();
            if let Some(key) = plain_key.as_deref() {
                names.push(key);
            }
            if let Some(pending) = &pending
                && !names.contains(&pending.plain_name.as_str())
            {
                names.push(pending.plain_name.as_str());
            }
            self.clear_encrypted_pending_dm(
                pending.as_ref().map(|p| p.token.as_str()),
                &ids,
                &names,
            );
        } else {
            if let Some(pending) = pending {
                self.uncertain_encrypt_entries.push(pending.as_record());
            }
            self.notify("暗号化の記録を保存できませんでした。送信は止めたままにします");
        }
        self.refresh_forward_destinations();
    }

    pub async fn recv_channels_shape(&mut self) -> Option<(u64, ShapeEvent)> {
        self.channels_shape_rx.recv().await
    }

    pub fn try_recv_channels_shape(
        &mut self,
    ) -> Result<(u64, ShapeEvent), mpsc::error::TryRecvError> {
        self.channels_shape_rx.try_recv()
    }

    pub fn on_channels_shape(&mut self, generation: u64, event: ShapeEvent) {
        // 公開の案内は、それを出した処理の中の通知にだけ添える。
        self.zone_notice = None;
        if generation != self.channels_sync_gen {
            return;
        }
        self.on_shape(event);
    }

    fn spawn_channels_subscription(&mut self) {
        if let Some(task) = self.subscriptions.remove(&ShapeId::Channels) {
            task.abort();
        }
        self.channels_sync_gen += 1;
        let generation = self.channels_sync_gen;
        let (path, params) = ShapeId::Channels.path_and_params();
        let url = format!(
            "{}/api/shapes/{path}",
            self.api_base_url.trim_end_matches('/')
        );
        let mut stream =
            electric::ShapeStream::new(self.http.clone(), url, params, self.credentials.clone());
        let channels_tx = self.channels_shape_tx.clone();
        let task = tokio::spawn(async move {
            let mut backoff = Duration::from_millis(500);
            loop {
                match stream.next_batch().await {
                    Ok(batch) => {
                        backoff = Duration::from_millis(500);
                        if channels_tx
                            .send((generation, ShapeEvent::Batch(ShapeId::Channels, batch)))
                            .is_err()
                        {
                            return;
                        }
                    }
                    Err(err) => {
                        let fatal = match err.downcast_ref::<crate::http::HttpError>() {
                            Some(crate::http::HttpError::Unauthorized) => true,
                            Some(crate::http::HttpError::Status { status, .. }) => {
                                status.is_client_error()
                            }
                            None => false,
                        };
                        if fatal {
                            let _ = channels_tx.send((
                                generation,
                                ShapeEvent::Failed(ShapeId::Channels, err.to_string()),
                            ));
                            return;
                        }
                        tokio::time::sleep(backoff).await;
                        backoff = (backoff * 2).min(Duration::from_secs(30));
                    }
                }
            }
        });
        self.subscriptions.insert(ShapeId::Channels, task);
    }

    /// 通信失敗で暗号化の切り替え結果が不明になったとき、Channels の購読を新しい世代で最初から
    /// やり直す（古い世代のバッチは捨てる）。新しいスナップショットが届く前に既存のチャンネル一覧を
    /// 消さないことで、再購読が 403 等で失敗しても対象外のチャンネルが利用不能にならないようにし、
    /// `up_to_date` 到達時に新しいスナップショットに含まれない旧行を除去する。
    fn resync_channels(&mut self) {
        self.channels_resyncing = true;
        self.channels_resync_keys = Some(HashSet::new());
        self.spawn_channels_subscription();
    }

    fn settle_encrypt_dm_failure(&mut self, seq: u64, definite_rejection: bool, message: String) {
        if let Some(pending) = self.in_flight_encrypt_dms.remove(&seq) {
            if definite_rejection {
                // 明確な拒否を受けた要求の token だけを解除する。
                // 先行する別要求や他プロセスの保留記録はそのまま残す。
                if let Some(root) = &self.crypto_root {
                    let _ = crate::e2ee::store::remove_pending_encrypt_dm_by_token(
                        root,
                        &self.me.id,
                        &pending.token,
                    );
                }
                self.notify(message);
            } else {
                self.bump_dm_encrypt_gen(&pending.plain_name);
                // 要求送出前に永続化済みの record をそのまま uncertain として保持する。
                self.uncertain_encrypt_entries.push(pending.as_record());
                self.resync_channels();
                self.notify(format!(
                    "{message}（暗号化の切り替え結果を確認できなかったため、主 DB の応答または暗号化完了を確認するまで平文送信を止めています。もう一度 DM を開き直してください）"
                ));
            }
            self.refresh_forward_destinations();
        } else {
            self.notify(message);
        }
    }

    fn dm_confirm_label(&self, target_id: &str, self_dm: bool) -> String {
        if self_dm {
            return format!("@{}（自分）", self.me.user_name);
        }
        self.store
            .users()
            .find(|user| user.id == target_id)
            .map(|user| format!("@{}", user.user_name))
            .unwrap_or_else(|| target_id.to_owned())
    }

    fn open_encrypt_dm_confirm(&mut self, target_id: String, self_dm: bool) {
        let label = self.dm_confirm_label(&target_id, self_dm);
        let plain_channel_id = self.existing_plain_1on1_dm_id(&target_id);
        let (plain_channel_name, _) = self.one_to_one_dm_names(&target_id);
        self.mode = Mode::ConfirmEncryptDm(EncryptDmConfirm {
            target_id,
            self_dm,
            label,
            plain_channel_id,
            plain_channel_name,
            scroll: 0,
            read: false,
        });
    }

    fn start_create_dm(&mut self, ids: Vec<String>, encrypted: bool) -> u64 {
        let api = self.api.clone();
        let tx = self.app_tx.clone();
        self.create_seq += 1;
        let seq = self.create_seq;
        let encrypt_dm_gen = if ids.len() == 1 {
            let (plain_name, _) = self.one_to_one_dm_names(&ids[0]);
            self.dm_encrypt_gen(&plain_name)
        } else {
            0
        };
        tokio::spawn(async move {
            let _ = tx.send(match api.create_dm(&ids, encrypted).await {
                Ok((channel, _)) => AppEvent::Created {
                    seq,
                    channel_id: channel.id,
                    channel_name: channel.channel_name,
                    requested_encryption: encrypted,
                    encrypted: channel.encrypted,
                    encrypt_dm_gen,
                },
                Err(err) => AppEvent::CreateDmFailed {
                    seq,
                    definite_rejection: crate::http::ApiError::status_of(&err)
                        .is_some_and(|status| status.is_client_error()),
                    message: e2ee_chat::create_error(&err),
                },
            });
        });
        seq
    }

    /// チャンネルか DM を作り、作れたら開く。暗号化を求めたのに、サーバーが暗号化されていない
    /// チャンネルを返したら、平文では送らない（docs/e2ee.md の「暗号化チャンネル」）。
    fn create(&mut self, form: CreateForm) {
        let encrypted = form.encrypted();
        match form.kind {
            CreateKind::Channel => {
                let name = form.input.trim().to_owned();
                if name.is_empty() {
                    self.notify("チャンネル名を入れてください");
                    return;
                }
                let api = self.api.clone();
                let tx = self.app_tx.clone();
                self.create_seq += 1;
                let seq = self.create_seq;
                let encrypt_dm_gen = 0;
                let private = form.visibility != e2ee_chat::Visibility::Public;
                tokio::spawn(async move {
                    let result = if encrypted {
                        api.create_encrypted_channel(&name, None).await
                    } else {
                        api.create_channel(None, &name, None, private).await
                    };
                    let _ = tx.send(match result {
                        Ok((channel, _)) => AppEvent::Created {
                            seq,
                            channel_id: channel.id,
                            channel_name: channel.channel_name,
                            requested_encryption: encrypted,
                            encrypted: channel.encrypted,
                            encrypt_dm_gen,
                        },
                        Err(err) => AppEvent::Notice(e2ee_chat::create_error(&err)),
                    });
                });
            }
            CreateKind::Dm => {
                let mut ids = Vec::new();
                let mut self_requested = false;
                for name in form.input.split_whitespace() {
                    let name = name.trim_start_matches('@');
                    let found = self
                        .store
                        .users()
                        .find(|user| user.user_name == name)
                        .map(|user| user.id.clone());
                    match found {
                        Some(id) if id == self.me.id => self_requested = true,
                        Some(id) => ids.push(id),
                        None => {
                            self.notify(format!("ユーザーが見つかりません: @{name}"));
                            return;
                        }
                    }
                }
                ids.sort();
                ids.dedup();
                if ids.is_empty() {
                    // 自分だけを指定したときは、自分自身との DM（メモ用）。
                    if self_requested {
                        if encrypted && !self.has_existing_encrypted_1on1_dm(&self.me.id) {
                            self.open_encrypt_dm_confirm(self.me.id.clone(), true);
                            return;
                        }
                        self.create_self_dm(encrypted);
                    } else {
                        self.notify("相手のユーザー名を入れてください");
                    }
                    return;
                }
                if ids.len() == 1 && encrypted && !self.has_existing_encrypted_1on1_dm(&ids[0]) {
                    self.open_encrypt_dm_confirm(ids[0].clone(), false);
                    return;
                }
                self.start_create_dm(ids, encrypted);
            }
        }
    }

    fn on_insert_key(&mut self, key: KeyEvent) {
        // 1 文字ずつの入力と削除のほかで本文が変わったら（`Ctrl+Y` の貼り付け・取り消し・やり直し・
        // 書式・Enter の改行など）、前に見せた暗号化の案内は効かせない（送るときに案内し直す）。
        // 選択範囲の削除・置き換えも 1 文字ずつの入力とはみなさない。
        let typing = !self.format_bar
            && !self.composer.is_selecting()
            && !key
                .modifiers
                .intersects(KeyModifiers::CONTROL | KeyModifiers::ALT)
            && matches!(
                key.code,
                KeyCode::Char(_) | KeyCode::Backspace | KeyCode::Delete
            );
        let before = self.composer.lines().join("\n");
        self.on_insert_key_inner(key);
        let after = self.composer.lines().join("\n");
        if before == after {
            return;
        }
        if !typing {
            self.encrypted_command = Default::default();
            return;
        }
        // 暗号化チャンネルで、`/` から 1 文字ずつ書き始めた（補完の案内で確認済みにできる）。
        if let Some(channel_id) = self.current.clone()
            && commands::command_token(&before).is_none()
            && commands::command_token(&after).is_some()
            && self.channel_encryption(&channel_id) == ChannelEncryption::Encrypted
        {
            self.encrypted_command.typed = Some(channel_id);
        }
    }

    fn on_insert_key_inner(&mut self, key: KeyEvent) {
        if self.format_bar {
            // ツールバーを開いている間は、書式のキーか閉じるキーだけを受ける。
            self.format_bar = false;
            if let KeyCode::Char(c) = key.code
                && !key
                    .modifiers
                    .intersects(KeyModifiers::CONTROL | KeyModifiers::ALT)
                && let Some(format) = compose_format::Format::from_key(c)
            {
                self.apply_format(format);
                self.touch_typing();
            }
            // 書式で行の先頭が変わる（引用の `> ` など）ので、補完の状態を本文から決め直す。
            self.sync_command_menu();
            return;
        }
        // `/` の補完を出しているあいだは、選ぶ・入れる・閉じるキーを先に受ける。
        let handled = self.on_command_menu_key(key);
        match key.code {
            _ if handled => {}
            KeyCode::Char('u')
                if key.modifiers.contains(KeyModifiers::CONTROL)
                    && self
                        .format_undo
                        .as_ref()
                        .is_some_and(|undo| undo.after == self.composer.lines()) =>
            {
                // 書式の適用は 1 回で戻す。入力欄の履歴は、書式の前後をまたいで残す。
                let undo = self.format_undo.take().expect("checked above");
                self.format_redo = Some(undo.clone());
                self.command_choice = undo.command_before.clone();
                for _ in 0..2 {
                    if self.composer.lines() == undo.before.as_slice() {
                        break;
                    }
                    self.composer.undo();
                }
                if self.composer.lines() == undo.before.as_slice() {
                    restore_cursor(&mut self.composer, undo.cursor, undo.selection);
                } else {
                    self.composer = composer_with_lines(undo.before, undo.cursor, undo.selection);
                }
                self.composer.set_yank_text(undo.yank);
            }
            KeyCode::Char('r')
                if key.modifiers.contains(KeyModifiers::CONTROL)
                    && self
                        .format_redo
                        .as_ref()
                        .is_some_and(|redo| redo.before == self.composer.lines()) =>
            {
                // 書式のやり直しも 1 回で行う（履歴では、削除と挿入の 2 回に分かれている）。
                let redo = self.format_redo.take().expect("checked above");
                for _ in 0..2 {
                    if self.composer.lines() == redo.after.as_slice() {
                        break;
                    }
                    self.composer.redo();
                }
                if self.composer.lines() == redo.after.as_slice() {
                    // 履歴のやり直しは選択を解除するので、適用直後のキャレットと選択を戻す。
                    restore_cursor(&mut self.composer, redo.after_cursor, redo.after_selection);
                } else {
                    self.composer = composer_with_lines(
                        redo.after.clone(),
                        redo.after_cursor,
                        redo.after_selection,
                    );
                }
                self.composer.set_yank_text(redo.yank.clone());
                self.command_choice = redo.command_after.clone();
                // もう一度 `Ctrl+U` で、1 回で戻せるようにする。
                self.format_undo = Some(redo);
            }
            KeyCode::Char('t') if key.modifiers.contains(KeyModifiers::CONTROL) => {
                self.format_bar = true;
            }
            KeyCode::Esc => self.mode = Mode::Normal,
            KeyCode::Enter if newline_modifier(key) => {
                self.composer.insert_newline();
            }
            KeyCode::Enter => self.submit(),
            _ => {
                if self.composer.input(key) {
                    self.touch_typing();
                }
            }
        }
        // 本文が変わったら、戻す情報は捨てる（移動だけなら残す）。
        if self
            .format_undo
            .as_ref()
            .is_some_and(|undo| undo.after != self.composer.lines())
        {
            self.format_undo = None;
        }
        // 戻した状態から本文が変わったら、やり直しの情報は捨てる。
        if self
            .format_redo
            .as_ref()
            .is_some_and(|redo| redo.before != self.composer.lines())
        {
            self.format_redo = None;
        }
        self.sync_command_menu();
    }

    /// 入力欄の選択範囲（なければキャレット位置、引用は行）に書式を当てる。
    fn apply_format(&mut self, format: compose_format::Format) {
        let lines = self.composer.lines();
        let offset = |(row, col): (usize, usize)| {
            lines[..row.min(lines.len())]
                .iter()
                .map(|line| line.chars().count() + 1)
                .sum::<usize>()
                + col
        };
        let cursor = offset(self.composer.cursor());
        let (start, end) = match self.composer.selection_range() {
            Some((from, to)) => (offset(from), offset(to)),
            None => (cursor, cursor),
        };
        let value = lines.join("\n");
        // 直前に同じ書式を同じ選択へ当てた直後か（コードブロック内のインラインコードの繰り返し）。
        let repeat = self.format_undo.as_ref().is_some_and(|undo| {
            let ordered = |(a, b): ((usize, usize), (usize, usize))| (a.min(b), a.max(b));
            undo.format == Some(format)
                && undo.added
                && (undo.after_selection.is_some() || undo.after_cursor == self.composer.cursor())
                && undo.after.as_slice() == self.composer.lines()
                && undo.after_selection.map(ordered)
                    == self
                        .composer
                        .selection_range()
                        .map(|(a, b)| ordered((a, b)))
        });
        let result = compose_format::apply_after(&value, start, end, format, repeat);
        // 本文も選択も変わらない操作は、入力欄にも取り消し履歴にも触れない。
        if result.value == value && result.selection_start == start && result.selection_end == end {
            if format == compose_format::Format::Link
                && value.chars().take(end).skip(start).any(|c| c == '\n')
            {
                self.notify("リンクは 1 行の選択にだけ付けられます");
            }
            return;
        }
        // `tui-textarea` の座標は `u16`。収まらない位置は、折り返さず書式を当てない。
        let fits = |(row, col): (usize, usize)| {
            row <= usize::from(u16::MAX) && col <= usize::from(u16::MAX)
        };
        let position = |target: usize| {
            let mut rest = target;
            for (row, line) in result.value.split('\n').enumerate() {
                let len = line.chars().count();
                if rest <= len {
                    return Some((row, rest)).filter(|&p| fits(p));
                }
                rest -= len + 1;
            }
            None
        };
        let before = self.composer.lines().to_vec();
        let before_cursor = self.composer.cursor();
        // 選択の起点（キャレットの反対側）とキャレット。
        let before_selection = self.composer.selection_range().map(|(from, to)| {
            if before_cursor == from {
                (to, from)
            } else {
                (from, to)
            }
        });
        let Some((row, col)) = position(result.selection_start) else {
            return;
        };
        let Some((end_row, end_col)) = position(result.selection_end) else {
            return;
        };
        let before_fits = fits(before_cursor)
            && before_selection.is_none_or(|(anchor, caret)| fits(anchor) && fits(caret));
        if !before_fits {
            return;
        }
        let yank = self.composer.yank_text();
        let lines: Vec<String> = result.value.split('\n').map(str::to_string).collect();
        let selection = (result.selection_end != result.selection_start).then(|| {
            let (start, end) = ((row, col), (end_row, end_col));
            // 逆向きの選択は、適用後も向きを保つ（キャレットは先頭側）。
            if before_selection.is_some_and(|(anchor, caret)| anchor > caret) {
                (end, start)
            } else {
                (start, end)
            }
        });
        // 既存の入力欄の履歴を残すため、本文だけを置き換える（作り直さない）。
        self.composer.cancel_selection();
        self.composer
            .move_cursor(tui_textarea::CursorMove::Jump(0, 0));
        self.composer.delete_str(value.chars().count());
        self.composer.insert_str(&result.value);
        if self.composer.lines() != lines.as_slice() {
            self.composer = composer_with_lines(lines.clone(), (row, col), selection);
        } else {
            restore_cursor(&mut self.composer, (row, col), selection);
        }
        self.composer.set_yank_text(yank.clone());
        self.format_undo = Some(FormatUndo {
            before,
            cursor: before_cursor,
            selection: before_selection,
            yank,
            after_cursor: selection.map_or((row, col), |(_, caret)| caret),
            after_selection: selection,
            format: Some(format),
            added: result.value.chars().count() > value.chars().count(),
            after: lines,
            command_before: self.command_choice.clone(),
            command_after: self.command_choice.clone(),
        });
    }

    /// 入力欄を別の本文に置き換える。書式の取り消し情報は、元の下書きのものなので捨てる。
    fn replace_composer(&mut self, composer: TextArea<'static>) {
        self.composer = composer;
        self.format_undo = None;
        self.format_redo = None;
        self.encrypted_command = Default::default();
        self.drop_stale_command_choice();
    }

    /// 貼り付けは改行を含めて入力欄に入れ、送信はしない。入力中でなければ、キー操作と
    /// 取り違えないよう無視する。
    fn on_paste(&mut self, text: &str) {
        if self.mode == Mode::Keywords {
            self.keywords.append(text);
            return;
        }
        if self.mode == Mode::StatusEditor {
            self.on_status_paste(text);
            return;
        }
        if let Mode::Forward(form) = &mut self.mode {
            if !form.sending {
                form.edit(Some(text));
            }
            return;
        }
        if self.mode == Mode::Encryption {
            self.encryption.on_paste(text);
            return;
        }
        if self.mode == Mode::Devices {
            self.devices.on_paste(text);
            return;
        }
        if let Mode::Create(form) = &mut self.mode {
            form.input.extend(text.chars().filter(|c| !c.is_control()));
            return;
        }
        if self.mode == Mode::GlobalSearch {
            // 検索語に足すだけ。検索は Enter で行う。
            self.global_search
                .query
                .extend(text.chars().filter(|c| !c.is_control()));
            return;
        }
        if self.mode != Mode::Insert {
            return;
        }
        // 貼り付けたら、前に見せた暗号化の案内は効かせない（貼り付けた本文がコマンドなら、最初の送信で
        // 案内し直す）。
        self.encrypted_command = Default::default();
        // 端末によっては改行を CR だけで送ってくる。
        let text = text.replace("\r\n", "\n").replace('\r', "\n");
        if self.composer.insert_str(text) {
            self.touch_typing();
        }
        self.sync_command_menu();
    }

    fn on_global_search_key(&mut self, key: KeyEvent) {
        match self.global_search.on_key(key) {
            global_search::Action::None => {}
            global_search::Action::Close => self.mode = Mode::Normal,
            global_search::Action::Search => self.fetch_search(false),
            global_search::Action::More => self.fetch_search(true),
            global_search::Action::Open => {
                if let Some(target) = self.global_search.destination() {
                    self.mode = Mode::Normal;
                    self.open_search_result(target);
                    // 検索結果は利用者が選んだ行き先なので、このあとリンクの行き先には切り替えない。
                    if let Some(pending) = &mut self.pending_link {
                        pending.follow = false;
                    }
                }
            }
        }
    }

    /// 全文検索の 1 ページを取る。古い取得の結果は番号で捨てる（取り消しはしない）。
    fn fetch_search(&mut self, append: bool) {
        let Some((generation, query, kind, cursor)) = self.global_search.start(append) else {
            return;
        };
        // `from:@名前`・`in:#チャンネル`（複数可）・`after:`・`before:`・`with:me`・`-is:bot` を絞り込みにする
        // （名前は同期済みの一覧で引く）。
        let parsed = global_search::parse_modifiers(&query);
        // 日付は端末の暦の日として、その 0 時で区切る。
        let tz = self
            .global_search
            .time_zone
            .clone()
            .unwrap_or_else(jiff::tz::TimeZone::system);
        let midnight = |day: Option<String>| day.map(|d| global_search::local_midnight(&d, &tz));
        let mut filters = crate::api::SearchFilters {
            after: midnight(parsed.after),
            before: midnight(parsed.before),
            exclude_bots: parsed.no_bots,
            involving_me: parsed.with_me,
            ..Default::default()
        };
        for name in &parsed.from {
            match self
                .store
                .users()
                .find(|user| user.user_name.eq_ignore_ascii_case(name))
            {
                Some(user) => filters.user_ids.push(user.id.clone()),
                None => {
                    self.global_search
                        .fail(generation, format!("@{name} という人は見つかりません"));
                    return;
                }
            }
        }
        for name in &parsed.channels {
            match self
                .store
                .channels()
                .into_iter()
                .find(|channel| !channel.is_dm && channel.channel_name.eq_ignore_ascii_case(name))
            {
                Some(channel) => filters.channel_ids.push(channel.id.clone()),
                None => {
                    self.global_search.fail(
                        generation,
                        format!("#{name} というチャンネルは見つかりません"),
                    );
                    return;
                }
            }
        }
        if filters.user_ids.len() > 20 || filters.channel_ids.len() > 20 {
            self.global_search.fail(
                generation,
                "from: と in: は、それぞれ 20 個まで書けます".into(),
            );
            return;
        }
        if parsed.terms.is_empty() {
            self.global_search.fail(
                generation,
                "絞り込みのほかに、探す語を入れてください".into(),
            );
            return;
        }
        let terms = parsed.terms;
        let api = self.api.clone();
        let tx = self.app_tx.clone();
        tokio::spawn(async move {
            let event = match api.search(kind, &terms, &filters, cursor.as_deref()).await {
                Ok(page) => AppEvent::SearchResults {
                    generation,
                    append,
                    page,
                },
                Err(error) => AppEvent::SearchFailed {
                    generation,
                    message: format!("{error:#}"),
                },
            };
            let _ = tx.send(event);
        });
    }

    /// 検索結果のメッセージを開く。スレッドの返信ならスレッドを開いてその返信を選ぶ。
    /// 行がまだ同期されていなくても、選択は届いた時点で効く（描画時に位置を探す）。
    fn open_search_result(&mut self, target: global_search::Destination) {
        self.open_channel(target.channel_id);
        match target.parent_id {
            Some(root_id) => {
                self.thread = Some(ThreadView {
                    root_id,
                    selected: Some(target.message_id),
                    scroll: 0,
                    inner_scroll: 0,
                });
                self.focus = Focus::Thread;
                self.poll_typing();
            }
            None => {
                self.selected = Some(target.message_id);
                // 前に選んでいたメッセージの中のスクロールを持ち越さない（`move_selection` と同じ）。
                self.inner_scroll = 0;
                self.focus = Focus::Messages;
            }
        }
    }

    /// 直近の描画で画面の近くに出ていたリンク先を取得し、使わなくなった取得と購読をやめる。
    pub fn sync_links(&mut self) {
        if self.terminal_active {
            self.forwards.sync(&self.api, &self.app_tx, Instant::now());
        }
        let (http, base, credentials, tx) = (
            self.http.clone(),
            self.api_base_url.clone(),
            self.credentials.clone(),
            self.app_tx.clone(),
        );
        self.links
            .sync(Instant::now(), |channel_id, generation, requests| {
                let tx = tx.clone();
                electric::spawn_linked(
                    http.clone(),
                    &base,
                    credentials.clone(),
                    channel_id,
                    requests,
                    move |event| tx.send(AppEvent::Linked(generation, event)).is_ok(),
                )
            });
    }

    /// 開いているチャンネルのメッセージは、同期済みの行を使う（取り直さない）。
    fn synced_channel(&self, channel_id: &str) -> bool {
        self.current.as_deref() == Some(channel_id)
            && self
                .store
                .is_synced(&ShapeId::Messages(channel_id.to_owned()))
    }

    fn linked_fetch(&self, channel_id: &str, message_id: &str, now: Instant) -> LinkedFetch {
        let key = (channel_id.to_owned(), message_id.to_owned());
        if self.current.as_deref() != Some(channel_id) {
            return self.links.fetch(&key, now);
        }
        // 開いているチャンネルは本同期の行を使う。同期が停止したら、権限を失ったかもしれないので、
        // 届いていた行も出さない。
        let wait = self.sync_waits.get(channel_id);
        if matches!(wait, Some(SyncWait::Stopped)) {
            return LinkedFetch::Failed;
        }
        if let Some(message) = self.store.message(channel_id, message_id) {
            return LinkedFetch::Found(Box::new(message.clone()));
        }
        if self.synced_channel(channel_id) {
            return LinkedFetch::Missing;
        }
        // 前に取得できた結果があれば、行がそろうまで使う。
        match (self.links.fetch(&key, now), wait) {
            (fetch @ (LinkedFetch::Found(_) | LinkedFetch::Missing), _) => fetch,
            (_, Some(SyncWait::Since(since))) => LinkedFetch::Loading {
                stalled: now.saturating_duration_since(*since) >= LOAD_TIMEOUT,
            },
            (fetch, _) => fetch,
        }
    }

    /// 取得が要るリンク先。見られるチャンネルのメッセージで、開いているチャンネル以外のもの。
    pub fn link_key(&self, target: &LinkTarget) -> Option<LinkedKey> {
        let message_id = target.linked_message_id()?;
        if self.current.as_deref() == Some(target.channel_id.as_str()) {
            return None;
        }
        self.store
            .channel(&target.channel_id)
            .filter(|channel| channel.deleted_at.is_none())?;
        Some((target.channel_id.clone(), message_id.to_owned()))
    }

    /// このチャンネルで暗号文の行が届いたことがあるか。`cache` に覚えて、1 回の描画で何度も行を
    /// 調べない。
    fn linked_ciphertext(&self, channel_id: &str, cache: &DrawCache) -> bool {
        if let Some(found) = cache.ciphertext.borrow().get(channel_id) {
            return *found;
        }
        let found = self.has_ciphertext(channel_id);
        cache
            .ciphertext
            .borrow_mut()
            .insert(channel_id.to_owned(), found);
        found
    }

    pub fn link_state(
        &self,
        target: &LinkTarget,
        now: Instant,
        cache: &DrawCache,
    ) -> LinkState<'_> {
        let fetch = target
            .linked_message_id()
            .map_or(LinkedFetch::Missing, |message_id| {
                self.linked_fetch(&target.channel_id, message_id, now)
            });
        self.link_state_with(target, &fetch, cache)
    }

    fn link_state_with(
        &self,
        target: &LinkTarget,
        fetch: &LinkedFetch,
        cache: &DrawCache,
    ) -> LinkState<'_> {
        let channel = self.store.channel(&target.channel_id);
        // 暗号化の扱いは、サーバーの `encrypted` だけで決めない（記録、`edm:` の名前、読み込み済みの
        // 暗号文の行）。
        let has_ciphertext = self.linked_ciphertext(&target.channel_id, cache);
        let encrypted = ChannelEncryption::of(
            channel,
            self.known_encrypted_channels.contains(&target.channel_id),
            has_ciphertext,
        )
        .treat_as_encrypted();
        // 記録を読めなかったときは、暗号ストアから読めるまで平文の本文を出さない。
        let check = if !self.known_encrypted_unreadable || self.known_encrypted_loaded {
            EncryptionCheck::Done
        } else if self.encryption.store().is_some() {
            EncryptionCheck::Waiting
        } else {
            EncryptionCheck::Stalled
        };
        links::resolve(
            target,
            channel,
            self.store.is_synced(&ShapeId::Channels),
            fetch,
            encrypted,
            check,
        )
    }

    pub(super) fn forward_view(&self, id: &str, now: Instant, cache: &DrawCache) -> LinkView {
        let state = match self.forwards.get(id, now) {
            None => LinkState::Loading,
            Some(source) => {
                if let Some(target) = source.target() {
                    if self.current.as_deref() == Some(&target.channel_id) {
                        return self.link_view(&target, now, cache);
                    }
                    let mut state = self.link_state_with(&target, &source.fetch, cache);
                    if let LinkState::Message { preview, .. } = &mut state
                        && matches!(preview.body, links::PreviewBody::Empty)
                    {
                        if source.nested {
                            preview.body = links::PreviewBody::Forwarded;
                        } else if source.attachments > 0 {
                            preview.body = links::PreviewBody::Attachments(source.attachments);
                        }
                    }
                    state
                } else if matches!(source.fetch, LinkedFetch::Missing) {
                    LinkState::Unavailable { message: true }
                } else {
                    LinkState::Failed
                }
            }
        };
        super::links::view(&state, &self.store)
    }

    /// リンク先の表示。同じ行き先は、1 回の描画で一度だけ解く。
    pub fn link_view(&self, target: &LinkTarget, now: Instant, cache: &DrawCache) -> LinkView {
        if let Some(view) = cache.views.borrow().get(target) {
            return view.clone();
        }
        let view = super::links::view(&self.link_state(target, now, cache), &self.store);
        cache
            .views
            .borrow_mut()
            .insert(target.clone(), view.clone());
        view
    }

    /// 本文のアプリ内リンクの表示と、取得の対象。
    pub fn body_links(&self, body: &str, now: Instant, cache: &DrawCache) -> BodyLinks {
        let mut result = BodyLinks::default();
        // このアプリのリンクは URL なので、ないことが分かる本文は調べない。
        if !body.contains("http") {
            return result;
        }
        let parsed = self.parsed_links.get(body, &self.api_base_url);
        for (_, target) in &parsed.embedded {
            result.embeds.push(self.link_view(target, now, cache));
        }
        result.targets = parsed.targets.clone();
        for (url, target) in &parsed.all {
            if let Some(label) = self.link_view(target, now, cache).inline {
                result.inline.insert(url.clone(), label);
            }
        }
        result
    }

    fn can_forward(&self, channel: &str, id: &str) -> bool {
        (!self.known_encrypted_unreadable || self.known_encrypted_loaded)
            && !self.is_pending_encrypt_dm(channel)
            && self
                .store
                .channel(channel)
                .is_some_and(|c| c.deleted_at.is_none())
            && !self.channel_encryption(channel).treat_as_encrypted()
            && self.store.message(channel, id).is_some_and(|m| {
                m.deleted_at.is_none() && m.ciphertext.is_none() && m.epoch.is_none()
            })
    }

    fn start_forward(&mut self) {
        let Some((channel, id)) = self.focused_message() else {
            self.notify("転送するメッセージを j / k で選んでください");
            return;
        };
        if !self.can_forward(&channel, &id) {
            self.notify("このメッセージは転送できません");
        } else if let Some(message) = self.store.message(&channel, &id) {
            self.mode = Mode::Forward(forwards::Form::new(message, self.forward_destinations()));
        }
    }

    fn can_forward_to(&self, channel: &electric::rows::Channel) -> bool {
        channel.deleted_at.is_none()
            && channel.archive_at.is_none()
            && self.store.is_member(&channel.id, &self.me.id)
            && (channel.posting_policy.as_deref() != Some("managers")
                || self.me.is_admin
                || channel.created_user_id.as_deref() == Some(&self.me.id))
            && !self.channel_encryption(&channel.id).treat_as_encrypted()
            && !self.is_pending_encrypt_dm(&channel.id)
    }

    fn forward_destinations(&self) -> Vec<forwards::Destination> {
        self.store
            .channels()
            .into_iter()
            .filter(|channel| self.can_forward_to(channel))
            .map(|channel| {
                forwards::Destination::new(
                    channel.id.clone(),
                    self.store.channel_label(channel, &self.me.id),
                )
            })
            .collect()
    }

    fn refresh_forward_destinations(&mut self) {
        if matches!(self.mode, Mode::Forward(_)) {
            let destinations = self.forward_destinations();
            if let Mode::Forward(form) = &mut self.mode {
                form.update_destinations(destinations);
            }
        }
    }

    fn on_forward_key(&mut self, key: KeyEvent, mut form: forwards::Form) {
        if form.sending {
            return;
        }
        match key.code {
            KeyCode::Esc if form.destination.is_some() => form.destination = None,
            KeyCode::Esc => {
                self.mode = Mode::Normal;
                return;
            }
            KeyCode::Up if form.destination.is_none() => form.index = form.index.saturating_sub(1),
            KeyCode::Down if form.destination.is_none() => {
                let last = form.results().len().saturating_sub(1);
                form.index = (form.index + 1).min(last);
            }
            KeyCode::Char(c) => form.edit(Some(&c.to_string())),
            KeyCode::Backspace => form.edit(None),
            KeyCode::Enter if form.destination.is_some() && newline_modifier(key) => {
                form.edit(Some("\n"));
            }
            KeyCode::Enter => {
                if let Some(destination) = &form.destination {
                    // 入力中に権限や暗号化状態が変わるため、送信時は最新の行で確認する。
                    if !self
                        .store
                        .channel(destination)
                        .is_some_and(|channel| self.can_forward_to(channel))
                        || form.selected().is_none_or(|d| &d.id != destination)
                        || !self.can_forward(
                            &form.source.channel_id,
                            form.source.message_id.as_deref().unwrap_or_default(),
                        )
                    {
                        self.notify("転送元と転送先を確認してください");
                        return;
                    }
                    let Some(content) = form
                        .content(&self.api_base_url)
                        .filter(|body| body.chars().count() <= 40000)
                    else {
                        self.notify("リンクとコメントは合わせて40000文字までです");
                        return;
                    };
                    let (api, tx, id, destination) = (
                        self.api.clone(),
                        self.app_tx.clone(),
                        form.request_id.clone(),
                        destination.clone(),
                    );
                    form.sending = true;
                    tokio::spawn(async move {
                        let ok = api
                            .send_message(&id, &destination, &content, None)
                            .await
                            .is_ok();
                        let _ = tx.send(AppEvent::ForwardSent(id, ok));
                    });
                } else if let Some(selected) = form.selected() {
                    form.destination = Some(selected.id.clone());
                    form.request_id = uuid::Uuid::new_v4().to_string();
                }
            }
            _ => {}
        }
        self.mode = Mode::Forward(form);
    }

    /// 選択中のメッセージのアプリ内リンクを開く。いくつもあれば、選ぶ画面を出す。
    fn open_link(&mut self) {
        let Some((channel_id, message_id)) = self.focused_message() else {
            self.notify("リンクを開くメッセージを j / k で選んでください");
            return;
        };
        let Some(message) = self.store.message(&channel_id, &message_id) else {
            return;
        };
        let encrypted = self.channel_encryption(&channel_id).treat_as_encrypted();
        let body = match self.decryptions.shown(message, encrypted) {
            Shown::Plain | Shown::BeforeEncryption if !links::replaces_content(message) => {
                message.content.as_str()
            }
            Shown::Decrypted { message, .. } => message.body.as_str(),
            _ => "",
        };
        let mut targets: Vec<LinkTarget> = Vec::new();
        for (_, target) in links::app_links(body, &self.api_base_url) {
            if !targets.contains(&target) {
                targets.push(target);
            }
        }
        if !encrypted {
            let now = Instant::now();
            for id in forwards::sources(message) {
                if let Some(target) = self
                    .forwards
                    .get(id, now)
                    .and_then(forwards::Source::target)
                    && !targets.contains(&target)
                {
                    targets.push(target);
                }
            }
        }
        match targets.len() {
            0 => {
                self.notify("このメッセージには、開けるチャンネル・メッセージのリンクがありません")
            }
            1 => self.follow_link(targets.swap_remove(0)),
            _ => self.mode = Mode::Links { targets, index: 0 },
        }
    }

    fn on_links_key(&mut self, key: KeyEvent, targets: Vec<LinkTarget>, mut index: usize) {
        match key.code {
            KeyCode::Esc | KeyCode::Char('q') => {
                self.mode = Mode::Normal;
                return;
            }
            KeyCode::Enter => {
                self.mode = Mode::Normal;
                if let Some(target) = targets.into_iter().nth(index) {
                    self.follow_link(target);
                }
                return;
            }
            KeyCode::Char('j') | KeyCode::Down => index = (index + 1).min(targets.len() - 1),
            KeyCode::Char('k') | KeyCode::Up => index = index.saturating_sub(1),
            _ => {}
        }
        self.mode = Mode::Links { targets, index };
    }

    /// リンクの行き先を開く。返信と `?thread=` のリンクはスレッドを開く。
    fn follow_link(&mut self, target: LinkTarget) {
        if self
            .store
            .channel(&target.channel_id)
            .is_none_or(|channel| channel.deleted_at.is_some())
        {
            self.notify(if target.linked_message_id().is_some() {
                "メッセージが見つかりません"
            } else {
                "チャンネルを表示できません"
            });
            return;
        }
        let same_channel = self.current.as_deref() == Some(target.channel_id.as_str());
        let Some(message_id) = target.linked_message_id().map(str::to_owned) else {
            // タイムラインへ移ると、同じチャンネルでも書きかけの返信の送り先がチャンネルになる。
            if self.reply_draft().is_some() {
                self.notify(REPLY_DRAFT_KEEPS_PLACE);
                return;
            }
            self.open_channel(target.channel_id);
            self.focus = Focus::Messages;
            return;
        };
        let now = Instant::now();
        // 削除したなど、見られないと分かったメッセージへは移動しない。
        if matches!(
            self.link_state(&target, now, &DrawCache::default()),
            LinkState::Unavailable { .. }
        ) {
            self.notify("メッセージが見つかりません");
            return;
        }
        let found_parent = match self.linked_fetch(&target.channel_id, &message_id, now) {
            LinkedFetch::Found(message) => Some(message.parent_id.clone()),
            _ => None,
        };
        let parent_unknown = found_parent.is_none();
        // 返信なら実際の親のスレッドを開く。`?thread=` だけのリンクは、そのスレッドを開く。`?message=` の行が
        // ルート投稿なら `?thread=` は使わず、行が分かるまでは `?thread=` を手がかりにする。
        let parent_id = match (found_parent, &target.message_id) {
            (Some(Some(parent_id)), _) => Some(parent_id),
            (_, None) => Some(message_id.clone()),
            (Some(None), Some(_)) => None,
            (None, Some(_)) => target.thread_id.clone(),
        };
        // 書きかけの返信の送り先が変わる移動はしない（チャンネルへの投稿などになってしまうため）。
        if self
            .reply_draft()
            .is_some_and(|root_id| !same_channel || parent_id.as_deref() != Some(root_id))
        {
            self.notify(REPLY_DRAFT_KEEPS_PLACE);
            return;
        }
        let hint_root = parent_id.clone().filter(|_| parent_unknown);
        // スレッドの親ではないメッセージへ移るときは、開いているスレッドを閉じる。
        if parent_id.is_none() && self.thread.is_some() {
            self.close_thread();
        }
        let channel_id = target.channel_id;
        self.open_search_result(global_search::Destination {
            channel_id: channel_id.clone(),
            message_id: message_id.clone(),
            parent_id,
        });
        // 開いたあとの同期済みの行で確かめられなければ（覚えていた結果や、止まった購読を取り直すときを含む）、
        // 行がそろった時点で、返信ならスレッドを開き、なければ知らせる。
        let confirmed = self.synced_channel(&channel_id)
            && self.store.message(&channel_id, &message_id).is_some();
        self.pending_link = (!confirmed).then_some(PendingLink {
            channel_id,
            message_id,
            hint_root,
            parent_unknown,
            follow: true,
        });
    }

    /// [`Self::follow_link`] で開いた行き先を、チャンネルの行がそろった時点で確かめる。
    fn follow_pending_link(&mut self, channel_id: &str) {
        if self
            .pending_link
            .as_ref()
            .is_none_or(|pending| pending.channel_id != channel_id)
            || !self.synced_channel(channel_id)
        {
            return;
        }
        let provisional = self.provisional_root();
        let Some(pending) = self.pending_link.take() else {
            return;
        };
        if pending.follow {
            self.show_linked_message(channel_id, pending.message_id, provisional.is_some());
        }
        // 仮のスレッドから切り替えず、実際にはスレッドでなければ閉じる（そこへは書き込ませない）。
        if let Some(root_id) = provisional
            && self
                .thread
                .as_ref()
                .is_some_and(|thread| thread.root_id == root_id)
            && !self.is_thread_root(channel_id, &root_id)
            && !self.writing_reply()
        {
            self.close_thread();
            if !pending.follow {
                self.notify("リンクで開いたスレッドが見つからないので閉じました");
            }
        }
    }

    /// 開いた行き先を、実際の親に合わせる。返信なら実際の親のスレッドを開く。`provisional` は、
    /// 手がかりで開いたスレッドを出しているか（そのときは、中で選ぶものを動かしていても合わせる）。
    fn show_linked_message(&mut self, channel_id: &str, message_id: String, provisional: bool) {
        let selected = match &self.thread {
            Some(thread) => thread.selected.as_deref(),
            None => self.selected.as_deref(),
        };
        let on_message = selected == Some(message_id.as_str());
        // 利用者がほかを選んだり、別のスレッドを開いたりしていたら、何もしない。
        if !on_message && !provisional {
            return;
        }
        let parent = self
            .store
            .message(channel_id, &message_id)
            .map(|message| message.parent_id.clone());
        match parent {
            // 行がそろっても見つからなければ、選ばずに知らせる。
            None => {
                if on_message {
                    match self.thread.as_mut() {
                        Some(thread) => thread.selected = None,
                        None => self.selected = None,
                    }
                }
                self.notify("メッセージが見つかりません");
            }
            // 返信なら、実際の親のスレッドを開く（`?thread=` が違っていても）。
            Some(Some(parent_id))
                if self
                    .thread
                    .as_ref()
                    .is_none_or(|thread| thread.root_id != parent_id) =>
            {
                if self.switching_would_move_draft() {
                    return;
                }
                if self.thread.is_none() {
                    self.selected = None;
                }
                self.open_search_result(global_search::Destination {
                    channel_id: channel_id.to_owned(),
                    message_id,
                    parent_id: Some(parent_id),
                });
            }
            // ルート投稿なのに、`?thread=` を手がかりに別のスレッドを開いていたら、タイムラインで選ぶ。
            Some(None)
                if self
                    .thread
                    .as_ref()
                    .is_some_and(|thread| thread.root_id != message_id) =>
            {
                if self.switching_would_move_draft() {
                    return;
                }
                self.close_thread();
                self.selected = Some(message_id);
                self.inner_scroll = 0;
            }
            Some(_) => {}
        }
    }

    /// 本同期が止まると、リンクの行き先は確かめられない。仮の表示をやめて、開き直せるようにする。
    /// 確かめている途中の行き先がなければ `false`。
    fn abandon_pending_link(&mut self, channel_id: &str) -> bool {
        if self
            .pending_link
            .as_ref()
            .is_none_or(|pending| pending.channel_id != channel_id)
        {
            return false;
        }
        let provisional = self.provisional_root();
        let Some(pending) = self.pending_link.take() else {
            return false;
        };
        if self.current.as_deref() != Some(channel_id) {
            return true;
        }
        match provisional {
            Some(_) if !self.writing_reply() => self.close_thread(),
            _ => {
                let selected = match self.thread.as_mut() {
                    Some(thread) => &mut thread.selected,
                    None => &mut self.selected,
                };
                if selected.as_deref() == Some(pending.message_id.as_str()) {
                    *selected = None;
                }
            }
        }
        true
    }

    /// 書きかけの返信があれば、そのスレッドの親。
    fn reply_draft(&self) -> Option<&str> {
        match &self.target {
            Target::Reply(root_id) if !self.composer.is_empty() => Some(root_id),
            _ => None,
        }
    }

    /// 返信を入力中か、書きかけているか。スレッドを閉じると送り先がチャンネルになる。
    fn writing_reply(&self) -> bool {
        matches!(self.target, Target::Reply(_))
            && (self.mode == Mode::Insert || !self.composer.is_empty())
    }

    /// あとから分かった行き先へ表示を切り替えると、書いている返信の送り先が画面とずれるか。ずれるなら知らせる。
    fn switching_would_move_draft(&mut self) -> bool {
        let writing = self.mode == Mode::Insert || self.reply_draft().is_some();
        if writing {
            self.notify("入力中の本文があるため、リンク先へは切り替えていません");
        }
        writing
    }

    /// 開いているチャンネルの `root_id` のスレッドが、リンクで開いたもので、実際の親をまだ確かめて
    /// いないか。スレッドの中で選んでいるメッセージには左右されない。
    fn thread_unconfirmed(&self, root_id: &str) -> bool {
        self.pending_link.as_ref().is_some_and(|pending| {
            pending.parent_unknown
                && self.current.as_ref() == Some(&pending.channel_id)
                && (pending.message_id == root_id || pending.hint_root.as_deref() == Some(root_id))
        })
    }

    /// 出しているスレッドが、まだ確かめていないものなら、その親。
    fn provisional_root(&self) -> Option<String> {
        self.thread
            .as_ref()
            .map(|thread| &thread.root_id)
            .filter(|root_id| self.thread_unconfirmed(root_id))
            .cloned()
    }

    /// `root_id` のスレッドが確かめられるまで待つ操作なら、知らせて `true` を返す。
    fn wait_for_link(&mut self, root_id: &str) -> bool {
        let waiting = self.thread_unconfirmed(root_id);
        if waiting {
            self.notify("リンク先を確認しています。少し待ってから操作してください");
        }
        waiting
    }

    /// 利用者が自分で移動した。手がかりで開いたスレッドを出したままでなければ、このあと行き先が
    /// 分かっても表示を切り替えない。確かめていないスレッドへの書き込みは、分かるまで止めたままにする。
    fn stop_following_link(&mut self) {
        if self.provisional_root().is_none()
            && let Some(pending) = &mut self.pending_link
        {
            pending.follow = false;
        }
    }

    /// 読み込んでいる行で、`root_id` がスレッドの親と分かるか。親が削除されていても、返信があれば親とする。
    fn is_thread_root(&self, channel_id: &str, root_id: &str) -> bool {
        self.store
            .message(channel_id, root_id)
            .is_some_and(|message| message.parent_id.is_none())
            || !self.store.replies(channel_id, root_id).is_empty()
    }

    fn on_search_key(&mut self, key: KeyEvent, mut query: String) {
        match key.code {
            KeyCode::Esc => self.mode = Mode::Normal,
            KeyCode::Enter => {
                self.mode = Mode::Normal;
                if let Some(index) = self.search_matches(&query).first().copied() {
                    self.sidebar_index = index;
                    self.activate_sidebar();
                }
            }
            KeyCode::Backspace => {
                query.pop();
                self.mode = Mode::Search(query);
            }
            KeyCode::Char(ch) => {
                query.push(ch);
                self.mode = Mode::Search(query);
            }
            _ => {}
        }
    }

    fn on_react_key(&mut self, key: KeyEvent, message_id: String, mut input: String) {
        match key.code {
            KeyCode::Esc => self.mode = Mode::Normal,
            KeyCode::Enter => {
                self.mode = Mode::Normal;
                match resolve_emoji(&input) {
                    Some(emoji) => self.toggle_reaction(message_id, emoji),
                    None => self.notify(format!("絵文字が見つかりません: {input}")),
                }
            }
            KeyCode::Backspace => {
                input.pop();
                self.mode = Mode::React { message_id, input };
            }
            KeyCode::Char(ch) => {
                input.push(ch);
                self.mode = Mode::React { message_id, input };
            }
            _ => {}
        }
    }

    /// 自分がすでに付けた絵文字なら外し、そうでなければ付ける。
    fn toggle_reaction(&mut self, message_id: String, emoji: String) {
        if !self.can_change_message(&message_id) {
            return;
        }
        let Some(channel_id) = self.current.clone() else {
            return;
        };
        let mine = self
            .store
            .reaction_groups(&channel_id, &message_id, &self.me.id)
            .iter()
            .any(|group| group.emoji == emoji && group.mine);
        let api = self.api.clone();
        if mine {
            self.spawn_api("リアクションの取り消し", async move {
                api.remove_reaction(&message_id, &emoji).await
            });
        } else {
            let id = uuid::Uuid::new_v4().to_string();
            self.spawn_api("リアクション", async move {
                api.add_reaction(&id, &message_id, &emoji).await
            });
        }
    }

    /// サイドバーで選択中のチャンネル。スレッド選択中はその親チャンネル。
    fn selected_sidebar_channel(&self) -> Option<String> {
        match self.focus {
            Focus::Sidebar => self
                .sidebar_items()
                .get(self.sidebar_index)
                .and_then(|item| match item {
                    SidebarItem::Channel(id) | SidebarItem::Pinned(id) => Some(id.clone()),
                    SidebarItem::Thread { channel_id, .. } => Some(channel_id.clone()),
                    SidebarItem::MoreThreads { .. } | SidebarItem::SelfDm => None,
                }),
            _ => self.current.clone(),
        }
    }

    /// ピン留めの版を取り直す。起動時と、409 のあとに使う。
    fn refresh_pin_version(&self) {
        let api = self.api.clone();
        let tx = self.app_tx.clone();
        tokio::spawn(async move {
            if let Ok(pins) = api.channel_pins().await {
                let _ = tx.send(AppEvent::PinsVersion(pins.version));
            }
        });
    }

    /// 表示するピン留めの並び。Store の並びに、応答待ちの操作を重ねる。ピン留めはサーバーと同じく
    /// 末尾に足し、解除はすぐ外す。
    fn shown_pinned_ids(&self) -> Vec<String> {
        let mut ids: Vec<String> = self
            .store
            .pinned_channels()
            .into_iter()
            .map(|pin| pin.channel_id.clone())
            .filter(|id| {
                self.pin_pending
                    .get(id)
                    .is_none_or(|pending| pending.pinned)
            })
            .collect();
        let mut added: Vec<(&String, u64)> = self
            .pin_pending
            .iter()
            .filter(|(id, pending)| pending.pinned && !ids.contains(id))
            .map(|(id, pending)| (id, pending.op))
            .collect();
        added.sort_by_key(|(_, op)| *op);
        ids.extend(added.into_iter().map(|(id, _)| id.clone()));
        ids
    }

    /// 選択中のチャンネルのピン留めを切り替える。409 のときは最新の版で 1 回やり直す。
    /// 応答を待たずにサイドバーへ反映し、失敗したら元に戻す。
    fn toggle_pin(&mut self) {
        let Some(channel_id) = self.selected_sidebar_channel() else {
            self.notify("チャンネルを選んでください");
            return;
        };
        let pinned = match self.pin_pending.get(&channel_id) {
            Some(pending) => pending.pinned,
            None => self.store.is_pinned(&channel_id),
        };
        if !pinned && let Some(channel) = self.store.channel(&channel_id) {
            // アーカイブ中・削除済みは新しくピン留めできない。サーバーと同じ条件を
            // 先に確かめ、押しただけで API を送らない。ピン済みなら解除できる。
            // チャンネル行がまだ届いていない場合は、同期前の有効な操作を誤って
            // 拒否しないよう、サーバーの判定に任せる。
            if channel.deleted_at.is_some() {
                self.notify("削除済みのチャンネルはピン留めできません");
                return;
            }
            if channel.archive_at.is_some() {
                self.notify("アーカイブ中のチャンネルはピン留めできません");
                return;
            }
            // `channel_user` の初回同期前は、未参加と「まだ届いていない」を区別できない。
            // 同期済みのときだけゲストの未参加を理由に止める。
            let is_guest = self
                .store
                .user(&self.me.id)
                .is_some_and(|user| user.is_guest);
            if is_guest
                && self.store.is_synced(&ShapeId::Users)
                && self.store.is_synced(&ShapeId::ChannelUsers)
                && !self.store.is_member(&channel_id, &self.me.id)
            {
                self.notify("ゲストは参加していない公開チャンネルをピン留めできません");
                return;
            }
        }
        self.pin_op_seq += 1;
        let op = self.pin_op_seq;
        self.pin_pending.insert(
            channel_id.clone(),
            PendingPin {
                pinned: !pinned,
                op,
                settled: false,
            },
        );
        let api = self.api.clone();
        let tx = self.app_tx.clone();
        let version = self.pin_version;
        self.spawn_api(
            if pinned {
                "ピン留めの解除"
            } else {
                "ピン留め"
            },
            async move {
                let outcome = Self::pin_write(&api, &tx, &channel_id, pinned, version).await;
                let _ = tx.send(AppEvent::PinFinished {
                    channel_id,
                    op,
                    succeeded: outcome.is_ok(),
                });
                outcome
            },
        );
    }

    /// ピン留め・解除を送る。409 のときは最新の版で 1 回やり直す。
    async fn pin_write(
        api: &ApiClient,
        tx: &mpsc::UnboundedSender<AppEvent>,
        channel_id: &str,
        pinned: bool,
        version: i64,
    ) -> anyhow::Result<()> {
        let result = if pinned {
            api.unpin_channel(channel_id, version).await
        } else {
            api.pin_channel(channel_id, version).await
        };
        match result {
            Ok(version) => {
                let _ = tx.send(AppEvent::PinsVersion(version));
                Ok(())
            }
            Err(err) if ApiError::has_code(&err, "CHANNEL_PINS_CONFLICT") => {
                let latest = api.channel_pins().await?;
                let version = if pinned {
                    api.unpin_channel(channel_id, latest.version).await?
                } else {
                    api.pin_channel(channel_id, latest.version).await?
                };
                let _ = tx.send(AppEvent::PinsVersion(version));
                Ok(())
            }
            Err(err) => Err(err),
        }
    }

    /// 選択中のピン留めを `delta` だけ動かす。409 のときは最新の版で 1 回やり直し、
    /// 相手が先に解除していたら復活させない。
    fn move_pinned(&mut self, delta: isize) {
        let selected = match self.focus {
            Focus::Sidebar => match self.sidebar_items().get(self.sidebar_index) {
                Some(SidebarItem::Pinned(id)) => id.clone(),
                _ => {
                    self.notify("ピン留めを選んでください");
                    return;
                }
            },
            _ => return,
        };
        let ids: Vec<String> = self
            .store
            .pinned_channels()
            .into_iter()
            .filter(|pin| {
                self.store.channel(&pin.channel_id).is_some_and(|channel| {
                    channel.deleted_at.is_none() && channel.archive_at.is_none()
                })
            })
            .map(|pin| pin.channel_id.clone())
            .collect();
        let Some(index) = ids.iter().position(|id| id == &selected) else {
            return;
        };
        let target = (index as isize + delta).clamp(0, ids.len() as isize - 1) as usize;
        if target == index {
            return;
        }
        let mut order = ids;
        order.remove(index);
        order.insert(target, selected.clone());
        let moved = selected.clone();
        let api = self.api.clone();
        let tx = self.app_tx.clone();
        let version = self.pin_version;
        self.spawn_api("ピン留めの並び替え", async move {
            match api.reorder_channel_pins(&order, version).await {
                Ok(version) => {
                    let _ = tx.send(AppEvent::PinsVersion(version));
                    Ok(())
                }
                Err(err) if ApiError::has_code(&err, "CHANNEL_PINS_CONFLICT") => {
                    let latest = api.channel_pins().await?;
                    let _ = tx.send(AppEvent::PinsVersion(latest.version));
                    let latest_active: Vec<String> = latest
                        .pins
                        .iter()
                        .filter(|pin| !pin.archived)
                        .map(|pin| pin.channel_id.clone())
                        .collect();
                    if !latest_active.contains(&moved) {
                        return Err(anyhow::anyhow!(
                            "別の端末でピン留めが解除またはアーカイブされたため、並びを変えませんでした"
                        ));
                    }
                    // ほかの端末が追加したピンは落とさず、最新の有効なピンの上で
                    // 動かした項目だけを、意図した並びの隣を目印に入れ直す。
                    let next = merge_pinned_order(&order, &moved, &latest_active);
                    let version = api.reorder_channel_pins(&next, latest.version).await?;
                    let _ = tx.send(AppEvent::PinsVersion(version));
                    Ok(())
                }
                Err(err) => Err(err),
            }
        });
    }

    /// チャンネル名・スレッド名に `query` を含む行の添字。
    pub fn search_matches(&self, query: &str) -> Vec<usize> {
        let query = query.to_lowercase();
        self.sidebar_items()
            .iter()
            .enumerate()
            .filter(|(_, item)| {
                let label = match item {
                    SidebarItem::Channel(id) | SidebarItem::Pinned(id) => self
                        .store
                        .channel(id)
                        .map(|channel| self.store.channel_label(channel, &self.me.id))
                        .unwrap_or_default(),
                    SidebarItem::MoreThreads { .. } => return false,
                    SidebarItem::SelfDm => SELF_DM_LABEL.to_string(),
                    SidebarItem::Thread { channel_id, id, .. } => self
                        .thread_content(channel_id, id)
                        .unwrap_or_default()
                        .to_owned(),
                };
                label.to_lowercase().contains(&query)
            })
            .map(|(index, _)| index)
            .collect()
    }

    fn cycle_focus(&mut self, forward: bool) {
        let mut order = vec![Focus::Sidebar, Focus::Messages];
        if self.thread.is_some() {
            order.push(Focus::Thread);
        }
        let index = order
            .iter()
            .position(|focus| *focus == self.focus)
            .unwrap_or(0);
        let next = if forward {
            (index + 1) % order.len()
        } else {
            (index + order.len() - 1) % order.len()
        };
        self.focus = order[next];
    }

    fn move_selection(&mut self, delta: isize) {
        match self.focus {
            Focus::Sidebar => {
                let len = self.sidebar_items().len();
                self.sidebar_index = step(Some(self.sidebar_index), delta, len).unwrap_or(0);
            }
            Focus::Messages => {
                let Some(channel_id) = self.current.clone() else {
                    return;
                };
                let ids: Vec<String> = self
                    .store
                    .root_messages(&channel_id)
                    .iter()
                    .map(|message| message.id.clone())
                    .collect();
                self.selected = move_id(&ids, self.selected.as_deref(), delta);
                self.inner_scroll = 0;
            }
            Focus::Thread => {
                let (Some(channel_id), Some(thread)) = (self.current.clone(), self.thread.as_mut())
                else {
                    return;
                };
                // 親が削除されて描かれないときは、候補を描いている返信だけにする（見えない親を選ばない）。
                let mut ids: Vec<String> = self
                    .store
                    .message(&channel_id, &thread.root_id)
                    .map(|root| root.id.clone())
                    .into_iter()
                    .collect();
                ids.extend(
                    self.store
                        .replies(&channel_id, &thread.root_id)
                        .iter()
                        .map(|message| message.id.clone()),
                );
                thread.selected = move_id(&ids, thread.selected.as_deref(), delta);
                thread.inner_scroll = 0;
            }
        }
    }

    /// ペインより長いメッセージの中を動かす。行き過ぎは描画時に詰める。
    fn scroll_inside(&mut self, down: bool) {
        let inner = match self.focus {
            Focus::Messages if self.selected.is_some() => &mut self.inner_scroll,
            Focus::Thread => match self.thread.as_mut() {
                Some(thread) if thread.selected.is_some() => &mut thread.inner_scroll,
                _ => return,
            },
            _ => return,
        };
        *inner = if down {
            inner.saturating_add(INNER_SCROLL_STEP)
        } else {
            inner.saturating_sub(INNER_SCROLL_STEP)
        };
    }

    fn activate(&mut self) {
        let root_id = match self.focus {
            Focus::Sidebar => {
                self.activate_sidebar();
                return;
            }
            Focus::Messages => self.selected.clone(),
            Focus::Thread => self.thread.as_ref().and_then(|thread| {
                thread
                    .selected
                    .as_ref()
                    .filter(|id| {
                        self.current
                            .as_deref()
                            .is_some_and(|channel| !self.store.replies(channel, id).is_empty())
                    })
                    .cloned()
            }),
        };
        if let Some(root_id) = root_id {
            self.typing_poll.wake();
            // 一覧にないスレッドを開くと、その下に一時の行が増えるので、カーソルは同じ行に残す。
            let selected = self.selected_sidebar_item();
            self.thread = Some(ThreadView {
                root_id,
                selected: None,
                scroll: 0,
                inner_scroll: 0,
            });
            self.restore_sidebar_selection(selected);
            self.focus = Focus::Thread;
            self.stop_following_link();
        }
    }

    fn activate_sidebar(&mut self) {
        match self.selected_sidebar_item() {
            Some(SidebarItem::Channel(channel_id) | SidebarItem::Pinned(channel_id)) => {
                // カーソルは `open_channel` が、押した行に残す。
                self.open_channel(channel_id);
                self.focus = Focus::Messages;
            }
            Some(SidebarItem::Thread {
                channel_id,
                id,
                pinned,
            }) => {
                self.open_channel(channel_id);
                self.thread = Some(ThreadView {
                    root_id: id.clone(),
                    selected: None,
                    scroll: 0,
                    inner_scroll: 0,
                });
                // 開いた行（ピン留めの下か通常の一覧か）に、カーソルを残す。
                self.restore_sidebar_selection(Some(SidebarItem::Thread {
                    channel_id: self.current.clone().unwrap_or_default(),
                    id: id.clone(),
                    pinned,
                }));
                self.focus = Focus::Thread;
                self.poll_typing();
            }
            Some(SidebarItem::MoreThreads { archived }) => self.fetch_thread_page(
                archived,
                self.thread_failed_append[usize::from(archived)].unwrap_or(true),
            ),
            Some(SidebarItem::SelfDm) => {
                self.create_self_dm(false);
            }
            None => {}
        }
        self.stop_following_link();
    }

    /// 作成したチャンネルの暗号化の記録と、開く場合は移動。
    fn finish_created(
        &mut self,
        channel_id: String,
        channel_name: &str,
        requested_encryption: bool,
        encrypted: bool,
        open: bool,
    ) {
        if encrypted {
            if self.known_encrypted_channels.insert(channel_id.clone()) {
                let _ = self.record_encrypted(&channel_id);
                self.unrecorded_encrypted.insert(channel_id.clone());
            }
        } else if requested_encryption || channel_name.starts_with("edm:") {
            // 暗号化を求めたのに平文が返った、または `edm:` 名なのに平文が返った（格下げ）。
            // このプロセスのあいだは送らない。
            self.known_encrypted_channels.insert(channel_id.clone());
            self.notify(e2ee_chat::DOWNGRADED);
        }
        if open {
            self.focus = Focus::Messages;
            self.open_channel(channel_id);
        }
    }

    /// 自分自身との DM を作る（あれば返る）。作れたら `AppEvent::Created` で開く。
    fn create_self_dm(&mut self, encrypted: bool) -> u64 {
        // 選んだ時点で、重複の判定より先に、直前のチャンネルへの入力・送信を止める。
        self.self_dm_pending = true;
        // 要求は毎回送る（サーバーは同じ DM を返す）。最後に選んだ要求の応答だけが開く。
        self.create_seq += 1;
        let seq = self.create_seq;
        let (self_plain_name, _) = self.one_to_one_dm_names(&self.me.id);
        let encrypt_dm_gen = self.dm_encrypt_gen(&self_plain_name);
        let api = self.api.clone();
        let tx = self.app_tx.clone();
        let ids = vec![self.me.id.clone()];
        tokio::spawn(async move {
            let _ = tx.send(match api.create_dm(&ids, encrypted).await {
                Ok((channel, _)) => AppEvent::SelfDmCreated {
                    seq,
                    channel_id: channel.id,
                    channel_name: channel.channel_name,
                    requested_encryption: encrypted,
                    encrypted: channel.encrypted,
                    encrypt_dm_gen,
                },
                Err(err) => AppEvent::SelfDmFailed {
                    seq,
                    definite_rejection: crate::http::ApiError::status_of(&err)
                        .is_some_and(|status| status.is_client_error()),
                    message: e2ee_chat::create_error(&err),
                },
            });
        });
        seq
    }

    pub fn open_channel(&mut self, channel_id: String) {
        self.self_dm_pending = false;
        // 利用者が明示的にチャンネルを開いたら、それ以前に要求した作成の応答では移動しない。
        self.create_seq += 1;
        // 別チャンネルの、一覧にないスレッドを閲覧中は、一時の行（ピン留めの下を含む）が出ている。
        // チャンネルを開くとスレッドが閉じてその行が消え、添字がずれるので、カーソルは同じ行に残す。
        let selected = self.selected_sidebar_item();
        if self.current.as_deref() != Some(channel_id.as_str()) {
            self.notice_since.clear();
            let previous: Vec<_> = self
                .subscriptions
                .keys()
                .filter(|id| matches!(id, ShapeId::Messages(_) | ShapeId::Reactions(_)))
                .cloned()
                .collect();
            for id in previous {
                if let Some(task) = self.subscriptions.remove(&id) {
                    task.abort();
                }
                if let ShapeId::Messages(channel_id) = &id {
                    self.message_resync_counts.remove(channel_id);
                }
                self.store.apply(
                    &id,
                    Batch {
                        reset: true,
                        ..Default::default()
                    },
                );
            }
            self.stop_typing();
            self.typing.clear();
            self.typing_poll.wake();
            self.selected = None;
            self.scroll = 0;
            self.thread = None;
            self.pending_link = None;
            // 補完で選んだ App と暗号化の案内は、そのチャンネルのもの。
            self.command_choice = None;
            self.encrypted_command = Default::default();
            // 編集中の本文は元のメッセージのものなので、別のチャンネルへは持ち越さない。
            if matches!(self.target, Target::Edit(_)) {
                self.replace_composer(new_composer());
            }
            self.target = Target::Channel;
        }
        self.subscribe(ShapeId::Messages(channel_id.clone()));

        self.current = Some(channel_id.clone());
        self.restore_sidebar_selection(selected);
        self.poll_typing();
        self.verify_uncertain_dm_encryption(&channel_id);
    }

    /// 暗号化の切り替え結果が不明な DM を開き直したとき、主 DB への読み取り専用照会
    /// （`GET /api/channels/{id}`）で実際の暗号化状態を確認する。退出済みの相手を再参加させず、
    /// Electric の遅延による平文誤判定を避ける。
    fn verify_uncertain_dm_encryption(&mut self, channel_id: &str) {
        let channel_name = self
            .store
            .channel(channel_id)
            .map(|channel| channel.channel_name.clone());
        let is_uncertain = self.is_uncertain_encrypt_dm(channel_id, channel_name.as_deref());
        let Some(plain_name) = channel_name.filter(|name| name.starts_with("dm:")) else {
            return;
        };
        let check_gen = self.dm_encrypt_gen(&plain_name);
        if !is_uncertain || self.checking_encrypt_dms.get(channel_id) == Some(&check_gen) {
            return;
        }
        let has_in_flight = self.in_flight_encrypt_dms.values().any(|pending| {
            pending.channel_id.as_deref() == Some(channel_id) || pending.plain_name == plain_name
        });
        if has_in_flight {
            return;
        }
        self.checking_encrypt_dms
            .insert(channel_id.to_owned(), check_gen);
        let api = self.api.clone();
        let tx = self.app_tx.clone();
        let channel_id = channel_id.to_owned();
        tokio::spawn(async move {
            let result = match api.channel(&channel_id).await {
                Ok(channel) => Ok((channel.id, channel.channel_name, channel.encrypted)),
                Err(err) => Err(err.to_string()),
            };
            let _ = tx.send(AppEvent::DmEncryptionChecked {
                channel_id,
                plain_name,
                check_gen,
                result,
            });
        });
    }

    fn back(&mut self) {
        match self.focus {
            Focus::Thread => self.close_thread(),
            Focus::Messages if self.selected.is_some() => self.selected = None,
            Focus::Messages => self.focus = Focus::Sidebar,
            Focus::Sidebar => {}
        }
    }

    /// スレッドを閉じる。返信を書きかけていたら、送り先をチャンネルに戻す。
    fn close_thread(&mut self) {
        self.typing_poll.wake();
        // 一覧にないスレッドを閉じると、その下の一時の行が消えるので、カーソルは同じ行に残す。
        let selected = self.selected_sidebar_item();
        self.thread = None;
        self.restore_sidebar_selection(selected);
        self.focus = Focus::Messages;
        if matches!(self.target, Target::Reply(_)) {
            self.target = Target::Channel;
        }
        self.stop_following_link();
    }

    /// 送り先はフォーカスで決める。スレッドを見ているときは返信になる。
    fn start_compose(&mut self) {
        if self.self_dm_pending {
            self.notify(
                "自分との DM を開けていません。もう一度選ぶか、ほかのチャンネルを開いてください",
            );
            return;
        }
        let Some(channel_id) = self.current.clone() else {
            self.notify("先にチャンネルを開いてください");
            return;
        };
        if self
            .store
            .channel(&channel_id)
            .is_some_and(|c| c.archive_at.is_some())
        {
            self.notify("アーカイブされたチャンネルには投稿できません");
            return;
        }
        // 書きかけの編集 (送信に失敗して戻ったものを含む) は、編集のまま続ける。
        if matches!(self.target, Target::Edit(_)) && !self.composer.is_empty() {
            self.mode = Mode::Insert;
            self.sync_command_menu();
            return;
        }
        // リンクで開いたスレッドは、行がそろうまで実際の親が分からないので、返信を書き始めない。
        if self.focus == Focus::Thread && self.provisional_root().is_some() {
            self.notify("リンク先を確認しています。少し待ってから返信してください");
            return;
        }
        let target = match (&self.thread, self.focus) {
            (Some(thread), Focus::Thread) => Target::Reply(thread.root_id.clone()),
            _ => Target::Channel,
        };
        if matches!(self.target, Target::Edit(_)) || self.target != target {
            if matches!(self.target, Target::Edit(_)) {
                self.replace_composer(new_composer());
            }
            self.target = target;
        }
        self.mode = Mode::Insert;
        // 書きかけのコマンドがあれば、次のキーを待たずに補完を出す。
        self.sync_command_menu();
    }

    /// 保存した失敗の本文を新しい順に1件、送り先のチャンネルを開いて入力欄に戻す。
    fn restore_failed_draft(&mut self) {
        if self.failed_drafts.is_empty() {
            self.notify("送れなかった本文はありません");
            return;
        }
        if !self.composer.is_empty() {
            self.notify("書きかけの下書きがあります。送信するか消してから戻してください");
            return;
        }
        // 開いているチャンネルのものを優先する。
        let index = self
            .failed_drafts
            .iter()
            .rposition(|draft| self.current.as_deref() == Some(draft.channel_id.as_str()))
            .unwrap_or(self.failed_drafts.len() - 1);
        let draft = self.failed_drafts.remove(index);
        if self.current.as_deref() != Some(draft.channel_id.as_str()) {
            self.open_channel(draft.channel_id);
            self.focus = Focus::Messages;
        }
        self.replace_composer(composer_with(&draft.content));
        self.set_edit_base(&draft.target, draft.edit_base);
        self.target = draft.target;
        self.command_choice = draft.command;
        self.mode = Mode::Insert;
        self.sync_command_menu();
    }

    /// 戻した下書きの、編集を始めたときの版を入力欄に戻す（ほかの下書きの版で確かめないため）。
    fn set_edit_base(&mut self, target: &Target, edit_base: Option<u64>) {
        self.edit_base = match (target, edit_base) {
            (Target::Edit(message_id), Some(revision)) => Some((message_id.clone(), revision)),
            _ => None,
        };
    }

    /// フォーカス中のペインで選択しているメッセージ。
    pub fn focused_message(&self) -> Option<(String, String)> {
        let channel_id = self.current.clone()?;
        let message_id = match self.focus {
            Focus::Thread => self.thread.as_ref()?.selected.clone()?,
            Focus::Messages => self.selected.clone()?,
            Focus::Sidebar => return None,
        };
        Some((channel_id, message_id))
    }

    fn start_edit(&mut self) {
        let Some((channel_id, message_id)) = self.focused_message() else {
            return;
        };
        if !self.can_change_message(&message_id) {
            return;
        }
        let Some(message) = self.store.message(&channel_id, &message_id) else {
            return;
        };
        if message.user_id != self.me.id {
            self.notify("自分のメッセージだけを編集できます");
            return;
        }
        // 暗号化チャンネルでは、復号できた最新の版の本文を編集する（#361）。暗号化前の平文の
        // メッセージは編集できない（サーバーも 409 `E2EE_LEGACY_IMMUTABLE` で拒否する。#367）。
        let encrypted = self.channel_encryption(&channel_id).treat_as_encrypted();
        let body = match self.decryptions.shown(message, encrypted) {
            Shown::Plain => message.content.clone(),
            Shown::BeforeEncryption => {
                self.notify("暗号化前のメッセージは編集できません");
                return;
            }
            Shown::Decrypted { warning: None, .. } => match self.decryptions.editable(message) {
                Some((decrypted, revision)) => {
                    // 編集を始めた版を覚え、送るときに版が進んでいたら送らない（別の端末の編集を、
                    // 古い版から作った本文で上書きしないため）。
                    self.edit_base = Some((message_id.clone(), revision));
                    decrypted.body.clone()
                }
                None => return,
            },
            Shown::Decrypted { .. } | Shown::Undecryptable(_) => {
                self.notify("復号できていないメッセージは編集できません");
                return;
            }
        };
        // 編集は入力欄を本文で置き換えるので、書きかけの下書きがあれば始めない。
        if !matches!(self.target, Target::Edit(_)) && !self.composer.is_empty() {
            self.notify("書きかけの下書きがあります。送信するか消してから編集してください");
            return;
        }
        self.replace_composer(composer_with(&body));
        self.target = Target::Edit(message_id);
        self.mode = Mode::Insert;
    }

    fn confirm_delete(&mut self) {
        let Some((channel_id, message_id)) = self.focused_message() else {
            return;
        };
        if !self.can_change_message(&message_id) {
            return;
        }
        if self
            .store
            .message(&channel_id, &message_id)
            .is_some_and(|message| message.user_id == self.me.id)
        {
            self.mode = Mode::ConfirmDelete { message_id };
        } else {
            self.notify("自分のメッセージだけを削除できます");
        }
    }

    /// サイドバーでは選択中のチャンネル、それ以外では開いているチャンネルを対象にする。
    fn join_or_leave(&mut self, join: bool) {
        let thread_target = match self.focus {
            Focus::Thread => self
                .thread
                .as_ref()
                .map(|thread| (self.current.clone(), thread.root_id.clone())),
            Focus::Sidebar => match self.sidebar_items().get(self.sidebar_index) {
                Some(SidebarItem::Thread { channel_id, id, .. }) => {
                    Some((Some(channel_id.clone()), id.clone()))
                }
                _ => None,
            },
            _ => None,
        };
        if let Some((channel_id, id)) = thread_target {
            if self.wait_for_link(&id) {
                return;
            }
            let archived = channel_id
                .as_deref()
                .is_some_and(|ch| self.thread_is_archived(ch, &id));
            let api = self.api.clone();
            let tx = self.app_tx.clone();
            self.spawn_api("スレッドの参加・退出", async move {
                if join {
                    let reopened = if archived {
                        // アーカイブ済みスレッドへの参加は先に再Openしてから参加する。
                        api.unarchive_thread(&id).await?;
                        Some(id.clone())
                    } else {
                        None
                    };
                    api.join_thread(&id).await?;
                    let _ = tx.send(AppEvent::ThreadsChanged { reopened });
                } else {
                    api.leave_thread(&id).await?;
                    let _ = tx.send(AppEvent::ThreadLeft(id));
                }
                Ok(())
            });
            return;
        }
        let channel_id = match self.focus {
            Focus::Sidebar => self
                .sidebar_items()
                .get(self.sidebar_index)
                .and_then(|item| match item {
                    SidebarItem::Channel(id) | SidebarItem::Pinned(id) => Some(id.clone()),
                    SidebarItem::Thread { channel_id, .. } => Some(channel_id.clone()),
                    SidebarItem::MoreThreads { .. } | SidebarItem::SelfDm => None,
                }),
            _ => self.current.clone(),
        };
        let Some(channel_id) = channel_id else {
            return;
        };
        let api = self.api.clone();
        let tx = self.app_tx.clone();
        if join {
            self.spawn_api("参加", async move {
                api.join_channel(&channel_id).await?;
                let _ = tx.send(AppEvent::ThreadsChanged { reopened: None });
                Ok(())
            });
        } else {
            self.spawn_api("退出", async move {
                api.leave_channel(&channel_id).await?;
                let _ = tx.send(AppEvent::ThreadsChanged { reopened: None });
                Ok(())
            });
        }
    }

    fn notification_level_label(level: NotificationLevel) -> &'static str {
        match level {
            NotificationLevel::All => "すべての投稿",
            NotificationLevel::Mentions => "メンション",
            NotificationLevel::Mute => "メンション以外を通知しない",
        }
    }

    fn next_notification_level(level: NotificationLevel) -> NotificationLevel {
        match level {
            NotificationLevel::All => NotificationLevel::Mentions,
            NotificationLevel::Mentions => NotificationLevel::Mute,
            NotificationLevel::Mute => NotificationLevel::All,
        }
    }

    /// 開いているチャンネルの通知レベルを all → mentions → mute の順に変える。
    /// 通知設定の Shape が新しい値を届けるので、書き込みのあとに取得はしない。
    /// Shape が古くても選んだ値から次を計算するため、連続操作で同じ値を送らない。
    fn cycle_notification_level(&mut self) {
        let Some(channel_id) = self.current.clone() else {
            return;
        };
        // 自分の設定行が届いていないと store は既定値を返すだけなので、実際の設定から
        // 循環できない。行が届くまで操作を止め、誤った値を送らないようにする。
        if self
            .store
            .notification_setting(&channel_id, &self.me.id)
            .is_none()
        {
            self.notify("通知設定を読み込み中です。少し待ってからもう一度押してください");
            return;
        }
        // 未完了の操作がなく、かつ選択値が解除されていれば、他端末の変更が Shape で
        // 同期済みの値を失敗時の戻り先にする。選択値が残っている間は Shape が保存済みの
        // 値に追いついていないので、Store で上書きすると直近の PATCH 成功値を失う。
        if self
            .notification_level_in_flight
            .get(&channel_id)
            .copied()
            .unwrap_or(0)
            == 0
            && !self.notification_level_selected.contains_key(&channel_id)
        {
            self.notification_level_confirmed.insert(
                channel_id.clone(),
                self.store.notification_level(&channel_id, &self.me.id),
            );
        }
        let previous = self
            .notification_level_selected
            .get(&channel_id)
            .copied()
            .unwrap_or_else(|| self.store.notification_level(&channel_id, &self.me.id));
        let next = Self::next_notification_level(previous);
        // 初期値は Store の値（届いている設定行）。以降は成功した値だけを確定値にする。
        if !self.notification_level_confirmed.contains_key(&channel_id) {
            let initial = self.store.notification_level(&channel_id, &self.me.id);
            self.notification_level_confirmed
                .insert(channel_id.clone(), initial);
        }
        let api = self.api.clone();
        let tx = self.app_tx.clone();
        // 連打しても入力順に PATCH が届くよう、チャンネルごとにロックを取ってから送る。
        // ロックの取得はタスクの中で行い、キー操作を待たせない（Mutex は待ち順が公平）。
        let lock = self
            .notification_level_locks
            .entry(channel_id.clone())
            .or_default()
            .clone();
        let label = format!("通知を {} にしました", Self::notification_level_label(next));
        let op_id = self.notification_level_next_op_id;
        self.notification_level_next_op_id += 1;
        self.notification_level_latest_op
            .insert(channel_id.clone(), op_id);
        *self
            .notification_level_in_flight
            .entry(channel_id.clone())
            .or_default() += 1;
        self.notification_level_pending
            .insert(channel_id.clone(), next);
        self.notification_level_selected
            .insert(channel_id.clone(), next);
        self.spawn_api("通知設定の変更", async move {
            let _guard = lock.lock().await;
            let result = api.set_channel_notification_level(&channel_id, next).await;
            let succeeded = result.is_ok();
            let _ = tx.send(AppEvent::NotificationLevelFinished {
                channel_id: channel_id.clone(),
                level: next,
                op_id,
                succeeded,
            });
            result?;
            let _ = tx.send(AppEvent::Notice(label));
            Ok(())
        });
    }

    /// チャンネルの暗号化の扱い（docs/e2ee.md の「暗号化の格下げを防ぐ」）。一度 `encrypted = true` を
    /// 見た（暗号ストアに記録した）、名前が `edm:`、暗号文のある行がある、のどれかで `encrypted = false`
    /// なら格下げとして送信を止める。
    pub fn channel_encryption(&self, channel_id: &str) -> ChannelEncryption {
        ChannelEncryption::of(
            self.store.channel(channel_id),
            self.known_encrypted_channels.contains(channel_id),
            self.has_ciphertext(channel_id),
        )
    }

    /// このチャンネルで、暗号文の行が届いたことがあるか（リンク先の取得で届いた行を含む）。
    fn has_ciphertext(&self, channel_id: &str) -> bool {
        self.links.has_ciphertext(channel_id)
            || self
                .store
                .visible_messages(channel_id)
                .any(|message| message.ciphertext.is_some())
    }

    /// `encrypted = true` を見たチャンネルを、暗号ストアを待たずにその場で記録する（暗号ストアに記録する
    /// 前に終了しても、起動し直したあとに格下げを見つけられるように）。
    fn record_encrypted(&self, channel_id: &str) -> anyhow::Result<()> {
        if let Some(root) = &self.crypto_root {
            crate::e2ee::store::record_encrypted_channels(
                root,
                &self.me.id,
                &[channel_id.to_owned()],
            )?;
        }
        Ok(())
    }

    /// `encrypted = true` を見たチャンネルを暗号ストアに記録し、記録済みのものを読む（開き直したあとも
    /// 格下げを見つけられるように）。暗号ストアが開いていなければ、次の機会にする。
    fn sync_known_encrypted(&mut self) {
        if self.known_encrypted_in_flight {
            return;
        }
        let Some((_, store)) = self.encryption.store() else {
            return;
        };
        // 暗号ストアを開き直した（作り直した）ら、読み直して、今見えている暗号化チャンネルを記録し直す。
        let identity = std::sync::Arc::as_ptr(&store) as usize;
        if self.known_encrypted_store != Some(identity) {
            self.known_encrypted_store = Some(identity);
            self.known_encrypted_loaded = false;
            let visible: Vec<String> = self
                .store
                .channels()
                .into_iter()
                .filter(|channel| channel.encrypted)
                .map(|channel| channel.id.clone())
                .collect();
            self.unrecorded_encrypted.extend(visible);
        }
        if self.known_encrypted_loaded && self.unrecorded_encrypted.is_empty() {
            return;
        }
        let ids: Vec<String> = self.unrecorded_encrypted.drain().collect();
        self.known_encrypted_in_flight = true;
        let tx = self.app_tx.clone();
        tokio::spawn(async move {
            let mut store = store.lock().await;
            // 保存できなかったものは、次の機会に記録し直す（記録がないまま起動し直すと、格下げを見つけられない）。
            let failed = ids
                .into_iter()
                .filter(|id| store.remember_encrypted_channel(id).is_err())
                .collect();
            let known = store.known_encrypted_channels().cloned().collect();
            drop(store);
            let _ = tx.send(AppEvent::KnownEncryptedChannels { known, failed });
        });
    }

    /// 開いているチャンネルの暗号化したメッセージを、暗号ストアで復号する（#361）。行が届いたときと、
    /// 鍵を待っているメッセージがあって受信用セッションが増えたときに、1 つずつ行う。
    fn request_decryptions(&mut self) {
        if self.decryptions.in_flight {
            return;
        }
        let Some(channel_id) = self.current.clone() else {
            return;
        };
        let Some((_, store)) = self.encryption.store() else {
            return;
        };
        // 受信用セッションが増えたら（Olm で鍵が届いた、鍵バックアップから取り込んだ）、鍵待ちの行と、
        // 鍵バックアップ由来で復号した行を復号し直す。増えたかはチャンネルごとの数えで決める（別の
        // チャンネルを開いているあいだに鍵が届いても、戻ったときに復号し直す）。
        let generation = store
            .try_lock()
            .ok()
            .map(|store| store.inbound_generation());
        let retry = generation.is_some_and(|generation| {
            self.decryptions.generations.get(&channel_id) != Some(&generation)
        });
        if !self.decryptions.dirty && !retry {
            return;
        }
        // 復号するときは、鍵待ちの行も必ず含める。タスクはロックを取ったあとの数えを記録するので、
        // 鍵待ちの行を試さずに数えだけを進めると、鍵が届いていても復号し直さなくなるため（ロックを取れずに
        // 数えが増えたかを確かめられなかったときも同じ）。鍵待ちの行の復号は手元だけで済む。
        let rows: Vec<(RowKey, EncryptedRow)> = self
            .store
            .visible_messages(&channel_id)
            .filter(|message| self.decryptions.needs(message, true))
            .filter_map(|message| {
                let row = EncryptedRow {
                    channel_id: message.channel_id.clone(),
                    message_id: message.id.clone(),
                    parent_id: message.parent_id.clone(),
                    user_id: message.user_id.clone(),
                    message_kind: message
                        .message_kind
                        .clone()
                        .unwrap_or_else(|| "message".into()),
                    epoch: message.epoch,
                    revision: message.revision,
                    ciphertext: message.ciphertext.clone()?,
                };
                Some((RowKey::of(message), row))
            })
            .collect();
        self.decryptions.dirty = false;
        if rows.is_empty() {
            // 復号し直す行がなければ、数えだけを記録する（tick ごとに確かめ直さないため）。
            if let Some(generation) = generation {
                self.decryptions.generations.insert(channel_id, generation);
            }
            return;
        }
        self.decryptions.in_flight = true;
        let tx = self.app_tx.clone();
        tokio::spawn(async move {
            let mut store = store.lock().await;
            let generation = store.inbound_generation();
            let results = rows
                .into_iter()
                .map(|(key, row)| {
                    let decryption = store.decrypt_message(&row);
                    (row.message_id, key, decryption)
                })
                .collect();
            drop(store);
            let _ = tx.send(AppEvent::Decrypted {
                channel_id,
                results,
                generation: Some(generation),
            });
        });
    }

    fn submit(&mut self) {
        // 開く先が決まるまで送らない（下書きは残す）。
        if self.self_dm_pending {
            self.notify(
                "自分との DM を開けていません。もう一度選ぶか、ほかのチャンネルを開いてください",
            );
            return;
        }
        // リンクで開いて確かめていないスレッドには送らない（下書きは残す）。
        if let Target::Reply(root_id) = self.target.clone()
            && self.wait_for_link(&root_id)
        {
            return;
        }
        let encryption = self
            .current
            .as_deref()
            .map(|id| self.channel_encryption(id))
            .unwrap_or(ChannelEncryption::Plain);
        // サーバーが暗号化チャンネルを平文と返しても、平文では送らない（下書きは残す）。
        if encryption == ChannelEncryption::Downgraded {
            self.notify(e2ee_chat::DOWNGRADED);
            return;
        }
        // Channels の再同期でチャンネルの行がないあいだは、暗号化か分からないので送らない（下書きは残す）。
        if self
            .current
            .as_deref()
            .is_some_and(|id| self.store.channel(id).is_none())
        {
            self.notify("チャンネルの情報を同期しています。少し待ってから送ってください");
            return;
        }
        if encryption == ChannelEncryption::Encrypted {
            self.submit_encrypted();
            return;
        }
        // `pending-encrypt-dms.json` を読めなかったあいだは、暗号ストア読み込み後も平文送信を止める。
        if self.pending_encrypt_unreadable {
            self.notify("暗号化 DM の保留記録を読めないため、確認できるまで送信を止めています");
            return;
        }
        // 暗号化への切り替え要求が進行中、または通信失敗で結果を確認できていない DM には平文で送らない。
        if self
            .current
            .as_deref()
            .is_some_and(|id| self.is_pending_encrypt_dm(id))
        {
            self.notify(
                "この DM は暗号化へ切り替え中または状態確認中です。完了するまで送信できません",
            );
            return;
        }
        // 暗号化チャンネルの記録を読めなかったあいだは、暗号ストアから読めるまで平文で送らない。
        if self.known_encrypted_unreadable && !self.known_encrypted_loaded {
            self.notify(
                "暗号化チャンネルの記録を読めないため、確かめられるまで送信を止めています。少し待ってから送ってください",
            );
            return;
        }
        if let Target::Edit(message_id) = self.target.clone()
            && !self.can_change_message(&message_id)
        {
            return;
        }
        let content = self.composer.lines().join("\n");
        if content.trim().is_empty() {
            return;
        }
        // App のコマンド（`/名前 引数`）は App に送る。編集はコマンドにしない。
        if !matches!(self.target, Target::Edit(_)) && self.submit_command(content.clone()) {
            self.close_command_menu();
            return;
        }
        let Some(channel_id) = self.current.clone() else {
            return;
        };
        let api = self.api.clone();
        let tx = self.app_tx.clone();
        let target = self.target.clone();
        self.replace_composer(new_composer());
        self.stop_typing();
        // 編集は1回で終わる。新規投稿と返信は続けて書けるよう入力モードのままにする。
        if matches!(target, Target::Edit(_)) {
            self.target = Target::Channel;
            self.mode = Mode::Normal;
        }
        tokio::spawn(send_plain(api, tx, channel_id, target, content));
    }

    /// 暗号化チャンネルに送る（docs/e2ee.md の「membership_epoch と送信の順序」。#361）。本文は送る直前に
    /// 暗号化し、平文はサーバーに送らない。送れなければ、平文の下書きとして入力欄に戻す。
    fn submit_encrypted(&mut self) {
        if let Target::Edit(message_id) = self.target.clone()
            && !self.can_change_message(&message_id)
        {
            return;
        }
        let content = self.composer.lines().join("\n");
        if content.trim().is_empty() {
            return;
        }
        let Some(channel_id) = self.current.clone() else {
            return;
        };
        // 暗号化チャンネルでは、コマンドの文字を App に送らない（Web と同じく、本文として暗号化して送る）。
        if !matches!(self.target, Target::Edit(_))
            && zoo2_client_core::api::parse_app_command(&content).is_some()
        {
            self.close_command_menu();
            self.command_choice = None;
            // 平文のときに書き始めたコマンドかもしれない。App 宛てのつもりの引数を、投稿先を見せないまま
            // チャンネルに投稿しない。確かめる画面を出し、案内を末尾まで出してから投稿を選ばせる
            // （どの端末の大きさでも、スクロールして読める）。
            if let Some(warning) = commands::EncryptedCommandWarning::new(&channel_id, &content)
                && self.encrypted_command.confirmed.take().as_ref() != Some(&warning)
            {
                self.mode = Mode::ConfirmCommandPost(commands::CommandPostConfirm {
                    warning,
                    scroll: 0,
                    read: false,
                });
                return;
            }
            self.notify(commands::ENCRYPTED_COMMANDS);
        }
        // 編集は、始めたときの版を基準にする。そのあとに版が進んでいたら（別の端末で編集された）、
        // 下書きを残したまま知らせ、送らない。
        if let Target::Edit(message_id) = &self.target {
            let current = self
                .store
                .message(&channel_id, message_id)
                .and_then(|message| self.decryptions.editable(message))
                .map(|(_, revision)| revision);
            let base = self
                .edit_base
                .as_ref()
                .filter(|(id, _)| id == message_id)
                .map(|(_, revision)| *revision);
            match (base, current) {
                (Some(base), Some(current)) if base == current => {}
                (None, _) => {
                    self.notify("編集を始めた版が分かりません。e で編集し直してください");
                    return;
                }
                (Some(_), None) => {
                    self.notify("復号できていないメッセージは編集できません");
                    return;
                }
                (Some(_), Some(_)) => {
                    self.notify(
                        "このメッセージはほかの場所で編集されました。読み込み直してから編集してください",
                    );
                    return;
                }
            }
        }
        let Some((_, store)) = self.encryption.store() else {
            self.notify(
                "この端末では、まだ暗号化の準備ができていません。少し待ってから送ってください",
            );
            return;
        };
        let shape_epoch = self
            .store
            .channel(&channel_id)
            .and_then(|channel| channel.membership_epoch);
        let mentions = crate::mentions::encrypted_mentions(
            &content,
            self.store
                .channel_members(&channel_id)
                .into_iter()
                .map(|user| (user.id.as_str(), user.user_name.as_str())),
        );
        let target = self.target.clone();
        let edit_base = match &target {
            Target::Edit(_) => self.edit_base.as_ref().map(|(_, revision)| *revision),
            _ => None,
        };
        // 編集は、復号できた最新の版を基準にする（行が先に進んでいれば 409 になる）。
        let edit = match &target {
            Target::Edit(message_id) => {
                let Some(message) = self.store.message(&channel_id, message_id) else {
                    return;
                };
                let Some((decrypted, row_revision)) = self.decryptions.editable(message) else {
                    self.notify("復号できていないメッセージは編集できません");
                    return;
                };
                Some(send::Edit {
                    channel_id: channel_id.clone(),
                    shape_epoch,
                    message_id: message_id.clone(),
                    parent_id: message.parent_id.clone(),
                    revision: row_revision + 1,
                    body: content.clone(),
                    kind: decrypted.kind.clone(),
                    mentions: mentions.clone(),
                    attachments: decrypted.attachments.clone(),
                })
            }
            _ => None,
        };
        let ctx = SendContext {
            api: self.api.clone(),
            store,
            sender: self.channel_sender.clone(),
        };
        let tx = self.app_tx.clone();
        self.replace_composer(new_composer());
        self.stop_typing();
        if matches!(target, Target::Edit(_)) {
            self.target = Target::Channel;
            self.mode = Mode::Normal;
        }
        tokio::spawn(async move {
            let mut recipients = None;
            let result = match &edit {
                Some(edit) => send::edit_encrypted_message(&ctx, edit, &mut recipients).await,
                None => {
                    let message = send::NewMessage {
                        channel_id: channel_id.clone(),
                        shape_epoch,
                        message_id: uuid::Uuid::new_v4().to_string(),
                        parent_id: match &target {
                            Target::Reply(root_id) => Some(root_id.clone()),
                            _ => None,
                        },
                        body: content.clone(),
                        mentions,
                    };
                    send::send_encrypted_message(&ctx, &message, &mut recipients).await
                }
            };
            // 暗号ストアを手放してから知らせる（端末の管理のタスクが開き直せるように）。
            drop(ctx);
            if let Some(summary) = recipients {
                let _ = tx.send(AppEvent::Recipients {
                    channel_id: channel_id.clone(),
                    summary,
                });
            }
            match result {
                Ok(()) => {
                    let reopened = match target {
                        Target::Reply(root_id) => Some(root_id),
                        _ => None,
                    };
                    let _ = tx.send(AppEvent::ThreadsChanged { reopened });
                }
                Err(err) => {
                    if let (Some(current_revision), Target::Edit(message_id)) =
                        (stale_revision(&err), &target)
                    {
                        let _ = tx.send(AppEvent::EditConflict {
                            channel_id,
                            message_id: message_id.clone(),
                            current_revision,
                            content,
                            edit_base,
                        });
                        return;
                    }
                    let reason = send_failure_notice(&target, &err);
                    let _ = tx.send(AppEvent::RestoreDraft {
                        channel_id,
                        target,
                        content,
                        edit_base,
                        command: None,
                        reason: Some(reason),
                    });
                }
            }
        });
    }
}

/// 平文のチャンネルに送る（新規投稿・返信・編集）。失敗したら、本文を入力欄に戻す。
async fn send_plain(
    api: ApiClient,
    tx: mpsc::UnboundedSender<AppEvent>,
    channel_id: String,
    target: Target,
    content: String,
) {
    let id = uuid::Uuid::new_v4().to_string();
    let mut resolved_parent: Option<String> = None;
    let result = match &target {
        Target::Channel => api.send_message(&id, &channel_id, &content, None).await,
        Target::Reply(root_id) => api
            .send_reply(&id, &channel_id, &content, root_id)
            .await
            .map(|(txid, parent)| {
                resolved_parent = parent.filter(|parent| parent != root_id);
                txid
            }),
        Target::Edit(message_id) => api.edit_message(message_id, &content).await,
    };
    if let Err(err) = result {
        let reason = send_failure_notice(&target, &err);
        let _ = tx.send(AppEvent::RestoreDraft {
            channel_id,
            target,
            content,
            edit_base: None,
            command: None,
            reason: Some(reason),
        });
    } else {
        let reopened = match target {
            Target::Reply(root_id) => {
                if let Some(parent) = resolved_parent {
                    let _ = tx.send(AppEvent::ThreadRedirected {
                        from: root_id,
                        to: parent.clone(),
                    });
                    Some(parent)
                } else {
                    Some(root_id)
                }
            }
            _ => None,
        };
        let _ = tx.send(AppEvent::ThreadsChanged { reopened });
    }
}

/// 送信に失敗したときの通知。参加行があるスレッドへ未参加・退出済みのまま返信すると 403 になるので、
/// 参加（`J`）すれば送れることを伝える。投稿権限がないなど、ほかの失敗は原因をそのまま出す。
fn send_failure_notice(target: &Target, err: &anyhow::Error) -> String {
    if matches!(target, Target::Reply(_)) && zoo2_client_core::http::is_channel_join_required(err) {
        "スレッドに返信するには、先にチャンネルに参加してください".to_string()
    } else if matches!(target, Target::Reply(_))
        && zoo2_client_core::http::is_thread_join_required(err)
    {
        "このスレッドに参加していません。Esc で入力を終え、J で参加してから返信してください（アーカイブ済みなら、先に u で再Openします）"
            .to_string()
    } else {
        format!("送信に失敗しました: {err}")
    }
}

/// `thumbsup` や `:thumbsup:` のショートコード、または絵文字そのものを絵文字にする。
fn resolve_emoji(input: &str) -> Option<String> {
    zoo2_client_core::mfm::resolve_emoji(input)
}

/// `omikuji.json` のアカウントごとの記録。古い単一アカウントの形式も読める。
fn omikuji_seen_map(path: &std::path::Path) -> serde_json::Map<String, serde_json::Value> {
    let Some(text) = std::fs::read_to_string(path).ok() else {
        return serde_json::Map::new();
    };
    let Ok(value) = serde_json::from_str::<serde_json::Value>(&text) else {
        return serde_json::Map::new();
    };
    if let Some(seen) = value.get("seen").and_then(serde_json::Value::as_object) {
        return seen.clone();
    }
    let mut map = serde_json::Map::new();
    if let (Some(user_id), Some(year)) = (
        value.get("user_id").and_then(serde_json::Value::as_str),
        value.get("year").and_then(serde_json::Value::as_i64),
    ) {
        map.insert(user_id.to_owned(), serde_json::json!(year));
    }
    map
}

fn read_omikuji_seen(path: &std::path::Path, user_id: &str) -> Option<i16> {
    let year = omikuji_seen_map(path).get(user_id)?.as_i64()?;
    i16::try_from(year).ok()
}

fn write_omikuji_seen(path: &std::path::Path, user_id: &str, year: i16) {
    if let Some(parent) = path.parent()
        && let Err(error) = std::fs::create_dir_all(parent)
    {
        eprintln!("おみくじの保存先を作れません: {error}");
        return;
    }
    let mut seen = omikuji_seen_map(path);
    seen.insert(user_id.to_owned(), serde_json::json!(year));
    let value = serde_json::json!({ "seen": seen });
    if let Err(error) = std::fs::write(path, value.to_string()) {
        eprintln!("おみくじを開いた記録を保存できません: {error}");
    }
}

fn new_composer() -> TextArea<'static> {
    let mut composer = TextArea::default();
    composer.set_cursor_line_style(ratatui::style::Style::new());
    composer
}

/// 行とキャレット（`selection` が `(起点, キャレット)` なら、その範囲を選択した状態）から入力欄を作る。
fn composer_with_lines(
    lines: Vec<String>,
    cursor: (usize, usize),
    selection: Option<((usize, usize), (usize, usize))>,
) -> TextArea<'static> {
    let mut composer = TextArea::new(lines);
    composer.set_cursor_line_style(ratatui::style::Style::new());
    let jump = |composer: &mut TextArea<'static>, (row, col): (usize, usize)| {
        composer.move_cursor(tui_textarea::CursorMove::Jump(row as u16, col as u16));
    };
    match selection {
        Some((anchor, caret)) => {
            jump(&mut composer, anchor);
            composer.start_selection();
            jump(&mut composer, caret);
        }
        None => jump(&mut composer, cursor),
    }
    composer
}

fn composer_with(text: &str) -> TextArea<'static> {
    let mut composer = TextArea::new(text.split('\n').map(str::to_string).collect());
    composer.set_cursor_line_style(ratatui::style::Style::new());
    composer.move_cursor(tui_textarea::CursorMove::Bottom);
    composer.move_cursor(tui_textarea::CursorMove::End);
    composer
}

/// 添字を `delta` だけ動かす。`isize::MIN`/`MAX` は先頭と末尾。
fn step(current: Option<usize>, delta: isize, len: usize) -> Option<usize> {
    if len == 0 {
        return None;
    }
    let last = len - 1;
    Some(match (current, delta) {
        (_, isize::MIN) => 0,
        (_, isize::MAX) => last,
        // 未選択から動かすときは、最新 (末尾) から始める。
        (None, _) => last,
        (Some(index), delta) => index.saturating_add_signed(delta).min(last),
    })
}

fn move_id(ids: &[String], current: Option<&str>, delta: isize) -> Option<String> {
    let index = current.and_then(|id| ids.iter().position(|candidate| candidate == id));
    step(index, delta, ids.len()).map(|index| ids[index].clone())
}

/// 競合したあとに送り直す並び。ほかの端末が追加したピンは最新の並びのまま残し、
/// 動かした項目だけを、意図した並びで隣にある既存の項目を目印に入れ直す
/// （末尾へ動かしたときは直前の項目の後ろ）。最新の添字をそのまま使うと、
/// 他端末が前へピンを足したぶんだけ位置がずれる。
fn merge_pinned_order(intended: &[String], moved: &str, latest_active: &[String]) -> Vec<String> {
    let mut base: Vec<String> = latest_active
        .iter()
        .filter(|id| id.as_str() != moved)
        .cloned()
        .collect();
    let Some(moved_index) = intended.iter().position(|id| id == moved) else {
        return base;
    };
    // 動かした項目より後ろで、最新にも残っている最初の要素の前に置く。
    for id in intended.iter().skip(moved_index + 1) {
        if let Some(anchor) = base.iter().position(|candidate| candidate == id) {
            base.insert(anchor, moved.to_owned());
            return base;
        }
    }
    // 末尾へ動かした場合は、直前の既存要素の後ろに置く。
    for id in intended.iter().take(moved_index).rev() {
        if let Some(anchor) = base.iter().position(|candidate| candidate == id) {
            base.insert(anchor + 1, moved.to_owned());
            return base;
        }
    }
    base.insert(
        if moved_index == 0 { 0 } else { base.len() },
        moved.to_owned(),
    );
    base
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_reply_to_a_thread_the_user_has_not_joined_points_to_join() {
        let join_required: anyhow::Error = zoo2_client_core::http::HttpError::Status {
            status: reqwest::StatusCode::FORBIDDEN,
            message: zoo2_client_core::http::THREAD_JOIN_REQUIRED_MESSAGE.into(),
            code: None,
        }
        .into();
        let notice = send_failure_notice(&Target::Reply("root".into()), &join_required);
        assert!(notice.contains("J で参加"), "{notice}");
        // 暗号化チャンネルの API は ApiError でエラーを返す。
        let coded: anyhow::Error = zoo2_client_core::http::ApiError {
            status: reqwest::StatusCode::FORBIDDEN,
            code: None,
            message: zoo2_client_core::http::THREAD_JOIN_REQUIRED_MESSAGE.into(),
            body: serde_json::Value::Null,
        }
        .into();
        assert!(send_failure_notice(&Target::Reply("root".into()), &coded).contains("J で参加"));
        // 返信以外では参加しても直らないので、原因をそのまま出す。
        let notice = send_failure_notice(&Target::Channel, &join_required);
        assert!(notice.starts_with("送信に失敗しました"), "{notice}");
        let forbidden: anyhow::Error = zoo2_client_core::http::HttpError::Status {
            status: reqwest::StatusCode::FORBIDDEN,
            message: "Only channel managers may post here".into(),
            code: None,
        }
        .into();
        let notice = send_failure_notice(&Target::Reply("root".into()), &forbidden);
        assert!(notice.contains("Only channel managers"), "{notice}");
    }

    #[test]
    fn a_reply_from_a_non_member_of_the_channel_points_to_joining_the_channel() {
        let err: anyhow::Error = zoo2_client_core::http::HttpError::Status {
            status: reqwest::StatusCode::FORBIDDEN,
            message: "Join the channel before replying to this thread".into(),
            code: Some(zoo2_client_core::http::CHANNEL_JOIN_REQUIRED_CODE.into()),
        }
        .into();
        let notice = send_failure_notice(&Target::Reply("root".into()), &err);
        assert!(notice.contains("チャンネルに参加"), "{notice}");
        let notice = send_failure_notice(&Target::Channel, &err);
        assert!(notice.starts_with("送信に失敗しました"), "{notice}");
    }

    #[test]
    fn notification_level_cycles_and_has_labels() {
        let level = NotificationLevel::default();
        assert_eq!(level, NotificationLevel::Mentions);
        assert_eq!(App::next_notification_level(level), NotificationLevel::Mute);
        assert_eq!(
            App::next_notification_level(NotificationLevel::Mute),
            NotificationLevel::All
        );
        assert_eq!(
            App::next_notification_level(NotificationLevel::All),
            NotificationLevel::Mentions
        );
        assert_eq!(
            App::notification_level_label(NotificationLevel::Mute),
            "メンション以外を通知しない"
        );
    }

    #[tokio::test]
    async fn new_year_omikuji_opens_once_and_can_reopen() {
        let dir = std::env::temp_dir().join(format!("zoo2-omikuji-{}", uuid::Uuid::new_v4()));
        let dir2 = std::env::temp_dir().join(format!("zoo2-omikuji-{}", uuid::Uuid::new_v4()));
        let new_year = jiff::civil::Date::new(2027, 1, 1).unwrap();
        let next_day = jiff::civil::Date::new(2027, 1, 2).unwrap();
        let (mut app, _rx) = api_test_app("http://127.0.0.1:9");
        assert_eq!(app.mode, Mode::Normal);
        app.initialize_omikuji(new_year, Some(&dir));
        assert_eq!(app.omikuji_year, Some(2027));
        assert_eq!(app.mode, Mode::Omikuji);
        app.on_terminal_event(Event::Key(KeyEvent::new(KeyCode::Esc, KeyModifiers::NONE)));
        assert_eq!(app.mode, Mode::Normal);
        app.on_terminal_event(Event::Key(KeyEvent::new(
            KeyCode::Char('O'),
            KeyModifiers::NONE,
        )));
        assert_eq!(app.mode, Mode::Omikuji);
        app.refresh_omikuji(next_day);
        assert_eq!(app.omikuji_year, None);
        assert_eq!(app.mode, Mode::Normal);

        let (mut again, _rx) = api_test_app("http://127.0.0.1:9");
        again.initialize_omikuji(new_year, Some(&dir));
        assert_eq!(again.omikuji_year, Some(2027));
        assert_eq!(again.mode, Mode::Normal);

        let (mut other_user, _rx) = api_test_app("http://127.0.0.1:9");
        other_user.me.id = "u2".into();
        other_user.initialize_omikuji(new_year, Some(&dir));
        assert_eq!(other_user.mode, Mode::Omikuji);

        let (mut u1_again, _rx) = api_test_app("http://127.0.0.1:9");
        u1_again.initialize_omikuji(new_year, Some(&dir));
        assert_eq!(u1_again.mode, Mode::Normal);
        let path = dir.join("omikuji.json");
        assert_eq!(read_omikuji_seen(&path, "u1"), Some(2027));
        assert_eq!(read_omikuji_seen(&path, "u2"), Some(2027));

        let (mut rollover, _rx) = api_test_app("http://127.0.0.1:9");
        rollover.initialize_omikuji(jiff::civil::Date::new(2026, 12, 31).unwrap(), Some(&dir2));
        assert_eq!(rollover.omikuji_year, None);
        assert_eq!(rollover.mode, Mode::Normal);
        rollover.refresh_omikuji(new_year);
        assert_eq!(rollover.omikuji_year, Some(2027));
        assert_eq!(rollover.mode, Mode::Omikuji);

        // 入力中に元日を迎えても、入力を消しておみくじへ切り替えず、通常モードに戻ってから開く。
        let (mut busy, _rx) = api_test_app("http://127.0.0.1:9");
        busy.me.id = "u3".into();
        busy.initialize_omikuji(jiff::civil::Date::new(2026, 12, 31).unwrap(), Some(&dir2));
        busy.mode = Mode::Insert;
        busy.composer = composer_with("書きかけ");
        busy.refresh_omikuji(new_year);
        assert_eq!(busy.mode, Mode::Insert);
        assert_eq!(busy.composer.lines().join("\n"), "書きかけ");
        assert_eq!(read_omikuji_seen(&dir2.join("omikuji.json"), "u3"), None);
        busy.mode = Mode::Normal;
        busy.refresh_omikuji(new_year);
        assert_eq!(busy.mode, Mode::Omikuji);
        assert_eq!(
            read_omikuji_seen(&dir2.join("omikuji.json"), "u3"),
            Some(2027)
        );

        // 自動表示より先に O で開いても表示済みとして記録し、閉じたあとに自動で開き直さない。
        let (mut manual, _rx) = api_test_app("http://127.0.0.1:9");
        manual.me.id = "u4".into();
        manual.mode = Mode::Insert;
        manual.initialize_omikuji(new_year, Some(&dir2));
        assert_eq!(manual.mode, Mode::Insert);
        manual.mode = Mode::Normal;
        manual.on_terminal_event(Event::Key(KeyEvent::new(
            KeyCode::Char('O'),
            KeyModifiers::NONE,
        )));
        assert_eq!(manual.mode, Mode::Omikuji);
        assert_eq!(
            read_omikuji_seen(&dir2.join("omikuji.json"), "u4"),
            Some(2027)
        );
        manual.on_terminal_event(Event::Key(KeyEvent::new(KeyCode::Esc, KeyModifiers::NONE)));
        manual.refresh_omikuji(new_year);
        assert_eq!(manual.mode, Mode::Normal);
        let _ = std::fs::remove_dir_all(&dir);
        let _ = std::fs::remove_dir_all(&dir2);
    }

    #[tokio::test]
    async fn format_bar_formats_the_selection_and_the_caret() {
        let server = wiremock::MockServer::start().await;
        let (mut app, _rx) = api_test_app(&server.uri());
        app.mode = Mode::Insert;
        app.composer = composer_with("hello\nworld");
        let key = |app: &mut App, code: KeyCode, modifiers: KeyModifiers| {
            app.on_terminal_event(Event::Key(KeyEvent::new(code, modifiers)));
        };
        // 選択なし: 記号だけを入れてキャレットを中に置く。
        key(&mut app, KeyCode::Char('t'), KeyModifiers::CONTROL);
        assert!(app.format_bar);
        key(&mut app, KeyCode::Char('b'), KeyModifiers::NONE);
        assert!(!app.format_bar);
        assert_eq!(app.composer.lines().join("\n"), "hello\nworld****");
        assert_eq!(app.composer.cursor(), (1, 7));
        // 選択あり: 直前の 2 行目の「world」ではなく、選択した 5 文字を囲む。
        app.composer = composer_with("hello\nworld");
        app.composer.move_cursor(tui_textarea::CursorMove::Head);
        app.composer.start_selection();
        app.composer.move_cursor(tui_textarea::CursorMove::End);
        key(&mut app, KeyCode::Char('t'), KeyModifiers::CONTROL);
        key(&mut app, KeyCode::Char('i'), KeyModifiers::NONE);
        assert_eq!(app.composer.lines().join("\n"), "hello\n<i>world</i>");
        assert_eq!(app.composer.yank_text(), "");
        assert_eq!(app.composer.selection_range(), Some(((1, 3), (1, 8))));
        // 引用は行を単位にする。Esc でツールバーだけを閉じ、入力は続く。
        key(&mut app, KeyCode::Char('t'), KeyModifiers::CONTROL);
        key(&mut app, KeyCode::Esc, KeyModifiers::NONE);
        assert!(!app.format_bar);
        assert_eq!(app.mode, Mode::Insert);
        key(&mut app, KeyCode::Char('t'), KeyModifiers::CONTROL);
        key(&mut app, KeyCode::Char('q'), KeyModifiers::NONE);
        assert_eq!(app.composer.lines().join("\n"), "hello\n> <i>world</i>");
    }

    #[tokio::test]
    async fn one_ctrl_u_undoes_a_format() {
        let server = wiremock::MockServer::start().await;
        let (mut app, _rx) = api_test_app(&server.uri());
        app.mode = Mode::Insert;
        app.composer = composer_with("abc");
        app.composer.move_cursor(tui_textarea::CursorMove::Head);
        app.composer.start_selection();
        app.composer.move_cursor(tui_textarea::CursorMove::End);
        let key = |app: &mut App, c: char, modifiers: KeyModifiers| {
            app.on_terminal_event(Event::Key(KeyEvent::new(KeyCode::Char(c), modifiers)));
        };
        key(&mut app, 't', KeyModifiers::CONTROL);
        key(&mut app, 'b', KeyModifiers::NONE);
        assert_eq!(app.composer.lines().join("\n"), "**abc**");
        key(&mut app, 'u', KeyModifiers::CONTROL);
        assert_eq!(app.composer.lines().join("\n"), "abc");
        assert_eq!(app.composer.selection_range(), Some(((0, 0), (0, 3))));
    }

    #[tokio::test]
    async fn redo_restores_the_selection_and_the_next_ctrl_u() {
        let server = wiremock::MockServer::start().await;
        let (mut app, _rx) = api_test_app(&server.uri());
        app.mode = Mode::Insert;
        app.composer = composer_with("docs");
        app.composer.move_cursor(tui_textarea::CursorMove::Head);
        app.composer.start_selection();
        app.composer.move_cursor(tui_textarea::CursorMove::End);
        let key = |app: &mut App, c: char, modifiers: KeyModifiers| {
            app.on_terminal_event(Event::Key(KeyEvent::new(KeyCode::Char(c), modifiers)));
        };
        key(&mut app, 't', KeyModifiers::CONTROL);
        key(&mut app, 'l', KeyModifiers::NONE);
        assert_eq!(app.composer.lines().join("\n"), "[docs](https://)");
        let linked = app.composer.selection_range();
        assert!(linked.is_some());
        key(&mut app, 'u', KeyModifiers::CONTROL);
        assert_eq!(app.composer.lines().join("\n"), "docs");
        key(&mut app, 'r', KeyModifiers::CONTROL);
        assert_eq!(app.composer.lines().join("\n"), "[docs](https://)");
        // 選択（URL）が戻り、続けて入力するとリンクの中に入る。
        assert_eq!(app.composer.selection_range(), linked);
        // もう一度の `Ctrl+U` 1 回で、書式の前に戻る。
        key(&mut app, 'u', KeyModifiers::CONTROL);
        assert_eq!(app.composer.lines().join("\n"), "docs");
        assert_eq!(app.composer.selection_range(), Some(((0, 0), (0, 4))));
    }

    #[tokio::test]
    async fn an_empty_line_quote_keeps_the_caret_after_the_marker() {
        let server = wiremock::MockServer::start().await;
        let (mut app, _rx) = api_test_app(&server.uri());
        app.mode = Mode::Insert;
        app.on_terminal_event(Event::Key(KeyEvent::new(
            KeyCode::Char('t'),
            KeyModifiers::CONTROL,
        )));
        app.on_terminal_event(Event::Key(KeyEvent::new(
            KeyCode::Char('q'),
            KeyModifiers::NONE,
        )));
        app.on_terminal_event(Event::Key(KeyEvent::new(
            KeyCode::Char('x'),
            KeyModifiers::NONE,
        )));
        assert_eq!(app.composer.lines().join("\n"), "> x");
    }

    pub(super) fn api_test_app(base: &str) -> (App, mpsc::UnboundedReceiver<AppEvent>) {
        let http = reqwest::Client::new();
        let credentials = Credentials::Dev("u1".into());
        let api = ApiClient::new(http.clone(), base, credentials.clone());
        let (shape_tx, _shape_rx) = mpsc::unbounded_channel();
        let (app_tx, app_rx) = mpsc::unbounded_channel();
        let app = App::new(
            api,
            http,
            base.into(),
            credentials,
            Me {
                is_admin: false,
                id: "u1".into(),
                user_name: "alice".into(),
                display_name: "Alice".into(),
            },
            shape_tx,
            app_tx,
        );
        (app, app_rx)
    }

    fn set_notification_level(app: &mut App, channel_id: &str, level: NotificationLevel) {
        set_notification_level_for(app, channel_id, "u1", level);
    }

    fn set_notification_level_for(
        app: &mut App,
        channel_id: &str,
        user_id: &str,
        level: NotificationLevel,
    ) {
        app.on_shape(ShapeEvent::Batch(
            ShapeId::ChannelNotificationSettings,
            Batch {
                reset: false,
                changes: vec![electric::Change::Upsert {
                    key: format!("{channel_id}:{user_id}"),
                    row: serde_json::json!({
                        "user_id": user_id,
                        "channel_id": channel_id,
                        "notification_level": level.as_str(),
                    })
                    .as_object()
                    .unwrap()
                    .clone(),
                }],
                up_to_date: true,
            },
        ));
    }

    /// 今までに届いた PATCH の本文に書かれた level を、送られた順に返す。
    async fn received_notification_level_requests(
        server: &wiremock::MockServer,
        channel_id: &str,
    ) -> Vec<String> {
        let path = format!("/api/channels/{channel_id}/notification-settings");
        server
            .received_requests()
            .await
            .unwrap()
            .iter()
            .filter(|request| {
                request.method == wiremock::http::Method::PATCH
                    && request.url.path() == path.as_str()
            })
            .map(|request| {
                let body: serde_json::Value = serde_json::from_slice(&request.body).unwrap();
                body["level"].as_str().unwrap().to_owned()
            })
            .collect()
    }

    /// PATCH の本文に書かれた level を、送られた順に返す。
    async fn notification_level_requests(
        server: &wiremock::MockServer,
        channel_id: &str,
        count: usize,
    ) -> Vec<String> {
        for _ in 0..100 {
            let levels = received_notification_level_requests(server, channel_id).await;
            if levels.len() >= count {
                return levels;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        panic!("{channel_id} への PATCH が {count} 件届かなかった");
    }

    #[tokio::test]
    async fn notification_level_cycles_without_waiting_for_shape() {
        use wiremock::{
            Mock, MockServer, ResponseTemplate,
            matchers::{body_json, method, path},
        };
        let server = MockServer::start().await;
        // Shape は届かない。それでも選んだ値から次の値を計算できることを確かめる。
        for level in ["mentions", "mute", "all"] {
            Mock::given(method("PATCH"))
                .and(path("/api/channels/c1/notification-settings"))
                .and(body_json(serde_json::json!({ "level": level })))
                .respond_with(ResponseTemplate::new(200).set_body_json(serde_json::json!({
                    "data": { "level": level },
                    "txid": "7",
                })))
                .up_to_n_times(1)
                .expect(1)
                .mount(&server)
                .await;
        }
        let (mut app, _rx) = api_test_app(&server.uri());
        set_notification_level(&mut app, "c1", NotificationLevel::All);
        app.current = Some("c1".into());
        app.cycle_notification_level();
        assert_eq!(
            app.notification_level_pending.get("c1"),
            Some(&NotificationLevel::Mentions)
        );
        app.cycle_notification_level();
        app.cycle_notification_level();
        assert_eq!(
            app.notification_level_selected.get("c1"),
            Some(&NotificationLevel::All)
        );
        assert_eq!(
            notification_level_requests(&server, "c1", 3).await,
            ["mentions", "mute", "all"]
        );
    }

    #[tokio::test]
    async fn notification_level_burst_is_serialized_in_input_order() {
        use wiremock::{
            Mock, MockServer, ResponseTemplate,
            matchers::{body_json, method, path},
        };
        let server = MockServer::start().await;
        // 最初の PATCH の応答を遅らせる。直列化されていれば、そのあいだに次の PATCH は届かない。
        Mock::given(method("PATCH"))
            .and(path("/api/channels/c1/notification-settings"))
            .and(body_json(serde_json::json!({ "level": "mentions" })))
            .respond_with(
                ResponseTemplate::new(200)
                    .set_delay(Duration::from_millis(400))
                    .set_body_json(serde_json::json!({
                        "data": { "level": "mentions" },
                        "txid": "7",
                    })),
            )
            .up_to_n_times(1)
            .expect(1)
            .mount(&server)
            .await;
        for level in ["mute", "all"] {
            Mock::given(method("PATCH"))
                .and(path("/api/channels/c1/notification-settings"))
                .and(body_json(serde_json::json!({ "level": level })))
                .respond_with(ResponseTemplate::new(200).set_body_json(serde_json::json!({
                    "data": { "level": level },
                    "txid": "7",
                })))
                .up_to_n_times(1)
                .expect(1)
                .mount(&server)
                .await;
        }
        let (mut app, _rx) = api_test_app(&server.uri());
        set_notification_level(&mut app, "c1", NotificationLevel::All);
        app.current = Some("c1".into());
        app.cycle_notification_level();
        assert_eq!(
            notification_level_requests(&server, "c1", 1).await,
            ["mentions"]
        );
        // Shape を待たずに続けて選ぶ。
        app.cycle_notification_level();
        app.cycle_notification_level();
        tokio::time::sleep(Duration::from_millis(100)).await;
        assert_eq!(
            received_notification_level_requests(&server, "c1").await,
            ["mentions"]
        );
        assert_eq!(
            notification_level_requests(&server, "c1", 3).await,
            ["mentions", "mute", "all"]
        );
        assert_eq!(
            app.notification_level_selected.get("c1"),
            Some(&NotificationLevel::All)
        );
    }

    #[tokio::test]
    async fn notification_level_other_channels_are_not_blocked() {
        use wiremock::{
            Mock, MockServer, Request, ResponseTemplate,
            matchers::{body_json, method, path},
        };
        // c1 の PATCH の応答を明示的に保留する。到着通知を送ってから、解放されるまで
        // wiremock のサーバースレッドを止めるため、c2 の要求は別のサーバーに送る。
        let (release_c1, held_c1) = std::sync::mpsc::channel::<()>();
        let (c1_arrived_tx, c1_arrived_rx) = std::sync::mpsc::channel::<()>();
        let held_c1 = Arc::new(std::sync::Mutex::new(held_c1));
        let c1_server = MockServer::start().await;
        Mock::given(method("PATCH"))
            .and(path("/api/channels/c1/notification-settings"))
            .and(body_json(serde_json::json!({ "level": "mentions" })))
            .respond_with(move |_: &Request| {
                let _ = c1_arrived_tx.send(());
                // 解放通知を待たずに応答を返すと、全チャンネルで同じロックを取る
                // 実装でも c2 の到着を確認できてしまう。タイムアウト・切断は
                // 無視せず、理由の分かる失敗として扱う。
                held_c1
                    .lock()
                    .unwrap()
                    .recv_timeout(Duration::from_secs(10))
                    .expect("c1 の PATCH が解放されずにタイムアウト、または解放側が切断された");
                ResponseTemplate::new(200).set_body_json(serde_json::json!({
                    "data": { "level": "mentions" },
                    "txid": "7",
                }))
            })
            .up_to_n_times(1)
            .expect(1)
            .mount(&c1_server)
            .await;
        let c2_server = MockServer::start().await;
        Mock::given(method("PATCH"))
            .and(path("/api/channels/c2/notification-settings"))
            .and(body_json(serde_json::json!({ "level": "mentions" })))
            .respond_with(ResponseTemplate::new(200).set_body_json(serde_json::json!({
                "data": { "level": "mentions" },
                "txid": "7",
            })))
            .up_to_n_times(1)
            .expect(1)
            .mount(&c2_server)
            .await;
        let (mut app, _rx) = api_test_app(&c1_server.uri());
        set_notification_level(&mut app, "c1", NotificationLevel::All);
        set_notification_level(&mut app, "c2", NotificationLevel::All);
        app.current = Some("c1".into());
        app.cycle_notification_level();
        tokio::time::timeout(Duration::from_secs(3), async {
            loop {
                if c1_arrived_rx.try_recv().is_ok() {
                    return;
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("c1 の PATCH が届かなかった");
        // c1 の応答がまだ返っていないことを確認してから、別チャンネルの操作をする。
        app.current = Some("c2".into());
        app.api = ApiClient::new(
            reqwest::Client::new(),
            &c2_server.uri(),
            Credentials::Dev("u1".into()),
        );
        app.cycle_notification_level();
        tokio::time::timeout(Duration::from_secs(3), async {
            loop {
                if !received_notification_level_requests(&c2_server, "c2")
                    .await
                    .is_empty()
                {
                    return;
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("c1 の応答を待つあいだに c2 の PATCH が届かなかった");
        // c2 の到着を確認できたので、c1 の応答を解放する。
        let _ = release_c1.send(());
        assert_eq!(
            notification_level_requests(&c1_server, "c1", 1).await,
            ["mentions"]
        );
        assert_eq!(
            received_notification_level_requests(&c2_server, "c2").await,
            ["mentions"]
        );
    }

    #[tokio::test]
    async fn notification_level_operations_are_isolated_per_channel() {
        use wiremock::{
            Mock, MockServer, ResponseTemplate,
            matchers::{method, path},
        };
        let server = MockServer::start().await;
        Mock::given(method("PATCH"))
            .and(path("/api/channels/c1/notification-settings"))
            .respond_with(ResponseTemplate::new(200).set_body_json(serde_json::json!({
                "data": { "level": "mentions" },
                "txid": "7",
            })))
            .mount(&server)
            .await;
        Mock::given(method("PATCH"))
            .and(path("/api/channels/c2/notification-settings"))
            .respond_with(ResponseTemplate::new(200).set_body_json(serde_json::json!({
                "data": { "level": "mentions" },
                "txid": "7",
            })))
            .mount(&server)
            .await;
        let (mut app, _rx) = api_test_app(&server.uri());
        set_notification_level(&mut app, "c1", NotificationLevel::All);
        set_notification_level(&mut app, "c2", NotificationLevel::All);
        app.current = Some("c1".into());
        app.cycle_notification_level();
        app.current = Some("c2".into());
        app.cycle_notification_level();
        app.current = Some("c1".into());
        app.cycle_notification_level();
        // c2 の操作で c1 の選んだ値が消えていない。
        assert_eq!(
            app.notification_level_selected.get("c1"),
            Some(&NotificationLevel::Mute)
        );
        assert_eq!(
            app.notification_level_selected.get("c2"),
            Some(&NotificationLevel::Mentions)
        );
        assert_eq!(
            notification_level_requests(&server, "c1", 2).await,
            ["mentions", "mute"]
        );
        assert_eq!(
            notification_level_requests(&server, "c2", 1).await,
            ["mentions"]
        );
    }

    #[tokio::test]
    async fn notification_level_failure_reverts_the_selected_value() {
        use wiremock::{
            Mock, MockServer, ResponseTemplate,
            matchers::{method, path},
        };
        let server = MockServer::start().await;
        Mock::given(method("PATCH"))
            .and(path("/api/channels/c1/notification-settings"))
            .respond_with(
                ResponseTemplate::new(500).set_body_json(serde_json::json!({ "error": "NG" })),
            )
            .up_to_n_times(1)
            .expect(1)
            .mount(&server)
            .await;
        Mock::given(method("PATCH"))
            .and(path("/api/channels/c1/notification-settings"))
            .respond_with(ResponseTemplate::new(200).set_body_json(serde_json::json!({
                "data": { "level": "mentions" },
                "txid": "7",
            })))
            .mount(&server)
            .await;
        let (mut app, mut rx) = api_test_app(&server.uri());
        set_notification_level(&mut app, "c1", NotificationLevel::All);
        app.current = Some("c1".into());
        app.cycle_notification_level();
        for _ in 0..2 {
            let event = tokio::time::timeout(Duration::from_secs(3), rx.recv())
                .await
                .unwrap()
                .unwrap();
            app.on_app_event(event);
        }
        assert!(app.notification_level_pending.is_empty());
        // 確定値 All まで戻る。Store と一致した時点で選択値は消えても、基準は All のまま。
        assert_eq!(
            app.notification_level_selected
                .get("c1")
                .copied()
                .unwrap_or_else(|| app.store.notification_level("c1", "u1")),
            NotificationLevel::All
        );
        assert_eq!(
            app.notification_level_confirmed.get("c1"),
            Some(&NotificationLevel::All)
        );
        assert!(
            app.notice
                .as_ref()
                .is_some_and(|(message, _)| message.contains("通知設定の変更に失敗しました"))
        );
        // 失敗してもう一度選べる。store の値に戻っているので同じ値を送る。
        app.cycle_notification_level();
        assert_eq!(
            notification_level_requests(&server, "c1", 2).await,
            ["mentions", "mentions"]
        );
        for _ in 0..2 {
            let event = tokio::time::timeout(Duration::from_secs(3), rx.recv())
                .await
                .unwrap()
                .unwrap();
            app.on_app_event(event);
        }
        assert!(app.notification_level_pending.is_empty());
        assert!(
            app.notice
                .as_ref()
                .is_some_and(|(message, _)| message.contains("通知を メンション にしました"))
        );
    }

    #[tokio::test]
    async fn notification_level_override_is_cleared_when_shape_catches_up() {
        use wiremock::{
            Mock, MockServer, ResponseTemplate,
            matchers::{method, path},
        };
        let server = MockServer::start().await;
        Mock::given(method("PATCH"))
            .and(path("/api/channels/c1/notification-settings"))
            .respond_with(ResponseTemplate::new(200).set_body_json(serde_json::json!({
                "data": { "level": "mentions" },
                "txid": "7",
            })))
            .mount(&server)
            .await;
        let (mut app, mut rx) = api_test_app(&server.uri());
        set_notification_level(&mut app, "c1", NotificationLevel::All);
        app.current = Some("c1".into());
        app.cycle_notification_level();
        assert_eq!(
            app.notification_level_selected.get("c1"),
            Some(&NotificationLevel::Mentions)
        );
        // PATCH が残っているあいだは、Store が一致しても古い Shape で上書きを消さない。
        set_notification_level(&mut app, "c1", NotificationLevel::All);
        assert_eq!(
            app.notification_level_selected.get("c1"),
            Some(&NotificationLevel::Mentions)
        );
        for _ in 0..2 {
            let event = tokio::time::timeout(Duration::from_secs(3), rx.recv())
                .await
                .unwrap()
                .unwrap();
            app.on_app_event(event);
        }
        // すべての PATCH が終わり、選んだ値が届いたら store を正本に戻す。
        set_notification_level(&mut app, "c1", NotificationLevel::Mentions);
        assert!(!app.notification_level_selected.contains_key("c1"));
        app.cycle_notification_level();
        assert_eq!(
            notification_level_requests(&server, "c1", 2).await,
            ["mentions", "mute"]
        );
    }

    #[tokio::test]
    async fn notification_level_failure_keeps_the_last_saved_value_under_stale_shape() {
        use wiremock::{
            Mock, MockServer, ResponseTemplate,
            matchers::{body_json, method, path},
        };
        let server = MockServer::start().await;
        // 最初の all -> mentions は成功するが、Shape は all のまま届かない。
        Mock::given(method("PATCH"))
            .and(path("/api/channels/c1/notification-settings"))
            .and(body_json(serde_json::json!({ "level": "mentions" })))
            .respond_with(ResponseTemplate::new(200).set_body_json(serde_json::json!({
                "data": { "level": "mentions" },
                "txid": "7",
            })))
            .up_to_n_times(1)
            .expect(1)
            .mount(&server)
            .await;
        // Shape が古い間に要求した mute は失敗する。
        Mock::given(method("PATCH"))
            .and(path("/api/channels/c1/notification-settings"))
            .and(body_json(serde_json::json!({ "level": "mute" })))
            .respond_with(
                ResponseTemplate::new(500).set_body_json(serde_json::json!({ "error": "NG" })),
            )
            .up_to_n_times(1)
            .expect(1)
            .mount(&server)
            .await;
        // 再試行の mute は成功する。
        Mock::given(method("PATCH"))
            .and(path("/api/channels/c1/notification-settings"))
            .and(body_json(serde_json::json!({ "level": "mute" })))
            .respond_with(ResponseTemplate::new(200).set_body_json(serde_json::json!({
                "data": { "level": "mute" },
                "txid": "7",
            })))
            .mount(&server)
            .await;
        let (mut app, mut rx) = api_test_app(&server.uri());
        set_notification_level(&mut app, "c1", NotificationLevel::All);
        app.current = Some("c1".into());
        app.cycle_notification_level();
        assert_eq!(
            notification_level_requests(&server, "c1", 1).await,
            ["mentions"]
        );
        for _ in 0..2 {
            let event = tokio::time::timeout(Duration::from_secs(3), rx.recv())
                .await
                .unwrap()
                .unwrap();
            app.on_app_event(event);
        }
        assert!(app.notification_level_in_flight.is_empty());
        assert_eq!(
            app.store.notification_level("c1", "u1"),
            NotificationLevel::All
        );
        assert_eq!(
            app.notification_level_confirmed.get("c1"),
            Some(&NotificationLevel::Mentions)
        );
        assert_eq!(
            app.notification_level_selected.get("c1"),
            Some(&NotificationLevel::Mentions)
        );

        // Shape がまだ all の間に次の変更を失敗させる。
        app.cycle_notification_level();
        assert_eq!(
            notification_level_requests(&server, "c1", 2).await,
            ["mentions", "mute"]
        );
        for _ in 0..2 {
            let event = tokio::time::timeout(Duration::from_secs(3), rx.recv())
                .await
                .unwrap()
                .unwrap();
            app.on_app_event(event);
        }
        assert!(app.notification_level_in_flight.is_empty());
        // 古い Store で上書きせず、直近の PATCH 成功値を戻り先に保つ。
        assert_eq!(
            app.notification_level_confirmed.get("c1"),
            Some(&NotificationLevel::Mentions)
        );
        assert_eq!(
            app.notification_level_selected.get("c1"),
            Some(&NotificationLevel::Mentions)
        );

        // 再試行は保存済みの mentions を基準に mute を送る。古い all を基準にすると
        // mentions を送ってしまい、サーバーの設定とずれたままになる。
        app.cycle_notification_level();
        assert_eq!(
            notification_level_requests(&server, "c1", 3).await,
            ["mentions", "mute", "mute"]
        );
    }

    #[tokio::test]
    async fn notification_level_stale_shape_keeps_selection_until_patches_finish() {
        use wiremock::{
            Mock, MockServer, ResponseTemplate,
            matchers::{body_json, method, path},
        };
        let server = MockServer::start().await;
        for level in ["mentions", "mute", "all"] {
            Mock::given(method("PATCH"))
                .and(path("/api/channels/c1/notification-settings"))
                .and(body_json(serde_json::json!({ "level": level })))
                .respond_with(ResponseTemplate::new(200).set_body_json(serde_json::json!({
                    "data": { "level": level },
                    "txid": "7",
                })))
                .up_to_n_times(1)
                .expect(1)
                .mount(&server)
                .await;
        }
        let (mut app, mut rx) = api_test_app(&server.uri());
        set_notification_level(&mut app, "c1", NotificationLevel::All);
        app.current = Some("c1".into());
        app.cycle_notification_level();
        app.cycle_notification_level();
        app.cycle_notification_level();
        assert_eq!(
            app.notification_level_selected.get("c1"),
            Some(&NotificationLevel::All)
        );
        // 連打で All に戻った直後、Store がまだ All のときに古い Shape が届いても解除しない。
        set_notification_level(&mut app, "c1", NotificationLevel::All);
        assert_eq!(
            app.notification_level_selected.get("c1"),
            Some(&NotificationLevel::All)
        );
        // PATCH の反映で Store が Mentions になっても、選択値は All のまま。
        set_notification_level(&mut app, "c1", NotificationLevel::Mentions);
        assert_eq!(
            app.notification_level_selected.get("c1"),
            Some(&NotificationLevel::All)
        );
        for _ in 0..6 {
            let event = tokio::time::timeout(Duration::from_secs(3), rx.recv())
                .await
                .unwrap()
                .unwrap();
            app.on_app_event(event);
        }
        assert!(app.notification_level_in_flight.is_empty());
        // すべての PATCH が終わり、Store が All に追いついたので選択値を解除する。
        set_notification_level(&mut app, "c1", NotificationLevel::All);
        assert!(!app.notification_level_selected.contains_key("c1"));
        // 4 回目は Mentions を送る（Mentions 基準だと Mute になってしまう）。
        app.cycle_notification_level();
        assert_eq!(
            notification_level_requests(&server, "c1", 4).await,
            ["mentions", "mute", "all", "mentions"]
        );
    }

    #[tokio::test]
    async fn notification_level_consecutive_failures_keep_the_confirmed_value() {
        use wiremock::{
            Mock, MockServer, ResponseTemplate,
            matchers::{method, path},
        };
        let server = MockServer::start().await;
        Mock::given(method("PATCH"))
            .and(path("/api/channels/c1/notification-settings"))
            .respond_with(
                ResponseTemplate::new(500).set_body_json(serde_json::json!({ "error": "NG" })),
            )
            .mount(&server)
            .await;
        let (mut app, mut rx) = api_test_app(&server.uri());
        set_notification_level(&mut app, "c1", NotificationLevel::All);
        app.current = Some("c1".into());
        // All を確定値にしたまま、Mentions と Mute を続けて要求して両方失敗させる。
        app.cycle_notification_level();
        app.cycle_notification_level();
        assert_eq!(
            notification_level_requests(&server, "c1", 2).await,
            ["mentions", "mute"]
        );
        for _ in 0..4 {
            let event = tokio::time::timeout(Duration::from_secs(3), rx.recv())
                .await
                .unwrap()
                .unwrap();
            app.on_app_event(event);
        }
        assert!(app.notification_level_pending.is_empty());
        assert!(app.notification_level_in_flight.is_empty());
        assert_eq!(
            app.notification_level_confirmed.get("c1"),
            Some(&NotificationLevel::All)
        );
        assert_eq!(
            app.notification_level_selected
                .get("c1")
                .copied()
                .unwrap_or_else(|| app.store.notification_level("c1", "u1")),
            NotificationLevel::All
        );
        // 連続失敗のあとの操作は、実際に残っている All から Mentions を送る。
        app.cycle_notification_level();
        assert_eq!(
            notification_level_requests(&server, "c1", 3).await,
            ["mentions", "mute", "mentions"]
        );
    }

    #[tokio::test]
    async fn notification_level_first_failure_does_not_undo_a_later_request_of_the_same_value() {
        use wiremock::{
            Mock, MockServer, ResponseTemplate,
            matchers::{body_json, method, path},
        };
        let server = MockServer::start().await;
        // 1 回目の Mentions だけ失敗させる。4 回目も Mentions なので、値だけで照合すると
        // 1 回目の失敗が 4 回目の選択値を取り消してしまう。
        Mock::given(method("PATCH"))
            .and(path("/api/channels/c1/notification-settings"))
            .and(body_json(serde_json::json!({ "level": "mentions" })))
            .respond_with(
                ResponseTemplate::new(500).set_body_json(serde_json::json!({ "error": "NG" })),
            )
            .up_to_n_times(1)
            .expect(1)
            .mount(&server)
            .await;
        for level in ["mentions", "mute", "all"] {
            Mock::given(method("PATCH"))
                .and(path("/api/channels/c1/notification-settings"))
                .and(body_json(serde_json::json!({ "level": level })))
                .respond_with(ResponseTemplate::new(200).set_body_json(serde_json::json!({
                    "data": { "level": level },
                    "txid": "7",
                })))
                .mount(&server)
                .await;
        }
        let (mut app, mut rx) = api_test_app(&server.uri());
        set_notification_level(&mut app, "c1", NotificationLevel::All);
        app.current = Some("c1".into());
        for _ in 0..4 {
            app.cycle_notification_level();
        }
        assert_eq!(
            notification_level_requests(&server, "c1", 4).await,
            ["mentions", "mute", "all", "mentions"]
        );
        // 1 回目の失敗の完了だけを処理する。4 回目がまだ送信中なので選択値は Mentions のまま。
        for _ in 0..2 {
            let event = tokio::time::timeout(Duration::from_secs(3), rx.recv())
                .await
                .unwrap()
                .unwrap();
            app.on_app_event(event);
        }
        assert!(app.notification_level_pending.contains_key("c1"));
        assert_eq!(
            app.notification_level_selected.get("c1"),
            Some(&NotificationLevel::Mentions)
        );
        for _ in 0..6 {
            let event = tokio::time::timeout(Duration::from_secs(3), rx.recv())
                .await
                .unwrap()
                .unwrap();
            app.on_app_event(event);
        }
        assert!(app.notification_level_pending.is_empty());
        assert!(app.notification_level_in_flight.is_empty());
        // 最新の操作が成功したので確定値は Mentions。次の操作は Mute を送る。
        assert_eq!(
            app.notification_level_confirmed.get("c1"),
            Some(&NotificationLevel::Mentions)
        );
        app.cycle_notification_level();
        assert_eq!(
            notification_level_requests(&server, "c1", 5).await,
            ["mentions", "mute", "all", "mentions", "mute"]
        );
    }

    #[tokio::test]
    async fn notification_level_waits_for_the_users_own_setting_row() {
        use wiremock::{
            Mock, MockServer, ResponseTemplate,
            matchers::{method, path},
        };
        let server = MockServer::start().await;
        Mock::given(method("PATCH"))
            .and(path("/api/channels/c1/notification-settings"))
            .respond_with(ResponseTemplate::new(200).set_body_json(serde_json::json!({
                "data": { "level": "mentions" },
                "txid": "7",
            })))
            .mount(&server)
            .await;
        let (mut app, _rx) = api_test_app(&server.uri());
        app.current = Some("c1".into());
        // 設定行が届いていないと既定値から計算してしまうので、何も送らない。
        app.cycle_notification_level();
        assert!(
            app.notice
                .as_ref()
                .is_some_and(|(message, _)| message.contains("通知設定を読み込み中"))
        );
        assert!(app.notification_level_pending.is_empty());
        // 他人の設定行だけではまだ始めない。
        set_notification_level_for(&mut app, "c1", "u2", NotificationLevel::All);
        app.cycle_notification_level();
        tokio::time::sleep(Duration::from_millis(50)).await;
        assert!(
            received_notification_level_requests(&server, "c1")
                .await
                .is_empty()
        );
        // 自分の行が届いたら、実際の Mute から All へ循環する。
        // 行がないと既定の Mentions から Mute を送ってしまう。
        set_notification_level(&mut app, "c1", NotificationLevel::Mute);
        app.cycle_notification_level();
        assert_eq!(notification_level_requests(&server, "c1", 1).await, ["all"]);
    }

    #[tokio::test]
    async fn thread_refreshes_are_serial_and_bursts_collapse_to_one_followup() {
        use wiremock::{
            Mock, MockServer, ResponseTemplate,
            matchers::{method, path},
        };
        let server = MockServer::start().await;
        Mock::given(method("GET"))
            .and(path("/api/threads"))
            .respond_with(
                ResponseTemplate::new(200)
                    .set_delay(Duration::from_millis(50))
                    .set_body_json(serde_json::json!({"items":[],"next_cursor":null})),
            )
            .expect(2)
            .mount(&server)
            .await;
        let (mut app, mut rx) = api_test_app(&server.uri());
        app.refresh_threads();
        for _ in 0..10 {
            app.refresh_threads();
        }
        assert!(app.thread_in_flight[0]);
        assert_eq!(app.thread_pending[0], Some(false));
        for _ in 0..4 {
            let event = tokio::time::timeout(Duration::from_secs(3), rx.recv())
                .await
                .unwrap()
                .unwrap();
            app.on_app_event(event);
        }
        assert!(!app.thread_in_flight[0]);
        assert!(app.thread_pending[0].is_none());
        app.terminal_active = false;
        app.refresh_threads();
        assert!(!app.thread_in_flight[0]);
        assert_eq!(app.thread_pending[0], Some(false));
    }

    #[tokio::test]
    async fn membership_changes_refresh_the_thread_index() {
        use wiremock::{
            Mock, MockServer, ResponseTemplate,
            matchers::{method, path},
        };
        for join in [true, false] {
            let server = MockServer::start().await;
            Mock::given(method("POST"))
                .and(path(if join {
                    "/api/channels/c1/join"
                } else {
                    "/api/channels/c1/leave"
                }))
                .respond_with(
                    ResponseTemplate::new(200)
                        .set_body_json(serde_json::json!({"data":{},"txid":"42"})),
                )
                .expect(1)
                .mount(&server)
                .await;
            Mock::given(method("GET"))
                .and(path("/api/threads"))
                .respond_with(
                    ResponseTemplate::new(200)
                        .set_body_json(serde_json::json!({"items":[],"next_cursor":null})),
                )
                .expect(1)
                .mount(&server)
                .await;
            let (mut app, mut rx) = api_test_app(&server.uri());
            app.focus = Focus::Messages;
            app.current = Some("c1".into());
            app.join_or_leave(join);
            let event = tokio::time::timeout(Duration::from_secs(3), rx.recv())
                .await
                .unwrap()
                .unwrap();
            assert!(matches!(
                &event,
                AppEvent::ThreadsChanged { reopened: None }
            ));
            app.on_app_event(event);
            let event = tokio::time::timeout(Duration::from_secs(3), rx.recv())
                .await
                .unwrap()
                .unwrap();
            assert!(matches!(&event, AppEvent::Threads { .. }));
            app.on_app_event(event);
            assert!(app.notice.is_none());
        }
    }

    #[tokio::test]
    async fn committed_reopen_stays_successful_when_the_index_is_unavailable() {
        use wiremock::{
            Mock, MockServer, ResponseTemplate,
            matchers::{method, path},
        };
        let server = MockServer::start().await;
        Mock::given(method("POST"))
            .and(path("/api/threads/root/unarchive"))
            .respond_with(
                ResponseTemplate::new(200)
                    .set_body_json(serde_json::json!({"data":{},"txid":"42"})),
            )
            .expect(1)
            .mount(&server)
            .await;
        Mock::given(method("GET"))
            .and(path("/api/threads"))
            .respond_with(ResponseTemplate::new(503))
            .expect(1)
            .mount(&server)
            .await;
        let (mut app, mut rx) = api_test_app(&server.uri());
        // 履歴一覧を取得しなくても、購読中の親投稿から再開結果を確定する。
        for (shape, key, row) in [
            (
                ShapeId::Channels,
                "c1",
                serde_json::json!({
                    "id":"c1", "channel_name":"general", "is_private":"f"
                }),
            ),
            (
                ShapeId::ChannelUsers,
                "cu1",
                serde_json::json!({"id":"cu1", "channel_id":"c1", "user_id":"u1"}),
            ),
            (
                ShapeId::Messages("c1".into()),
                "root",
                serde_json::json!({
                    "id":"root", "channel_id":"c1", "user_id":"u1", "content":"Thread",
                    "created_at":"2026-11-01 00:00:00", "thread_archive_at":"2026-11-10 00:00:00"
                }),
            ),
        ] {
            app.on_shape(ShapeEvent::Batch(
                shape,
                Batch {
                    changes: vec![electric::Change::Upsert {
                        key: key.into(),
                        row: row.as_object().unwrap().clone(),
                    }],
                    ..Default::default()
                },
            ));
        }
        app.current = Some("c1".into());
        assert!(app.active_threads.is_empty());
        assert!(app.archived_threads.is_empty());
        app.focus = Focus::Thread;
        app.thread = Some(ThreadView {
            root_id: "root".into(),
            selected: None,
            scroll: 0,
            inner_scroll: 0,
        });
        app.reopen_thread();
        let event = tokio::time::timeout(Duration::from_secs(3), rx.recv())
            .await
            .unwrap()
            .unwrap();
        assert!(matches!(&event, AppEvent::ThreadsChanged { reopened: Some(id) } if id == "root"));
        app.on_app_event(event);
        assert!(app.active_threads.is_empty());
        app.close_thread();
        assert!(!app.sidebar_items().contains(&SidebarItem::Thread {
            channel_id: "c1".into(),
            id: "root".into(),
            pinned: false,
        }));
        let event = tokio::time::timeout(Duration::from_secs(3), rx.recv())
            .await
            .unwrap()
            .unwrap();
        assert!(matches!(&event, AppEvent::ThreadsFailed { .. }));
        app.on_app_event(event);
        assert!(app.active_threads.is_empty());
        assert!(
            app.notice
                .as_ref()
                .unwrap()
                .0
                .starts_with("スレッド一覧を取得できませんでした")
        );
    }

    #[tokio::test]
    async fn deleting_a_message_refreshes_the_thread_index() {
        use wiremock::{
            Mock, MockServer, ResponseTemplate,
            matchers::{method, path},
        };
        let server = MockServer::start().await;
        Mock::given(method("DELETE"))
            .and(path("/api/messages/root"))
            .respond_with(
                ResponseTemplate::new(200)
                    .set_body_json(serde_json::json!({"data":{},"txid":"42"})),
            )
            .expect(1)
            .mount(&server)
            .await;
        Mock::given(method("GET"))
            .and(path("/api/threads"))
            .respond_with(
                ResponseTemplate::new(200)
                    .set_body_json(serde_json::json!({"items":[],"next_cursor":null})),
            )
            .expect(1)
            .mount(&server)
            .await;
        let (mut app, mut rx) = api_test_app(&server.uri());
        app.current = Some("c1".into());
        app.active_threads.push(ThreadSummary {
            id: "root".into(),
            channel_id: "c1".into(),
            content: "Thread".into(),
            thread_archive_at: None,
            reply_count: 1,
        });
        app.mode = Mode::ConfirmDelete {
            message_id: "root".into(),
        };
        app.on_terminal_event(Event::Key(KeyEvent::new(
            KeyCode::Char('y'),
            KeyModifiers::NONE,
        )));
        for _ in 0..2 {
            let event = tokio::time::timeout(Duration::from_secs(3), rx.recv())
                .await
                .unwrap()
                .unwrap();
            app.on_app_event(event);
        }
        assert!(app.active_threads.is_empty());
        assert!(app.notice.is_none());
    }

    #[tokio::test]
    async fn pending_changes_do_not_reach_the_api_after_a_thread_is_archived() {
        let server = wiremock::MockServer::start().await;
        let (mut app, mut rx) = api_test_app(&server.uri());
        app.current = Some("c1".into());
        app.archived_threads.push(ThreadSummary {
            id: "root".into(),
            channel_id: "c1".into(),
            content: "Archived".into(),
            thread_archive_at: Some("2026-11-10".into()),
            reply_count: 1,
        });
        app.mode = Mode::ConfirmDelete {
            message_id: "root".into(),
        };
        app.on_terminal_event(Event::Key(KeyEvent::new(
            KeyCode::Char('y'),
            KeyModifiers::NONE,
        )));
        assert_eq!(app.mode, Mode::Normal);
        app.mode = Mode::React {
            message_id: "root".into(),
            input: "thumbsup".into(),
        };
        app.on_terminal_event(Event::Key(KeyEvent::new(
            KeyCode::Enter,
            KeyModifiers::NONE,
        )));
        assert_eq!(app.mode, Mode::Normal);
        app.mode = Mode::Insert;
        app.target = Target::Edit("root".into());
        app.composer = composer_with("Edited reply");
        app.on_terminal_event(Event::Key(KeyEvent::new(
            KeyCode::Enter,
            KeyModifiers::NONE,
        )));
        assert_eq!(app.composer.lines().join("\n"), "Edited reply");
        assert!(
            tokio::time::timeout(Duration::from_millis(200), rx.recv())
                .await
                .is_err()
        );
        assert!(
            server
                .received_requests()
                .await
                .unwrap()
                .iter()
                .all(|request| request.method == "GET")
        );
    }

    #[tokio::test]
    async fn encrypted_channels_do_not_send_plaintext() {
        let server = wiremock::MockServer::start().await;
        let (mut app, _rx) = api_test_app(&server.uri());
        app.on_shape(ShapeEvent::Batch(
            ShapeId::Channels,
            Batch {
                changes: vec![electric::Change::Upsert {
                    key: "c1".into(),
                    row: serde_json::json!({
                        "id":"c1", "channel_name":"secret", "is_private":"t", "encrypted":"t"
                    })
                    .as_object()
                    .unwrap()
                    .clone(),
                }],
                ..Default::default()
            },
        ));
        app.current = Some("c1".into());
        for target in [
            Target::Channel,
            Target::Reply("root".into()),
            Target::Edit("root".into()),
        ] {
            app.mode = Mode::Insert;
            app.target = target;
            app.composer = composer_with("secret text");
            app.submit();
            // 下書きは消さずに残す。
            assert_eq!(app.composer.lines().join("\n"), "secret text");
        }
        // Channels の再同期で行が消えても、暗号化として扱い続ける。
        app.on_shape(ShapeEvent::Batch(
            ShapeId::Channels,
            Batch {
                reset: true,
                ..Default::default()
            },
        ));
        assert!(app.store.channel("c1").is_none());
        for target in [
            Target::Channel,
            Target::Reply("root".into()),
            Target::Edit("root".into()),
        ] {
            app.mode = Mode::Insert;
            app.target = target;
            app.composer = composer_with("secret after reset");
            app.submit();
            assert_eq!(app.composer.lines().join("\n"), "secret after reset");
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
        assert!(
            server
                .received_requests()
                .await
                .unwrap()
                .iter()
                .all(|request| request.method == "GET")
        );
        assert!(app.notice.is_some());
    }

    #[tokio::test]
    async fn channels_without_a_row_do_not_send_until_synced() {
        let server = wiremock::MockServer::start().await;
        let (mut app, _rx) = api_test_app(&server.uri());
        // 暗号化か分からないチャンネル（再同期中で行がない）には送らない。
        app.current = Some("c9".into());
        app.mode = Mode::Insert;
        app.target = Target::Channel;
        app.composer = composer_with("unknown channel");
        app.submit();
        assert_eq!(app.composer.lines().join("\n"), "unknown channel");
        tokio::time::sleep(Duration::from_millis(100)).await;
        assert!(
            server
                .received_requests()
                .await
                .unwrap()
                .iter()
                .all(|request| request.method == "GET")
        );
    }

    /// 鍵待ちの行があるときに、端末の管理のタスクが暗号ストアのロックを持ったまま鍵を取り込み、
    /// そのあいだに別の行が届いても、鍵待ちの行を復号し直す（数えだけを進めない）。
    #[tokio::test]
    async fn rows_waiting_for_keys_are_retried_even_when_the_lock_was_busy() {
        use crate::e2ee::store::{CryptoStore, ToDeviceRow, UndecryptableReason};
        const ME: &str = "00000000-0000-4000-8000-0000000000b0";
        const SENDER: &str = "00000000-0000-4000-8000-0000000000a0";
        const CHANNEL: &str = "00000000-0000-4000-8000-0000000000c0";
        let dir = tempfile::tempdir().unwrap();
        let mut opened = CryptoStore::open(dir.path(), ME).unwrap().store;
        opened.mark_registered().unwrap();
        let store = std::sync::Arc::new(tokio::sync::Mutex::new(opened));
        let server = wiremock::MockServer::start().await;
        let (mut app, mut rx) = api_test_app(&server.uri());
        let (_stores_tx, stores) =
            tokio::sync::watch::channel(Some((ME.to_owned(), store.clone())));
        app.attach_encryption(super::super::encryption::E2eeContext {
            oidc: None,
            stores,
            crypto_root: None,
            events: None,
        });
        app.current = Some(CHANNEL.into());

        // 送信者の端末のセッション。鍵（インデックス 0 から）は、あとで届ける。
        let sender =
            zoo_crypto::DeviceAccount::new(SENDER, &uuid::Uuid::new_v4().to_string()).unwrap();
        let mut outbound = zoo_crypto::OutboundSession::new(CHANNEL, 1, 0);
        let room_key = outbound.room_key();
        let mut encrypted_row = |id: &str| {
            let ciphertext = outbound
                .encrypt(
                    &sender,
                    &zoo_crypto::OutgoingMessage {
                        message_id: id.into(),
                        parent_id: None,
                        revision: 0,
                        content: zoo_crypto::MessageContent {
                            body: format!("本文 {id}"),
                            format: "mfm".into(),
                            kind: "message".into(),
                        },
                        mentions: Default::default(),
                        attachments: Vec::new(),
                    },
                )
                .unwrap();
            serde_json::json!({ "id": id, "user_id": SENDER, "channel_id": CHANNEL, "content": "",
                                "created_at": "2026-11-01 04:00:00", "epoch": "1", "revision": "0",
                                "ciphertext": ciphertext.to_string() })
        };
        let x = encrypted_row("x");
        let y = encrypted_row("y");
        fn feed(app: &mut App, id: &str, row: serde_json::Value) {
            app.on_shape(ShapeEvent::Batch(
                ShapeId::Messages(CHANNEL.into()),
                Batch {
                    changes: vec![electric::Change::Upsert {
                        key: id.into(),
                        row: row.as_object().unwrap().clone(),
                    }],
                    up_to_date: true,
                    ..Default::default()
                },
            ));
        }
        async fn decrypted(app: &mut App, rx: &mut mpsc::UnboundedReceiver<AppEvent>) {
            loop {
                match rx.recv().await.expect("イベントが届く") {
                    event @ AppEvent::Decrypted { .. } => {
                        app.on_app_event(event);
                        return;
                    }
                    other => app.on_app_event(other),
                }
            }
        }
        fn shown(app: &App, id: &str) -> Result<String, UndecryptableReason> {
            let message = app.store.message(CHANNEL, id).unwrap();
            match app.decryptions.shown(message, true) {
                Shown::Decrypted { message, .. } => Ok(message.body.clone()),
                Shown::Undecryptable(reason) => Err(reason),
                _ => panic!("暗号化したメッセージとして出す"),
            }
        }

        feed(&mut app, "x", x);
        app.request_decryptions();
        decrypted(&mut app, &mut rx).await;
        assert_eq!(shown(&app, "x"), Err(UndecryptableReason::KeyMissing));

        // 端末の管理のタスクがロックを持ったまま鍵を取り込む。そのあいだに行 Y が届き、復号を頼む
        // （ロックを取れないので、鍵待ちの行を復号し直すかは確かめられない）。
        let mut guard = store.lock().await;
        feed(&mut app, "y", y);
        app.request_decryptions();
        let request = guard.registration_request();
        let recipient =
            zoo_crypto::verify_device_keys(&request["device_keys"], ME, guard.device_id()).unwrap();
        let fallback = guard
            .prepare_key_upload(50, false)
            .unwrap()
            .unwrap()
            .fallback_keys;
        let key = fallback
            .as_object()
            .unwrap()
            .values()
            .next()
            .unwrap()
            .clone();
        let mut olm = sender
            .create_outbound_olm_session(&recipient, &key)
            .unwrap();
        let content = sender
            .encrypt_room_key(&mut olm, &recipient, &room_key)
            .unwrap();
        let row = ToDeviceRow {
            id: "1".into(),
            sender_user_id: SENDER.into(),
            r#type: "m.room.encrypted".into(),
            content,
        };
        let device_keys =
            serde_json::json!({ SENDER: { sender.device_id(): sender.device_keys() } });
        let result = guard
            .process_to_device(std::slice::from_ref(&row), &device_keys)
            .unwrap();
        assert_eq!(result.room_keys, 1);
        drop(guard);
        decrypted(&mut app, &mut rx).await;
        assert_eq!(shown(&app, "y").as_deref(), Ok("本文 y"));
        assert_eq!(
            shown(&app, "x").as_deref(),
            Ok("本文 x"),
            "鍵が届いたので、鍵待ちの行も復号し直す"
        );
    }

    pub(super) fn upsert_rows(app: &mut App, shape: ShapeId, rows: &[(&str, serde_json::Value)]) {
        for (key, row) in rows {
            app.on_shape(ShapeEvent::Batch(
                shape.clone(),
                Batch {
                    changes: vec![electric::Change::Upsert {
                        key: (*key).into(),
                        row: row.as_object().unwrap().clone(),
                    }],
                    ..Default::default()
                },
            ));
        }
    }

    fn mark_synced(app: &mut App, shape: ShapeId) {
        app.on_shape(ShapeEvent::Batch(
            shape,
            Batch {
                up_to_date: true,
                ..Default::default()
            },
        ));
    }

    fn pinned_test_app(server: &wiremock::MockServer) -> (App, mpsc::UnboundedReceiver<AppEvent>) {
        let (mut app, rx) = api_test_app(&server.uri());
        upsert_rows(
            &mut app,
            ShapeId::Channels,
            &[
                (
                    "c1",
                    serde_json::json!({
                        "id": "c1", "channel_name": "general", "is_private": "f"
                    }),
                ),
                (
                    "c2",
                    serde_json::json!({
                        "id": "c2", "channel_name": "design", "is_private": "f"
                    }),
                ),
            ],
        );
        upsert_rows(
            &mut app,
            ShapeId::UserPinnedChannels,
            &[
                (
                    "p1",
                    serde_json::json!({
                        "user_id": "u1", "channel_id": "c1", "position": 0,
                        "created_at": "2026-11-11 00:00:00", "updated_at": "2026-11-11 00:00:00"
                    }),
                ),
                (
                    "p2",
                    serde_json::json!({
                        "user_id": "u1", "channel_id": "c2", "position": 1,
                        "created_at": "2026-11-11 00:00:00", "updated_at": "2026-11-11 00:00:00"
                    }),
                ),
            ],
        );
        app.focus = Focus::Sidebar;
        app.sidebar_index = 0;
        (app, rx)
    }

    #[tokio::test]
    async fn unpinning_hides_the_pin_before_the_response_and_restores_it_on_failure() {
        use wiremock::{
            Mock, MockServer, ResponseTemplate,
            matchers::{method, path},
        };
        let server = MockServer::start().await;
        Mock::given(method("DELETE"))
            .and(path("/api/channel-pins/c1"))
            .respond_with(ResponseTemplate::new(500))
            .mount(&server)
            .await;
        let (mut app, mut rx) = pinned_test_app(&server);
        assert_eq!(app.sidebar_items()[0], SidebarItem::Pinned("c1".into()));

        app.on_terminal_event(Event::Key(KeyEvent::new(
            KeyCode::Char('p'),
            KeyModifiers::NONE,
        )));
        // 応答を待たずに、ピンの行から外す。
        assert!(
            !app.sidebar_items()
                .contains(&SidebarItem::Pinned("c1".into()))
        );

        let mut finished = false;
        for _ in 0..100 {
            match tokio::time::timeout(Duration::from_millis(50), rx.recv()).await {
                Ok(Some(event @ AppEvent::PinFinished { .. })) => {
                    app.on_app_event(event);
                    finished = true;
                    break;
                }
                Ok(Some(_)) => {}
                _ => break,
            }
        }
        assert!(finished);
        // 失敗したので、元の位置に戻る。
        assert_eq!(app.sidebar_items()[0], SidebarItem::Pinned("c1".into()));
    }

    #[tokio::test]
    async fn pressing_p_on_an_archived_unpinned_channel_does_not_send_a_request() {
        use wiremock::{
            Mock, MockServer, ResponseTemplate,
            matchers::{method, path},
        };
        let server = MockServer::start().await;
        Mock::given(method("POST"))
            .and(path("/api/channel-pins"))
            .respond_with(ResponseTemplate::new(200).set_body_json(serde_json::json!({
                "data": {},
                "txid": "1"
            })))
            .expect(0)
            .mount(&server)
            .await;
        let (mut app, _rx) = api_test_app(&server.uri());
        upsert_rows(
            &mut app,
            ShapeId::Channels,
            &[(
                "c1",
                serde_json::json!({
                    "id": "c1", "channel_name": "archived", "is_private": "f",
                    "archive_at": "2026-11-10 00:00:00"
                }),
            )],
        );
        app.focus = Focus::Sidebar;
        app.sidebar_index = 0;

        app.on_terminal_event(Event::Key(KeyEvent::new(
            KeyCode::Char('p'),
            KeyModifiers::NONE,
        )));

        assert!(
            app.notice
                .as_ref()
                .is_some_and(|(message, _)| message.contains("アーカイブ")),
            "unexpected notice: {:?}",
            app.notice
        );
        let posts = server
            .received_requests()
            .await
            .unwrap()
            .iter()
            .filter(|request| {
                request.method == wiremock::http::Method::POST
                    && request.url.path() == "/api/channel-pins"
            })
            .count();
        assert_eq!(posts, 0);
    }

    #[tokio::test]
    async fn pressing_p_on_an_unjoined_public_channel_as_a_guest_does_not_send_a_request() {
        use wiremock::{
            Mock, MockServer, ResponseTemplate,
            matchers::{method, path},
        };
        let server = MockServer::start().await;
        Mock::given(method("POST"))
            .and(path("/api/channel-pins"))
            .respond_with(ResponseTemplate::new(200).set_body_json(serde_json::json!({
                "data": {},
                "txid": "1"
            })))
            .expect(0)
            .mount(&server)
            .await;
        let (mut app, _rx) = api_test_app(&server.uri());
        upsert_rows(
            &mut app,
            ShapeId::Users,
            &[(
                "u1",
                serde_json::json!({
                    "id": "u1", "user_name": "alice", "display_name": "Alice",
                    "is_guest": "t"
                }),
            )],
        );
        mark_synced(&mut app, ShapeId::Users);
        upsert_rows(
            &mut app,
            ShapeId::Channels,
            &[(
                "c1",
                serde_json::json!({
                    "id": "c1", "channel_name": "public", "is_private": "f"
                }),
            )],
        );
        mark_synced(&mut app, ShapeId::ChannelUsers);
        app.focus = Focus::Sidebar;
        app.sidebar_index = 0;

        app.on_terminal_event(Event::Key(KeyEvent::new(
            KeyCode::Char('p'),
            KeyModifiers::NONE,
        )));

        assert!(
            app.notice
                .as_ref()
                .is_some_and(|(message, _)| message.contains("ゲスト")),
            "unexpected notice: {:?}",
            app.notice
        );
        let posts = server
            .received_requests()
            .await
            .unwrap()
            .iter()
            .filter(|request| {
                request.method == wiremock::http::Method::POST
                    && request.url.path() == "/api/channel-pins"
            })
            .count();
        assert_eq!(posts, 0);
    }

    #[tokio::test]
    async fn pressing_p_on_a_joined_public_channel_as_a_guest_sends_a_request() {
        use wiremock::{
            Mock, MockServer, ResponseTemplate,
            matchers::{method, path},
        };
        let server = MockServer::start().await;
        Mock::given(method("POST"))
            .and(path("/api/channel-pins"))
            .respond_with(ResponseTemplate::new(200).set_body_json(serde_json::json!({
                "data": { "version": 1 },
                "txid": "1"
            })))
            .expect(1)
            .mount(&server)
            .await;
        let (mut app, _rx) = api_test_app(&server.uri());
        upsert_rows(
            &mut app,
            ShapeId::Users,
            &[(
                "u1",
                serde_json::json!({
                    "id": "u1", "user_name": "alice", "display_name": "Alice",
                    "is_guest": "t"
                }),
            )],
        );
        mark_synced(&mut app, ShapeId::Users);
        upsert_rows(
            &mut app,
            ShapeId::Channels,
            &[(
                "c1",
                serde_json::json!({
                    "id": "c1", "channel_name": "public", "is_private": "f"
                }),
            )],
        );
        upsert_rows(
            &mut app,
            ShapeId::ChannelUsers,
            &[(
                "u1:c1",
                serde_json::json!({ "user_id": "u1", "channel_id": "c1" }),
            )],
        );
        mark_synced(&mut app, ShapeId::ChannelUsers);
        app.focus = Focus::Sidebar;
        app.sidebar_index = 0;

        app.on_terminal_event(Event::Key(KeyEvent::new(
            KeyCode::Char('p'),
            KeyModifiers::NONE,
        )));

        let mut sent = false;
        for _ in 0..100 {
            if server
                .received_requests()
                .await
                .unwrap()
                .iter()
                .any(|request| {
                    request.method == wiremock::http::Method::POST
                        && request.url.path() == "/api/channel-pins"
                })
            {
                sent = true;
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        assert!(sent, "a joined guest should be able to pin the channel");
    }

    #[tokio::test]
    async fn composing_waits_while_the_self_dm_is_being_created() {
        let (mut app, _rx) = api_test_app("http://127.0.0.1:1");
        app.current = Some("general".into());
        app.self_dm_pending = true;
        app.start_compose();
        assert_ne!(
            app.mode,
            Mode::Insert,
            "must not write into the previous channel"
        );
        // 失敗しても、別のチャンネルを開くまでは書けない。
        app.on_app_event(AppEvent::SelfDmFailed {
            seq: 0,
            definite_rejection: true,
            message: "x".into(),
        });
        assert!(app.self_dm_pending);
        app.start_compose();
        assert_ne!(app.mode, Mode::Insert);
        app.open_channel("other".into());
        assert!(!app.self_dm_pending);
        // 平文を作っている間に暗号化を選び直したら、最初の応答では開かず、あとの応答で開く。
        app.current = Some("general".into());
        app.create_self_dm(false);
        let first = app.create_seq;
        app.create_self_dm(true);
        let second = app.create_seq;
        assert_ne!(first, second);
        app.on_app_event(AppEvent::SelfDmCreated {
            seq: first,
            channel_id: "plain".into(),
            channel_name: "dm:u1:u1".into(),
            requested_encryption: false,
            encrypted: false,
            encrypt_dm_gen: 0,
        });
        assert_eq!(app.current.as_deref(), Some("general"));
        assert!(app.self_dm_pending);
        app.on_app_event(AppEvent::SelfDmCreated {
            seq: second,
            channel_id: "enc".into(),
            channel_name: "edm:u1:u1".into(),
            requested_encryption: true,
            encrypted: true,
            encrypt_dm_gen: 0,
        });
        assert_eq!(app.current.as_deref(), Some("enc"));
        assert!(!app.self_dm_pending);
        // 自分との DM を開いたあとに、古い作成の応答が届いても、送り先を変えない。
        app.on_app_event(AppEvent::Created {
            seq: first,
            channel_id: "stale".into(),
            channel_name: "dm:u1:u2".into(),
            requested_encryption: false,
            encrypted: false,
            encrypt_dm_gen: 0,
        });
        assert_eq!(app.current.as_deref(), Some("enc"));
        // 作成済みのチャンネルを明示的に開いたあとも、それ以前の作成の応答では変えない。
        app.create_self_dm(false);
        let before = app.create_seq;
        app.open_channel("memo".into());
        app.on_app_event(AppEvent::Created {
            seq: before,
            channel_id: "stale2".into(),
            channel_name: "dm:u1:u3".into(),
            requested_encryption: false,
            encrypted: false,
            encrypt_dm_gen: 0,
        });
        assert_eq!(app.current.as_deref(), Some("memo"));
        // 待つ間に別のチャンネルを開いてから届いた応答でも、変えない。
        app.create_self_dm(false);
        let pending = app.create_seq;
        app.open_channel("other".into());
        app.on_app_event(AppEvent::SelfDmCreated {
            seq: pending,
            channel_id: "late".into(),
            channel_name: "dm:u1:u1".into(),
            requested_encryption: false,
            encrypted: false,
            encrypt_dm_gen: 0,
        });
        assert_eq!(app.current.as_deref(), Some("other"));
    }

    #[tokio::test]
    async fn self_dm_row_shows_until_the_dm_exists() {
        let (mut app, _rx) = api_test_app("http://127.0.0.1:1");
        let sync = |app: &mut App, shape: ShapeId, rows: Vec<(&str, serde_json::Value)>| {
            app.on_shape(ShapeEvent::Batch(
                shape,
                Batch {
                    changes: rows
                        .into_iter()
                        .map(|(key, row)| electric::Change::Upsert {
                            key: key.into(),
                            row: row.as_object().unwrap().clone(),
                        })
                        .collect(),
                    up_to_date: true,
                    ..Default::default()
                },
            ));
        };
        // 同期の前は出さない（作成済みなのに、重複して見えないように）。
        assert!(!app.sidebar_items().contains(&SidebarItem::SelfDm));
        sync(&mut app, ShapeId::Channels, vec![]);
        sync(&mut app, ShapeId::ChannelUsers, vec![]);
        assert!(app.sidebar_items().contains(&SidebarItem::SelfDm));
        // 作成後は、通常の DM の行になる。
        sync(
            &mut app,
            ShapeId::Channels,
            vec![(
                "d1",
                serde_json::json!({"id":"d1","channel_name":"dm:u1:u1","is_private":"t","is_dm":"t"}),
            )],
        );
        sync(
            &mut app,
            ShapeId::ChannelUsers,
            vec![(
                "cu1",
                serde_json::json!({"id":"cu1","channel_id":"d1","user_id":"u1"}),
            )],
        );
        let items = app.sidebar_items();
        assert!(!items.contains(&SidebarItem::SelfDm));
        assert!(items.contains(&SidebarItem::Channel("d1".into())));

        // 暗号化されたセルフ DM（edm:u1:u1）だけのときも、未作成用の行は出さない。
        let (mut enc_app, _rx2) = api_test_app("http://127.0.0.1:1");
        sync(
            &mut enc_app,
            ShapeId::Channels,
            vec![(
                "d2",
                serde_json::json!({"id":"d2","channel_name":"edm:u1:u1","is_private":"t","is_dm":"t","encrypted":"t"}),
            )],
        );
        sync(
            &mut enc_app,
            ShapeId::ChannelUsers,
            vec![(
                "cu2",
                serde_json::json!({"id":"cu2","channel_id":"d2","user_id":"u1"}),
            )],
        );
        let items = enc_app.sidebar_items();
        assert!(!items.contains(&SidebarItem::SelfDm));
        assert!(items.contains(&SidebarItem::Channel("d2".into())));
    }

    #[tokio::test]
    async fn encrypting_existing_plain_dm_requires_confirmation() {
        use wiremock::{
            Mock, MockServer, ResponseTemplate,
            matchers::{body_partial_json, method, path},
        };
        let server = MockServer::start().await;
        Mock::given(method("POST"))
            .and(path("/api/dms"))
            .and(body_partial_json(serde_json::json!({
                "target_user_ids": ["u2"],
                "encrypted": true
            })))
            .respond_with(ResponseTemplate::new(200).set_body_json(serde_json::json!({
                "data": {
                    "id": "d1",
                    "channel_name": "edm:u1:u2",
                    "is_private": true,
                    "is_dm": true,
                    "encrypted": true
                },
                "txid": "1"
            })))
            .up_to_n_times(1)
            .expect(1)
            .mount(&server)
            .await;

        let (mut app, mut app_rx) = api_test_app(&server.uri());
        let app_crypto_dir = tempfile::tempdir().unwrap();
        app.crypto_root = Some(app_crypto_dir.path().to_path_buf());
        let sync = |app: &mut App, shape: ShapeId, rows: Vec<(&str, serde_json::Value)>| {
            app.on_shape(ShapeEvent::Batch(
                shape,
                Batch {
                    changes: rows
                        .into_iter()
                        .map(|(key, row)| electric::Change::Upsert {
                            key: key.into(),
                            row: row.as_object().unwrap().clone(),
                        })
                        .collect(),
                    up_to_date: true,
                    ..Default::default()
                },
            ));
        };
        sync(
            &mut app,
            ShapeId::Users,
            vec![
                (
                    "u1",
                    serde_json::json!({"id":"u1","user_name":"alice","display_name":"Alice"}),
                ),
                (
                    "u2",
                    serde_json::json!({"id":"u2","user_name":"bob","display_name":"Bob"}),
                ),
            ],
        );
        sync(
            &mut app,
            ShapeId::Channels,
            vec![(
                "d1",
                serde_json::json!({"id":"d1","channel_name":"dm:u1:u2","is_private":"t","is_dm":"t","encrypted":"f"}),
            )],
        );

        let mut form = CreateForm::dm();
        form.input = "@bob".into();
        form.toggle(); // encrypted = true
        app.create(form.clone());
        assert!(matches!(
            app.mode,
            Mode::ConfirmEncryptDm(ref confirm)
                if confirm.target_id == "u2" && !confirm.self_dm && confirm.plain_channel_id.as_deref() == Some("d1")
        ));

        // 末尾まで描画していない状態では y で送信しない。
        app.on_terminal_event(Event::Key(KeyEvent::new(
            KeyCode::Char('y'),
            KeyModifiers::NONE,
        )));
        assert!(matches!(app.mode, Mode::ConfirmEncryptDm(_)));
        assert!(server.received_requests().await.unwrap().is_empty());

        // n でキャンセルすると送信しない。
        app.on_terminal_event(Event::Key(KeyEvent::new(
            KeyCode::Char('n'),
            KeyModifiers::NONE,
        )));
        assert_eq!(app.mode, Mode::Normal);
        assert!(server.received_requests().await.unwrap().is_empty());

        // 再度開き、末尾まで表示済みにしてから y で確定すると POST /api/dms が呼ばれ、
        // 応答前でも対象の平文 DM への平文送信・転送は止まる。
        sync(
            &mut app,
            ShapeId::ChannelUsers,
            vec![("m1", serde_json::json!({"channel_id":"d1","user_id":"u1"}))],
        );
        assert!(
            app.can_forward_to(app.store.channel("d1").unwrap()),
            "plain DM should be forwardable before encryption is confirmed"
        );
        app.current = Some("d1".into());
        app.create(form.clone());
        if let Mode::ConfirmEncryptDm(ref mut confirm) = app.mode {
            confirm.read = true;
        }
        app.on_terminal_event(Event::Key(KeyEvent::new(
            KeyCode::Char('y'),
            KeyModifiers::NONE,
        )));
        assert_eq!(app.mode, Mode::Normal);
        assert!(
            app.is_pending_encrypt_dm("d1"),
            "confirming encryption must block plaintext sends until settled"
        );
        assert!(
            !app.can_forward_to(app.store.channel("d1").unwrap()),
            "forwarding to a DM with encryption switch in flight must be blocked"
        );
        app.replace_composer(composer_with("secret draft"));
        app.submit();
        assert_eq!(
            app.composer.lines().join("\n"),
            "secret draft",
            "plaintext send must be blocked while encryption switch is in flight"
        );

        let mut sent = false;
        for _ in 0..100 {
            if server
                .received_requests()
                .await
                .unwrap()
                .iter()
                .any(|req| req.method == "POST" && req.url.path() == "/api/dms")
            {
                sent = true;
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        assert!(sent, "confirming with y must call POST /api/dms");

        // 通信失敗などで結果が不明な場合は Channels の再同期を開始し、完了まで平文送信・転送・コマンド 404 を止め続ける。
        let stale_gen = app.channels_sync_gen;
        let pending_seq = app.create_seq;
        app.on_app_event(AppEvent::CreateDmFailed {
            seq: pending_seq,
            definite_rejection: false,
            message: "作成に失敗しました: network error".into(),
        });
        assert!(app.channels_resyncing);
        assert!(app.channels_sync_gen > stale_gen);
        assert!(app.is_pending_encrypt_dm("d1"));
        app.submit();
        assert_eq!(app.composer.lines().join("\n"), "secret draft");

        // resync_channels() は新しいスナップショット取得前に既存チャンネル一覧を消さない。
        // 古い世代の Channels バッチは破棄され、保留も解除しない。
        assert!(app.store.channel("d1").is_some());
        app.on_channels_shape(
            stale_gen,
            ShapeEvent::Batch(
                ShapeId::Channels,
                Batch {
                    changes: vec![electric::Change::Upsert {
                        key: "stale-only".into(),
                        row: serde_json::json!({"id":"stale-only","channel_name":"stale","is_private":"f","is_dm":"f","encrypted":"f"})
                            .as_object()
                            .unwrap()
                            .clone(),
                    }],
                    reset: false,
                    up_to_date: true,
                },
            ),
        );
        assert!(app.is_pending_encrypt_dm("d1"));
        assert!(app.store.channel("stale-only").is_none());
        assert!(app.store.channel("d1").is_some());

        // 現在の世代の新しいスナップショットでも、Electric が主 DB より遅れている可能性があるため
        // 平文行の存在だけでは保留を解除せず、平文送信・転送を止め続ける。
        let current_gen = app.channels_sync_gen;
        app.on_channels_shape(
            current_gen,
            ShapeEvent::Batch(
                ShapeId::Channels,
                Batch {
                    changes: vec![electric::Change::Upsert {
                        key: "d1".into(),
                        row: serde_json::json!({"id":"d1","channel_name":"dm:u1:u2","is_private":"t","is_dm":"t","encrypted":"f"})
                            .as_object()
                            .unwrap()
                            .clone(),
                    }],
                    reset: false,
                    up_to_date: true,
                },
            ),
        );
        assert!(app.is_pending_encrypt_dm("d1"));
        assert!(!app.can_forward_to(app.store.channel("d1").unwrap()));
        app.submit();
        assert_eq!(app.composer.lines().join("\n"), "secret draft");

        // 既存の uncertain 状態があるときに後続の再試行が明確な拒否（4xx）で失敗しても、
        // 先行要求に由来する送信保留は解除しない。
        let retry_seq = app.create_seq + 100;
        app.in_flight_encrypt_dms.insert(
            retry_seq,
            PendingEncryptDm {
                token: "retry-token".into(),
                channel_id: Some("d1".into()),
                plain_name: "dm:u1:u2".into(),
            },
        );
        app.on_app_event(AppEvent::CreateDmFailed {
            seq: retry_seq,
            definite_rejection: true,
            message: "409 conflict".into(),
        });
        assert!(app.is_pending_encrypt_dm("d1"));

        // 古い世代の確認応答（平文）では、新しい切り替えの保留を解除しない。
        let stale_check_gen = app.dm_encrypt_gen("dm:u1:u2").saturating_sub(1);
        app.on_app_event(AppEvent::DmEncryptionChecked {
            channel_id: "d1".into(),
            plain_name: "dm:u1:u2".into(),
            check_gen: stale_check_gen,
            result: Ok(("d1".into(), "dm:u1:u2".into(), false)),
        });
        assert!(app.is_pending_encrypt_dm("d1"));

        // 暗号化要求より前に開始した平文 DM 作成応答（古い世代）が届いても、後続の送信保留を解除しない。
        app.on_app_event(AppEvent::Created {
            seq: 0,
            channel_id: "d1".into(),
            channel_name: "dm:u1:u2".into(),
            requested_encryption: false,
            encrypted: false,
            encrypt_dm_gen: stale_check_gen,
        });
        assert!(app.is_pending_encrypt_dm("d1"));

        // 平文指定の DM 作成応答で `edm:` かつ `encrypted: false` の格下げ応答が返った場合も
        // 保留を解除せず、格下げ警告を表示する（セルフ DM でも同様）。
        let cur_encrypt_gen = app.dm_encrypt_gen("dm:u1:u2");
        app.on_app_event(AppEvent::Created {
            seq: app.create_seq + 101,
            channel_id: "d1".into(),
            channel_name: "edm:u1:u2".into(),
            requested_encryption: false,
            encrypted: false,
            encrypt_dm_gen: cur_encrypt_gen,
        });
        assert!(app.is_pending_encrypt_dm("d1"));
        assert!(
            app.notice
                .as_ref()
                .is_some_and(|(msg, _)| msg == e2ee_chat::DOWNGRADED)
        );
        app.known_encrypted_channels.remove("d1");
        app.notice = None;
        app.on_app_event(AppEvent::SelfDmCreated {
            seq: app.create_seq + 102,
            channel_id: "self-downgrade".into(),
            channel_name: "edm:u1:u1".into(),
            requested_encryption: false,
            encrypted: false,
            encrypt_dm_gen: cur_encrypt_gen,
        });
        assert!(app.known_encrypted_channels.contains("self-downgrade"));
        assert!(
            app.notice
                .as_ref()
                .is_some_and(|(msg, _)| msg == e2ee_chat::DOWNGRADED)
        );
        app.uncertain_encrypt_entries
            .retain(|entry| entry.dm_name != "dm:u1:u1");
        app.uncertain_encrypt_channels.remove("self-downgrade");
        app.uncertain_encrypt_dm_names.remove("dm:u1:u1");
        app.notice = None;

        // 開き直し時の主 DB 確認で `edm:` かつ `encrypted: false` の格下げ応答が返った場合は
        // 保留を解除せず、格下げの警告を通知する。
        app.on_app_event(AppEvent::DmEncryptionChecked {
            channel_id: "d1".into(),
            plain_name: "dm:u1:u2".into(),
            check_gen: cur_encrypt_gen,
            result: Ok(("d1".into(), "edm:u1:u2".into(), false)),
        });
        assert!(app.is_pending_encrypt_dm("d1"));
        assert!(
            app.notice
                .as_ref()
                .is_some_and(|(msg, _)| msg == e2ee_chat::DOWNGRADED)
        );

        // 主 DB 確認に失敗した場合は保留を維持しつつ失敗と再確認方法を通知する。
        app.on_app_event(AppEvent::DmEncryptionChecked {
            channel_id: "d1".into(),
            plain_name: "dm:u1:u2".into(),
            check_gen: cur_encrypt_gen,
            result: Err("timeout".into()),
        });
        assert!(app.is_pending_encrypt_dm("d1"));
        assert!(
            app.notice
                .as_ref()
                .is_some_and(|(msg, _)| msg.contains("暗号化状態の確認に失敗しました")
                    && msg.contains("開き直す"))
        );

        // サイドバー等から同じ DM を開き直すと、主 DB への読み取り専用照会（GET /api/channels/d1）で
        // 暗号化状態を確認する。平文の GET 応答だけでは元の暗号化 POST の完了を保証できないため、
        // 保留は解除せず平文送信・転送を止め続け、暗号化完了の確認（encrypted: true）でのみ解除する。
        Mock::given(method("GET"))
            .and(path("/api/channels/d1"))
            .respond_with(ResponseTemplate::new(200).set_body_json(serde_json::json!({
                "id": "d1",
                "channel_name": "dm:u1:u2",
                "description": null,
                "is_private": true,
                "encrypted": false
            })))
            .up_to_n_times(1)
            .expect(1)
            .mount(&server)
            .await;
        app.open_channel("d1".into());
        // 別の DM（dm:u1:u3）の暗号化を進めても、d1（dm:u1:u2）の進行中確認は無効にならない。
        app.bump_dm_encrypt_gen("dm:u1:u3");
        let checked_event = tokio::time::timeout(Duration::from_secs(2), async {
            loop {
                match app_rx.recv().await {
                    Some(ev @ AppEvent::DmEncryptionChecked { .. }) => return ev,
                    Some(_) => continue,
                    None => panic!("app_rx closed before DmEncryptionChecked"),
                }
            }
        })
        .await
        .expect(
            "reopening uncertain DM must query GET /api/channels/{id} and emit DmEncryptionChecked",
        );
        app.on_app_event(checked_event);
        assert!(
            app.is_pending_encrypt_dm("d1"),
            "plaintext GET must not clear pending encrypt DM while original POST may still be in flight"
        );
        assert!(!app.can_forward_to(app.store.channel("d1").unwrap()));
        assert!(
            app.notice
                .as_ref()
                .is_some_and(|(msg, _)| msg.contains("まだ暗号化を確認できていないため"))
        );

        // 主 DB 確認で暗号化完了（encrypted: true）が確認できたときにのみ保留を解除し、
        // 暗号化済みチャンネルとして永続化する。
        app.on_app_event(AppEvent::DmEncryptionChecked {
            channel_id: "d1".into(),
            plain_name: "dm:u1:u2".into(),
            check_gen: app.dm_encrypt_gen("dm:u1:u2"),
            result: Ok(("d1".into(), "edm:u1:u2".into(), true)),
        });
        assert!(!app.is_pending_encrypt_dm("d1"));
        assert!(app.known_encrypted_channels.contains("d1"));

        // 結果不明の送信保留は要求ごとの token 付きで永続化され、再起動後（read_pending_encrypt_dms）にも復元される。
        // 同じユーザーの別 TUI プロセスが別 DM の保留を追加・解除しても互いの保留を上書きしない。
        let dir = tempfile::tempdir().unwrap();
        let rec_a = crate::e2ee::store::PendingEncryptDmRecord {
            token: "proc-a-1".into(),
            channel_id: Some("d1".into()),
            dm_name: "dm:u1:u2".into(),
        };
        let rec_b = crate::e2ee::store::PendingEncryptDmRecord {
            token: "proc-b-1".into(),
            channel_id: Some("d2".into()),
            dm_name: "dm:u1:u3".into(),
        };
        crate::e2ee::store::add_pending_encrypt_dm(dir.path(), &app.me.id, &rec_a).unwrap();
        crate::e2ee::store::add_pending_encrypt_dm(dir.path(), &app.me.id, &rec_b).unwrap();
        // プロセス B の要求が 4xx 拒否されても、プロセス A の保留は残る。
        crate::e2ee::store::remove_pending_encrypt_dm_by_token(dir.path(), &app.me.id, "proc-b-1")
            .unwrap();
        let restored =
            crate::e2ee::store::read_pending_encrypt_dms(dir.path(), &app.me.id).unwrap();
        assert_eq!(restored.entries, vec![rec_a.clone()]);
        // 暗号化済み永続化後のクリアで対象 DM の保留が消え、空になるとファイルも消える。
        crate::e2ee::store::clear_encrypted_pending_encrypt_dms(
            dir.path(),
            &app.me.id,
            Some("proc-a-1"),
            &["d1"],
            &["dm:u1:u2"],
        )
        .unwrap();
        let cleared = crate::e2ee::store::read_pending_encrypt_dms(dir.path(), &app.me.id).unwrap();
        assert!(cleared.entries.is_empty());
        assert!(cleared.legacy_channel_ids.is_empty());
        assert!(cleared.legacy_dm_names.is_empty());

        // ローカル一覧にない（退出済み・初回同期前の可能性がある）セルフ DM でも確認画面に入る。
        let mut self_form = CreateForm::dm();
        self_form.input = "@alice".into();
        self_form.toggle();
        app.create(self_form.clone());
        assert!(matches!(
            app.mode,
            Mode::ConfirmEncryptDm(ref confirm)
                if confirm.self_dm && confirm.plain_channel_id.is_none()
        ));
        app.mode = Mode::Normal;

        // すでに暗号化済み（edm:）がローカル一覧で確認できる場合は確認画面を省略する。
        sync(
            &mut app,
            ShapeId::Channels,
            vec![(
                "self-enc",
                serde_json::json!({"id":"self-enc","channel_name":"edm:u1:u1","is_private":"t","is_dm":"t","encrypted":"t"}),
            )],
        );
        app.create(self_form);
        assert_eq!(app.mode, Mode::Normal);

        // resync_channels() の成功（up_to_date）時には、新しいスナップショットに含まれない旧チャンネル行が除去される。
        sync(
            &mut app,
            ShapeId::Channels,
            vec![(
                "gone",
                serde_json::json!({"id":"gone","channel_name":"old-ch","is_private":"f","is_dm":"f","encrypted":"f"}),
            )],
        );
        assert!(app.store.channel("gone").is_some());
        app.resync_channels();
        let resync_gen = app.channels_sync_gen;
        // up_to_date までは既存行を消さない。
        assert!(app.store.channel("gone").is_some());
        app.on_channels_shape(
            resync_gen,
            ShapeEvent::Batch(
                ShapeId::Channels,
                Batch {
                    changes: vec![electric::Change::Upsert {
                        key: "d1".into(),
                        row: serde_json::json!({"id":"d1","channel_name":"dm:u1:u2","is_private":"t","is_dm":"t","encrypted":"f"})
                            .as_object()
                            .unwrap()
                            .clone(),
                    }],
                    reset: false,
                    up_to_date: true,
                },
            ),
        );
        assert!(app.store.channel("d1").is_some());
        assert!(app.store.channel("gone").is_none());

        // 認証・権限エラー（401/403/404 など回復不能エラー）の ShapeEvent::Failed(Channels) では
        // 再試行せず停止し、チャンネル一覧を保持したまま利用者に通知する。
        app.resync_channels();
        let gen_before_failed = app.channels_sync_gen;
        app.on_channels_shape(
            gen_before_failed,
            ShapeEvent::Failed(ShapeId::Channels, "403 Forbidden".into()),
        );
        assert_eq!(app.channels_sync_gen, gen_before_failed);
        assert!(!app.channels_resyncing);
        assert!(app.channels_resync_keys.is_none());
        assert!(app.store.channel("d1").is_some());
        assert!(
            app.notice
                .as_ref()
                .is_some_and(|(msg, _)| msg.contains("同期を停止しました (Channels)")
                    && msg.contains("403 Forbidden"))
        );
    }

    #[tokio::test]
    async fn pending_encrypt_dm_persistence_and_unreadable_guards_fail_closed() {
        use wiremock::MockServer;

        let server = MockServer::start().await;
        let (mut app, _rx) = api_test_app(&server.uri());
        let sync = |app: &mut App, shape: ShapeId, rows: Vec<(&str, serde_json::Value)>| {
            app.on_shape(ShapeEvent::Batch(
                shape,
                Batch {
                    changes: rows
                        .into_iter()
                        .map(|(key, row)| electric::Change::Upsert {
                            key: key.into(),
                            row: row.as_object().unwrap().clone(),
                        })
                        .collect(),
                    up_to_date: true,
                    ..Default::default()
                },
            ));
        };
        sync(
            &mut app,
            ShapeId::Users,
            vec![
                (
                    "u1",
                    serde_json::json!({"id":"u1","user_name":"alice","display_name":"Alice"}),
                ),
                (
                    "u2",
                    serde_json::json!({"id":"u2","user_name":"bob","display_name":"Bob"}),
                ),
            ],
        );
        sync(
            &mut app,
            ShapeId::Channels,
            vec![(
                "d1",
                serde_json::json!({"id":"d1","channel_name":"dm:u1:u2","is_private":"t","is_dm":"t","encrypted":"f"}),
            )],
        );
        sync(
            &mut app,
            ShapeId::ChannelUsers,
            vec![("m1", serde_json::json!({"channel_id":"d1","user_id":"u1"}))],
        );
        app.current = Some("d1".into());

        // 1) pending-encrypt-dms.json が破損しているときは pending_encrypt_unreadable が立ち、
        //    KnownEncryptedChannels で known_encrypted_loaded = true になっても平文送信・転送は止まったまま。
        let corrupt_dir = tempfile::tempdir().unwrap();
        let user_dir = corrupt_dir.path().join(&app.me.id);
        std::fs::create_dir_all(&user_dir).unwrap();
        std::fs::write(
            user_dir.join("pending-encrypt-dms.json"),
            b"{not valid json",
        )
        .unwrap();
        app.crypto_root = Some(corrupt_dir.path().to_path_buf());
        match crate::e2ee::store::read_pending_encrypt_dms(corrupt_dir.path(), &app.me.id) {
            Ok(_) => panic!("corrupt pending-encrypt-dms.json must fail to parse"),
            Err(_) => app.pending_encrypt_unreadable = true,
        }
        app.on_app_event(AppEvent::KnownEncryptedChannels {
            known: Vec::new(),
            failed: Vec::new(),
        });
        assert!(app.known_encrypted_loaded);
        assert!(app.pending_encrypt_unreadable);
        assert!(app.is_pending_encrypt_dm("d1"));
        assert!(!app.can_forward_to(app.store.channel("d1").unwrap()));
        app.replace_composer(composer_with("blocked draft"));
        app.submit();
        assert_eq!(app.composer.lines().join("\n"), "blocked draft");

        // 2) 保存先（crypto_root）が未設定の場合も確認画面の y を中止し、POST /api/dms を送らない。
        app.pending_encrypt_unreadable = false;
        app.crypto_root = None;
        let mut form = CreateForm::dm();
        form.input = "@bob".into();
        form.toggle();
        app.create(form.clone());
        if let Mode::ConfirmEncryptDm(ref mut confirm) = app.mode {
            confirm.read = true;
        }
        app.on_terminal_event(Event::Key(KeyEvent::new(
            KeyCode::Char('y'),
            KeyModifiers::NONE,
        )));
        assert_eq!(app.mode, Mode::Normal);
        assert!(app.in_flight_encrypt_dms.is_empty());
        assert!(
            app.notice
                .as_ref()
                .is_some_and(|(msg, _)| msg.contains("保存先が設定されていません"))
        );

        // 2b) 保留記録を書き込めない状態でも確認画面の y を中止し、POST /api/dms を送らない。
        let blocked_dir = tempfile::tempdir().unwrap();
        let blocked_user_dir = blocked_dir.path().join(&app.me.id);
        std::fs::create_dir_all(blocked_user_dir.join("pending-encrypt-dms.json")).unwrap();
        app.crypto_root = Some(blocked_dir.path().to_path_buf());
        app.create(form);
        if let Mode::ConfirmEncryptDm(ref mut confirm) = app.mode {
            confirm.read = true;
        }
        app.on_terminal_event(Event::Key(KeyEvent::new(
            KeyCode::Char('y'),
            KeyModifiers::NONE,
        )));
        assert_eq!(app.mode, Mode::Normal);
        assert!(app.in_flight_encrypt_dms.is_empty());
        assert!(
            app.notice
                .as_ref()
                .is_some_and(|(msg, _)| msg.contains("保留記録を保存できないため"))
        );
        tokio::time::sleep(Duration::from_millis(50)).await;
        assert!(
            !server
                .received_requests()
                .await
                .unwrap()
                .iter()
                .any(|req| req.method == "POST" && req.url.path() == "/api/dms"),
            "POST /api/dms must not be sent when pending record persistence fails"
        );

        // 3) encrypted-channels.json の永続化に失敗した場合は、保留記録を消さずに残して利用者に通知する。
        let fail_enc_dir = tempfile::tempdir().unwrap();
        let fail_enc_user_dir = fail_enc_dir.path().join(&app.me.id);
        std::fs::create_dir_all(fail_enc_user_dir.join("encrypted-channels.json")).unwrap();
        app.crypto_root = Some(fail_enc_dir.path().to_path_buf());
        let pending = PendingEncryptDm {
            token: "tok-keep".into(),
            channel_id: Some("d1".into()),
            plain_name: "dm:u1:u2".into(),
        };
        crate::e2ee::store::add_pending_encrypt_dm(
            fail_enc_dir.path(),
            &app.me.id,
            &pending.as_record(),
        )
        .unwrap();
        let seq = app.create_seq + 1;
        app.in_flight_encrypt_dms.insert(seq, pending.clone());
        app.on_app_event(AppEvent::Created {
            seq,
            channel_id: "d1".into(),
            channel_name: "edm:u1:u2".into(),
            requested_encryption: true,
            encrypted: true,
            encrypt_dm_gen: 0,
        });
        assert!(app.is_pending_encrypt_dm("d1"));
        assert!(
            app.notice
                .as_ref()
                .is_some_and(|(msg, _)| msg.contains("暗号化の記録を保存できませんでした"))
        );
        let kept =
            crate::e2ee::store::read_pending_encrypt_dms(fail_enc_dir.path(), &app.me.id).unwrap();
        assert_eq!(kept.entries, vec![pending.as_record()]);

        // encrypted-channels.json が書けるようになれば、暗号化記録を保存してから保留記録を消す。
        std::fs::remove_dir(fail_enc_user_dir.join("encrypted-channels.json")).unwrap();
        app.on_app_event(AppEvent::DmEncryptionChecked {
            channel_id: "d1".into(),
            plain_name: "dm:u1:u2".into(),
            check_gen: app.dm_encrypt_gen("dm:u1:u2"),
            result: Ok(("d1".into(), "edm:u1:u2".into(), true)),
        });
        assert!(!app.is_pending_encrypt_dm("d1"));
        let persisted_enc =
            crate::e2ee::store::read_encrypted_channels(fail_enc_dir.path(), &app.me.id).unwrap();
        assert!(persisted_enc.contains(&"d1".to_owned()));
        let cleared =
            crate::e2ee::store::read_pending_encrypt_dms(fail_enc_dir.path(), &app.me.id).unwrap();
        assert!(cleared.entries.is_empty());
    }

    #[tokio::test]
    async fn pressing_p_for_a_channel_not_yet_in_the_store_sends_a_request() {
        use wiremock::{
            Mock, MockServer, ResponseTemplate,
            matchers::{method, path},
        };
        let server = MockServer::start().await;
        Mock::given(method("POST"))
            .and(path("/api/channel-pins"))
            .respond_with(ResponseTemplate::new(200).set_body_json(serde_json::json!({
                "data": { "version": 1 },
                "txid": "1"
            })))
            .expect(1)
            .mount(&server)
            .await;
        let (mut app, _rx) = api_test_app(&server.uri());
        // 作成直後など、チャンネル行がまだ Shape で届いていない状態。
        app.focus = Focus::Messages;
        app.current = Some("new-channel".into());

        app.on_terminal_event(Event::Key(KeyEvent::new(
            KeyCode::Char('p'),
            KeyModifiers::NONE,
        )));

        let mut sent = false;
        for _ in 0..100 {
            if server
                .received_requests()
                .await
                .unwrap()
                .iter()
                .any(|request| {
                    request.method == wiremock::http::Method::POST
                        && request.url.path() == "/api/channel-pins"
                })
            {
                sent = true;
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        assert!(
            sent,
            "a channel missing from the store should be left to the server"
        );
    }

    #[tokio::test]
    async fn j_on_a_pinned_row_joins_instead_of_reordering() {
        use wiremock::{
            Mock, MockServer, ResponseTemplate,
            matchers::{method, path},
        };
        let server = MockServer::start().await;
        Mock::given(method("POST"))
            .and(path("/api/channels/c1/join"))
            .respond_with(ResponseTemplate::new(200).set_body_json(serde_json::json!({
                "data": {},
                "txid": "42"
            })))
            .expect(1)
            .mount(&server)
            .await;
        let (mut app, _rx) = pinned_test_app(&server);
        assert!(matches!(app.sidebar_items()[0], SidebarItem::Pinned(_)));

        app.on_terminal_event(Event::Key(KeyEvent::new(
            KeyCode::Char('J'),
            KeyModifiers::NONE,
        )));

        let mut joined = false;
        for _ in 0..100 {
            if server
                .received_requests()
                .await
                .unwrap()
                .iter()
                .any(|request| {
                    request.method == wiremock::http::Method::POST
                        && request.url.path() == "/api/channels/c1/join"
                })
            {
                joined = true;
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        assert!(joined, "J should join the channel on a pinned row");
    }

    #[tokio::test]
    async fn brackets_and_alt_arrows_reorder_pinned_rows() {
        use wiremock::{
            Mock, MockServer, ResponseTemplate,
            matchers::{method, path},
        };
        let server = MockServer::start().await;
        Mock::given(method("PATCH"))
            .and(path("/api/channel-pins/order"))
            .respond_with(ResponseTemplate::new(200).set_body_json(serde_json::json!({
                "data": { "version": 1, "pins": [] },
                "txid": "43"
            })))
            .mount(&server)
            .await;
        let (mut app, _rx) = pinned_test_app(&server);

        async fn reorder_count(server: &wiremock::MockServer) -> usize {
            server
                .received_requests()
                .await
                .unwrap()
                .iter()
                .filter(|request| {
                    request.method == wiremock::http::Method::PATCH
                        && request.url.path() == "/api/channel-pins/order"
                })
                .count()
        }

        app.on_terminal_event(Event::Key(KeyEvent::new(
            KeyCode::Char(']'),
            KeyModifiers::NONE,
        )));
        for _ in 0..100 {
            if reorder_count(&server).await == 1 {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }

        app.sidebar_index = 1;
        app.on_terminal_event(Event::Key(KeyEvent::new(KeyCode::Up, KeyModifiers::ALT)));
        for _ in 0..100 {
            if reorder_count(&server).await >= 2 {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }

        let requests = server.received_requests().await.unwrap();
        let bodies: Vec<serde_json::Value> = requests
            .iter()
            .filter(|request| {
                request.method == wiremock::http::Method::PATCH
                    && request.url.path() == "/api/channel-pins/order"
            })
            .map(|request| serde_json::from_slice(&request.body).unwrap())
            .collect();
        assert_eq!(bodies.len(), 2);
        assert_eq!(bodies[0]["channel_ids"], serde_json::json!(["c2", "c1"]));
        assert_eq!(bodies[1]["channel_ids"], serde_json::json!(["c2", "c1"]));
    }

    #[tokio::test]
    async fn reorder_retry_keeps_pins_added_on_another_device() {
        use wiremock::{
            Mock, MockServer, ResponseTemplate,
            matchers::{method, path},
        };
        let server = MockServer::start().await;
        Mock::given(method("GET"))
            .and(path("/api/channel-pins"))
            .respond_with(ResponseTemplate::new(200).set_body_json(serde_json::json!({
                "pins": [
                    { "channel_id": "c1", "position": 0, "archived": false },
                    { "channel_id": "c2", "position": 1, "archived": false },
                    { "channel_id": "c3", "position": 2, "archived": false }
                ],
                "version": 7
            })))
            .mount(&server)
            .await;
        // 最初の要求は 409 になり、最新には他端末が追加した c3 が入っている。
        let attempts = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let counter = attempts.clone();
        Mock::given(method("PATCH"))
            .and(path("/api/channel-pins/order"))
            .respond_with(move |_request: &wiremock::Request| {
                if counter.fetch_add(1, std::sync::atomic::Ordering::SeqCst) == 0 {
                    ResponseTemplate::new(409).set_body_json(serde_json::json!({
                        "code": "CHANNEL_PINS_CONFLICT",
                        "version": 7,
                        "pins": [
                            { "channel_id": "c2", "position": 0, "archived": false },
                            { "channel_id": "c1", "position": 1, "archived": false },
                            { "channel_id": "c3", "position": 2, "archived": false }
                        ]
                    }))
                } else {
                    ResponseTemplate::new(200).set_body_json(serde_json::json!({
                        "data": { "version": 8, "pins": [] },
                        "txid": "44"
                    }))
                }
            })
            .mount(&server)
            .await;
        let (mut app, _rx) = pinned_test_app(&server);
        app.pin_version = 6;
        app.sidebar_index = 0;

        app.on_terminal_event(Event::Key(KeyEvent::new(
            KeyCode::Char(']'),
            KeyModifiers::NONE,
        )));
        for _ in 0..100 {
            if server
                .received_requests()
                .await
                .unwrap()
                .iter()
                .filter(|request| request.method == wiremock::http::Method::PATCH)
                .count()
                >= 2
            {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }

        let requests = server.received_requests().await.unwrap();
        let bodies: Vec<serde_json::Value> = requests
            .iter()
            .filter(|request| {
                request.method == wiremock::http::Method::PATCH
                    && request.url.path() == "/api/channel-pins/order"
            })
            .map(|request| serde_json::from_slice(&request.body).unwrap())
            .collect();
        assert_eq!(bodies.len(), 2);
        assert_eq!(
            bodies[1]["channel_ids"],
            serde_json::json!(["c2", "c1", "c3"])
        );
        assert_eq!(bodies[1]["expected_version"], 7);
    }

    #[tokio::test]
    async fn reorder_retry_places_the_moved_pin_next_to_its_neighbor_when_another_device_inserted_before_it()
     {
        use wiremock::{
            Mock, MockServer, ResponseTemplate,
            matchers::{method, path},
        };
        let server = MockServer::start().await;
        // 手元は [c1, c2] で c1 を下へ動かす。ほかの端末が先頭に c3 を足している。
        Mock::given(method("GET"))
            .and(path("/api/channel-pins"))
            .respond_with(ResponseTemplate::new(200).set_body_json(serde_json::json!({
                "pins": [
                    { "channel_id": "c3", "position": 0, "archived": false },
                    { "channel_id": "c1", "position": 1, "archived": false },
                    { "channel_id": "c2", "position": 2, "archived": false }
                ],
                "version": 7
            })))
            .mount(&server)
            .await;
        let attempts = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let counter = attempts.clone();
        Mock::given(method("PATCH"))
            .and(path("/api/channel-pins/order"))
            .respond_with(move |_request: &wiremock::Request| {
                if counter.fetch_add(1, std::sync::atomic::Ordering::SeqCst) == 0 {
                    ResponseTemplate::new(409).set_body_json(serde_json::json!({
                        "code": "CHANNEL_PINS_CONFLICT",
                        "version": 7,
                        "pins": [
                            { "channel_id": "c3", "position": 0, "archived": false },
                            { "channel_id": "c1", "position": 1, "archived": false },
                            { "channel_id": "c2", "position": 2, "archived": false }
                        ]
                    }))
                } else {
                    ResponseTemplate::new(200).set_body_json(serde_json::json!({
                        "data": { "version": 8, "pins": [] },
                        "txid": "45"
                    }))
                }
            })
            .mount(&server)
            .await;
        let (mut app, _rx) = pinned_test_app(&server);
        app.pin_version = 6;
        app.sidebar_index = 0;

        app.on_terminal_event(Event::Key(KeyEvent::new(
            KeyCode::Char(']'),
            KeyModifiers::NONE,
        )));
        for _ in 0..100 {
            if server
                .received_requests()
                .await
                .unwrap()
                .iter()
                .filter(|request| request.method == wiremock::http::Method::PATCH)
                .count()
                >= 2
            {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }

        let requests = server.received_requests().await.unwrap();
        let bodies: Vec<serde_json::Value> = requests
            .iter()
            .filter(|request| {
                request.method == wiremock::http::Method::PATCH
                    && request.url.path() == "/api/channel-pins/order"
            })
            .map(|request| serde_json::from_slice(&request.body).unwrap())
            .collect();
        assert_eq!(bodies.len(), 2);
        // 最新の添字 (1) ではなく、`c1` の直後に置いた `c2` の手前へ戻す。
        assert_eq!(
            bodies[1]["channel_ids"],
            serde_json::json!(["c3", "c2", "c1"])
        );
        assert_eq!(bodies[1]["expected_version"], 7);
    }

    #[tokio::test]
    async fn reorder_conflict_stops_when_the_moved_pin_is_archived_or_deleted_elsewhere() {
        use wiremock::{
            Mock, MockServer, ResponseTemplate,
            matchers::{method, path},
        };
        for latest_pins in [
            serde_json::json!([
                { "channel_id": "c1", "position": 0, "archived": true },
                { "channel_id": "c2", "position": 1, "archived": false }
            ]),
            serde_json::json!([
                { "channel_id": "c2", "position": 0, "archived": false }
            ]),
        ] {
            let server = MockServer::start().await;
            Mock::given(method("GET"))
                .and(path("/api/channel-pins"))
                .respond_with(ResponseTemplate::new(200).set_body_json(serde_json::json!({
                    "pins": latest_pins,
                    "version": 7
                })))
                .mount(&server)
                .await;
            Mock::given(method("PATCH"))
                .and(path("/api/channel-pins/order"))
                .respond_with(ResponseTemplate::new(409).set_body_json(serde_json::json!({
                    "code": "CHANNEL_PINS_CONFLICT",
                    "version": 7,
                    "pins": []
                })))
                .mount(&server)
                .await;
            let (mut app, mut rx) = pinned_test_app(&server);
            app.pin_version = 6;
            app.sidebar_index = 0;

            app.on_terminal_event(Event::Key(KeyEvent::new(
                KeyCode::Char(']'),
                KeyModifiers::NONE,
            )));
            let mut notice = None;
            for _ in 0..100 {
                match tokio::time::timeout(Duration::from_millis(50), rx.recv()).await {
                    Ok(Some(AppEvent::Notice(message))) => {
                        notice = Some(message);
                        break;
                    }
                    Ok(Some(_)) => {}
                    _ => break,
                }
            }
            assert!(
                notice
                    .as_deref()
                    .is_some_and(|message| message.contains("アーカイブ")),
                "unexpected notice: {notice:?}"
            );
            let patches = server
                .received_requests()
                .await
                .unwrap()
                .iter()
                .filter(|request| request.method == wiremock::http::Method::PATCH)
                .count();
            assert_eq!(
                patches, 1,
                "must not retry after an archived/deleted conflict"
            );
        }
    }

    #[test]
    fn step_clamps_and_starts_from_latest() {
        assert_eq!(step(None, 1, 0), None);
        assert_eq!(step(None, -1, 3), Some(2));
        assert_eq!(step(Some(0), -1, 3), Some(0));
        assert_eq!(step(Some(1), 5, 3), Some(2));
        assert_eq!(step(Some(2), isize::MIN, 3), Some(0));
        assert_eq!(step(Some(0), isize::MAX, 3), Some(2));
    }

    #[test]
    fn resolves_shortcodes_and_raw_emoji() {
        assert_eq!(resolve_emoji(":thumbsup:").as_deref(), Some("👍"));
        assert_eq!(resolve_emoji(" tada ").as_deref(), Some("🎉"));
        assert_eq!(resolve_emoji("👍").as_deref(), Some("👍"));
        assert_eq!(resolve_emoji("not-an-emoji"), None);
        assert_eq!(
            resolve_emoji(":blobcat_custom:").as_deref(),
            Some(":blobcat_custom:")
        );
        assert_eq!(resolve_emoji(":../cat:"), None);
        assert_eq!(resolve_emoji("::"), None);
    }

    #[test]
    fn move_id_recovers_when_selection_disappears() {
        let ids = vec!["a".to_string(), "b".to_string()];
        assert_eq!(move_id(&ids, Some("a"), 1).as_deref(), Some("b"));
        assert_eq!(move_id(&ids, Some("gone"), -1).as_deref(), Some("b"));
    }

    #[test]
    fn merge_pinned_order_keeps_a_pin_added_before_the_moved_one() {
        fn ids(values: &[&str]) -> Vec<String> {
            values.iter().map(|value| (*value).to_string()).collect()
        }
        // 手元は [c1, c2] で c1 を下へ。ほかの端末が先頭に c3 を足している。
        // 最新の添字 1 に入れると [c3, c1, c2] に戻ってしまう。
        assert_eq!(
            merge_pinned_order(&ids(&["c2", "c1"]), "c1", &ids(&["c3", "c1", "c2"])),
            ids(&["c3", "c2", "c1"])
        );
        // 上へ動かすときも、意図した並びで直後にある c1 の手前へ戻す。
        assert_eq!(
            merge_pinned_order(&ids(&["c2", "c1"]), "c2", &ids(&["c3", "c1", "c2"])),
            ids(&["c3", "c2", "c1"])
        );
        // 末尾へ動かすときは、直前の既存要素の後ろに置く。
        assert_eq!(
            merge_pinned_order(
                &ids(&["c2", "c3", "c1"]),
                "c1",
                &ids(&["c4", "c1", "c2", "c3"])
            ),
            ids(&["c4", "c2", "c3", "c1"])
        );
        // 隣の目印が無くなったときは、最初へ動かした場合だけ先頭に置く。
        assert_eq!(
            merge_pinned_order(&ids(&["c2", "c1"]), "c1", &ids(&["c3"])),
            ids(&["c3", "c1"])
        );
        assert_eq!(
            merge_pinned_order(&ids(&["c3", "c2"]), "c3", &ids(&["c1"])),
            ids(&["c3", "c1"])
        );
        // 動かした項目が意図した並びに無ければ、最新の並びをそのまま使う。
        assert_eq!(
            merge_pinned_order(&ids(&["c2"]), "gone", &ids(&["c1", "c2"])),
            ids(&["c1", "c2"])
        );
    }
}
