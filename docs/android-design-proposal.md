# Android の画面設計案と移行順

最初に、検索の「条件をリセット」だけを標準の `AssistChip` で試す。会話では本文の大きさと押せる範囲を保ち、投稿間の余白を調整する。アプリ全体の寸法やテーマを一度に変えない。

この文書は [`90d0befac`](https://github.com/Zli-UoA/zoo2/commit/90d0befac6d2863017e6e636732e48e9ff703311) を基準にした提案。採用までは [Android のデザイン規則](android-design.md) を使う。進行中の画面変更は下表の担当範囲で進める。

## 並行する変更と取り込み順

チャンネル担当がチャンネルと ActivityPub の処理を 1 本の PR にまとめる。設定を含む Android 全体の取得・保存・更新の詳細設計と実装も Item 288 で扱う。デザイン側は次の単位で見た目と操作を確認する。

| 対象 | デザイン側で扱う範囲 | 処理を担当する側に残す範囲 |
| --- | --- | --- |
| 検索 | リセットの見た目と押せる範囲。次に「自分が参加中」「ボットを除く」の選択表示 | 条件の適用、要求の集約、検索履歴と結果位置は現行のまま |
| 設定 | 変更が及ぶ範囲の見出し、保存中・失敗・再試行の表示 | 端末内の読み書き、アカウントとワークスペースごとの取得・更新、権限の確認 |
| チャンネル（Item 288） | 会話ヘッダーと履歴面、メニューの開閉、背面の読み上げと既読通知の抑止、入力欄、標準ボタン | コールドスタート、キャッシュ、同期、初期位置と復帰、未読判定・既読更新、計測 |
| ActivityPub（Item 282、[#1268](https://github.com/Zli-UoA/zoo2/pull/1268)） | フィード切り替え、投稿作成のヘッダーと下部操作列、紐づけシート、引用元と返信先の表示 | 取得、閲覧・投稿権限、履歴と復元、下書き、公開範囲・送信先の既定値、送信処理 |

1. **先行する変更**　この文書だけを先に確認する。検索は独立して試せる。チャンネルと ActivityPub の処理や計測は並行して進める。
2. **共通ファイル**　処理の PR を先に反映し、後の表示差分を更新後の main に積み直す。同じ要件を先に満たした側を残し、[#1268](https://github.com/Zli-UoA/zoo2/pull/1268) の変更を重ねて取り込まない。
3. **後続の見た目**　チャンネルはヘッダーとメニュー、次に入力欄を確認する。ActivityPub はフィードと投稿作成の表示を動作部分から分けて反映し、次に資料と撮影例を合わせる。両方に必要な部品だけを共通化する。
4. **資料の統合**　両画面の変更が確定したら [設計規則](android-design.md)、[実装手順](../.agents/skills/android-design/SKILL.md)、[デザイン見本](android-design-samples.md) と [再構築時の見本](android-rebuild-samples.md) に採用した項目を反映する。重複した説明を本書から外し、移行後に本書を削除する。

[#1268](https://github.com/Zli-UoA/zoo2/pull/1268) の [`7f0e9842d`](https://github.com/Zli-UoA/zoo2/commit/7f0e9842df4e3e71ad48f5aceaf8c31bb963d14f) と分離前のチャンネル試作がともに変更したのは、上記の設計規則とデザイン見本に加え、`AndroidDesign.kt`、`AndroidScreens.kt`、`ConversationInput.kt`、`TimelineMedia.kt`、`ConnectedScreens.kt`。ファイルを丸ごと移さず、次の境界で照合する。

- `AndroidScreens.kt` の会話では `ConversationPage` の面、開閉の進捗と入力欄をデザイン側で扱う。`TimelinePlacement`、未読の計測、明示リンクの優先順位は処理側に置く。`SystemSurfaceSampleActivity` は計測用の `CHANNEL_PERFORMANCE` を先に入れ、表示用の `CHANNEL_CONVERSATION` を続けて追加する。
- ActivityPub ではフィードのスワイプ判定と戻り先を処理側に残し、選択帯の表示と操作の結び付けをデザイン側で引き継ぐ。`ConnectedScreens.kt` の投稿添付では既存データから表示用の縦横比を渡す。取得・送信処理を追加しない。チャンネルと共用する `ConversationInput.kt` では投稿操作と会話入力を別々に確認する。

## 画面を設計する順序

現行の「UIを先に組む」では固定データで見た目を確かめた後に既存処理を調べる。形から部品を決めると、同じチップでも「選択を切り替える」と「選択画面を開く」の違いを見落としやすい。画面を閉じるまでに表示されなかった内容も保存できるよう、取得と保存の担当を先に決める。

1. 開き方と戻り先、押したときの動作、読み上げ、必要な権限、初めに見せる行、保持する入力を決める。既存の共通部品、状態の管理先、取得・保存の経路を調べる。
2. 固定データから描画する手順を残す。通常、未取得、空、更新中、失敗、権限失効、入力中から該当する状態を選ぶ。押せない状態も示す。
3. 同じ条件で接続後の画面を確認する。操作した結果、遅い応答、再表示、戻る操作の取り消しまで比べる。

### 標準部品の選び方

| 区分 | 選び方と例 |
| --- | --- |
| [公式 Material 3 Expressive](https://m3.material.io/blog/building-with-m3-expressive) | 操作と意味が合う公開 API を優先する。[#1265](https://github.com/Zli-UoA/zoo2/pull/1265) の `ShortNavigationBar` と `WideNavigationRail` は共通ナビのまま使う。 |
| [公式 Material 3](https://developer.android.com/develop/ui/compose/designsystems/material3) | `Button`、`IconButton`、`PrimaryTabRow` などを用途で選ぶ。シートは `ActionSheet` 経由の `ModalBottomSheet`、メニューは `ZooDropdownMenu` 経由の `DropdownMenu` を使う。色、形、内側の余白、ラベルを先に調整する。 |
| 公式 Compose・Activity | 編集中の範囲を保つ `BasicTextField`、行全体の `toggleable`、`AnimatedContent`、`PredictiveBackHandler` を使う。名前、役割、選択・無効状態とフォーカスを確認する。 |
| Zoo 固有 | 親投稿と子リンクの押し分け、通話の音量に応じた波紋、説明と複数の操作を含む会話メニューなどに限る。標準部品で保てない動作、試した API とバージョン、確認結果、再評価する条件を PR に残す。 |

Android アプリ、共通 UI、撮影テストで指定した JetBrains Material 3 1.9.0 は、Android で **AndroidX Material 3 1.4.0** に解決される。Compose UI と Foundation は 1.11.2。[導入候補](android-expressive-follow-ups.md)の `MotionScheme.expressive()` は [1.4.0 の配布ソース](https://dl.google.com/dl/android/maven2/androidx/compose/material3/material3-android/1.4.0/material3-android-1.4.0-sources.jar) で `internal`。個々の画面に似た動きを作り足さない。

[安定版 1.5.0](https://developer.android.com/jetpack/androidx/releases/compose-material3#1.5.0) への更新は別に扱う。[配布 AAR](https://dl.google.com/dl/android/maven2/androidx/compose/material3/material3-android/1.5.0/material3-android-1.5.0.aar) の下限は compileSdk 37 と Android Gradle Plugin（AGP）9.1.0。[API 37 のサポート条件](https://developer.android.com/build/releases/about-agp)に合わせ AGP 9.1.1 以上を選ぶ。[9.1 系](https://developer.android.com/build/releases/agp-9-1-0-release-notes) なら Gradle 9.3.1 以上が必要になる。現行の AGP 8.13.2 と Gradle 8.14.3 からの移行では、開発環境と CI の SDK、Kotlin と共有モジュールのビルドを先にそろえる。依存更新後に各構成の解決結果を確認してから新しい部品を試す。

## 画面ごとの基準と例外

### 検索で先に試す操作

現行の [SearchFilters.kt](https://github.com/Zli-UoA/zoo2/blob/90d0befac6d2863017e6e636732e48e9ff703311/frontend-compose/core/ui/src/main/kotlin/zoo/android/ui/SearchFilters.kt#L81-L109) では、見た目が同じチップでも動作は 3 種類ある。[標準チップ](https://developer.android.com/develop/ui/compose/components/chip)への移行は操作ごとに判断する。

| 操作 | 現行 | 次の差分で確かめること |
| --- | --- | --- |
| 条件をリセット | 条件があるときだけ現れるボタン | `AssistChip` を試す。ラベルと閉じる記号、ボタンとしての読み上げ、操作領域を保ち、1 回押して `ResetSearchFilters` が 1 回だけ届くことを確認する。 |
| 自分が参加中・ボットを除く | 押すと即座に切り替わる `Role.Switch` | 1.4.0 の `FilterChip` は `Role.Checkbox`。オン・オフと即時反映に加え、読み上げの違いを確認する。スイッチの役割を維持する場合は現行の `FilterToggle` を残す。 |
| 送信者・チャンネル・期間 | 選択状態を伝え、押すとシートを開くボタン | 現行の [同名の独自 FilterChip](https://github.com/Zli-UoA/zoo2/blob/90d0befac6d2863017e6e636732e48e9ff703311/frontend-compose/core/ui/src/main/kotlin/zoo/android/ui/SearchFilters.kt#L172-L187) を残す。開くだけでは適用せず、閉じると起点へフォーカスを戻す。 |

最初はリセットだけを変える。共通の検索欄、対象タブ、IME の変換範囲、[入力が止まってから 350ms 待つ処理](https://github.com/Zli-UoA/zoo2/blob/90d0befac6d2863017e6e636732e48e9ff703311/frontend-compose/androidApp/src/main/kotlin/zoo/android/ConnectedScreens.kt#L939-L951)、条件を変えたときの履歴の置換を保つ。開く・適用・リセットごとの要求数を変更前と比べる。色の変化や再描画で検索を発行しない。

### 色、文字、余白

[Material 3 のテーマ](https://developer.android.com/develop/ui/compose/designsystems/material3)に沿って色を用途別に渡す。Zoo の色は [AndroidColors](https://github.com/Zli-UoA/zoo2/blob/90d0befac6d2863017e6e636732e48e9ff703311/frontend-compose/core/ui/src/main/kotlin/zoo/android/ui/AndroidShell.kt#L69-L104)、標準部品への対応は [AndroidShell](https://github.com/Zli-UoA/zoo2/blob/90d0befac6d2863017e6e636732e48e9ff703311/frontend-compose/core/ui/src/main/kotlin/zoo/android/ui/AndroidShell.kt#L189-L205) で確認する。寸法は [AndroidDesign.kt](../frontend-compose/core/ui/src/main/kotlin/zoo/android/ui/AndroidDesign.kt) と既存の [AndroidControlSize](https://github.com/Zli-UoA/zoo2/blob/90d0befac6d2863017e6e636732e48e9ff703311/frontend-compose/core/ui/src/main/kotlin/zoo/android/ui/UiIcon.kt#L35-L49) を参照する。

| 使う場所 | Zoo の基準 |
| --- | --- |
| 投稿と会話 | 白または黒の `background` に `foreground` で本文を置く。日時は `secondary`、リンクは `link`。ヘッダーの黄色を本文に広げない。ホームとプロフィールの投稿グループ間の線、親子の縦線を保つ。 |
| 主操作と状態 | 主操作は黄色（`#FFD400`）と黒。検索・ナビの選択には `headerLight`、チャンネルの絞り込みには無彩色を使う。削除・退出は `destructive` と操作名を併記する。選択・未読・無効は色だけに頼らない。 |
| 文字 | [投稿本文](../frontend-compose/core/ui/src/main/kotlin/zoo/android/ui/AndroidShell.kt)は 16sp、行高 24sp、太さ 400。投稿者名は 600、会話名は通常 400、既読の個人 DM は 500、未読は 700。一般本文の 17sp・行高 25sp を投稿に一律適用しない。 |
| 間隔 | 4・8・12・16・24dp を用途に合わせ、画面端と行内の余白を足した状態で比べる。設定は外側 16dp、区分間 24dp、カテゴリと項目の最小高は 64dp と 56dp。 |

[Android の推奨操作領域](https://developer.android.com/develop/ui/compose/accessibility/api-defaults)は最低 48 × 48dp。背景や図柄を小さくしても、押せる余白を含む領域を分ける。隣のリンクや添付との境界も押して確かめる。[文字と背景のコントラスト比](https://developer.android.com/guide/topics/ui/accessibility/apps)は通常の文字が 18sp 未満、太字が 14sp 未満なら 4.5:1 以上、それ以外は 3:1 以上。シート内の中立ボタンなどに使う 1dp の枠と内外の面との比を 3:1 以上とするのは [Zoo の規則](android-design.md#ポップアップ)。

### 会話で一度に読める量

ローカルの Compose `@Preview` で、同じ日本語の 6 投稿を並べた。Robolectric API 35、密度 2 倍、文字 **100%**、各幅 360dp、本文欄の高さ 560dp、IME なし。明暗とも本文の下端が表示範囲に収まる投稿を数えた。

| 固定例 | 左右の余白 | 上下の余白 | アバターと本文の間 | 送信の円 | 全文が収まった投稿 |
| --- | ---: | ---: | ---: | ---: | ---: |
| A　独立した投稿の現行寸法を使った例 | 各 16dp | 各 12dp | 12dp | 48dp | 5 件 |
| B　会話向けの案 | 各 12dp | 各 8dp | 8dp | 36dp | 6 件 |

本文の文字、送信の操作領域と入力列の高さは同じ。B では 6 件目の下端が 44dp 上がった。複数の余白を同時に変えた固定例で、製品での効果は未確定。送信の円だけを小さくしても、読める行は増えない。

実画面では左右、アバターとの間、上下の順に一つずつ試す。先頭の投稿 ID とオフセットをそろえ、長文、添付、返信、連投でも全文が読める件数と末尾までのスクロール距離を比べる。5 分以内の連投では本文の左端をそろえ、日付・未読・暗号化の区切りでまとまりを分ける。親行のタップと長押し、リンク、添付、返信件数の押し分けを保てない案は採用しない。

### 進行中の画面に合わせる見た目

次は各試作から引き継ぐ見た目。main への反映と、新しい余白案 B の採否は別々に判断する。

| 画面 | 引き継ぐ見た目と標準部品 | 保つ操作・状態 |
| --- | --- | --- |
| 会話・スレッド | 色付きの短いヘッダー、上の角を 28dp 丸めた白・黒の履歴面、枠のない無彩色の入力欄。通話・送信・閉じる操作は `IconButton`。 | 会話名と補足を一つの操作にし、通話を独立させる。ヘッダーが隠れても一覧位置と入力欄を保つ。既存の `InputState`、`ChannelHeaderDetails`、`AndroidUiAction` を使う。 |
| チャンネルメニュー | 現行はヘッダーの直下。試作ではヘッダーに重ねて上端から開き、履歴の上角を 28dp から 16dp へ変える。説明と権限別の操作を含むため専用の面を残す。 | 開いている間と閉じる途中は背面を読み上げず、既読を報告しない。閉じるボタン、外側タップ、戻るで閉じる。取り消すと開いた状態を保つ。 |
| ActivityPub ホーム | 題名の下に `PrimaryTabRow` と `Tab` を使った選択帯を置く。帯と題名をまとめて折りたたむ。 | タップと横スワイプで同じフィードを選び、両端で折り返さない。端の戻る操作とメディア操作を優先し、フィードごとの表示位置を保つ。 |
| 投稿作成・詳細 | `TopAppBar` の下で本文を独立してスクロールする。下部の左に添付・書式・絵文字・紐づけ、右に投稿を置く。紐づけは `FilledTonalButton` と `ActionSheet`。後続案では候補を `ListItem` で並べ、下に検索欄を置く。引用元と返信相手も表示する。 | 狭い幅や長い名前では紐づけを操作列の上に移す。IME の上から投稿できるようにし、送信先と選択範囲を保つ。選択可能なチャンネルだけを絞り込む。 |

設定は `settingsBackground` に `settingsSurface` で項目をまとめ、既存の大見出しを使う。安定版更新後に一組の遷移行で `SegmentedListItem` を試す。スイッチは別に比較し、行全体で切り替えるときは親だけに役割を持たせる。連打、途中反転、暗色での輪郭、保存の最終値がそろうまで [SettingsSwitch](https://github.com/Zli-UoA/zoo2/blob/90d0befac6d2863017e6e636732e48e9ff703311/frontend-compose/core/ui/src/main/kotlin/zoo/android/ui/SettingsSwitch.kt#L26-L65) を保つ。

通話では緑の応答と赤の拒否をラベルごと押せるようにし、短い画面でもミュートを右端、終話を独立した位置に置く。状態不明の操作は再試行ボタンとする。音量の波紋は描画だけを更新し、無音時と動きを減らす設定では止める。接続状態と通話の制御は端末連携側に残す。

## 幅、入力と戻り先

[公式のウィンドウ幅区分](https://developer.android.com/develop/ui/compose/layouts/adaptive/use-window-size-classes)では 600dp と 840dp が境界になる。現行の[数値表](android-design.md#数値と用途)の末尾にある 768dp・1024dp をナビや分割の切り替えに使うと、実装とずれる。Zoo では次の使い分けを保つ。

- 幅 600dp 未満ではトップ画面にだけ下部ナビを出す。600dp 以上は通常の子画面でもレールを使う。840dp 以上で初期展開し、その後は利用者の選択を優先する。通知の未読は 100 件から `99+` と表示し、読み上げには実数を渡す。
- [一覧と詳細の分割](https://github.com/Zli-UoA/zoo2/blob/90d0befac6d2863017e6e636732e48e9ff703311/frontend-compose/core/ui/src/main/kotlin/zoo/android/ui/AndroidScreens.kt#L1226-L1251)は安全領域を除く幅が 840dp 以上で、レール開閉後に一覧 320dp、境界 1dp、詳細 296dp が収まる場合に限る。開閉の途中で分割を繰り返さない。一覧から開いた会話とスレッドは詳細側だけを動かす。
- システムの余白を親子で重ねない。操作列を IME の上に置き、入力、選択、変換範囲を保つ。変換候補の確定で送信しない。TalkBack とキー操作で名前・役割・状態を確認し、行と内側のスイッチに二重にフォーカスさせない。

[予測型戻る](https://developer.android.com/develop/ui/compose/system/predictive-back-setup)では IME、シート、パネルなど最前面の要素を先に閉じる。[ScreenBackHandler](https://github.com/Zli-UoA/zoo2/blob/90d0befac6d2863017e6e636732e48e9ff703311/frontend-compose/androidApp/src/main/kotlin/zoo/android/ScreenBackHandler.kt#L14-L52) が左右の端から受ける進捗は表示にだけ使う。取り消したら位置・下書き・既読を変えない。通知などで遷移先が変わった操作は破棄する。確定したら履歴を一度だけ戻し、指を離した位置から退出を続ける。退出中と背面の画面に編集・送信を渡さない。

会話からは元の一覧、検索条件と位置を保った検索、または開いた通知一覧に戻す。スレッドは開く前の履歴、設定詳細は親カテゴリに戻す。「未読へ移動」で履歴を増やさない。分割から検索・ホームへ戻るときは戻り先の幅でプレビューする。

## 全画面で共有する取得と更新

設定を含む Android の全画面で、読み取り、キャッシュ、ネットワーク経由の更新に[既存の共通経路](request-design.md)を使う。画面は必要な対象と操作を伝え、確定した値、編集中の値、更新中、失敗を区別して表示する。行ごとに通信や保存を始めない。

同じ接続先・ワークスペース・利用者・閲覧権限で再利用できるデータがあれば先に表示する。起動時も画面を開いた後も、最新の値や権限の確認が必要な操作だけを待たせる。取得済みの Shape・DTO を優先し、同じ対象の読み取りを共有する。

書き込みが成功したら同じ範囲の画面に結果を反映する。結果だけでは値が確定しない場合は古い控えを無効にし、必要な再取得をまとめる。先に始まった読み取りで新しい値や入力を上書きしない。

### 設定の適用範囲と保存先

[設定の適用範囲](settings.md#適用範囲の表示)ごとに見出しを分ける。変更が及ぶ範囲と、読み取りや変更の権限を持つ人を区別する。

| 表示する範囲 | 読み取り | 更新 |
| --- | --- | --- |
| この端末 | 端末内の設定を正本とする。通知権限は OS の現在値を使う。端末内で利用者ごとに分けても、同期しない値はここに含める。 | 端末内に保存し、サーバーへ送らない。OS が管理する値は権限の確認後に読み直す。 |
| アカウント | 公開プロフィールなどは接続先とログイン中の本人を特定し、その人のサーバー上の値を正本とする。 | 本人の対象項目だけを更新する。切り替え前の応答を別のアカウントに反映しない。 |
| ワークスペース（インスタンス） | 既定チャンネルなどは接続先の共有設定を正本とする。読み取りは利用者と権限を照合し、[管理者向けの詳細](request-design.md#android-の管理者向け設定)は開いたときに取得する。 | 操作時もサーバーで変更権限を確認する。成功した変更は同じ接続先で閲覧できる画面に反映し、管理データを端末に保存しない。 |

更新に失敗したときは未保存の値を確定済みとして扱わない。直前の確定値と再試行の手段を示す。途中で閲覧権限を失った場合は表示と控えを取り除く。

### HTTP キャッシュとアプリの表示用データ

応答に [`Cache-Control: no-store`](https://www.rfc-editor.org/rfc/rfc9111.html#section-5.2.2.5) があれば、その要求と応答を HTTP キャッシュに保存しない。Zoo の汎用読み取りでも応答を次の表示に再利用しない。[アプリが表示のために保持する項目](android-display-store.md)は機能ごとに保存目的、対象、失効条件を決め、明示した範囲だけを保存する。

例えば[既読状態](request-design.md#android-の未読参加中スレッド)の HTTP 応答は `no-store` で、汎用の `AccountReadStore` に渡さない。一覧と更新結果からチャンネル ID・既読時刻・未読の有無だけをアカウント別の SQLite に保存する。詳細で得た件数や範囲は残さない。

## 画面を開いてから保存するまで

| 担当 | 初回表示と更新の規則 |
| --- | --- |
| 画面遷移 | 起動時は選択中のタブの枠を先に表示し、復元中も切り替えられるようにする。通常のコールドスタートで全画面のスピナーを出さない。起動後もタップが確定したら通信やディスクの完了を待たずに画面を切り替える。 |
| 履歴と表示状態 | [Entry.id](https://github.com/Zli-UoA/zoo2/blob/90d0befac6d2863017e6e636732e48e9ff703311/frontend-compose/androidApp/src/main/kotlin/zoo/android/NavigationHistory.kt#L22-L39) は戻ったときに再利用し、同じ投稿を別の経路から開いた場合と区別する。非同期結果の反映には [navigation.visitId](https://github.com/Zli-UoA/zoo2/blob/90d0befac6d2863017e6e636732e48e9ff703311/frontend-compose/androidApp/src/main/kotlin/zoo/android/NavigationHistory.kt#L143-L158) で履歴と更新番号を照合する。画面の状態と動きには `pageStateKey` と `motionRouteKey` を使い分ける。本文が届いたときに遷移を繰り返さない。 |
| 取得と同期 | メモリと [SQLite の表示ストア](android-display-store.md) を先に使い、不足分は [Session と Repository の共有経路](request-design.md)で非同期に取得する。取得中の更新をまとめて重複取得を防ぐ。複数の画面で同じ設定を開いたとき、非表示・復帰時、アカウントや接続先を切り替えたときの要求数と接続数を比べる。 |
| 初回の配置 | ヘッダーを測り、一覧を最初に見せる前に対象の投稿 ID とオフセットを渡す。検索・通知・リンクでは明示された投稿、再訪時は読んでいた位置、末尾追従中は未読の先頭または末尾を選ぶ。位置が決まるまではヘッダーと読み込み状態を示す。別の行を先に見せない。 |
| 保存と既読 | 取得側で確定した本文を保存する。画面は見えた範囲と位置を別に伝える。同期が追いついたら読んでいる投稿を保ち、自動移動を繰り返さない。最新ページと既読位置を確認した前面の同期済み履歴だけで既読を進める。控え、戻るプレビュー、背面では進めない。 |

[#1267](https://github.com/Zli-UoA/zoo2/pull/1267) ではスクロールせずに閉じると返信の保存が漏れる問題を取得側で修正した。[Compose の副作用](https://developer.android.com/develop/ui/compose/side-effects)は画面の破棄やキーの変更で中断し得る。表示中の購読とフォーカスに使い、本文の保存をスクロール通知やアニメーション完了に依存させない。

[#1254](https://github.com/Zli-UoA/zoo2/pull/1254) のホームでは保存済み写真の復元と描画を待ってから先頭を更新する。写真が表示される前に更新で置き換わるのを防ぐためで、画面の枠や操作は待たせない。この待機を変更するときは初回の写真とライブ更新の両方を確認する。

通常会話、親別の返信、対象別の履歴、既読位置別の未読、復帰用の範囲を区別する。返信の最初のページが空と確定したら古い返信を失効させる。取得失敗では表示中の本文と再試行を残す。ActivityPub で引用元としてだけ読める投稿を、直接閲覧用の詳細として保存しない。

取得開始時と保存・表示時にアカウントと権限の世代を照合する。切り替え後に前の応答を反映しない。認証切れの間は控えを表示せず、同じアカウントでの再認証を待つ。明示的なログアウトでは控えを削除する。非公開チャンネルの退出や閲覧失効では表示・保存内容・戻り先を無効にする。公開チャンネルの退出では閲覧できる本文を保ち、既読位置と参加中スレッドを外す。DM・暗号化・未確認の会話の復号済み本文を SQLite に渡さない。

## 比較と戻し方

通常の比較画像は **文字 100%** で、同じ固定データ、幅、テーマ、IME の状態を使う。文字 180〜200% は折り返し・到達性の検証用に分ける。明暗、320dp と 411dp、600dp と 840dp の前後、短い横画面で確認する。実機では TalkBack、変換中の入力、左右端の戻る操作の確定と取り消し、動きを減らす設定も試す。

| 区間 | 記録するもの |
| --- | --- |
| 起動 | [コールド・ウォーム・ホット](https://developer.android.com/topic/performance/vitals/launch-time)を分け、起動要求から初回描画までの TTID を測る。完全描画を報告する条件が同じときだけ TTFD を比較する。 |
| 読み込み | アカウントの確定、SQLite 読み出し、復号・変換、通信開始から結果確定、保存完了を別々に記録する。並行する時間を足さない。 |
| 描画 | [FrameTimingMetric](https://developer.android.com/topic/performance/benchmarking/macrobenchmark-metrics) で `frameDurationCpuMs`、API 31 以降では `frameOverrunMs` の p50・p95・p99 を取る。Perfetto で再計測、本文・画像処理と退出中の一覧を確認する。 |
| 実際の遷移 | タップからヘッダー、正しい位置の本文、操作可能な状態、動きの終了までを別々に記録する。戻る場合は指を離した時点と退出・取り消しの完了を分ける。[240ms・210ms・120ms](https://github.com/Zli-UoA/zoo2/blob/90d0befac6d2863017e6e636732e48e9ff703311/frontend-compose/core/ui/src/main/kotlin/zoo/android/ui/AndroidDesign.kt#L110-L115) は開く・閉じる・取り消す動きの設定値。 |

**過去の実測**　[#1236](https://github.com/Zli-UoA/zoo2/pull/1236) は API 36 エミュレーター、540 × 1200、アニメーション倍率 1 で各 1 回。入力から最初に観測できた描画完了までは、キャッシュありで 49 → 24ms、履歴が 420ms 後に届く場合は 399 → 478ms だった。[#1267](https://github.com/Zli-UoA/zoo2/pull/1267) は保存済み返信 24 件でアプリ終了後に各 3 回起動し、Compose が復元状態を反映するまでの中央値が 110.3 → 138.2ms だった。正しい本文が読めるまでの時間はこれだけでは判断できない。

比較には同じ端末、OS、リフレッシュレート、温度、リリース相当のビルドとコンパイル条件を使う。変更前後のコミットと試行数を残す。キャッシュあり・なし、遅延、オフライン、再接続ごとに順番を入れ替え、同数回測る。各試行の値、中央値、p95、最大を残し、少数回の結果で優劣を決めない。

既存の検索、会話の初回配置、予測型戻る、表示ストアのテストを先に使う。誤った位置、誤操作、余計な取得、保存漏れ、権限外の表示、繰り返し再現する遅延があれば対象を広げない。権限と保存の修正を保ったまま対象部品の変更だけを戻し、同じ条件で測り直す。
