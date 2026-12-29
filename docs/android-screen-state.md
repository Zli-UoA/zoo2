# Android の画面の状態管理

会話とスレッドでは、保存した位置、同期した行、既読位置が届く順序は一定ではありません。行の準備が終わる前に新しいページを「取得済み」として扱うと、空の一覧が見えたり、別の位置で既読を送ったりするおそれがあります。そこで、同じ範囲の本文と位置をまとめて画面に渡します。

ほかの画面でも、保存した本文を表示してから今回の結果に切り替えます。[保存値の採用条件](android-cache-first.md)と[各画面の取得先、保存先、回帰テスト](android-cache-reads.md)を参照してください。

## モジュールの依存方向

Android の各画面は状態を受け取り、利用者の操作を Store に送ります。Store は操作と取得結果を順に処理し、次の状態を公開します。これが MVI の流れです。Clean Architecture の依存方向に沿って、業務規則と購読条件は Android から独立させます。

| モジュール | 責務 | プロジェクト内の依存先 |
| --- | --- | --- |
| `:core:domain` | 投稿できる条件、未読の境界、既読位置まで取得できたかの判定 | なし |
| `:core:mvi` | 画面共通の `Store<State, Intent>`、状態の遷移と副作用の実行 | なし |
| `:feature:conversation:state` | 会話の状態、操作、更新の順序、処理結果の採否 | `:core:domain`、`:core:mvi` |
| `:shell:state` | ウィンドウの表示先と購読条件 | 本体はなし。テストで `:core:mvi` を使用 |
| `:feature:*` | 各画面の表示と操作、Store と Android の接続 | `:core:*` と同じ機能の状態管理 |
| `:shell` | 画面の切り替え、別の画面に渡す操作と結果 | 各機能、共通契約、`:shell:state`、`:platform:update` |
| `:data:*` | 同期・通信、認証、暗号、保存の実装 | 共通契約、Electric4k |
| `:androidApp` | OS の入口、アカウントとウィンドウごとの実装の組み立て | `:shell`、各機能、共通契約、データ実装と OS 連携 |

`:core:domain`、`:core:mvi`、`:feature:conversation:state`、`:shell:state` は Compose、SQLite、HTTP、JSON の型に依存しません。例えば `ConversationStore` は、表示を準備する `ConversationInput` と、送信や追加取得を実行する `ConversationActions` を受け取ります。`:feature:conversation` の `ConversationBinding.kt` が Android の実装を渡します。

ウィンドウや一覧など、表示中の対象が変わると購読先が変わる画面では `ScreenStore` を使います。画面が渡した表示条件から、Store は必要な読み取りを選びます。同じ要求を維持し、取り消すのは不要になった要求だけです。完了した単発の要求は表示条件から外れるまで繰り返しません。保存や送信は操作として別に受け付けます。

`:shell` の `ConnectedScreens` が表示先を選び、`ConnectedScreenState` が機能間の操作をつなぎます。例えば検索結果から会話を開くときは、`:feature:search` で候補の権限を照合し、共有の履歴に移動先を渡します。`:feature:conversation` がその訪問の履歴と下書きを復元します。両者は同じアカウントの `Session` と `SessionRepository` を使います。

各機能の実装とテストの置き場所、Gradle で制限する依存方向は [Android のモジュールと検証範囲](android-modules.md) にあります。

## 各画面と起動経路

`AndroidScreen` の全種類と、OS から直接開く画面やダイアログについて、状態を発行する処理と読み込みを止める条件を示します。中央の列にはクラス名とファイル名を載せています。

| 画面・起動経路 | 状態と接続先 | 取得・操作の範囲 |
| --- | --- | --- |
| 通常起動、App Link、通知、再認証、会話バブル | `ActivityEntryStore`、`StartupWindow`、`StartupSessionStore`、`BubbleStore` | 起動先とアカウントを照合する。復元中のリンクは同じ対象の読み出しを共有し、ウィンドウを閉じた後の結果は使わない。 |
| 起動時の読み込みと保存済みの画面（`OpeningConversation`、`PostLoading`） | `ActivityEntryStore`、`OpeningContent`、`FeedController`、`ChannelListBinding.kt` | 宛先を確認できたら、保存した本文と添付を先に表示する。接続前に別の画面を選んだり入力したりした場合は以前のリンクを開き直さない。接続直後は表示中の行を引き継ぎ、参加資格を失ったチャンネルを除く。 |
| ログインとキャッシュからの起動（`SignIn`） | `SignInStore`、`AndroidLoginStore`、`StartupPageStore`、`StartupInputStore` | 前面でだけ認証を始める。復元中に受け付けた操作は接続先を確認して引き継ぎ、送信直前にも参加と投稿制限を確認する。 |
| ホーム（`Home`）、プロフィール（`Profile`） | `HomeBinding.kt`、`FeedController`、`FeedBinding.kt` | 端末に保存したタイムラインを先に読み、表示中に差分を取得する。プロフィールの再訪や再試行では、前の対象の結果を混ぜない。 |
| 投稿の読み込み、詳細、返信、新規投稿、編集（`PostLoading`、`Post`、`NewPost`、`EditEntry`） | `FeedBinding.kt`、`FeedEditor.kt`、`PostComposer` | 投稿、引用元、入力候補と返信先を区別する。写真の選択や送信の完了が遅れても、次の編集を上書きしない。 |
| 通知（`Notifications`）、バッジ | `NotificationInboxBinding.kt`、`WindowBinding.kt` | 同じ一覧と既読状態から未読数と通知行を作る。重複する通知の既読要求はまとめる。 |
| Bubble Chat（`Bubble`） | `FeedBinding.kt`、`WindowBinding.kt` | 本体と参加者一覧で参加者を共有する。ほかの画面に覆われた場合は定期更新を止める。 |
| チャンネル一覧と分割表示（`Channels`）、全文検索（`Search`） | `ListBinding.kt`、`ChannelListBinding.kt`、`SearchBinding.kt`、`ChannelPins` | 保存順、未読、保留中の DM を一覧に反映する。検索入力をまとめ、結果と入力先が一致する間だけ使う。予測型の戻る操作で追加の購読は始めない。 |
| 人物、Bubble Chat 参加者、チャンネル探索、DM、スレッド参加者、メンバー、招待（`Directory`） | `DirectoryBinding.kt` | 既存の名簿や参加状態を使い、対象を選ぶときにも利用資格を確認する。 |
| 会話を開く途中、本文、返信（`OpeningConversation`、`Conversation`、`Thread`） | `ConversationStore`、`ConversationRoute.kt`、`ConversationOutbox` | 同期データと保存位置を同じ訪問で照合する。本文と入力の準備を分け、既読を送るのは対象の範囲が確定してからにする。 |
| チャンネルとスレッドの設定、作成・編集（`ChannelSettings`、`EditChannel`、`SettingsDetail`） | `ChannelSettingsBinding.kt`、`ChannelController`、`ListBinding.kt` | 選択中のチャンネル、参加と管理権限を照合する。暗号化確認から戻る場合も同じ対象を使う。 |
| 設定一覧、詳細、公開プロフィール（`Settings`、`SettingsDetail`、`EditChannel`） | `SettingsBinding.kt`、`PublicProfileStore`、`AccountReadStore` | 表示中の項目だけ操作できる。別のウィンドウで保存した後に古い読み出しが返っても編集結果を保つ。 |
| アプリの更新、端末の失効 | `UpdateStore`、`RevocationStore` | 更新の監視と手動ダウンロードを区別する。失効操作は確認した端末と記録に限る。 |
| 管理者、初期チャンネル、トピック、タイムライン、投稿制限、アプリ承認、共有 SIP、Slack 取り込み、外部連携 | `AdminBinding.kt`、`AdminState.kt`、`SipStore` | 表示と復帰で管理権限を確かめる。既存の名簿とチャンネルを再利用し、共有 SIP では通話側の取得と操作を使う。 |
| 着信、通話（`Call`）、小窓、通話設定、個人 SIP | `CallStore`、`DeviceCallStore`、`MicrophoneStore`、`SipStore` | 通話 ID と画面の寿命を分ける。古い着信、小窓、マイク権限の結果で別の通話を操作しない。 |
| 共有、ショートカット、転送 | `ShareEntry`、`IncomingShareBinding.kt`、`IncomingShareDirectory.kt`、`ForwardStore.kt` | 表示中は宛先とピン順を更新する。確定時にも転送元と宛先の権限を確認する。 |
| メディア、PDF、HTML、添付の保存 | `MediaWindow`、`TimelineMediaBinding.kt`、`DocumentPreviewStore` | 対象を閉じたときは復号を中止し、外部に渡す前にも対象へのアクセスを確認する。 |
| 暗号化、端末確認、QR、Zap | `EncryptionBinding.kt`、`VerificationStore.kt`、`ZapStore` | 表示中の確認依頼、取引、起動リンクの対象を分ける。画面を離れた後に届いた結果を別の対象に使わない。 |
| キーワード通知の設定（`SettingsDetail`） | `SettingsBinding.kt`、`KeywordEditor`、`NotificationKeywordPreferences` | 同じアカウントの読み出しをまとめる。画面を離れても保存を続け、再表示時は保存の完了を待って読み直す。 |
| OS 通知の返信・操作 | `NotificationActionStore` | アカウントと操作先を照合する。返信が完了した後は、既読処理に失敗しても返信を繰り返さない。 |

## 状態を持つ範囲

- アカウントごとのセッションが購読、端末のキャッシュ、送信中の処理を管理します。同じ会話を二つのウィンドウで開いても、メッセージの購読は一つです。同じ会話で、保存範囲と読み出しの世代が一致する場合だけ、進行中の読み出しを共有します。
- ウィンドウごとに履歴を持ち、訪問ごとに Store を作ります。スレッドやリンクの移動先が変わったときは、以前の訪問の Store を閉じます。スレッドを開く直前の親の表示は、同じ訪問で表示条件が一致するときに再利用します。閲覧権限を失った会話には戻れません。
- 入力欄では、編集中の文字、選択範囲、変換、フォーカスを扱います。宛先別の下書きと送信中の本文は既存の処理で管理し、送信時には訪問、宛先、現在の接続の参加状態と投稿制限を確認します。受け付けた送信は画面を閉じても継続します。
- Compose はスクロールや戻る操作の途中の位置を扱います。Store に渡す既読候補は同期で確定した親投稿の ID です。前面の会話で、既読位置と表示範囲を確認できたときだけ送信します。保存した本文の表示だけでは既読は進みません。

## 保存した位置から最新の表示まで

1. 通常の方法で会話を開くと、見出しと入力欄を先に表示します。保存位置の読み出しと同期を並行し、どちらが先に終わっても、位置の確認中は空の一覧を確定しません。リンクと未読の履歴は専用の `HistoryReader` が選んだ範囲を使います。
2. [`ElectricTable`](../frontend-compose/data/sync/src/main/kotlin/zoo/Repository.kt) は確定した行、楽観更新を反映した行、ページの端を一つの `MessageBatch` にまとめ、[`SyncedTable`](../frontend-compose/core/session/src/commonMain/kotlin/zoo/SyncedTable.kt) の `messageBatch` で渡します。取得をやり直すたびに世代を進めます。通信中のフラグだけが変わった場合は、表示する内容の更新番号を進めません。
3. Store は通常の会話と返信の同期結果と保存位置を直接受け取ります。表示用の変換は一度に一つ実行し、その間に届いた入力は最新の一つを残します。古い結果は表示や既読に使いません。表示条件が同じ行は次の変換で再利用できます。
4. `PrepareConversation` が本文、順序、ID から位置を引く索引、未読の境界、復元位置をまとめます。更新に失敗したら読める本文を保ちます。初回に空と確定するには、表示対象の取得が完了している必要があります。
5. 保存位置が最新ページの外にあれば、保存した投稿の前後を取得します。新着やカードの高さが変わったときは、末尾を追っている場合に限って末尾へ移動します。履歴の復元中に送信した場合は、送信 ID の変化を確認して最新の表示に戻ります。

## 実行スレッド

| 実行先 | 処理 |
| --- | --- |
| Main | 操作の受け付け、副作用の開始、状態の反映、Compose の構成・測定・描画、フォーカスと OS の操作 |
| `Dispatchers.IO` | SQLite とファイルの読み書き、暗号ストアでの復号 |
| `Dispatchers.Default` | 端末に保存した会話や履歴の JSON の展開、タイムライン・通知行の作成、QR の生成 |
| `Default.limitedParallelism(1)` | Android のセッション内で会話の同期結果を展開し、変更行と履歴を照合します。保存する範囲の選択と JSON への変換にも使います。 |
| `Default.limitedParallelism(2)` | 通信応答の JSON の展開、名簿と検索結果の絞り込み、訪問別の表示範囲の選択、並べ替え、日時と本文の変換、索引と区切りの作成、変更のない行の照合 |

Main に残るセッションの処理には、受理した行の反映や送信待ちの行との照合もあります。表示用の変換を移した後も、CPU プロファイルではこれらと画面の構成・測定を分けて確認します。IO と Default はワーカースレッドを共有するため、実行先の区別にはコードの確認も必要です。

## 画面や起動経路を追加するとき

1. アカウント、ウィンドウ、訪問、部品のどこまで状態を共有するか決めます。複数の画面で使う業務規則は `:core:domain` に置きます。
2. 機能ごとに状態と操作を定義します。`StateMachine` の Reducer は現在の状態とイベントから次の状態と副作用を返す純粋関数とし、Main で順に適用します。UI は読み取り専用の `StateFlow` を購読し、操作を `dispatch` で渡します。
3. 副作用が必要とするインターフェースを機能側に置き、Android 側で既存の取得・保存処理を接続します。取得結果には対象と更新番号を持たせます。送信や保存の操作は、表示更新の集約から外します。
4. 遅い応答、失敗、離脱、再訪、権限変更、二つのウィンドウを検証します。移行前後で通信数、最初に見えた内容、入力とスクロール位置、Main の CPU 時間を比較します。

関連する仕様は [Android のデザイン](android-design.md)、[表示用データの保存](android-display-store.md)、[リクエストと接続](request-design.md) にあります。
