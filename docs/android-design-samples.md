# Zoo2 Android の UI デザインサンプル

作り直しブランチの描画は [新しい Compose 実キャプチャ](android-rebuild-samples.md) を参照する。

**デザインモック**は画面を作るときの参照画像。**Compose 実キャプチャ**は撮影条件の記載がない限り API 35 の Robolectric でテストデータを使ってアプリの部品を描画したもの。複数のモックで同じ画面が登場する場合、チャンネル名・入力欄・アイコン操作は下の個別サンプルを優先する。 チャンネルの入力とメニュー、ActivityPub の連携先は Android 16 エミュレーターで撮影した。現行の操作は[設計規則](android-design.md)と実キャプチャを参照する。

## トップと子画面

![ホームのタイムライン切り替えとユーザー検索](images/android-design/rebuild/home-light.png)

[ライトとダークの実キャプチャ](android-rebuild-samples.md)では、ホームとチャンネル一覧は先頭のタブと右端の操作、検索は最初の入力欄を比べる。通知では背景の光が一覧の上端まで続く。設定にはスクロールで縮む大見出しを使う。

| 画面 | Compose 実キャプチャ | 見る箇所 |
| --- | --- | --- |
| ホーム | [タイムライン](images/android-design/home.png) | 枠を減らした投稿、無彩色の本文面、投稿アイコン |
| 読み込み中のバー | [ホームの新着](images/android-design/rebuild/home-loading-new-notes.png)・投稿詳細の返信（[ライト](images/android-design/rebuild/post-loading-replies-light.png)・[ダーク](images/android-design/rebuild/post-loading-replies-dark.png)） | ホームは一覧の上端、投稿詳細はヘッダーの下端に重ね、新着ボタンや本文の位置を保つ |
| ホームの返信先 | [ライト](images/android-design/rebuild/home-reply-context-light.png)・[ダーク](images/android-design/rebuild/home-reply-context-dark.png) | 本文と引用を含む親投稿、表示できない親の案内、それぞれの返信までの縦線 |
| 連合先のプロフィール | [ライト](images/android-design/rebuild/profile-light.png)・[ダーク](images/android-design/rebuild/profile-dark.png) | 表示名と自己紹介に同じ絵文字を表示し、ホストを省いたメンションを連合先へリンクする |
| プロフィールの返信先 | [ライト](images/android-design/rebuild/profile-reply-attachments-light.png)・[ダーク](images/android-design/rebuild/profile-reply-attachments-dark.png) | 添付のみの親投稿と返信を縦線で接続。添付をタップするとプレビューが開く |
| 会話の返信件数 | [ライト](images/android-design/rebuild/conversation-replies-light.png)・[ダーク](images/android-design/rebuild/conversation-replies-dark.png) | 返信順に3人のアバターを表示する例と、返信が未同期で件数と矢印だけを表示する例 |
| チャンネル | [ライト](images/android-design/rebuild/channels-light.png)・[ダーク](images/android-design/rebuild/channels-dark.png) | 虫眼鏡でチャンネルを探し、＋でチャンネルを作成する。「すべて」「未読」「スレッド」の右に操作を並べる。公開は #、非公開は南京錠、暗号化は鍵穴のある南京錠で示す。 |
| チャンネル一覧の未読メンション | [ライト](images/android-design/rebuild/channels-mentions-light.png)・[ダーク](images/android-design/rebuild/channels-mentions-dark.png) | 「運営」は3件、「開発」は103件で、右端に「3」と「99+」を表示する。通常の未読だけがある「雑談」は太字で示す。 |
| チャンネル一覧のスレッド | [600dp・参加中のスレッド](images/android-design/rebuild/channels-600-joined-threads-light.png)・[スレッド選択時](images/android-design/rebuild/channels-thread-selected-light.png)・[分割表示で該当なし](images/android-design/rebuild/channels-threads-empty-tablet-light.png) | 親チャンネルの下にスレッドを並べる。長いタイトルは末尾を省略し、返信数を右端に残す。 |
| チャンネルフォルダ | [フォルダー外の行と混在](images/android-design/rebuild/channels-folder-overview-light.png)・[未読ありで折りたたみ](images/android-design/rebuild/channels-folder-collapsed-unread-dark.png)・[スクロールした状態](images/android-design/rebuild/channels-folder-overview-scrolled-dark.png) | フォルダーの行だけをつなぎ、フォルダー外は同じ色と角丸の面を1チャンネルずつ置く。未読の会話があるフォルダーは、閉じてもフォルダー名の太さと読み上げで状態が分かる。 |
| 文字拡大・分割表示 | 320dp・文字倍率200%（[日本語](images/android-design/rebuild/channels-320-large-text-dark.png)・[英語](images/android-design/rebuild/channels-320-large-text-en-light.png)）・[1024dp・会話と選択行](images/android-design/rebuild/channels-unread-only-tablet-light.png) | 狭い幅では長いタブラベルを折り返し、広い幅では会話と一覧を並べて選択行を丸い面で示す。 |
| 通知バッジ | [下部ナビ](images/android-design/navigation-320-light.png)・[左レール](images/android-design/navigation-600-dark.png) | 未読3件と100件以上の表示 |
| 840dp の一覧＋会話 | 展開（[ライト](images/android-design/navigation-840-conversation-light.png)・[ダーク](images/android-design/navigation-840-conversation-dark.png)）、折りたたみ（[ライト](images/android-design/navigation-840-conversation-collapsed-light.png)・[ダーク](images/android-design/navigation-840-conversation-collapsed-dark.png)） | 文字サイズ100%。左レールを開閉しても、一覧と会話を表示できる幅がある。 |
| 通知 | [通知一覧](images/android-design/notifications.png) | 送信者、通知元、抜粋、未読表示 |
| Bubble | [Bubble](images/android-design/bubble.png) | 初期状態では下部タブから開く。 |
| 設定 | [設定トップ・表示と操作・テーマのライト／ダーク](android-rebuild-samples.md#設定の大見出しとグループカード) | 大見出し、角丸カード、スイッチと単一選択。 |
| 非表示タブの設定例 | [ライト](images/android-design/rebuild/navigation-bar-light.png)・[ダーク](images/android-design/rebuild/navigation-bar-dark.png) | チャンネルを先頭に移し、Bubble を隠した例。設定トップをスクロールすると「非表示のタブを開く」のグループに Bubble Chat が表示される。 |
| 下部ナビゲーション | [ライト](images/android-design/rebuild/navigation-bar-editor-light.png)・[ダーク](images/android-design/rebuild/navigation-bar-editor-dark.png) | 行の先頭のハンドルをドラッグして順序を変え、右のスイッチで表示を切り替える。設定は末尾に固定する。「起動時に開くタブ」で表示中のタブを選ぶ。例では検索を選んだ。 |
| 幅の広い画面 | [設定トップ（ライト）](images/android-design/rebuild/navigation-rail-light.png)・[設定トップ（ダーク）](images/android-design/rebuild/navigation-rail-dark.png)・[編集（ライト）](images/android-design/rebuild/navigation-rail-editor-light.png)・[編集（ダーク）](images/android-design/rebuild/navigation-rail-editor-dark.png) | 左のレールにも同じ表示と順序を反映する。編集中も設定を選択状態にする。 |
| 投稿詳細・会話・スレッド | [投稿詳細](images/android-design/rebuild/post-light.png)・[会話](images/android-design/channel-editor-idle.png)・[スレッド](images/android-design/rebuild/thread-light.png) | 子画面ではタブを隠し、入力操作は下に置く |
| メンション補完 | [ライト](images/android-design/rebuild/composer-mention-light.png)・[ダーク](images/android-design/rebuild/composer-mention-dark.png) | アバターまたは頭文字、ユーザー名、表示名を並べる。入力直後は先頭行に選択色を付けない |
| チャンネル補完 | [ライト](images/android-design/rebuild/composer-channel-light.png)・[ダーク](images/android-design/rebuild/composer-channel-dark.png) | 日本語の直後の `#` から候補を絞り込む。上の角だけを丸めた枠の内側に余白を取り、閉じるボタンを省く |
| 本文のチャンネル名 | [ライト](images/android-design/rebuild/channel-link-light.png)・[ダーク](images/android-design/rebuild/channel-link-dark.png) | 閲覧可能なチャンネル名をリンク色で表示する。未参加の公開チャンネルも対象になる。前後の括弧はタップ範囲に含めない。 |
| メッセージの翻訳 | [ライト](images/android-design/rebuild/translation-message-light.png)・[ダーク](images/android-design/rebuild/translation-message-dark.png) | 本文の下に訳文と翻訳エンジン名を置き、原文だけの表示に戻せる。会話とスレッドの入力欄に翻訳操作は置かない。 |
| メッセージの転送 | [ライト](images/android-design/rebuild/forward-confirmation-light.png)・[ダーク](images/android-design/rebuild/forward-confirmation-dark.png) | 転送先、リンクのプレビュー、任意のコメントを確認して送信する |
| 転送時の暗号化確認エラー | [ライト](images/android-design/rebuild/forward-encryption-error-light.png)・[ダーク](images/android-design/rebuild/forward-encryption-error-dark.png) | 転送先とコメントを保ったまま、端末の暗号化記録を読み直す。平文と確認できるまで転送できない |
| スレッド内の転送カード | [ライト](images/android-design/forwarded-message-light.png)・[ダーク](images/android-design/forwarded-message-dark.png) | メッセージリンクと共通の抜粋と「メッセージが見つかりません」の案内 |

[Bubble・設定のモック](images/android-design/reference/bubble-settings.png) · [投稿詳細・会話・スレッドのモック](images/android-design/reference/detail.png) · [初回のチャンネル一覧とスレッドの比較](images/android-design/agreed-comparison.png)

初回比較には2行だった頃のチャンネル一覧が含まれる。

## ActivityPub の投稿と返信

Android 16 のエミュレーターで固定データを表示した。文字は100%。360dp の返信の待機画面だけは Robolectric で撮影した。投稿作成では連携先のボタンが幅360dpで操作列の上、720dpで同じ列に入る。連携先の候補だけをスクロールし、検索欄はキーボードのすぐ上に残す。

| 画面と操作 | 360dp | 720dp |
| --- | --- | --- |
| ホーム | [ライト](images/android-design/rebuild/activitypub-home-light.png)・[ダーク](images/android-design/rebuild/activitypub-home-dark.png) | [ライト](images/android-design/rebuild/activitypub-home-wide-light.png)・[ダーク](images/android-design/rebuild/activitypub-home-wide-dark.png) |
| 投稿作成 | [ライト](images/android-design/rebuild/activitypub-new-light.png)・[ダーク](images/android-design/rebuild/activitypub-new-dark.png) | [ライト](images/android-design/rebuild/activitypub-new-wide-light.png)・[ダーク](images/android-design/rebuild/activitypub-new-wide-dark.png) |
| 連携先の選択 | [ライト](images/android-design/rebuild/activitypub-menu-light.png)・[ダーク](images/android-design/rebuild/activitypub-menu-dark.png) | [ライト](images/android-design/rebuild/activitypub-menu-wide-light.png)・[ダーク](images/android-design/rebuild/activitypub-menu-wide-dark.png) |
| 連携先の検索と Gboard | [ライト](images/android-design/rebuild/activitypub-menu-ime-light.png)・[ダーク](images/android-design/rebuild/activitypub-menu-ime-dark.png) | — |
| 連携先を選択後 | [ライト](images/android-design/rebuild/activitypub-selected-light.png)・[ダーク](images/android-design/rebuild/activitypub-selected-dark.png) | — |
| 引用と添付 | [ライト](images/android-design/rebuild/activitypub-quote-light.png)・[ダーク](images/android-design/rebuild/activitypub-quote-dark.png) | [ライト](images/android-design/rebuild/activitypub-quote-wide-light.png)・[ダーク](images/android-design/rebuild/activitypub-quote-wide-dark.png) |
| 引用と Gboard | [ライト](images/android-design/rebuild/activitypub-quote-ime-light.png)・[ダーク](images/android-design/rebuild/activitypub-quote-ime-dark.png) | — |
| 写真の添付 | [ライト](images/android-design/rebuild/activitypub-attachment-light.png)・[ダーク](images/android-design/rebuild/activitypub-attachment-dark.png) | [ライト](images/android-design/rebuild/activitypub-attachment-wide-light.png)・[ダーク](images/android-design/rebuild/activitypub-attachment-wide-dark.png) |
| 添付と Gboard | [ライト](images/android-design/rebuild/activitypub-attachment-ime-light.png)・[ダーク](images/android-design/rebuild/activitypub-attachment-ime-dark.png) | — |
| 写真を上へ送った後の操作列 | [ライト](images/android-design/rebuild/activitypub-attachment-tools-light.png)・[ダーク](images/android-design/rebuild/activitypub-attachment-tools-dark.png) | — |
| 説明の入力と Gboard | [ライト](images/android-design/rebuild/activitypub-description-ime-light.png)・[ダーク](images/android-design/rebuild/activitypub-description-ime-dark.png) | — |
| 投稿の返信（待機中） | [ライト](images/android-design/rebuild/post-light.png)・[ダーク](images/android-design/rebuild/post-dark.png) | 以前の2段表示の例 [ライト](images/android-design/rebuild/activitypub-reply-wide-light.png)・[ダーク](images/android-design/rebuild/activitypub-reply-wide-dark.png) |
| 画像を選べる返信の試作と Gboard | [ライト](images/android-design/reply-editor-focused-light.png)・[ダーク](images/android-design/reply-editor-focused-dark.png) | — |

連携先を選ぶとシートが閉じ、投稿欄にチャンネル名が出る。添付の写真を上へスクロールすると、説明とセンシティブ指定を操作できる。鉛筆を押すと画像の説明が開く。返信先の名前は本文を入力すると消える。

## チャンネルヘッダーと入力欄

![チャンネルで入力を待つ画面](images/android-design/channel-editor-idle.png)

古い未読が履歴の範囲外にある場合の、保存済み履歴と「未読へ移動」の表示。[ライト](images/android-design/channel-cached-history-light.png) · [ダーク](images/android-design/channel-cached-history-dark.png) · [未読付近の表示](images/android-design/channel-unread-window.png)

| 状態 | デザインモック | Compose 実キャプチャ |
| --- | --- | --- |
| チャンネルヘッダー | 名前の下に補助情報を一行で表示する。名前を押すと同じ上端からメニューが広がり、「設定と詳細」から設定へ進む。 | [メニューと設定のライト・ダーク](android-rebuild-samples.md#チャンネルメニューと設定) |
| 待機 → 入力中 | 1行の本文を押すと同じ＋が左下へ移り、上段に本文、下段に操作が並ぶ。入力面と IME の間は8dp空ける。 | [待機](images/android-design/channel-editor-idle.png)・[日本語入力中](images/android-design/channel-editor-focused.png)・[IME を閉じた後](images/android-design/channel-editor-draft.png) |
| 書式行 | ＋、写真、絵文字、書式の操作列をその場で書式行に切り替える。左端に円形の閉じるボタン、続けて太字・斜体・取り消し線・リンク・引用・コード・コードブロック、右端に送信。 | 操作列 [ライト](images/android-design/rebuild/conversation-light.png)・[ダーク](images/android-design/rebuild/conversation-dark.png) / 書式行 [ライト](images/android-design/composer-format-toolbar-light.png)・[ダーク](images/android-design/composer-format-toolbar-dark.png) |
| 投稿と返信 | 投稿詳細の返信は会話と同じ動きで展開する。画像を送れない返信では＋と写真を省く。独立した新規投稿画面は1行に縮めない。 | [新規投稿](images/android-design/rebuild/activitypub-new-light.png)・[返信](images/android-design/rebuild/post-light.png) |
| アイコン操作 | [投稿、送信、装飾](images/android-design/reference/icon-actions.png)。識別できる操作はアイコンで表示し、読み上げ名を付ける。 | [320dp ライト](images/android-design/primitives-320-light.png)・[320dp ダーク・文字倍率180%](images/android-design/primitives-320-large-text-dark.png)・[600dp ダーク](images/android-design/primitives-600-dark.png) |

Robolectric の画像には OS のキーボードが写らないため、入力中の状態はエミュレーターで確認する。指への追従、左スワイプ返信、長押し、触覚、スレッドに入るときと戻るときの動きは、静止画に加えて操作で確認する。

## 通話と端末連携

| 画面 | 参照画像 | 見る箇所 |
| --- | --- | --- |
| 着信 | [ライト・ダーク](images/android-design/reference/call-themes.webp) | [Compose キャプチャ](android-rebuild-samples.md) では、相手の名前とアバターを中央に、緑の応答と赤の拒否を下部の左右に並べる。 |
| 発信・通話 | [Compose キャプチャ](android-rebuild-samples.md) | 下部の操作パネルで、ミュートとスピーカーのオンを黄色と角丸四角で示す。終話は赤いピルに置き、応答後は通話時間を表示する。 |
| ホーム投稿の写真 | [投稿画面内で選択](images/android-design/reference/post-photos.webp) | 最近の写真と OS の写真ピッカーを同じ下書きから使う |
| ログイン | [アプリからブラウザを開いてホームに戻る](images/android-design/reference/sign-in.webp) | 同じ端末で認証を完了し、アプリに復帰する |
| OS 通知 | [通知シェードの展開例](images/android-design/reference/notification-shade.webp) | 本文の抜粋、画像、通知からの操作 |

OS の認証復帰、写真のアクセス許可、通知シェードは端末で確認する。

[Android エミュレーターでの照合結果](android-emulator-review.md) には、端末上のキャプチャとモックとの差分を記録する。

## Compose キャプチャの更新

設定は[現行のライト・ダークの実キャプチャ](android-rebuild-samples.md#設定の大見出しとグループカード)で確認できる。画面のテストデータと操作コールバックだけで描画する。

手順とキャプチャの保存先は [現行のComposeキャプチャ一覧](android-rebuild-samples.md) を参照する。Android CIでも `ui-preview:testDebugUnitTest` を実行し、画像をテストレポートとともに保存する。

ナビゲーションの全6タブを撮影するには、`frontend-compose` で `./gradlew -Pzoo.android=true -Pzoo.uiPreview=true :ui-preview:testDebugUnitTest --tests 'zoo.android.ui.AndroidSamplesTest.captureExpressiveNavigation*'` を実行する。標準文字サイズの411dp と840dp を明暗で撮影し、320dp でも狭幅を検証する。画像は `ui-preview/build/reports/android-ui/expressive-nav-*.png` に保存される。

合意したデザインの変更があれば参照モックと操作説明も更新する。

[Android のデザイン規則](android-design.md)
