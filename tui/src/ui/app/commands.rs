//! App のコマンド（入力欄の先頭の `/`）と、メッセージのショートカット（`a`）。
//!
//! Web（`useChannelCommands`・`MessagePane` の `runCommand`・`composerSuggestions`）と同じ動きにする。
//! - コマンドの一覧は、補完を開くたび（キャレットが入力欄の先頭のコマンド名の範囲に入り直すたび）に
//!   取る。名前を打ち続けるあいだは取り直さない。ショートカットの一覧は、選ぶ画面を開くたびに取る。
//!   どちらもポーリングはしない。古い取得の結果は、取得ごとに振る番号で捨てる。
//! - 実行には、OS のタイムゾーン（IANA 名）と TUI の表示言語を添える（docs/apps.md の「対話イベントの
//!   共通の値」）。
//! - 暗号化チャンネル（と、暗号化か確かめられないチャンネル）では、コマンドもショートカットも App に
//!   送らない。サーバーも拒否するが、送る前に案内する。

use crossterm::event::{KeyCode, KeyEvent, KeyModifiers};
use tokio::{sync::mpsc, task::JoinHandle};
use zoo2_client_core::api::{
    AppClientContext, AppCommand, MessageShortcut, NotSent, Uncertain, is_web_whitespace,
    parse_app_command, trim_like_web,
};

use super::{
    App, AppEvent, ChannelEncryption, FormatUndo, Mode, Target, composer_with_lines, e2ee_chat,
    restore_cursor,
};
use crate::{api::ApiClient, http::ApiError};

/// TUI の表示言語（BCP 47）。TUI の文言は日本語だけ。
pub const UI_LOCALE: &str = "ja";

/// 暗号化チャンネルで `/` を打ったときの案内。
pub const ENCRYPTED_COMMANDS: &str =
    "暗号化チャンネルでは App のコマンドを使えません。本文として暗号化して送ります";
const ENCRYPTED_SHORTCUTS: &str = "暗号化チャンネルでは App のショートカットを使えません";
/// 名前で実行したコマンドが 404 で、普通の投稿に切り替えるまでに、チャンネルが暗号化された。
const ENCRYPTED_FALLBACK: &str = "チャンネルが暗号化されたため、平文では送りませんでした。もう一度送ると、本文として暗号化して送ります";
/// 暗号化チャンネルで、確認していないコマンドの形の本文を送ろうとした（平文のときに書き始めた・貼り付けた・
/// 補完の案内を出しきれなかった）ときに、投稿してよいか確かめる画面の本文。
pub const ENCRYPTED_COMMAND_POST: &str = "暗号化チャンネルのため、App のコマンドとしては送りません。入力欄の本文（引数を含む）をそのまま暗号化して、このチャンネルの参加者に投稿します";
/// チャンネルの行がない・暗号化チャンネルの記録を読めないあいだの案内（送信も止めている）。
const CHECKING_ENCRYPTION: &str =
    "チャンネルの暗号化を確かめています。少し待ってからやり直してください";
/// 補完に一度に出す候補の数。
pub const MENU_ROWS: usize = 6;

/// 一覧の取得の状態。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Listing<T> {
    Loading,
    Loaded(Vec<T>),
    Failed(String),
    /// 暗号化チャンネル（か、暗号化か確かめられないチャンネル）なので取らない。
    Unavailable(&'static str),
}

/// `/` の補完。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CommandMenu {
    pub channel_id: String,
    generation: u64,
    pub listing: Listing<AppCommand>,
    /// `/` のあとに書いた名前（小文字）。
    pub query: String,
    pub index: usize,
    /// `Esc` で閉じた。`/` を消して書き直すまで出さない。
    pub dismissed: bool,
    /// 平文のチャンネルで開いた（候補から App 宛てのつもりで書き始めたかもしれない）。
    pub began_plain: bool,
}

impl CommandMenu {
    /// 名前が `query` で始まるコマンド（Web と同じく前方一致、大文字小文字を区別しない）。
    pub fn candidates(&self) -> Vec<&AppCommand> {
        match &self.listing {
            Listing::Loaded(commands) => commands
                .iter()
                .filter(|command| command.name.to_lowercase().starts_with(&self.query))
                .collect(),
            _ => Vec::new(),
        }
    }

    /// 描画のテスト用に、読み込み済みの補完を作る。
    #[cfg(test)]
    pub(in crate::ui) fn loaded(channel_id: &str, query: &str, commands: Vec<AppCommand>) -> Self {
        Self {
            channel_id: channel_id.into(),
            generation: 0,
            listing: Listing::Loaded(commands),
            query: query.into(),
            index: 0,
            dismissed: false,
            began_plain: true,
        }
    }

    fn selected(&self) -> Option<&AppCommand> {
        let candidates = self.candidates();
        candidates
            .get(self.index.min(candidates.len().saturating_sub(1)))
            .copied()
    }
}

/// 暗号化チャンネルで、コマンドの形の本文を本文として投稿することを案内した相手（チャンネルと、
/// そのとき書いていたコマンドの名前の部分）。別のコマンドには引き継がない。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EncryptedCommandWarning {
    channel_id: String,
    token: String,
}

impl EncryptedCommandWarning {
    /// `content` が `/` で始まるなら、その最初の語（`/名前`）に結び付けた案内。
    pub fn new(channel_id: &str, content: &str) -> Option<Self> {
        command_token(content).map(|token| Self {
            channel_id: channel_id.to_owned(),
            token: token.to_owned(),
        })
    }
}

/// 暗号化チャンネルで、コマンドの形の本文を本文として投稿する前の確認の状態。App 宛てのつもりの引数を、
/// 投稿先を見せないままチャンネルに投稿しない。
///
/// | 状態 | 付くとき | 消えるとき |
/// |---|---|---|
/// | `typed` | 暗号化チャンネルで、本文にコマンドの語がない状態から 1 文字ずつの入力で `/` を書いた | 本文からコマンドの語が消えた・チャンネルが変わった・1 文字ずつの入力のほかで本文が変わった |
/// | `confirmed` | `typed` の下書きで補完の案内を描画で最後まで出した／確かめる画面で文書の最後の行（確定のキーの案内の最後）が見えているときに `Enter`・`y` を押した | 送信で使った・コマンドの語かチャンネルが変わった・1 文字ずつの入力のほか（選択範囲の削除、貼り付け、`Ctrl+Y`、取り消し・やり直し、書式、改行、補完での確定）で本文が変わった・入力欄を置き換えた（送信・下書きの復元）・別のチャンネルを開いた |
///
/// `confirmed` のない下書きを送ると、`Mode::ConfirmCommandPost` で確かめる。
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct EncryptedCommandState {
    /// 暗号化チャンネルで、`/` から 1 文字ずつ書き始めた下書きのチャンネル。補完の案内を見せただけで
    /// 確認済みにできるのは、この下書きだけ（平文のときに書き始めたもの・貼り付けたものは、送るときに
    /// 確かめる画面を出す）。
    pub typed: Option<String>,
    /// 確認済み（補完の案内を最後まで出したか、確かめる画面で投稿を選んだ）。次の送信で、本文として
    /// 暗号化して投稿する。
    pub confirmed: Option<EncryptedCommandWarning>,
}

impl EncryptedCommandState {
    /// チャンネルが変わったか、本文のコマンドの語が変わったら、案内し直す。
    fn retain(&mut self, current: Option<&str>, content: &str) {
        let token = command_token(content);
        let keep = |w: &EncryptedCommandWarning| {
            current == Some(w.channel_id.as_str()) && token == Some(w.token.as_str())
        };
        if self.confirmed.as_ref().is_some_and(|w| !keep(w)) {
            self.confirmed = None;
        }
        if self
            .typed
            .as_deref()
            .is_some_and(|channel_id| current != Some(channel_id) || token.is_none())
        {
            self.typed = None;
        }
    }
}

/// 暗号化チャンネルで、コマンドの形の本文を本文として投稿してよいか確かめる画面
/// （`Mode::ConfirmCommandPost`）。案内を末尾まで出すまでは、Enter で投稿しない。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CommandPostConfirm {
    pub warning: EncryptedCommandWarning,
    /// 案内のスクロール位置。
    pub scroll: usize,
    /// 案内の末尾（確定のキーの案内）をいま出している（描画が書き、送ると消す）。
    pub read: bool,
}

/// 本文の先頭のコマンドの語（`/名前`。Web と同じ空白を除いてから見る）。
pub(super) fn command_token(content: &str) -> Option<&str> {
    let content = trim_like_web(content);
    content
        .starts_with('/')
        .then(|| content.split(is_web_whitespace).next().unwrap_or(content))
}

/// 補完で選んだコマンドの App と、選んだチャンネル。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CommandChoice {
    pub channel_id: String,
    pub command: AppCommand,
}

impl CommandChoice {
    /// 本文がまだこのコマンドか。送るときのコマンドの解析（[`parse_app_command`]。前後の空白を除き、
    /// 名前のあとは空白で区切る）と同じ名前になるかで見る（先頭に空白を入れただけで、選んだ App を
    /// 外して名前での実行にしない）。
    fn matches(&self, content: &str) -> bool {
        parse_app_command(content).is_some_and(|(name, _)| name == self.command.name)
    }
}

/// メッセージのショートカットを選ぶ画面（`Mode::Shortcuts`）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ShortcutPicker {
    pub channel_id: String,
    pub message_id: String,
    generation: u64,
    pub listing: Listing<MessageShortcut>,
    pub index: usize,
    /// 描画で、操作名と App（見分けに要るなら ID も）を最後まで出せた項目（描画が書く）。選択中の項目が
    /// これでなければ、`Enter` で実行する前に、全文を確かめる画面を出す。
    pub fully_shown: Option<usize>,
    /// 全文を確かめる画面を出している。値は操作名のスクロール位置。
    pub confirming: Option<usize>,
    /// 全文を確かめる画面で、末尾（確定のキーの案内）をいま出している（描画が書き、送ると消す）。
    /// 出していなければ Enter で実行しない。
    pub confirm_read: bool,
}

impl ShortcutPicker {
    /// 描画のテスト用に、読み込み済みの画面を作る。
    #[cfg(test)]
    pub(in crate::ui) fn loaded(shortcuts: Vec<MessageShortcut>, index: usize) -> Self {
        Self {
            channel_id: "c1".into(),
            message_id: "m1".into(),
            generation: 0,
            listing: Listing::Loaded(shortcuts),
            index,
            fully_shown: None,
            confirming: None,
            confirm_read: false,
        }
    }
}

/// 補完を出す位置か。入力欄の 1 行目の先頭からキャレットまでが `/` と名前の文字だけなら、その名前
/// （小文字）を返す（Web の `composerQuery(value, caret, "command")`）。
pub fn command_query(lines: &[String], (row, col): (usize, usize)) -> Option<String> {
    if row != 0 {
        return None;
    }
    let prefix: String = lines.first()?.chars().take(col).collect();
    let name = prefix.strip_prefix('/')?;
    name.chars()
        .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
        .then(|| name.to_ascii_lowercase())
}

/// 補完で選んだ名前を入れる。キャレットより後ろの書きかけの名前も置き換え、後ろに空白を 1 つ置いて、
/// キャレットをその後ろにする（Web の `insertSuggestion`）。
pub fn insert_command(lines: &[String], col: usize, name: &str) -> (Vec<String>, (usize, usize)) {
    let mut lines = lines.to_vec();
    let first = lines.first().cloned().unwrap_or_default();
    let after: String = first
        .chars()
        .skip(col)
        // 名前の区切りは、送るときのコマンドの解析と同じ空白（U+FEFF を含む）か、句読点・括弧。
        .skip_while(|&c| !(is_web_whitespace(c) || ".,!?<>()[]{}「」『』、。！？".contains(c)))
        .collect();
    let token = format!("/{name}");
    let spacing = if after.starts_with(' ') { "" } else { " " };
    let caret = token.chars().count() + 1;
    let line = format!("{token}{spacing}{after}");
    match lines.first_mut() {
        Some(first) => *first = line,
        None => lines.push(line),
    }
    (lines, (0, caret))
}

impl App {
    /// 入力欄が変わったあとに、`/` の補完を開く・閉じる・絞り込む。開いたときだけ一覧を取る。
    pub(super) fn sync_command_menu(&mut self) {
        self.drop_stale_command_choice();
        let query = (self.mode == Mode::Insert && !matches!(self.target, Target::Edit(_)))
            .then(|| command_query(self.composer.lines(), self.composer.cursor()))
            .flatten();
        let (Some(query), Some(channel_id)) = (query, self.current.clone()) else {
            self.close_command_menu();
            return;
        };
        let unavailable = self.app_unavailable(&channel_id, ENCRYPTED_COMMANDS);
        let mut began_plain = unavailable.is_none();
        if let Some(menu) = self
            .command_menu
            .as_mut()
            .filter(|menu| menu.channel_id == channel_id)
        {
            if menu.query != query {
                menu.query = query.clone();
                menu.index = 0;
            }
            // 開いたあとに暗号化された（か、確かめられるようになった）なら、候補を決め直す。古い
            // 候補から App を選べたままにしない。
            let current = match &menu.listing {
                Listing::Unavailable(reason) => Some(*reason),
                _ => None,
            };
            if current == unavailable {
                return;
            }
            began_plain |= menu.began_plain || current.is_none();
            menu.began_plain = began_plain;
            if menu.dismissed {
                // `Esc` で閉じた補完は、`/` を書き直すまで出さないので、一覧は取り直さない。
                menu.listing = unavailable.map_or(Listing::Loading, Listing::Unavailable);
                return;
            }
        }
        self.command_generation += 1;
        let generation = self.command_generation;
        // 本文として暗号化して送る案内は、描画で最後まで出せたときに、案内したとみなす（画面に入らない
        // 案内で、送信を止めずに投稿しない）。
        let listing = match unavailable {
            Some(reason) => {
                self.set_app_listing(None);
                Listing::Unavailable(reason)
            }
            None => {
                let handle = spawn_listing(
                    self.api.clone(),
                    self.app_tx.clone(),
                    generation,
                    channel_id.clone(),
                );
                self.set_app_listing(Some(handle));
                Listing::Loading
            }
        };
        self.command_menu = Some(CommandMenu {
            channel_id,
            generation,
            listing,
            query,
            index: 0,
            dismissed: false,
            began_plain,
        });
    }

    /// 暗号化の状態が変わりうる更新（チャンネルの同期・暗号ストアの読み込み・リンク先の取得）のあとに、
    /// 開いている補完・ショートカットの画面と、補完で選んだ App を確かめ直す。
    pub(super) fn refresh_command_state(&mut self) {
        if self.command_menu.is_some() || self.command_choice.is_some() {
            self.sync_command_menu();
        }
        if let Mode::Shortcuts(picker) = &self.mode
            && !matches!(picker.listing, Listing::Unavailable(_))
            && let Some(reason) = self.app_unavailable(&picker.channel_id, ENCRYPTED_SHORTCUTS)
        {
            self.set_app_listing(None);
            if let Mode::Shortcuts(picker) = &mut self.mode {
                picker.listing = Listing::Unavailable(reason);
                picker.index = 0;
                picker.confirming = None;
            }
        }
    }

    /// 補完を閉じ、進行中の一覧の取得を中断する。
    pub(super) fn close_command_menu(&mut self) {
        if self.command_menu.take().is_some() {
            self.set_app_listing(None);
        }
    }

    /// 進行中の一覧の取得を入れ替える。前の取得は中断する（Web の `useChannelCommands` と同じ）。
    fn set_app_listing(&mut self, handle: Option<JoinHandle<()>>) {
        if let Some(previous) = std::mem::replace(&mut self.app_listing, handle) {
            previous.abort();
        }
    }

    /// 補完を出しているときのキー。扱ったら真（入力欄には渡さない）。
    pub(super) fn on_command_menu_key(&mut self, key: KeyEvent) -> bool {
        // 本文とキャレットから補完の状態を決め直してから受ける（古い候補で入力欄を置き換えない）。
        self.sync_command_menu();
        let Some(menu) = self.command_menu.as_mut().filter(|menu| !menu.dismissed) else {
            return false;
        };
        let count = menu.candidates().len();
        let plain = !key
            .modifiers
            .intersects(KeyModifiers::ALT | KeyModifiers::SHIFT | KeyModifiers::CONTROL);
        // 送信と同じ Enter（`Ctrl+Enter` を含む。`Shift`・`Alt` 付きは改行）。
        let enter = key.code == KeyCode::Enter
            && !key
                .modifiers
                .intersects(KeyModifiers::ALT | KeyModifiers::SHIFT);
        match key.code {
            // 読み込み中の Enter は送らない（書きかけの `/名前` を投稿しない）。Esc で閉じれば送れる。
            KeyCode::Enter if enter && menu.listing == Listing::Loading => {
                self.notify("コマンドを読み込んでいます。送るときは Esc で補完を閉じてから Enter を押してください");
            }
            KeyCode::Esc => {
                // 閉じたら、進行中の一覧の取得も中断する（入力モードは抜けない）。
                menu.dismissed = true;
                self.set_app_listing(None);
            }
            // 修飾キー付き（`Shift+↓` の選択など）は入力欄に渡す。
            KeyCode::Down if count > 0 && plain => menu.index = (menu.index + 1).min(count - 1),
            KeyCode::Up if count > 0 && plain => menu.index = menu.index.saturating_sub(1),
            KeyCode::Char('n') if count > 0 && key.modifiers == KeyModifiers::CONTROL => {
                menu.index = (menu.index + 1).min(count - 1)
            }
            KeyCode::Char('p') if count > 0 && key.modifiers == KeyModifiers::CONTROL => {
                menu.index = menu.index.saturating_sub(1)
            }
            KeyCode::Tab | KeyCode::Enter if count > 0 && (plain || enter) => {
                let command = menu.selected().cloned().expect("count > 0");
                let channel_id = menu.channel_id.clone();
                self.complete_command(CommandChoice {
                    channel_id,
                    command,
                });
                self.sync_command_menu();
            }
            _ => return false,
        }
        true
    }

    /// 補完で選んだ名前を入れる。入力欄は作り直さず、1 行目だけを置き換えて取り消し履歴を残し、
    /// `Ctrl+U` の 1 回で補完の前に戻せるようにする（書式の適用と同じ仕組み）。選んだ App も取り消し
    /// 履歴に持ち、`Ctrl+U`・`Ctrl+R` で本文と一緒に戻す。
    fn complete_command(&mut self, choice: CommandChoice) {
        let before = self.composer.lines().to_vec();
        let before_cursor = self.composer.cursor();
        let (lines, cursor) = insert_command(&before, before_cursor.1, &choice.command.name);
        let yank = self.composer.yank_text();
        self.composer.cancel_selection();
        self.composer
            .move_cursor(tui_textarea::CursorMove::Jump(0, 0));
        self.composer
            .delete_str(before.first().map_or(0, |line| line.chars().count()));
        self.composer.insert_str(&lines[0]);
        if self.composer.lines() != lines.as_slice() {
            self.composer = composer_with_lines(lines.clone(), cursor, None);
        } else {
            restore_cursor(&mut self.composer, cursor, None);
        }
        self.composer.set_yank_text(yank.clone());
        self.format_undo = Some(FormatUndo {
            before,
            cursor: before_cursor,
            selection: None,
            yank,
            format: None,
            added: false,
            after: lines,
            after_cursor: cursor,
            after_selection: None,
            command_before: self.command_choice.clone(),
            command_after: Some(choice.clone()),
        });
        self.format_redo = None;
        self.command_choice = Some(choice);
    }

    /// 入力欄の本文がもう選んだコマンドでない、か別のチャンネルへ移ったら、補完で選んだ App を捨てる
    /// （Web の `Composer` は、本文が `/名前` で始まらなくなったら選択を捨てる）。入力・貼り付け・
    /// 入力欄の置き換え（送信・下書きの復元）のたびに呼ぶ。
    pub(super) fn drop_stale_command_choice(&mut self) {
        let content = self.composer.lines().join("\n");
        if self.command_choice.as_ref().is_some_and(|choice| {
            !choice.matches(&content)
                || self.current.as_deref() != Some(choice.channel_id.as_str())
                // 選んだあとに暗号化されたチャンネルでは、App に送らない。
                || self.channel_encryption(&choice.channel_id) != ChannelEncryption::Plain
        }) {
            self.command_choice = None;
        }
        // 暗号化の案内は、案内したときに書いていたコマンドにだけ効かせる。コマンドを消したか、別の
        // コマンドに書き換えたか、別のチャンネルへ移ったら、次のコマンドでは案内し直す（貼り付け・
        // 入力欄の置き換えなど、1 文字ずつの入力のほかで本文が変わったときは、呼び出し側で消す）。
        self.encrypted_command
            .retain(self.current.as_deref(), &content);
    }

    /// 補完で選んだ App。本文がまだそのコマンドで、選んだチャンネルにいるなら、App を指定して実行する
    /// （Web の `commandAppId`）。
    fn take_command_choice(&mut self, content: &str) -> Option<CommandChoice> {
        let choice = self.command_choice.take()?;
        (self.current.as_deref() == Some(choice.channel_id.as_str())
            && choice.matches(trim_like_web(content)))
        .then_some(choice)
    }

    /// コマンド・ショートカットに添えるタイムゾーンと言語。
    fn app_context(&self) -> AppClientContext {
        self.fixed_app_context
            .clone()
            .unwrap_or_else(|| AppClientContext::system(UI_LOCALE))
    }

    /// コマンドを実行する。このチャンネルにそのコマンドがなければ（404）、普通の投稿として送る（Web と
    /// 同じ）。補完で App を選んだときの 404 は、投稿にせず失敗にする。失敗したら、本文と選んだ App を
    /// 入力欄に戻す。
    ///
    /// 補完の一覧に名前がなくても、要求を省いて投稿にはしない（Web と同じく、一覧は取得した時点のもので、
    /// そのあとに承認された App のコマンドもあるため）。
    pub(super) fn submit_command(&mut self, content: String) -> bool {
        let Some((name, text)) = parse_app_command(&content) else {
            return false;
        };
        let (name, text) = (name.to_owned(), text.to_owned());
        let Some(channel_id) = self.current.clone() else {
            return false;
        };
        let choice = self.take_command_choice(&content);
        let context = self.app_context();
        let api = self.api.clone();
        let tx = self.app_tx.clone();
        let target = self.target.clone();
        self.replace_composer(super::new_composer());
        self.stop_typing();
        tokio::spawn(async move {
            let result = match &choice {
                Some(choice) => {
                    api.invoke_app_command(
                        &choice.command.app_id,
                        &channel_id,
                        &name,
                        &text,
                        &context,
                    )
                    .await
                }
                None => {
                    api.run_app_command(&channel_id, &name, &text, &context)
                        .await
                }
            };
            match result {
                Ok(_) => {
                    let _ = tx.send(AppEvent::Notice(format!(
                        "{} を実行しました",
                        short_command(&name)
                    )));
                }
                Err(err)
                    if choice.is_none()
                        && ApiError::status_of(&err) == Some(reqwest::StatusCode::NOT_FOUND) =>
                {
                    // 待つあいだに暗号化されたかもしれないので、送る前に画面側で確かめ直す。
                    let _ = tx.send(AppEvent::CommandNotFound {
                        channel_id,
                        target,
                        content,
                    });
                }
                Err(err) => {
                    // 通知は下書きと一緒に出す（保存の案内で、実行されたかもしれない警告を消さない）。
                    let _ = tx.send(AppEvent::RestoreDraft {
                        channel_id,
                        target,
                        content,
                        edit_base: None,
                        command: choice,
                        reason: Some(command_failure_reason(&name, &err)),
                    });
                }
            }
        });
        true
    }

    /// 名前で実行したコマンドが 404 だった。普通の投稿として送る前に、`submit` と同じく暗号化を確かめ
    /// 直す（応答を待つあいだに暗号化されたチャンネルへ、平文を送らない）。送れなければ下書きを戻す。
    pub(super) fn on_command_not_found(
        &mut self,
        channel_id: String,
        target: Target,
        content: String,
    ) {
        if let Some(reason) = self.app_unavailable(&channel_id, ENCRYPTED_FALLBACK) {
            self.on_app_event(AppEvent::RestoreDraft {
                channel_id: channel_id.clone(),
                target,
                content: content.clone(),
                edit_base: None,
                command: None,
                reason: Some(reason.to_owned()),
            });
            return;
        }
        tokio::spawn(super::send_plain(
            self.api.clone(),
            self.app_tx.clone(),
            channel_id,
            target,
            content,
        ));
    }

    /// `a`: 選択中のメッセージに、App のメッセージのショートカットを使う。
    pub(super) fn open_message_shortcuts(&mut self) {
        let Some((channel_id, message_id)) = self.focused_message() else {
            self.notify("ショートカットを使うメッセージを選んでください");
            return;
        };
        if let Some(reason) = self.app_unavailable(&channel_id, ENCRYPTED_SHORTCUTS) {
            self.notify(reason);
            return;
        }
        self.command_generation += 1;
        let generation = self.command_generation;
        let api = self.api.clone();
        let tx = self.app_tx.clone();
        let handle = tokio::spawn(async move {
            let result = api.message_shortcuts().await.map_err(|err| err.to_string());
            let _ = tx.send(AppEvent::MessageShortcuts { generation, result });
        });
        self.set_app_listing(Some(handle));
        self.mode = Mode::Shortcuts(ShortcutPicker {
            channel_id,
            message_id,
            generation,
            listing: Listing::Loading,
            index: 0,
            fully_shown: None,
            confirming: None,
            confirm_read: false,
        });
    }

    pub(super) fn on_shortcuts_key(&mut self, key: KeyEvent, mut picker: ShortcutPicker) {
        let count = match &picker.listing {
            Listing::Loaded(shortcuts) => shortcuts.len(),
            _ => 0,
        };
        if let Some(scroll) = picker.confirming {
            // 全文を確かめる画面。`Esc` で一覧に戻り、`Enter` で実行する。
            match key.code {
                KeyCode::Esc | KeyCode::Char('q') => picker.confirming = None,
                // 送ったら、次の描画で末尾を出しているか確かめ直すまで実行しない。
                KeyCode::Char('j') | KeyCode::Down => {
                    picker.confirming = Some(scroll + 1);
                    picker.confirm_read = false;
                }
                KeyCode::Char('k') | KeyCode::Up => {
                    picker.confirming = Some(scroll.saturating_sub(1));
                    picker.confirm_read = false;
                }
                KeyCode::Enter if count > 0 && picker.confirm_read => {
                    picker.fully_shown = Some(picker.index);
                    picker.confirming = None;
                    return self.on_shortcuts_key(key, picker);
                }
                // 末尾を出していなければ、実行せずに続きを出す。
                KeyCode::Enter => {
                    picker.confirming = Some(scroll + 1);
                    picker.confirm_read = false;
                }
                _ => {}
            }
            self.mode = Mode::Shortcuts(picker);
            return;
        }
        match key.code {
            KeyCode::Esc | KeyCode::Char('q') => {
                self.mode = Mode::Normal;
                self.set_app_listing(None);
                return;
            }
            // 選択中の操作名を最後まで出せていなければ、実行する前に全文を見せる（末尾だけが違う操作を
            // 取り違えない）。
            KeyCode::Enter if count > 0 && picker.fully_shown != Some(picker.index) => {
                picker.confirming = Some(0);
                picker.confirm_read = false;
            }
            KeyCode::Char('j') | KeyCode::Down if count > 0 => {
                picker.index = (picker.index + 1).min(count - 1)
            }
            KeyCode::Char('k') | KeyCode::Up => picker.index = picker.index.saturating_sub(1),
            KeyCode::Enter if count > 0 => {
                self.mode = Mode::Normal;
                self.set_app_listing(None);
                let Listing::Loaded(shortcuts) = picker.listing else {
                    return;
                };
                let shortcut = shortcuts[picker.index.min(count - 1)].clone();
                // 開いてから暗号化された（か、確かめられなくなった）チャンネルには送らない。
                if let Some(reason) = self.app_unavailable(&picker.channel_id, ENCRYPTED_SHORTCUTS)
                {
                    self.notify(reason);
                    return;
                }
                let context = self.app_context();
                let api = self.api.clone();
                let tx = self.app_tx.clone();
                tokio::spawn(async move {
                    let notice = match api
                        .invoke_message_shortcut(
                            &shortcut,
                            &picker.channel_id,
                            &picker.message_id,
                            &context,
                        )
                        .await
                    {
                        Ok(_) => {
                            format!("{} の {} を実行しました", shortcut.app_name, shortcut.name)
                        }
                        Err(err) if err.downcast_ref::<NotSent>().is_some() => not_sent_reason(
                            &format!("{} の {}", shortcut.app_name, shortcut.name),
                            err.downcast_ref::<NotSent>().expect("checked above"),
                        ),
                        Err(err) if is_uncertain(&err) => format!(
                            "{} の {} の応答を受け取れず、実行されたかもしれません。確かめてからやり直してください",
                            shortcut.app_name, shortcut.name
                        ),
                        Err(err) => format!(
                            "{} の {} を実行できませんでした: {err}",
                            shortcut.app_name, shortcut.name
                        ),
                    };
                    let _ = tx.send(AppEvent::Notice(notice));
                });
                return;
            }
            _ => {}
        }
        self.mode = Mode::Shortcuts(picker);
    }

    /// 本文として投稿してよいか確かめる画面のキー。案内の末尾を出しているときの Enter（か `y`）で投稿し、
    /// Esc で入力欄に戻る（下書きは残す）。
    pub(super) fn on_command_post_key(&mut self, key: KeyEvent, mut confirm: CommandPostConfirm) {
        match key.code {
            KeyCode::Esc | KeyCode::Char('q' | 'n') => {
                self.mode = Mode::Insert;
                // 送る前に閉じた補完を、残った本文から出し直す。
                self.sync_command_menu();
                return;
            }
            // 送ったら、次の描画で末尾を出しているか確かめ直すまで投稿しない。
            KeyCode::Char('j') | KeyCode::Down => {
                confirm.scroll += 1;
                confirm.read = false;
            }
            KeyCode::Char('k') | KeyCode::Up => {
                confirm.scroll = confirm.scroll.saturating_sub(1);
                confirm.read = false;
            }
            KeyCode::Enter | KeyCode::Char('y') if confirm.read => {
                self.mode = Mode::Insert;
                self.encrypted_command.confirmed = Some(confirm.warning);
                self.submit();
                return;
            }
            // 末尾を出していなければ、投稿せずに続きを出す。
            KeyCode::Enter => {
                confirm.scroll += 1;
                confirm.read = false;
            }
            _ => {}
        }
        self.mode = Mode::ConfirmCommandPost(confirm);
    }

    pub(super) fn on_app_commands(
        &mut self,
        generation: u64,
        result: Result<Vec<AppCommand>, String>,
    ) {
        if let Some(menu) = self
            .command_menu
            .as_mut()
            .filter(|menu| menu.generation == generation)
        {
            menu.listing = match result {
                Ok(commands) => Listing::Loaded(commands),
                Err(err) => Listing::Failed(err),
            };
        }
    }

    pub(super) fn on_message_shortcuts(
        &mut self,
        generation: u64,
        result: Result<Vec<MessageShortcut>, String>,
    ) {
        if let Mode::Shortcuts(picker) = &mut self.mode
            && picker.generation == generation
        {
            picker.listing = match result {
                Ok(shortcuts) => Listing::Loaded(shortcuts),
                Err(err) => Listing::Failed(err),
            };
        }
    }

    /// App にコマンド・ショートカットを送れないチャンネルなら、その案内。`submit` と同じ順に確かめ、
    /// 同じ扱いを伝える。格下げ（暗号化チャンネルだったのに平文と返る）は送信も止めるので、その警告。
    /// 暗号化チャンネルは、本文として暗号化して送る案内。暗号化か確かめられないあいだ（チャンネルの行が
    /// ない、暗号化チャンネルの記録を読めない）も送らない。
    fn app_unavailable(&self, channel_id: &str, encrypted: &'static str) -> Option<&'static str> {
        match self.channel_encryption(channel_id) {
            ChannelEncryption::Downgraded => return Some(e2ee_chat::DOWNGRADED),
            ChannelEncryption::Encrypted => return Some(encrypted),
            ChannelEncryption::Plain => {}
        }
        if self.is_pending_encrypt_dm(channel_id) {
            return Some(
                "この DM は暗号化へ切り替え中または状態確認中です。完了するまで送信できません",
            );
        }
        (self.store.channel(channel_id).is_none()
            || (self.known_encrypted_unreadable && !self.known_encrypted_loaded))
            .then_some(CHECKING_ENCRYPTION)
    }
}

fn spawn_listing(
    api: ApiClient,
    tx: mpsc::UnboundedSender<AppEvent>,
    generation: u64,
    channel_id: String,
) -> JoinHandle<()> {
    tokio::spawn(async move {
        let result = api
            .app_commands(&channel_id)
            .await
            .map_err(|err| err.to_string());
        let _ = tx.send(AppEvent::AppCommands { generation, result });
    })
}

/// 送り始めたあとに応答を受け取りきれなかったか（期限切れ・切断・本文の欠落）。サーバーはイベントを
/// 積んでから応答するので、実行されていることがある。
fn is_uncertain(err: &anyhow::Error) -> bool {
    err.downcast_ref::<Uncertain>().is_some()
        || err.chain().any(|cause| {
            cause
                .downcast_ref::<reqwest::Error>()
                .is_some_and(reqwest::Error::is_timeout)
        })
}

/// 要求を届けなかったときの理由（App では実行されていない）。
fn not_sent_reason(what: &str, not_sent: &NotSent) -> String {
    format!("{what} は送れませんでした（{not_sent}。まだ実行されていません）")
}

/// コマンドの応答を受け取れなかったときの理由。狭い端末の状態欄でも、下書きの戻し方と一緒に読める
/// 長さにする。
pub(in crate::ui) fn uncertain_reason(name: &str) -> String {
    format!(
        "{} の応答を受け取れず、実行されたかもしれません",
        short_command(name)
    )
}

/// 通知に出すコマンド名（`/名前`）。名前は 48 文字まであるので、狭い端末の状態欄で、実行されたかの
/// 案内や下書きの戻し方を押し出さないように、長ければ先頭だけにする（入力欄・下書きには全文が残る）。
fn short_command(name: &str) -> String {
    const MAX: usize = 10;
    if name.chars().count() <= MAX {
        format!("/{name}")
    } else {
        format!("/{}…", name.chars().take(MAX - 1).collect::<String>())
    }
}

/// コマンドの失敗の理由。下書きを戻す案内は、戻した先（入力欄か保存）に合わせて `RestoreDraft` で足す。
fn command_failure_reason(name: &str, err: &anyhow::Error) -> String {
    if let Some(not_sent) = err.downcast_ref::<NotSent>() {
        return not_sent_reason(&short_command(name), not_sent);
    }
    if is_uncertain(err) {
        return uncertain_reason(name);
    }
    match ApiError::status_of(err) {
        Some(reqwest::StatusCode::CONFLICT) => {
            format!(
                "{} は複数の App にあります。/ の補完で App を選んでから実行してください",
                short_command(name)
            )
        }
        Some(reqwest::StatusCode::NOT_FOUND) => {
            format!(
                "このチャンネルでは、選んだ App の {} を使えません",
                short_command(name)
            )
        }
        _ => format!("{} を実行できませんでした: {err}", short_command(name)),
    }
}

#[cfg(test)]
mod tests {
    use std::time::Duration;

    use crossterm::event::{Event, KeyEventKind, KeyEventState};
    use serde_json::{Value, json};
    use wiremock::{
        Mock, MockServer, ResponseTemplate,
        matchers::{method, path},
    };

    use super::*;
    use crate::electric::ShapeId;
    use crate::ui::app::tests::{api_test_app, upsert_rows};

    fn lines(text: &str) -> Vec<String> {
        text.split('\n').map(str::to_owned).collect()
    }

    #[test]
    fn query_is_the_name_before_the_caret_on_the_first_line() {
        assert_eq!(command_query(&lines("/"), (0, 1)), Some(String::new()));
        assert_eq!(command_query(&lines("/ReM"), (0, 4)), Some("rem".into()));
        // キャレットより後ろは見ない。
        assert_eq!(
            command_query(&lines("/rem ind"), (0, 4)),
            Some("rem".into())
        );
        for (text, cursor) in [
            ("/rem ind", (0, 8)),
            ("hello /rem", (0, 10)),
            ("/rem\n/x", (1, 2)),
            ("", (0, 0)),
            ("/リ", (0, 2)),
        ] {
            assert_eq!(command_query(&lines(text), cursor), None, "{text}");
        }
    }

    #[test]
    fn insert_replaces_the_partial_name_and_adds_one_space() {
        assert_eq!(
            insert_command(&lines("/re"), 3, "remind"),
            (lines("/remind "), (0, 8))
        );
        // 書きかけの名前の続きも置き換え、空白は重ねない。
        assert_eq!(
            insert_command(&lines("/rexx 明日\n2行目"), 3, "remind"),
            (lines("/remind 明日\n2行目"), (0, 8))
        );
    }

    #[test]
    fn insert_stops_the_name_at_a_web_whitespace() {
        // U+FEFF は送るときの解析で区切りなので、そのあとの引数を名前として消さない。
        assert_eq!(
            insert_command(&lines("/re\u{feff}first second"), 3, "remind"),
            (lines("/remind \u{feff}first second"), (0, 8))
        );
    }

    fn key(code: KeyCode) -> Event {
        Event::Key(KeyEvent {
            code,
            modifiers: KeyModifiers::NONE,
            kind: KeyEventKind::Press,
            state: KeyEventState::NONE,
        })
    }

    /// 本文として投稿してよいか確かめる画面が開いた。閉じて入力欄に戻る（下書きは残る）。
    fn assert_post_confirm(app: &mut App) {
        assert!(
            matches!(app.mode, Mode::ConfirmCommandPost(_)),
            "{:?}",
            app.mode
        );
        app.on_terminal_event(key(KeyCode::Esc));
        assert_eq!(app.mode, Mode::Insert);
    }

    /// 描画する（描画が書く状態を確かめるため）。
    fn render(app: &mut App) {
        let mut terminal =
            ratatui::Terminal::new(ratatui::backend::TestBackend::new(100, 30)).unwrap();
        terminal
            .draw(|frame| crate::ui::view::draw(frame, app))
            .unwrap();
    }

    fn type_text(app: &mut App, text: &str) {
        for c in text.chars() {
            app.on_terminal_event(key(KeyCode::Char(c)));
        }
    }

    fn channel(app: &mut App, id: &str, encrypted: bool) {
        upsert_rows(
            app,
            ShapeId::Channels,
            &[(
                id,
                json!({"id": id, "channel_name": "general", "is_private": "f",
                       "encrypted": if encrypted { "t" } else { "f" }}),
            )],
        );
        app.current = Some(id.into());
        app.mode = Mode::Insert;
        app.target = Target::Channel;
    }

    async fn next_event(rx: &mut mpsc::UnboundedReceiver<AppEvent>) -> AppEvent {
        tokio::time::timeout(Duration::from_secs(5), rx.recv())
            .await
            .expect("event")
            .expect("open channel")
    }

    async fn requests(server: &MockServer) -> Vec<(String, String, Value)> {
        server
            .received_requests()
            .await
            .unwrap()
            .into_iter()
            .filter(|request| request.url.path().starts_with("/api/apps"))
            .map(|request| {
                (
                    request.method.to_string(),
                    request.url.path().to_owned(),
                    request.body_json().unwrap_or(Value::Null),
                )
            })
            .collect()
    }

    fn commands_body() -> Value {
        json!([
            {"app_id": "a1", "app_name": "Alpha", "name": "remind"},
            {"app_id": "a2", "app_name": "Zoo Bot", "name": "remind"},
            {"app_id": "a2", "app_name": "Zoo Bot", "name": "zoobot"},
        ])
    }

    #[tokio::test]
    async fn slash_completes_and_runs_the_chosen_app_with_timezone_and_locale() {
        let server = MockServer::start().await;
        Mock::given(method("GET"))
            .and(path("/api/apps/commands"))
            .respond_with(ResponseTemplate::new(200).set_body_json(commands_body()))
            .expect(1)
            .mount(&server)
            .await;
        Mock::given(method("POST"))
            .and(path("/api/apps/a2/invoke"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({"event_id": "e"})))
            .expect(1)
            .mount(&server)
            .await;
        let (mut app, mut rx) = api_test_app(&server.uri());
        // OS のタイムゾーンによらず、添えた値を確かめる。
        app.fixed_app_context = Some(AppClientContext::new(Some("Asia/Tokyo"), UI_LOCALE));
        channel(&mut app, "c1", false);
        type_text(&mut app, "/r");
        let AppEvent::AppCommands { generation, result } = next_event(&mut rx).await else {
            panic!("一覧の結果が届く");
        };
        app.on_app_commands(generation, result);
        // 一覧は開いたときに取る。打ち続けても取り直さない。
        type_text(&mut app, "e");
        let menu = app.command_menu.as_ref().unwrap();
        assert_eq!(menu.query, "re");
        let names: Vec<_> = menu
            .candidates()
            .iter()
            .map(|c| c.app_name.as_str())
            .collect();
        assert_eq!(names, ["Alpha", "Zoo Bot"]);
        // 2 つ目（Zoo Bot の remind）を選んで補完する。
        app.on_terminal_event(key(KeyCode::Down));
        app.on_terminal_event(key(KeyCode::Tab));
        assert_eq!(app.composer.lines(), ["/remind "]);
        assert!(app.command_menu.is_none(), "空白を入れたら補完を閉じる");
        type_text(&mut app, "明日 9時");
        app.on_terminal_event(key(KeyCode::Enter));
        assert!(app.composer.is_empty());
        let AppEvent::Notice(notice) = next_event(&mut rx).await else {
            panic!("実行の通知が届く");
        };
        assert_eq!(notice, "/remind を実行しました");
        let sent = requests(&server).await;
        assert_eq!(sent.len(), 2, "{sent:?}");
        let body = &sent[1].2;
        assert_eq!(body["kind"], "command");
        assert_eq!(body["channel_id"], "c1");
        assert_eq!(body["values"]["text"], "明日 9時");
        assert_eq!(body["client_locale"], "ja");
        assert_eq!(body["client_timezone"], "Asia/Tokyo");
    }

    #[tokio::test]
    async fn typed_command_runs_by_name_and_unknown_commands_are_posted() {
        let server = MockServer::start().await;
        Mock::given(method("POST"))
            .and(path("/api/apps/commands/remind"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({"event_id": "e"})))
            .expect(1)
            .mount(&server)
            .await;
        Mock::given(method("POST"))
            .and(path("/api/apps/commands/shrug"))
            .respond_with(ResponseTemplate::new(404).set_body_json(json!({"error": "x"})))
            .expect(1)
            .mount(&server)
            .await;
        Mock::given(method("POST"))
            .and(path("/api/messages"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({"txid": "1"})))
            .expect(1)
            .mount(&server)
            .await;
        let (mut app, mut rx) = api_test_app(&server.uri());
        channel(&mut app, "c1", false);
        app.composer = super::super::composer_with("/remind 明日");
        app.submit();
        assert!(matches!(next_event(&mut rx).await, AppEvent::Notice(_)));
        app.composer = super::super::composer_with("/shrug やれやれ");
        app.submit();
        // App のコマンドでなければ、Web と同じく普通の投稿として送る（暗号化を確かめ直してから）。
        let event = next_event(&mut rx).await;
        assert!(
            matches!(&event, AppEvent::CommandNotFound { .. }),
            "{event:?}"
        );
        app.on_app_event(event);
        assert!(matches!(
            next_event(&mut rx).await,
            AppEvent::ThreadsChanged { .. }
        ));
        let posted = server
            .received_requests()
            .await
            .unwrap()
            .into_iter()
            .find(|request| request.url.path() == "/api/messages")
            .unwrap();
        assert_eq!(
            posted.body_json::<Value>().unwrap()["content"],
            "/shrug やれやれ"
        );
    }

    #[tokio::test]
    async fn conflicting_command_keeps_the_draft() {
        let server = MockServer::start().await;
        Mock::given(method("POST"))
            .and(path("/api/apps/commands/remind"))
            .respond_with(ResponseTemplate::new(409).set_body_json(json!({"error": "x"})))
            .mount(&server)
            .await;
        let (mut app, mut rx) = api_test_app(&server.uri());
        channel(&mut app, "c1", false);
        app.composer = super::super::composer_with("/remind 明日");
        app.submit();
        let event = next_event(&mut rx).await;
        assert!(
            matches!(&event, AppEvent::RestoreDraft { content, reason: Some(reason), .. }
                if content == "/remind 明日" && reason.contains("複数の App")),
            "{event:?}"
        );
        app.on_app_event(event);
        assert_eq!(app.composer.lines(), ["/remind 明日"]);
        assert!(app.notice.as_ref().unwrap().0.contains("複数の App"));
    }

    #[tokio::test]
    async fn a_conflicting_command_reopens_the_completion_with_the_draft() {
        let server = commands_server().await;
        Mock::given(method("POST"))
            .and(path("/api/apps/commands/remind"))
            .respond_with(ResponseTemplate::new(409).set_body_json(json!({"error": "x"})))
            .mount(&server)
            .await;
        let (mut app, mut rx) = api_test_app(&server.uri());
        channel(&mut app, "c1", false);
        app.mode = Mode::Insert;
        // 補完を `Esc` で閉じて、名前で送る（App を選んでいない）。
        type_text(&mut app, "/remind");
        app.on_terminal_event(key(KeyCode::Esc));
        assert!(app.command_menu.as_ref().is_some_and(|menu| menu.dismissed));
        app.on_terminal_event(key(KeyCode::Enter));
        assert!(app.command_menu.is_none());
        let event = loop {
            let event = next_event(&mut rx).await;
            if matches!(event, AppEvent::RestoreDraft { .. }) {
                break event;
            }
        };
        app.on_app_event(event);
        assert_eq!(app.composer.lines(), ["/remind"]);
        assert!(app.notice.as_ref().unwrap().0.contains("複数の App"));
        // 下書きを戻した時点で、キーを待たずに補完を開き、一覧を取り始める。
        let menu = app.command_menu.as_ref().expect("補完を出し直す");
        assert!(!menu.dismissed);
        assert_eq!(menu.listing, Listing::Loading);
        let AppEvent::AppCommands { generation, result } = next_event(&mut rx).await else {
            panic!("一覧の結果が届く");
        };
        app.on_app_commands(generation, result);
        // 最初の `↓` で、選択が 2 つ目の remind（Zoo Bot）に動き、`Tab` で選べる。
        app.on_terminal_event(key(KeyCode::Down));
        assert_eq!(app.command_menu.as_ref().unwrap().index, 1);
        app.on_terminal_event(key(KeyCode::Tab));
        assert_eq!(
            app.command_choice
                .as_ref()
                .map(|choice| choice.command.app_id.as_str()),
            Some("a2")
        );
    }

    #[tokio::test]
    async fn returning_to_the_composer_shows_the_completion_at_once() {
        let server = commands_server().await;
        let (mut app, mut rx) = api_test_app(&server.uri());
        channel(&mut app, "c1", false);
        // 保存した送れなかった下書きを `R` で戻す。
        app.mode = Mode::Normal;
        app.failed_drafts.push(super::super::FailedDraft {
            channel_id: "c1".into(),
            target: super::super::Target::Channel,
            content: "/remind".into(),
            edit_base: None,
            command: None,
        });
        app.restore_failed_draft();
        assert_eq!(app.composer.lines(), ["/remind"]);
        assert!(
            app.command_menu
                .as_ref()
                .is_some_and(|menu| !menu.dismissed && menu.listing == Listing::Loading)
        );
        let AppEvent::AppCommands { generation, result } = next_event(&mut rx).await else {
            panic!("一覧の結果が届く");
        };
        app.on_app_commands(generation, result);
        app.on_terminal_event(key(KeyCode::Down));
        assert_eq!(app.command_menu.as_ref().unwrap().index, 1);
        // 入力欄を離れて（補完は出さない）、`i` で戻ったときも、キーを待たずに出す。
        app.on_terminal_event(key(KeyCode::Esc));
        app.on_terminal_event(key(KeyCode::Esc));
        assert_eq!(app.mode, Mode::Normal);
        app.command_menu = None;
        app.on_terminal_event(key(KeyCode::Char('i')));
        assert_eq!(app.mode, Mode::Insert);
        assert!(app.command_menu.is_some());
    }

    #[tokio::test]
    async fn cancelling_the_post_confirmation_shows_the_encrypted_notice_again() {
        let server = MockServer::start().await;
        let (mut app, _rx) = api_test_app(&server.uri());
        channel(&mut app, "c1", true);
        app.mode = Mode::Insert;
        app.composer = super::super::composer_with("/remind");
        app.on_terminal_event(key(KeyCode::Enter));
        assert!(matches!(app.mode, Mode::ConfirmCommandPost(_)));
        assert!(app.command_menu.is_none());
        // やめて入力欄に戻ると、キーを待たずに、本文として送る案内を出し直す。
        app.on_terminal_event(key(KeyCode::Esc));
        assert_eq!(app.mode, Mode::Insert);
        assert_eq!(
            app.command_menu.as_ref().map(|menu| &menu.listing),
            Some(&Listing::Unavailable(ENCRYPTED_COMMANDS))
        );
        // 案内を描画で見せるまでは、次の Enter もまた確かめる。
        app.on_terminal_event(key(KeyCode::Enter));
        assert!(matches!(app.mode, Mode::ConfirmCommandPost(_)));
        tokio::time::sleep(Duration::from_millis(50)).await;
        assert!(requests(&server).await.is_empty());
    }

    #[tokio::test]
    async fn encrypted_channels_do_not_list_or_run_commands() {
        let server = MockServer::start().await;
        let (mut app, _rx) = api_test_app(&server.uri());
        channel(&mut app, "c1", true);
        type_text(&mut app, "/re");
        assert_eq!(
            app.command_menu.as_ref().unwrap().listing,
            Listing::Unavailable(ENCRYPTED_COMMANDS)
        );
        // Enter で送っても、コマンドとして App には送らない（本文として暗号化して送る）。
        type_text(&mut app, "mind 秘密");
        app.on_terminal_event(key(KeyCode::Enter));
        // 選択中のメッセージへのショートカットも開かない。
        app.mode = Mode::Normal;
        app.focus = super::super::Focus::Messages;
        app.selected = Some("m1".into());
        app.on_terminal_event(key(KeyCode::Char('a')));
        assert_eq!(app.mode, Mode::Normal);
        assert_eq!(app.notice.as_ref().unwrap().0, ENCRYPTED_SHORTCUTS);
        tokio::time::sleep(Duration::from_millis(100)).await;
        assert!(requests(&server).await.is_empty());
    }

    #[tokio::test]
    async fn esc_closes_the_menu_before_leaving_insert_mode() {
        let server = MockServer::start().await;
        Mock::given(method("GET"))
            .and(path("/api/apps/commands"))
            .respond_with(ResponseTemplate::new(200).set_body_json(commands_body()))
            .mount(&server)
            .await;
        let (mut app, mut rx) = api_test_app(&server.uri());
        channel(&mut app, "c1", false);
        type_text(&mut app, "/");
        let AppEvent::AppCommands { generation, result } = next_event(&mut rx).await else {
            panic!("一覧の結果が届く");
        };
        app.on_app_commands(generation, result);
        app.on_terminal_event(key(KeyCode::Esc));
        assert_eq!(app.mode, Mode::Insert);
        assert!(app.command_menu.as_ref().unwrap().dismissed);
        app.on_terminal_event(key(KeyCode::Esc));
        assert_eq!(app.mode, Mode::Normal);
        // 消して打ち直すと、開き直して取り直す。
        app.mode = Mode::Insert;
        app.on_terminal_event(key(KeyCode::Backspace));
        type_text(&mut app, "/");
        assert!(!app.command_menu.as_ref().unwrap().dismissed);
        assert!(matches!(
            next_event(&mut rx).await,
            AppEvent::AppCommands { .. }
        ));
    }

    #[tokio::test]
    async fn stale_listing_results_are_dropped() {
        let server = MockServer::start().await;
        let (mut app, _rx) = api_test_app(&server.uri());
        channel(&mut app, "c1", false);
        type_text(&mut app, "/");
        let generation = app.command_menu.as_ref().unwrap().generation;
        app.on_app_commands(generation + 1, Ok(Vec::new()));
        assert_eq!(app.command_menu.as_ref().unwrap().listing, Listing::Loading);
    }

    #[tokio::test]
    async fn message_shortcuts_are_picked_and_invoked() {
        let server = MockServer::start().await;
        Mock::given(method("GET"))
            .and(path("/api/apps"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!([
                {"id": "a2", "name": "Zoo Bot", "status": "installed",
                 "manifest": {"message_shortcuts": ["remind_me"]}}
            ])))
            .mount(&server)
            .await;
        Mock::given(method("POST"))
            .and(path("/api/apps/a2/invoke"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({"event_id": "e"})))
            .expect(1)
            .mount(&server)
            .await;
        let (mut app, mut rx) = api_test_app(&server.uri());
        channel(&mut app, "c1", false);
        app.mode = Mode::Normal;
        app.focus = super::super::Focus::Messages;
        app.selected = Some("m1".into());
        app.on_terminal_event(key(KeyCode::Char('a')));
        let AppEvent::MessageShortcuts { generation, result } = next_event(&mut rx).await else {
            panic!("一覧の結果が届く");
        };
        app.on_message_shortcuts(generation, result);
        // 描画で操作名を最後まで出せたと分かるまでは、Enter で全文を確かめる画面を出す。
        app.on_terminal_event(key(KeyCode::Enter));
        let Mode::Shortcuts(picker) = &app.mode else {
            panic!("全文を確かめる画面を出す");
        };
        assert_eq!(picker.confirming, Some(0));
        assert!(requests(&server).await.iter().all(|(m, _, _)| m == "GET"));
        // 確かめる画面を描画して、末尾まで出せたら Enter で実行する。
        render(&mut app);
        app.on_terminal_event(key(KeyCode::Enter));
        assert_eq!(app.mode, Mode::Normal);
        let AppEvent::Notice(notice) = next_event(&mut rx).await else {
            panic!("実行の通知が届く");
        };
        assert_eq!(notice, "Zoo Bot の remind_me を実行しました");
        let sent = requests(&server).await;
        let body = &sent.last().unwrap().2;
        assert_eq!(body["kind"], "shortcut");
        assert_eq!(body["name"], "remind_me");
        assert_eq!(body["channel_id"], "c1");
        assert_eq!(body["message_id"], "m1");
        assert_eq!(body["client_locale"], "ja");
    }

    /// `/` を打って Enter で送ったときの、補完の一覧と通知。App への要求は出ない。
    async fn slash_and_enter(app: &mut App, server: &MockServer) -> (Listing<AppCommand>, String) {
        type_text(app, "/remind");
        let listing = app.command_menu.as_ref().unwrap().listing.clone();
        type_text(app, " 秘密");
        app.on_terminal_event(key(KeyCode::Enter));
        let notice = app.notice.as_ref().unwrap().0.clone();
        tokio::time::sleep(Duration::from_millis(100)).await;
        assert!(requests(server).await.is_empty());
        // 送らなかった本文は、入力欄に残す。
        assert_eq!(app.composer.lines(), ["/remind 秘密"]);
        (listing, notice)
    }

    #[tokio::test]
    async fn downgraded_channels_warn_and_do_not_run_commands() {
        let server = MockServer::start().await;
        let (mut app, _rx) = api_test_app(&server.uri());
        channel(&mut app, "c1", false);
        // 暗号化チャンネルだったのに、サーバーが平文と返している。
        app.known_encrypted_channels.insert("c1".into());
        let (listing, notice) = slash_and_enter(&mut app, &server).await;
        assert_eq!(listing, Listing::Unavailable(e2ee_chat::DOWNGRADED));
        assert_eq!(notice, e2ee_chat::DOWNGRADED);
        app.mode = Mode::Normal;
        app.focus = super::super::Focus::Messages;
        app.selected = Some("m1".into());
        app.on_terminal_event(key(KeyCode::Char('a')));
        assert_eq!(app.mode, Mode::Normal);
        assert_eq!(app.notice.as_ref().unwrap().0, e2ee_chat::DOWNGRADED);
        assert!(requests(&server).await.is_empty());
    }

    #[tokio::test]
    async fn unconfirmed_channels_do_not_run_commands() {
        let server = MockServer::start().await;
        // チャンネルの行がない（Channels の再同期中）。
        let (mut app, _rx) = api_test_app(&server.uri());
        app.current = Some("c9".into());
        app.mode = Mode::Insert;
        app.target = Target::Channel;
        let (listing, notice) = slash_and_enter(&mut app, &server).await;
        assert_eq!(listing, Listing::Unavailable(CHECKING_ENCRYPTION));
        assert!(notice.contains("同期しています"), "{notice}");
        // 暗号化チャンネルの記録を読めない。
        let (mut app, _rx) = api_test_app(&server.uri());
        channel(&mut app, "c1", false);
        app.known_encrypted_unreadable = true;
        let (listing, notice) = slash_and_enter(&mut app, &server).await;
        assert_eq!(listing, Listing::Unavailable(CHECKING_ENCRYPTION));
        assert!(notice.contains("記録を読めない"), "{notice}");
    }

    /// 一覧を読み込み、2 つ目の候補（Zoo Bot の remind）を補完で選ぶ。
    async fn choose_zoo_bot_remind(app: &mut App, rx: &mut mpsc::UnboundedReceiver<AppEvent>) {
        type_text(app, "/r");
        let AppEvent::AppCommands { generation, result } = next_event(rx).await else {
            panic!("一覧の結果が届く");
        };
        app.on_app_commands(generation, result);
        app.on_terminal_event(key(KeyCode::Down));
        app.on_terminal_event(key(KeyCode::Tab));
        assert_eq!(app.composer.lines(), ["/remind "]);
        assert_eq!(
            app.command_choice
                .as_ref()
                .map(|choice| choice.command.app_id.as_str()),
            Some("a2")
        );
    }

    async fn commands_server() -> MockServer {
        let server = MockServer::start().await;
        Mock::given(method("GET"))
            .and(path("/api/apps/commands"))
            .respond_with(ResponseTemplate::new(200).set_body_json(commands_body()))
            .mount(&server)
            .await;
        server
    }

    fn encrypt(app: &mut App, id: &str) {
        upsert_rows(
            app,
            ShapeId::Channels,
            &[(
                id,
                json!({"id": id, "channel_name": "general", "is_private": "f",
                       "encrypted": "t"}),
            )],
        );
    }

    #[tokio::test]
    async fn encrypting_the_channel_updates_the_open_menu_and_drops_the_chosen_app() {
        let server = commands_server().await;
        let (mut app, mut rx) = api_test_app(&server.uri());
        channel(&mut app, "c1", false);
        type_text(&mut app, "/re");
        let AppEvent::AppCommands { generation, result } = next_event(&mut rx).await else {
            panic!("一覧の結果が届く");
        };
        app.on_app_commands(generation, result);
        assert_eq!(app.command_menu.as_ref().unwrap().candidates().len(), 2);
        // 補完を開いたまま、チャンネルが暗号化された。古い候補から App を選べたままにしない。
        encrypt(&mut app, "c1");
        let menu = app.command_menu.as_ref().unwrap();
        assert_eq!(menu.listing, Listing::Unavailable(ENCRYPTED_COMMANDS));
        assert!(menu.candidates().is_empty());
        // 平文のときに書き始めたので、補完の案内があっても最初の送信は止める。
        assert!(menu.began_plain);
        app.on_terminal_event(key(KeyCode::Tab));
        assert!(app.command_choice.is_none());
        assert!(app.encrypted_command.confirmed.is_none());
    }

    #[tokio::test]
    async fn the_encrypted_notice_does_not_carry_over_to_the_next_command() {
        let server = MockServer::start().await;
        let (mut app, _rx) = api_test_app(&server.uri());
        let warn = |content: &str| EncryptedCommandWarning::new("c1", content);
        channel(&mut app, "c1", true);
        type_text(&mut app, "/");
        // 補完の案内を最後まで出した（描画が記録する）。
        app.encrypted_command.confirmed = warn("/");
        // `/` を消したら、案内は次のコマンドに引き継がない。
        app.on_terminal_event(key(KeyCode::Backspace));
        assert!(app.encrypted_command.confirmed.is_none());
        // 案内したコマンドに引数を書き足すあいだは、案内を保つ。
        type_text(&mut app, "/help");
        app.encrypted_command.confirmed = warn("/help");
        type_text(&mut app, " 使い方");
        assert_eq!(app.encrypted_command.confirmed, warn("/help"));
        // 全体を選んで別のコマンドを貼り付けたら（キャレットは引数の末尾で、補完は開かない）、最初の
        // Enter では投稿しない。
        app.composer.select_all();
        app.on_terminal_event(Event::Paste("/remind 秘密の予定".into()));
        assert!(app.command_menu.is_none(), "キャレットは引数の末尾");
        assert!(app.encrypted_command.confirmed.is_none());
        app.on_terminal_event(key(KeyCode::Enter));
        assert_eq!(app.composer.lines(), ["/remind 秘密の予定"]);
        assert_post_confirm(&mut app);
        // 同じコマンドでも、先頭を含めて貼り付けで置き換えたら案内し直す。
        app.composer.select_all();
        app.on_terminal_event(Event::Paste("/remind 別の予定".into()));
        assert!(app.encrypted_command.confirmed.is_none());
        // 入力欄のコピー（`Ctrl+Y`）で、同じ名前のコマンドに置き換えても引き継がない。
        app.replace_composer(super::super::new_composer());
        app.composer.set_yank_text("/remind 秘密の予定");
        type_text(&mut app, "/remind");
        app.encrypted_command.confirmed = warn("/remind");
        app.composer.select_all();
        app.on_terminal_event(Event::Key(KeyEvent::new(
            KeyCode::Char('y'),
            KeyModifiers::CONTROL,
        )));
        assert_eq!(app.composer.lines(), ["/remind 秘密の予定"]);
        assert!(app.encrypted_command.confirmed.is_none());
        app.on_terminal_event(key(KeyCode::Enter));
        assert_eq!(app.composer.lines(), ["/remind 秘密の予定"]);
        assert_post_confirm(&mut app);
        // 先頭に空白のある下書きで、`/` から末尾までを貼り付けで置き換えても引き継がない。
        app.replace_composer(super::super::new_composer());
        type_text(&mut app, " /remind");
        app.encrypted_command.confirmed = warn(" /remind");
        app.on_terminal_event(Event::Paste(" 秘密".into()));
        assert!(app.encrypted_command.confirmed.is_none());
        // 通常の本文を送ったあと（入力欄の置き換え）にも引き継がない。
        app.encrypted_command.confirmed = warn("/remind");
        app.replace_composer(super::super::new_composer());
        assert!(app.encrypted_command.confirmed.is_none());
        app.on_terminal_event(Event::Paste("/remind 秘密の予定".into()));
        app.on_terminal_event(key(KeyCode::Enter));
        assert_eq!(app.composer.lines(), ["/remind 秘密の予定"]);
        assert_post_confirm(&mut app);
        // 別のチャンネルへ移っても引き継がない。
        app.encrypted_command.confirmed = warn("/remind");
        app.current = Some("c2".into());
        app.drop_stale_command_choice();
        assert!(app.encrypted_command.confirmed.is_none());
    }

    #[tokio::test]
    async fn the_encrypted_notice_needs_a_command_typed_after_encryption() {
        let server = commands_server().await;
        let (mut app, mut rx) = api_test_app(&server.uri());
        // 平文のときに書き始め、補完が閉じたあとに暗号化された。
        channel(&mut app, "c1", false);
        type_text(&mut app, "/remind メモ");
        if let Ok(Some(AppEvent::AppCommands { generation, result })) =
            tokio::time::timeout(Duration::from_secs(5), rx.recv()).await
        {
            app.on_app_commands(generation, result);
        }
        encrypt(&mut app, "c1");
        // キャレットを名前に戻して補完を開き直し、案内を出しても、確認済みにしない。
        app.on_terminal_event(key(KeyCode::Home));
        app.on_terminal_event(key(KeyCode::Right));
        app.on_terminal_event(key(KeyCode::Right));
        app.sync_command_menu();
        assert_eq!(
            app.command_menu.as_ref().unwrap().listing,
            Listing::Unavailable(ENCRYPTED_COMMANDS)
        );
        render(&mut app);
        assert!(app.encrypted_command.typed.is_none());
        assert!(app.encrypted_command.confirmed.is_none());
        // 暗号化チャンネルで `/` から書き始めたら、補完の案内で確認済みにできる。
        app.replace_composer(super::super::new_composer());
        type_text(&mut app, "/re");
        assert_eq!(app.encrypted_command.typed.as_deref(), Some("c1"));
        render(&mut app);
        assert_eq!(
            app.encrypted_command.confirmed,
            EncryptedCommandWarning::new("c1", "/re")
        );
        // 選択した範囲の削除は 1 文字ずつの削除ではないので、案内し直す。
        type_text(&mut app, "mind 古い引数");
        app.composer.move_cursor(tui_textarea::CursorMove::End);
        app.composer.start_selection();
        app.composer.move_cursor(tui_textarea::CursorMove::WordBack);
        app.on_terminal_event(key(KeyCode::Backspace));
        assert!(app.encrypted_command.confirmed.is_none());
        assert!(app.encrypted_command.typed.is_none());
        // 別のチャンネルへ移ったら、戻っても案内し直す。
        app.replace_composer(super::super::new_composer());
        type_text(&mut app, "/re");
        render(&mut app);
        assert!(app.encrypted_command.confirmed.is_some());
        app.on_terminal_event(key(KeyCode::Esc));
        upsert_rows(
            &mut app,
            ShapeId::Channels,
            &[(
                "c2",
                json!({"id": "c2", "channel_name": "random", "is_private": "f",
                       "encrypted": "f"}),
            )],
        );
        app.open_channel("c2".into());
        assert_eq!(app.encrypted_command, Default::default());
    }

    /// 暗号化チャンネルで書いた、確認済みの下書き（`/remind 秘密`）を用意する。
    fn confirmed_draft(app: &mut App) {
        app.replace_composer(super::super::new_composer());
        type_text(app, "/remind 秘密");
        app.encrypted_command.confirmed = EncryptedCommandWarning::new("c1", "/remind 秘密");
    }

    #[tokio::test]
    async fn the_confirmation_is_dropped_by_every_edit_other_than_typing() {
        let server = MockServer::start().await;
        let (mut app, _rx) = api_test_app(&server.uri());
        channel(&mut app, "c1", true);
        let ctrl = |c| Event::Key(KeyEvent::new(KeyCode::Char(c), KeyModifiers::CONTROL));
        // 1 文字ずつの入力・削除（選択なし）では、コマンドの名前が同じなら保つ。
        confirmed_draft(&mut app);
        type_text(&mut app, "の予定");
        app.on_terminal_event(key(KeyCode::Backspace));
        app.on_terminal_event(key(KeyCode::Left));
        app.on_terminal_event(key(KeyCode::Delete));
        assert!(app.encrypted_command.confirmed.is_some());
        // そのほかの編集では、内容が変わったら消す。
        let edits: Vec<(&str, Vec<Event>)> = vec![
            ("取り消し (Ctrl+U)", vec![ctrl('u')]),
            (
                "Alt+Enter の改行",
                vec![Event::Key(KeyEvent::new(KeyCode::Enter, KeyModifiers::ALT))],
            ),
            (
                "Shift+Enter の改行",
                vec![Event::Key(KeyEvent::new(
                    KeyCode::Enter,
                    KeyModifiers::SHIFT,
                ))],
            ),
            (
                "書式 (Ctrl+T → b)",
                vec![ctrl('t'), key(KeyCode::Char('b'))],
            ),
            ("単語の削除 (Ctrl+W)", vec![ctrl('w')]),
            ("端末の貼り付け", vec![Event::Paste("x".into())]),
        ];
        for (label, events) in edits {
            confirmed_draft(&mut app);
            for event in events {
                app.on_terminal_event(event);
            }
            assert_ne!(
                app.composer.lines(),
                ["/remind 秘密"],
                "{label}: 本文が変わる"
            );
            assert!(app.encrypted_command.confirmed.is_none(), "{label}");
        }
        // 確かめる画面は、`n`・`q`・`Esc` で投稿せずに閉じ、`y` で（読み終えたあと）投稿を選ぶ。
        for cancel in [KeyCode::Char('n'), KeyCode::Char('q'), KeyCode::Esc] {
            app.replace_composer(super::super::new_composer());
            app.on_terminal_event(Event::Paste("/remind 秘密".into()));
            app.on_terminal_event(key(KeyCode::Enter));
            assert!(matches!(app.mode, Mode::ConfirmCommandPost(_)));
            render(&mut app);
            app.on_terminal_event(key(cancel));
            assert_eq!(app.mode, Mode::Insert);
            assert_eq!(app.composer.lines(), ["/remind 秘密"]);
            assert!(app.encrypted_command.confirmed.is_none());
        }
        app.on_terminal_event(key(KeyCode::Enter));
        render(&mut app);
        app.on_terminal_event(key(KeyCode::Char('y')));
        assert_eq!(app.mode, Mode::Insert);
        // 投稿に進み、確認済みは使い切る（次のコマンドでは確かめ直す）。
        assert!(app.encrypted_command.confirmed.is_none());
        tokio::time::sleep(Duration::from_millis(100)).await;
        assert!(requests(&server).await.is_empty(), "App には送らない");
    }

    #[tokio::test]
    async fn a_command_begun_before_encryption_is_held_once_before_posting() {
        let server = commands_server().await;
        let (mut app, mut rx) = api_test_app(&server.uri());
        channel(&mut app, "c1", false);
        type_text(&mut app, "/re");
        let AppEvent::AppCommands { generation, result } = next_event(&mut rx).await else {
            panic!("一覧の結果が届く");
        };
        app.on_app_commands(generation, result);
        app.on_terminal_event(key(KeyCode::Tab));
        type_text(&mut app, "秘密の引数");
        assert!(app.command_choice.is_some());
        assert!(app.command_menu.is_none());
        // 引数を書いているあいだに、チャンネルが暗号化された。選んだ App は捨てる。
        encrypt(&mut app, "c1");
        assert!(app.command_choice.is_none());
        // Enter では投稿せず、本文として投稿してよいか確かめる画面を出す（下書きは残す）。
        app.on_terminal_event(key(KeyCode::Enter));
        assert_eq!(app.composer.lines(), ["/remind 秘密の引数"]);
        assert!(
            matches!(app.mode, Mode::ConfirmCommandPost(_)),
            "{:?}",
            app.mode
        );
        // 狭い端末（20x7）では案内が入りきらない。末尾を出すまでは Enter で投稿せず、続きを出す。
        let mut seen = String::new();
        for _ in 0..20 {
            let mut terminal =
                ratatui::Terminal::new(ratatui::backend::TestBackend::new(20, 7)).unwrap();
            terminal
                .draw(|frame| crate::ui::view::draw(frame, &mut app))
                .unwrap();
            let buffer = terminal.backend().buffer();
            for y in 0..buffer.area.height {
                let mut x = 0;
                while x < buffer.area.width {
                    let symbol = buffer[(x, y)].symbol();
                    seen.push_str(symbol);
                    x += unicode_width::UnicodeWidthStr::width(symbol).max(1) as u16;
                }
            }
            seen = seen.replace([' ', '│'], "");
            let Mode::ConfirmCommandPost(confirm) = &app.mode else {
                break;
            };
            if confirm.read {
                break;
            }
            app.on_terminal_event(key(KeyCode::Enter));
            assert!(
                matches!(app.mode, Mode::ConfirmCommandPost(_)),
                "読むまで投稿しない"
            );
        }
        // 送り先（チャンネルの参加者）と、App には送らないことを、末尾まで読める。
        for expected in [
            "App",
            "送りません",
            "チャンネルの参加者",
            "投稿します",
            "Enter:投稿",
        ] {
            assert!(seen.contains(expected), "{expected}: {seen}");
        }
        // 読み終えてからの Enter で、本文として暗号化して送る（App には送らない）。
        app.on_terminal_event(key(KeyCode::Enter));
        assert_eq!(app.mode, Mode::Insert);
        assert!(app.encrypted_command.confirmed.is_none());
        tokio::time::sleep(Duration::from_millis(100)).await;
        let sent = requests(&server).await;
        assert!(
            sent.iter().all(|(method, _, _)| method == "GET"),
            "{sent:?}"
        );
    }

    #[tokio::test]
    async fn chosen_app_is_dropped_when_the_draft_or_channel_changes() {
        let server = commands_server().await;
        let (mut app, mut rx) = api_test_app(&server.uri());
        channel(&mut app, "c1", false);
        // 名前を書き直したら捨てる（Web の `Composer` と同じ）。
        choose_zoo_bot_remind(&mut app, &mut rx).await;
        type_text(&mut app, "x");
        assert!(app.command_choice.is_some(), "引数を書くあいだは残す");
        for _ in 0..3 {
            app.on_terminal_event(key(KeyCode::Backspace));
        }
        assert_eq!(app.composer.lines(), ["/remin"]);
        assert!(app.command_choice.is_none());
        // 貼り付けで先頭に文字を足しても捨てる。
        app.replace_composer(super::super::new_composer());
        choose_zoo_bot_remind(&mut app, &mut rx).await;
        app.on_terminal_event(key(KeyCode::Home));
        app.on_paste("hey ");
        assert!(app.command_choice.is_none());
        // 別のチャンネルへ移ったら捨てる（入力欄の本文は残る）。
        app.replace_composer(super::super::new_composer());
        choose_zoo_bot_remind(&mut app, &mut rx).await;
        upsert_rows(
            &mut app,
            ShapeId::Channels,
            &[(
                "c2",
                json!({"id": "c2", "channel_name": "random", "is_private": "f",
                       "encrypted": "f"}),
            )],
        );
        app.open_channel("c2".into());
        assert_eq!(app.composer.lines(), ["/remind "]);
        assert!(app.command_choice.is_none());
        // 選んだチャンネルでなければ、App を指定して実行しない。
        app.command_choice = Some(CommandChoice {
            channel_id: "c1".into(),
            command: AppCommand {
                app_id: "a2".into(),
                app_name: "Zoo Bot".into(),
                name: "remind".into(),
            },
        });
        assert!(app.take_command_choice("/remind x").is_none());
    }

    #[tokio::test]
    async fn a_leading_space_keeps_the_chosen_app() {
        let server = commands_server().await;
        let (mut app, mut rx) = api_test_app(&server.uri());
        channel(&mut app, "c1", false);
        choose_zoo_bot_remind(&mut app, &mut rx).await;
        type_text(&mut app, "明日");
        // 先頭に空白を入れても、送るときの解析では同じコマンドなので、選んだ App を外さない。
        app.on_terminal_event(key(KeyCode::Home));
        type_text(&mut app, " ");
        assert_eq!(app.composer.lines(), [" /remind 明日"]);
        assert!(app.command_choice.is_some());
        assert!(app.take_command_choice(" /remind 明日").is_some());
    }

    #[tokio::test]
    async fn ctrl_enter_while_loading_does_not_send() {
        let server = MockServer::start().await;
        Mock::given(method("GET"))
            .and(path("/api/apps/commands"))
            .respond_with(
                ResponseTemplate::new(200)
                    .set_body_json(commands_body())
                    .set_delay(Duration::from_secs(30)),
            )
            .mount(&server)
            .await;
        let (mut app, _rx) = api_test_app(&server.uri());
        channel(&mut app, "c1", false);
        type_text(&mut app, "/rem");
        assert_eq!(app.command_menu.as_ref().unwrap().listing, Listing::Loading);
        app.on_terminal_event(Event::Key(KeyEvent::new(
            KeyCode::Enter,
            KeyModifiers::CONTROL,
        )));
        assert_eq!(app.composer.lines(), ["/rem"]);
        tokio::time::sleep(Duration::from_millis(100)).await;
        assert!(requests(&server).await.iter().all(|(m, _, _)| m == "GET"));
    }

    #[tokio::test]
    async fn chosen_app_not_found_keeps_the_draft_and_the_choice() {
        let server = commands_server().await;
        Mock::given(method("POST"))
            .and(path("/api/apps/a2/invoke"))
            .respond_with(ResponseTemplate::new(404).set_body_json(json!({"error": "x"})))
            .expect(1)
            .mount(&server)
            .await;
        Mock::given(method("POST"))
            .and(path("/api/messages"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({"txid": "1"})))
            .expect(0)
            .mount(&server)
            .await;
        let (mut app, mut rx) = api_test_app(&server.uri());
        channel(&mut app, "c1", false);
        choose_zoo_bot_remind(&mut app, &mut rx).await;
        type_text(&mut app, "明日");
        app.on_terminal_event(key(KeyCode::Enter));
        assert!(app.composer.is_empty());
        assert!(app.command_choice.is_none());
        // App を選んだときの 404 は、普通の投稿にしない。
        let event = next_event(&mut rx).await;
        assert!(
            matches!(&event, AppEvent::RestoreDraft { content, reason: Some(reason), .. }
                if content == "/remind 明日" && reason.contains("選んだ App")),
            "{event:?}"
        );
        // 下書きと一緒に、選んだ App も戻す。
        app.on_app_event(event);
        assert_eq!(app.composer.lines(), ["/remind 明日"]);
        assert_eq!(
            app.command_choice
                .as_ref()
                .map(|choice| choice.command.app_id.as_str()),
            Some("a2")
        );
    }

    #[tokio::test]
    async fn unknown_command_in_a_thread_is_posted_as_a_reply() {
        let server = MockServer::start().await;
        Mock::given(method("POST"))
            .and(path("/api/apps/commands/shrug"))
            .respond_with(ResponseTemplate::new(404).set_body_json(json!({"error": "x"})))
            .expect(1)
            .mount(&server)
            .await;
        Mock::given(method("POST"))
            .and(path("/api/messages"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({"txid": "1"})))
            .expect(1)
            .mount(&server)
            .await;
        let (mut app, mut rx) = api_test_app(&server.uri());
        channel(&mut app, "c1", false);
        app.target = Target::Reply("r1".into());
        app.composer = super::super::composer_with("/shrug やれやれ");
        app.submit();
        let event = next_event(&mut rx).await;
        assert!(
            matches!(&event, AppEvent::CommandNotFound { target: Target::Reply(root), .. } if root == "r1"),
            "{event:?}"
        );
        app.on_app_event(event);
        assert!(matches!(
            next_event(&mut rx).await,
            AppEvent::ThreadsChanged { .. }
        ));
        let posted = server
            .received_requests()
            .await
            .unwrap()
            .into_iter()
            .find(|request| request.url.path() == "/api/messages")
            .unwrap()
            .body_json::<Value>()
            .unwrap();
        assert_eq!(posted["content"], "/shrug やれやれ");
        assert_eq!(posted["parent_id"], "r1");
    }

    #[tokio::test]
    async fn edits_are_not_commands() {
        let server = MockServer::start().await;
        Mock::given(method("PATCH"))
            .and(path("/api/messages/m1"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({"txid": "1"})))
            .expect(1)
            .mount(&server)
            .await;
        let (mut app, mut rx) = api_test_app(&server.uri());
        channel(&mut app, "c1", false);
        app.target = Target::Edit("m1".into());
        // 編集では補完を開かない。
        type_text(&mut app, "/remind 明日");
        assert!(app.command_menu.is_none());
        app.on_terminal_event(key(KeyCode::Enter));
        assert!(matches!(
            next_event(&mut rx).await,
            AppEvent::ThreadsChanged { .. }
        ));
        assert!(requests(&server).await.is_empty());
        let edited = server
            .received_requests()
            .await
            .unwrap()
            .into_iter()
            .find(|request| request.url.path() == "/api/messages/m1")
            .unwrap()
            .body_json::<Value>()
            .unwrap();
        assert_eq!(edited["content"], "/remind 明日");
    }

    #[tokio::test]
    async fn shortcuts_are_not_sent_once_the_channel_is_encrypted() {
        let server = MockServer::start().await;
        Mock::given(method("GET"))
            .and(path("/api/apps"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!([
                {"id": "a2", "name": "Zoo Bot", "status": "installed",
                 "manifest": {"message_shortcuts": ["remind_me"]}}
            ])))
            .mount(&server)
            .await;
        Mock::given(method("POST"))
            .and(path("/api/apps/a2/invoke"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({"event_id": "e"})))
            .expect(0)
            .mount(&server)
            .await;
        let (mut app, mut rx) = api_test_app(&server.uri());
        channel(&mut app, "c1", false);
        app.mode = Mode::Normal;
        app.focus = super::super::Focus::Messages;
        app.selected = Some("m1".into());
        app.on_terminal_event(key(KeyCode::Char('a')));
        let AppEvent::MessageShortcuts { generation, result } = next_event(&mut rx).await else {
            panic!("一覧の結果が届く");
        };
        app.on_message_shortcuts(generation, result);
        // 画面を開いているあいだに、チャンネルが暗号化された。
        upsert_rows(
            &mut app,
            ShapeId::Channels,
            &[(
                "c1",
                json!({"id": "c1", "channel_name": "general", "is_private": "f",
                       "encrypted": "t"}),
            )],
        );
        // 同期の行が届いた時点で、一覧を使えない案内に変える（古い候補を選べたままにしない）。
        let Mode::Shortcuts(picker) = &app.mode else {
            panic!("画面は開いたまま");
        };
        assert_eq!(picker.listing, Listing::Unavailable(ENCRYPTED_SHORTCUTS));
        app.on_terminal_event(key(KeyCode::Enter));
        app.on_terminal_event(key(KeyCode::Enter));
        app.on_terminal_event(key(KeyCode::Esc));
        assert_eq!(app.mode, Mode::Normal);
        tokio::time::sleep(Duration::from_millis(100)).await;
        let sent = requests(&server).await;
        assert!(
            sent.iter().all(|(method, _, _)| method == "GET"),
            "{sent:?}"
        );
    }

    #[tokio::test]
    async fn command_timeout_keeps_the_draft() {
        let server = MockServer::start().await;
        Mock::given(method("POST"))
            .and(path("/api/apps/commands/remind"))
            .respond_with(
                ResponseTemplate::new(200)
                    .set_body_json(json!({"event_id": "e"}))
                    .set_delay(Duration::from_secs(30)),
            )
            .mount(&server)
            .await;
        let (mut app, mut rx) = api_test_app(&server.uri());
        channel(&mut app, "c1", false);
        app.composer = super::super::composer_with("/remind 明日");
        app.submit();
        // 待つあいだに次の本文を書き始めた。
        app.composer = super::super::composer_with("次の本文");
        let event = tokio::time::timeout(Duration::from_secs(25), rx.recv())
            .await
            .expect("期限で終わる")
            .unwrap();
        assert!(matches!(&event, AppEvent::RestoreDraft { .. }), "{event:?}");
        app.on_app_event(event);
        // 下書きは保存し、実行されたかもしれない警告と戻し方を一緒に出す。
        assert_eq!(app.failed_drafts.len(), 1);
        let notice = &app.notice.as_ref().unwrap().0;
        assert!(notice.contains("実行されたかもしれません"), "{notice}");
        assert!(notice.contains("R で入力欄に戻せます"), "{notice}");
    }

    #[tokio::test]
    async fn not_found_commands_are_not_posted_once_the_channel_is_encrypted() {
        let server = MockServer::start().await;
        Mock::given(method("POST"))
            .and(path("/api/apps/commands/shrug"))
            .respond_with(ResponseTemplate::new(404).set_body_json(json!({"error": "x"})))
            .mount(&server)
            .await;
        Mock::given(method("POST"))
            .and(path("/api/messages"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({"txid": "1"})))
            .expect(0)
            .mount(&server)
            .await;
        let (mut app, mut rx) = api_test_app(&server.uri());
        channel(&mut app, "c1", false);
        app.composer = super::super::composer_with("/shrug やれやれ");
        app.submit();
        let event = next_event(&mut rx).await;
        assert!(
            matches!(&event, AppEvent::CommandNotFound { .. }),
            "{event:?}"
        );
        // 応答を待つあいだに、チャンネルが暗号化された。
        upsert_rows(
            &mut app,
            ShapeId::Channels,
            &[(
                "c1",
                json!({"id": "c1", "channel_name": "general", "is_private": "t",
                       "encrypted": "t"}),
            )],
        );
        app.on_app_event(event);
        tokio::time::sleep(Duration::from_millis(100)).await;
        assert_eq!(app.composer.lines(), ["/shrug やれやれ"]);
        assert!(
            app.notice.as_ref().unwrap().0.contains(ENCRYPTED_FALLBACK),
            "{:?}",
            app.notice
        );
        // もう一度送ると、本文として投稿してよいか確かめる画面を出す。
        app.mode = Mode::Insert;
        app.on_terminal_event(key(KeyCode::Enter));
        assert!(
            matches!(app.mode, Mode::ConfirmCommandPost(_)),
            "{:?}",
            app.mode
        );
    }

    #[tokio::test]
    async fn quoting_the_line_closes_the_menu_before_enter() {
        let server = commands_server().await;
        Mock::given(method("POST"))
            .and(path("/api/messages"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({"txid": "1"})))
            .expect(1)
            .mount(&server)
            .await;
        let (mut app, mut rx) = api_test_app(&server.uri());
        channel(&mut app, "c1", false);
        type_text(&mut app, "/rem");
        let AppEvent::AppCommands { generation, result } = next_event(&mut rx).await else {
            panic!("一覧の結果が届く");
        };
        app.on_app_commands(generation, result);
        // Ctrl+T、q で引用にする。
        app.on_terminal_event(Event::Key(KeyEvent::new(
            KeyCode::Char('t'),
            KeyModifiers::CONTROL,
        )));
        app.on_terminal_event(key(KeyCode::Char('q')));
        assert_eq!(app.composer.lines(), ["> /rem"]);
        assert!(app.command_menu.is_none());
        // Enter は古い候補を入れず、引用を投稿する。
        app.on_terminal_event(key(KeyCode::Enter));
        assert!(matches!(
            next_event(&mut rx).await,
            AppEvent::ThreadsChanged { .. }
        ));
    }

    #[tokio::test]
    async fn shift_arrows_select_text_even_with_the_menu_open() {
        let server = commands_server().await;
        let (mut app, mut rx) = api_test_app(&server.uri());
        channel(&mut app, "c1", false);
        app.composer = super::super::composer_with("/r\n2行目");
        app.composer
            .move_cursor(tui_textarea::CursorMove::Jump(0, 2));
        app.sync_command_menu();
        let AppEvent::AppCommands { generation, result } = next_event(&mut rx).await else {
            panic!("一覧の結果が届く");
        };
        app.on_app_commands(generation, result);
        app.on_terminal_event(Event::Key(KeyEvent::new(
            KeyCode::Down,
            KeyModifiers::SHIFT,
        )));
        assert_eq!(app.composer.cursor().0, 1, "キャレットは次の行へ動く");
        assert!(app.composer.selection_range().is_some(), "本文を選択する");
    }

    #[tokio::test]
    async fn enter_while_loading_does_not_post_the_partial_command() {
        let server = MockServer::start().await;
        Mock::given(method("GET"))
            .and(path("/api/apps/commands"))
            .respond_with(
                ResponseTemplate::new(200)
                    .set_body_json(commands_body())
                    .set_delay(Duration::from_secs(30)),
            )
            .mount(&server)
            .await;
        Mock::given(method("POST"))
            .and(path("/api/apps/commands/rem"))
            .respond_with(ResponseTemplate::new(404).set_body_json(json!({"error": "x"})))
            .mount(&server)
            .await;
        let (mut app, mut rx) = api_test_app(&server.uri());
        channel(&mut app, "c1", false);
        type_text(&mut app, "/rem");
        assert_eq!(app.command_menu.as_ref().unwrap().listing, Listing::Loading);
        app.on_terminal_event(key(KeyCode::Enter));
        // 読み込み中は送らず、書きかけを残す。
        assert_eq!(app.composer.lines(), ["/rem"]);
        assert!(app.notice.as_ref().unwrap().0.contains("Esc"));
        // Esc で閉じれば送れる（このチャンネルに無いコマンドなので、普通の投稿になる）。
        app.on_terminal_event(key(KeyCode::Esc));
        app.on_terminal_event(key(KeyCode::Enter));
        assert!(app.composer.is_empty());
        let event = next_event(&mut rx).await;
        assert!(
            matches!(&event, AppEvent::CommandNotFound { .. }),
            "{event:?}"
        );
    }

    #[tokio::test]
    async fn a_dropped_connection_keeps_the_draft_with_a_warning() {
        // 要求を読んだら、応答を返さずに接続を閉じるサーバー（イベントは積まれたかもしれない）。
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        std::thread::spawn(move || {
            use std::io::Read;
            for mut socket in listener.incoming().flatten() {
                let mut buf = [0; 8192];
                let _ = socket.read(&mut buf);
            }
        });
        let (mut app, mut rx) = api_test_app(&base);
        channel(&mut app, "c1", false);
        app.composer = super::super::composer_with("/remind 明日");
        app.submit();
        let event = loop {
            let event = next_event(&mut rx).await;
            if matches!(event, AppEvent::RestoreDraft { .. }) {
                break event;
            }
        };
        let AppEvent::RestoreDraft { reason, .. } = &event else {
            unreachable!()
        };
        let reason = reason.clone().unwrap_or_default();
        assert!(reason.contains("実行されたかもしれません"), "{reason}");
    }

    #[test]
    fn not_sent_is_reported_as_not_executed() {
        let reason = command_failure_reason("remind", &anyhow::Error::new(NotSent::Credentials));
        assert!(reason.contains("まだ実行されていません"), "{reason}");
        assert!(!reason.contains("実行されたかもしれません"), "{reason}");
        let reason = command_failure_reason("remind", &anyhow::Error::new(NotSent::Connect));
        assert!(reason.contains("接続できませんでした"), "{reason}");
        assert!(reason.contains("まだ実行されていません"), "{reason}");
    }

    #[test]
    fn a_leading_bom_keeps_the_chosen_app() {
        let mut choice = CommandChoice {
            channel_id: "c1".into(),
            command: AppCommand {
                app_id: "a2".into(),
                app_name: "Zoo Bot".into(),
                name: "remind".into(),
            },
        };
        assert!(choice.matches(trim_like_web("\u{feff}/remind 明日")));
        choice.command.name = "x".into();
        assert!(!choice.matches(trim_like_web("\u{feff}/remind 明日")));
    }

    #[tokio::test]
    async fn a_pasted_bom_still_runs_the_command() {
        let server = MockServer::start().await;
        Mock::given(method("POST"))
            .and(path("/api/apps/commands/remind"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({"event_id": "e"})))
            .expect(1)
            .mount(&server)
            .await;
        let (mut app, mut rx) = api_test_app(&server.uri());
        channel(&mut app, "c1", false);
        app.on_paste("\u{feff}/remind 明日");
        app.on_terminal_event(key(KeyCode::Enter));
        let AppEvent::Notice(notice) = next_event(&mut rx).await else {
            panic!("実行の通知が届く");
        };
        assert_eq!(notice, "/remind を実行しました");
        let sent = requests(&server).await;
        assert_eq!(sent.last().unwrap().2["text"], "明日");
    }

    #[tokio::test]
    async fn completion_can_be_undone_in_one_step() {
        let server = commands_server().await;
        let (mut app, mut rx) = api_test_app(&server.uri());
        channel(&mut app, "c1", false);
        choose_zoo_bot_remind(&mut app, &mut rx).await;
        app.on_terminal_event(Event::Key(KeyEvent::new(
            KeyCode::Char('u'),
            KeyModifiers::CONTROL,
        )));
        assert_eq!(app.composer.lines(), ["/r"]);
        assert_eq!(app.composer.cursor(), (0, 2));
        assert!(app.command_choice.is_none());
        // やり直すと、選んだ App も戻り、その App で実行する。
        app.on_terminal_event(Event::Key(KeyEvent::new(
            KeyCode::Char('r'),
            KeyModifiers::CONTROL,
        )));
        assert_eq!(app.composer.lines(), ["/remind "]);
        assert_eq!(
            app.command_choice
                .as_ref()
                .map(|choice| choice.command.app_id.as_str()),
            Some("a2")
        );
        type_text(&mut app, "x");
        assert_eq!(
            app.take_command_choice("/remind x")
                .map(|choice| choice.command.app_id),
            Some("a2".into())
        );
        // 入力欄の取り消し履歴は続いている。
        app.on_terminal_event(Event::Key(KeyEvent::new(
            KeyCode::Char('u'),
            KeyModifiers::CONTROL,
        )));
        assert_eq!(app.composer.lines(), ["/remind "]);
    }

    #[tokio::test]
    async fn closing_the_menu_or_picker_aborts_the_listing() {
        let server = MockServer::start().await;
        for route in ["/api/apps/commands", "/api/apps"] {
            Mock::given(method("GET"))
                .and(path(route))
                .respond_with(
                    ResponseTemplate::new(200)
                        .set_body_json(json!([]))
                        .set_delay(Duration::from_secs(30)),
                )
                .mount(&server)
                .await;
        }
        let (mut app, _rx) = api_test_app(&server.uri());
        channel(&mut app, "c1", false);
        type_text(&mut app, "/");
        let listing = app.app_listing.as_ref().unwrap().abort_handle();
        // 1 回目の Esc で補完を閉じたら、入力モードのまま取得を中断する。
        app.on_terminal_event(key(KeyCode::Esc));
        assert_eq!(app.mode, Mode::Insert);
        assert!(app.command_menu.as_ref().unwrap().dismissed);
        assert!(app.app_listing.is_none());
        tokio::time::sleep(Duration::from_millis(50)).await;
        assert!(listing.is_finished());
        // 入力モードを抜けても、開き直さない。
        app.on_terminal_event(key(KeyCode::Esc));
        assert!(app.command_menu.is_none());
        assert!(app.app_listing.is_none());
        // ショートカットの画面も、閉じたら中断する。
        app.focus = super::super::Focus::Messages;
        app.selected = Some("m1".into());
        app.on_terminal_event(key(KeyCode::Char('a')));
        let listing = app.app_listing.as_ref().unwrap().abort_handle();
        app.on_terminal_event(key(KeyCode::Esc));
        assert!(app.app_listing.is_none());
        tokio::time::sleep(Duration::from_millis(50)).await;
        assert!(listing.is_finished());
    }
}
