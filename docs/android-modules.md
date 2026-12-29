# Android のモジュールと検証範囲

Zoo2 の Android 版は 14 の機能に分かれています。共通部品、テスト、端末連携を合わせて 37 の Gradle モジュールがあります。配布するアプリは一つです。アプリケーション ID は `works.zli.zoo` です。機能を別々にインストールしたり、画面ごとに認証や同期を始めたりする必要はありません。配布時には同じアプリから汎用 APK と CPU 別の APK を作ります。

## 依存方向

以前は `androidApp` にほとんどの機能とテストがありました。例えば検索欄を編集したとき、検索結果から開く会話と、検索に関わらない通話を Gradle の依存関係で区別できませんでした。そこで、画面の表示、操作の受付、非同期の結果を採用する条件を同じ機能に置き、実装を使う側を Gradle でたどれるようにしました。

依存先は [gradle/modules.json](../frontend-compose/gradle/modules.json) に定義します。[settings.gradle.kts](../frontend-compose/settings.gradle.kts) がプロジェクトを登録し、[build.gradle.kts](../frontend-compose/build.gradle.kts) が依存を設定します。`api` は利用側のコンパイルにも必要な型、`implementation` はそのモジュール内で使う実装、`test` はテスト専用です。

| 場所 | 所有する処理と制約 |
| --- | --- |
| `:core:domain`、`:core:mvi` | 投稿・既読の規則と `Store`、`StateMachine`、`ScreenStore`。Android に依存しません。 |
| `:core:session` | ログイン中の共有状態と `SessionRepository`、`RequestApi`、`SyncedTable`。共有の Kotlin コードと、フォントやライセンスを取り込む処理もここに置きます。 |
| `:core:crypto`、`:core:device` | 鍵と端末機能の契約。後者の `ScreenPlatform`、`DraftStorage`、`StartupDisplaySource` から既存の保存先や表示データを使います。 |
| `:core:ui`、`:core:content`、`:core:navigation` | デザインと共通部品、画面間で共通の行の変換と辞書の取り込み、経路と履歴。`core` はほかの `core` だけを参照します。 |
| `:data:sync`、`:data:auth`、`:data:crypto`、`:data:platform` | 順に同期・通信、認証、暗号、保存の実装です。各実装は `core` の契約と必要な `:electric4k` だけに依存します。 |
| `:feature:*` | 機能ごとの表示、入力、状態と副作用。参照できるのは `core` と同じ機能の下位モジュールです。ほかの機能への直接参照はテストでも禁止します。 |
| `:platform:notifications`、`:platform:phone`、`:platform:update` | 通知、Telecom、更新の Android 連携。`:platform:phone` は通話の制御と WebView を Android に接続するため `:feature:calls` を使います。 |
| `:shell:state`、`:shell` | ウィンドウが必要とする購読を判定し、画面間の操作をつなぎます。`:shell` は各機能と、端末の更新状態を表示する `:platform:update` を使います。 |
| `:androidApp` | Activity、Service、Receiver、権限と各実装の組み立て。署名、アプリの ID、App Links のホストもここで設定します。 |
| `:testing:session`、`:testing:android`、`:ui-preview` | テストで共有する端末・保存先の準備と、固定データによる画面撮影。配布用 APK には入りません。 |

本体の依存が循環する場合、機能が別の機能を直接参照する場合、モジュールのビルドファイルから定義外のプロジェクトを直接追加した場合は、Gradle の設定時に失敗します。テストが本体を使う向きは本体の依存に含めません。例えば `:core:session` のテストは `:data:sync` の実装で契約を確かめられます。

## 全機能の確認表

各行のテスト名は確認を始める場所です。機能内のテストは実装と同じモジュール、画面をまたぐテストは `shell`、実際の Manifest とアプリを使うテストは `androidApp` にあります。表示条件と購読の終了条件は [画面の状態管理](android-screen-state.md)、個々の操作とテストへのリンクは [操作一覧](images/android-design/review/operations.md) にあります。

| 機能 | 主なモジュールと担当 | テストと確認する条件 |
| --- | --- | --- |
| 会話、返信、履歴、未読 | `:feature:conversation:state` の `ConversationStore` と `:feature:conversation` の `ConversationRoute`、`ConversationBinding` | `ConversationStoreTest`、`ConversationTapTest`、`PrepareConversationTest`、`MessageNoticeReadsTest`。履歴と表示位置の確定前に既読を進めない |
| 送信、再送、下書き、添付、翻訳 | `:feature:conversation` の `ConversationOutbox`、`ConversationAttachments`、`TranslationDetector` | `ConversationOutboxTest`、`RestoredSendsTest`、`TranslationDetectorTest`、`WindowDraftTest`。別の会話や再接続で二重に送信しない |
| 会話のリアクション、編集、削除 | `:feature:conversation` の `ConversationMessages` | `ConversationMessageChangesTest`。送信時の選択、転送カードの失効、暗号化した本文の扱いを確認する |
| チャンネル一覧、探索、DM、メンバー、ピン、編集、スレッド設定 | `:feature:channels` の `ChannelController`、`ChannelWindow`、`ChannelListBinding`、`ChannelSettingsBinding` | `ChannelPinsTest`、`DirectoryInputTest`、`ListBindingTest`、`GroupDmRefetchTest`、`ChannelSettingsCaptureTest`。選択先、参加状態、編集対象を照合する |
| ホーム、ActivityPub、プロフィール、Bubble Chat | `:feature:home` の `FeedController`、`HomeTimeline`、`ProfileEffects`、`BubbleController` | `FeedLifecycleTest`、`FeedControllerTest`、`ActivityPubHomeGestureTest`、`ProfileLiveUpdateTest`、`BubbleControllerTest`。再訪した画面に前の取得結果を混ぜない |
| 投稿、引用、返信、編集 | `:feature:home` の `PostComposer`、`FeedEditor`、`FeedActions` | `PostComposerTest`、`HomePostChannelsTest`、`QuoteNavigationTest`、`SlowComposerTest`。送信完了で次の入力や選択した写真を消さない |
| 全文検索、候補、期間、画像検索 | `:feature:search` の `GlobalSearchController`、`SearchControls`、`SearchWindow` | `GlobalSearchControllerTest`、`SearchPeriodTest`、`ConnectedSearchTest`。戻った後の入力、権限変更と遅い結果を照合する |
| 通知一覧、バッジ、OS 通知、既読、直接返信 | `:feature:notifications` の `NotificationInboxBinding` と `:platform:notifications` の `AndroidPush`、`NotificationActionStore` | `NotificationInboxBindingTest`、`StartupNotificationBadgeTest`、`AndroidPushTest`、`NotificationActionsTest`、`NotificationReplyTest`。未起動時の配送と返信後の既読失敗を扱う |
| キーワード通知 | `:feature:settings` の `KeywordEditor`、`:core:session` の `NotificationKeywordPreferences`、`:data:auth` の `SessionHttpEngine`、`:data:sync` の `NotificationRows` | `SettingsBindingTest`、`SessionHttpEngineTest`、`RepositoryTest`、`AndroidNotificationsTest`。設定画面を開き直したときの保存結果、退出時の通知の取り消し、アプリ内だけに通知する設定を確認する |
| ログイン、再認証、パスキー | `:feature:auth` の `SignInStore` と `:data:auth` の `DeviceAuth`、`AndroidReauth`、`AndroidPasskeys` | `SignInStoreTest`、`DeviceAuthRestoreTest`、`AuthTabCallbackTest`、`ReauthAndPasskeyTest`。古い認証結果で別のログインを変更しない |
| 設定、公開プロフィール、通知設定、更新 | `:feature:settings` の `SettingsContent`、`PublicProfileStore` と `:platform:update` の `UpdateStore` | `NavigationPreferencesTest`、`PublicProfileEditTest`、`InteractionSettingsTest`、`SettingsBindingTest`、`SettingsRoutesTest`、`UpdateStoreTest`、`InstallerSessionTest`。端末設定から更新画面を開いて戻る。翻訳の有効・無効を切り替え、同じ会話で表示を確かめる |
| 管理、承認、Slack 取り込み、共有 SIP | `:feature:admin` の `AdminBinding`、`AdminState`、`SlackImport`。`shell` が SIP の操作を渡す | `AdminSettingsTest`、`AdminSipTest`。権限、対象の更新番号と通話側の操作を照合する |
| 音声、映像、着信、個人 SIP、PiP | `:feature:calls` の `CallStore`、`DeviceCallStore`、`SipStore` と `:platform:phone` の `AndroidPhoneHost`、`ZooConnection` | `CallStoreTest`、`DeviceCallStoreTest`、`SipStoreTest`、`CallBindingTest`、`TelecomIntegrationTest`。通話 ID と権限結果、表示先を照合する |
| 共有、直接共有、転送 | `:feature:share` の `ShareEntry`、`IncomingShareBinding`、`ForwardStore` | `ShareStoreTest`、`OfflineShareDraftTest`、`ForwardedMessagesTest`、`ConversationTapTest`、`OfflineShareEntryTest`。宛先とログインを再確認して下書きに反映する |
| 画像、動画、PDF、HTML、保存 | `:feature:media` の `MediaWindow`、`TimelineMediaBinding`、`DocumentPreviewStore` | `MediaPreviewAccessTest`、`DocumentPreviewCancelTest`、`WindowPreviewTest`、`AttachmentProviderTest`。閉じた後の復号と権限を失った対象の表示を止める |
| 暗号化、端末失効、鍵の照合、QR | `:feature:encryption` の `EncryptionStore`、`VerificationStore`、`RevocationStore` と `:data:crypto` の端末鍵の実装 | `VerificationStoreTest`、`VerificationQrTest`、`RevocationStoreTest`、`E2eeDeviceManagerTest`。対象の端末と取引を照合する |
| Zap の起動、WebView、コード読取 | `:feature:zap` の `ZapStore`、`ZapRuntimeStore`、`ZapWebBundle` | `ZapStoreTest`、`ZapWebBundleTest`、`ZapScanCodeTest`、`ZapDialogCaptureTest`。起動先、終了と再表示を確認する |
| 起動、復元、複数ウィンドウ | `:feature:startup` の `StartupWindow`、`StartupSessionStore`、`StartupInputStore`、`ActivityEntryStore`、`BubbleStore` | `StartupSessionStoreTest`、`StartupInputStoreTest`、`ActivityEntryStoreTest`、`SharedSessionTest`、`AttachedWindowsTest`。同じログインに限って保存した内容を先に表示し、接続前に選んだ宛先を接続後も保つ。最後の画面が閉じたら監視を解く |
| 画面間の移動、同期、表示キャッシュ | `:shell` の `ConnectedScreens`、`WindowBinding` と `:data:sync` の `Repository`、`:data:platform` の `DisplayDatabase` | `WindowStoreTest`、`PredictiveBackTest`、`RepositoryTest`、`DisplayDatabaseTest`。戻る操作、購読数、アカウント単位の保存を確認する |

## OS の入口

[通常の Manifest](../frontend-compose/androidApp/src/main/AndroidManifest.xml) に挙げたアプリ固有のコンポーネントは `androidApp` にあります。通知や Telecom の操作の宛先を指定するのは `AndroidEntry` です。`AndroidEntriesTest` が APK のパッケージ名を使って組み立てた宛先と Manifest のクラス名、外部公開の範囲、Telecom と Shizuku の権限を照合します。

| 入口 | 引き渡す処理 | 主な確認先 |
| --- | --- | --- |
| `ZooApplication` | `AndroidSessions` が認証、同期、端末保存、通知、通話を接続。ウィンドウで共有する `RunningSession` を管理 | `SharedSessionTest`、`AttachedWindowsTest` |
| `MainActivity` | 通常起動、チャンネル・投稿・Zap のリンク、通知、単一・複数の共有。`ActivityEntryStore` と `ShareEntry` に渡す | `MainActivityAppLinkTest`、`IncomingShareTest`、`StartupLoginWindowTest`、`SignInLocaleCaptureTest` |
| `ReauthCallbackActivity` | 再認証の HTTPS リンクを認証中のウィンドウへ戻す | `AuthTabCallbackTest`、`ReauthAndPasskeyTest` |
| `BubbleActivity` | OS の会話バブルから対象のアカウントとチャンネルを開く。`MainActivity` とともに基底クラス `ConversationHostActivity` で添付などの権限を扱う | `ConversationBubblesTest`、`BubbleStoreTest`、`ConversationHostActivityTest` |
| `IncomingCallActivity`、`PhonePictureInPictureActivity` | 着信時のロック画面と通話の小窓を、同じ通話 ID の表示に接続 | `IncomingCallEntryTest`、`CallBindingTest`、`AndroidEntriesTest` |
| `ZooMessagingService`、`NotificationActionReceiver` | FCM 受信と通知ボタンを `:platform:notifications` に渡す | `AndroidPushTest`、`EncryptedPushTest`、`NotificationReplyTest` |
| `ZooConnectionService`、`PhoneService`、`PhoneActionReceiver` | Telecom、通話中の音声と着信操作を `:platform:phone` に接続 | `TelecomIntegrationTest`、`ZooConnectionTest`、`IncomingNotificationTest` |
| `FileProvider` | 指定したファイルだけを外部ビューアに渡す | `AndroidEntriesTest`、`AttachmentProviderTest` |
| `ShizukuProvider` | 更新時に Shizuku のサービスと接続する。公開先は `INTERACT_ACROSS_USERS_FULL` 権限で制限 | `AndroidEntriesTest`、`InstallerSessionTest` |
| `SystemSurfaceSampleActivity`、`ChannelDesignSampleActivity` | [debug 専用の Manifest](../frontend-compose/androidApp/src/debug/AndroidManifest.xml) でシステム通知と画面サンプルを開く | debug APK にだけ含まれることを確認する |

## 移動と責務の変更

`package` と OS が参照するクラス名を保ったファイル移動には、既存の画面、部品、Store、単体テストの配置換えが含まれます。これとは別に、複数機能をまとめて扱っていた箇所を次のように分けました。

- `Session` が要求するリポジトリと API を契約として切り出しました。`Repository`、`ZooApi`、`ElectricTable` は `data/sync` で実装し、`androidApp` が保存済みの一覧と接続します。認証情報の読み取り、鍵、表示用データの保存にも同じ依存方向を使います。
- キーワード通知では、`androidApp` がログイン中の通信に使う `SessionHttpEngine` を `NotificationKeywordRpc` として端末の実装に渡します。設定の読み出しは同じアカウントのウィンドウで共有し、入力中の語は設定画面を開いたウィンドウでだけ保持します。
- `ConnectedScreenState` が扱っていた送信待ちと投稿を、会話の `ConversationOutbox` とホームの `PostComposer` に分けました。送信に失敗したときに戻す下書きや添付は、それぞれの入力先で判定します。画面をまたぐ下書きの引き継ぎは `WindowDraftTest` に残します。
- 会話とスレッドのリアクション、編集、削除は `ConversationMessages` が実行します。平文の編集が成功したら、転送元の控えを失効させます。暗号化した会話では端末の暗号化処理を使います。ホームの投稿の書き込みと連合先の色の取得は `FeedController` が担当します。`shell` は操作を振り分け、対象画面と下書きが同じなら編集画面を閉じます。
- `ConnectedScreens` から会話の履歴、既読と入力中の表示を `ConversationRoute` に移しました。チャンネル編集は `ChannelController`、投稿・プロフィールは `FeedController`、検索は `SearchWindow`、プレビューは `MediaWindow` が扱います。別の画面への操作は `shell` が機能ごとのインターフェースを通じて接続します。
- 起動時に開くリンクや通知の優先順位は `ActivityEntryStore` が決めます。`shell` の `OpeningContent` は宛先を確認できたら、保存した本文と添付を先に表示します。`ConnectedScreens` は同じ宛先で最新の内容を表示できるまで、その本文を引き継ぎます。ホームで選んだ投稿は `FeedController` が開きます。チャンネル一覧は `ChannelListBinding` が最新の参加状況で表示とタップの両方を制限します。
- `MainActivity` から復元中の入力を `StartupWindow`、共有先の選択を `ShareEntry` に分けました。保存先を読む関数を渡すため、どちらの機能もデータ実装や相手の Store を直接参照しません。

## CI の対象を決める手順

[既存のテスト選別](../.github/scripts/test-selection.mjs) が [Android の選別処理](../.github/scripts/android-test-selection.mjs) を呼びます。[CI Android](../.github/workflows/ci-android.yaml) は結果の `android.tasks` をそのまま Gradle の引数に使います。

1. PR とマージキューでは差分全体から Kotlin の追加・編集をモジュールとソースセットに対応させます。本体の変更は、`api` と `implementation` を逆にたどり、直接・間接の利用側をすべて含めます。`test` 経由の利用側はそのテストまでです。テストだけの変更は所有モジュールで止めます。
2. 変更した本体とその利用側に対して、画面をまたぐ操作の組み合わせを調べます。例えば検索では検索結果から会話とメディアを開く操作と、候補からプロフィールやチャンネルを開く操作を確認します。メディア側は権限と遅い応答を検証する `MediaPreviewAccessTest` と `DocumentPreviewStoreTest` を実行します。メディア本体やその依存先も変更したら、メディアの全件を実行します。設定では端末の更新画面と会話の翻訳を確認するために `:platform:update` と `:feature:conversation` を含めます。操作のつながりだけでは、さらに別の操作へ対象を広げません。
3. 起動、認証、通知、アプリの入口と全撮影を加えます。ほかの機能だけを変えたときも、アプリが未起動の状態での通知、既読と返信を確認します。テスト対象に選んだ Android モジュールと `core:ui` で lint を実行し、debug APK と計装テスト用 APK を組み立てます。
4. 共通基盤、共通のテスト準備、アプリと画面の配線、共有する同期・保存の実装、設定ファイル、削除、移動、未分類の入力、差分を取れない場合は全体を検証します。通常の main ビルドと手動実行も全体が対象です。単独ビューアと Web 専用翻訳の既存の扱いは [Android CI の検証範囲](android.md#android-ci-の検証範囲) に従います。

変更元、利用側と撮影を担当するモジュールでは全テストを実行します。通知の起動確認や画面間の関係だけで選んだ場合は、対象を個々のテストに絞ることがあります。再コンパイルが必要かどうかは Gradle の判定に従い、Git の差分から ABI への影響を推測して利用側を外すことはしません。

次のコマンドをリポジトリのルートで実行してください。1 行目は CI が選ぶテストの表示、2 行目はその計画での Gradle の実行、3 行目は選別処理のテストです。追加・編集したファイルのパスは複数指定できます。削除や移動を含むときはパスをすべて省き、全体を検証してください。

```sh
node .github/scripts/android-test-selection.mjs frontend-compose/feature/search/src/main/kotlin/zoo/android/SearchWindow.kt
node .github/scripts/android-test-selection.mjs --run frontend-compose/feature/search/src/main/kotlin/zoo/android/SearchWindow.kt
node --test .github/scripts/android-test-selection.test.mjs
```

`changed` は変更元、`affected` は本体の変更元と利用側、`related` は操作の組み合わせやテスト専用の依存で追加された対象、`tests` は起動確認や撮影も含めた対象です。

全件のコマンドは `frontend-compose` で実行します。

```sh
./gradlew --no-daemon --parallel -Pzoo.android=true -Pzoo.uiPreview=true \
  :androidApp:assembleDebug :androidApp:assembleDebugAndroidTest testDebugUnitTest jvmTest lintDebug
```

以前の `:testDebugUnitTest` でも、Android と JVM の単体テストをまとめて実行できます。撮影テストでは [チャンネル設定の撮影手順](android-rebuild-samples.md)、SQLite の測定では [表示ストアの測定手順](android-display-store.md#ローカル-sqlite-の測定) を参照してください。単独のクラスを以前の `:androidApp:testDebugUnitTest --tests` で指定した場合、クラス名と同じファイルが一つだけあれば、そのモジュールのテストを実行します。クラス指定のない `:androidApp:testDebugUnitTest` はアプリの入口と配線の検証に使います。

main の [公開対象の判定](../.github/scripts/android-release-paths.mjs) はテスト選別と独立しています。Android の本体とビルド設定に加え、通話エンジンが取り込む音声処理や動画、ノイズ除去用のコードも対象にします。テスト専用の変更では APK を公開しません。公開時は `assembleRelease`、`testReleaseUnitTest`、`jvmTest`、`lintRelease` を実行し、汎用と ABI 別の署名を検証します。

## 分割前後の計測

分割前の `8f2614ba1` と、画面間の検証を補った `6066affa2` で、同じ箇所の同じ条件式を書き換えました。検索では `SearchControls.matchesQuery` の早期リターン、公開プロフィールでは `PublicProfileStore.kt` の `ProfileEditor` にある文字数上限の比較順を変えました。どちらも振る舞いと公開する型は同じです。

| 変更箇所 | 従来の全件 | 変更に応じた選別 | 選別後に実行した関係テストの例 |
| --- | ---: | ---: | --- |
| 検索 | 1,672 件、145.9 秒 | 728 件、94.3 秒 | 会話、メディア、ホーム、チャンネル、起動と画面遷移 |
| 公開プロフィール | 1,672 件、145.6 秒 | 929 件、103.0 秒 | 設定から更新画面、翻訳から会話、管理、通話、通知 |

ソースを変更せずに全件を実行した時間は従来版が 122.6 秒、分割後が 136.3 秒でした。分割後は 1,681 件が通りました。従来のテスト名をすべて確認し、機能の分離や画面間の動作を確かめる 9 件が加わりました。`SearchPeriodTest.kt` だけを変更対象として渡した場合は 584 件、66.5 秒でした。この計測ではソースを変更せず、テスト、APK の組み立て、lint の対象を選びました。全件、選別とも 485 枚の画像を出力しました。

### 条件と再現手順

- 同じ macOS arm64 ホスト、JDK 21、Gradle 8.14.3、ワーカー 2 個で、各版を一度ビルドしてから順に実行しました。コンパイルのキャッシュを残し、テスト結果の XML と撮影画像を毎回削除しました。テストは下記の初期化スクリプトで毎回実行します。追試するときは両方の `frontend-compose/repeat.gradle` に保存してください。
- `--no-daemon --parallel -Pzoo.android=true -Pzoo.uiPreview=true` を両方に付け、Gradle の起動から終了までを測りました。GitHub Actions の待ち時間、SDK の導入、別工程の通話エンジンの検査、成果物の転送は含みません。
- 従来版は当時の `ci-android.yaml` の 7 タスクを実行しました。分割後は変更した Kotlin ファイルを [選別コマンド](../.github/scripts/android-test-selection.mjs) に渡し、結果の `tasks` を実行しました。どちらも debug APK を組み立てます。分割後は計装テスト用 APK も組み立て、選んだ Android モジュールで lint を実行します。

```groovy
// 次の Gradle コマンドの -I で読み込む repeat.gradle
allprojects {
    tasks.withType(Test).configureEach {
        outputs.upToDateWhen { false }
        outputs.doNotCacheIf("Compare executed suites") { true }
    }
}
```

```sh
# 分割前の frontend-compose で実行
./gradlew --no-daemon --parallel -Pzoo.android=true -Pzoo.uiPreview=true -I repeat.gradle \
  :testDebugUnitTest :core:ui:testDebugUnitTest :core:ui:lintDebug \
  :androidApp:testDebugUnitTest :androidApp:assembleDebug :androidApp:lintDebug :ui-preview:testDebugUnitTest
```

```sh
# 分割後のリポジトリのルートで実行。引数を省くと全件を測定する
node --input-type=module - frontend-compose/feature/search/src/main/kotlin/zoo/android/SearchControls.kt <<'JS'
import { spawnSync } from 'node:child_process'
import { selectAndroid } from './.github/scripts/android-test-selection.mjs'
const changes = process.argv.slice(2).map(path => ({ path, status: 'M' }))
const { tasks } = selectAndroid('pull_request', changes)
const args = ['--no-daemon', '--parallel', '-Pzoo.android=true', '-Pzoo.uiPreview=true', '-I', 'repeat.gradle']
const result = spawnSync('./gradlew', [...args, ...tasks], { cwd: 'frontend-compose', stdio: 'inherit' })
process.exitCode = result.status ?? 1
JS
```

初回の分割版では検索が 630 件、公開プロフィールが 802 件でした。検索候補からの遷移、設定と会話の連携、撮影モジュールの全テストなどを追加したため、上表とは件数が異なります。初回は従来版、分割版の順で、検索が 155.4 秒と 191.8 秒、公開プロフィールが 245.0 秒と 280.0 秒でした。逆順では検索が分割版 108.0 秒、従来版 165.7 秒でした。公開プロフィールは分割版が 127.2 秒で、従来版は通知取得のテストが失敗したため比較から外しました。移動先のテストではキャッシュと HTTP の処理に同じテスト用の時計を使っています。

[従来版の GitHub Actions](https://github.com/Zli-UoA/zoo2/actions/runs/52195736975) と [初回の分割版の GitHub Actions](https://github.com/Zli-UoA/zoo2/actions/runs/52314724695) では、全件のビルド・テスト・lint の工程にそれぞれ 9 分 42 秒、16 分 55 秒かかりました。どちらも `ubuntu-latest` ですが、キャッシュや実行時刻は異なります。両方の成果物で、画像 485 枚の収録先と SHA-256 が一致しました。

同じホストでもほかの処理の負荷で所要時間は変わります。選別で減ったテスト数と、今回の実行時間は別々に判断してください。
