# デスクトップ版（Tauri）の設計

Linux・macOS・Windows 向けのデスクトップ版を Tauri v2 で作る。PR の CI（`ci-desktop-tauri.yaml`）は、Linux に加えて macOS（macos-15）と Windows（windows-latest）でもビルドを確かめる。画面は 2 案を作って比べる検証の段階にある。

利用者向けの説明（インストール、ログイン、更新、困ったとき）は [desktop-tauri/README.md](../desktop-tauri/README.md) にある。

- (a) Leptos（CSR）で書いた画面を同梱する
- (b) `https://zli.chat` の React をリモートで読み込む

| 項目 | 値 |
|---|---|
| ディレクトリ | `desktop-tauri/`（Rust 側は `desktop-tauri/src-tauri`、Leptos は `desktop-tauri/ui`） |
| crate 名 | `zoo2-desktop-tauri` |
| 更新タグ | `desktop-tauri-v*` |
| 設定ディレクトリ | `config_dir_for("zoo2-desktop-tauri")`（TUI の `zoo2-tui` とは別） |
| OIDC の client_id | `MwrfTPwsaaelMmxBdQGjWYuywWrsMHMe`（AuthZ の「Zoo for Desktop」。AuthZ が発行した ID。public client で、認可コード（ループバックのリダイレクト URI）・デバイスコード・refresh_token を許可し、resource `https://zli.chat/api` を紐付けてある） |

## crate の層

Cargo workspace にはまとめず、path 依存でつなぐ。

```
client-types/   zoo2-client-types   型と純粋関数。wasm32 でもビルドできる（通信・ファイル・時計に触れない）
                  rows    Shape の行の型（Channel、User、Message、Notification など）
                  shape   Row、Batch、Change、ShapeId、Replica
                  store   行を保持して画面に出す形を作る
                  mfm     MFM のパーサー
                  notify  OS の通知を出すかの判定
                  api     REST の応答のうち両側で使うもの（Me）
                  ipc     Tauri のコマンド・イベントの名前と型
client-core/    zoo2-client-core    ネイティブ専用。通信（ShapeStream、ApiClient）、認証（認可コード + PKCE、デバイスコード、TokenManager）、設定、更新の確認
                                    types のモジュールを同じパスで再公開しているので、TUI の import は変わらない
desktop-tauri/src-tauri             Tauri のコマンドとイベントの層
desktop-tauri/ui                    (a) Leptos の画面（wasm32）。client-types だけに依存する
```

## 同期の境界

Electric の Shape を購読する側は、(a) と (b) で異なる。**どちらの案でも、同じ Shape を Rust 側と WebView 側の両方で購読しない。**

| | (a) Leptos | (b) React |
|---|---|---|
| Shape の購読 | Rust 側（`client-core::electric::spawn`） | WebView 側（既存の TanStack DB / Electric） |
| 行の保持 | Rust 側が `Replica`（生の行）と `Store` を持つ。WebView 側も `Store` の写しを持つ | WebView 側だけ |
| 書き込み（REST） | `zoo_send_message` で Rust 側が呼ぶ | WebView 側が直接呼ぶ |
| アクセストークン | Rust 側だけが持つ | `zoo_access_token` で WebView に渡す |
| 通知の Shape | Rust 側が購読する | React が購読している（通知の画面で使う）。React は変化を `zoo_notifications_observed` で Rust 側に渡す |
| 通話の招待の Shape | Rust 側が購読する（着信のトースト用） | Rust 側が購読する（着信のトースト用。画面の表示用には、WebView 側も別に購読する）。詳しくは [音声通話と呼び出し](calls.md) |
| 通知の判定と表示 | Rust 側（`client_types::notify`、Unix は `notify-rust`、Windows は WinRT `ToastNotificationManager`） | 同じ |
| ログイン画面 | Leptos | Leptos の同じ画面（下記） |

### (a) Leptos

```
Rust 側                                                  WebView 側 (Leptos)
TokenManager ─ Credentials ─┐
                            ├ spawn(Channels / Users / ChannelUsers / Notifications)  常に購読
                            └ spawn(Messages(開いているチャンネル))                    zoo_open_channel で切り替え
ShapeEvent ─▶ 1 本のループ
   1. Notifications なら notify::notifications_to_show(&store, &batch, &ctx)  ← 適用より前に判定する
   2. replica.apply / store.apply
   3. emit("zoo://shape", ShapeBatch)  ───────────────────────────────▶  store.apply（写し）
                                                                          起動・再読み込みの直後:
                                       ◀──────────────── invoke("zoo_session") → invoke("zoo_resync")
   replica.snapshot() を reset 付きで emit  ──────────────────────────▶  store を作り直す
```

- イベントは 1 本のループから順に送るので、WebView 側に届く順番は Shape に届いた順と同じになる。
- `zoo_resync` で送る各バッチは `reset: true` なので、何度受け取っても WebView 側の状態は同じになる。読み込み直しで行が抜けたり二重になったりしない。
- チャンネルを切り替えると、WebView 側は前のチャンネルの行を `Store::forget` で捨ててから `zoo_open_channel` を呼ぶ。Rust 側は前のチャンネルの購読タスクを止め、`Replica::forget` する。
- 本文のチャンネル・メッセージのリンクの埋め込み（[mfm.md](mfm.md) の「チャンネル・メッセージのリンクの表示」）では、開いているチャンネル以外のリンク先を Rust 側が取る。WebView 側は画面の近くのリンク先を `zoo_watch_links` で伝え、Rust 側は `client-core` の `electric::LinkedCache` でチャンネルごとの購読を持って、分かったことを `zoo://linked` で返す（[request-design.md](request-design.md) の「メッセージリンクの埋め込み」）。どちらも (a) の同梱の画面だけが使う。
- 書き込みの結果は Shape で届くので、検証の段階では楽観的な表示はしない。`SendResult::txid` は、後で楽観的な表示を入れるときに使う。

### (b) React（リモート）

- 起動したとき、有効なトークンがなければ、同梱の Leptos のログイン画面（(a) と同じもの）を表示する。`Ready` になったら、ウィンドウを `https://zli.chat` に移す。
- React からログアウトしたら、Rust 側がトークンを消し、ウィンドウを同梱のログイン画面に戻す。
- React 側に足す差し替え口は次のとおり。
  - `frontend/src/components/auth/AuthGate.tsx`：Tauri の中では OIDC を通さず、`setTokenProvider` に `zoo_access_token` を渡す（`frontend/src/lib/desktop.ts`）。`expires_at` の 60 秒前まではキャッシュする。401 とログアウトでは `zoo_logout` を呼ぶ。
  - 通知のコレクション：初回の読み込みが終わった時点で、全行を `reset: true, up_to_date: true` のバッチで `zoo_notifications_observed` に渡す。それ以降は、変化ごとに `reset: false` のバッチで渡す。Rust 側はこれを (a) の通知の Shape と同じ流れで扱う。
  - 表示中のチャンネルとフォーカスを `zoo_set_focus` で、`zoo://open` を受けたらその画面へ移る。
- Tauri の中で動いているかは `window.__TAURI_INTERNALS__` の有無で見分ける。さらに `zoo_session` の `protocol` が `PROTOCOL_VERSION` と一致する場合だけ IPC を使う。Web は Tauri 版と別にデプロイされるので、一致しないことがある。一致しないときと `zoo_session` が失敗したときは、OIDC のログインへは進まず（Tauri の中では AuthZ への移動を `on_navigation` が止めて既定のブラウザーで開くため、ログインを完了できない）、アプリの更新を案内する画面と再読み込みのボタンを出す。
- capabilities：コマンドは `build.rs` の `AppManifest::commands` で 1 つずつ宣言する。宣言すると `allow-<名前>` の許可が作られ、capabilities でウィンドウごとに許せる。app の manifest があると、Tauri（2.12）は宣言のないコマンドを ACL がないものとして、ハンドラーに渡す前に拒否する。
  - `main-remote`：リモートの URL（`remote.urls`）は `Config.api_base_url` のオリジンだけにする。stg と `http://localhost:5173` は debug ビルドのときだけ足す。呼べるコマンドは `zoo_session`、`zoo_start_login`、`zoo_cancel_login`、`zoo_logout`、`zoo_set_focus`、`zoo_set_badge`、`zoo_access_token`、`zoo_notifications_observed`、`zoo_take_call_accept`、`zoo_reauthenticate`、`zoo_download_settings`、`zoo_set_download_settings`、`zoo_pick_download_directory`、`zoo_download_begin`、`zoo_download_write`、`zoo_download_finish`、`zoo_download_cancel` と、`zoo://session`、`zoo://open`、`zoo://call-accept` を受け取るための `core:event:allow-listen`、`core:event:allow-unlisten` に限る。
  - コマンドの中でも、呼び出し元のウィンドウの `UiMode` と URL のオリジンを確かめ、合わなければ `ErrorCode::WrongMode` を返す。
  - 許可したオリジン以外への移動は `on_navigation` で止め、既定のブラウザーで開く。
- E2EE の再認証：Web の `startReauth` は、Tauri の中では別のウィンドウを開かず、`zoo_reauthenticate` を呼ぶ。Rust 側は `client-core` の `auth/reauth.rs` で、既定のブラウザーで `max_age=0` の認可リクエストを開き、ループバックのリダイレクト（`http://127.0.0.1:<空いているポート>/callback`）で受け取った ID トークンを返す。wry は新しいウィンドウのハンドラーが許したもの（通話の画面を出す `about:blank` だけ。下の「通話の画面のウィンドウ」）のほかはウィンドウを作らず、アプリの WebView ではパスキー（AuthZ が再認証として認める唯一のログイン）も使えないため（`docs/e2ee.md` のクロス署名の API の【決定】）。受け取ったらメインのウィンドウを前に出す。新しく始めたら、待っている前の再認証は取り消す（`ErrorCode::Cancelled`）。時間切れは `ErrorCode::Timeout`、AuthZ の拒否と ID トークンの不一致は `ErrorCode::Rejected` で返し、Web は `ReauthError` に変える。
- 通話の画面のウィンドウ：`window.open` と `target="_blank"` は、`on_new_window` で既定のブラウザーへ回して、新しいウィンドウを作らない。例外は、(b) の Web の画面が通話の画面を出すために開く `about:blank` で、`create_call_window` が、開いた画面と同じ WebView の環境（`window_features`）で、常に手前の別のウィンドウ（ラベル `call-window`）を作る。Web はこのウィンドウの文書へ React のポータルで描き、通話の接続はメインの画面に置いたまま（docs/calls.md「通話の画面」）。このウィンドウは `about:blank` からほかへ移らず、新しいウィンドウも開けず、capability もない。権限の要求は、メインの画面が (b) のときの画面共有（WebKitGTK の `DisplayCapture`）だけを許す。メインの画面が同梱の画面のときは作らない。
- Tauri の中では Web Push を使わない（`supportsPush()` が false を返す）。使うと、Rust 側の通知と二重に出る。Service Worker はオフライン保存に使うので止めない。
- (a) の同梱の画面からは、`zoo_access_token` と `zoo_notifications_observed` を呼べなくする。トークンを WebView に出さないため。

## 通知

判定は `client_types::notify::notifications_to_show` で、テストのある純粋関数にしてある。条件は次のとおり。

- 初回の同期が終わってから届いた未読だけを出す。初回の同期と `reset` のバッチは出さない（起動や再接続のたびに過去の通知が大量に出ないようにする）。
- 自分が起こしたもの、ウィンドウが前面にあって表示中のチャンネルのものは出さない。
- DND（`GET /api/users/me/profile` の `dnd_until` が今より後）の間は出さない。止めた分を後でまとめて出すこともしない。backend の Web Push（`backend/src/push.rs`）と同じ扱い。`dnd_until` は起動時と 5 分ごとに取り直す。
- 届くのは、アプリが動いている間（トレイに常駐している間を含む）だけ。アプリを終了している間の通知（APNs や UnifiedPush）は範囲外とする。
- 表示は Linux・macOS では `notify-rust`、Windows では WinRT の `ToastNotificationManager`（`toast.rs`）で行う。`tauri-plugin-notification` はデスクトップでクリックを受け取れないため使わない。Windows では起動時に HKCU 配下へ AUMID（`chat.zli.desktop`）と通知用アイコンを登録し、通常通知のクリックと通話着信のボタン操作（「応答」「拒否」）を受け取る。
- Linux では通知に action を付け、専用のスレッドで `wait_for_action` を待つ。クリックされたら、ウィンドウを前に出して `zoo://open` を送る。
- macOS では通知を出すだけで、クリックには対応しない（後続の項目）。
- **未読バッジ**: React が `useUnifiedNotifications().unreadCount`（チャンネルと ActivityPub の未読から重複を引いた数）を `zoo_set_badge` で渡し、Rust 側が `set_badge_count` で Dock やランチャーのアイコンに出す。`0` 以下で消す。Rust 側のストアには ActivityPub の分がないので、数は React から受け取る。コマンドは同期にし、IPC の到着順は保証されないので、WebView 側が前の呼び出しの完了を待ってから次を送る（待つ間の値は最後の 1 つだけ送る）。ログアウトや期限切れ（`follow_session`）では Rust 側でも消す。macOS の Dock では表示される。Linux では、libunity が入っていて `com.canonical.Unity.LauncherEntry` を実装するドックが動いているときだけ出る（素の GNOME では出ない）。デスクトップファイル名が `zoo2.desktop`（`productName`）と一致することも要る。Windows は `set_badge_count` 非対応のため出ない。古い版のアプリにはこのコマンドがないので、Web 側は呼べなくても何もしない（`PROTOCOL_VERSION` は上げない）。PWA では、同じ未読数を `navigator.setAppBadge` で出す（`AppBadgeBridge`）。アプリを閉じている間の更新はしない（サーバーの push に未読数がないため）。

## 添付の保存

デスクトップ版では、WebView（wry / WebView2 / WKWebView / WebKitGTK）の既定のダウンロードを使わない。既定では保存先を WebView が決めてしまい、保存ダイアログが出ず、進捗と中止も取れない。さらに E2EE の添付は復号した `Blob` を保存するので、署名付き URL のダウンロードとは経路が違う。代わりに、React が本文を読みながら Rust 側のコマンドへ渡し、Rust 側が保存先の決定・書き込み・置き換え・中止を受け持つ。

- `zoo_download_settings` / `zoo_set_download_settings`：保存先の設定。`{ ask_every_time, directory }` を `config_dir_for("zoo2-desktop-tauri")/downloads.json` に保存する（通知の `notifications.json` と同じく、同じディレクトリの一時ファイルから `rename` する）。既定は `ask_every_time: true`（保存のたびに OS の「名前を付けて保存」を出す）。`zoo_set_download_settings` が受け取るのは `{ ask_every_time, reset_directory }` だけで、保存先のパスは受け取らない。`directory` は画面に出すためだけに返す。`reset_directory: true` で選んだフォルダーを消す。確認なしの保存にはフォルダーが必須なので、消すときは同時に `ask_every_time: true` に戻す。フォルダーが無いまま確認をオフにする更新は拒否する。`downloads.json` は手で書き換えられるため、読み込み時には `directory` が絶対パスかを確かめ、満たさなければ既定（都度確認する）に戻す。OS のダイアログで UTF-8 で表せない名前のフォルダーを選んだときは、別のパスへ置き換えて保存せず、エラーにして以前の設定を残す。実在するかは起動をディスクの応答で待たせないよう保存のたびに確かめ、無ければ保存ダイアログに戻す。`ask_every_time` をオフにするときは、Rust 側が OS の確認ダイアログを出す。リモートの画面が、利用者の操作なく確認なしの保存を有効にできないようにするため。承認されなければオンのままにする。確認なしで保存するのは、画像・音声・動画・PDF・テキスト・マクロを含められない Office 文書（`.docx`、`.xlsx`、`.pptx`）・圧縮ファイルだけ（許可リストの `AUTO_SAVE_EXTENSIONS`）。それ以外（`.exe`、`.py`、`.docm`、`.dll`、スクリプトを持てる `.svg`、HTML を描画する `.epub`、VBA を持てる旧形式の `.doc` / `.xls` / `.ppt`、Basic や Python のマクロを埋め込める OpenDocument の `.odt` / `.ods` / `.odp`、拡張子の無い名前など）は保存ダイアログに戻す。確認ダイアログを待つ間に保存先が変わっても、待つ前の値は書き戻さず、その時点の設定へ今回の変更だけを適用する。
- `zoo_pick_download_directory`：OS のフォルダーの選択ダイアログ。選ばれたパスは Rust 側で絶対パスか、フォルダーとして使えるかを確かめてから `downloads.json` に保存し、新しい設定を返す。キャンセルは `null`。リモートの画面から任意の場所を保存先にできないよう、パスを受け取るコマンドは置かない。
- `zoo_download_begin`：`{ file_name, size? }` を受け取り、保存ダイアログ（`ask_every_time` がオンのとき）または設定のフォルダーから保存先を決める。`{ status: "started", id, path, prompted }` か `{ status: "cancelled" }` を返す。`prompted` はこの保存で OS の保存ダイアログを出したかを示す。`file_name` は Rust 側で sanitize する（パスの区切り、Windows が使えない文字、`CON` や `COM¹` などの予約名、双方向の制御文字、長すぎる名前）。`%` も `_` に置き換える（Windows の保存ダイアログが `%APPDATA%` のような名前を環境変数として展開し、別の場所へ保存しようとすることがあるため）。長い名前は、macOS / Linux の 255 バイトの上限と Windows の上限に収まるよう、拡張子を残して UTF-8 のバイト数で切る（重複時の ` (9999)` の分も引く）。拡張子が長すぎて残せないときは、切り詰めた位置や語幹に `.exe` のような別の拡張子が残らないよう、拡張子ごと落としてから切り、語幹のドットも `_` にする。語幹が空になる名前（`.pdf`）には `attachment` を足す。決まったフォルダーへ保存するときは、既にある名前を避けて `name (1).pdf` のようにする。設定したフォルダーが消えている（外付けドライブや同期フォルダーが外れた）ときは作り直さず、保存ダイアログに戻す。同時に書き込めるのは 3 件までで、枠は保存ダイアログを出す前に取る（4 件目にダイアログを出してから断らない）。上限に達しているときは `too_many_downloads` のエラーで断り、画面はほかの保存が終わってから再試行するよう伝える。上書きの承認が無い保存では、`.part` を作ったあとに、試し用の名前で保存先を確かめる。Windows では DELETE 権限付きで作成したハンドルに目印を書き、そのハンドルから改名と削除まで行う。ハンドルから改名できないときは、パスを使うハードリンクに逃がさず、本文を読み始める前に `unsupported_destination` で断る。macOS / Linux では「既にあれば失敗する移動」かハードリンクが使えるかを確かめ、どちらも使えなければ同じく `unsupported_destination` で断る（転送をやり直させない）。
- `zoo_download_write`：octet-stream の本文を、`x-zoo-download-id` ヘッダーの ID に追記する。`x-zoo-download-offset` がある場合は、その位置への書き込みだけを受け付け、同じ位置・同じ長さの再送は no-op、位置不一致はエラーにする。React は 256 KiB ずつ送る。CSP が `ipc:` と `http://ipc.localhost` を許可していない画面では、Tauri が IPC を `postMessage` に切り替え、本文は 0〜255 の整数の JSON 配列（`InvokeBody::Json`）で届く。そのため `Raw` と整数の配列の両方を受け付け、範囲外の値は拒否する。1 件あたりの上限は、`size` に 1 MiB の余裕を足した値と 50 MiB の大きい方（`size` が無ければ 50 MiB、最大 512 MiB）。書き込みは `spawn_blocking` で行い、`pending` のロックを持ったまま同期 I/O をしない。書き込み失敗時はその ID を失敗として覚え、追加の書き込みと確定を拒否する。
- `zoo_download_finish`：書き終えたら `.part` を本来の名前に移す。既存のファイルを黙って置き換えない。保存ダイアログで選んだ場合も、OS ダイアログの上書き承認を終了後の存在確認から推測しないため、確定は上書きしない移動を行う。`begin` の後に同じ名前のファイルができていれば番号を足した名前へ移す。最初の候補は利用者が選んだ名前のままで、衝突したときだけ、番号（最大 `(9999)`）と拡張子の分を残して語幹を切り、ファイルシステムの上限を超えないようにする。上書きしない移動は、保存先が既にあると失敗する OS の移動（Linux の `renameat2(RENAME_NOREPLACE)`、macOS の `renamex_np(RENAME_EXCL)`）で行う。Windows では `.part` を `CreateFileW` で DELETE 権限付きで開き、`SetFileInformationByHandle(FileRenameInfo)` の `ReplaceIfExists=false` でそのハンドルのまま改名する。パスを再解決しないため、確認したハンドルと別のファイルを確定しない。使えないファイルシステムでは、同じフォルダー内のハードリンクで最終名を原子的に確保してから `.part` を消す。ハードリンクも使えない保存先では、既存のファイルを上書きせずに移す方法がないため、保存を失敗させる。この判定は、既存のファイルを上書きしない保存では `begin` でも同じ順序で先に行い、確定できない保存先では本文を転送しない。確定前には `.part` のハンドル/メタデータとパスの同一性を確認し、Windows では `GetFileInformationByHandleEx(FileIdInfo)` の volume serial + 128-bit file ID を比較する。`FileIdInfo` が使えない FAT32 / exFAT / SMB 共有などでは `GetFileInformationByHandle` の volume serial + 64-bit file ID にフォールバックし、どちらも取得できなければ拒否する。ID 取得の確認は上書きの承認の有無にかかわらず `begin` で行い、取れない保存先では本文を転送する前に `unsupported_destination` を返す。確定後は、安定 ID なら移動前後で同じ ID であることに加え、移動に使ったハンドルが保存先と同じファイルを指すことを確認する。`FileIdInfo` が使えないファイルシステムでは、フォールバック ID が移動で変わることと、作成日時が Windows のファイルトンネリングで復元されることがあるため、移動前の ID は比較しない。代わりに、保存先を一度だけ開いてそこから取得した ID とサイズ、移動ハンドルの ID を照合する。サイズだけの一致では成功にしない。確認に失敗したら保存先の名前を削除せず、エラーに残っている場合の削除を案内する。差し替えられていた場合に他人のファイルを消さないためである。保存先が上書きしない移動に対応していないときは `unsupported_destination` を返す。Windows では保存したファイルに Mark of the Web（`ZoneId=3`）を付けることを試み、付与できない場合でも保存は成功として扱う。macOS の `com.apple.quarantine` は未対応。確定時に実際に保存された名前を返し、React は成功のトーストでその名前を示す（OS ダイアログで上書きを承認したときも、同名のファイルが後から作られていれば番号付きの名前になるため）。
- `zoo_download_cancel`：途中までの `.part` を消す。中止と失敗のどちらでも呼ぶ。

書き込みは宛先と同じディレクトリの `.zoo-{16 桁の ID}.part` に対して行い、最後に本来の名前に移す。書きかけのファイルを本来の名前で残さないため。`.part` の名前は最終名を含めないので、保存ダイアログで長い名前を選んでもファイルシステムの上限に当たらない。Unix では `.part` を所有者のみ読み書きできる権限（`0600`）で作成し、確定後の保存ファイルもその権限で残る。これは共有フォルダーや他ユーザーから読まれにくくするための意図的な挙動で、ブラウザー保存の umask 依存とは異なる。アプリを終了したときは `RunEvent::Exit` で `Downloads::shutdown` を呼び、上限時間（1 秒）まで待って書き込み中のものを中止して `.part` を消す（`cancel`・`cancel_all` で始まった削除と、`finish` が確定のために取り出した分の後始末も同じ期限まで待つ）。`tauri::App::run` は終了時に `std::process::exit` するため、managed state の `Drop` は呼ばれない。待ちきれなかったものは記録に残る。画面の読み込み直し（`on_page_load`）、ログアウト・期限切れ（`follow_session`）でも書き込み中のものを中止して `.part` を消す。クラッシュや強制終了で残った `.zoo-{16 桁の ID}.part` は、`download_parts.json` に記録しておき、次の起動で消す。記録の読み出しだけを起動時に行い、削除は裏のスレッドで行うので、保存先が届かないネットワークフォルダーでも起動が止まらない。保存ダイアログで選ばれたフォルダーの `.part` も、この記録で消せる。記録は Unix の UTF-8 でないバイトや Windows の対になっていない UTF-16 を失わずに保存し、パスと一緒に親フォルダーのボリュームと inode（Windows はファイル ID）も覚える。以前の版が書いたパスだけの文字列の記録も読み込めるが、親 ID が無いため、親フォルダーが存在する場合だけ以前どおり名前を指定して消す。親 ID の照合は、ファイルが無くて削除が `NotFound` になったときだけ行う（ランタイムの `Journal::remove_part` と同じ判定）。ファイルがその場所に実在するなら、OS の再起動やドライブの再マウントで `st_dev` が変わっていても消して記録も外すので、再起動をまたいでも回収できる。`NotFound` のときは記録した親に届いた場合だけ「消えた」とみなし、届かなければ外付けドライブが戻るまで記録を残す。`.part` の名前に 16 桁の ID が入るため第三者のファイルと同名になることはほぼ無く、`.probe` は削除前に目印を確かめるので、事前照合はしない。`.probe` は 0 バイトのものと目印の途中まで書かれた自分のファイルも回収対象にし、開く・読むときの失敗は `Interrupted` や資源不足のような一時的なものだけを次の起動へ持ち越し、それ以外は記録から外す。検査名を `rename` で移す前には `.probe-moved` として記録する。既存の記録が無い（`NotFound`）ときだけ空の記録として始める。読み取りや JSON の解析に失敗したときは、古い `.part` を消せなくなることを避けるため空の記録で上書きしない。壊れた JSON は `download_parts.json.corrupt-*` に退避して新しい記録から再開し、読み取れなかった記録は次の保存開始や起動時の掃除で読み直して回復を試みる。回復できるまで `record` はエラーを返して保存を始めない。`.part` を作ってから `pending` に登録するまでの間も終了の待機対象にしてあり、保存ダイアログを待っている間は待たない。

React 側（`frontend/src/lib/desktopDownloads.ts`）は、署名付き URL を `fetch` で読みながら書き込む。最初の応答までに失敗したら URL を取り直して 1 回だけやり直す（`lib/api/attachments.ts` と同じ）。本体の読み取りに失敗した再試行は、`begin()` が OS の保存ダイアログを出していない場合（`prompted: false`）に限る。ダイアログで保存先を選んだ保存は再試行で選び直しを求めず、読み取り失敗として返す。`zoo_download_begin` には添付の大きさも渡し、Rust 側の 1 件の上限をサーバーの添付の上限に連動させる。進捗は添付の ID ごとのモジュールのストアに置き、仮想スクロールで行が外れても保存を続ける。円状のボタン（`DownloadProgressButton`）は、書き込み中は `strokeDasharray` / `strokeDashoffset` で進み具合を出し、100% で円を閉じる。進み具合はボタンの `aria-label` にも入れる。ボタンの外には、初期表示から空の `role="status"`（`aria-live="polite"`）を置き、保存中への遷移と進捗を 10% 刻みで読み上げる（フォーカスが別の添付に移っても伝わるようにするため）。円を押すと中止し、ホバー時とキーボードで選んだときは中心に停止の四角を出す。署名付き URL の取得を待っている間も中止できるように、共有の URL 取得自体は取り消さず、この保存の待機だけを `AbortSignal` で終える（E2EE の取得も同じ）。E2EE 添付の復号中に中止した場合は、保存側の待機だけを即座に終わらせる。復号は継続してキャッシュに保存し、次のプレビューや再試行で使える。名前への移動が始まったら中止できないので、ボタンを無効にして「保存しています…」と伝える。保存が終わったら、実際に保存された名前を成功のトーストで出す。保存先が上書きせずに保存する操作に対応していないとき（`unsupported_destination`）は、転送を始めたかどうかによらず「この保存先には保存できません。別のフォルダーを選ぶか、設定の「ダウンロード」で保存先を変えてください」と伝える。確認なしの保存では保存ダイアログが出ないため、設定を変える道も示す。同時保存の上限（`too_many_downloads`）は、ほかの保存が終わってから再試行するよう伝える。E2EE の添付は復号した `Blob` を同じ書き込み先へ流し、取得・復号を全体の 8 割、書き込みを残り 2 割として出す。E2EE では暗号文のチャンク、連結した暗号文、復号後の `Blob` が同時にメモリに載る（50 MiB の添付で最大 100 MiB 超）。これは既存の復号の経路と同じで、今回の変更では増やしていない。

プレビュー（`media-preview.tsx` と `document-preview.tsx`）の保存も同じ経路を使う。`footer` を持たない `MediaPreview` と、文書プレビューに含まれるファイルは `PreviewDownloadButton` を出し、表示に使った署名付き URL か `blob:` URL の本文をそのまま `zoo_download_write` へ渡す。保存の ID は、呼び出し側が安定した `saveId` を渡せる場合はそれを使う（例: `HomePostContent` の添付画像）。`saveId` が未指定なら `MediaPreview` のマウント時に `name` と初期 `src` から一度だけ決め、カードと拡大表示の間で進捗と中止を共有する。`src` が未確定の同名プレビュー同士が衝突しないよう、`src` 未指定時はランダムIDを使う。`src` 未指定で作られたランダムIDは、プレビューを作り直すと変わるため、後から `src` が入る保存状態の再マウント復帰は起きない。署名付き URL の更新など、同じマウント中に `src` が変わる場合は ID を変えず、同じ保存状態に追従させる。保存ボタンを押したら、OS の保存ダイアログを出す前に本文の応答を開き、`Content-Length` が分かれば `zoo_download_begin` の `size` に渡す。この確認の待機中も円を中止に切り替え、押したときは `fetch` を即座にやめて外部リンクへの切替やエラーのトーストを出さない。確認が終わった後の転送でも、次のチャンクを待っている間に中止されたら待機を終えて `.part` を消す。確認で開いた応答は本文を読まずに捨て、保存先が決まってから本文を開き直す。ダイアログを開いている間に大きな本文の受信が止まったり、サーバー側でタイムアウトしたりするのを避けるためで、外部 URL の取得は確認と転送の 2 回になる。現状、`footer` なしで署名付き URL を渡す呼び出し先はない。`PreviewDownloadButton` の `resolveUrl` は将来そのようなプレビューで使うために残してあり、保存時に `refresh: true` で URL を取り直せる。`blob:` URL やワンタイム URL のように再取得できない URL では、保存先を選んでいる間に失効すると開き直しが失敗する。失効した `blob:` URL は差し替えるリンクもないため、外部リンクへ切り替えず通常の保存失敗として通知する。`Content-Encoding` が `identity` 以外の応答では、圧縮後の `Content-Length` は展開後のサイズと一致しないため `size` を渡さず、転送の進捗も不定表示にする。CORS では `Content-Encoding` が読めないことがある。これらを含めて `size` を渡せないプレビューの 1 件の上限は既定の 50 MiB になり、展開後にこれを超える本文は書き込みの途中で失敗し、汎用の保存エラーになる。外部の HTTPS を CORS なしで取得できないときは、保存先を選ばせる前に案内を出して既存の別タブリンクへ切り替える（Rust 側のダウンロードコマンドは増やさない）。HTTP のエラーは通常の保存失敗として扱い、リンクへ切り替えない。メッセージの添付とプレビューは、共通の `useDesktopSave` で判定・進捗・中止・成功の通知を共有する。

古い版のアプリにはこれらのコマンドがない。`zoo_download_settings` が「コマンドがない」と失敗したときだけ、React は従来のブラウザーの保存（`<a download>`）に戻す（`PROTOCOL_VERSION` は上げない）。`zoo_session` や設定の読み込みの一時的な失敗では、ブラウザーの保存に切り替えず、保存の失敗として伝える。判定は覚えず、次の保存でもう一度試す。設定画面の「ダウンロード」の行も、古い版では説明だけを出す。

## 常駐、単一インスタンス

- ウィンドウを閉じたら隠し、トレイ（`tauri` の tray）に残す。トレイのメニューは「開く」と「終了」にする。更新の準備ができたら「更新して再起動」を足す（「配布と更新」）。
- 2 つ目の起動は `tauri-plugin-single-instance` で 1 つ目に渡し、ウィンドウを表示する。Wayland では前面に出ないことがある。
- ディープリンク（`tauri-plugin-deep-link`）は後続の項目にする。scheme が決まっておらず、Linux ではインストールした後でないと動かないため。
- 常駐と単一インスタンスは同じ段階で入れる。どちらかが動かない環境では、常駐をやめて「閉じたら終了」にする。

## 配布と更新

- **配布**: `cd-desktop-tauri-release.yaml` が、`desktop-tauri/src-tauri/Cargo.toml` の `version` を上げて `main` に入れたときに、`desktop-tauri-v<version>` の GitHub Release を作る（TUI の `cd-tui-release.yaml` と同じ流れ）。Linux は deb と AppImage を、glibc と WebKitGTK を古めに合わせるため ubuntu-22.04 で作る。macOS は Apple シリコンと Intel の両方で動く universal の `.app`（自動更新用の `.app.tar.gz`）と `.dmg` を macos-15 で作る。Windows は `windows-latest` 上で `cargo tauri build --no-bundle` と Inno Setup（`desktop-tauri/installer/zoo2.iss`）を組み合わせて `zoo2_<version>_x64-setup.exe` を作る（ユーザー権限・WebView2 未導入時はブートストラッパーから導入・アンインストール時に設定とログインデータの削除有無を確認）。自動更新に使うものには、それぞれの署名（`.sig`。Inno Setup 版は `cargo tauri signer sign` で作成）を置く。リポジトリの「Latest」は TUI のままにする（`--latest=false`）。
- **Nix**: flake の `packages.<system>.zoo2-desktop-tauri`（Linux のみ）。同梱の画面を `trunk build --offline` で先に作り（`zoo2-desktop-tauri-ui`）、`tauri/custom-protocol` の feature で Rust 側に埋め込む。`wrapGAppsHook3` で GIO のモジュールと schema を渡し、dlopen で読まれる `libayatana-appindicator` は `LD_LIBRARY_PATH` に足す。Nix のストアは書き換えられず、`bundle_type()` も取れないので、アプリの中からは更新しない。更新は flake の入力を上げて行う。
- **更新の確認**: `tauri-plugin-updater` を Rust 側だけで使う（WebView には許可を出さない）。起動の 30 秒後と 6 時間ごとに `latest.json` を読み、新しい版があれば裏で取得して署名を確かめる。Windows の `--no-bundle` + Inno Setup 版は `bundle_type()` が `None` になるため、レジストリの Inno Setup アンインストール情報（`InstallLocation`・`UninstallString`）が実行ファイル配置先の `uninsNNN.exe` の実在ファイルと一致すること（`is_inno_installed`）でインストール済みを判定する。自動更新時は `Update::verify` で Minisign 署名を検証したうえで `<app_local_data_dir>/updates/` 配下に試行ごと一意の `zoo2-updater-*.exe.part` を書き出し、システム PowerShell の隠し監視プロセスが `.lock` への排他ロック確立（`LOCKED` 通知）後の `.exe` 配置確認（`ARMED` 通知）を返したタイミングで `zoo2` 側が `app.exit(0)` により自プロセスの終了を要求する。監視プロセスはまず旧 `zoo2` プロセスの終了を `WaitForExit(15000)` で待機し、15 秒以内に終了を確認できた場合のみ Inno Setup（`/SP- /SILENT /SUPPRESSMSGBOXES /NORESTART /CLOSEAPPLICATIONS /DIR="..." /WAITPID=<pid> /RELAUNCH=1`）を起動してセットアップ自身の終了を `$p.WaitForExit()` で待って終了コードを取得する（旧プロセス待機がタイムアウトした場合はセットアップを起動せず一時ファイルを削除し、`--update-failed -2` を通知して再試行可能に戻す）。セットアップ正常終了時は Inno Setup 側で再起動し、非 0 終了時は一時インストーラー削除後に、配置先の実行ファイル（`zoo2-desktop-tauri.exe` など）が存在する場合のみ `--update-failed <code>` 付きで再起動して `updater_window` にエラーを出す（取り消しや中断で実行ファイルが失われた場合は再起動・エラー表示を行わず、インストーラーからの再導入が必要になる）。入れ替えと再起動は、通知かトレイのメニューを利用者が押したときだけ行う（書きかけの下書きを勝手に失わないため）。`check_updates = false`（`ZOO_CHECK_UPDATES=false`、TUI と同じ設定）なら自動では確かめない。
- **メニューバーとトレイからの手動確認**: macOS はアプリメニュー（`window::create_app_menu`）、Linux と Windows はトレイメニュー（`window::create_tray`）に「アップデートを確認…」を足す。押すと `updater_window` を開き、準備済みの更新があればすぐ入れて再起動し、なければ「更新を確かめています」を出してその場で確かめ、新しい版があれば取得して入れて再起動する。新しい版がないときと失敗したときは OS 通知ではなく `updater_window` に結果を出し、少し後に閉じる。自動の確認と重ならないよう、確かめている間は「更新を確かめています」を出したまま進行中の確認へ結果表示を予約し、確認が終わったときに同じ `updater_window` へ結果を出す。利用者が自分で押したときだけ確かめるので、`check_updates = false` でも使える。確認とダウンロードの通信には、受信が 30 秒止まったら諦める `read_timeout` と、接続の `connect_timeout`（15 秒）を付ける（`configure_client`）。応答が止まっても、確かめている最中のまま残らないように。全体の時間には上限を付けない（遅い回線でも、受信が進んでいれば数十 MB の取得を終えられるように）。
- **更新のウィンドウ**: 利用者が更新を始めたとき（メニューの「アップデートを確認…」、トレイや通知の「更新して再起動」）は、アイコン、状態の文言、進捗バーだけの小さなウィンドウ（`updater_window`、画面は `ui/updater/`）に、確認、ダウンロードの進み具合（1% ごと）、インストールを順に出す。最新のときと失敗したときは結果を出して、少し後に閉じる。画面には IPC を許さず、状態は Rust 側から `window.zooUpdater.set()` を `eval` で渡す（読み込みの前に渡した状態は `on_page_load` で渡し直す）。自動の確認は裏で静かに行い、自動の取得の最中にメニューから押されたら、取得が終わり次第そのまま入れる。
- **`latest.json` の置き場所**: 「Latest」が TUI なので `releases/latest/download/` は使えない。決まったタグ `desktop-tauri-updater` のリリース（prerelease）を 1 つ作り、リリースのたびに `latest.json` だけを置き直す。`platforms` には `linux-x86_64-deb` と `linux-x86_64-appimage`（と、古い形の `linux-x86_64`）、`darwin-aarch64` と `darwin-x86_64`（と `-app` 付き。どちらも universal の `.app.tar.gz`）、`windows-x86_64`（Inno Setup の `zoo2_<version>_x64-setup.exe`）を書く。署名がない形は書かない。プラグインは、ビルドしたときの形（deb なら `dpkg -i` を `pkexec` で、AppImage ならファイルの置き換え、Windows Inno Setup 版は上記インストーラー起動）で入れる。リリース済みの版でも、`latest.json` がその版を指していなければ、workflow は既存のリリースの署名から作り直して公開する（公開が途中で失敗しても、再実行で直る）。
- **署名の鍵**: 秘密鍵は Secrets の `TAURI_SIGNING_PRIVATE_KEY` と `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`、公開鍵は Variables の `TAURI_UPDATER_PUBKEY` に置く。公開鍵はリリースのビルドのときだけ `--config` で `plugins.updater.pubkey` に入れる。リポジトリの `tauri.conf.json` は空のままにして、ローカルや CI のビルド、`cargo tauri dev` では更新を確かめない（Linux / macOS で `bundle_type()` が取れないときや、Windows の非インストール版でも確かめない）。鍵がなければ、workflow はリリースを作らずに終わる。
- **鍵の作り方と保管**: 管理者が手元で作る。秘密鍵とパスワードは、zoo2-infra の `github/zoo2-desktop-tauri/updater-signing-key.sops.yaml` に sops で暗号化して置き、これを正本にする（GitHub Secrets の値は後から読み出せないため）。GitHub Secrets へは、そこから `sops decrypt --extract` の出力を `gh secret set` に渡して登録する。手順は zoo2-infra の `github/README.md` にある。秘密鍵をなくすと、配った版はそれ以降の更新を受け付けない。
- **後続の項目**:
  - `requireSignedVersion`（署名に版を含め、古い版への差し戻しを防ぐ）は入れていない。いまの tauri-cli（2.11.4）は署名に版を書かないため。CLI を上げたら有効にする。

### macOS の署名と公証

新規リリースの macOS 版は、Developer ID Application 証明書で署名し、Apple の公証と公証チケットの添付を行う。Tauri CLI が証明書を一時キーチェーンへ取り込み、署名・公証を処理する。`bundle.macOS.hardenedRuntime` は有効にし、マイクとカメラの権限は既存の `Entitlements.plist` を使う。

GitHub の Environment `desktop-tauri-release` に、次の Secrets をすべて登録する。これらは Apple への署名・公証に使うもので、自動更新用の `TAURI_SIGNING_PRIVATE_KEY` とは別に必要になる。

| Secret | 値 |
| --- | --- |
| `APPLE_CERTIFICATE` | 証明書と秘密鍵を含む `.p12` を Base64 にした文字列 |
| `APPLE_CERTIFICATE_PASSWORD` | `.p12` の書き出し時に設定した空でないパスワード |
| `APPLE_SIGNING_IDENTITY` | `Developer ID Application: 氏名または組織名 (TEAMID)` という証明書の完全な名前 |
| `APPLE_ID` | 公証に使う Apple Account のメールアドレス |
| `APPLE_PASSWORD` | そのアカウントの App 用パスワード。通常のログインパスワードは使わない |
| `APPLE_TEAM_ID` | 証明書を発行した Apple Developer チームの Team ID |

新規リリースで 1 つでも未設定なら、ビルド前にエラーで止める。ad-hoc 署名には切り替えない。署名・公証後に `codesign --verify`、`xcrun stapler validate`、`spctl --assess` を実行し、失敗した配布物はアップロードしない。この確認が済んだ `.app` が DMG と自動更新用の `.app.tar.gz` に含まれる。既存リリースの `latest.json` だけを修復する場合は、Apple の Secrets を必要としない。

macOS の配布ビルドで `codesign` が `A timestamp was expected but was not found.` を返した場合だけ、30 秒・60 秒待って最大 2 回再試行する。タイムスタンプ取得の一時的な失敗で、ビルド環境の準備からやり直すことを避けるため。毎回同じ設定で Tauri のビルド・署名・公証を実行し、最後まで失敗した場合や別のエラーでは処理を止める。タイムスタンプや署名・公証の検証は省略しない。

初回の準備は次の順で行う。

1. Apple Developer Program に加入し、Account Holder が [Developer ID Application 証明書を発行する](https://developer.apple.com/help/account/certificates/create-developer-id-certificates/)。Mac のキーチェーンアクセスで CSR を作り、Apple Developer に送る。発行された `.cer` を、CSR を作った Mac のキーチェーンに登録する。
2. キーチェーンアクセスの「自分の証明書」から、証明書と秘密鍵をパスワード付き `.p12` として書き出す。`Apple Development` や `Apple Distribution` は使わない。
3. `security find-identity -v -p codesigning` で証明書の名前を確認する。[Apple Account](https://account.apple.com/) で公証用の App 用パスワードを発行する。
4. 上表の Secrets を Environment に登録する。`.p12` とパスワードはリポジトリに置かず、値をログやチャットへ出さない。証明書の登録は次のように、Base64 の出力を直接渡せる。

   ```bash
   openssl base64 -A -in /path/to/developer-id.p12 | \
     gh secret set APPLE_CERTIFICATE --repo Zli-UoA/zoo2 --env desktop-tauri-release
   ```

5. Secrets の登録後に `desktop-tauri/src-tauri/Cargo.toml` と対応する `Cargo.lock` の版を上げ、通常のレビューを経て main に入れる。同じ版の既存リリースは作り直さないため、初回も新しい版が必要になる。最初の公証は時間がかかる場合がある。失敗したときは公証結果を確認してから再実行し、署名や公証の検証を省略しない。

複数の配布変更を並行して進める場合は、PR ごとの版と main へ入れる順を確認する。同じ版を使うと後から入れた変更はビルドされないため、直前に公開する版より大きい未使用の版を `Cargo.toml` と `Cargo.lock` にそろえて指定する。マージ順を変える場合は版の割り当ても見直す。

版の付け方はセマンティックバージョニングに従う。後方互換のバグ修正は PATCH（例: `0.3.0` → `0.3.1`）、後方互換の機能追加は MINOR（例: `0.2.12` → `0.3.0`）、後方互換でない変更は MAJOR を上げる。`0.x` の間は MINOR が互換性のない変更も含みうるが、今回の保存機能の追加は機能追加なので `0.3.0` を使う。過去のリリースで機能追加に PATCH を使っていた場合は、この方針を優先する。

PR の作業ブランチで実ビルドの署名・公証を確認するときは、push 後に検証専用モードを手動実行する。

```bash
gh workflow run cd-desktop-tauri-release.yaml --repo Zli-UoA/zoo2 \
  --ref "$(git branch --show-current)" -f verify_only=true
```

検証専用モードでは、同じ版のリリースが存在していても macOS universal 版と Windows インストーラー版を作る。本番と同じ証明書・公証・自動更新用署名と `latest.json` 生成・検証処理（公開鍵の埋め込み確認、各プラットフォームの `.sig` 検証）を通り、生成された成果物と `zoo2-desktop-tauri-verify-manifest` を Actions の artifact に保存する。GitHub Release と配布用の `latest.json` は更新しない。main 以外での通常の公開実行は引き続き拒否する。署名用 Secrets にアクセスできるため、実行前に対象ブランチの変更を確認する。

ローカルで署名する場合は、証明書と秘密鍵がキーチェーンにあれば `.p12` の環境変数は不要。`APPLE_SIGNING_IDENTITY` と公証用の `APPLE_ID`、`APPLE_PASSWORD`、`APPLE_TEAM_ID` を環境変数に設定してから、Mac の開発環境でビルドする。

```bash
cd desktop-tauri/src-tauri
cargo tauri build --bundles app,dmg -- --locked
```

PR の検証用 CI（`ci-desktop-tauri.yaml`）は、署名用 Secrets を渡さず、引き続き ad-hoc 署名でビルドを確認する。v0.2.10 以前の公開済みリリースにも Developer ID 署名・公証はない。

設定の根拠は [Tauri の macOS 署名手順](https://v2.tauri.app/distribute/sign/macos/) と [環境変数の一覧](https://v2.tauri.app/reference/environment-variables/) を参照する。

## 未確定・確認が要るもの

- AuthZは`offline_access`に対応している。「Zoo for Desktop」で更新トークンを利用するには、登録済みclientに同scopeを許可し、ログイン（認可コード + PKCE、またはデバイス認可）で要求して本人が同意する。Web用の`VITE_OIDC_SCOPE`とは別に、デスクトップは共通クライアントの`ZOO_OIDC_SCOPE`（既定値は`openid profile offline_access`）を使う。発行・rotation・再起動後の復元は実機で確認する。`TokenManager`は更新トークンがない場合も動き、期限が切れたらログインし直しになる。
- ループバックの redirect（RFC 8252）：ふだんのログイン（`zoo_start_login` の `method` 省略時の `browser`）と、E2EE の再認証（`zoo_reauthenticate`）の両方が依存する。「Zoo for Desktop」に認可コードのグラントとループバックのリダイレクト URI（`http://127.0.0.1/callback`。ポートは登録不要）を AuthZ の管理画面で足すまでは、ログインは `invalid_redirect_uri` で失敗するので、画面の「確認コードでログイン」（`method: "device"`）を使う。再認証は、zoo2-infra の `OIDC_REAUTH_AUDIENCES` にこのクライアント ID を足すまで、再認証が要る保存は 403 になる。

## 開発

`nix develop` の中で動かす。Tauri の CLI、trunk、wasm-bindgen、WebKitGTK が入っている。

```sh
cd desktop-tauri/src-tauri
cargo tauri dev                    # trunk serve (localhost:1420) と一緒に起動する
cargo tauri build --bundles deb    # NixOS では AppImage を作れないので deb だけ。AppImage は CI で作る
```

- 画面の案は `desktop_ui`（`ZOO_DESKTOP_UI`）の `remote|leptos` で選ぶ。既定は `remote`（Web 版の画面。通話もこちらでだけ使える）。ただし `ZOO_DEV_USER` を付けたとき（dev 認証）は `leptos` にする。ローカルの backend は Web の画面を配信しないため。`desktop_ui` は `client-core` の `desktop_ui_for` で Tauri 版だけが読み、`Config` には入れない（値を誤っても TUI の起動を止めないように）。知らない値は設定のエラーとして同梱の画面に出す（打ち間違いに気づけるように）。TUI は読まないので影響しない。
- macOS の署名は ad-hoc でも Hardened Runtime になるので、マイクとカメラの entitlement（`src-tauri/Entitlements.plist`、`bundle.macOS.entitlements`）が要る。CI の macOS のジョブで、署名したアプリに入っていることを `codesign` で確かめる。
- 通話と、他のユーザーの検証の QR コードの読み取り（`docs/e2ee.md` の「QR コードによる検証」）: (b) の画面にだけ、マイクとカメラの許可を与える（`on_permission_request`）。macOS は `src-tauri/Info.plist` の `NSMicrophoneUsageDescription` と `NSCameraUsageDescription` で OS が使用を尋ねる（カメラの説明文は、通話と QR の読み取りの両方を書く）。Linux は WebKitGTK の WebRTC と media stream を既定で無効にしているので、ウィンドウを作ったあとに有効にする。
- 通知のオン・オフ: Web 版の設定画面の「通知」から `zoo_notification_settings` / `zoo_set_notifications` で読み書きし、Rust 側が `notifications.json` に保存する。オフのときは投稿の通知を出さない（更新の知らせは出す）。古い版のアプリにはこのコマンドがないので、Web 側は呼べなかったら説明だけを出す（`PROTOCOL_VERSION` は上げない）。デスクトップ版では Web Push を使わないので、設定画面のプッシュ通知の行は出さない。
- macOS の通知は、notify-rust の `preview-macos-un` で UNUserNotificationCenter から出し、起動時に許可を求める（古い NSUserNotification は許可を求められず、Finder として出そうとして表示されないことがある）。
- (b) で読み込む先は `api_base_url` の起点。debug ビルドだけ、`ZOO_DESKTOP_REMOTE_URL=http://localhost:5173` で Vite の dev サーバーに差し替えられる（React 側の変更をデプロイ前に試すため）。
- 接続先とログインは TUI と同じ環境変数（`ZOO_API_BASE_URL`、`ZOO_OIDC_CLIENT_ID`、`ZOO_OIDC_RESOURCE` など）か、`~/.config/zoo2-desktop-tauri/config.toml`（Windows では `%APPDATA%\zoo2-desktop-tauri\config\config.toml`）で変える。
- Windows のリリース構成をローカルで作るときは、Rust の `wasm32-unknown-unknown` ターゲット、`trunk`、`wasm-bindgen-cli`、`tauri-cli`（版は `ci-desktop-tauri.yaml` と合わせる）、Inno Setup 6.5.2 以降、WebView2 Runtime、Windows C++ ビルドツールを用意する。`desktop-tauri/src-tauri` で `cargo tauri build --no-bundle -- --locked` を実行したあと、リポジトリルートで `iscc /DAppVersion=<版> desktop-tauri\installer\zoo2.iss` を実行する（Windows の Authenticode コード署名は未導入のため、初回実行時に SmartScreen の確認が出る）。
- ローカルの backend（`DEV_AUTH_ENABLED=true`）に向けるときは `ZOO_DEV_USER=<UUID>` を付ける。ログイン（認可コード + PKCE、デバイスコード）を通らずに `X-Dev-User` で接続する。画面は同梱の `leptos` になる。Web の画面を試すときは、frontend の dev サーバー（`pnpm dev`）を立てて、debug ビルドで `ZOO_DESKTOP_UI=remote ZOO_DESKTOP_REMOTE_URL=http://localhost:5173` を付ける。
- NVIDIA と Wayland の組み合わせで画面が出ないときは、`WEBKIT_DISABLE_DMABUF_RENDERER=1` を付ける。
- `wasm-bindgen` は `desktop-tauri/ui/Cargo.toml` で、nixpkgs の `wasm-bindgen-cli` と同じ版に固定している。flake.lock を更新して版が変わったら、両方をそろえる。
