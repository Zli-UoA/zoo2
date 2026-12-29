# Zoo2 Android の UI デザインサンプル

画面を変更するときは [Android の共通基準](android-design.md#共通基準)と[画面・入口ごとの操作](android-design.md#画面と入口ごとの操作)を参照する。追加の画面と状態は [Compose キャプチャ一覧](android-rebuild-samples.md) にある。

**デザインモック**は画面を作るときの参照画像。**Compose 実キャプチャ**は固定データで実際の部品を描画したもの。特記のない画像は Robolectric（API 35）で撮影した。入力中のキーボードとチャンネルのフォルダーは Android 16 エミュレーターで確認した。現行の操作は[設計規則](android-design.md)と以下の実キャプチャを参照する。

## トップと子画面

![ホームのタイムライン切り替えとユーザー検索](images/android-design/rebuild/activitypub-polish-home-light.png)

[ライトとダークの実キャプチャ](android-rebuild-samples.md)では、ホームとチャンネル一覧は先頭のタブと右端の操作、検索は最初の入力欄を比べる。通知では背景の光が一覧の上端まで続く。設定にはスクロールで縮む大見出しを使う。

| 画面 | Compose 実キャプチャ | 見る箇所 |
| --- | --- | --- |
| ホーム | [タイムライン](images/android-design/home.png) | 枠を減らした投稿、無彩色の本文面、投稿アイコン |
| 投稿リンクからの起動 | [ライト](images/android-design/rebuild/startup-post-link-light.png)・[ダーク](images/android-design/rebuild/startup-post-link-dark.png) | 未保存の投稿を読み込む間は、投稿の見出しと戻る矢印を表示する。ホームやチャンネル一覧は挟まない。 |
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
| キーワード通知 | [ライト](images/android-design/rebuild/settings-keywords-light.png)・[ダーク](images/android-design/rebuild/settings-keywords-dark.png) | 通知設定から開く。追加欄と登録済みの語ごとに端末通知を切り替え、各行のごみ箱で削除する。 |
| 非表示タブの設定例 | [ライト](images/android-design/rebuild/navigation-bar-light.png)・[ダーク](images/android-design/rebuild/navigation-bar-dark.png) | チャンネルを先頭に移し、Bubble を隠した例。設定トップをスクロールすると「非表示のタブを開く」のグループに Bubble Chat が表示される。 |
| 下部ナビゲーション | [ライト](images/android-design/rebuild/navigation-bar-editor-light.png)・[ダーク](images/android-design/rebuild/navigation-bar-editor-dark.png) | 行の先頭のハンドルをドラッグして順序を変え、右のスイッチで表示を切り替える。設定は末尾に固定する。「起動時に開くタブ」で表示中のタブを選ぶ。例では検索を選んだ。 |
| 幅の広い画面 | [設定トップ（ライト）](images/android-design/rebuild/navigation-rail-light.png)・[設定トップ（ダーク）](images/android-design/rebuild/navigation-rail-dark.png)・[編集（ライト）](images/android-design/rebuild/navigation-rail-editor-light.png)・[編集（ダーク）](images/android-design/rebuild/navigation-rail-editor-dark.png) | 左のレールにも同じ表示と順序を反映する。編集中も設定を選択状態にする。 |
| 投稿詳細・会話・スレッド | [投稿詳細](images/android-design/rebuild/post-light.png)・[会話](images/android-design/channel-editor-idle.png)・[スレッド](images/android-design/rebuild/thread-light.png) | 子画面ではタブを隠し、入力操作は下に置く |
| メンション補完 | [ライト](images/android-design/rebuild/composer-mention-light.png)・[ダーク](images/android-design/rebuild/composer-mention-dark.png) | アバターまたは頭文字、ユーザー名、表示名を並べる。入力直後は先頭行に選択色を付けない。`@` または `@@` に続けて名前を入力し、候補を押して補完する。 |
| 温かいメンションと通常のメンション | [ライト](images/android-design/rebuild/composer-warm-mention-light.png)・[ダーク](images/android-design/rebuild/composer-warm-mention-dark.png) | `@@mi` の候補から `@@mika` を選ぶと、美香には Zoo 内だけで通知する。`@minato` には通常の設定に従って通知する。 |
| チャンネル補完 | [ライト](images/android-design/rebuild/composer-channel-light.png)・[ダーク](images/android-design/rebuild/composer-channel-dark.png) | 日本語の直後の `#` から候補を絞り込む。上の角だけを丸めた枠の内側に余白を取り、閉じるボタンを省く |
| 本文のチャンネル名 | [ライト](images/android-design/rebuild/channel-link-light.png)・[ダーク](images/android-design/rebuild/channel-link-dark.png) | 閲覧可能なチャンネル名をリンク色で表示する。未参加の公開チャンネルも対象になる。前後の括弧はタップ範囲に含めない。 |
| メッセージの翻訳 | [ライト](images/android-design/rebuild/translation-message-light.png)・[ダーク](images/android-design/rebuild/translation-message-dark.png) | 本文の下に訳文と翻訳エンジン名を置き、原文だけの表示に戻せる。Android のどの入力欄にも下書きの翻訳操作は置かない。 |
| Labs の翻訳設定 | [ライト](images/android-design/rebuild/settings-labs-light.png)・[ダーク](images/android-design/rebuild/settings-labs-dark.png) | 受信メッセージの本文の送信先と、暗号化された会話では使えないことを示す。 |
| メッセージの転送 | [ライト](images/android-design/rebuild/forward-confirmation-light.png)・[ダーク](images/android-design/rebuild/forward-confirmation-dark.png) | 転送先、リンクのプレビュー、任意のコメントを確認して送信する。コメントにも `@@ユーザー名` で温かいメンションを書ける。 |
| 転送時の暗号化確認エラー | [ライト](images/android-design/rebuild/forward-encryption-error-light.png)・[ダーク](images/android-design/rebuild/forward-encryption-error-dark.png) | 転送先とコメントを保ったまま、端末の暗号化記録を読み直す。平文と確認できるまで転送できない |
| スレッド内の転送カード | [ライト](images/android-design/forwarded-message-light.png)・[ダーク](images/android-design/forwarded-message-dark.png) | メッセージリンクと共通の抜粋と「メッセージが見つかりません」の案内 |

[Bubble・設定のモック](images/android-design/reference/bubble-settings.png) · [投稿詳細・会話・スレッドのモック](images/android-design/reference/detail.png) · [初回のチャンネル一覧とスレッドの比較](images/android-design/agreed-comparison.png)

初回比較には2行だった頃のチャンネル一覧が含まれる。

[フォルダーを開いた例](images/android-design/rebuild/channels-theme-topics-light.png)、[閉じた例](images/android-design/rebuild/channels-theme-topics-collapsed-dark.png)、[スレッドを選んだ例](images/android-design/rebuild/channels-thread-selected-dark.png)を比べる。未読のあるフォルダーに絞り込んでも、残るフォルダーの順序は変えない。Android 16 エミュレーターの[すべて](images/android-design/folders-all-light.png)と[未読](images/android-design/folders-unread-light.png)では、どちらも展示の次に受付が並ぶ。

## ActivityPub の投稿と返信

投稿作成では連携先を選ぶボタンが幅360dpで操作列の上に移り、720dpでは同じ列に収まる。シートの下端に検索欄を残して候補を絞り込む。連携先を選ぶとシートが閉じ、投稿欄にチャンネル名が出る。

### ボタン・選択行の変更前後

固定データを使い、比較する画面ごとに幅・テーマ・文字サイズ・入力状態をそろえた。各画像の左は変更前、右は変更後。ライト・ダークをまとめた画像は上がライト、下がダーク。

| 場面 | 比較する箇所 |
| --- | --- |
| 投稿作成、360dp・文字100% | 入力済みで有効な投稿ボタンと補助ツールの面。[ライト](images/android-design/button-guidelines/post-compose-light.png)・[ダーク](images/android-design/button-guidelines/post-compose-dark.png) |
| 連携先を上段に表示、360dp・文字100% | [空の投稿](images/android-design/button-guidelines/post-spacing-360.png)は左が main、中央がレビュー時、右が修正後。右では連携先と操作列に 8dp の間隔がある。[連携先を選択した後](images/android-design/button-guidelines/post-destination-selected.png)では、文字の内側余白と読み上げ用の選択状態も確認する。 |
| 投稿作成、320dp・文字200% | [狭幅と拡大文字](images/android-design/button-guidelines/post-spacing-320-large.png)でも、操作列と連携先を分ける。 |
| 投稿・プロフィールと編集 | [投稿とプロフィールの見出し](images/android-design/button-guidelines/child-browser-actions.png)は上が投稿・ライト、下がプロフィール・ダーク。[編集の確定](images/android-design/button-guidelines/edit-actions.png)では保存の図柄と読み上げ名を使う。 |
| 管理、SIP | [取り込み先を選択した設定](images/android-design/button-guidelines/admin-actions.png)と[回線の編集](images/android-design/button-guidelines/sip-actions.png)では、取消を先に置き、確定は次の行にも送れる。 |
| 端末照合 | [360dp・文字100%](images/android-design/button-guidelines/verification-actions.png)の横並びと、[320dp・文字200%](images/android-design/button-guidelines/verification-320-large.png)で取消と承認が同じ順に折り返す状態。 |
| 全文検索と共有 | [検索対象](images/android-design/button-guidelines/search-selection.png)では、面と輪郭で選択中の「チャンネル」を示す。[共有先を絞り込み中](images/android-design/button-guidelines/share-search.png)では閉じると検索クリアを別の操作として置く。 |
| 通話のシート | [通信状況とメンバー招待（ライト）、音声処理（ダーク）](images/android-design/button-guidelines/call-sheet-close.png)の閉じる操作は、シートの同じ位置にある。 |
| 同格の操作 | [チャンネルメニュー](images/android-design/button-guidelines/channel-action-widths.png)は上 2 段が 400dp・文字 100% の等幅、下が 320dp・文字 180% の全幅。行間は 8dp。[一括取り込みの選択](images/android-design/button-guidelines/admin-peer-actions.png)では 360dp・文字 100% でも長いラベルがあるので両方を全幅にする。 |
| 設定の角丸と HTML の選択 | [設定グループの角](images/android-design/button-guidelines/settings-segment-corners.png)は外角 24dp・内角 4dp。[HTML プレビュー](images/android-design/button-guidelines/html-view-actions.png)の 360dp・文字 100% では、表示とソースの領域を等幅にし、ヘッダーの共有・保存は共通の単独アイコンを使う。 |

| 画面と操作 | ライト・360dp | ダーク・360dp | 幅や文字サイズを変えた例 |
| --- | --- | --- | --- |
| タイムラインの切り替え | [ライト](images/android-design/rebuild/activitypub-polish-home-light.png) | [ダーク](images/android-design/rebuild/activitypub-polish-home-dark.png) | — |
| 投稿作成 | [ライト](images/android-design/rebuild/activitypub-compose-normal-light.png) | [ダーク](images/android-design/rebuild/activitypub-compose-normal-dark.png) | [720dp](images/android-design/rebuild/activitypub-compose-normal-720-light.png) |
| 連携先の選択後 | [ライト](images/android-design/rebuild/activitypub-channel-selected-light.png) | [ダーク](images/android-design/rebuild/activitypub-channel-selected-dark.png) | — |
| 書式 | [ライト](images/android-design/rebuild/activitypub-compose-format-light.png) | [ダーク](images/android-design/rebuild/activitypub-compose-format-dark.png) | — |
| 写真の添付 | [ライト](images/android-design/rebuild/activitypub-compose-attachment-light.png) | [ダーク](images/android-design/rebuild/activitypub-compose-attachment-dark.png) | [320dp・文字200%](images/android-design/rebuild/activitypub-compose-attachment-320-large-dark.png) |
| 投稿詳細の返信 | [ライト](images/android-design/rebuild/post-light.png) | [ダーク](images/android-design/rebuild/post-dark.png) | — |

[長文と添付でキーボードの高さを確保した例](images/android-design/rebuild/activitypub-compose-long-attachment-ime-360-dark.png)では、本文を上にスクロールして説明とセンシティブ指定を操作できる。鉛筆を押すと説明の入力欄が開く。


## チャンネルヘッダーと入力欄

![チャンネルで入力を待つ画面](images/android-design/channel-editor-idle.png)

古い未読が履歴の範囲外にある場合の、保存済み履歴と「未読へ移動」の表示。[ライト](images/android-design/channel-cached-history-light.png) · [ダーク](images/android-design/channel-cached-history-dark.png) · [未読付近の表示](images/android-design/channel-unread-window.png)

| 状態 | デザインモック | Compose 実キャプチャ |
| --- | --- | --- |
| チャンネルヘッダー | 名前の下に補助情報を一行で表示する。名前を押すと同じ上端からメニューが広がり、「設定と詳細」から設定へ進む。 | [メニューと設定のライト・ダーク](android-rebuild-samples.md#チャンネルメニューと設定) |
| 待機 → 入力中 | 本文を押すと左端の＋が下段に移り、上段に本文、下段に操作が並ぶ。入力面と IME の間は8dp空ける。 | [待機](images/android-design/channel-editor-idle.png)・[入力中](images/android-design/channel-editor-focused.png)・[メニューを開いた状態](images/android-design/channel-editor-menu.png)・[IME を閉じた後](images/android-design/channel-editor-draft.png) |
| 書式行 | ＋、写真、絵文字、書式の操作列をその場で書式行に切り替える。左端に円形の閉じるボタン、続けて太字・斜体・取り消し線・リンク・引用・コード・コードブロック、右端に送信。 | 操作列 [ライト](images/android-design/rebuild/conversation-light.png)・[ダーク](images/android-design/rebuild/conversation-dark.png) / 書式行 [ライト](images/android-design/composer-format-toolbar-light.png)・[ダーク](images/android-design/composer-format-toolbar-dark.png) |
| 投稿と返信 | 投稿詳細の返信は会話と同じ動きで展開する。画像を送れない返信では＋と写真を省く。独立した新規投稿画面は1行に縮めない。 | [新規投稿](images/android-design/rebuild/activitypub-compose-normal-light.png)・[投稿への返信](images/android-design/post-reply-focused-light.png)・[スレッドでの返信](images/android-design/thread-editor-focused-dark.png) |
| アイコン操作 | [投稿、送信、装飾](images/android-design/reference/icon-actions.png)。識別できる操作はアイコンで表示し、読み上げ名を付ける。 | [320dp ライト](images/android-design/primitives-320-light.png)・[320dp ダーク・文字倍率180%](images/android-design/primitives-320-large-text-dark.png)・[600dp ダーク](images/android-design/primitives-600-dark.png) |

絵文字シートを開いてキーボードが閉じると、添付や変換中の文字、範囲選択がない場合は[絵文字を挿入した下書きが1行に戻る](images/android-design/thread-emoji-inserted-dark.png)。本文をもう一度押すと、[絵文字の直後から入力を続けられる](images/android-design/thread-emoji-resumed-dark.png)。

キーボードを含む会話、スレッド、投稿への返信は Android 16 エミュレーター（幅360dp、文字100%）で撮影した。デバッグ版の `ChannelDesignSampleActivity` は固定データで動き、送信操作は画面内の一覧だけに反映する。

```sh
adb shell am start -n works.zli.zoo/zoo.android.ChannelDesignSampleActivity -a zoo.sample.CHANNEL
adb shell am start -n works.zli.zoo/zoo.android.ChannelDesignSampleActivity -a zoo.sample.CHANNEL_THREAD --ez dark true
adb shell am start -n works.zli.zoo/zoo.android.ChannelDesignSampleActivity -a zoo.sample.POST_REPLY --ez allowReplyPhotos false
adb shell am start -n works.zli.zoo/zoo.android.ChannelDesignSampleActivity -a zoo.sample.CHANNEL_FOLDERS
```

指への追従、左スワイプ返信、長押し、触覚、スレッドの出入りは静止画に加えて操作で確認する。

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
