# Android で保存した画面を更新する

同じアカウントで同じ宛先を開くと、閲覧できる保存データがあればその場で読める。通信中もその表示を保ち、今回の表示に必要な結果がそろったら、一度に切り替える。たとえばプロフィールで名前だけが先に届いても、投稿がそろうまで前の名前と投稿を表示する。新しい投稿一覧が空なら、新しい名前と空の一覧を表示する。

[画面別の取得と再表示](android-cache-reads.md) に呼び出し元と回帰テストを、[表示ストア](android-display-store.md) に SQLite の容量、失効と探索上限を記す。[画面の状態管理](android-screen-state.md) と [通信設計](request-design.md) の役割分担を使う。

## どこで結果をそろえるか

`frontend-compose/core/session` の `DisplayRead.kt` と `DisplaySources.kt` が最初に使える値と今回の結果を区別する。保存形式と通信手段は各取得元が決める。画面の Store は宛先、訪問、入力、表示位置を所有し、受け取った結果がその画面にまだ属するか検査する。Compose は準備済みの画面状態を描き、入力や表示範囲の変化を伝える。

| 読み方 | 共通処理 | 呼び出し元が受け持つ条件 |
| --- | --- | --- |
| 1 回の要求 | `DisplayRead.collect` が保存値と最新値の読み取りを並行して始める。`and` は保存値同士、最新値同士を組み合わせる。`parallel` は一組として保存するデータの取得時にも使う | `current` でアカウントの生存、宛先、要求、変更や閲覧権限の世代を確認する。途中で別の処理を待ったら、公開と保存の直前にも確認する |
| 継続的に届く行 | `DisplaySources.and` は各取得元の `saved` 同士と `current` 同士をそろえる。`select` は再確認中の前回の確定表示を保つ。`DisplayHistory` は接続を替えたとき前回値を控えに戻す | `Repository` と `Session` が接続を管理する。画面は表示用の変換中に入力が変わっていないか `valid` などで確かめ、違う宛先から前回表示を引き継がない |
| 設定などの小さな読み取り | `ReadResource` にパス、版、保存できる型と項目、保存方針を定義する。`AccountReadStore` は同じサーバーと利用者の窓で復元値と実行中の読み取りを共有する | `Session.readProjection` または `DisplayEntry` から取得する。保存済みの表示だけで編集、承認、送信の権限を与えない |
| 同じ投稿とプロフィールを開いた複数の窓 | `DisplayUpdates` は後の要求で確認した結果を全窓へ渡し、遅れて完了した古い要求を退ける。同じ保存先への書き込みだけを順に行う。すべての処理が終わると順序の記録を捨てる | `HomeTimelineCache` の件数と容量を守る。画面ごとのスクロール位置、返信の下書きやフォロー操作はほかの窓から上書きしない |
| 同じ通信の共有 | `SharedReadRequests` は進行中の処理だけを共有する。`Session.displayResponse` のキーにパス、接続と表示の世代、ETag、選択取得の条件が入る | GET は `readDisplay` を通す。`readEntries` が受け付ける POST はホームと連合通知の ID 指定読み取りだけ。更新、認証、操作の実行は合流させない。添付の閲覧 URL の取得は同じ ID と取得条件で共有する |

最後の購読が終わると共有中の取得を取り消す。直後に同じキーで再び開いた場合、前の通信の解放を待ってから取得する。別の宛先や次の接続は進められる。添付画像の確認は、最後の閲覧者が離れても同じセッション内で終える。閲覧できなくなった画像が端末に残るのを防ぐためだ。文書だけの取得は閉じたときに取り消す。画像と文書が同じ確認を共有したら、画像の確認を最後まで続ける。回線を切り替えたら、前の接続から届く成功と拒否の両方を無視する。

通信と DB の読み書きは取得元で行う。画面用の整列、索引作成、行の変換には `Session.prepareDisplay` または各取得元の表示用ディスパッチャーを使う。ひとつの表示を作るために必要なデータをそろえてから、変換済みの状態を渡す。画像、追加のリアクション、翻訳など、表示中の本文を変えずに足せるものは個別に更新する。

## 空、失敗、失効

| 結果 | 表示と保存 |
| --- | --- |
| 控えなし | `null` で表す。今回の結果が届くまで、他の画面や条件の値を代用しない |
| 保存値が先に到着 | 有効なら表示する。通信の終了や画像の展開を待たない |
| 最新値が先に到着 | 条件を確認して採用する。後から届く保存値で戻さない |
| 確認済みの空、削除 | 空の値を採用し、再表示に使う保存範囲も更新する。削除済みの行は古い範囲からも除く |
| 一時障害、オフライン、壊れた応答 | 有効な表示を保つ。一部の取得だけが成功しても、前の組と混ぜない。必須の配列がない応答と空配列を区別する |
| 閲覧拒否、対象の消滅、退室 | 対象の表示と操作を止め、再利用を禁止する。通常の表示要求では 401、403、404、410 を `deniesDisplayAccess` で判定する。並行する別の取得が取り消しに応じなくても失効を伝える |
| 編集、別の宛先、画面の破棄、アカウント変更 | 古い要求の成功、エラー、失効を新しい表示に渡さない。未送信の入力を読み取り結果で上書きしない |

たとえば Electric の `must-refetch` は取り直しを求める通知であり、空の確定や権限の取り消しを意味しない。同期済みの行とその接続での確認を分け、応答の配信が完了してから現在の行として使う。閲覧できなくなったことを確認できれば、他の取得を待たずにその範囲を除く。

## 何を端末に残すか

`data/platform` の `AccountReadStore.Registry` はサーバーと利用者ごとに保存先を分ける。`ReadResource` の識別子と正規化したパスで保存場所を決め、読み出すときに版と項目を検査する。版違い、破損、移行後の古いファイルは表示に使わない。ログアウト時に書き込みを止め、失効したストアからの再採用を防ぐ。

HTTP の応答を使い回す条件と、アプリが閲覧済みの項目を表示用に保存する条件は別に扱う。たとえば会話には既存の範囲、参加資格、暗号文の保存規則を適用する。任意の応答を SQLite に書く仕組みは設けない。`ReadResource` は許可した項目だけを符号化し、`CachePolicy.Excluded` または `no-store` の結果を共有の初期値にせず、古い保存値も取り除く。各画面が開いている間に使う値の範囲と、端末に残せる項目は[画面別の一覧](android-cache-reads.md)に示す。

## 既存の仕組みと Store 5 の比較

[Android のオフライン優先設計](https://developer.android.com/topic/architecture/data-layer/offline-first) はデータ層でローカルとネットワークの取得元を扱う。Zoo2 で画面間の共有に使うのはセッションとリポジトリで、設定には既存のアカウント別ストアを使う。共通化したのは取得の並行実行、表示の採用、失効と同じ要求の共有である。

| 候補 | 使える機能と今回の判断 |
| --- | --- |
| `ReadResource` と `AccountReadStore` | 版、保存項目、拒否、変更の競合を扱える。設定の読み書きに使う。会話の購読やページ範囲は既存のリポジトリが管理する |
| `Repository` と Electric4k | 同じ Shape の購読を共有し、[Electric の HTTP API](https://electric.ax/docs/sync/api/http) の同期完了と取り直しを区別する。単発の設定や投稿 API まで Shape 化する必要はない。Android は [Electric4k の固定版](https://github.com/Kai-Z-JP/Electric4k/tree/c11481aa17c2366453cf74bbc539e2b6eea748fd) をソースからビルドする |
| SQLite | [トランザクションの分離](https://www.sqlite.org/isolation.html)を使い、保存範囲と失効印を一緒に更新する。画面の訪問や回線の変更は DB の外で判定する。通信中にトランザクションを開いたままにしない |
| Store 5 | `StoreReadRequest.cached(key, refresh = true)` と `SourceOfTruth` で保存値と更新を配信できる。5.1.0-beta01 の `RealStore.diskNetworkCombined` は通常の保存値読み取りで、最初のローカル結果を受けてから取得を進める。今回の並行開始、複数の必須結果の一括採用、失効の先行通知には追加の処理が要る。既存の共有処理と保存層を利用し、新しい依存は増やさない |

[Store の導入例](https://store.mobilenativefoundation.org/docs/quickstart) は 5.1.0 を記載している。照合した [Maven Central の公開版](https://repo.maven.apache.org/maven2/org/mobilenativefoundation/store/store5/maven-metadata.xml) と [GitHub のリリース](https://github.com/MobileNativeFoundation/Store/releases/tag/5.1.0-beta01) は 5.1.0-beta01 で、比較には同版の配布ソースを使った。[Android 用 POM](https://repo.maven.apache.org/maven2/org/mobilenativefoundation/store/store5-android/5.1.0-beta01/store5-android-5.1.0-beta01.pom) の Kotlin、coroutines、serialization はそれぞれ 2.3.21、1.11.0、1.11.0。Zoo2 の `frontend-compose/build.gradle.kts` は 2.3.20、1.10.2、1.8.1 を使う。採用時には依存解決後のバージョンと実機での互換性を確かめる必要がある。
