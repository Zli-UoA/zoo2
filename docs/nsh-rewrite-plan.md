# zoo2 クライアントの Native Shell (NSH) 移行計画

2026-12-30 時点の調査に基づく計画案です。NSH は v0.11.1（[nsh.dev](https://nsh.dev)、[longbridge/nsh](https://github.com/longbridge/nsh)、Apache-2.0）を前提とし、実装はまだ始めていません。

## 結論（要約）

- **全クライアントを一斉に書き換えない。** 現行クライアントは合計 46 万行前後あり、NSH はまだ 0.x の若いフレームワークなので、先に技術検証（スパイク）を行い、クライアントごとに Go/No-Go を決める。
- **UI と同期・認証・暗号の共通部分だけを NSH に寄せる。** 既存の Rust クレート（`client-types`、`client-core`、`crates/zoo-crypto` など）を NSH の `nshm` または Rust ルートから再利用し、TSX で同じデータ層を書き直さない。
- **iOS と Android は既存アプリへ埋め込まず、別アプリとして単体ビルドするのを第一候補にする。** 既存 Zoo（`works.zli.zoo`）を残したまま、NSH 版を別の application ID（例: `works.zli.zoo.nsh`）と別アイコン・名前でインストールし、同じ端末で並べて比較・検証する。単体ビルド（`nsh package`）は Rust コアや `nshm` を含められる。
- 既存ホスト（Swift／Kotlin）への `NshAppView`／`NshView` 埋め込みは補助案に下げる。埋め込みは TSX のみで独自の Rust クレートや `nshm` を持ち込めず、共有コアを使うならホスト側データ層を `host.call` で呼ぶ必要がある。単体アプリでは共有 Rust コアを使える一方、CallKit／Telecom／Push／バックグラウンドサービスなどの OS 連携はネイティブ拡張として用意する。
- 通話（CallKit／Telecom）、Push、フォアグラウンドサービス、ウィジェット、Watch など OS のネイティブ実装は残すか、必要なものを単体アプリ用に作り直す。切り替え時の配布は別 application ID の問題（後述）を先に決める。
- **TUI → デスクトップ → Android → iOS の順に切り替え候補とし、Web は最後に置く。** Web は PWA、Service Worker、オフライン SQLite（OPFS）、Web Push、既存の Storybook／E2E があり、NSH の公開ドキュメントで対応が見えないため、独立した検証ゲートを設ける。必要なら React を残すか、`createPlayer` による部分埋め込みで止める判断も許容する。
- **移行中も現行クライアントを止めない。** AGENTS.md の「ユーザー向け機能は全クライアントに実装」「Android Compose は継続」の規則は、各クライアントの置き換え完了まで維持する。二重保守の期間を短くするため、機能追加を凍結する期間と優先順位を先に決める。

## 1. 現状の調査結果

### クライアントの規模と役割

| ディレクトリ | 対象 | 主要言語・UI | 概算行数（TS/TSX/Kt/Swift/Rs） |
| --- | --- | --- | --- |
| `frontend/` | Web | React 19 / TanStack Start / Tailwind / shadcn | 約 196,000 |
| `frontend-compose/` | Android | Kotlin / Compose Multiplatform + 共有 Kotlin 層 | 約 136,000 |
| `ios/` | iPhone・iPad・Apple Watch | Swift / SwiftUI | 約 74,000 |
| `tui/` | ターミナル | Rust / ratatui | 約 43,000 |
| `desktop-tauri/` | Linux・macOS・Windows | Tauri v2（remote React を表示する薄いシェル） | 約 11,500 |
| `client-core/` | TUI・デスクトップ共有 | Rust（通信・認証・更新） | 約 12,000 |
| `client-types/` | 全クライアント共通 | Rust（型・Shape 行・純粋関数、wasm32 対応） | 約 6,400 |
| `crates/` | 共通 | Rust（E2EE、MFM、ノイズ除去ほか） | 約 39,700 |

合計は約 46 万行（`frontend-compose` の共有 Kotlin 層を含む）。クライアント間で機能は重複しているが、実装は別物になっている。

### 現行クライアントに共通する構造

- 読み取りは Electric Shape の差分同期を backend の Shape プロキシ（`/api/shapes/*`）から購読し、書き込みは REST で行う。書き込み応答の `txid` で楽観更新を確定させる。
- 1 セッションで購読を共有する。チャンネル一覧、`channel_user`、`users` の Shape は画面ごとに増やさず、メッセージは表示中のチャンネル単位で購読する（`docs/request-design.md`）。
- 認証は OIDC Authorization Code + PKCE（Web・モバイル）と AuthZ のデバイスコード（TUI）。開発時は `X-Dev-User`。
- オフラインキャッシュはユーザー単位で分離する。Web は OPFS SQLite、Android は Kotlin 側のキャッシュ、iOS は同期キャッシュ、TUI は `client-core`。
- E2EE は `crates/zoo-crypto` ほか Rust の暗号コアを共有し、Web は wasm、Android/iOS は FFI を経由する。
- 通話は WebRTC（LiveKit／Cloudflare Realtime の SFU 併用）、AI ノイズ除去は `crates/`。Android は専用 WebView の音声エンジンと Telecom、iOS は CallKit／PushKit、Web はブラウザー API を使う。
- 通知は APNs／FCM／Web Push とサーバー側 Shape 購読を組み合わせる。Android はフォアグラウンドサービス、Telecom、PiP を持つ。iOS は Notification Service Extension と Watch アプリを持つ。
- 翻訳辞書は `frontend/src/lib/i18n/locales` が原本で、Android もビルド時に取り込んでいる。7 言語（ja/en/zh-Hant/zh-Hans/yue/ko-KR/ko-KP）。
- 管理者向け機能は原則 Web のみ。例外は設定画面の「M 管理者向け」で、Web と Android の両方に実装する。iOS、TUI、デスクトップの機能範囲はそれぞれ現行の範囲を正とする。

### NSH の現時点の対応範囲（公開ドキュメントより）

- 対象: iOS 15.0+（UIKit）、Android 8+（Android views）、macOS 14+（AppKit）、Windows 10 1809+（Win32/Direct2D）、Linux GTK 4.14+（GTK 4）、Web（HTML/CSS）、TUI（ratatui）、GPUI。
- 書き方: TSX（QuickJS + Rust エンジン）または Rust アプリ。Rust 拡張は `nshm` として組み込める。
- UI: 60 以上のヘッドレスな base コンポーネント、Tailwind 相当のクラスとテーマ、リスト仮想化、ネイティブスクロール／ナビゲーション／ジェスチャー、WebView、Video、Canvas、Shader、RichEditor、Terminal など。
- データ・環境: `fetch`（ストリーム対応）、WebView、Picker、ストレージ、i18n、アクセシビリティ、ライフサイクル、ネットワーク状態、スリープ復帰、データディレクトリ（ネイティブ）。
- 配布・セキュリティ: `nsh package`（各 OS のアプリ／APK／IPA／静的サイト）、署名付き `.nshpkg`、OTA、アプリ更新、サンドボックスと capability、`nsh-compat` による互換性の記録。
- 既存アプリへの埋め込み: iOS は `NativeShell.xcframework` の `NshAppView`、Android は `nsh.aar` の `NshView`、デスクトップは各 backend の `AppView`、Web は `createPlayer` または iframe。
- 公開されている API 一覧に見当たらないもの（**要検証**）: Push 通知（APNs/FCM/Web Push）、CallKit／Telecom／フォアグラウンドサービス、WebRTC の音声・映像取得、Keychain／Keystore などの安全な認証情報保存、PDF ビューアー、Web の Service Worker／PWA／OPFS／Web Push、Rust 側 `fetch` のストリーム読み取り。

## 2. 目標と非目標

### 目標

1. 画面・状態管理・データ取得・認証・暗号・MFM などのアプリケーション層を NSH の 1 つのコードベースへ集約し、クライアント間の重複実装を減らす。
2. 各プラットフォームのネイティブな操作感、IME、アクセシビリティ、通知、通話、バックグラウンド動作を維持する。
3. 現行クライアントと同等以上の機能・性能・安定性を、クライアントごとの受け入れ条件で確認してから切り替える。
4. 将来の UI 配信（署名付きパッケージ、AI 生成 UI など NSH の機能）を必要に応じて使える土台を作る。ただし中核機能を OTA 依存にしない。

### 非目標（今回の計画に含めない）

- backend、Electric、SFU、SDK、インフラの書き直し。
- Apple Watch アプリの NSH 化（NSH に watchOS backend がないため SwiftUI のまま残す）。
- iOS の CallKit／PushKit／Notification Service Extension、Android の Telecom／FCM／フォアグラウンドサービスなど OS 連携そのものの置き換え。
- 現行クライアントを移行開始と同時に廃止すること。既存の Compose for Android 継続方針は、置き換え完了を正式に決めるまで維持する。
- GPUI ターゲットの復活。

## 3. 目標アーキテクチャ

### 3.1 ディレクトリ案

新しい実装は既存クライアントと並べて `nsh/`（または `clients/nsh/`）に置き、既存クライアントから独立してビルド・テストできるようにする。

```text
nsh/
  core/            # Rust: 共通データ層・認証・Shape 同期・オフライン保存・通知判定
  modules/         # nshm: TSX から使う Rust 拡張（暗号、MFM、業務規則）
  ui/              # TSX: 画面、共通部品、テーマ、翻訳の読み込み
  hosts/           # ネイティブホストへの組み込み（Android AAR、iOS xcframework、デスクトップ、TUI）
  tests/           # ヘッドレス UI、結合試験、固定データの撮影用入口
  preview/         # PR 画像用の固定データ起動
```

- `client-types` と `client-core` のプラットフォーム非依存部分は新しい `nsh/core` へ段階的に移し、既存クライアントも同じクレートを参照する形に寄せる。移行中は二重実装を避けるため、既存側の挙動を「正」とする差分テストを置く。
- `crates/zoo-crypto`、MFM パーサー、ノイズ除去などはそのまま `nshm`／Rust ルートから使う。暗号を TSX で再実装しない。
- **Rust コアを持ち込めるのは Rust ルート／Rust をリンクするホストだけ**。`nsh.aar` と Swift 向け `NativeShell.xcframework` は TSX のみを実行し、アプリの Rust クレートや `nshm` を含まない。このため、モバイルは「既存ホストへ TSX を埋め込み、データ層はホスト側の既存実装を `host.call` で使う」か「NSH 単体アプリで Rust コアを使い、OS 連携をネイティブ拡張で揃える」かを最初に選ぶ必要がある。
- QuickJS 側（TSX）は画面と、ストリームを使う Electric Shape 購読・REST 呼び出しを担当する。暗号、パース、大量の純粋計算、ローカル DB は Rust 側へ寄せる。
- Rust の `fetch` は応答全体を返すため、SSE の差分購読は TSX の `fetch` ストリームを使うか、ストリーム対応の Rust トランスポートを用意するかをスパイクで決める。

### 3.2 データ層（最重要）

既存の設計文書（`docs/request-design.md`、`docs/electric-sync-requirements.md`、`docs/offline-windowed-messages.md`）の規則を NSH でも守る。

- **単一のセッション状態と購読管理**: 画面ごとに Shape を張らず、`Session` に相当する 1 つのストアが、接続・アカウント・表示中のチャンネル・可視状態から必要な購読だけを決める。Shape 本数・リクエスト数・再接続・非表示復帰・アカウント切替の監査を既存と同じ水準で行う。
- **書き込みと確定**: REST の `{data, txid}` を正規化し、楽観更新を `txid` または行 ID 照合で確定する。TanStack DB の `awaitTxId` に相当する処理を Rust／TSX のどちらに置くか決め、確定待ちと失敗の表示を分ける。
- **正規化**: `coerceElectricRow`、timestamp 正規化、`display_data.author` の扱いなど `client-types` の純粋関数をそのまま使う。
- **オフライン**: ネイティブはアプリのデータディレクトリ内のユーザー別 SQLite、Web は OPFS/IndexedDB 相当。暗号化した本文を平文キャッシュへ書かないなど既存の E2EE 規則を維持する。Web の永続化は別途スパイク。
- **ページング**: 最新 50 件からの on-demand 同期、古い方向への範囲拡張、一覧（スレッド一覧など）の 60 秒更新と cursor 拡張を既存仕様どおりに移植する。
- **入力中表示・既読・送信 ID の復元**: Android/iOS に既存の詳細仕様があるため、`Session` 層の既存業務規則を共有コアへ寄せてから UI を載せる。

### 3.3 認証・暗号・安全な保存

- Web は OIDC PKCE（S256）と更新トークン。TUI はデバイスコード（RFC 8628）。開発は `X-Dev-User`。
- NSH の TSX には Keychain／Keystore 相当の安全な保存が見当たらないため、ネイティブホストのプラットフォームブリッジ（iOS Keychain、Android Keystore、デスクトップの資格情報ストア、TUI のファイル権限）を用意する。トークン更新は 1 セッション 1 経路に集約する。
- E2EE は既存 Rust クレートを利用し、鍵バックアップ、クロス署名、再認証、端末失効の仕様（`docs/e2ee.md`）を変えない。NSH の署名付きパッケージやサンドボックスは追加機能としてのみ使い、E2EE の信頼境界を置き換えない。
- NSH サンドボックスのメモリ・時間・ノード上限が大きい画面や添付処理に影響しないか、実際の制限値を測る。

### 3.4 UI・デザイン・翻訳

- `nsh/base` のヘッドレス部品に、zoo のデザイントークンとテーマを適用する。Web の Tailwind／shadcn のトークンと Android の `AndroidDesign.kt` の数値を照合し、モバイルでは `docs/android-design.md` の余白・サイズ・文字倍率・操作領域を守る。NSH の `ios={{}}` / `android={{}}` / `desktop={{}}` と Tailwind のプラットフォーム変種で差分を一箇所にまとめる。
- レイアウトは既存の 600dp／840dp のウィンドウクラス、下部タブ／左レール、一覧と詳細の分割、TUI の 3 ペインを踏襲する。
- 翻訳は `frontend/src/lib/i18n/locales` を原本とし、ビルド時に NSH の locale 形式へ生成する（Android と同じく原本を一本化）。言語判定（`zh-TW`/`Hant`、`yue`、`ko-KP` など）と 7 言語のキー一致テストを移植する。
- MFM は共有 Rust パーサー＋ NSH のテキスト／ビュー／Canvas／WebView などの描画で全記法（数式、コード、アニメーション、絵文字、リンクプレビュー）を再現する。描画キャッシュと外部通信を本文描画から行わない既存規則を守る。
- 画像・動画・音声・PDF・絵文字ピッカー・カスタム絵文字・Emoji Kitchen・ファイル添付は、NSH の Image/Video/WebView/Picker/Canvas とネイティブコンポーネントで置き換える。PDF は OS のネイティブビューアーを再利用する案を第一候補にする。
- VoiceOver／TalkBack、日本語 IME、文字倍率 180%、ダークモード、RTL、キーボード操作をテストする。

### 3.5 プラットフォーム別の組み込み方針

| クライアント | NSH の載せ方 | ネイティブに残すもの | 主な確認点 |
| --- | --- | --- | --- |
| TUI | NSH の TUI ターゲット、または既存 ratatui に `AppView` を埋め込む | `client-core` の通信・認証・更新、デバイスコード、E2EE 鍵の扱い、バイナリ名と配布形式 | `make tui-check`、キー操作、3 ペイン、バージョン更新と `tui-v*` リリース |
| デスクトップ | NSH の AppKit／Win32／GTK 4 アプリとして単体化し、Tauri を置き換える | トレイ、メニュー、単一インスタンス、常駐、通知、自動更新、OS 資格情報保存 | 起動時間・RSS・CPU を `docs/desktop-comparison.md` と同条件で再計測、Wayland/X11 の常駐、IME |
| Android | `nsh package --target android` で別 application ID（例: `works.zli.zoo.nsh`）の単体 APK を作り、既存 `works.zli.zoo` と並存させる。埋め込み（`nsh.aar` の `NshView`）は比較用の補助案 | 単体アプリでは Telecom/ConnectionService、フォアグラウンドサービス、FCM、PiP、通話用 WebView 音声エンジン、SIP/DTMF、PDF/MediaStore、権限、OAuth リダイレクトを NSH 用のネイティブ拡張として用意する | `docs/android.md` の画面・通話・着信・端末での試験、2 アプリを同じ端末・バックエンドで比較、APK 署名・CI。まずこの検証アプリを作る |
| iOS | `nsh package` で別 bundle ID の単体アプリを作り、既存 Swift アプリと並存させる。埋め込み（`NshAppView`、TSX のみ）は補助案 | 単体アプリでは CallKit/PushKit、Notification Service Extension、VoIP 着信、Sign in with system browser、音声処理を NSH 用に用意する。Watch アプリは SwiftUI のまま残す | 実機の音声・映像・画面共有、着信応答、ロック画面、VoiceOver、App Store 審査用 entitlements |
| Web | まず React を維持。NSH の静的 Web サイトで必要機能が揃うかをスパイクし、全置換・`createPlayer` 部分埋め込み・React 維持のどれかを選ぶ | Service Worker、OPFS SQLite、Web Push、CSP、既存 E2E、Storybook、PWA | オフライン再読み込み、ユーザー別 DB 分離、WebRTC、CSP、初回表示、検索エンジン向けメタデータ |

**iOS／Android は単体の `nsh package` アプリを第一候補とし、既存アプリは残して 2 アプリ並存で検証する。** 単体アプリなら共有 Rust コアを使えるが、OS 連携のネイティブ拡張を別途用意する。既存ホストへの埋め込みは、単体アプリで埋められない OS 連携を一時的に共有したい場合の補助案とする。

**application ID の注意**: 既存 Android は `works.zli.zoo` を使うため、並存中は別 ID にする。Google Play の既存 listings は application ID を変更できないので、最終的に既存アプリを置き換えるには (a) 既存アプリと同じ ID・署名で NSH 版を後から作る（並存期間中は別 ID のベータ版で検証）、(b) 新しい listing として配布する、のどちらかを切替前に決める。iOS の bundle ID も同様に決める。

## 4. 実施フェーズ

期間は 3〜5 人の体制を想定した概算。スパイクの結果で変える。

### フェーズ 0: 技術検証（約 4〜6 週間）

既存クライアントは触らず、`nsh/` に検証用アプリを作る。目的は「NSH でできないこと」を先に確定させること。各項目に合否基準を置き、最後にクライアント別の Go/No-Go メモを書く。

1. **ビルドと開発環境**: NSH CLI と各平台 SDK を `flake.nix` の開発シェルへ追加し、`nix develop` から iOS／Android／macOS／Linux／Windows／TUI／Web のビルドと `nsh test` が通ることを確認する（AGENTS.md の開発環境規則）。
2. **共通 Rust コアの再利用**: `client-types`、`client-core`、`zoo-crypto`、MFM パーサーを `nshm`／Rust ルートから呼び、TSX から暗号・型・純粋関数を使えることを確認する。Web では wasm 経路を確認する。
3. **Electric Shape 同期**: 実際の backend と Electric に対して、HTTPS SSE の差分購読、移動（move-in/out）、再接続、txid 確定、複数 Shape の共有、既読・入力中の REST 連携を確認する。Rust の `fetch` がストリームを読めない場合は TSX 側で担う。
4. **認証と安全な保存**: iOS／Android の OIDC PKCE、更新トークン、ログアウト、TUI のデバイスコード、開発用 `X-Dev-User`。Keychain／Keystore／デスクトップ資格情報のブリッジを試作する。
5. **オフライン保存**: ネイティブのユーザー別 SQLite 保存・復元、E2EE 本文を保存しない規則、Web の OPFS／IndexedDB 相当の可否。
6. **通知・バックグラウンド**: APNs/FCM の通知受信とタップ遷移、Android のフォアグラウンドサービス／Telecom からの呼び出し、iOS の Notification Service Extension、デスクトップの通知、TUI の対象外。NSH に API がなければネイティブブリッジで実現できることを確認する。
7. **通話・メディア**: Android の既存 WebView 音声エンジンを NSH の WebView／ネイティブコンポーネントから使う、iOS の WebRTC と CallKit、SFU 切替、画面共有、ノイズ除去クレート、マイク解放。PDF・画像・動画・音声添付の表示と暗号化添付の復号。
8. **UI 基盤**: 日本語 IME、文字倍率 180%、VoiceOver／TalkBack、リスト仮想化（長い会話と 120 フレーム相当の更新）、MFM 描画、ダークテーマ、i18n 7 言語。QuickJS の性能を `--trace` と実機で測る。
9. **Web 固有**: Service Worker／PWA、オフライン再読み込み、OPFS SQLite、Web Push、CSP、iframe／`createPlayer`、既存の Playwright に相当するブラウザー試験。
10. **配布**: 既存の App Store／Google Play／Tauri リリース／TUI リリース／Web コンテナとの接続方法。署名、公証、ストア用アーカイブ、スクリーンショット撮影。

**ゲート 0**: 主要 4 項目（同期、認証、通話・通知、オフライン）が全対象プラットフォームで合格したクライアントだけ次へ進む。不合格の項目は NSH 本体への要望、ネイティブブリッジ、または対象クライアントの見送りを明記する。

### フェーズ 1: 共通コアの確立（約 6〜10 週間）

- `nsh/core` と `nsh/modules` を作り、`Session`、REST クライアント、Shape 購読マネージャー、正規化、楽観更新と txid 確定、オフライン保存、認証、通知判定、E2EE の窓口をまとめる。
- 業務規則を既存 Kotlin／Swift／TS から Rust へ寄せる。移植した規則は既存実装と同じ入力・出力になる差分テストを置く。
- 単一購読・接続数・再接続・非表示復帰・アカウント切替・E2EE の結合試験を用意する。
- 既存クライアントとの重複を避けるため、共有できるクレートは既存側も参照する形へ段階的に寄せる。

### フェーズ 2: UI 基盤・ビルド・CI（約 4〜6 週間）

- `nsh/ui` にシェル、ナビゲーション、テーマ、共通部品、翻訳生成、固定データの撮影用入口を作る。
- NSH の CI を追加する。各対象のビルド・ヘッドレステスト・撮影テスト・実機／エミュレーター試験を既存 CI と同じ条件で回し、`flake.nix` にツールと環境変数を固定する。
- 既存の PR 画像規則（`docs/pr-images.md`）に合わせ、NSH 側の固定データ起動と撮影一覧を用意する。Storybook に相当する NSH の対話テスト／カタログの扱いを決める。
- パフォーマンス基準（起動、初回描画、フレーム p95、RSS、APK/IPA サイズ）を現行クライアントと NSH の両方で測る計測スクリプトを作る。

### フェーズ 3: 縦切れパイロット（約 8〜12 週間）

機能を絞った 1 本の縦切れを、2 ターゲット（第一候補: TUI とデスクトップの開発ビルド）で動かす。既存クライアントの既定動作は変えず、オプトインのベータにする。

- 対象: ログイン（デバイスコードと OIDC）、シェル、チャンネル／DM 一覧、会話、送信・編集・削除、スレッド、リアクション、未読、下書き、オフライン復元。
- 完了条件: 既存クライアントと同じ backend に対して主要操作が動き、Shape 本数とリクエスト数が増えていないこと、撮影テストと E2E があること、日本語 IME と文字倍率で崩れないこと。

**ゲート 3**: 縦切れの品質と計測が合格し、残りの機能を波ごとに移植できる見通しが立った場合だけ本格移行へ進む。

### フェーズ 4: 機能ウェーブ（約 6〜12 ヶ月、並行可）

各クライアントの現行機能範囲を正とするパリティ表を作り、波ごとに移植・検証する。既存クライアント側の新機能追加は、移行完了まで同じパリティ表に載せる。

- **波 A（会話の中核）**: チャンネル管理、スレッド一覧、検索、通知一覧、Home／ActivityPub、翻訳、タイピング、既読、Catch Up、下書き復元、送信 ID 解決、チャンネルノート。
- **波 B（コンテンツ）**: MFM 全記法、添付、画像・動画・音声・PDF、リンクプレビュー、カスタム絵文字・アカウント絵文字・Emoji Kitchen、NSFW、Drafts、Zap、App/Bot 連携の画面。
- **波 C（設定・管理・セキュリティ）**: 設定画面（M 管理者向けは Web/Android の規則に従う）、E2EE チャンネル／DM、鍵バックアップ、クロス署名、端末失効、再認証、Labs、端末更新。
- **波 D（通話・電話）**: DM／チャンネル通話、映像・画面共有、SFU、SIP、Android Telecom／PiP／着信、iOS CallKit／VoIP 通知、デスクトップと Web の通話。
- **波 E（プラットフォーム固有）**: デスクトップの常駐・トレイ・更新、TUI のキー操作・配布、Android の共有・App Link・PDF・通知、iOS のウィジェット／Watch 連携。

### フェーズ 5: クライアントごとの切替と撤去（各 4〜8 週間）

切替順は **TUI → デスクトップ → Android → iOS → Web（ゲート通過時のみ）** を基本案とする。各クライアントで、オプトインベータ → 既定切替 → 1〜2 リリースの並行期間 → 旧実装削除の順に進める。

- 切替前にパリティ表の全項目、実機・エミュレーター、アクセシビリティ、性能、配布物を確認する。
- 旧実装削除と同じ PR で README、`AGENTS.md`（Compose for Android 継続方針など）、各設計文書、CI、撮影一覧を更新する。削除は後方互換でなくてよいが、移行済みコードが本番に出てから行う。
- TUI は `tui/Cargo.toml` のバージョンを上げ、`tui/Cargo.lock` の版もそろえる。
- Web を NSH に置き換えない判断をした場合は、その理由と対象範囲を文書化し、React を正式な Web クライアントとして残す。

## 5. 工数と体制の目安

- フェーズ 0〜3 は約 6〜8 ヶ月。
- 機能ウェーブとクライアント切替を含む全体は、3〜5 人体制でおおよそ **2〜3 年、50〜80 人月**。対象を TUI とデスクトップに絞るなら大幅に短くなる。
- 必要な役割: 共有 Rust コア／データ層、NSH UI、Android ネイティブ、iOS ネイティブ、デスクトップ／TUI、品質・CI・配布。小人数では全プラットフォームを同時に進めず、1 波ずつ直列に進める。
- 概算はスパイクと機能パリティ表の確定後に見直す。NSH の未対応機能を自前で補う量が最大の変動要因。

## 6. リスクと対策

| リスク | 影響 | 対策 |
| --- | --- | --- |
| NSH が 0.x で API が変わる | 移行中の手戻り、本番障害 | バージョンを固定し、`nsh-compat` と定期アップグレード試験を CI に置く。必要なら該当バージョンをフォークしてでも中核を守る。 |
| Push、CallKit／Telecom、WebRTC、安全な保存など NSH に API が見当たらない | モバイル・通話が成立しない | 既存ネイティブホストを残し、ブリッジとネイティブコンポーネントで接続。フェーズ 0 で実機確認してから Go を決める。 |
| TSX/QuickJS の性能不足（長い会話、MFM、通知更新） | フレーム落ち、電池・メモリ増 | 仮想化リスト、更新のバッチ化、重い処理を Rust `nshm` へ。既存と同じ条件でフレーム p95・起動・RSS を測る。 |
| 移行中の二重保守 | 速度低下、片方だけの修正 | パリティ表と担当を明確にし、対象機能を波単位で凍結する期間を設ける。共有 Rust コアを両者で使う。 |
| データ取得経路が画面ごとに増える | 接続数・リクエスト増、同期漏れ | `docs/request-design.md` の監査を NSH でも CI に置き、購読数・再接続・アカウント切替を試験する。 |
| E2EE の再実装・平文キャッシュ | セキュリティ事故 | 既存 Rust 暗号クレートをそのまま使用。TSX に鍵・暗号実装を置かず、鍵保存は OS の安全な領域へ。 |
| Android／iOS の機能とデザイン規則の漏れ | 回帰、ストア審査・実機不具合 | 既存の設計文書・実機試験・撮影テストを移行先の受け入れ条件にする。OS 権限・entitlements・通知分類を先に照合する。 |
| Web の PWA・オフライン・CSP が NSH で成立しない | Web 切替不能 | Web は最後。ゲート不合格なら React 維持または `createPlayer` の部分埋め込みを選び、全体置換を前提にしない。 |
| 開発環境・CI・配布の未整備 | ビルド不能、リリース遅延 | NSH CLI と SDK を `flake.nix` に追加し、macOS runner を含む CI と署名手順を早期に作る。 |
| 上流のサポート・ライセンス・サプライチェーン | 長期保守のリスク | Apache-2.0 と依存クレートのライセンスを確認し、固定バージョンのソースを保持。重要な不具合は上流へ報告し、修正方針を記録する。 |

## 7. 直近のアクション

1. この計画を承認し、フェーズ 0 の実施範囲と担当を決める。
2. `nsh/` に検証用ディレクトリを作り、`flake.nix` に NSH CLI と対象 SDK を追加する。
3. フェーズ 0 の 10 項目を検証課題として起票し、各項目に合否基準・対象プラットフォーム・測定方法を書く。
4. 最初のパイロット対象（TUI とデスクトップ）を決め、フェーズ 3 の縦切れの画面と操作を確定する。
5. フェーズ 0 の結果でクライアント別 Go/No-Go メモと改訂見積もりを出し、フェーズ 1 へ進むか判断する。
