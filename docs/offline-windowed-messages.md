# オフライン閲覧とメッセージの範囲（on-demand 同期）

## 目的

- チャンネルを開いたとき、新しい方から 50 件だけを初期表示し、上スクロールで古い方へ 1 ページずつ広げる。
- **メッセージ本体は、いま見ている範囲だけ**を端末に同期する（全件を同期しない）。Slack から取り込んだ数万件の履歴があるチャンネルでも、メッセージの初回の同期は 1 ページ（約 30 KB）で済む。
  ただし `message_reactions` はチャンネル全件を eager に同期し（`useChannelReactions`）、添付も `display_data` を持たない行があれば購読する。メッセージ本体と同じ範囲にはなっていない。
- 一度同期したチャンネル・メッセージを端末（OPFS）に保存し、オフラインでも表示する。メッセージは on-demand の永続化と要求ごとの coverage で復元する（下の「永続化」を参照）。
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
  OIDC では解決済みの現在ユーザー、解決前・オフラインでは最後に使ったユーザー、未解決なら `anonymous`。
  別ユーザーの DB は物理的に別ファイルなので、同じ端末でも前のユーザーのメッセージは読めない。
- 永続化するコレクション: `channels` / `users` / `channel_user` / `notifications` / `messages`（チャンネル単位）。
  リアクションは今回永続化しない（オフラインでは非表示）。
- `schemaVersion` は `OFFLINE_SCHEMA_VERSION`（`lib/offline/schema.ts`）。スキーマ不一致は `sync-present-reset` で古いキャッシュを破棄し、Electric から取り直す。
- すべての永続化コレクションに `initialRender: { strategy: "network-first", networkTimeoutMs: 2000 }` を付ける。
  RC では eager と on-demand の両方が `initialRender` をサポートし、status が復元済み行からの描画を表すため、
  アプリ側で専用の persisted フラグや控えを持たない（`isPersistedReady` / `persistedStatus` は廃止）。
- **on-demand のオフラインは、要求（filter / order / limit）ごとの coverage で決まる。** オンラインでその要求の load が
  settle して行が SQLite に保存されると、その要求は covered になる。オフラインでは covered な要求の load が保存行から
  settle し、`isReady` になってメッセージが出る。ネットワークは裏で続き、届いた行が保存行を置き換える。
  covered でない要求（未読の古いページ、まだ読んでいないスレッドの返信、初めて開いた要求など）はオフラインでは
  loading のままで、空の結果を「存在しない」と扱わない（`isInitialSyncLoading` 相当のガード）。
- coverage は次の場合に失われる：行が窓から出入り・削除された、snapshot や Electric の must-refetch で truncate された、
  scoped recovery が起きた、保存行数が要求の settle 時より減った。もう一度オンラインで load すれば、また covered になる。
  マルチタブ coordinator を使うと on-demand の load は SQLite から settle しないが、本リポジトリは single-process
  coordinator（既定）なので問題ない。
- **_interim_（RC 移行用）**: `isLoading` は network-first の 2 秒で落ち、保存済み行だけでも ready になる。
  そのため、キャッシュに無い投稿先を消す判定とキャッチアップの既読境界の確定には `isInitialSyncLoading` を使う。
  RC に明示的な「初回ネットワーク同期完了」の旗が無いため、`useInitialNetworkSync` が要求
  （コレクション＋`parentId`＋`pageSize`）ごとにネットワーク応答を 1 度だけ待って記録する。保存済み行や
  楽観更新は数えない。on-demand の `messages` では `subset-end` の where / params / limit を見て要求を
  照合するため、通常一覧 50 件の同期でキャッチアップ 150 件まで同期済みにはしない。取得失敗
  （`isLoadingError` / `isCrashed`）はエラー表示に回し、同期待ちの解除には使わない。
  **RC に demand 単位の同期完了フラグが追加されたら `useInitialNetworkSync` を削除する。**
- **_interim_（移行専用・当面のあとに削除）**: coverage は load が settle した時点の行のキー集合なので、
  live で新着・削除が届いて窓が変わるとオフラインで一致しなくなる。閲覧中に新着が届くのは通常なので、
  `legacyFeedCacheInterim.ts` の `saveFeedCache` で、表示中の最新ページ（通常一覧＝`parentId=null`,
  `MESSAGE_PAGE_SIZE`）を変更のたびに IndexedDB へ控え直す。新規保存はこの interim 経路だけが行う。
  ライブラリの coverage が有効なときはライブラリ行を優先し、coverage が無いとき（オフライン、
  `isLoadingError` / `isCrashed` / `isSyncError`、応答が 1.5 秒を超えたとき）に限って控えを表示する
  （タイマーは cleanup する）。更新前に旧版が保存した同じ DB の控えも読み取り専用で表示する。
  控えの削除は、通常一覧と同じ条件（`parentId=null`, `pageSize=MESSAGE_PAGE_SIZE`）の最新ページが
  永続化され、オンラインで復元できるようになったときだけ行う。キャッチアップ 150 件の成功や、
  OPFS 初期化失敗でメモリのみのときは残す。
  **削除条件**: RC が demand（filter / order / limit）単位で coverage を維持し、live の変更後も
  オフラインから最新ページを復元できるようになったら、または #2456 の settle-local が来たら、
  この保存 effect と `legacyFeedCacheInterim.ts` をまとめて削除する。恒久ハックとして残さない。
  ログアウト時は `removeOfflineDatabase` が控えと OPFS の両方の削除を試みる。予約済みの保存が消した DB を
  作り直さないよう、削除の前に `blockFeedCache` で拒否し、名前空間が有効になったら `enableFeedCache` で再開する。
  どちらかの削除が失敗したら削除待ちの印を残す。
- ログアウト時は、そのユーザーの OPFS DB（`-journal` / `-wal` を含む）を削除する（`removeOfflineDatabase`）。
  削除に失敗してもログアウトは続行し、次回起動で再試行する。
- OPFS 非対応・初期化失敗・quota 超過時はメモリのみにフォールバックし、アプリは動く。その場合は保存行からの復元はできない。

## Android（Compose）

Android も、メッセージを on-demand の subset snapshot で取る。以前は `channel_id = $1` だけの Shape で全件を購読し、全行をメモリと
同期キャッシュ（全行を 1 本の JSON 文字列）に載せていたため、メッセージの多いチャンネルを開くとクラッシュしていた。

- `SyncedTable`（`frontend-compose/.../Repository.kt`）の `onDemand` 表は `log=changes_only` で購読する。最初の up-to-date は空なので、行は反映しない。
  Electric4k の `ShapeStream.requestSnapshot`（GET の `subset__where` / `subset__order_by` / `subset__limit`）で 1 ページ（`MESSAGE_PAGE_SIZE = 50`）ずつ取る。
  バックエンドのプロキシは `subset__*` と `log` をそのまま転送するので、変更はない。
- 並びは `created_at DESC, id DESC`。次のページは `created_at < $1 OR (created_at = $1 AND id < $2)` で、同じ時刻の行を取りこぼさない。
  メイン一覧は `parent_id IS NULL AND deleted_at IS NULL`、スレッドは `parent_id = $1`。`hasOlder` と読み込み中は範囲ごとに持つ（`PageState`）。
  直前のページが満杯でなければ、それより古い行はない。
- 古いページは、画面の先頭に来たときに 1 ページだけ取る（`TimelineWithInput` の先頭トリガー）。チャンネルは末尾への初期位置合わせが済むまで、
  スレッドは利用者がドラッグするまで呼ばない。既存の `Timeline.loadOlder` は末尾で呼ぶ Home 用で、チャンネルには使わない。
- 通知・リンク・検索の対象と、スレッドの親は `id = $1` の subset で 1 行だけ取り、対象を含むまで 1 ページずつ古い方へ広げる（最大 20 ページ）。
- 添付・リアクションは別 Shape をやめ、メッセージ行の `display_data` から出す。ActivityPub のリアクション（`apub:` で始まる `emoji`）は表示しない。
- 新着・編集・削除は、取得済みの行について live で届く。窓の外の行への更新は無視される。送信の確認（txid）は、live で届いたもののほか、
  取得した snapshot に含まれて捨てられた変更も、確認済みとして扱う。送信は最初のページが反映されるまで待つ。
- オフライン用の控えは、メイン一覧の最新 50 件だけ（キー `v3`）。最初のページが届くまでは控えを残し、空の結果で上書きしない。
  旧キー（`v2`。messages / attachments / message_reactions）は起動時に消す。暗号化チャンネルは、これまでどおり復号後の本文を保存しない。

## Service Worker

`public/sw.js` を v2 に更新した。

- install で `/`、`/index.html`、`/offline.html`、manifest、アイコンを precache する。
- 通常のSPAルートへのナビゲーションでは、保存済みの app shell を即座に返し、ネットワークでの更新は裏で行う。
  明示的な再読み込み（`no-cache` / `reload`）はネットワークを優先し、デプロイ後のチャンク取得エラーから復旧できるようにする。
  ライセンスなどの静的ファイルへの直接遷移もネットワークを優先する。
  保存済みの画面がなければネットワークから取得し、失敗時は `/offline.html` に戻す。
  更新したHTMLは、参照するentry assetsの保存が完了してから既存キャッシュへ反映する。
  `content-type: text/html` の応答だけを `/index.html` として保存し、アイコンや JSON への
  直接遷移で app shell を上書きしない。
- `/assets/`、`/icons/`、`/emojibase-data/` は runtime cache（cache-first）。
- 公開ユーザーアイコンは専用キャッシュに直近64件を保持し、5分ごとの再確認とSWからの更新通知で反映する。詳細は `docs/oidc-avatar.md`。
- SWのHTTPキャッシュは静的資産と公開ユーザー画像を対象とし、チャットデータはOPFS、認証は既存のOIDCセッションを利用する。
- 背景更新ではビルド時に生成する `pwa-assets.json` とHTMLのentryを照合し、遅延ロードする
  JS・SQLite Worker・フォントも保存してから新しいHTMLを公開する。一部でも取得できなければ旧画面を維持する。
- Service Worker更新で画面と保存済みentryが食い違う場合は、OPFSを開く前に新しい画面へ再読み込みする。
  同じentryの不一致による再読み込みはセッション内で1回に制限し、キャッシュの保存失敗が続いてもループさせない。
  静的HTMLはアプリ用の `/index.html` を更新しない。保存済み画面がある場合は、明示的な再読み込みでも全アセットを保存してからHTMLを更新する。
- 起動時のService Worker準備はユーザー確認と並行して進める。OPFSを開く前には準備完了を待ち、CSP更新の順序を維持する。
- キャッシュ名はビルドごとの entry hash を含む `zoo-shell-<build>`。install 時に index.html から
  決定し、activate で古い `zoo-shell-*` / `zoo-offline-*` キャッシュを削除する。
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

`src/lib/electric/collections.on-demand-offline.browser.test.tsx` が、オンラインで最新ページを読んで coverage を確定させた後に
通信を止めてコレクションを作り直すと保存済みメッセージが出ること、limit が違う未読の要求は loading のままであること、
オフラインでは `hasOlder` が false で古いページを要求しないことを確認する。さらに、load の後に live で新着が
届いて coverage のキー集合が変わっても、オフライン再読み込みで最新ページが出ることを確認する。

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
