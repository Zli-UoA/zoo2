# Android 作り直しブランチの実キャプチャ

このキャプチャは、新しい Compose 部品を API 35 の Robolectric を日本語ロケールに設定し、架空データとともに描画したもの。標準の画像は360×760dpを2倍密度（720×1520px）のPNGで保存している。端末のステータスバーやキーボード、ブラウザ、通話・写真への実接続は検証対象外。

## 設定の大見出しとグループカード

400×920dp、2倍密度で撮影した。設定トップでは暗号化と管理者向けのカテゴリを表示する。「表示と操作」では「この端末」と「アカウント」をそれぞれ見出しに置く。「テーマ」は一覧の直前に「この端末」を一度表示し、「端末に従う」を選択中にしている。「アカウントとプロフィール」ではログアウトの操作行と確認ダイアログを確認できる。

| 画面 | ライト | ダーク |
| --- | --- | --- |
| 設定トップ | [ライト](images/android-design/expressive-settings/settings-expressive-top-light.png) | [ダーク](images/android-design/expressive-settings/settings-expressive-top-dark.png) |
| 表示と操作 | [ライト](images/android-design/expressive-settings/settings-expressive-display-light.png) | [ダーク](images/android-design/expressive-settings/settings-expressive-display-dark.png) |
| テーマ | [ライト](images/android-design/expressive-settings/settings-expressive-theme-light.png) | [ダーク](images/android-design/expressive-settings/settings-expressive-theme-dark.png) |
| アカウントとプロフィール | [ライト](images/android-design/expressive-settings/settings-expressive-account-light.png) | [ダーク](images/android-design/expressive-settings/settings-expressive-account-dark.png) |
| ログアウトの確認 | [ライト](images/android-design/expressive-settings/settings-expressive-logout-confirm-light.png) | [ダーク](images/android-design/expressive-settings/settings-expressive-logout-confirm-dark.png) |

再撮影するには、`frontend-compose` で次を実行する。PNG は `ui-preview/build/reports/android-ui/` に生成される。

```sh
./gradlew -Pzoo.android=true -Pzoo.uiPreview=true :ui-preview:testDebugUnitTest --tests '*.AndroidSamplesTest.captureExpressiveSettings'
```

## ホームを非表示にした端末

旧「ホームを表示」がオフの端末は、ホームを通常の非表示タブとして引き継ぐ。下部バーとレールにホームは出なくても、設定トップから開ける。「下部ナビゲーション」でホームを再表示できる。行の先頭のハンドルを上下にドラッグすると、表示のオン・オフを保ったまま順序を変えられる。例ではチャンネルが起動先になっている。

| 画面 | ライト | ダーク |
| --- | --- | --- |
| 設定トップ・下部バー | [ライト](images/android-design/expressive-settings/settings-home-shortcut-bar-light.png) | [ダーク](images/android-design/expressive-settings/settings-home-shortcut-bar-dark.png) |
| 設定トップ・レール | [ライト](images/android-design/expressive-settings/settings-home-shortcut-rail-light.png) | [ダーク](images/android-design/expressive-settings/settings-home-shortcut-rail-dark.png) |
| 下部ナビゲーション・スマートフォン | [ライト](images/android-design/expressive-settings/navigation-home-hidden-bar-light.png) | [ダーク](images/android-design/expressive-settings/navigation-home-hidden-bar-dark.png) |
| 下部ナビゲーション・タブレット | [ライト](images/android-design/expressive-settings/navigation-home-hidden-rail-light.png) | [ダーク](images/android-design/expressive-settings/navigation-home-hidden-rail-dark.png) |

`HomeVisibilityTest` で再撮影できる。

## チャンネルメニューと設定

会話のヘッダーを一度押して表示したメニューと、そこから開いた設定。「チャンネル情報」で概要を確認し、管理できる場合は同じ画面で編集する。設定の先頭にはチャンネル情報とメンバー一覧を置き、次に自分の通知とピン留め、末尾に退出やアーカイブをまとめた。

| 状態 | ライト | ダーク |
| --- | --- | --- |
| チャンネルメニュー | [ライト](images/android-design/channel-settings/channel-quick-panel-light.png) | [ダーク](images/android-design/channel-settings/channel-quick-panel-dark.png) |
| 設定・管理可能 | [ライト](images/android-design/channel-settings/channel-settings-manager-light.png) | [ダーク](images/android-design/channel-settings/channel-settings-manager-dark.png) |
| 設定・一般メンバー | [ライト](images/android-design/channel-settings/channel-settings-member-light.png) | [ダーク](images/android-design/channel-settings/channel-settings-member-dark.png) |
| 設定・アーカイブ済み | [ライト](images/android-design/channel-settings/channel-settings-archived-light.png) | [ダーク](images/android-design/channel-settings/channel-settings-archived-dark.png) |
| チャンネル情報・編集可能 | [ライト](images/android-design/channel-settings/channel-info-manager-light.png) | [ダーク](images/android-design/channel-settings/channel-info-manager-dark.png) |
| チャンネル情報・閲覧のみ | [ライト](images/android-design/channel-settings/channel-info-member-light.png) | [ダーク](images/android-design/channel-settings/channel-info-member-dark.png) |
| チャンネル情報・アーカイブ済み | [ライト](images/android-design/channel-settings/channel-info-archived-light.png) | [ダーク](images/android-design/channel-settings/channel-info-archived-dark.png) |

`frontend-compose` で次を実行すると、`shell/build/reports/ui/` に上記の PNG と、320dp・文字倍率180%および600dpの確認用 PNG が生成される。

```sh
./gradlew -Pzoo.android=true :shell:testDebugUnitTest --tests '*.ChannelSettingsCaptureTest'
```

以前の `./gradlew -Pzoo.android=true :androidApp:testDebugUnitTest --tests '*.ChannelSettingsCaptureTest'` でも同じテストを実行できる。この場合の出力先は従来どおり `androidApp/build/reports/ui/` になる。

## 音声処理の設定と通話中のシート

設定画面では「マイクをテスト」もカードにまとめる。通話中のシートでは、カードとシートの縁の間に余白を置く。

| 画面 | ライト | ダーク |
| --- | --- | --- |
| 音声処理の設定 | [ライト](images/android-design/expressive-settings/call-audio-settings-light.png) | [ダーク](images/android-design/expressive-settings/call-audio-settings-dark.png) |
| 通話中のシート | [ライト](images/android-design/expressive-settings/call-audio-in-call-light.png) | [ダーク](images/android-design/expressive-settings/call-audio-in-call-dark.png) |

`CallAudioProcessingCaptureTest` で再撮影できる。シートは実際の Compose 部品を通話画面の下端に重ねて撮影する。

## 画面一覧

ライトテーマでは、メンション付きの投稿でも未選択のリアクションの背景を白にしている。現在の表示は[ホーム](images/android-design/rebuild/startup-home-light.png)と[メンション付きのチャンネル投稿](images/android-design/rebuild/channel-cards-attachments-mention-light.png)を参照。表の「旧配色」は、背景が灰色だったときの比較用の画像。

| 画面 | ライト | ダーク |
| --- | --- | --- |
| ホーム | [ライト](images/android-design/rebuild/home-light.png) | [ダーク](images/android-design/rebuild/home-dark.png) |
| APubの引用・リノート・メディア | [ライト](images/android-design/rebuild/home-media-light.png) | [ダーク](images/android-design/rebuild/home-media-dark.png) |
| チャンネルのメンション | [ライト](images/android-design/rebuild/mention-channel-light.png) | [ダーク](images/android-design/rebuild/mention-channel-dark.png) |
| チャンネルの画像・動画 | [ライト](images/android-design/rebuild/channel-media-light.png) | [ダーク](images/android-design/rebuild/channel-media-dark.png) |
| APub の MFM・絵文字・リンクカード | [ライト](images/android-design/rebuild/home-rich-light.png) | [ダーク](images/android-design/rebuild/home-rich-dark.png) |
| チャンネルの連携カード | [ライト](images/android-design/rebuild/channel-rich-light.png) | [ダーク](images/android-design/rebuild/channel-rich-dark.png) |
| Webhook・Slack のカード | [ライト](images/android-design/rebuild/webhook-slack-cards-light.png) | [ダーク](images/android-design/rebuild/webhook-slack-cards-dark.png) |
| チャンネル一覧 | [ライト](images/android-design/rebuild/channels-light.png) | [ダーク](images/android-design/rebuild/channels-dark.png) |
| チャンネル一覧の未読メンション | [ライト](images/android-design/rebuild/channels-mentions-light.png) | [ダーク](images/android-design/rebuild/channels-mentions-dark.png) |
| フォルダー内外にチャンネルがある一覧 | [ライト・展開](images/android-design/rebuild/channels-folder-overview-light.png) | [ダーク・折りたたみ](images/android-design/rebuild/channels-folder-collapsed-unread-dark.png)・[スクロール](images/android-design/rebuild/channels-folder-overview-scrolled-dark.png) |
| チャンネルのフィルター | [600dp・参加中のスレッド](images/android-design/rebuild/channels-600-joined-threads-light.png) | [320dp・文字倍率200%](images/android-design/rebuild/channels-320-large-text-dark.png) |
| 一覧と会話の分割表示 | [1024dp・未読の一覧と選択行](images/android-design/rebuild/channels-unread-only-tablet-light.png)・[スレッドが0件](images/android-design/rebuild/channels-threads-empty-tablet-light.png) | |
| 通知 | [ライト](images/android-design/rebuild/notifications-light.png) | [ダーク](images/android-design/rebuild/notifications-dark.png) |
| Bubble | [ライト](images/android-design/rebuild/bubble-light.png) | [ダーク](images/android-design/rebuild/bubble-dark.png) |
| 会話・待機中（日付と未読の区切り） | [ライト](images/android-design/rebuild/conversation-idle-light.png) | [ダーク](images/android-design/rebuild/conversation-idle-dark.png) |
| 会話・入力中 | [ライト](images/android-design/rebuild/conversation-light.png) | [ダーク](images/android-design/rebuild/conversation-dark.png) |
| 会話の下書き | [ライト](images/android-design/rebuild/composer-light.png) | [ダーク](images/android-design/rebuild/composer-dark.png) |
| メンションの候補 | [ライト](images/android-design/rebuild/composer-mention-light.png)・[600dp](images/android-design/rebuild/composer-mention-600dp.png) | [ダーク](images/android-design/rebuild/composer-mention-dark.png)・[320dp、文字倍率180%](images/android-design/rebuild/composer-mention-320dp.png) |
| 温かいメンションと通常のメンションを含む下書き | [ライト](images/android-design/rebuild/composer-warm-mention-light.png) | [ダーク](images/android-design/rebuild/composer-warm-mention-dark.png) |
| スレッド | [ライト](images/android-design/rebuild/thread-light.png) | [ダーク](images/android-design/rebuild/thread-dark.png) |
| メッセージの長押しメニュー | [ライト](images/android-design/rebuild/message-menu-light.png) | [ダーク](images/android-design/rebuild/message-menu-dark.png) |
| ホーム投稿の長押しメニュー | [ライト](images/android-design/rebuild/post-menu-light.png) | [ダーク](images/android-design/rebuild/post-menu-dark.png) |
| 投稿詳細 | [ライト](images/android-design/rebuild/post-light.png) | [ダーク](images/android-design/rebuild/post-dark.png) |
| 新しい投稿・ActivityPub配信オン | [ライト](images/android-design/rebuild/post-compose-light.png) | [ダーク](images/android-design/rebuild/post-compose-dark.png) |
| 新しい投稿・ActivityPub配信オフ | [ライト](images/android-design/rebuild/post-compose-federation-off-light.png) | [ダーク](images/android-design/rebuild/post-compose-federation-off-dark.png) |
| 新しい投稿・同期先チャンネル選択済み | [ライト](images/android-design/rebuild/post-compose-channel-light.png) | [ダーク](images/android-design/rebuild/post-compose-channel-dark.png) |
| 同期先チャンネルのメニュー | [ライト](images/android-design/rebuild/post-compose-channel-menu-light.png) | [ダーク](images/android-design/rebuild/post-compose-channel-menu-dark.png) |
| 投稿の絵文字ピッカー・標準 | [ライト](images/android-design/rebuild/emoji-picker-light.png) | [ダーク](images/android-design/rebuild/emoji-picker-dark.png) |
| 絵文字ピッカー・カスタム | [ライト](images/android-design/rebuild/emoji-picker-custom-light.png) | [ダーク](images/android-design/rebuild/emoji-picker-custom-dark.png) |
| 絵文字ピッカー・Emoji Kitchen | [ライト](images/android-design/rebuild/emoji-picker-kitchen-light.png) | [ダーク](images/android-design/rebuild/emoji-picker-kitchen-dark.png) |
| プロフィール | [ライト](images/android-design/rebuild/profile-light.png) | [ダーク](images/android-design/rebuild/profile-dark.png) |
| プロフィールの過去投稿を再試行 | [ライト](images/android-design/rebuild/profile-history-retry-light.png) | [ダーク](images/android-design/rebuild/profile-history-retry-dark.png) |
| チャンネル検索 | [ライト](images/android-design/rebuild/directory-light.png) | [ダーク](images/android-design/rebuild/directory-dark.png) |
| チャンネル作成 | [ライト](images/android-design/rebuild/channel-edit-light.png) | [ダーク](images/android-design/rebuild/channel-edit-dark.png) |
| チャンネルのメンバー | [ライト](images/android-design/rebuild/channel-members-light.png) | [ダーク](images/android-design/rebuild/channel-members-dark.png) |
| チャンネルのメンバー追加 | [ライト](images/android-design/rebuild/channel-add-member-light.png) | [ダーク](images/android-design/rebuild/channel-add-member-dark.png) |
| 管理者向け | [ライト](images/android-design/rebuild/settings-admin-light.png) | [ダーク](images/android-design/rebuild/settings-admin-dark.png) |
| 通知設定 | [ライト](images/android-design/rebuild/settings-detail-light.png) | [ダーク](images/android-design/rebuild/settings-detail-dark.png) |
| ログイン | [ライト](images/android-design/rebuild/login-light.png) | [ダーク](images/android-design/rebuild/login-dark.png) |
| ログイン復元中 | [ライト](images/android-design/rebuild/login-restoring-light.png) | [ダーク](images/android-design/rebuild/login-restoring-dark.png) |
| 投稿リンクからの起動 | [ライト](images/android-design/rebuild/startup-post-link-light.png) | [ダーク](images/android-design/rebuild/startup-post-link-dark.png) |
| 着信（相手のアバターと一定間隔の波紋） | [ライト](images/android-design/rebuild/call-light.png) | [ダーク](images/android-design/rebuild/call-dark.png) |
| 発信中（スピーカーとミュートを操作可能） | [ライト](images/android-design/rebuild/call-outgoing-light.png) | [ダーク](images/android-design/rebuild/call-outgoing-dark.png) |
| 通話中（スピーカーとミュートがオン、通話時間を表示） | [ライト](images/android-design/rebuild/call-active-light.png) | [ダーク](images/android-design/rebuild/call-active-dark.png) |
| 横向き・高さ300dpの着信 | [ライト](images/android-design/rebuild/call-incoming-short-light.png) | [ダーク](images/android-design/rebuild/call-incoming-short-dark.png) |
| 横向き・高さ300dpの発信 | [ライト](images/android-design/rebuild/call-outgoing-short-light.png) | [ダーク](images/android-design/rebuild/call-outgoing-short-dark.png) |
| 横向き・高さ300dpの通話 | [ライト](images/android-design/rebuild/call-active-short-light.png) | [ダーク](images/android-design/rebuild/call-active-short-dark.png) |
| ミュートと音声出力先の切り替え中 | [ライト](images/android-design/rebuild/call-audio-pending-light.png) | [ダーク](images/android-design/rebuild/call-audio-pending-dark.png) |
| ミュート確認不能・音声出力先の切り替え失敗 | [ライト](images/android-design/rebuild/call-audio-unconfirmed-light.png) | [ダーク](images/android-design/rebuild/call-audio-unconfirmed-dark.png) |
| 通話画面をしまっている間のミュート切り替え失敗 | [ライト](images/android-design/rebuild/call-minimized-mute-failed-light.png) | [ダーク](images/android-design/rebuild/call-minimized-mute-failed-dark.png) |
| 通話画面をしまっている間のミュート状態の確認不能 | [ライト](images/android-design/rebuild/call-minimized-mute-unconfirmed-light.png) | [ダーク](images/android-design/rebuild/call-minimized-mute-unconfirmed-dark.png) |
| スレッド設定 | [ライト](images/android-design/rebuild/thread-settings-light.png) | [ダーク](images/android-design/rebuild/thread-settings-dark.png) |
| スレッド参加者 | [ライト](images/android-design/rebuild/thread-members-light.png) | [ダーク](images/android-design/rebuild/thread-members-dark.png) |
| グループ DM 作成 | [ライト](images/android-design/rebuild/group-dm-light.png) | [ダーク](images/android-design/rebuild/group-dm-dark.png) |
| 画面遷移キャッシュの件数と末尾の消去行 | [ライト](images/android-design/rebuild/navigation-cache-light.png) | [ダーク](images/android-design/rebuild/navigation-cache-dark.png) |
| 添付キャッシュの容量 | [ライト](images/android-design/rebuild/attachment-cache-light.png) | [ダーク](images/android-design/rebuild/attachment-cache-dark.png) |
| Labs | [ライト](images/android-design/rebuild/settings-labs-light.png) | [ダーク](images/android-design/rebuild/settings-labs-dark.png) |
| 返信を読み込み中の投稿詳細 | [ライト](images/android-design/rebuild/post-loading-replies-light.png) | [ダーク](images/android-design/rebuild/post-loading-replies-dark.png) |
| メッセージ・投稿の編集 | [ライト](images/android-design/rebuild/entry-edit-light.png) | [ダーク](images/android-design/rebuild/entry-edit-dark.png) |
| ユーザー検索 | [ライト](images/android-design/rebuild/people-search-light.png) | [ダーク](images/android-design/rebuild/people-search-dark.png) |
| Bubble 参加者 | [ライト](images/android-design/rebuild/bubble-participants-light.png) | [ダーク](images/android-design/rebuild/bubble-participants-dark.png) |
| ワークスペース検索・入力前 | [ライト](images/android-design/rebuild/search-prompt-light.png) | [ダーク](images/android-design/rebuild/search-prompt-dark.png) |
| ワークスペース検索・すべて | [ライト](images/android-design/rebuild/search-light.png) | [ダーク](images/android-design/rebuild/search-dark.png) |
| ワークスペース検索・チャンネル候補 | [ライト](images/android-design/rebuild/search-candidates-light.png) | [ダーク](images/android-design/rebuild/search-candidates-dark.png) |
| 全文検索・ファイル | [ライト](images/android-design/rebuild/search-files-light.png) | [ダーク](images/android-design/rebuild/search-files-dark.png) |
| 全文検索・古い月が残る | [ライト](images/android-design/rebuild/search-older-light.png) | [ダーク](images/android-design/rebuild/search-older-dark.png) |
| 全文検索・読み込み中 | [ライト](images/android-design/rebuild/search-loading-light.png) | [ダーク](images/android-design/rebuild/search-loading-dark.png) |
| 全文検索・該当なし | [ライト](images/android-design/rebuild/search-empty-light.png) | [ダーク](images/android-design/rebuild/search-empty-dark.png) |
| 全文検索・エラー | [ライト](images/android-design/rebuild/search-error-light.png) | [ダーク](images/android-design/rebuild/search-error-dark.png) |
| 外部記事のプレビュー | [ライト](images/android-design/rebuild/article-preview-light.png) | [ダーク](images/android-design/rebuild/article-preview-dark.png) |
| メッセージの転送確認とコメント入力 | [ライト](images/android-design/rebuild/forward-confirmation-light.png) | [ダーク](images/android-design/rebuild/forward-confirmation-dark.png) |
| 転送時の暗号化確認エラーと再試行 | [ライト](images/android-design/rebuild/forward-encryption-error-light.png) | [ダーク](images/android-design/rebuild/forward-encryption-error-dark.png) |
| チャンネル内の投稿リンク | [ライト](images/android-design/rebuild/channel-link-light.png) | [ダーク](images/android-design/rebuild/channel-link-dark.png) |
| チャンネルの連携カード・添付・メンション | [ライト](images/android-design/rebuild/channel-cards-attachments-mention-light.png) | [ダーク](images/android-design/rebuild/channel-cards-attachments-mention-dark.png) |
| チャンネルのリアクションなし | [ライト](images/android-design/rebuild/channel-without-reactions-light.png) | [ダーク](images/android-design/rebuild/channel-without-reactions-dark.png) |
| 投稿の削除確認（320×640dp） | [ライト](images/android-design/rebuild/delete-confirm-light.png) | [ダーク](images/android-design/rebuild/delete-confirm-dark.png) |
| ファイルのダウンロード確認 | [ライト](images/android-design/rebuild/attachment-download-light.png) | [ダーク](images/android-design/rebuild/attachment-download-dark.png) |
| チャンネル設定の保存エラー | [ライト](images/android-design/rebuild/channel-save-error-light.png) | [ダーク](images/android-design/rebuild/channel-save-error-dark.png) |
| チャンネル添付の再試行 | [ライト](images/android-design/rebuild/chat-attachment-retry-light.png) | [ダーク](images/android-design/rebuild/chat-attachment-retry-dark.png) |
| 投稿の文字数上限 | [ライト](images/android-design/rebuild/composer-limit-light.png) | [ダーク](images/android-design/rebuild/composer-limit-dark.png) |
| 元の投稿を編集 | [ライト](images/android-design/rebuild/edit-original-light.png) | [ダーク](images/android-design/rebuild/edit-original-dark.png) |
| 引用元の投稿（投稿者名と日時から詳細を開く） | [ライト](images/android-design/rebuild/embedded-post-light.png) | [ダーク](images/android-design/rebuild/embedded-post-dark.png) |
| フォロー申請への応答 | [ライト](images/android-design/rebuild/follow-response-light.png) | [ダーク](images/android-design/rebuild/follow-response-dark.png) |
| 画像の説明 | [ライト](images/android-design/rebuild/image-description-light.png) | [ダーク](images/android-design/rebuild/image-description-dark.png) |
| 通知履歴の読み込みエラー | [ライト](images/android-design/rebuild/notifications-history-error-light.png) | [ダーク](images/android-design/rebuild/notifications-history-error-dark.png) |
| ホーム添付の再試行 | [ライト](images/android-design/rebuild/post-attachment-retry-light.png) | [ダーク](images/android-design/rebuild/post-attachment-retry-dark.png) |
| フォロー処理中 | [ライト](images/android-design/rebuild/profile-follow-pending-light.png) | [ダーク](images/android-design/rebuild/profile-follow-pending-dark.png) |
| 引用リノートの作成 | [ライト](images/android-design/rebuild/quote-renote-light.png) | [ダーク](images/android-design/rebuild/quote-renote-dark.png) |
| 引用リノートの作成（センシティブな画像） | [ライト](images/android-design/rebuild/quote-sensitive-light.png) | [ダーク](images/android-design/rebuild/quote-sensitive-dark.png) |
| チャンネルのリアクション・選択済み | [ライト（旧配色）](images/android-design/rebuild/reaction-channel-light-after.png) | [ダーク](images/android-design/rebuild/reaction-channel-dark-after.png) |
| チャンネルの連投と既存のリアクション | [ライト（旧配色）](images/android-design/rebuild/reaction-channel-light-before.png) | [ダーク](images/android-design/rebuild/reaction-channel-dark-before.png) |
| チャンネルの投稿を長押ししてリアクションを追加 | [ライト（旧配色）](images/android-design/rebuild/channel-reaction-menu-light.png) | [ダーク](images/android-design/rebuild/channel-reaction-menu-dark.png) |
| ホームのリアクション・選択済み | [ライト（旧配色）](images/android-design/rebuild/reaction-home-light-after.png) | [ダーク](images/android-design/rebuild/reaction-home-dark-after.png) |
| ホームのリアクション・既存 | [ライト（旧配色）](images/android-design/rebuild/reaction-home-light-before.png) | [ダーク](images/android-design/rebuild/reaction-home-dark-before.png) |
| ホームのリアクション・追加前 | [ライト](images/android-design/rebuild/reaction-home-light-empty.png) | [ダーク](images/android-design/rebuild/reaction-home-dark-empty.png) |
| セッション復元中のホーム（未選択と選択済みのリアクション） | [ライト](images/android-design/rebuild/startup-home-light.png) | [ダーク](images/android-design/rebuild/startup-home-dark.png) |
| オフラインのリアクション | [ライト](images/android-design/rebuild/reaction-offline-light.png) | [ダーク](images/android-design/rebuild/reaction-offline-dark.png) |
| リノート処理中 | [ライト](images/android-design/rebuild/repost-pending-light.png) | [ダーク](images/android-design/rebuild/repost-pending-dark.png) |
| 検索条件の選択 | [ライト](images/android-design/rebuild/search-filter-sheet-light.png) | [ダーク](images/android-design/rebuild/search-filter-sheet-dark.png) |
| 検索条件を適用 | [ライト](images/android-design/rebuild/search-filtered-light.png) | [ダーク](images/android-design/rebuild/search-filtered-dark.png) |
| ホームで送信中 | [ライト](images/android-design/rebuild/sending-home-light.png) | [ダーク](images/android-design/rebuild/sending-home-dark.png) |
| チャンネルで連投を送信中 | [ライト（旧配色）](images/android-design/rebuild/sending-channel-light.png) | [ダーク](images/android-design/rebuild/sending-channel-dark.png) |
| チャンネルの編集済み投稿 | [ライト（旧配色）](images/android-design/rebuild/edited-channel-light.png) | [ダーク](images/android-design/rebuild/edited-channel-dark.png) |
| 共有内容と送信先 | [ライト](images/android-design/rebuild/share-destination-light.png) | [ダーク](images/android-design/rebuild/share-destination-dark.png) |
| 共有先200件 | [一覧](images/android-design/rebuild/share-many-destinations.png) · [末尾](images/android-design/rebuild/share-list-end.png) · [同名のDMを検索](images/android-design/rebuild/share-destination-results.png) | |
| 共有された投稿へのリンク | [ライト](images/android-design/rebuild/shared-post-link-light.png) | [ダーク](images/android-design/rebuild/shared-post-link-dark.png) |
| チャンネルの入力中表示 | [ライト](images/android-design/rebuild/typing-channel-light.png) | [ダーク](images/android-design/rebuild/typing-channel-dark.png) |

他のアプリから共有したときは、ログイン復元中も同じ共有先シートで保存済みのチャンネルとDMを選べる。復元したアカウントと共有先を確認できたら、共有内容を下書きに入れる。

[絵文字の完全一致検索](images/android-design/rebuild/emoji-picker-search-exact-first.png) · [会話を開けない場合・拡大文字](images/android-design/rebuild/opening-conversation-error-large.png) · [オフラインでの投稿・拡大文字](images/android-design/rebuild/post-offline-large.png)

[公開範囲のメニュー](images/android-design/rebuild/post-audience-menu.png)

### 検索の固定データ

検索の入力前・チャンネル候補・全文検索結果は、API 35 の Robolectric で 360dp 幅に描画した。固定データはデバッグ APK でも表示できる。引数の `state` には `recent`、`candidates`、`results`、`loading`、`empty`、`error` を指定できる。ダークを表示するには `--ez dark true` を付ける。

```sh
adb shell am start -n works.zli.zoo/zoo.android.SystemSurfaceSampleActivity \
  -a zoo.sample.SEARCH --es state results
```

[ホームのタイムライン切り替え](images/android-design/rebuild/home-timeline-tabs.png)

絵文字ピッカーは画面下部に開き、つまみを上にドラッグすると全画面へ広がる。標準絵文字は種類別、カスタム絵文字は登録カテゴリ別に並べる。検索時は一致する絵文字を関連度順に表示する。画面幅に応じて列数を変える。720dp幅の表示では14列になる。[ワイド表示（1440×1520px）](images/android-design/rebuild/emoji-picker-wide-light.png)

```sh
cd frontend-compose
./gradlew -Pzoo.android=true -Pzoo.uiPreview=true :ui-preview:testDebugUnitTest
```

着信キャプチャは、アプリ内とロック画面が共有するCompose画面のサンプル。端末が実際に表示するロック画面、PiPウィンドウ、SIP回線設定はこの一覧に含まれない。

暗号化の初期設定と解錠は、接続した環境で検証する。リカバリーキーが出る画面では端末のスクリーンキャプチャを無効にする。

生成先は `frontend-compose/ui-preview/build/reports/android-ui/`。
