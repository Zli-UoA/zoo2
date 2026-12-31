# NSH クライアントの検証手順と結果

最終更新: 2027-01-01。機能の可否は [nsh-parity.md](nsh-parity.md)、実装の説明は [nsh/README.md](../nsh/README.md) を参照してください。

## 自動チェック

| コマンド | 結果 |
| --- | --- |
| `cd nsh && nsh check` | 型エラーなし |
| `cd nsh && nsh test` | 240 テストすべて成功（ヘッドレステスト） |
| `nix develop -c make nsh-tui-test` | 24 テストすべて成功（NSH 0.12.0 の `--target tui`、インメモリーターミナル） |
| `make tui-check` | client-core と TUI の fmt・clippy・テストが成功 |
| `nix develop -c bash -c 'cd nsh && nsh package --target web'` | 成功。16.2 MB、アプリ JS 1,228,538 bytes（NSH 0.12.0） |
| `nix develop .#android -c make nsh-android-build` | 成功。APK 55,612,660 bytes（arm64-v8a / armeabi-v7a / x86_64、NSH 0.12.0） |

APK の権限（`aapt2 dump permissions`）:

```text
INTERNET
ACCESS_NETWORK_STATE
POST_NOTIFICATIONS
RECORD_AUDIO
CAMERA
MODIFY_AUDIO_SETTINGS
USE_BIOMETRIC
```

`nsh test --target web` は `modules` のテスト用スタンドインを Web ターゲットでは使えないため、ブラウザーの実動作は下のブラウザー検証で確認しました。

チャンネル一覧の改善は、セクション・テーマトピックのフォルダ・探索候補・並び替え・メンバー数・スレッド一覧の応答の単体テスト（[src/channelList.test.ts](../nsh/src/channelList.test.ts)、7件）と、NSH のヘッドレス UI（Pinned / テーマトピックの最長プレフィックスのフォルダ / DMs の並びと開閉状態の端末保存・再起動後の復元、All / Unread / Threads の切り替え、スレッド一覧の続きの読み込みとチャンネル・スレッドを開く操作、チャンネルブラウザーの検索・並び替え・メンバー数・アーカイブ表示・参加・失敗表示・開いて閲覧）で確認しました。コンポーネントは `nsh/chat/`（チャンネル一覧・行・ブラウザー・作成）・`nsh/calls/`（通話バー・着信）・`nsh/sip/`（SIP 管理）に分割し、`AppView.tsx` の行数を約 2.3 万行から約 2.1 万行に減らしました。

## UI の共通化と操作性（2026-12-31）

- `nsh/ui/controls.tsx` を追加し、`UiButton`（primary / secondary / outline / ghost / danger、sm 32 px・md 40 px・lg 44 px・アイコン 32 / 40 / 44 px）、`TextField`（NSH `Input` のラッパー。単一行は高さ 44 px・上下中央揃え、複数行は上寄せ。プレースホルダーとキャレットはテーマの `muted-foreground` / `foreground` を JSX の式で読み、ライト・ダークの切替に追従）、`CheckboxField`（NSH `Checkbox`）、`UiSwitch` / `SwitchRow`（NSH `Switch`。トラックとサムのクラスを共通化）、`SegmentedTabs`（NSH `Tabs` / `Tab`）、`SheetHeader`、`sheetPopupClass`、`paneHeaderClass` をまとめた。既存の画面のボタン・入力欄・スイッチ・チェックボックス・タブを共通部品へ置き換えた
- 絵文字ピッカーとリアクション追加を `nsh/emojis/EmojiPickerSheet.tsx` にまとめ、NSH `EmojiPicker` で標準絵文字を検索し、カスタム絵文字も名前で絞り込めるようにした。シートは Emoji / Kitchen のタブを持ち、メッセージのリアクション追加は「+」から検索付きのリアクションシートを開く。Home のリアクション追加も同じシートを使う。カテゴリ見出し（笑顔・感情、人・体、動物・自然など）を英語・日本語で表示し、8 列のセルをシートの幅いっぱいに広げ、シートは最大 440 px で中央に寄せる（デスクトップでも絵文字が左端に固まらない）。カスタム絵文字は高さを抑えたスクロール領域に並べる
- ヘッダーは `paneHeaderClass`（高さ 56 px・下罫線）に統一し、TopBar はアプリ名だけ、会話・スレッド・通知・Home のヘッダーは各画面の内容だけを表示する。チャンネル名の重複と、会話ヘッダーの同期中・再接続の表示を削除した。サイドバーの「Channels」見出しは「Joined」に変更した
- 入力欄の外側のルートに `pb-[env(keyboard-inset-height)]` を置き、ソフトウェアキーボードの高さの分だけ会話と composer を縮める。Android の戻る操作は `BackHandler`（`nsh/mobile`）で会話からサイドバー、設定のネスト画面から設定一覧、Home の投稿詳細からタイムラインへ戻る
- 絵文字ピッカー・リアクションの装飾絵文字（💬・🙈・✎・📌・▶・😊 など）を削除し、リアクション・本文・Kitchen の実データとしての絵文字だけを残した。設定のメッセージ翻訳は `SwitchRow` に置き換えた
- 検証: `nsh check` 型エラーなし、`nsh test` 240 テストすべて成功。追加したヘッドレス UI テストは、絵文字ピッカーの検索と本文への挿入・リアクションの検索と送信、サイドバーと会話ヘッダーの高さ一致・会話ヘッダーだけにチャンネル名があること・同期中表示がないこと・キーボード表示時に composer がキーボード領域より上に収まること、ダークモードで入力欄の背景が切り替わりプレースホルダーが表示されること・単一行入力欄の高さが 44 px であること、Android の戻る操作。変換したタブ・チェックボックス・スイッチ・ボタンを含む既存の各画面のテストもすべて成功した。`nsh package --target web` は 16.2 MB（アプリ JS 1,228,538 bytes）、`nix develop .#android -c make nsh-android-build` は APK 55,612,660 bytes（SHA-256 `3e64a0f223bbcb5e7f53f9570865500a964a37fdcaf50015cf88e2727d875021`）で成功した。実機・エミュレーターでの新しい UI の目視確認は未実施

## ターミナル実行のプロトタイプ（2027-01-01）

NSH 0.12.0 のターミナルバックエンド（`nsh run --target tui`、テストは `nsh test --target tui`）で、同じ `App.tsx` を動かすための最小限の共通化とフォールバックを入れた。

- プラットフォーム判定を [nsh/src/capabilities.ts](../nsh/src/capabilities.ts) に集約した。画面やセッションに散っていた `platform.name` の条件はここだけになり、端末は `isTerminal`、ブラウザーは `isWeb`、WebView を使うネイティブ面は `hasNativeWebViewSurface` で表す
- 端末では OS のシステムダイアログが未実装のため、[nsh/ui/confirm.tsx](../nsh/ui/confirm.tsx) の `showConfirm` が `AlertDialog.show` の代わりにアプリ内の Sheet を出す。呼び出し側は `await showConfirm({...})` のままで、Web・デスクトップ・モバイルは従来どおり OS のダイアログを使う
- ログイン画面は端末でブラウザーリダイレクト認証を隠し、OIDC の確認コード（デバイスコード）を主操作にした。開発用サーバーログインも使える
- 絵文字ピッカーは一覧とカスタム絵文字の高さを `windowSize().height` から計算し、ターミナルの行数でも収まるようにした。`InputRef.insertText` が使えない端末では入力を末尾に挿入する
- 添付はファイルカードへ、アカウント絵文字は頭文字へ、カスタム絵文字と Emoji Kitchen はテキストへフォールバックする。通話・SIP メディア、WebView を使う QR カメラと PDF プレビュー、Web Push / APNs は端末では表示しないか無効になる
- 検証: `nsh check` 型エラーなし、`make nsh-tui-test` は 24 テストすべて成功（ログイン・チャンネル・送受信・スレッド・編集/削除/リアクション・検索・DM・暗号化チャンネル/DM・ピン・通知レベル・翻訳・絵文字ピッカー・Home タイムライン・未読/通知・オフライン復元・送信待ち・MFM・暗号化設定/境界/失効確認・スレッド一覧）。既存の `nsh test` 240 テストも成功した。端末でのネイティブ E2EE 送信テストの一部は `nsh test --target` ではテストファイルから `zoo-native` の `E2eeStore` を直接作れない制約で実行できないが、暗号化設定・境界・失効の UI テストは通過している。実端末での目視確認は未実施

## ブラウザー検証（パッケージ済み Web 版 + モック backend）

対象: `nsh/.nsh/out/Zoo NSH/` をローカル HTTP サーバーから配信し、開発用ログインと SFU の API を返すモック backend に対して実行しました。ヘッドレステストの fake `BrowserRuntime` では通らない、実際のブラウザーの WebRTC・`getUserMedia`・AudioWorklet・fetch/SSE・UI を確認する目的です。

### 手順

1. Web 版を `nsh package --target web` で生成する。
2. ローカルサーバーで静的ファイルと次の API を提供する。
   - `GET /api/users/me`、`GET /api/shapes/*`（Electric の insert バッチ。`live=true` は短い待ちのあと 204）
   - `GET /api/channels/c1/call/stream`（SSE で `room_state` を `mode:"sfu"`, `max_participants:50`, 初期トラック `t1` 付きで送り、1.5 秒後に `sfu_tracks` version 2 で `t2` を送る）
   - `POST /api/channels/c1/call/sfu/join`（`cloudflare`, version 1, tracks `[t1]`）
   - `POST /api/channels/c1/call/sfu/cf/{publish,pull,answer}`、`/call/state`、`/call/heartbeat`、`/call/leave`
   - `/cf/publish` の offer は、同じブラウザーの別 `RTCPeerConnection`（fake Cloudflare 役）に渡して answer を作らせ、ICE gathering 完了後に応答する。
   - pull は `t1` → `{mid:"1", trackName:"peer-b"}`、`t2` → `{mid:"2", trackName:"peer-c"}` を返す。
3. ブラウザーを開き、ログイン画面の「Dev server」で URL `http://localhost:<port>`、ユーザー `u1` を入力してログインする。
4. `# general` を開き「Start call」を押す。マイク権限を許可する。
5. 確認する: 通話バーの参加者表示、SFU の接続状態、カメラ・画面共有・映像設定ボタンが SFU では表示されないこと、publish の SDP、pull のトラック ID、ミュートの `/call/state`、退出の `/call/leave`。

### 結果

- **Firefox 159（headless、`media.navigator.streams.fake` / `media.navigator.permission.disabled` を有効）**: 成功。
  - 通話バーは「2 in call」「Connecting to a large call…」→「Connected to a large call」「Video is not available in large calls.」を表示し、SFU では通話の映像ボタンを表示しなかった。
  - `POST /call/sfu/join` は `{session_id, cloudflare_only: true}`。
  - `POST /call/sfu/cf/publish` の offer は `m=audio ...`、`a=rtpmap:109 opus/48000/2`、`a=fmtp:109 ...;usedtx=1`、ICE candidates を含んでいた。
  - `POST /call/sfu/cf/pull` は `[["t1"], ["t2"]]` の順に呼ばれた（SSE の `sfu_tracks` version 2 が反映された）。
  - ミュートは `/call/state` に `{is_muted:true, is_video_on:false, is_screen_sharing:false}` を送り、ボタンが「Unmute」に変わった。退出は `/call/leave` を送り、通話バーが消えた。
- **Google Chrome 159（agent-browser）**: パッケージ済みアプリの起動、Dev server ログイン、チャンネル表示、通話バー、`POST /call/sfu/join`（`cloudflare_only: true`）と SFU エラー表示までは確認した。ただしこの検証環境の Chrome は、どの `RTCPeerConnection` でも host/srflx candidate を 1 つも生成せず（`onicecandidate` が null のみ、`iceGatheringState` は complete）、SFU の publish まで進めなかった。Chrome 自体の環境制約であり、アプリの例外や API 例外は発生しなかった。Firefox では同じアプリが最後まで完了している。

## Android エミュレーター検証（Android 17.0 / `t3code`）

対象: パッケージ済み APK `works.zli.zoo.nsh` を Android エミュレーター `emulator-5554` にインストールし、ホストのモック backend に `adb reverse tcp:8787 tcp:8787` で接続して実行しました。

### 手順

1. `nix develop .#android -c make nsh-android-build` で APK を作る。
2. `adb reverse tcp:8787 tcp:8787` を設定し、ホストでモック backend を起動する。
3. agent-device で APK をインストールして起動し、Dev server に `http://localhost:8787`、ユーザー `u1` を入力してログインする。
4. `# general` を開き「Start call」を押し、OS の「Allow Zoo NSH to record audio?」で許可する。
5. モック backend が記録した `/call/sfu/join` と `/call/sfu/cf/publish` の本文、UI、logcat を確認する。

### 結果

- Dev server ログイン、チャンネル一覧・#general・メッセージ表示、通話の開始、`RECORD_AUDIO` の OS 権限ダイアログが出ること、許可後に Android WebView から通話の WebRTC offer が届くことを確認した。
- 修正前は `adb logcat` に `Requires MODIFY_AUDIO_SETTINGS and RECORD_AUDIO. Selected device will not be available for recording` と `Unable to select communication device!` が出て、通話バーに「Could not use the microphone.」が表示された。`nsh.json` の `android.permissions` に `android.permission.MODIFY_AUDIO_SETTINGS` を追加して再ビルド・再インストールしたところ、同じ操作でマイクエラーは出なくなった（残るログは Bluetooth 権限の警告のみ）。
- 修正後の `/call/sfu/cf/publish` の offer は `m=audio ... UDP/TLS/RTP/SAVPF ...`、`a=rtpmap:111 opus/48000/2`、`a=fmtp:111 minptime=10;usedtx=1;useinbandfec=1`、ICE candidate 4 件を含んでいた。
- 検証用モックが answer を返さず 12 秒でタイムアウトする設定では、`/call/leave` が送られ、通話バーに「Could not connect to the large call. Please try again.」が表示された。
- Android WebView と実 Cloudflare Realtime の接続完了、実機での双方向音声、カメラ QR の実カメラ読み取りは未検証。

### Android の SecretStore（AndroidKeyStore）確認

Dev server でログインしたあと、`adb root` を有効にした検証用エミュレーター（userdebug）でアプリのデータ領域を読み取り専用で確認しました。

- `/data/data/works.zli.zoo.nsh/no_backup/nsh-secure-storage/<base64(id)>.json` にエントリがあり、キーは `zoo.nsh.auth`。
- 値は `iv` 12 bytes・暗号化データ 84 bytes で保存され、ファイル内に `localhost:8787`・`devUserId`・`zoo.nsh.auth` の平文はなかった。
- `app_webview`・`shared_prefs`・`files` にも `zoo.nsh.auth` や `localhost:8787` の平文は見つからなかった。
- `nsh-secure-storage` 0.6.0 の Android 実装は AndroidKeyStore の鍵と `no_backup` ファイルを使う。ネイティブの Keystore 実装が実際に使われ、NSH Storage のフォールバックになっていないことを確認した。画面ロック中の挙動、生体認証、iOS Keychain、実機での確認は未実施。

## 残る検証手順（環境・資格情報が必要なもの）

| 対象 | 必要なもの | 手順・確認事項 |
| --- | --- | --- |
| 実際の Cloudflare Realtime 接続 | SFU を有効にした backend と Cloudflare Realtime の app 資格情報 | 2 台以上のクライアントで SFU の部屋に入り、publish / pull / answer の再交渉、音声の相互到達、退出後のセッション解放、`sfu_tracks` の更新を確認する |
| iOS の APNs・VoIP・実機 WebRTC | macOS + Xcode + 署名済み iOS ビルド + APNs 証明書/トークン | APNs の登録・失効・テスト通知・通知押下、マイク/カメラ権限、WebView 内の通話を確認する。Linux 環境では iOS Simulator を起動できない |
| Android の FCM | NSH 0.12.0 以降への更新、`SuperNSH/firebase` の vendor、Gradle 9.3.1 で作る `nsh-firebase-bridge.aar`、Firebase プロジェクトにパッケージ `works.zli.zoo.nsh` を登録した `google-services.json`、backend の `FCM_PROJECT_ID` / `FCM_SERVICE_ACCOUNT_JSON` | `nsh-extra` の Push provider を Android で登録し、`/api/push/config` の `fcmProjectId` 一致時に `/api/push/subscriptions` へ `fcm:<token>:<binding>` を登録する。登録・失効・通知押下を確認する。現在は未統合（下の「Android FCM の前提」参照） |
| Keychain / AndroidKeyStore | 実機（またはロック画面を設定したエミュレーター） | ログイン後のトークンと E2EE 鍵が OS のシークレットストアに保存され、旧 NSH Storage の平文が移行後に消えることを確認する |
| カメラ QR の実カメラ | カメラのある実機（iOS / Android）と HTTPS 配信した Web | カメラ権限、プレビュー、QR 読み取り、中止・権限拒否を確認する |
| Android 標準 WebView の PDF | Android 実機/エミュレーターの PDF ファイル | インライン PDF が表示されない場合の外部で開く経路を確認する |


## Android FCM の前提（2026-12-31 時点の調査）

`SuperNSH/firebase` v0.4.1（2026-12-30）の native crate を使う場合、次のすべてが必要で、現在の NSH クライアントだけでは完結しません。

1. ~~**NSH 0.12.0 以降**~~（対応済み）: `flake.nix` と `nsh/nsh.json` を 0.12.0 に更新し、`nsh-extra` 0.12.0・`nsh-secure-storage` 0.6.1・`zoo-native` の nsh crate を 0.12.0 にそろえた。0.12 の `nsh-platform-web` が提供する wasm の乱数フックと重複したため、`ext/zoo-native` 側の独自 `__getrandom_v03_custom` は削除した。`nsh check` と 226 テストは 0.12.0 で成功。
2. **未公開 crate の vendor**: `nsh-firebase-native` などは crates.io に公開されていないため、リポジトリを `path` 依存として同梱する必要がある（clone は約 58 MB）。
3. **Android ブリッジ AAR のビルド**: `crates/nsh-firebase-native/android/nsh-firebase-bridge.aar` はリポジトリに入っておらず、`scripts/native/build-aar.sh` を Gradle 9.3.1 + JDK 17 + Android SDK で実行して作る必要がある。さらに `nsh-firebase setup` が Google Maven / Maven Central から Firebase Android ライブラリ（BoM 35.1.0、messaging 26.0.1 など）をアプリ内へ取得する。
4. **NSH 用 Firebase アプリの登録**: `frontend-compose/androidApp/firebase-public.properties` にある公開識別子は既存アプリ `works.zli.zoo` のもの。`works.zli.zoo.nsh` 用の Android クライアントを Firebase プロジェクトへ登録し、その `google-services.json`（または同等の公開識別子）を用意する必要がある。既存パッケージの app ID を流用すると Firebase 側のパッケージ照合に合わないため、正規の登録が必要。
5. **backend の配信設定**: backend はすでに FCM 送信・`/api/push/config`・`/api/push/subscriptions` に対応している。専用通知ワーカー/API では `FCM_PROJECT_ID` と `FCM_SERVICE_ACCOUNT_JSON`（`zoo2-infra` の Secret）が必要。未設定だと Android の FCM 登録は無効になる。
6. **E2EE 通知の本文**: backend は FCM の data に `e2ee` を入れるが、NSH の native FCM ブリッジで Megolm を復号して通知を差し替えるには Zoo 固有のネイティブ処理が必要（既存 Android の `EncryptedPush.kt` 相当）。現状は汎用文面。

これらはユーザー側の Firebase プロジェクト操作・`google-services.json` 提供・NSH 0.12 への更新と upstream vendor 方針の決定が必要です。


## NSH 0.12.0 への更新（2026-12-31）

- `flake.nix` の `nshVersion` を 0.12.0 に上げ、4 プラットフォームの配布物ハッシュを更新した。
- `nsh/nsh.json` の `"nsh"` を `>=0.12.0, <0.13` にし、`nsh update` で `nsh-extra` 0.12.0・`nsh-secure-storage` 0.6.1 に更新した。
- `ext/zoo-native` の `nsh-core` / `nsh-base` を 0.12.0 に上げ、`nsh-platform-web` 0.12 が提供する wasm の乱数フックと重複する独自の `__getrandom_v03_custom` バックエンドを削除した。
- 検証: `nsh check` 型エラーなし、`nsh test` 226 テストすべて成功、Web パッケージ 16.0 MB（アプリ JS 1,240,575 bytes）で成功、Android APK 55,182,580 bytes で成功（Android は 0.12 の前後で初回の Rust ビルドに各 ABI 約 5 分かかった）。パッケージ済み Web 版を Chrome で開き、Dev server ログインと `#general`・メッセージ表示まで確認した（Chrome はこの環境で ICE candidate を作らないため SFU の接続確認は Firefox 側で実施済み）。Android 17.0 エミュレーターでも 0.12.0 の APK を再インストールし、ログイン状態の復元・チャンネル/メッセージ表示、通話の `/call/sfu/join`（`cloudflare_only: true`）と `/call/sfu/cf/publish`（Opus、`usedtx=1`、ICE candidates 4 件）、モックのタイムアウト時のエラー表示と復帰を確認した。

## チャンネル一覧 UX とコンポーネント分割（2026-12-31）

- サイドバーを Pinned / Channels（テーマトピックの最長プレフィックスでまとめる折りたたみフォルダ）/ Direct messages に分け、セクションとフォルダの開閉を `zoo.nsh.channelSidebar.v1` に保存するようにした。未参加の公開チャンネルはサイドバーから外し、All / Unread / Threads の切り替えと、検索・並び替え・メンバー数・アーカイブ表示・参加・閲覧を備えたチャンネルブラウザー（Sheet）を追加した。テーマトピックはログイン時と再起動時の確認で取得し、オフラインキャッシュにも保存する。
- 検証: `nsh check` 型エラーなし、`nsh test` 236 テストすべて成功（`src/channelList.test.ts` 7 件と、新しいサイドバー・チャンネルブラウザー・スレッド一覧のヘッドレス UI テスト 3 件を含む）。`nsh package --target web` は 16.0 MB（アプリ JS 1,264,022 bytes）、`nix develop .#android -c make nsh-android-build` は APK 55,194,868 bytes（SHA-256 `f806928f90b8dc5594580ef57da5738c46c193d56d60517aef2497a63bf9e9c4`）で成功した。実機・エミュレーターでの新しい画面の目視確認は未実施。
