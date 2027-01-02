# NSH クライアントの検証手順と結果

最終更新: 2027-01-02。機能の可否は [nsh-parity.md](nsh-parity.md)、実装の説明は [nsh/README.md](../nsh/README.md) を参照してください。

## 自動チェック

| コマンド | 結果 |
| --- | --- |
| `cd nsh && nsh check` | 型エラーなし |
| `cd nsh && nsh test` | 324 テストすべて成功（ヘッドレステスト。Electric 16・ロケール一致 1 を含む） |
| `nix develop -c make nsh-tui-test` | 24 テストすべて成功（NSH 0.12.0 の `--target tui`、インメモリーターミナル） |
| `make tui-check` | client-core と TUI の fmt・clippy・テストが成功 |
| `nix develop -c bash -c 'cd nsh && nsh package --target web'` | 成功。16.3 MB、アプリ JS 1,319,432 bytes（1,288.5 KB、`app.0b36469910.js`・`host.7d5bad54de.js`、NSH 0.12.0） |
| `nix develop .#android -c make nsh-android-build` | 成功。APK 56,304,964 bytes（SHA-256 `7b5a2cfcfb0b489c849a3306d9ef10a412e547562b6aa5b0b5f5eb61176b6beb`、arm64-v8a / armeabi-v7a / x86_64、NSH 0.12.0、アプリ JS 1,300,320 bytes） |

APK の権限（`aapt2 dump permissions`）:

```text
INTERNET
ACCESS_NETWORK_STATE
POST_NOTIFICATIONS
RECORD_AUDIO
CAMERA
MODIFY_AUDIO_SETTINGS
REQUEST_INSTALL_PACKAGES
USE_BIOMETRIC
```

`nsh test --target web` は `modules` のテスト用スタンドインを Web ターゲットでは使えないため、ブラウザーの実動作は下のブラウザー検証で確認しました。

## リリース・自動更新・Web 配信（2027-01-01）

- `nsh/nsh.json` に `updater.url`（固定のプリリリース `nsh-updater` の `latest.json`）・`publicKey`・`packages.roots` を追加し、初回リリースから OTA パッケージと shell 更新を受け取れるようにしました。
- `nsh/src/updater.ts` と `nsh/settings/UpdaterSettings.tsx` を追加しました。設定画面の「更新」で現在の shell / OTA パッケージ / NSH runtime、自動確認、手動確認、進捗、再起動・終了時インストールを表示します。確認は OTA パッケージを優先して自動ダウンロードし、次回起動で適用します。パッケージがないときは shell 更新を確認して終了時または確認付きの再起動で適用します。起動 30 秒後・6 時間ごと・前面復帰時（前回から 15 分経過時）に確認し、Web・TUI・開発ビルドでは無効です。テスト: `src/updater.test.ts` 8 件、`test/updater.test.tsx` 4 件（OTA の確認・ダウンロード・再起動確認、shell の終了時インストール、日本語の署名エラー表示、通常の App では開発実行時に非表示、起動タイマーの開始・破棄、SIP 通話中の再起動無効化）。
- `ci-nsh.yaml`（PR / merge queue / main で `nsh check`・`nsh test`・Web パッケージ・TUI テスト）と `cd-nsh-release.yaml`（main の version/build 更新で `nsh-v<version>` と固定のプリリリース `nsh-updater` を公開。`verify_only` でビルド・署名・manifest のみ検証）を追加しました。merge queue と automerge gate の対象に `ci-nsh` を追加しました。
- 署名鍵は zoo2-infra の sops（`github/zoo2-nsh/*.sops.yaml`、PR #285）を正本とし、GitHub の `nsh-release` Environment に Secrets を登録しました。公開鍵は `nsh/keys/` と `nsh/nsh.json` に置いています。
- Web は既存 frontend のイメージ（`infra/Dockerfile-frontend-deploy` の `nsh-web` stage）で `nsh package --target web` を実行し、同じ nginx の `/nsh/` で配信します。`/nsh` のリダイレクト、Service Worker の scope、CSP、セキュリティヘッダーを `infra/frontend-nginx.conf` に追加し、`ci-frontend.yaml` の container ジョブで確認します。`image-plan.mjs` は `nsh/`・`client-types/`・`crates/zoo-components/` の変更も frontend イメージの再ビルド対象にしました。
- 第1回レビュー対応: `cd-nsh-release.yaml` の manifest 生成で成果物を絶対パスで渡すようにし、公開済み `latest.json` の version/build と比べて巻き戻しと build の再利用を拒否するようにしました。`workflow_dispatch` に `reuse_assets` を追加し、`nsh-v<version>` の作成後に manifest の公開だけが失敗した場合も既存成果物から manifest だけを再生成・公開できます。`/nsh` は相対 URL の `/nsh/` へ 301 で転送し、`/nsh/` と `/nsh/index.html`・`manifest.webmanifest` は `no-cache`、content hash 付きファイルは `immutable`、存在しないファイルは 404 にしました。SIP の呼び出し中・着信中・通話中も再起動を無効にし、自動更新のタイマーと前面復帰時の確認をログイン状態から切り離して起動直後から動くようにしました。テスト: `src/updater.test.ts` 8 件、`test/updater.test.tsx` 4 件（起動タイマーの開始・破棄、SIP 通話中の再起動無効化を含む）、ローカルの frontend コンテナで相対リダイレクト・404・キャッシュヘッダーを確認。
- 第2回レビュー対応: 巻き戻し防止の比較を `.github/scripts/nsh-release-version.py` にまとめ、`release` ジョブでも公開直前に最新の manifest を取得して比較するようにしました。失敗したジョブだけの再実行でも古い版を公開できません。チャネルや manifest の確認は、リリースが存在しないことを示す HTTP 404 や、存在するリリースの assets に `latest.json` がないと確認できたときだけ比較を省略し、通信障害・API エラー・取得失敗時は公開を中止します。テスト: `python3 .github/scripts/nsh-release-version.test.py` 11 件（semver 比較、巻き戻し・build 再利用の拒否、404 と取得エラーの区別、manifest 取得失敗、`null` などオブジェクト以外の manifest の拒否を `main` 経由で確認）。
- 検証: `nsh check` 型エラーなし、`nsh test` 284 テスト成功、`make nsh-tui-test` 24 テスト成功、Web パッケージ 16.3 MB（アプリ JS 1,300,320 bytes）。ローカルの Docker で frontend イメージをビルドし、`/nsh/` の配信と CSP・キャッシュヘッダー、`/nsh` の相対リダイレクト、欠落ファイルの 404、content hash 付きファイルの `immutable` を確認しました。実 GitHub Releases を使った自動更新の実機・エミュレーター確認と macOS / Windows / iOS は未実施です。

チャンネル一覧の改善は、セクション・テーマトピックのフォルダ・探索候補・並び替え・メンバー数・スレッド一覧の応答の単体テスト（[src/channelList.test.ts](../nsh/src/channelList.test.ts)、7件）と、NSH のヘッドレス UI（Pinned / テーマトピックの最長プレフィックスのフォルダ / DMs の並びと開閉状態の端末保存・再起動後の復元、All / Unread / Threads の切り替え、スレッド一覧の続きの読み込みとチャンネル・スレッドを開く操作、チャンネルブラウザーの検索・並び替え・メンバー数・アーカイブ表示・参加・失敗表示・開いて閲覧）で確認しました。コンポーネントは `nsh/chat/`（チャンネル一覧・行・ブラウザー・作成）・`nsh/calls/`（通話バー・着信）・`nsh/sip/`（SIP 管理）に分割し、`AppView.tsx` の行数を約 2.3 万行から約 2.1 万行に減らしました。

## NSH 0.1.1 の不具合修正（2027-01-02）

- サイドバーの All / Unread / Threads の選択を `zoo.nsh.channelSidebar.v1` に保存するようにしました。狭い画面ではチャンネルを開くとサイドバーがアンマウントされるため、戻ったときと再起動後に選択が All へ戻っていました。保存値の読み込み前に押したタブは保存値で上書きせず、同じ値（既定の All など）を明示的に押した場合も保存します。テスト: `keeps the sidebar filter after opening a channel on a narrow screen`、`restores the saved sidebar filter on restart`。
- アプリをバックグラウンドから復帰したとき、実行中の Shape 接続の停止した要求を中断し、現在の handle / offset と読み込み済みの行を保ったまま即座に再試行する `ShapeStream.reconnect()` / `reconnectShapeStreams()` を追加し、`AppView` の前面復帰 effect から `Session.reconnectShapes()` を呼ぶようにしました。`AbortSignal` を無視する fetch でも再試行が待たされないよう、要求を wake / abort と競合させ、遅れて返った古い応答はプロトコル状態へ反映しません。応答直後に reconnect が入っても、プロトコル状態へ反映済みの batch は `onBatch` へ渡してから再接続します。実行中の履歴取得も `ShapeStream` の `onReconnect` で中断して `loadingOlder` を戻し、現在のカーソルから取り直します。テスト: `ShapeStream reconnects a suspended request without losing the snapshot state`、`reconnectShapeStreams wakes every active stream`、`ShapeStream reconnect retries immediately when a suspended fetch ignores abort`、`ShapeStream applies a batch that resolved just before reconnect`、`reconnects an active channel's message stream when the app returns from the background`、`retries an in-flight older page fetch when the app returns from the background`。
- メッセージ一覧の上端に近づいたとき、既存のアクティブな `messages` Shape 接続（同じ handle / offset）の subset snapshot で古い親投稿を 50 件ずつ追加取得するようにしました。`deleted_at IS NULL AND parent_id IS NULL AND created_at <= $1 AND (created_at < $1 OR (created_at = $1 AND id < $2))` / `created_at DESC, id DESC` / `subset__limit=51` でページを取得し、先頭 50 件を通常一覧へ `supplementalMessageIds` に入れずに表示します。51 件取れなければ終端として `messagesHasOlder` を下げ、チャンネル切り替え・`stopSubscriptions`・Shape のリセットでは履歴のカーソルと状態を消します。接続数・Shape は増やしません。取得中に live で編集・削除された行は、delete のキーと update の差分を操作ごとに `txids` 付きで保持し（changes_only の snapshot がまだ保持していない行は `ShapeBatch.ignoredUpdates` として行値と `txids` を通知）、応答の `metadata` と照合して snapshot に含まれない未反映の操作だけを時系列に適用します。delete は行を除き、update は差分を page の行へ重ねます。反映は 1 ページ分まとめて `rebuildMessages` / `schedulePersist` します。テスト: `loads older messages with the active shape connection's subset snapshot`（同じ `created_at` の行を含む keyset、重複・追加取得なし、`subset__where` / `subset__order_by` / `subset__limit` / `subset__params` と表示を確認）、`overlays live edits and drops live deletes while an older page was loading`、`keeps the snapshot's newer edit when an older edit arrives during the history fetch`、`retries an in-flight older page fetch when the app returns from the background`。
- 履歴の keyset は `created_at <= $1` の範囲条件を先頭に付けて既存の部分インデックス `idx_messages_root_history (channel_id, created_at DESC, id DESC) WHERE parent_id IS NULL AND deleted_at IS NULL` の開始位置を使えるようにしました。実行計画の測定は、ローカルの Docker `postgres:16-alpine`（PostgreSQL 16.15）に最小の `messages` テーブルと上記の索引を作り、`VACUUM ANALYZE` 後に `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)` で行いました。クエリは `SELECT * FROM messages WHERE channel_id = $1 AND deleted_at IS NULL AND parent_id IS NULL AND created_at <= $2 AND (created_at < $2 OR (created_at = $2 AND id < $3)) ORDER BY created_at DESC, id DESC LIMIT 51`。
  - データ: 対象チャンネル `c1` の生存した親投稿 N = 300,000 / 1,000,000 件（1 ms ごとに 1 件）、`2026-01-01 00:00:00.500` に同時刻 512 件の集中、0.1N 件の返信（`parent_id` あり）、0.1N 件の削除済み行だけを持つ `c_deleted`、0.1N 件の別チャンネル `c2`（テーブル合計 390,512 / 1,300,512 行）。カーソルは新しい順に深い位置（残り約 20% の行がある `created_at = base + N/5 ms`、id `m000060000` / `m000200000`、残り約 10% の位置も同様）と、同じ時刻の集中部分（`b000256`）・既存チャンネルの最古（空結果、`m000000001`）・削除済みだけのチャンネル（閲覧不可相当、0 行）を試しました。
  - 深いページ（残り約 20%）: 両規模とも Index Scan、Index Cond は `channel_id = $1 AND created_at <= $2`、返却 51 行・loops 1・Filter 除外 1 行・Heap Fetches 0・shared hit 5（初回の 100 万行は shared hit 1 + read 4、再実行は hit 5）。初回 / 再実行の計画時間と実行時間は、30 万行 0.506 / 0.552 ms・0.309 / 0.306 ms、100 万行 0.674 / 0.550 ms・0.355 / 0.321 ms。残り約 10% の位置も両規模 Index Scan で返却 51 行・除外 1 行・5 ブロック前後（実行 0.316〜0.328 ms）。
  - 偏った分布（同時刻 513 行、カーソル `b000256`）: 両規模とも Index Scan で返却 51 行・Filter 除外 258 行・Heap Fetches 0・shared hit 10（100 万行の初回だけ hit 9 + read 1）、計画 0.537〜0.596 ms、実行 0.336〜0.378 ms。同じ時刻で id 境界より前の行を除外するため、Index Scan の探索量は同時刻グループの行数 T に依存します。
  - 残り行数 R のスイープ: カーソルより古い行が R = 10, 50, 100, 200, 500, 600, 700, 800, 900, 1,000, 1,100, 1,200, 1,400, 1,600, 1,800, 1,850, 1,900, 1,950, 1,990, 2,000, 4,000, 8,000, 16,000, 32,000, 64,000, 128,000, 256,000（100 万行は 512,000 も）になる位置を両規模で測りました。大部分は Index Scan で 51 行（T の除外を含む）でしたが、30 万行の一部の点（R = 1,000〜1,600 と 1,800）では planner が Bitmap Heap Scan + top-N Sort を選び、カーソルより古い行をすべて読んでから 51 行を選びました。最大は R = 1,800（同時刻の 512 行を含む 2,312 行を読み、52 ブロック、実行 6.189 ms）で、R = 1,850 以降と 100 万行の全測定点では Index Scan（51 行、T の除外を含め最大 309 行）でした。したがって最悪時の探索上限は、Index Scan のとき `O(log N + 51 + T)`、Bitmap Heap Scan + Sort のとき `O(log N + R + T)` 行の読み取りと top-N の 51 行分の作業領域（R はカーソルより古い残り行数、T は同時刻の行数）です。このデータで観測した最大読み取り行数は 2,312 行で、N の増加に比例した読み取りはありませんでしたが、planner が Bitmap を選ぶ範囲は統計・コスト設定に依存するため、本番の統計でも同じ上限式で確認する必要があります。
  - 空の結果（既存チャンネルで最古の行より前）: 両規模とも Index Scan で返却 0 行・loops 1・除外 1 行・shared hit 4、実行 0.049〜0.084 ms。削除済みだけのチャンネル: 返却 0 行・Filter 除外 0 行・shared hit 3、実行 0.049〜0.075 ms。
  - 連続実行（`pgbench -n -c 1 -t 30`、深いページ、SQL 往復込み）: 30 万行 p50 / p95 / 最大 0.132 / 0.183 / 2.009 ms、100 万行 0.125 / 0.147 / 2.012 ms（失敗 0）。8 同時（`-c 8 -j 8 -t 30`、各 30 取引・合計 240 サンプル）: 30 万行 p50 / p95 / 最大 0.260 / 0.370 / 2.434 ms、100 万行 0.264 / 0.370 / 2.457 ms（失敗 0）。初回を含む最初の取引だけ約 2 ms で、以後は安定しました。
  - 測定は最小スキーマのローカル DB で、本番の列・トリガー・Electric プロキシ・ネットワーク遅延は含みません。条件なしの `created_at <= $1` を外したクエリは 30 万行で Index Only Scan が 299,001 行を除外（3,219 hit・18.021 ms）、100 万行で BitmapOr + top-N Sort が 999 行を 32 kB ソート（21 hit + 10 read・2.925 ms）だったため、範囲条件を付けています。
- 初回の履歴カーソルは、最初の `upToDate` までに `seen` へ入った全投稿ではなく、初回の subset snapshot batch 自体（`ShapeBatch.snapshot`）の行数と最古の行から確定するようにしました。初回 snapshot に `up-to-date` がなく、その間に Threads から古い親投稿を個別取得しても、最新 50 件の続きからページングします。テスト: `builds the initial history cursor from the initial snapshot, not a thread fetched before up-to-date`。
- subset snapshot の `metadata`（`xmin` / `xmax` / `xip_list` / `database_lsn`）と live の `txids` / `lsn` / `global_last_seen_lsn` を `ShapeState` で追跡するようにしました（`client-core/src/electric/shape.rs` と同じ判定）。snapshot に含まれる古い txid の live 更新は、履歴取得中（応答前に届いた操作を `metadata` と照合）でも取得後でも適用せず、古い本文への巻き戻りを防ぎます。履歴・スレッド・範囲外リンクの subset snapshot も `recordSnapshot` で記録します。テスト: `ShapeState ignores live changes already included in a subset snapshot`、`ShapeStream records subset snapshot metadata and drops stale live updates`、`overlays live edits and drops live deletes while an older page was loading`（履歴 snapshot に含まれる古い txid の遅延更新を無視し、新しい txid は反映することを追加）。
- スレッドの subset snapshot に含まれる論理削除済みの返信は、snapshot のキーを `recordSnapshot` で記録したうえで、保持中の `messageRows` / `supplementalMessageIds` / `seen` / `keys` と送信待ちから削除するようにしました。live の削除が届く前にスレッドを開いても古い返信が残りません。テスト: `removes a held reply when the thread subset reports it deleted`。
- 401 後の認証更新待ちを `ShapeStream.reconnect()` の wake 対象にし、`networkRuntime` の共有 `refreshPromise` で認証更新を合流させました。前面復帰時は Shape の再接続と同時に送信前の discovery 待ちだけを中断（`interruptAuthRefresh`）し、待っていた要求は同じ `refreshPromise` の新しい試行へ引き継ぎます。discovery 待ちは 15 秒でタイムアウトしますが、refresh token の交換を送信した後は中断・タイムアウトせず応答を受け取って保存し、ローテーション後の token を失わないようにしました。refresh token を交換へ送る前に `claimRefreshToken` で保存済み auth の照合と印（`refreshTokenUnknown`）の書き込みを、セッション識別子ごとの交換ロック（Web Locks。交換が終わるまで保持し、別セッションの更新とは競合しない）と保存ロック（ローカルキューと Web Locks）の 2 段で排他します。別タブの起動時に結果不明の印を読み込んだ場合は `recoverRefreshAuth` で交換ロックの解放を待ってから保存先を再確認し、同じセッションの新しいトークンなら採用、印が残っていれば再ログインへ移ります。交換待ちのタブが保存先の消失（`empty`）を検出した場合は、再認証用の印が残っていれば先に保存されたキャッシュを書き換えず、別キーの待機タブ入力を `mergeReauthCache` で統合し、同じキーの異なる下書き等は待機タブのメモリーへ退避してログイン画面へ移ります（同じユーザーの再ログイン時、そのタブで再ログイン前の入力が復元されます）。印がなければ（別タブの明示的なログアウト）キャッシュを書き戻さず削除してログイン画面へ移ります。既に印がある・別セッションに変わった・保存できない場合は交換を開始せず、送信中の停止・クラッシュや再起動後も古い token を自動再送しません。別タブが同じセッションの新しいトークンを保存済みなら交換せずにその認証情報を採用し、中断・タイムアウト・セッション変更で送信しなかった場合は保存した印を戻します。結果が不明になった場合はセッション識別子付きで記録し、キャッシュと下書き・送信待ちを保存して auth を消去し、SIP を切断してログイン画面へ移ります。本人確認前で `cacheUserId` がない場合も既存の `reauthCacheKey` を引き継いでキャッシュを保持し、本人確認失敗の画面やログアウト画面からのログアウトでも同じキーを削除します。キャッシュに入らない DM・暗号化チャンネルの下書き・送信待ちは同じ起動中の再ログイン用にメモリーへ退避し、同じ接続・ユーザーで復元します（別ユーザーでは破棄）。永続化しない DM・暗号化チャンネルの下書き等がある場合は、ログイン画面の通知でアプリを再起動するまでのみ保持されることを伝えます。本人確認中に再び認証更新が結果不明になっても、既存の復元用キーと退避済み入力を保持します。再ログインでは保存したキャッシュキー（`zoo.nsh.reauth.cache`）が同じ接続・ユーザーのときだけキャッシュを復元し、別ユーザーなら旧キャッシュを削除します。起動時に結果不明の印が残っていた場合もログイン画面へ移り、印を消してキャッシュは保持します。再ログインで新しい auth を保存してから本人確認（`/api/users/me`）が終わる前に終了した場合も、復元または破棄を決めるまで `zoo.nsh.reauth.cache` の印を保持し、次回起動時に同じ接続・ユーザーのキャッシュを復元します。`refreshAccessToken` は送信前にだけ `AbortSignal` を使い、`tokenRequest` へは signal を渡しません。`saveAuth` も同じ排他区間で呼び出し順に保存し、削除時は同じ `sessionId` ならローテーション後のトークンでも旧セッションとして削除します。保存先が削除・別セッションに切替済みなら `false` を返します。保存に失敗した場合はローテーション後の認証情報をメモリーへ反映せず、旧 token を結果不明として扱います。更新結果の保存中にログアウトやアカウント切替が済んだ場合は、保存完了後にもメモリー上のセッション一致を確認して更新結果を反映しません。テスト: `ShapeStream reconnect interrupts a pending unauthorized refresh`、`hands interrupted pre-send discovery waiters to a new refresh attempt`、`finishes and saves a sent refresh token exchange despite interrupt`、`does not resend a refresh token after the exchange result becomes unknown`、`does not resend a refresh token rejected with a transient HTTP error`、`does not adopt or resend a rotated token when saving it fails`、`does not resend a persisted unknown refresh token after restart`、`does not restore a refresh result after logout or account switch while saving`、`does not send a refresh request when the in-flight marker cannot be saved`、`does not send a refresh request when another tab already marked the token unknown`、`adopts a token already refreshed by another tab without sending`、`releases the refresh token marker when a pre-send claim is interrupted`、`redirects to sign in and restores cached drafts and pending sends when token refresh is temporarily unavailable`、`redirects to sign in and restores cached drafts and pending sends when token refresh times out with HTTP 408`、`shows sign in after restart with an unknown refresh token and restores cached state on sign in`、`keeps the reauth cache across a restart before the new login is confirmed`、`logs out locally with an expired token and removes the cached state`、`waits for another tab's token exchange and adopts its saved result`、`keeps the existing reauth cache key when refresh becomes unknown before user restoration`、`removes the preserved reauth cache when logging out from the identity failure screen`、`logs out locally when token refresh is rejected during logout`、`bounds the wait for a hanging token refresh during logout`、`keeps preserved DM inputs when reauth runs again before restoration`、`moves to sign in with preserved inputs when another tab emptied the stored auth`、`does not write cache back when another tab logged out`、`does not wait for an old session's abandoned refresh after login`、`claims a refresh token once across tabs and removes rotated auth after logout`。
- トークン失効後のオフラインでログアウトしても、端末削除・Push 解除の通信が再ログイン処理を呼ばず、開始時に控えたキャッシュキーを削除するようにしました（`loggingOut` 中の再認証・ログイン画面への遷移を抑止しつつトークン更新は許可）。ログアウト処理は通信失敗があっても SIP 切断・購読停止・キャッシュ削除・認証情報削除・ログイン画面への遷移を finally で行い、端末削除・Push 解除（iOS の APNs 解除を含む）の待ちは合計 3 秒で打ち切ります。ログアウト中の `invalid_grant` などでも `expireSession` は遷移しません。テスト: `logs out locally with an expired token and removes the cached state`。
- サイドバーの保存値の読み込み前にタブや折りたたみを操作しても、保存済みの `sections` / `folders` を読み込んで現在の操作を重ねてから保存するようにしました。読み込み前にチャンネルを開いてサイドバーがアンマウントされた場合も、保留中の操作を保存します。
- 検証: `nsh check` 型エラーなし、`nsh test` 324 テストすべて成功、`make nsh-tui-test` 24 テストすべて成功。実機・エミュレーターでの前面復帰の目視確認は未実施です。

## UI の共通化と操作性（2026-12-31）

- `nsh/ui/controls.tsx` を追加し、`UiButton`（primary / secondary / outline / ghost / danger、sm 32 px・md 40 px・lg 44 px・アイコン 32 / 40 / 44 px）、`TextField`（NSH `Input` のラッパー。単一行は高さ 44 px・上下中央揃え、複数行は上寄せ。プレースホルダーとキャレットはテーマの `muted-foreground` / `foreground` を JSX の式で読み、ライト・ダークの切替に追従）、`CheckboxField`（NSH `Checkbox`）、`UiSwitch` / `SwitchRow`（NSH `Switch`。トラックとサムのクラスを共通化）、`SegmentedTabs`（NSH `Tabs` / `Tab`）、`SheetHeader`、`sheetPopupClass`、`paneHeaderClass` をまとめた。既存の画面のボタン・入力欄・スイッチ・チェックボックス・タブを共通部品へ置き換えた
- 絵文字ピッカーとリアクション追加を `nsh/emojis/EmojiPickerSheet.tsx` にまとめ、NSH `EmojiPicker` で標準絵文字を検索し、カスタム絵文字も名前で絞り込めるようにした。シートは Emoji / Kitchen のタブを持ち、メッセージのリアクション追加は「+」から検索付きのリアクションシートを開く。Home のリアクション追加も同じシートを使う。カテゴリ見出し（笑顔・感情、人・体、動物・自然など）を英語・日本語で表示し、8 列のセルをシートの幅いっぱいに広げ、シートは最大 440 px で中央に寄せる（デスクトップでも絵文字が左端に固まらない）。カスタム絵文字は高さを抑えたスクロール領域に並べる
- ヘッダーは `paneHeaderClass`（高さ 56 px・下罫線）に統一し、TopBar はアプリ名だけ、会話・スレッド・通知・Home のヘッダーは各画面の内容だけを表示する。チャンネル名の重複と、会話ヘッダーの同期中・再接続の表示を削除した。サイドバーの「Channels」見出しは「Joined」に変更した
- 入力欄の外側のルートに `pb-[env(keyboard-inset-height)]` を置き、ソフトウェアキーボードの高さの分だけ会話と composer を縮める。Android の戻る操作は `BackHandler`（`nsh/mobile`）で会話からサイドバー、設定のネスト画面から設定一覧、Home の投稿詳細からタイムラインへ戻る
- 絵文字ピッカー・リアクションの装飾絵文字（💬・🙈・✎・📌・▶・😊 など）を削除し、リアクション・本文・Kitchen の実データとしての絵文字だけを残した。設定のメッセージ翻訳は `SwitchRow` に置き換えた
- 検証: `nsh check` 型エラーなし、`nsh test` 284 テストすべて成功。追加したヘッドレス UI テストは、絵文字ピッカーの検索と本文への挿入・リアクションの検索と送信、サイドバーと会話ヘッダーの高さ一致・会話ヘッダーだけにチャンネル名があること・同期中表示がないこと・キーボード表示時に composer がキーボード領域より上に収まること、ダークモードで入力欄の背景が切り替わりプレースホルダーが表示されること・単一行入力欄の高さが 44 px であること、Android の戻る操作。変換したタブ・チェックボックス・スイッチ・ボタンを含む既存の各画面のテストもすべて成功した。`nsh package --target web` は 16.3 MB（アプリ JS 1,300,320 bytes）、`nix develop .#android -c make nsh-android-build` は APK 56,304,964 bytes（SHA-256 `7b5a2cfcfb0b489c849a3306d9ef10a412e547562b6aa5b0b5f5eb61176b6beb`）で成功した。実機・エミュレーターでの新しい UI の目視確認は未実施

## ターミナル実行のプロトタイプ（2027-01-01）

NSH 0.12.0 のターミナルバックエンド（`nsh run --target tui`、テストは `nsh test --target tui`）で、同じ `App.tsx` を動かすための最小限の共通化とフォールバックを入れた。

- プラットフォーム判定を [nsh/src/capabilities.ts](../nsh/src/capabilities.ts) に集約した。画面やセッションに散っていた `platform.name` の条件はここだけになり、端末は `isTerminal`、ブラウザーは `isWeb`、WebView を使うネイティブ面は `hasNativeWebViewSurface` で表す
- 端末では OS のシステムダイアログが未実装のため、[nsh/ui/confirm.tsx](../nsh/ui/confirm.tsx) の `showConfirm` が `AlertDialog.show` の代わりにアプリ内の Sheet を出す。呼び出し側は `await showConfirm({...})` のままで、Web・デスクトップ・モバイルは従来どおり OS のダイアログを使う
- ログイン画面は端末でブラウザーリダイレクト認証を隠し、OIDC の確認コード（デバイスコード）を主操作にした。開発用サーバーログインも使える
- 絵文字ピッカーは一覧とカスタム絵文字の高さを `windowSize().height` から計算し、ターミナルの行数でも収まるようにした。`InputRef.insertText` が使えない端末では入力を末尾に挿入する
- 添付はファイルカードへ、アカウント絵文字は頭文字へ、カスタム絵文字と Emoji Kitchen はテキストへフォールバックする。通話・SIP メディア、WebView を使う QR カメラと PDF プレビュー、Web Push / APNs は端末では表示しないか無効になる
- 検証: `nsh check` 型エラーなし、`make nsh-tui-test` は 24 テストすべて成功（ログイン・チャンネル・送受信・スレッド・編集/削除/リアクション・検索・DM・暗号化チャンネル/DM・ピン・通知レベル・翻訳・絵文字ピッカー・Home タイムライン・未読/通知・オフライン復元・送信待ち・MFM・暗号化設定/境界/失効確認・スレッド一覧）。既存の `nsh test` 284 テストも成功した。端末でのネイティブ E2EE 送信テストの一部は `nsh test --target` ではテストファイルから `zoo-native` の `E2eeStore` を直接作れない制約で実行できないが、暗号化設定・境界・失効の UI テストは通過している。実端末での目視確認は未実施

## NSH クライアントの整理（2027-01-01）

機能・挙動は変えずに、画面・セッション・テスト・外部プロトコルの構造を整理しました。この節の数値と構成が最新です。

### 構成の変更

- **画面**: `nsh/AppView.tsx` は読み込み・ルーティング・レイアウトを扱う 58 行のシェルにし、約 20,000 行あった画面ロジックを `app/`（Shell / LoginScreen / Notices / MediaHosts / prelude）、`chat/`、`home/`、`messages/`、`mfm/`、`links/`、`notifications/`、`search/`、`settings/`、`admin/`、`apps/`、`attachments/`、`e2ee/`、`notes/` に分割しました。画面ロジックとビューの TS/TSX はおおむね 1,500 行以下です（最大は `settings/EncryptionSettingsPanel.tsx` の 1,369 行）。
- **セッション**: `nsh/src/session.ts` は `session/contract.ts` と `session/createSession.ts` を再エクスポートするだけの入口（2 行）にしました。`session/createSession.ts` はシグナルと機能別モジュールの組み立て（1,424 行）にし、`contract.ts`（型・`Session` インターフェース・定数）、`state.ts`（タイマー・AbortController・キャッシュ用の可変状態をまとめた `SessionMutableState`）、`linkRuntime.ts`・`networkRuntime.ts`・`cacheRuntime.ts`・`notificationsRuntime.ts`・`shapeRuntime.ts`・`channelsRuntime.ts`・`e2eeRuntime.ts`・`authFlowRuntime.ts`・`nativePushRuntime.ts`・`callSoundRuntime.ts`・`messagesAndAttachments.ts`・`emojiRuntime.ts`・`previewRuntime.ts`・`loginAndPrefs.ts`・`identityRuntime.ts`・`apiHelpers.ts`、および認証・添付・メッセージ・ActivityPub・App・Home・ノート・翻訳・E2EE・通話・SIP の API メソッド群を機能別ファイルに分けました。各モジュールは依存を `Deps` インターフェースで受け取り、`pick<Session, ...>` または機能別の公開インターフェースで返します。初期化は依存順に並べ、循環する箇所（例: network/runtime の cleanup、link と channel、shape と channel）は参照関数を遅延させて壊しています。
- **テスト**: `App.test.tsx`（15,538 行）をドメイン別の `nsh/test/*.test.tsx` 23 ファイル（activitypub / admin / apps / apps-extra / calls-sip-push / channels-ui / chat / content / custom-emoji / e2ee-* / home / home-media-profile / login / mfm-links / notifications / offline-pending / web-push / zeee-notes）に分割し、共通のヘッドレスハーネス・ルート・ダイアログ helper と fixture を `nsh/test/harness.ts` / `encryptedAttachments.ts` に集約しました。`test/` のテストは `nsh test` の件数に含まれます（合計 284 件）。
- **Electric**: `nsh/src/electric.ts` を通信ループ（visibility / live / offset / cursor / 認証更新 / 409 時の再取得・バックオフ）と `nsh/src/electricProtocol.ts`（バッチの境界・部分マージ・changes_only・seed / must-refetch・move-in / move-out のプロトコル処理）に分けました。TS のまま維持し、`nsh/src/electric.test.ts` に 409 / 再取得、ライブ更新と 204、可視性、部分マージ、changes_only、認証更新、致命的・復旧可能な失敗と中断の 8 テストを追加しました。
- **プラットフォーム判定**: `platform.name` / `platform.idiom` / `platform.desktop` などの判定は `nsh/src/capabilities.ts` だけに残し、端末向けの確認ダイアログ（`ui/confirm.tsx`）、ログイン、絵文字ピッカー、添付・カスタム絵文字・Kitchen のフォールバックは共通部品と capabilities に集約しました（`make nsh-tui-test` 24 件）。
- **ロケール**: `nsh/src/locales.test.ts` を追加し、`en.yml` と `ja.yml` のキーとプレースホルダーが一致することを確認するようにしました。新しいハードコード UI 文言は増やしていません。
- **Rust (`zoo-native`)**: `nsh/ext/zoo-native/src/e2ee.rs` を `e2ee.rs`（nshm のラッパーとコア）と `e2ee/{sas,megolm,revocation,tests}.rs` に分割し、公開 API に doc comment を追加して自前の doc comment 警告を解消しました。暗号テスト（SAS / QR の検証と署名保存）を含む `cargo test` 5 件が成功します。
- **メディア**: 埋め込み WebView ページを `nsh/src/mediaPages/rtcPage.ts` と `meshCallPage.ts` に分離しました。`meshMedia.ts`（848 行）は WebView の mesh / SFU エンジンと検証、`meshBrowserEngine.ts`（2,191 行）はブラウザーエンジンに分け、テストも `meshMedia.test.ts`（WebView とページスクリプト）、`meshMedia.browser.test.ts`（ブラウザーエンジン）、`rtcMedia.test.ts` に分けました。
- **自動アップデート**: NSH 標準の `nsh/updater` と `nsh update-manifest` を使い、`nsh/nsh.json` の `updater.url` / `publicKey` / `packages.roots`、`src/updater.ts`、設定画面の「更新」（`settings/UpdaterSettings.tsx`）、`cd-nsh-release.yaml`、`ci-nsh.yaml` を追加しました。OTA パッケージを優先し、ない場合は shell 更新を確認します。詳しくは [nsh-updater.md](nsh-updater.md) を参照してください。テスト: `src/updater.test.ts` 8 件、`test/updater.test.tsx` 4 件。

### レビュー指摘への対応（2027-01-01）

- オフラインキャッシュを `zoo.nsh.cache.v2:<接続・認証設定>:<確認済みユーザー ID>` に分離し、ブート時は保存済み auth の確認済み ID と一致するときだけ復元する。旧形式（`zoo.nsh.cache.v1`）は同じ開発ユーザーと確認できるときだけ移行用に読み、保存はしない。OIDC の確認済み ID は `/api/users/me` の結果を保存 auth にも持たせ、別タブ・旧セッションからの書き戻しで他ユーザーのキャッシュを表示しない。テスト: `does not restore another user's cached data`
- トークン更新を `AccessTokenRefreshError` で一時失敗（通信障害・5xx・429・`temporarily_unavailable`）と失効（`invalid_grant` など 4xx）に分けた。送信前の通信失敗ならキャッシュを保持して再試行し、送信後に結果不明なら古い token を自動再送せず、キャッシュと下書き・送信待ちを保存してログイン画面へ移る。`invalid_grant` などの失効時はログアウトする。テスト: `redirects to sign in and restores cached drafts and pending sends when token refresh is temporarily unavailable`
- E2EE の `SecretStore.read` は利用不可以外の読み取り失敗を例外にし、`E2eeManager.open` は読み取り失敗を未登録として上書きしない。`E2eeManager.save` は保存失敗を握りつぶさず、`processToDeviceRows` は永続化に成功してから `/api/e2ee/to_device/ack` を送る。テスト: `secret store does not treat read failures as missing entries`
- Electric の delete は各 Shape で受信した `change.key` と保存した行 ID／複合キーの対応表を使って削除する（channels / users / channel_users / notifications / user_pinned_channels / channel_notification_settings / call_invites / messages）。テスト: `removes rows deleted with an Electric key that differs from the row id`
- 送信待ちのキャッシュは本文と添付の両方が空の場合だけ除外し、添付だけの送信待ちを復元できるようにした。テスト: `restores attachment-only pending sends from cache`
- HTTP エラー時に次の下書きを入力中なら、送信待ちを失敗行（`failed`）として残し、後から「下書きに戻す」で復元できるようにした。テスト: `keeps a failed send when the next draft is already being typed`
- メッセージの通常一覧は親投稿（`parent_id IS NULL`）の最新 50 件を `subset__where=deleted_at IS NULL AND parent_id IS NULL` / `subset__order_by=created_at DESC, id DESC` / `subset__limit=50` の snapshot で取得し、同じ Shape の `log=changes_only` live 更新を続けるようにした。開いたスレッドの返信（`parent_id = $1`）と範囲外の親投稿（`id = $1`）は、同じ接続の handle / offset を使って追加の subset snapshot で取得し、通常一覧とは別の範囲として扱う。上端では古い親投稿を 50 件ずつ同じ接続の subset snapshot で `(created_at, id)` の keyset により追加取得する。添付 URL は表示中のルート・スレッドの行だけ取得する。テスト: `ShapeStream loads a bounded subset snapshot before following changes`、`keeps parent posts when recent channel messages are replies and loads the thread separately`、`loads older messages with the active shape connection's subset snapshot`
- 自動既読（`maybeMarkRead`）は POST の応答の既読状態を反映し、最新メッセージ ID が変われば同じチャンネルを開いたままでも再送する。手動の `markChannelRead` も応答を反映する。テスト: `updates unread state from the auto mark-read response`
- 既存 Web の再認証コールバックは、NSH の認可リクエスト（state が `nsh_` で始まる）のときだけ localStorage に認可コードを置く。NSH 側は待機の完了・拒否・キャンセル・期限切れで Storage の使い捨てエントリを削除する
- 第2回レビュー対応: 保存済みの認証情報が更新・削除の対象セッションと一致するときだけ書き込み・削除するようにし、別タブでアカウントを切り替えた後に旧タブのトークン更新やログアウトが書き戻さないようにした。テスト: `does not write an old tab's token refresh or logout over another account`
- 第2回レビュー対応: OIDC トークン更新の HTTP 408（`http_408` を含む）を一時失敗として扱い、結果不明時は下書き・送信待ち・キャッシュを保持してログイン画面へ移り、再ログインで復元する。テスト: `redirects to sign in and restores cached drafts and pending sends when token refresh times out with HTTP 408`
- 第2回レビュー対応: 表示中のチャンネルの範囲外の投稿リンクは、通常一覧やスレッドとは別に、既存の `messages` Shape の `id = $1` subset snapshot で取得する。見つからなければ従来どおり閲覧不可と表示する。テスト: `fetches out-of-range linked messages in the active channel by id and distinguishes missing ones`
- 第2回レビュー対応: Web の再認証コールバックは、NSH が待機中に置く `zoo.nsh.reauth.pending.<state>` の印があるときだけ認可コードを保存し、キャンセル・期限切れ後に遅れて戻ってきても保存しない。NSH 側は完了・拒否・キャンセル・期限切れで印と認可コードを削除する。テスト: `NSH reauthentication callback`（frontend 単体テスト 4 件）

- 第3回レビュー対応: ログアウトの途中（E2EE 端末の削除中など）に同じタブでトークンが更新された場合は、最新の認証情報を削除条件に使って保存済み auth を消す。別タブで切り替わったアカウントの認証情報は照合で保護する。テスト: `signs out when the token is refreshed during encrypted device deletion`
- 第3回レビュー対応: オフラインキャッシュは親投稿 50 件と返信 100 件の保存枠に分け、返信が多くても親投稿が押し出されないようにした（読み込み時も同じ枠で復元する）。テスト: `offline cache reserves space for parent posts instead of letting replies push them out`
- 第3回レビュー対応: 範囲外の親投稿のリンクカードを押したときは、対象行をチャンネル一覧へ表示して移動と強調ができるようにした。テスト: `fetches out-of-range linked messages in the active channel by id and distinguishes missing ones`
- 第3回レビュー対応: 再認証の待機印に有効期限の時刻を保存し、コールバックも期限内であるときだけ認可コードを保存する。認証元のタブが閉じてタイマーが止まっても、期限を過ぎた印は削除して保存しない。テスト: `ignores a callback after the waiting marker has expired`

- 第4回レビュー対応: トークン更新の応答を反映する直前に、更新開始時のセッションが現在もメモリー上の認証情報として有効か確認するようにした。ログアウトや別アカウントへの切り替え後に古い更新結果が届いても、新しいセッションの認証情報を上書きせず、古い更新の失敗で新しいセッションを失効させない。テスト: `does not apply an old token refresh after logout and another login`
- 第4回レビュー対応: 認証元のタブ・アプリが終了したときに、待機印と未回収の認可コードを削除するようにした。Web の `host.js` は NSH から登録された待機中の state を `pagehide` / `beforeunload` で localStorage から回収し、認証元の終了後にコールバックが結果を残さない。NSH 側も `Application.on("quit")` で同じ掃除を行う。テスト: `browser host clears pending reauth entries when the page goes away`

- 第5回レビュー対応: ログインごとに `sessionId` を保存し（旧データは接続設定とユーザー ID で照合）、トークン更新で変わらないセッション識別子を導入した。`apiFetch` は送信前・401 後の更新・再送の前に開始時セッションとの一致を確かめ、別アカウントへの切り替え後は新しい認証情報で再送しない。
- 第5回レビュー対応: 平文メッセージの送信は開始時のセッションを保持し、送信待ちを保存した後・応答後・失敗時のいずれでもセッションが変わっていれば、送信待ちの変更・通知・下書き・復元 ID の書き込みを中止する。テスト: `does not retry an old account's post with the next account's session`、`does not restore an old account's draft when token refresh is superseded by another login`

- 第6回レビュー対応: 送信結果に `sessionChanged` を設け、送信開始後にセッションが切り替わった場合は通常の送信失敗と区別するようにした。暗号化メッセージの送信でもセッション変更時は `sessionChanged: true` を返し、`Composer` 側も送信開始時の認証情報と現在の認証情報を照合して、切替後の下書き復元・下書き消去を中止する。テスト: `does not restore an encrypted message draft into the next account after switching`

- 第7回レビュー対応: 添付ファイルのアップロードでも、ファイル選択開始時の認証情報を保持して `sameAuthIdentity` で照合するようにした。`Composer` は選択後・各ファイルの送信前・アップロード完了後にセッションの一致を確認し、別アカウントへ切り替わった場合は残りのファイルを送信せず添付一覧にも反映しない。`uploadAttachment` / `uploadEncryptedAttachment` も presign の前後と PUT の前後でセッションを確認し、切替後は `sessionChanged: true` を返して通知や結果を残さない。テスト: `stops uploading remaining picked files after switching accounts`

- 第8回レビュー対応: 入力欄の下書きキーと添付一覧を、セッションのスレッド状態ではなく各 `Composer` の `props.parentId` 基準に統一し、幅720以上の画面でチャンネル側とスレッド側の入力欄が同時に表示されても下書き・添付が混在しないようにした。添付アップロードは選択開始時の認証情報に加えて送信先のチャンネルと親投稿も保持し、選択後・各ファイルの送信前・完了後に送信先が変わっていないことを確認して、チャンネル切替後は残りのファイルを送信せず添付一覧にも反映しない。テスト: `keeps channel and thread drafts separate on a wide layout`、`stops uploading attachments after switching channels on a wide layout`

- 第9回レビュー対応: 送信失敗で復元した添付を入力欄から削除したとき、セッションの復元情報（`recoveredSends`）からも削除した添付を除いて保存するようにした。残りの添付があれば復元情報を更新し、添付を変更した後の送信では元の送信 ID を再利用しない。テスト: `does not restore a removed attachment after switching channels`

### 検証結果

- `nsh check`: 型エラーなし（`zoo-native` の自前 doc comment 警告なし。残る警告は upstream の `nsh-secure-storage` のみ）
- `nsh test`: 284 テストすべて成功（Electric 9・ロケール一致 1・再認証の認可情報保存ガードと範囲取得の回帰テストを含む）
- `make nsh-tui-test`: 24 テストすべて成功（`--target tui`）
- `make tui-check`: client-core と TUI の fmt・clippy・テストが成功
- `ext/zoo-native` の `cargo test`: 5 テストすべて成功
- `nsh package --target web`: 成功。16.3 MB（非圧縮合計 17,116,539 bytes）、アプリ JS 1,300,320 bytes（1,269.8 KB）、`host.7d5bad54de.js`
- `nix develop .#android -c make nsh-android-build`: 成功。APK 56,304,964 bytes（SHA-256 `7b5a2cfcfb0b489c849a3306d9ef10a412e547562b6aa5b0b5f5eb61176b6beb`、arm64-v8a / armeabi-v7a / x86_64）、アプリ JS 1,300,320 bytes

### 未検証・残課題

- 実機・エミュレーターでの新しい画面分割後の目視確認は未実施（ヘッドレス UI テストと TUI テストで確認）。
- Android FCM は未統合のまま（未公開の `SuperNSH/firebase` vendor、`nsh-firebase-bridge.aar`、`google-services.json`、backend の `FCM_PROJECT_ID` / `FCM_SERVICE_ACCOUNT_JSON` が必要）。
- 実 Cloudflare Realtime 接続、iOS APNs/実機 Keychain、実カメラ QR、実機の音声通話は資格情報・実機環境待ちで未検証（既存の「残る検証手順」を参照）。
- 実 GitHub Releases を使った自動更新の実機・エミュレーターでの一連の確認（署名検証失敗・ダウングレード・Android のインストーラー受け渡しを含む）は未実施。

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
