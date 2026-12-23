# ZAP のネイティブ実行基盤

Android と iOS の Zoo は、公開版の HTML、CSS、JavaScript、SVG、Canvas、WebGL を専用 WebView で実行する。事前にビルドした React や Vue のファイルも同じ形式で登録できる。Web では版管理とモバイルへの起動案内を提供する。TUI の `zap [APP_ID]` は Web の案内を開く。

## パッケージ形式

`sdk/pack-zap.mjs` にマニフェスト、ビルド成果物のディレクトリ、版のラベル、出力先を渡す。

```sh
node sdk/pack-zap.mjs examples/zap-field-atlas/manifest.json examples/zap-field-atlas/bundle 1.0.0 /tmp/field-atlas.json
node sdk/pack-zap.mjs examples/zap-budget-studio/manifest.json examples/zap-budget-studio/bundle 1.0.0 /tmp/budget-studio.json
```

| フィールド | 内容 |
| --- | --- |
| `manifest.api` | `2` |
| `manifest.entry` | バンドルに含まれる空でない `.html` ファイルへの相対パス |
| `manifest.scopes` | レビュー対象のホスト権限 |
| `manifest.origins` | `network` が必要とする HTTPS オリジン。最大8件 |
| `manifest.bytes` | base64 復号後のファイルサイズの合計。最大4 MiB |
| `manifest.sha256` | パスの ASCII 昇順で、ファイルごとに `path + LF + lowercase_sha256(decoded_bytes) + LF` を連結した UTF-8 文字列の SHA-256 |
| `files` | 相対パスをキー、標準のパディング付き base64 を値とする最大256ファイル |

個々のパス要素は ASCII 英数字と `.`、`_`、`-` で最大64文字。パス全体は240文字まで。`.` と `..` はパス要素に使えない。登録要求は最大6 MiB。ファイルの MIME 型は拡張子から決める。WebView は同梱の HTML、CSS、JS、JSON、SVG、画像、フォント、MP3、MP4、Wasm を扱う。HTML から参照するアセットはアプリのビルド時に同梱し、相対 URL を指定する。サーバーは登録時、各端末は起動時に全ファイルとハッシュを照合する。保存する版は作成後に変更できない。App ごとに公開状態を問わず最大64版を登録できる。上限に達すると登録 API は HTTP 409 を返す。公開するたびに新しい公開 ID を発行する。公開停止では版 ID と公開 ID の両方が現在の公開と一致することを確認する。

[野外観測アトラス](../examples/zap-field-atlas) は SVG の等高線地図、Canvas のアニメーション付き観測地点、調査区タブ、端末への記録、起動 QR を備える。[会議予算スタジオ](../examples/zap-budget-studio) は参加人数と会場プランに連動する SVG の内訳、見積もりの保存、Zoo の表示名とタイムライン共有、Lilac 決済の案内を備える。どちらもホストのライト・ダークに追従する。

### 同梱した JSON と Wasm を読み込む

`window.zap.readAsset` にバンドルのルートからのファイル名を渡す。端末は検証済みのファイル一覧と完全一致する `.json` と `.wasm` だけを読み込み、Bridge が `Response` を返す。ページの階層にかかわらず同じパスを使う。未登録のパス、外部 URL、対象外の形式は `ZAP_INVALID_ASSET` になる。ネットワーク権限は不要で、プレビューでも利用できる。WebView の CSP は同梱ファイルを含めて直接の `fetch` を禁止する。

```js
const data = await (await window.zap.readAsset({ path: "assets/data.json" })).json();
const wasm = await window.zap.readAsset({ path: "assets/module.wasm" });
const { instance } = await WebAssembly.instantiate(await wasm.arrayBuffer());
```

## 端末向け API テスター

[ZAP API テスター](../examples/zap-api-tester) は Android と iOS の Zoo で公開 Bridge の全操作を個別に試せる検証用ミニアプリ。実行ログに直近30件のイベント、応答やエラー、操作にかかった時間を表示する。同じ WebView 内でサブページに移動してもログを確認できる。画像・クリップボード・位置情報・OAuth コードは、件数や受領の有無などを記録する。

```sh
node sdk/pack-zap.mjs examples/zap-api-tester/manifest.json examples/zap-api-tester/bundle 1.0.0 /tmp/zap-api-tester.json
```

[登録から公開まで](mini-apps.md#登録から公開まで)に従い、検証用の App として登録する。プレビューではナビゲーション、表示、一時ストレージなどを確認できる。権限付きの操作は公開版に同意して開き、「認証・権限」の `authorize` で対象スコープを許可してから試す。

- ナビゲーションはサブページの `via` とクエリ、戻ったときの履歴を確認する。Zoo を背景に送り復帰して `hide` と `show`、端末のテーマ変更で `appearance` を確認する。
- 通信先は入力欄から変更できる。同梱マニフェストには `https://example.org` が宣言されている。この既定値では GET とアップロード・WSS が拒否された場合の応答を確認できる。アップロードと WSS の成功も試すには、合成 PNG の POST と短いメッセージへの応答を受け付ける管理下の公開 HTTPS/WSS を用意する。HTTPS オリジンをマニフェストに追加して再パッケージ・公開し、HTTPS と WSS の入力欄に各エンドポイントを指定する。拒否用の `example.net` は宣言から外した状態で確認する。
- `login` は App に登録した HTTPS コールバックを入力する。端末で生成した S256 チャレンジを渡し、短命なコードが返ることを確認する。テスターはコード交換を行わない。
- `share` はリンク、QR、チャンネル、タイムラインを個別に試せる。投稿先には検証用のチャンネル・アカウントを使う。QR をスクリーンショットに保存して `scanCode` の入力に使える。`requestPayment` は未接続環境で `ZAP_PAYMENT_UNAVAILABLE` を返すことを確認する。
- 「直接通信の遮断を確認」は、Bridge を介さず `fetch`、`WebSocket`、`RTCPeerConnection` を呼び、応答やインスタンス生成が拒否されるか表示する。オンラインの端末で行う。`fetch` は対象の接続先についてブラウザーから強制適用された `connect-src` 違反が通知され、取得に失敗した場合だけ PASS とする。応答を受け取れば FAIL、DNS・TLS エラーや時間切れなど遮断を裏付ける通知がない場合は判定不可とする。Bridge の `request` はサーバー経由のため端末の疎通確認には使えない。WebSocket と WebRTC は API が無効なら PASS、生成できれば FAIL、それ以外の生成エラーは判定不可とする。

## Bridge

Web と API を別オリジンで運用する場合は、バックエンドの `ZOO_WEB_BASE_URL` に公開 Web の HTTPS オリジンを設定する。Android と iOS はバンドル取得時の `web_origin` を使って共有リンクと QR コードを作る。未設定時は同一オリジン構成として、端末に設定された接続先を使う。パス付き URL などの無効な設定値は起動時に警告し、同じ既定の接続先を使う。Web の起動ボタンから端末へ遷移するときは、端末が接続中の API オリジンと一致することを確認する。本番・Preview での設定は `Zli-UoA/zoo2-infra` の Deployment で管理する。

`window.zap` の [TypeScript 型](../sdk/src/zap.ts) を SDK が提供する。各操作は Promise を返し、`on` は購読解除関数を返す。

| 操作 | 契約 |
| --- | --- |
| ナビゲーション | 同梱 HTML を開く。通常の相対リンクと `navigateTo` は履歴に追加する。`redirectTo`、`reLaunch`、`switchTab` は現在の履歴を置き換える。アプリ内の戻るボタンと端末の戻る操作は WebView の履歴を使う。 |
| 表示 | タイトル、ナビゲーションバーの色、確認、選択、ローディングをホストで扱う。色・言語と前面状態はイベントで知らせる。 |
| ストレージ | 接続先・利用者・アプリごとに JSON を最大128 KiB 保存する。キーは96 UTF-16コード単位まで。公開版をまたいで残る。プレビューは専用のメモリー上に保存する。 |
| ネットワーク | `request`、`uploadFile`、`downloadFile` は HTTP を、`connectSocket` は短い WSS の送受信をサーバーに委ねる。HTTP の本文は base64 で最大256 KiB。WSS は送受信それぞれ最大8件、1件あたり32 KiB。受信上限（`receive`）にはテキストとバイナリの両方を数え、テキストだけを返す。Ping と Pong は件数に含めない。送信する `messages` 配列は JSON エスケープを含め384,000バイトまでで、最長10秒で切断する。 |
| 認証・権限 | 公開版への同意に加え、`authorize` で操作ごとの権限を確認する。許可すると `true`、利用者が断ると `false` を返す。未宣言の権限や確認画面の競合はエラーになる。`login` は事前登録した HTTPS のコールバックと S256 PKCE に対する短命な OAuth コードを返す。 |
| Zoo との連携 | `share` はリンク、QR、チャンネル、タイムラインに対応する。本文は UTF-16 コード単位でチャンネル280、タイムライン500まで。タイムラインは改行・起動リンクを含む全体で1,000 Unicode コードポイントまで。超過時は投稿確認前に `ZAP_INVALID_ARGUMENT` を返す。投稿前に宛先と本文を確認する。`notify` は Zoo の前面で知らせる。 |
| 端末 | 画像を選ぶ、表示する、選んだ画像からコードを読む、端末情報を得る、現在地を得る、クリップボードにアクセスする、短く振動させる。権限が必要な操作には OS の許可も適用する。 |
| Lilac | `requestPayment({ intentId })` は接続先を構成するまで `ZAP_PAYMENT_UNAVAILABLE` を返す。金額、通貨、受取先は支払い意図の作成時にサーバーで決定する。接続後は Zoo が承認画面を表示し、冪等キーで支払いを実行する。 |

Android の `scanCode` は最大12 MiB の画像を端末内で読み取り、最長辺2048画素以内に縮小して解析する。元画像は最大約6,700万画素。Bridge に返すのは認識した文字列で、`chooseImage` が返す画像の上限は256 KiB。

## 実行時の境界

- Android は System WebView 152 以降で起動ごとにランダムな HTTPS 仮想オリジンを割り当てる。ブラウザー層の Connection-Allowlist で同一オリジンだけを許可し、WebRTC とリダイレクトを禁止する。WebView のネットワーク、ファイルとコンテンツ URI、混在コンテンツ、複数ウィンドウを無効にする。同じオリジンにある検証済みアセットへの GET だけをネイティブで応答する。Bridge はメインフレームと仮想オリジンを照合する。
- iOS は起動ごとにランダムなホストを割り当てる。非永続のデータストア、`WKURLSchemeHandler`、`WKContentRuleList`、ナビゲーションデリゲートを組み合わせる。Bridge はメインフレームと検証済み HTML の URL を照合する。メディアキャプチャは WebView で拒否する。
- 両 OS はホストが付ける CSP で接続、外部スクリプト、フレーム、フォーム送信、Worker を拒否する。ホストの文書開始スクリプトは WebRTC と WebSocket などのコンストラクターを無効にする。OS と WebView の更新時には境界を再検証する。
- サーバーは通信前に現行公開版、有効なインストール、利用者本人の版同意、宣言したオリジンを再確認する。外部への接続先には DNS で確認した公開 IP を用いる。リダイレクト、プロキシ、Zoo の認証ヘッダー転送は無効。同意確認のトランザクションは外部通信前に閉じる。
- 実行済みのパッケージは復帰時と権限を使う操作の前に公開状態を再確認する。常設接続やポーリングは設けない。配信済みアセットと計算の上限は WebView と OS の管理範囲にある。

### 外部通信の同時実行数

ZAP の HTTPS と WSS はバックエンドのプロセスごとに同じ枠を使う。全体で16件、利用者ごとに4件、App ごとに4件まで同時に処理する。いずれかの上限に達すると、空きを待たずに HTTP 429（`rate_limited`）を返す。処理が終わると枠を解放する。

サービス全体でこの上限を守るには、ZAP の外部通信を処理するバックエンドを同時に1プロセスだけ稼働させる必要がある。カウンターはメモリ上にあり、再起動するとゼロから始まる。ローリング更新で旧版と新版が重なる場合も含め、同時に N プロセスが処理すると、全体で最大 16 × N 件、同じ利用者または同じ App で最大 4 × N 件まで処理できる。複数プロセスでサービス全体の上限を固定するには、プロセス間で枠を共有する仕組みが必要になる。

## 開発時の検証

バックエンドは `cargo test --manifest-path backend/Cargo.toml --test apps_test zap_` で版管理、同意、未宣言スコープ、拒否オリジンを検証する。Android は [Android 版](android.md#ビルド) の単体テスト、lint、API 36 エミュレーターを使う。iOS は [iOS 版](../ios/README.md) の Xcode とシミュレーターを使う。Web はカタログ、起動案内、管理画面の Storybook を使う。

Android WebView 133 の確認では、空のサブフレームに文書開始スクリプトが反映されないことがあった。Android ランタイムはこの世代ではバンドルを開かない。macOS WebKit の診断では、空のサブフレームとインラインのサブフレームで Bridge のネットワーク API 無効化を確認した。

[API テスター](#端末向け-api-テスター)の直接通信の診断対象はメインフレーム。Android の System WebView 152 以降と iOS の実機では、空のサブフレームと `srcdoc` のサブフレームについても、WebRTC と外部通信の遮断を別途確認する。[Chromium の対応状況](https://groups.google.com/a/chromium.org/g/blink-dev/c/rFiZF7fPIv4)
