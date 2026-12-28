# オフライン閲覧とメッセージの範囲（on-demand 同期）

## 目的

- チャンネルを開いたとき、新しい方から 50 件だけを初期表示し、上スクロールで古い方へ 1 ページずつ広げる。
- **メッセージ本体は、いま見ている範囲だけ**を端末に同期する（全件を同期しない）。Slack から取り込んだ数万件の履歴があるチャンネルでも、メッセージの初回の同期は 1 ページ（約 30 KB）で済む。
  表示用のリアクション・添付は `messages.display_data` に同梱されるため、別 Shape は購読しない。サーバーで確定済みなのに `display_data` を持たない旧キャッシュ行があるときだけ、`message_reactions`（チャンネル全件）と `attachments` の Shape を購読する（`hasLegacyDisplayRows`）。リアクションの追加・解除は REST の `txid` を `messages` コレクションで待ち、待つ間は `optimisticReactions` で楽観表示する。
- 一度同期したチャンネル・メッセージを端末（OPFS）に保存し、オフラインでも表示する。メッセージは、各チャンネルの最新ページの控え（IndexedDB）で表示する（下の「永続化」を参照）。
- Service Worker で静的 app shell を配信し、オフラインでリロードしてもアプリを起動する。

書き込みのオフライン対応（outbox）は、バックエンドの冪等性が不足しているため今回は実装しない（後述）。

## 読み込み（on-demand の subset snapshot）

メッセージの Electric コレクション（`messages:${channelId}`）は `syncMode: "on-demand"`（ログは `changes_only`）にする。
画面の live query（`messageFeedQuery`）が `orderBy(created_at, 新しい順).limit(N)` を持つと、TanStack DB が、必要な範囲だけを
Electric の subset snapshot（`subset__where` / `subset__order_by` / `subset__limit`。プロキシは `subset__*` を転送する）で取る。

- 一覧は `useLiveInfiniteQuery`（`pageSize = MESSAGE_PAGE_SIZE`）で、上端付近に来たら `loadOlder()`（= `fetchNextPage`）が、
  次の 1 ページだけを取る。ページは行数で区切るので、1 日に数万件の密な履歴でも、1 回の取得は 1 ページ分になる。
- 新着・編集・削除は、同期している範囲について、通常どおり live（SSE）で届く。窓の外の行への更新は無視される
  （窓の外の行を編集・削除しても、確認（txid）は解決する）。
- スレッドの返信も同じ方式（`parent_id = <root>` の範囲を 1 ページずつ）。スレッドの親、通知・リンクの対象は、
  `id = <id>` の subset で、その行だけを取る（メイン一覧の範囲とは関係なく）。通知・リンクの対象が一覧の範囲より古い
  ときは、対象を含むまで、1 ページずつ古い方へ広げる（回数に上限あり）。
- 返信数・リアクション・添付は、サーバーの表示用 VIEW（`display_data`）の値を使う。クライアントで全返信を数えない。
- 未読の区切りは、既読位置を含むまで古い方へ読み足してから置く（回数に上限あり）。

**実装で守ること**（破ると、チャンネルの全行を取るフォールバックに、黙って切り替わる）:

- `created_at` は文字列なので、`orderBy` は `stringSort: "lexical"`、`messages` コレクションの `created_at` のインデックスは、
  同じ比較の設定にそろえる（`lib/electric/messageOrder.ts`）。`messageFeed.ondemand.test.ts` が、ページ単位の取得になっていることを確かめる。
- `from(messages)` だけの live query や、全返信を購読する live query を作らない（on-demand では、全行を取る要求になる）。
  再描画のきっかけだけが要るときは、`subscribeChanges(…, { includeInitialState: false })` を使う（`useOptimisticDisplay`）。

メモリ: 窓を縮めても、読み込んだ行は、コレクションを破棄するまで残る。チャンネルのコレクションは、ログアウト時（`forgetCollections`）まで保持される（チャンネルを離れても GC されない）。

## 永続化（TanStack DB + OPFS）

- `@tanstack/browser-db-sqlite-persistence` の `openBrowserWASQLiteOPFSDatabase` で OPFS の SQLite を開き、
  `createBrowserWASQLitePersistence` をコレクションで共有する。
- DB はユーザー名前空間ごとに分ける（`zoo-offline-<hash>.sqlite`）。wa-sqlite の OPFS VFS が長いファイル名を受け付けないため、
  ユーザー ID は固定長ハッシュにしてファイル名を短く保つ。
  Web の OIDC では、確認済みのユーザー ID を API と OIDC 設定ごとに端末へ保存する。
  オフラインで起動したタブや PWA では、OIDC セッションがなくても、この ID で保存済みの一覧と
  本文を表示できる。オンラインで新しいタブを開いた場合は、本人確認後に会話を表示する。
  同期は本人確認まで待ち、書き込みは停止する。接続が戻ると
  通常の OIDC ログインを再開し、認証先への接続に失敗しても保存済み画面を維持する。
  ログインとログアウトで保存 ID の世代を更新し、別のタブの遅い本人確認による書き戻しを防ぐ。
  別のタブで世代が変わった場合、セッションなしでの古い表示を閉じる。
  更新前と同じ OIDC セッションに確認済み ID が残っていれば、回線なしでも移行できる。
  API と OIDC 設定に結び付いた ID が分からない場合はキャッシュを開かない。
- 永続化するコレクション: `channels` / `users` / `channel_user` / `notifications` / `messages`（チャンネル単位）。
  リアクションは今回永続化しない（オフラインでは非表示）。
- `schemaVersion` は `OFFLINE_SCHEMA_VERSION`（`lib/offline/schema.ts`）。スキーマ不一致は `sync-present-reset` で古いキャッシュを破棄し、Electric から取り直す。
- すべての永続化コレクションに `initialRender: { strategy: "network-first", networkTimeoutMs: 0 }` を付ける。
  RC では eager と on-demand の両方が `initialRender` をサポートし、status が復元済み行からの描画を表すため、
  アプリ側で専用の persisted フラグや控えを持たない（`isPersistedReady` / `persistedStatus` は廃止）。
  締め切りを 2 秒にすると、保存済み行が見えている間も `isLoading` が落ちず、送信欄と既読境界が
  遅れるため、coverage が有効な要求は保存済み行から即座に settle させる。ネットワーク取得は裏で続く。
- on-demand の `messages` は要求（filter / order / limit）ごとの coverage を持つが、coverage は load が
  settle した時点の行のキー集合なので、live で新着・削除が届いて窓が変わると失われる。**ライブラリ単独で
  オフラインを賄うのは諦め、BASE と同じ `feedCache.ts` の最新ページ控えを interim として維持する。**
  #2456（settle-local）が来たら置き換える。
- **_interim_（RC 移行用・#2456 到着まで）**: `useMessageFeed` は、通常一覧とキャッチアップの本表示、
  通常一覧の先読みで要求ごとのネットワーク同期が完了したら、チャンネル直下の最新50件を同じ IndexedDB の控えに保存する。
  元の messages コレクションの `base` にあり、`$hasPendingWrites` が偽の行だけを保存する。書き込み待ちの間は
  楽観削除を含めて控えを保持する。確定した変更はすぐに保存を始めるので、画面を離れても書き込みが続く。
  確定した空の結果では本文を消し、保存順を判定するための情報と暗号化の履歴だけを残す。
  別タブからの保存は、既存のスナップショットとライブ配信で受け取る Electric の WAL 位置を IndexedDB の
  同じトランザクションで比較する。控えより新しい位置まで同期したタブは、既に開いている会話でも、
  新着と削除を保存できる。WAL 位置を比較できない場合は、正常に完了した最新ページの取得を
  実際に開始した時刻を使う。現在の控えより後に取得を始めたタブは、同じコレクションでも保存を再開できる。
  過去ページの応答は、最新ページの保存順を更新する根拠に使わない。
  投稿者情報の同期エラー中もメッセージ側の確定行は保存し、空の応答ではクエリ全体のエラーも確認する。
  オフライン・取得失敗・オンラインでの応答待ちには控えを表示し、表示中は `isInitialSyncLoading` を維持するため、
  既読境界と投稿先の確定はネットワーク同期まで待つ。保存に失敗したときは旧控えが残る。
- **_interim_（初回同期ガード）**: `networkTimeoutMs: 0` のため、保存済み行が描画可能になると `isLoading` はすぐ落ちるが、
  ネットワーク同期はまだ完了していない。そのため、キャッシュに無い投稿先を消す判定、キャッチアップの既読境界の確定、
  控えを表示中の未読位置への移動と既読更新、保存済み参加行だけでの未参加判定には `isInitialSyncLoading` を使う。
  `useInitialNetworkSync` が要求（コレクション＋`parentId`＋`pageSize`）ごとにネットワーク応答を 1 度だけ
  待って記録する。保存済み行や楽観更新は数えない。on-demand では `subset-end` の where / params / limit
  を見て照合するため、通常一覧 50 件の同期でキャッチアップ 150 件まで同期済みにはしない。控えの表示終了と
  既読境界の確定には現在の要求の `demandSynced` を使い、取得失敗はエラー表示に回して同期待ちの解除には
  使わない。**RC に demand 単位の同期完了フラグが追加されたら `useInitialNetworkSync` を削除する。**
- ログアウト時は `removeOfflineDatabase` が控え（IndexedDB）と OPFS の両方の削除を試みる。予約済みの保存が
  消した DB を作り直さないよう、削除の前に `blockFeedCache` で拒否し、名前空間が有効になったら
  `enableFeedCache` で再開する。どちらかの削除が失敗したら削除待ちの印を残す。
- ログアウト時は、そのユーザーの OPFS DB（`-journal` / `-wal` を含む）を削除する（`removeOfflineDatabase`）。
  削除に失敗してもログアウトは続行し、次回起動で再試行する。
- OPFS 非対応・初期化失敗・quota 超過時はメモリのみにフォールバックし、アプリは動く。その場合は保存行からの復元はできない。

## Android（Compose）

Android も、メッセージを on-demand の subset snapshot で取る。以前は `channel_id = $1` だけの Shape で全件を購読し、全行をメモリと
同期キャッシュ（全行を 1 本の JSON 文字列）に載せていたため、メッセージの多いチャンネルを開くとクラッシュしていた。

- [`ElectricTable`](../frontend-compose/data/sync/src/main/kotlin/zoo/Repository.kt) は `onDemand` の表を `log=changes_only` で購読する。最初の up-to-date は空なので、行は反映しない。
  最初の up-to-date は待たずに、最新ページの subset snapshot を最初の要求として送る（handle がなくても、Electric は応答に handle と offset を付け、live はその位置から続く）。最新ページの表示までの往復は 1 回になる。
  Electric4k の `ShapeStream.requestSnapshot`（GET の `subset__where` / `subset__order_by` / `subset__limit`）で 1 ページ（`MESSAGE_PAGE_SIZE = 50`）ずつ取る。
  バックエンドのプロキシは `subset__*` と `log` をそのまま転送するので、変更はない。
- 並びは `created_at DESC, id DESC`。次のページは `created_at < $1 OR (created_at = $1 AND id < $2)` で、同じ時刻の行を取りこぼさない。
  メイン一覧は `parent_id IS NULL AND deleted_at IS NULL`、スレッドは `parent_id = $1`。`hasOlder` と読み込み中は範囲ごとに持つ（`PageState`）。
  直前のページが満杯でなければ、それより古い行はない。
- 古いページは、画面の先頭に来たときに 1 ページだけ取る（`TimelineWithInput` の先頭トリガー）。チャンネルは末尾への初期位置合わせが済むまで、
  スレッドは利用者がドラッグするまで呼ばない。既存の `Timeline.loadOlder` は末尾で呼ぶ Home 用で、チャンネルには使わない。
- 既読位置が最新ページより古い場合は、チャンネルの既読状態APIで他の利用者の最初の未読を特定し、
  同じ Shape の独立した subset snapshot でその前後を最大25件ずつ先読みする（前後の 2 本は並べて取る）。先読みの途中と完了後に届く変更は、未読付近の一覧に反映する。「未読へ移動」で先読みした範囲を表示し、
  戻る操作では一度でチャンネルを開く前の画面へ戻る。「最新のメッセージへ」を押すと、未読付近の履歴を閉じて通常の会話の末尾と入力欄を表示する。
  先読み結果が残っていればオフラインでも表示できる。
  履歴に欠けがある間は既読位置を進めない。
- 通知・リンク・検索の対象と、スレッドの親は `id = $1` の subset で 1 行だけ取り、対象を含むまで 1 ページずつ古い方へ広げる（最大 20 ページ）。
- 添付・リアクションは別 Shape をやめ、メッセージ行の `display_data` から出す。ActivityPub のリアクション（`apub:` で始まる `emoji`）は表示しない。
- 新着・編集・削除は、取得済みの行について live で届く。窓の外の行への更新は無視される。送信の確認（txid）は、live で届いたもののほか、
  取得した snapshot に含まれて捨てられた変更も、確認済みとして扱う。送信は最初のページが反映されるまで待つ。
- オフライン用の控えは、メイン一覧の最新 50 件だけ（キー `v3`）。最初のページが届くまでは控えを残し、空の結果で上書きしない。
  旧キー（`v2`。messages / attachments / message_reactions）は起動時に消す。暗号化チャンネルは、これまでどおり復号後の本文を保存しない。

## Service Worker

`public/sw.js` を v2 に更新した。

- install で `/`、`/index.html`、`/offline.html`、アイコンを precache する。manifest はキャッシュせず、`/offline.html` はオンラインで取得できたときだけ更新して失敗時は保存済みの案内を返す（`docs/pwa-and-push.md` の「起動時の配色」を参照）。
- 通常のSPAルートへのナビゲーションでは、ビルドのアセットがそろった app shell を即座に返し、ネットワークでの更新は裏で行う。
  アセットの保存が途中のときや、明示的な再読み込み（`no-cache` / `reload`）では、配信中のHTMLを返してから裏でアセットを保存する。
  ライセンスなどの静的ファイルへの直接遷移もネットワークを優先する。
  保存済みの画面がなければネットワークから取得し、失敗時は `/offline.html` に戻す。
  更新したHTMLは、参照するentry assetsの保存が完了してから既存キャッシュへ反映する。
  `content-type: text/html` の応答だけを `/index.html` として保存し、アイコンや JSON への
  直接遷移で app shell を上書きしない。
- `/assets/`、`/icons/`、`/emojibase-data/` は runtime cache（cache-first）。
- 公開ユーザーアイコンは専用キャッシュに直近64件を保持し、5分ごとの再確認とSWからの更新通知で反映する。詳細は `docs/oidc-avatar.md`。
- SWのHTTPキャッシュは静的資産と公開ユーザー画像を対象とし、チャットデータはOPFS、認証は既存のOIDCセッションを利用する。
- インストールと更新では、ビルド時に生成する `pwa-assets.json` とHTMLのentryを照合する。遅延ロードするJS・SQLite Worker・フォントまで保存できたHTMLを、次回の起動で先に返す。更新時に取得に失敗した場合は、保存済みの画面を保持する。
- 現在の画面が配信中の entry と一致し、同じ CSP の Service Worker が制御中なら、通常のブラウザーの更新確認に任せる。
  配信された entry や CSP が違う場合や更新が進行中でも、起動は Service Worker の準備を待たず、
  更新はレールの更新ボタンで知らせる。
- 自動の再読み込みは、最初の DB オープンに失敗したときの Service Worker 準備後の1回だけに限る。
  同じentryの不一致による再読み込みはセッション内で1回に制限し、キャッシュの保存失敗が続いてもループさせない。
  静的HTMLはアプリ用の `/index.html` を更新しない。保存済み画面がある場合は、明示的な再読み込みでも全アセットを保存してからHTMLを更新する。
- 起動時は左レールとヘッダーの枠を先に描画し、会話一覧や本文にはプレースホルダーを表示する。
  Service Worker の準備や更新の確認で OPFS のオープンを待たせない。OPFS を先に開き、Service Worker の準備は
  DB を開いた後にバックグラウンドで行う。更新が見つかった場合は自動で再読み込みせず、
  レールの更新ボタンで知らせて利用者が決める。データの画面と投稿フォームは、
  対象ユーザーのコレクションを準備してからマウントする。
  最初の DB オープンに失敗した場合だけ、Service Worker の準備後に一度だけ開き直す
  （すでに画面を出した後の手動の再試行では開き直さず、入力中の内容を守る）。
- キャッシュ名はビルドごとの entry hash を含む `zoo-shell-<build>`。install 時に index.html から
  決定する。新版が有効になったときに開いていたタブのために旧アセットを保持し、そのタブがなくなったことを次に確認したときに削除する。
  Worker は現在の CSP のキャッシュと配信元から取得する。画面のチャンクを配信元から取得できないときは、同じURLのアセットをそのタブ用の旧キャッシュから取得できる。
  Service Worker は数十秒で停止され再起動すると global 変数を失うため、名前は変数に保持せず、
  install がキャッシュ内に書いたメタ情報から毎回選び直す。これにより停止後のオフライン再読み込みでも
  ビルド別キャッシュを見つけられる。
- `fetch()` が返す body は展開済みなのに `content-encoding` ヘッダーが残ると module script の読み込みが
  `ERR_FAILED` になるため、キャッシュ前に encoding・validator・`cache-control` を落として `no-store` を付ける。
- install時はentry assetsのみを先に保存する。画面を開かずにSWだけが更新され、その後すぐオフラインにした場合は、
  遅延アセットがまだ未保存のことがある。初回オンライン起動・背景更新で全アセットが保存された後はオフラインで利用できる。
- 全アセットは現ビルドで約7 MiB。SWのactivateまでは表示中の旧画面に必要なアセットも保持するため、
  SWを更新しないデプロイが続くと増える。容量不足で保存に失敗した場合は新HTMLを公開せず旧画面を維持し、
  次のSWのactivateで旧キャッシュを破棄する。利用中の旧画面のファイルを容量確保のために削除することはしない。
- 初回ロード時点で Service Worker が制御していない assets（フォントや OPFS worker）は、
  ページから `CACHE_ASSETS` メッセージで後追いキャッシュする。

## オフライン UX

- `OfflineBanner` が画面全体にオフライン状態を出す。オンラインに戻ると消える。
- メッセージ取得が失敗しても、保存済みの行があれば表示を続け、`offline.cached`（「保存済みの内容を表示しています」）を出す。
  RC では ready 後の同期問題は行を隠さず `isSyncError` / `health` に出るため、初回読み込みの失敗 (`isLoadingError`) と
  ローカル保存の失敗 (`isCrashed`) を分けて表示する。`isError` は使わない。
- まだ既読位置が取れていない・取得に失敗した場合も、保存済みメッセージは隠さない（未読区切りだけ省略）。
  キャッシュに無いからといって存在しないとは言わず、covered でない要求は loading のままにする。
- OIDC でトークンが無い状態のオフライン起動では、IdP にリダイレクトせずアプリを起動して
  保存済みデータを表示する。接続が戻ったら通常のログインへ戻す。
- composer はオフライン時に無効化し、プレースホルダーで送信不可を伝える。
- Shape が無言で止まった場合にスケルトンが無限表示されないよう、8秒でエラー＋再試行表示へ切り替える（#152）。

## outbox を見送った理由

`POST /api/messages` はクライアント生成 `id` を受け付けるが、同じ `id` の再送は
INSERT の一意制約違反になり、既存メッセージを成功として返さない。リアクションも同様。
そのため「送信は成功したがレスポンスが失われた」ケースで再送すると、UI 上は失敗扱いになる。

実装するなら次のバックエンド変更が必要:

1. `messages` の INSERT を `ON CONFLICT (id) DO NOTHING` 相当にし、競合時は既存行を取得して返す。
2. 既存行を返すときも、冪等な再送であることが分かるレスポンス（同じ `txid` 相当）を返す。
3. `message_reactions` も同じ扱いにする（`user_id + message_id + emoji` の一意性を利用）。
4. 認可エラー（401/403）と一時的なネットワーク失敗を区別し、401 は再認可待ちとしてキューに残す。

クライアント側は IndexedDB の outbox に操作（message / reaction）とクライアント ID を保存し、
オンライン復帰時に順序どおり再送、成功したものだけ削除する。重複排除は上記のサーバー冪等性に依存する。

## 端末データ保護（残課題）

- OPFS の SQLite は平文。OS アカウントやブラウザープロファイルを共有する端末では、DB ファイルを
  直接読める可能性がある。端末暗号化（WebCrypto で行・DB を暗号化する等）は未実装。
- ログアウト時の削除は best-effort。別タブが DB を開いている場合やブラウザーが削除を拒否した場合は
  残ることがある。ただし `lastUser` は削除前に消し、未完了の削除は localStorage のマーカーとして
  次の起動時に再試行する。そのため、削除に失敗しても次のオフライン起動は `anonymous` の空 DB を使い、
  前のユーザーのデータを画面から読むことはない。ユーザー単位の分離で他ユーザーからも読めないが、
  端末上には平文で残りうる。
- 共有端末ではブラウザーのプロファイル分離と OS のディスク暗号化を併用する。

## 確認

`src/lib/electric/collections.on-demand-offline.browser.test.tsx` が、オンラインで読んだ最新ページがオフライン再読み込みで
控えから復元されること、控えには楽観更新中の行は含めず、Electric の snapshot で確定した行を保存すること、
オフラインでは `hasOlder` が false で古いページを要求しないことを確認する。通常一覧 50 件の同期でキャッチアップ
150 件まで同期済みにならないことも、同じファイルのブラウザテストで確認する。

実際のオフラインのリロードは、ビルド済み app shell を Service Worker が配信する必要があるため、
専用の Playwright 設定で preview を起動して確認する。

```sh
cd frontend
pnpm check
pnpm test
pnpm test:browser
pnpm test:vrt
pnpm test:storybook
pnpm build
pnpm test:e2e:offline   # バックエンドと Electric が必要
pnpm test:e2e:layout    # スクロール位置（バックエンド不要）
```
