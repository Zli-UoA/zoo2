# Zoo NSH

Zoo2 の Native Shell (NSH) クライアントの検証実装です。既存の Compose 版 Android アプリ（`works.zli.zoo`）とは別のアプリ（`works.zli.zoo.nsh`）としてビルドし、同じ端末に並存できます。

## いまできること

- AuthZ の OIDC 認可コード + PKCE（S256）をシステムブラウザーで行ってログインし、`refresh_token` でアクセストークンを更新する
  - ログインと E2EE の再認証は同じブラウザー認証経路とリダイレクト URI（`works.zli.zoo.nsh://oauth/reauth`、Web は同じオリジンの `/auth/reauth-callback.html`）を共有する。`state` と ID トークンの `iss`・`aud`・`exp`・`nonce` を確かめ、待機中はキャンセルできる
  - ブラウザーを開けない環境やクライアントが認可コードに対応していない場合は、確認コード（RFC 8628 のデバイスコード）でもログインできる
- 開発用サーバーへの `X-Dev-User` 接続
- 自動更新: 設定画面の「更新」で OTA パッケージと全体アップデートを確認・ダウンロード・適用する。自動確認はログイン状態と切り離して起動 30 秒後から始まり、6 時間ごと・前面復帰時にも確認する。OTA は次回起動で適用、全体アップデートは終了時または確認付きの再起動で適用する（通話・SIP 通話中は再起動を無効化）。Linux と Android（サイドロード）に対応し、Web は Service Worker、TUI は手動更新。署名・ハッシュ・バージョンの検証は NSH updater が行う（[docs/nsh-updater.md](../docs/nsh-updater.md)）
- セッショントークンと E2EE の状態・保存鍵は `nsh-secure-storage` の `SecretStore` で OS のシークレットストア（Keychain / AndroidKeyStore / Credential Manager / Secret Service / ブラウザーの暗号化 IndexedDB）に保存し、旧 NSH Storage の平文エントリは初回読み取り時に移行して削除する。シークレットストアが利用できない環境（headless Linux など）では従来どおり NSH Storage にフォールバックする
- backend の Shape プロキシ（`/api/shapes/*`）から Electric の差分同期を購読する
  - チャンネル（`channels`）、ユーザー（`users`）、参加情報（`channel_users`）、通知（`notifications`）、ピン留め（`user_pinned_channels`）、通知設定（`channel_notification_settings`）はセッションで 1 本ずつ共有する
  - メッセージ（`messages`）は開いているチャンネルだけを 1 本購読し、チャンネルを切り替えると前の購読を止める。初回は親投稿（`parent_id IS NULL`）の最新 50 件を `subset__*` の snapshot で取得し、その位置から `log=changes_only` の live 更新を続ける。一覧の上端に近づくと古い親投稿を 50 件ずつ、同じ接続の handle / offset を使った追加の subset snapshot で `created_at <= $1` と `(created_at, id)` の keyset により読み足す（初回のカーソルは初回 snapshot の行だけで決め、51 件取れなければそこで終了。取得中に live で編集された行は差分を page の行に重ね、削除された行は page から除く。反映は 1 ページ分まとめて行う。subset snapshot の `metadata` と live の `txids` / LSN を照合し、snapshot に含まれる古い live 更新は後から届いても適用しない）。開いたスレッドの返信（`parent_id = $1`）と範囲外の親投稿（`id = $1`）も同じ接続の subset snapshot で取得し、通常一覧とは分ける（添付 URL は表示中のメッセージとスレッドだけ取得する）
  - `live=true` のロングポーリング、`electric-handle` / `electric-offset` / `electric-cursor`、`409` と `must-refetch`、move-in / move-out、部分更新のマージを扱う
  - アプリがバックグラウンドから前面に戻ると、実行中の Shape 接続の停止した要求と共有の認証更新（送信前の discovery 待ち）を中断し、現在の handle / offset と読み込み済みの行を保ったまま即座に再試行する。認証更新を待っていた要求は新しい試行へ引き継ぐ。discovery 待ちだけ 15 秒でタイムアウトし、送信済みの refresh token 交換は中断・タイムアウトせず結果を受け取って保存する。refresh token を送る前に結果不明の印を保存した認証情報へ書き込み（タブ間でも排他し、既に印があれば交換せず、別タブが更新済みの同じセッションの認証情報は採用し、送信せずに中断した場合は印を戻す）、交換中の停止や再起動後も自動再送しない。結果が不明になったときは、キャッシュと下書き・送信待ちを保存してログイン画面へ移り、本人確認が終わるまで復元用の印を保持して、同じユーザーで再ログインすると復元する（DM・暗号化チャンネルの下書き・送信待ちはこの起動中だけ保持することを通知し、SIP を切断する）
- チャンネル一覧とチャンネルを探す、チャンネルの作成、DM・グループ DM の開始、ピン留め
  - サイドバーを Pinned / Channels（テーマトピックのプレフィックスでまとめる折りたたみフォルダ、最長一致）/ Direct messages に分け、セクションとフォルダの開閉、All / Unread / Threads の選択を `zoo.nsh.channelSidebar.v1` に保存する。アーカイブ・削除済みは出さない
  - All / Unread / Threads の表示切り替え。狭い画面でチャンネルを開いて戻っても、再起動後も選択を保つ。Unread は既読状態の `has_unread` が立つチャンネルだけを残す。Threads は `GET /api/threads` の参加中スレッドを新しい順に表示し、続きを読み込めて、押すとそのチャンネルとスレッドを開く
  - 右上の「探す」からチャンネルブラウザーを開き、参加できる公開チャンネルを名前で検索し、新しい順・古い順・A–Z・Z–A・メンバー数順に並べ替えて、説明・メンバー数・アーカイブ済みを表示する。その場で参加するか、開いて公開チャンネルのメッセージを閲覧でき、アーカイブ済みの表示切り替えと参加失敗のエラー表示に対応する
  - 未参加の公開チャンネルはサイドバーに羅列しない。ピン留めは Pinned にまとめ、ピンの位置順に並べる
  - テーマトピックはログイン時と再起動時の確認で取得し、オフラインキャッシュから復元する
- UI の共通化と操作性
  - ボタン・入力欄・チェックボックス・スイッチ・セグメント切り替え・シートヘッダーを `nsh/ui/controls.tsx` にまとめ、NSH の `Button` / `Input` / `Checkbox` / `Switch` / `Tabs` で実装する。ボタンは primary / secondary / outline / ghost / danger と高さ 32 / 40 / 44 px のサイズに統一し、入力欄は単一行 44 px・上下中央揃え、プレースホルダーとキャレットはテーマの `muted-foreground` / `foreground` を使ってライト・ダークの両方で読めるようにする
  - ヘッダーはサイドバー・会話・スレッド・通知・Home で高さ 56 px の共通スタイルにし、TopBar はアプリ名だけ、会話ヘッダーはチャンネル名・説明・通話を表示する（チャンネル名の重複と同期中表示を出さない）
  - 絵文字ピッカーとリアクション追加は NSH の `EmojiPicker` を使い、標準絵文字とカスタム絵文字を検索できる。カテゴリ見出しをロケールに合わせて表示し、8 列のグリッドをシート幅いっぱいに広げ、シートは最大 440 px で中央に寄せる。カスタム絵文字は高さを抑えたスクロール領域に並べる。絵文字ピッカーは Emoji / Kitchen タブ、リアクション追加はよく使う絵文字と検索付きの Emoji / Kitchen タブを備える。UI の装飾絵文字（💬 など）は使わず、リアクション・本文・Kitchen など中身のある絵文字だけを表示する
  - ルートのソフトウェアキーボード領域で会話・入力欄を縮め、Android の戻る操作は `BackHandler` で会話からサイドバー、設定のネスト画面から設定一覧、Home の投稿詳細からタイムラインへ戻る
- ターミナル実行（`nsh run --target tui`、試験段階）
  - NSH のターミナルバックエンドでも同じ TSX の画面・セッション・Shape 購読・Rust nshm を使う。プラットフォーム判定と機能フラグは `src/capabilities.ts` に集約し、画面ごとの分岐を増やさない
  - 端末ではブラウザーリダイレクト認証を出さず、OIDC の確認コード（デバイスコード）を主操作にする。開発用サーバーログインも使える
  - OS のシステムダイアログがないため、削除・失効・暗号化などの確認は `ui/confirm.tsx` のアプリ内 Sheet にフォールバックする（Web・デスクトップ・モバイルは従来どおり OS のダイアログ）
  - 絵文字ピッカーの一覧とカスタム絵文字の領域をウィンドウの高さに合わせて縮め、端末ではカスタム絵文字を `:name:` のテキストで表示する。入力欄のネイティブ挿入（`InputRef.insertText`）が使えない端末では末尾に挿入する
  - 添付はメディアや PDF をファイルカードにフォールバックし、アカウント絵文字は頭文字、カスタム絵文字・Emoji Kitchen はテキストで表示する
  - 通話・SIP のメディア、WebView を使う QR カメラと PDF プレビュー、Web Push / APNs、画像・動画・音声の再生は端末では対象外（機能が使えない環境では入口が無効になるか表示されない）
  - `make nsh-tui-test` でログイン・チャンネル・送受信・スレッド・検索・絵文字・Home・翻訳・暗号化設定/境界の 24 テストを `--target tui` で確認する
- 会話の表示と送信（楽観更新、失敗時のロールバックと下書き復元）、編集、削除、リアクション
  - 平文チャンネルの送信は入力欄をすぐ空にし、送信 ID ごとの送信待ち（本文・添付・送信先・作成時刻・状態）を端末へ保存してから `POST /api/messages` を送る。成功で消し、既知の HTTP エラー応答では下書きと添付を戻す。応答を確かめられない場合と再起動後に残った送信待ちは、元の ID で `POST /api/messages/forwards/resolve` に問い合わせる（100 件ずつ）
  - `ok` / `deleted` は配信済みとして送信待ちの行を消す。`unavailable` は今の接続で `channel_users` の参加情報が追いつき、そのチャンネルに参加中と確認できたときだけ失敗行にして「下書きに戻す」を出す。参加情報が未確定・不参加・照合失敗のあいだは未確定のまま「確認し直す」を出し、再接続時と参加情報の更新時に確かめ直す。未確定のあいだは同じ送信を再送させない
  - 「下書きに戻す」は入力欄に本文か添付があるときは戻さず、空のときだけ本文と添付を戻して送信待ちの行を消す。本文・添付を変えずに再送するときは元の送信 ID を使い、本文を編集すると元の ID を破棄する。送信待ちと復元 ID は平文の通常チャンネルだけ端末へ保存し、暗号化チャンネル・DM は保存しない
  - 編集されたメッセージ（`updated_at` があるもの）に編集済み・編集時刻を表示し、`Edited` / `編集済み` のアクセシビリティラベルを付ける
- スレッドの表示と返信（同じチャンネルの `messages`  Shape を `parent_id` で絞る）
- 添付ファイルの選択・アップロード（presign → PUT）、画像のインライン表示、動画・音声のインライン再生、PDF のアプリ内プレビュー、ファイルの外部で開く操作
  - 動画・音声は署名済み URL をそのまま使い、自動再生・事前読み込みをしない。動画は「動画を再生」を押すまで `Video` をマウントせず、押したあとは NSH の `Video` の標準コントロールで再生する。音声は NSH の `AudioPlayer` と `Slider` で再生・一時停止・シーク・バッファリング表示を行い、別の音声を再生すると前の音声を止め、アプリがバックグラウンドに移ると一時停止する
  - PDF は添付の「プレビュー」から Sheet で開き、署名済み URL を 12 MiB の上限と 15 秒のタイムアウト付きで取得し、NSH の `WebView`（`incognito`）に base64 の PDF を埋め込んで表示する。閉じる・別の PDF を開く・アンマウント時は取得を中止する。読み込み中・失敗（再試行可）・12 MiB 超（取得しない）を表示し、Sheet からは従来どおり外部で開ける
  - 動画・音声・PDF もセンシティブ指定の覆いと再非表示に対応する
- 暗号化チャンネル・DM の暗号化添付ファイル（`zoo-crypto` の AES-256-CTR と `EncryptedFile` v2）
  - 送信は平文を端末で暗号化し、決まったファイル名 `encrypted.bin` と `application/octet-stream` で presign・PUT する。本当のファイル名・MIME・画像の幅と高さ・鍵・IV・ハッシュは Megolm の平文 `attachments` にだけ入れ、送信の要求には `attachment_ids` だけを足す
  - 受信は復号した本文の `attachments` だけを表示し、暗号文の SHA-256 と復号後の長さを確かめる。危険な拡張子・MIME は取得も表示もせず、名前の双方向の制御文字と制御文字は `_` に置き換える。サーバーの添付行の `is_sensitive` も読む
  - 画像・テキスト・動画・音声・PDF はアプリ内ビューアーで開ける。画像以外はファイルカードから開いたときだけ取得・復号し、動画は「動画を再生」を押すまで再生しない。PDF は 12 MiB を超える場合取得せずに開けない旨を表示する。復号した平文はメモリの上限付きキャッシュ（64 MiB・100 件）だけに置き、`Storage`・下書き・オフラインキャッシュには書かない。解錠していないときは取得しない
  - 編集では元の添付をそのまま暗号化し直す（添付の追加・削除は平文チャンネルと同じくできない）
- 暗号化チャンネル・DM の E2EE（`crates/zoo-crypto` を `ext/zoo-native` の `E2eeStore` 経由で利用）
  - 非公開チャンネルと DM の作成時にエンドツーエンド暗号化を指定できる（サーバーが平文で返した場合は平文送信を止めて警告する）
  - 端末の登録とワンタイム鍵の補充、to-device（`m.room.encrypted` / Olm）の Shape 購読・処理・ack
  - 暗号化チャンネル・DM の復号と送信・スレッド返信・編集（Megolm、TOFU のピン、`membership_epoch` の 409 再送、送信直前の暗号化）
  - 初回設定（リカバリーキーの表示・コピー・確認）とリカバリーキーによる解錠。解錠状態は設定画面に表示
  - 初回設定・リセットの保存時に必要な直前の再認証（通常ログインと同じ認可コード + PKCE のブラウザー認証経路を共有し、`max_age=0` と ID トークンの検証を追加。`X-Zoo-Reauth`）。再認証はシステムのブラウザーで行い、`nsh.json` のカスタムスキーム `works.zli.zoo.nsh://oauth/reauth`（Web は同じオリジンの `/auth/reauth-callback.html`）で受け取る。取得した ID トークンはメモリーだけに短時間キャッシュする
  - 鍵バックアップの自動アップロードと、新しい端末での過去ログ取り込み（解錠・起動後）
  - 端末一覧（登録日時・最後に使った日時・この端末・未署名の表示）、端末名の変更、端末の削除（削除は失効ではない旨の説明を含む）
  - 端末の失効（`zoo-crypto` の `Revocation`。範囲は「端末だけ」と「パスキー・リカバリーキー・SSSS を含むすべて」）。選んだ端末の削除、SSSS の保存、クロス署名鍵・端末への署名・ピン・マスター鍵への署名、鍵バックアップの新しい版の作成と古い版からの移行・削除、読み直しの確認まで行い、進み具合を暗号ストアに保存する。終わっていない失効は再開・破棄でき、新しいリカバリーキーを表示する。OIDC のログインでは、始める前に AuthZ のセキュリティとサービス接続の画面へのリンクと手順を示し、確認するまで開始できない。完了後にも再度行う手順を示す。リセットの新しいリカバリーキー画面にも同じ手順を表示する
  - E2EE のリセット（SSSS を開けないとき）。他の端末を選んで削除してから、古い SSSS の鍵と `secrets_revision` を前提に、新しい SSSS・クロス署名鍵・バックアップの版を作り直す
  - 解錠の手段（鍵スロット）の管理。ラベル・追加日時・最後に使った日時の一覧、削除（最後の 1 つは削除不可）、今のリカバリーキーで SSSS を開け直して新しいリカバリーキーのスロットに置き換える操作（削除・置き換えは直前の再認証付き。失効ではない旨を表示）
  - 既存の非公開チャンネルと DM の暗号化への切り替え（`POST /api/channels/{id}/encrypt`）。確認で元に戻せないこと・過去のメッセージの扱い・止める必要がある連携を示し、応答で暗号化を確かめたら Shape を待たずに送信を止める。1 対 1 の暗号化 DM を新しく作るときも、既存の暗号化 DM がなければ確認する
  - 他のユーザーの検証（絵文字 SAS と QR コード。`zoo-crypto` の `SasVerification` を `E2eeStore` 経由で使用）。設定の「他のユーザーの検証」から相手を選んで要求を送り、`m.key.verification.*` を Olm で暗号化した to-device でやり取りする。QR コードは `qrcodegen` で描画し、絵文字 7 個の比較と QR の読み取り確認に対応。検証が終わったら、相手のマスター鍵にユーザー署名鍵で署名し、`replace: true` のピンと署名を直前の再認証付きで保存する。キャンセル・10 分の期限切れ・送信の再試行にも対応
  - QR コードの読み取りは、iOS / Android では NSH の `WebView` と `capabilities.webview.media: ["camera"]` でカメラのライブ映像を取得し、縮小した JPEG フレームを `window.nsh.postMessage` で受け取って Rust（`image` と `rqrr`）で読み取る。Web では `host.js` の `camera.startQr` / `camera.stopQr` がブラウザーの `getUserMedia` でカメラを取得し、約 280 ms ごとの縮小 JPEG フレームを `camera.qrFrame` イベントでアプリへ渡し、`camera.qrError` で権限拒否・カメラなし・失敗を知らせる。取得中の映像はページ上部のプレビューに重ねて表示する。背面カメラを優先し、カメラが使えない・拒否された場合は理由を表示して写真ピッカーに切り替えられる。カメラのトラックは読み取り完了・中止・画面を閉じたとき（Web は `pagehide` と `camera.stopQr`）に止める
  - 暗号化に切り替える前の平文メッセージの区切りと警告（会話とスレッドのそれぞれの表示範囲で最初の暗号化メッセージの前に「ここから暗号化されています」を表示し、それより後ろの平文だけに「暗号化されていません」の印を付ける。暗号文がなく `epoch` だけがある行は本文を出さない）
  - 終わっていない失効がある状態でログアウトするときの確認
  - 未検証・送信者を確かめられないメッセージ、古い版・競合の警告、復号できない理由の表示
  - 暗号化本文をオフラインキャッシュや下書きに保存しない。暗号化チャンネルでは平文送信を UI と送信経路の両方で止める
  - ログアウト時に端末を削除してローカルの鍵を消去する（失敗時は次回ログインで削除を再試行）
- 通知一覧と未読数、チャンネルごとの未読バッジ、通知の既読化
  - チャンネル通知（Electric Shape）と ActivityPub 通知（`GET /api/activitypub/notifications`）を1つの時刻降順リストにまとめる。未読数は TopBar のバッジに合算し、同じ投稿へのチャンネル経由と連合経由のリアクション・返信が重複する場合は1件にまとめ、既読も両方に反映する
  - ActivityPub 通知は100件ずつ取得し、「過去の通知を読む」で `before` を指定して続きを読み込む。未取得の古い ActivityPub 通知がある間は、それより古いチャンネル通知を表示せず、両系統を混ぜた順序を保つ。先頭の更新では読み込み済みの古い通知を残し、読み込んだ範囲を失わない
  - 通知カードはアクターのアバター（リモートは画像プロキシ）・表示名・種類・リアクション・本文の抜粋・時刻を表示する。投稿を開く操作で既読にして Home の投稿詳細（リモートの URL は元の投稿）へ移動し、アクターからプロフィールを開ける
  - フォロー申請は通知カードの「承認」「拒否」から `POST /api/activitypub/follows/respond` を呼び、結果をその場で反映する。失敗時はエラーを表示して操作を残す
  - 起動・前面復帰・通知画面を開いたとき・Home のライブ更新で再取得し、失敗時は通知画面に再試行を表示する。「すべて既読にする」はチャンネルと ActivityPub の両方に既読を送る
- チャンネルごとの通知設定（すべて・メンションと返信・ミュート。参加中のみ変更可、Shape で同期）
- 端末通知（NSH の `Notifications` API）
  - 設定の「通知」から端末通知をオン・オフでき、通知の設定は `zoo.nsh.notifications.enabled` に保存する（既定はオン）。許可されていないプラットフォームではスイッチはオフ表示になり、オンにする操作で OS の通知許可を求める。許可状態は起動時・設定を開いたとき・前面復帰時に取得し、拒否・非対応・許可待ちを表示する。オフにすると表示中の通知も閉じる
  - 通知の Shape を初回同期した後に届いた新しい未読通知だけを OS の端末通知として出す。自分が起こした通知、既読、`in_app_only`（Zoo 内限定の通知とキーワードの端末通知オフ）、ミュート中のリアクション・返信・キーワード、おやすみモード（`GET /api/users/me/profile` の `dnd_until` を5分ごとと前面復帰時に更新）、いま前面で表示中のチャンネル、通知レベルで許可されない種類を除く。通知設定がまだ届いていないチャンネルの `channel_message` は取りこぼさない
  - タイトルは「送信者 · #チャンネル」（DM は送信者、リアクションは対応する場合は絵文字を先頭に付ける）、本文はメッセージの先頭240文字（空なら種類に応じた翻訳文）。通知 ID に通知・チャンネル・メッセージを入れて、タップ時に該当チャンネル（メッセージがあればその行）を開いて既読にする
  - 通知が既読・削除・チャンネル退出で一覧から消えたとき、許可が取り消されたとき、無効化・ログアウトしたときに端末通知を取り消す（ログアウトでは全解除）。未読数（ActivityPub 通知を含む）をアプリのアイコンのバッジに反映する
  - ネイティブのリモート Push は `nsh-extra` の `Push`（APNs）で対応する（iOS）。設定の「プッシュ通知」からオン・オフし、許可を確認してデバイストークンを `POST /api/push/apns/subscriptions` に登録する。receipt と失効用 secret は OS のシークレットストアに保存し、アカウント・サーバー・トークン・環境の変更や無効化・ログアウト時は古い登録を認証なしの `POST /api/push/apns/revoke` で失効させる。`GET /api/push/apns/config` で環境が無効なサーバーには「未設定」を表示し、テスト通知の送信と、届いたテスト通知・通知押下での対象チャンネル/メッセージ遷移、前景表示の制御に対応する。Android の FCM は NSH 用の provider binding（`nsh-firebase-native`、未公開）と Firebase 設定が必要なため未統合。iOS の preview_v1 暗号化通知本文は Notification Service Extension がないため復号せず、サーバーの汎用文面を表示する
  - Web では Web Push に対応する。設定の「プッシュ通知（Web）」でオン・オフし、`GET /api/push/config` の VAPID 公開鍵でブラウザーの `PushManager` を購読して `POST /api/push/subscriptions` に endpoint と `p256dh` / `auth` を保存し、解除時とログアウト時に `DELETE /api/push/subscriptions` と購読解除を行う。購読は host の `push.status` / `push.subscribe` / `push.unsubscribe` で行い、設定を開き直したときは既存の購読を再登録し、409（別アカウントの購読）のときは購読を解除してオフに戻す
  - Service Worker の `push` イベントで通知を表示する。タイトル・本文（リアクションの接頭辞は Web と同じ）を出し、タグは画面内の端末通知と同じ通知 ID（`zoo:通知:チャンネル:メッセージ`）にして同じ通知を上書きする。アイコンは manifest の 192px アイコンを使う。`call_invite_end` は同じタグの通知を閉じ、`call_invite` は操作ボタンなしの通知を出す。E2EE の Push はサーバーの汎用文面のまま表示する（Service Worker から NSH Storage の鍵は読めない）
  - 通知クリックは、開いている NSH のウィンドウがあれば `postMessage` で `push.click` を送り、なければ Cache Storage に保留してアプリを開く。`host.js` は起動前に保留されたクリックを `push.click` イベントとしてアプリへ渡し、アプリは URL のチャンネル・メッセージを開き、`zoo-<通知 ID>` から通知を既読にする
- アカウント共通のキーワード通知（最大 10 語、1〜64 文字、語ごとの端末通知の切り替え。`/api/rpc/zoo.keywords.v1.KeywordService` を Connect バイナリで呼ぶ）
- チャンネルノート（一覧・本文の取得・作成・編集・物理削除の確認。書けるのは参加者のみ）
  - 一覧はページング（続きの読み込みと 409 時の再読み込み）、作成・更新は Rust と同じ Unicode 空白の除去と文字数・NUL 文字の検証、物理削除には版と `permanent: true` を送る。アーカイブ済み・非参加者・暗号化チャンネルでは書き込み操作を出さない
  - Zeee 取り込み（`GET/POST /api/channels/{id}/zeee-notes`）: `GET /api/users/me` の `zeee_enabled` が true の公開・編集可能チャンネルで「Zeee から取り込む」を表示する。AuthZ 連携（`POST /api/channels/{id}/zeee-oauth` の認可 URL を開く）、候補の検索（入力から 300ms 後に取得）・続きの読み込み、既に同期中のページの無効化、ページの選択と同期開始、ZEEE_ACCOUNT_REQUIRED・ZEEE_ALREADY_LINKED・404・409・400・403・502/503 の表示と一覧・選択状態の更新に対応する。前面復帰時は本人情報と候補を取得し直す
  - Zeee アカウント連携の解除: `/api/users/me` で最新の連携と `zeee_revision` を確認してから `DELETE /api/zeee/oauth?expected_revision=...` を送り、解除後の本人情報で接続状態を再確認する。失効を確認できない・状態を確認できないときは警告を表示する
  - 同期中ノートの詳細: `zeee` があるときは「Zeee から同期中」・同期失敗・非公開チャンネルで停止中を表示し、公開チャンネルでは Zeee のページを開ける。Zoo の編集は無効にし、削除はできる。書き込み権限があれば確認のうえ `DELETE /api/channels/{id}/notes/{note_id}/zeee` で同期を解除し、表示中の版を通常ノートとして残す。409 時は最新の詳細を再取得する。公開チャンネルの同期中ノートは 60 秒ごとと前面復帰時に再取得し、重なった取得は 1 件にまとめる
  - 並べ替え: 変更前の順序を `expected_note_ids`、案を `note_ids` として `PATCH /api/channels/{id}/notes/order` に送る。最大 500 件・`limit=200` のカーソルで全ページを取得し、上へ/下へ移動・元に戻す・保存・キャンセルに対応する。409 は「ほかの場所で並び順が変わりました」と表示し、再読み込みするまで自動で上書きしない。403・その他の失敗も表示する
- Labs のメッセージ翻訳（`POST /api/translate`。原文と訳文の切り替え、同一セッション内の訳文キャッシュ、暗号化チャンネルでは非表示）
  - 下書きの翻訳: 平文チャンネルの入力欄から「翻訳」を開き、日本語（です・ます／だ・である）・英語・簡体字中国語・繁体字中国語・韓国語を選んで下書きを訳文に置き換える。4000 文字を超える下書きは送信せずに理由を表示し、訳したあとは手を入れるまで「翻訳を元に戻す」で原文に戻せる。翻訳中に下書きが変わったときは上書きせず理由を表示する。暗号化チャンネルではボタンを表示しない（本文をサーバーへ送らない）
- センシティブ画像の保護と BlurHash（初期状態は覆いを表示し、タップで表示、再び隠す操作）
  - センシティブ画像の覆いに BlurHash のプレビューを表示する。BlurHash は Rust（`blurhash` crate）で 32×32 PNG の `data:` URL にデコードし、NSH `Image` で描画する。読み込み中の画像添付・Home 画像にも BlurHash をプレースホルダーとして渡す
  - BlurHash がない・不正な値のときは従来の塗り背景の覆い（画像読み込み中は背景）へフォールバックする。暗号化添付はサーバーの画像メタデータを使わないため対象外
- カスタム絵文字（メッセージ本文とリアクションの画像表示、別名、`/api/emojis` の 24 時間キャッシュ、サーバー配信のショートコード辞書を Rust MFM パーサーへ反映、画像が読めないときは `:name:` に戻す）
- メッセージ入力欄の絵文字ピッカー（標準絵文字とカスタム絵文字をカーソル位置へ挿入）
- カスタム絵文字の管理（設定の「カスタム絵文字」）
  - 設定の `/api/emoji-service` で共有管理サービスの有無を確認し、未設定ならローカル管理画面を開く。`GET /api/emojis` で一覧を取得し、`POST /api/emojis/upload`（PNG・JPEG・GIF・WebP、2 MiB 以内、base64）で画像付き登録、`POST /api/emojis` で名前・カテゴリ・一括エイリアスの編集（画像を変えない場合）、`DELETE /api/emojis/{name}` で確認ダイアログ付きの削除を行う
  - 登録前に名前（英小文字・数字・_・-、64 文字以内）、カテゴリ（制御文字なし 100 文字以内）、エイリアス（制御文字・コロンなし、最大 32 件・各 100 文字以内）、画像（MIME・マジックバイト一致・2 MiB 以内）を検証し、問題があれば保存を無効化して理由を表示する。一覧・保存・削除の失敗、権限不足（403）、書き込み停止（503）を表示し、読み込みと操作の再試行に対応する
  - 操作後は一覧を再取得してワークスペース絵文字カタログとキャッシュを更新し、メッセージ本文・リアクション・絵文字ピッカーへ即時反映する
  - 共有管理サービスが設定されているときはローカル管理を出さず、管理サービスを開く操作と `POST /api/emojis/sync` による共有カタログの再検証を表示する
- Emoji Kitchen（共有カタログ）
  - frontend の `emoji-kitchen.json` をアプリ資産として同梱し、初回利用時にのみ読み込む。カタログにある2つの絵文字の組み合わせだけを `kitchen:<hex>_<hex>` / `:kitchen_<hex>_<hex>:` として解決し、Google の固定画像 URL を組み立てる
  - メッセージと Home の本文入力の絵文字ピッカーに「Emoji Kitchen」タブを追加する。2つの絵文字を検索して選び、プレビューを確認して組み合わせを挿入でき、プレビュー画像が読めなくても対応する組み合わせは挿入できる
  - チャンネルのメッセージ、Home の投稿・引用の MFM 表示では `:kitchen_...:` を Kitchen 画像として表示し、カタログ未取得・未知の組み合わせ・画像取得失敗時は2つの元絵文字（例: `🐱 + 😀`）に戻す。メッセージのリアクション追加と Home のリアクション追加からも組み合わせを選べ、リアクション表示の画像取得失敗時は元絵文字に戻す
  - 共有 Rust MFM パーサーに画像対応クライアント向けの Kitchen ショートコード保持入口を追加し、TUI の既存のテキスト表示は変えない
- リンクプレビュー（本文の http(s) URL を最大 3 件、Summaly と画像プロキシ経由でカード表示。取得前・失敗時は URL とホストのカード。同一オリジンは送らない。同時 4 件まで）
- チャンネル・メッセージリンク（同じ接続先の `/channels/<ID>` と `?message=` / `?thread=` のリンク）
  - 本文中の URL の文字そのものを書いたリンクは、行き先が分かるとき「名前: #チャンネル」や「#チャンネル」に短く表示する（DM は「ダイレクトメッセージ」）。`[文字](URL)` の文字は書き換えない
  - 投稿の下に埋め込みカードを表示し、投稿者のアイコン・名前・日時・チャンネル名（返信はスレッド内の表示）・本文の要約（3 行まで）・添付数・コメントのない転送・チャンネルの説明・非公開/暗号化の表示を出す。暗号化チャンネルのメッセージは本文を出さず、App のカード・部品の投稿は「Appのメッセージ」とだけ書く
  - カードと本文中のリンクからアプリ内でそのチャンネル・メッセージ・スレッドへ移動し、対象の行へスクロールして強調する（2.5 秒、動きを減らす設定では点滅なし）。Ctrl・⌘・Shift・Alt を押したクリックは外部で開く。見られない行き先は理由を区別せず案内だけを出し、カードは押せない
  - リンク先のメッセージは全履歴を同期せず、チャンネルごとに 1 本の `log=changes_only` の `messages` Shape を共有し、`id = $1` の subset snapshot で 1 件ずつ取得する。取得した行の編集・削除は live の変化でキャッシュとカードに反映し、削除された行は「メッセージが見つかりません」になる。開いているチャンネルではリンク用の購読を閉じて通常の同期を使い、通常一覧の範囲外の投稿だけを `id = $1` の subset snapshot で取得する。同時に購読するチャンネルは 8 まで
  - 取得は 1 投稿あたり先頭 3 件・同時 8 件まで。同じ行き先はセッション内で共有し、一時的な失敗は間隔を空けて再試行する。10 秒で「読み込めませんでした」に切り替わり、あとで取得できれば内容を出す。4xx の失敗は待たずに同じ表示にし、購読を止めて前に取得した内容も出さない
  - 暗号化の格下げ対策として、暗号文のある行・以前に暗号化と分かったチャンネル・`edm:` の名前を暗号化として扱い、暗号ストアを開いている間は平文の本文を出さない
  - アプリ内のリンクは Summaly に送らない。チャンネルノートの URL はカードも短縮表示もせず、Summaly にも送らない。暗号化チャンネルでは内部リンクはすぐに埋め込み、外部 URL のプレビューは「プレビューを読み込む」を押したときだけ取得する
  - リンク先の行は `messages` の subset snapshot で取得し、購読で編集・削除を反映する。購読はログアウト・チャンネルを開いたとき・同時購読数の上限で閉じる
- 全文検索（すべて・メッセージ・ファイル・ノート、続きの読み込み）
- Home タイムライン（ホーム・ローカル・ソーシャル）、投稿、公開範囲・連合の切り替え、いいね・リアクション・リポスト・返信、自分の投稿の編集・削除
- Home の引用投稿と投稿詳細
  - 引用できる投稿（連合対象の公開・未収載投稿）から引用リノートを作成でき、投稿欄に引用元のプレビューと外す操作を表示する
  - 引用元の投稿は専用カード（投稿者・アカウント・MFM 本文・日時）で表示し、引用元が削除・閲覧不可のときはその旨を表示する。ローカルの引用元はアプリ内の投稿詳細で開き、リモートの引用元は元の URL を開く
  - 投稿の「開く」から `/api/home/{id}/thread` を読み、ルート投稿と返信をスレッドとして表示する。戻る操作でタイムラインへ戻る
- Home の画像添付
  - 最大 10 枚の PNG・JPEG・GIF・WebP（各 8 MB まで）を写真ピッカーから選び、`POST /api/home/images` でアップロードする。投稿前に画像ごとの説明とセンシティブ指定を編集でき、削除した下書き画像は `DELETE /api/home/images/{id}` で破棄する
  - 投稿後は `media` をグリッド表示し、センシティブ画像は覆いを表示してタップで表示・再非表示にする。説明は画像の下に表示する
- Home のリンクプレビュー
  - 本文中の外部 URL を最大 1 件、既存の Summaly と画像プロキシ経由のカードで表示する。引用元の URL は対象から除外し、引用カード内の URL はプレビューしない
- Home のライブ更新
  - Home を表示中かつオンラインのとき、`/api/home/live` へ WebSocket を 1 本接続する。認証ヘッダーは URL やハンドシェイクのヘッダーではなく、接続後最初のテキストフレームに小文字のキーで JSON として送る
  - サーバーから `refresh` が届いたら 1 秒以内の分をまとめ、タイムラインの先頭 50 件と、画面内の行のうち先頭に含まれないものを `/api/home/entries` で取得する。取得済みの履歴は残し、`List` の行キーとネイティブの可視位置維持で、読んでいる場所を飛ばさずに挿入する
  - 先頭付近（80 ポイント未満）ではその場で反映し、読んでいる途中では「新しい投稿を見る（N 件）」を表示する。押すと先頭へ戻って最新の投稿を表示する。表示中の投稿の編集・削除・リアクションも反映する
  - バックグラウンド・オフライン・スリープでは接続を閉じ、復帰・再接続・起床時は新しい認証情報で張り直す。接続の失敗は 3 秒後に再試行し、切断は 1 秒から最大 15 秒の指数バックオフで再接続する（サーバーが 5 分で接続を閉じる更新にも対応）
- Home のユーザー検索・プロフィール・フォロー
  - Home の「ユーザー」から検索 Sheet を開き、Zoo 内のユーザー名・表示名、または `@user@server`・HTTPS の Actor URL で `/api/activitypub/search` を検索する。ローカルユーザーとリモートユーザーを区別し、表示名のカスタム絵文字（リモートは画像プロキシ）、`@user@host`、登録日を表示する
  - Home の投稿者・引用カード・検索結果からプロフィールを開く。`GET /api/activitypub/accounts?actor=...` で名前・自己紹介（MFM）・アバター（リモートは画像プロキシ）・フォロー状態を取得し、`GET /api/home?timeline=social&author=...` の投稿を表示する。過去の投稿は `before` で追加読み込みし、Home のライブ更新でプロフィールと投稿を再取得する。戻ると元のタイムラインまたは投稿詳細に戻る
  - リモートユーザーは検索結果とプロフィールから `POST` / `DELETE /api/activitypub/follows` でフォロー・解除する。フォロー中・承認待ちを表示し、通信中は同じ操作を待てるようにし、失敗時は楽観更新を元に戻してエラーを表示する。`GET /api/activitypub/status` と `GET /api/activitypub/follows` を共有し、連合が無効なときはフォロー操作を無効にして理由を表示する
  - 自分のローカルプロフィールに「プロフィールを編集」を表示し、設定の「ActivityPub」から自分の公開プロフィールを編集できる。`GET /api/activitypub/profile` で読み、`PUT /api/activitypub/profile` で APub 表示名（100文字以内・制御文字不可、空欄で通常の表示名）と自己紹介（1000文字以内）を保存する
  - 表示名と自己紹介は保存前に文字数・制御文字を検証して保存を無効化し、保存中・保存済み・キャンセル・失敗時のエラーを表示する。保存後は開いているプロフィール画面を再取得して反映する
- 共有 Rust パーサー（`ext/zoo-native`、`zoo2-client-types` の MFM パーサー）による MFM 描画
  - 太字・斜体・取り消し線・インラインコード・引用・リンク・メンション・絵文字ショートコード
  - 見出し（行頭の `#`〜`######` と空白。6段階。末尾の空白に続く `#` は除く。コード・plain・引用内は対象外）を Web と同じ比率の太字・サイズで表示し、見出しのアクセシビリティ（`role="header"` と段階）を付ける
  - コードブロック（```` ```lang ````）を NSH の `TextView` のコードブロックで表示し、言語指定がある場合は組み込みの構文色付け（Web のための構文データは初回に読み込む）と横スクロールを使う。空のコードブロック・未指定言語にも対応する
  - 数式（`\(...\)` のインラインと `\[...\]` のブロック）を NSH の `TextView` の組み込み数式組版（RaTeX）で表示し、未対応・不正な TeX は等幅の原文に戻す。Web では数式の実行モジュールとフォントを初回の数式表示時にのみ読み込む
  - ルビ（`$[ruby 漢字 かんじ]`。`**漢字**` など装飾した親文字にも対応）を親文字の上に小さく読みを重ねたインライン表示で描画する
  - `<center>...</center>` の中央寄せ（同一行と行をまたぐ囲み。コード・plain 内は対象外）を中央揃えのブロックで表示する
  - `$[unixtime 秒]` は共有パーサーが保持する Unix 秒から、Web と同じ端末タイムゾーン・ロケールのタイムゾーン名付き日時を枠線付きバッジで表示する。NSH の `Tooltip` に同じ日時を出し、読み上げ用の説明には元の時点の UTC ISO 日時を付ける。不正な値は原文のまま表示する
  - AuthZ アカウント絵文字（`:@name:`）とローカルメンション（`@name` / `@@name`）は、セッションで共有する `GET /api/emoji-accounts` の60秒キャッシュから NSH の `Avatar` でアイコンと表示名を表示する。未登録・読めないアイコンは頭文字、未解決の名前は元の文字列に戻し、`@channel` / `@here`・コード・plain の中は変換しない。取得失敗時は期限切れのプロフィールを残さず空に戻す
  - MFM 関数（`$[name.args ...]`）: アニメーション（`tada`・`jelly`・`twitch`・`shake`・`spin`・`jump`・`bounce`・`rainbow`・`sparkle`）を NSH の `Animated` / `createMotion` のネイティブキーフレームで描画する。変形・拡大・色・背景・枠線・フォント・ぼかし（ホバー/フォーカスで解除）・`x2`〜`x4` の累積上限8倍・`scale` / `position` / `rotate` / `flip` は Web と同じ引数検証・範囲に丸める。`prefers-reduced-motion` 相当（`reduceMotion()`）ではアニメーションを止め、未知の関数は原文を表示する
  - `$[clickable.ev=...]` は Web と同じく押せるボタン（`role="button"`、キーボード操作可）として表示し、押すと `host.post("mfm.click", { event })` を送る。NSH Web では `host.js` が `#app` から `mfm-click` DOM イベント（`detail` に ev、bubbles）を発行する。ノートのプレビューでは Web と同じくボタンにせずイベントも出さない
  - 画像対応クライアント向けに Kitchen ショートコード・ルビの読み・ブロック数式・アカウント情報・関数の効果・見出し・コードブロックの言語・中央寄せ・Unix 秒を保持する共有パーサー入口を追加した。TUI は画像を描画せず、従来どおり Kitchen を2つの元絵文字、ルビを親文字と読みのテキストで表示する
- 端末の表示言語に合わせた英語・日本語の翻訳（`nsh/i18n`）と設定画面での言語切り替え
- ユーザー別のオフラインキャッシュ（チャンネル・ユーザー・参加情報・通知・既読状態・ピン・テーマトピック・開いたチャンネルの直近メッセージ・下書き）。起動時はキャッシュを先に表示し、通信できなければオフラインのまま閲覧できる
- App 管理（設定の「App 管理」。管理者向けの「App の承認と管理」と共通の画面）
  - 一覧と作成: `GET /api/apps` の App を「承認待ち（管理者のみ）」「自分の App」「インストール済みの App」「そのほかの App」に分け、`POST /api/apps` に名前・説明と Web と同じ初期 Manifest（`messages:read` / `messages:write` / `dm:write` / `ui:write`、`message.created` / `app.mentioned`、WebSocket、DM 有効）を送って新しい App を作成する。作成後はそのまま詳細を開く
  - 設定編集: `GET /api/apps/{id}` の詳細を概要・編集・認証情報・配信・コラボレーター・Webhook・履歴のタブで表示する。編集タブでは名前・Bot ユーザー名・説明・アイコン URL と Manifest（Scope、リダイレクト URL、外部アカウント接続、イベント購読、WebSocket/HTTP とリクエスト URL、Bot 投稿イベントの受信、通知専用、DM、コマンド・グローバルショートカット・メッセージショートカット・リンク展開ドメイン・関数、コマンドの利用範囲）を編集して `PATCH /api/apps/{id}` に保存する。イベント一覧は `GET /api/apps/events` から取得して検索でき、イベントや DM・関数・メッセージショートカット・外部アカウント接続・workspace コマンドが必要とする Scope は自動で追加し、外せないようロックする。標準 App は編集不可とし、`expected_updated_at` による 409 競合時は編集を保持して再読み込みを促す
  - 承認・無効化・削除: Bot が参加していないチャンネルで動作する設定（`messages:read.addressed`・workspace コマンド・`messages:write.unjoined`）の警告を確認し、`submit` で承認申請、`install` に `{revision}` を付けて承認・インストール、確認付きの `disable`、標準 App 以外の確認付き `delete` に対応する。409 のリビジョン競合時は最新の詳細を読み込み直す
  - 認証情報: インストール済みで通知専用でない App の Bot トークンを `POST /api/apps/{id}/actions/token` で発行して一度だけ表示・コピーできる。HTTP 配信の App は `actions/connection` で署名 Secret を表示し、確認付きの `actions/rotate-signing-secret` で作り直せる。`GET /api/apps/{id}/records/credentials` の発行済み認証情報を有効・期限切れ・更新可能・失効済みで表示し、有効なものを `DELETE /api/apps/{id}/credentials/{credential}` で失効させる
  - 配信履歴: `GET /api/apps/{id}/deliveries` の直近 100 件を配信済み・配信待ち・試行回数・失敗理由付きで表示し、未配信のものを `POST /api/apps/{id}/deliveries/{delivery}/retry` で再送する
  - コラボレーター: 標準 App 以外の管理タブで、`GET /api/apps/{id}/collaborators` の追加メンバーを追加者・追加日時付きで表示し、`PUT /api/apps/{id}/collaborators/{user}` でメンバーを検索して追加（最大20人、Bot・停止済みアカウント・開発者・追加済みのメンバーを除き、ユーザー名の完全一致を優先して8人まで表示）、`DELETE /api/apps/{id}/collaborators/{user}` で確認付きに外せる。開発者・管理者は他者を外せ、コラボレーター自身は自分だけを「抜ける」で外れて App 一覧に戻る。開発者と管理者だけに追加欄を表示する
  - 変更履歴・監査ログ: 履歴タブで `GET /api/apps/{id}/records/versions` の各リビジョンを前のリビジョンから変わった Manifest の項目付きで新しい順に表示し、現在インストール済みのリビジョンに「承認済み」を付ける。`GET /api/apps/{id}/records/audit` の管理操作を操作者・対象ユーザー・日時の表示名付きで一覧する。`records/audit?category=posts` の Bot 未参加チャンネルへの投稿記録は別セクションにし、空なら表示せず、100件ずつ `before_at` / `before_id` の keyset でさらに読み込める（失敗時は再試行）
  - Incoming Webhook: 通知専用 App の管理タブで `GET /api/apps/{id}/webhooks` の Webhook をチャンネル名付きで表示し、管理できないチャンネルの Webhook は件数だけを表示する。`POST /api/channels/{channel}/webhooks` でこの App として投稿する Webhook を作成し（管理できる非 DM・非アーカイブ・未削除のチャンネルだけを候補にし、標準 App では作成・変更を無効化）、URL は初期状態で隠して表示/非表示を切り替え、`Clipboard` でコピーできる。確認付きの `POST .../rotate-secret` で URL を再発行し、確認付きの `DELETE /api/channels/{channel}/webhooks/{id}` で削除して詳細を再取得する。削除で App が無効化された場合も作成欄の状態へ反映し、`POST .../app` でインストール済みの通知専用 App から投稿 App を選び直せる
  - 承認済み URL の検証と自分の同意の取り消し: 概要の承認欄で `POST /api/apps/{id}/actions/verify-endpoint` を呼び、承認済みの HTTP URL・最終検証日時・編集中 URL が承認済みと異なる場合の再承認後の検証案内を表示する。未承認・HTTP 以外・検証失敗の状態を扱い、成功後は詳細を再取得して検証日時を更新する。`DELETE /api/apps/{id}/authorization` で自分が許可したアクセス許可を取り消し、成功・失敗を表示する
- チャンネル・DM の音声通話（mesh / SFU）
  - チャンネル／DM のヘッダーの「通話を開始」から `GET /api/channels/{id}/call/stream?session_id=...&sfu=1`（映像対応時は `&video=1`）の認証付き SSE に接続し、`room_state` の参加者・ICE サーバー・部屋の状態・定員を受け取る。自分と相手のセッション ID の辞書順で offer 側を決め、WS ではなく `POST /api/channels/{id}/call/signal` の `{session_id, target_session_id, signal}` で offer / answer / ICE candidate を交換する。参加者の参加・退出・状態更新を反映し、退出時は SSE を止めたあと `POST /api/channels/{id}/call/leave` で退出する
  - メディアは iOS / Android では非表示の `WebView` 内のメッシュ通話ページ（マイクを 1 本だけ取得し、ピアごとに `RTCPeerConnection` と再生用 audio 要素を持つ）、Web ではブラウザーの `RTCPeerConnection` を直接使う。`room_state` の ICE サーバーを新規ピアに適用し、10 秒ごとの heartbeat、ミュート状態の `POST /api/channels/{id}/call/state`、バックグラウンド復帰・切断・退出時のマイクと接続の解放、接続失敗・マイク拒否・不在・満員・アーカイブ・SFU 接続失敗などのエラー表示に対応する
  - 音声処理: 通話バーの「音声設定」からノイズ抑制（標準）・エコー除去・自動音量調整を切り替えられ、`zoo.nsh.callAudioProcessing` に保存する（既定はすべてオン）。`getUserMedia` の audio 制約に反映し、通話中に変えたときは新しい制約でマイクを取り直して各ピアの audio sender を `replaceTrack` で差し替え、旧トラックを止める。取り直しに失敗した場合は旧マイクのまま通話を続け、設定画面にエラーと再試行を表示する
  - オーディオデバイス: 通話バーの「音声設定」でマイクとスピーカー（`setSinkId` 対応環境のみ）を選べる。通話開始時と `started` 後に `enumerateDevices` で音声入力・出力を取得し、デバイス名がない環境は連番の汎用名を表示する。選択は `zoo.nsh.callAudioDevices` に保存し、次の通話開始時は保存したマイクを `deviceId: {exact}` で取得し、見つからない・制約を満たせない場合は既定マイクへフォールバックして保存値を消す。通話中にマイクを切り替えると新しいトラックを取得して各ピアの audio sender を差し替え、失敗時は旧マイクのまま理由を表示する。スピーカー切り替えは各 audio 要素に `setSinkId` を適用し、失敗時は旧出力へ戻す。スピーカー選択に非対応の環境では理由を表示する
  - 映像（WebView とブラウザー、mesh のみ）: 実行時に VP8 コーデックと `CompressionStream` / `DecompressionStream` の `deflate-raw` 往復を検査し、使える場合だけ SSE に `video=1` を付けて参加する。双方が `video_capable` のとき、offer 側は camera・screen の 2 本の `sendrecv` video transceiver を VP8+rts に限定して追加し、SDP を `deflate-raw` + base64 の `z` と `mids` に縮めて `offer` / `answer` を交換する（6500 バイトのシグナル上限を超える・圧縮できない場合は音声だけの offer へフォールバックし、受け側が扱えないときは `video_declined` を返して offer 側が音声だけで作り直す）。カメラと画面共有は `replaceTrack` だけでオン・オフする。画面共有は `getDisplayMedia` がある環境（デスクトップの WebView やパソコンのブラウザーなど）で通話バーのボタンから開始し、自分の画面プレビューを映像パネルに表示する。`POST /call/state` の `is_video_on` / `is_screen_sharing` を更新する。受信したカメラと相手の画面共有は WebView 内の映像タイル（Web は `document.body` に追加する固定の映像ステージ）に描画し、タイルが映っている間だけ呼び出し画面に 220×150（幅 720 以上は 320×200）の映像パネルとして表示する（Web は映像ステージを直接表示する）。カメラ・画面共有のオン・オフは通話バーのボタンから行い、拒否・端末なし・失敗を表示する。カメラが映っているときは端末のビデオ入力が 2 つ以上（または向きを報告するカメラ）なら「カメラを切り替える」を表示し、`facingMode: {exact: ...}` で前面・背面の取得を試して成功したら旧トラックを止めて全ピアを差し替え、失敗したら旧カメラのまま理由を表示する
  - 映像設定: 通話バーの「映像設定」から、映像の送信を自動（camera 400 kbps / 15fps 等倍、screen 1.5 Mbps / 15fps）、通信量を節約（camera 200 kbps / 12fps 2倍縮小、screen 800 kbps / 5fps 1.5倍縮小）、音声優先（camera 100 kbps / 8fps 4倍縮小、screen 400 kbps / 2fps 1.5倍縮小）から選び、各ピアの video sender に `setParameters` で `maxBitrate` / `maxFramerate` / `scaleResolutionDownBy` を適用する。「相手の映像を一時停止」をオンにすると、受信中のカメラ・画面共有タイルを隠してローカルのプレビューだけを残し、各映像ピアへ `{type:"video_pause", seq, camera:true, screen:true}` を送る。受け取った側はスロットごとに sender の `active` を切り替え、再開時は `active=true` に戻す
  - `GET /api/shapes/call_invites` を共有 Shape として購読し、自分への `pending` 招待は着信 Sheet（応答／拒否）、自分が呼んだ招待は通話バーの「呼び出し中」表示と取り消しで扱う。応答は `POST /api/call-invites/{id}/accept` のあと通話に参加し、拒否は `/decline`、取り消しは `/cancel` を呼ぶ。チャンネル通話では通話バーの「メンバーを招待」からチャンネルの人間メンバーを選び、`POST /api/channels/{id}/call/invites` で呼び出す（部屋の `max_participants`（mesh 6 人・SFU 50 人）から在室・呼び出し中を引いた枠まで）。DM は最初の入室でサーバーが相手を自動で呼ぶ。招待の期限切れはローカルでも非表示にする
  - 通話音は、Web 版と同じ音符・波形・エンベロープを 16 kHz モノラルの WAV に合成し、NSH の `Sound` API で再生する（入室・退出・ミュート・解除、着信音 1.2 秒間隔、呼び出し音 2.9 秒間隔）。設定の「通話」から効果音のオン・オフを切り替えられ、`zoo.nsh.callSounds` に保存する。着信が消えたとき・応答/拒否したとき・通話が終わったとき・ログアウトしたときは再生中のループを止める
  - 回線状況に応じた映像調整: 接続中の各ピアの `getStats` を 2 秒ごとに読み、パケット損失・RTT・帯域制限・CPU 制限から `LinkQuality`（Web 版と同じ閾値・ヒステリシス）で送信段階を high / medium / low / paused に下げ、深刻な回線では音声保護（audio）としてその相手へのカメラ・画面共有を止め、Opus の上限を 16 kbps にする。3 人以上の映像ピアでは medium、CPU 制限を検知するとさらに一段下げ、手動の映像設定（自動・通信量節約・音声優先）と組み合わせる。段階が high より下がったときは通話バーに理由を表示し、回復すると戻す。WebView とブラウザーの両方で動作する
  - 受信側からの自動一時停止: 受信した `inbound-rtp` の損失率（10% 以上）やカメラのフレーム落ち率（30% 以上）が 2 回続くと、そのピアへ `video_pause` でカメラだけ止めるよう依頼してタイルを隠す。損失が 3% 未満の良好な状態が続くと再開し、再開後すぐに失敗した場合は待ち時間を倍にする。画面共有は自動では止めず、手動の「相手の映像を一時停止」は全ピアのカメラ・画面共有を止める
  - AI ノイズ除去: 音声設定からオフ・軽量（RNNoise）・高品質（DeepFilterNet3）を選び、`zoo.nsh.callAudioProcessing` の `denoise` に保存する（既定は軽量）。Web Audio の `AudioWorklet` でマイクを処理し、48 kHz で動かない・worklet や wasm を読めない環境では元のマイクのまま通話を続ける。WebView ではアプリが同梱アセット（`vendor/denoise/` の RNNoise worklet / wasm）と API オリジンの `/denoise/dfn/` から取得した DeepFilterNet3 の配信物を検証・1 本の worklet にまとめてページへ渡し、Blob URL で読み込む。ブラウザーでは同じ処理を TypeScript の `denoiseMicrophone` で行う。DeepFilterNet3 は準備中（約 5 秒の上限）は軽量で送話して「準備しています」、準備完了で切り替え、読み込み失敗は「軽量で代用」、過負荷（CPU が追いつかない）は軽量へ切り替え、それも使えないときは処理なしで送る。状態は音声設定に表示する
  - SFU の大人数通話（Cloudflare Realtime、音声のみ）: SSE に常に `sfu=1` を付けて接続する（`video=1` は WebView / ブラウザーの映像検査が通ったときだけ付け、SFU の部屋では映像を使わない）。`room_state` または `mode_changed` が `mode: "sfu"` のとき、`POST /api/channels/{id}/call/sfu/join` に `{session_id, cloudflare_only: true}` を送って Cloudflare セッションを取得し、`/api/channels/{id}/call/sfu/cf/{publish,pull,answer}` でマイク 1 本の送信とリモート音声トラックの購読・再交渉を行う。通話エンジン（WebView 通話ページと `BrowserMeshMediaEngine`）は `CloudflareSfuAdapter` を使い、Opus DTX、トラック一覧の `sfu_tracks`（version の単調増加を確認）による購読追加・解除、`sfu_reassign` の無視（Cloudflare 固定のため）、音声要素の再生とスピーカー切替、ミュート、マイク切替時の `replaceTrack`、SFU 開始前の mesh ピア・カメラ・画面共有の解放、失敗時の理由表示に対応する。通話バーには SFU の接続中／接続済みと大人数通話では映像を使えない旨を表示し、招待枠は `max_participants` を使う。LiveKit アダプターは持たず `cloudflare_only: true` 固定で参加する（backend の SFU は Cloudflare の設定が必須で、WebView から LAN の LiveKit には届かないため。LiveKit の利用者とも sfu-bridge 経由で同じ部屋に入れる）。モック backend でブラウザー（Firefox）の接続と Android WebView の publish までは確認し、実際の Cloudflare Realtime への接続は未検証（[docs/nsh-verification.md](../docs/nsh-verification.md)）
- SIP 電話（設定の「電話（SIP）」と管理者向けの「共有 SIP 回線の管理」）
  - 回線管理: `GET /api/sip/lines` の個人回線・共有回線と、`POST /api/sip/lines` / `POST /api/sip/lines/{id}` の登録・更新、確認付きの `DELETE /api/sip/lines/{id}` に対応する。回線名・外線番号・SIP ドメイン・ユーザー名・パスワード・電話機（名前と内線番号）をバックエンドと同じ規則で検証し、新規登録ではパスワードを必須、編集では空欄なら既存のパスワードを保持する。パスワードは一覧にも更新画面にも返さず、アプリのキャッシュにも保存しない。共有回線は管理者だけが作成・編集・削除でき、利用メンバー（最大100人、既存のユーザー一覧から選択）と電話機（最大100台）を管理する。保存後に拠点ゲートウェイの SIP アカウント `home-<回線 ID>` と電話機の `phone-<電話機 ID>` を表示し、サーバー側で処理する接続のために利用者が電話機へ設定する
  - 接続と制御基盤: `POST /api/sip/lines/{id}/connect` でサーバー側の SIP 登録を開始し、`POST /api/phone/sessions/{id}/stream` の認証付き SSE（`registered` / `incoming` / `accepted` / `ended` / `disconnected`）をインクリメンタルに解析する。15 秒以内に登録が確認できなければ切断し、発信・応答の前に `POST /api/sip/lines/{id}/authorize` で回線の更新版を確かめ、変わっていれば切断する。`POST /api/phone/sessions/{id}/command` で `disconnect`・`decline`・`hangup`・`dtmf` を送り、着信の拒否や終了、DTMF 送信、状態機械（未接続・接続中・待ち受け中・呼び出し中・着信中・通話中）を扱う。ログアウト・アカウント切替・回線の編集/削除・連絡先から消えた共有回線では切断し、遅れて返った接続結果を破棄する。音声メディアは `nsh.json` の `capabilities.webview.media: ["microphone"]` と `WebView` の secure context ページ（`https://localhost/`）で `getUserMedia` と `RTCPeerConnection` を動かし、`createWebRtcSipDriver` が `offer` / `answer` / ICE candidate を `/api/phone/sessions/{id}/command` と SSE の `signal` で交換する。`accepted` とメディア接続の両方で通話中にし、ミュート・DTMF・ハングアップ・切断・15 秒のシグナリングタイムアウトに対応する。Web ではブラウザーの WebRTC を直接使う。マイクや WebView が使えない環境では回線管理・登録・着信表示・拒否/終了・DTMF のみ提供し、発信・応答を無効にして理由を表示する。実機・エミュレーターでの音声通話は未検証
- 管理者向け設定（設定の「管理者向け」。`/api/users/me` の `is_admin` が true のときだけ表示）
  - メンバー権限: `GET /api/users/admins` で管理者と保護対象を取得し、Bot を除くメンバーを検索・一覧表示する。管理者バッジ、管理者の付与・剥奪（確認ダイアログ付き）、固定管理者と最後の1人の無効化、`PATCH /api/users/{id}/admin`、409（最後の管理者）・その他の失敗の表示、自分自身を変更したときの `/api/users/me` 再取得に対応する
  - 既定チャンネル: `GET/PATCH /api/workspace/default-channels`。公開チャンネルを最大100件まで選択して保存する。400 `default_channel_unavailable` のときは一覧を再取得し、残っているチャンネルの選択を復元して保存し直せる
  - テーマトピック: `GET/PATCH /api/workspace/theme-topics`。追加・削除・編集と保存に対応し、プレフィックス（1〜80文字・チャンネル名に使える文字・重複不可）と表示名（trim 後1〜80文字・制御文字不可）、最大100件を Web と同じ規則で検証する
  - LTL ルール: `GET/PUT /api/home/settings`。管理者だけが入力・保存でき、200文字以内とサーバーの正規表現検証を扱う。400 は不正なルール、403 は権限不足として表示し、再読み込み・キャンセルで元に戻せる
  - App 投稿設定: `GET/PATCH /api/workspace/app-settings` の `unjoined_posts_enabled` をスイッチで切り替え、結果を反映する
  - App の承認・管理: 上記の「App 管理」を管理者向けからも開ける。承認待ちの一覧・詳細確認・承認申請・承認・無効化・削除は共通の画面で、App 投稿設定からも管理画面へ移動できる
  - Slack 取り込み: `GET /api/admin/slack-imports` の一覧・履歴を表示し、実行中のジョブがある間は2秒ごとに更新する。`Picker.pickFiles` で選んだ ZIP を `POST /api/admin/slack-imports` で作成した presigned URL へ PUT し、`uploaded` で解析を依頼する。解析結果のチャンネルごとに「新しいチャンネル」「既存のチャンネル」「取り込まない」と取り込み後のアーカイブを指定でき、一括作成・一括スキップ・一括アーカイブ、開始、メッセージ・添付の進捗、完了後の添付ファイル取得（`fetch-files`）、ZIP の削除（確認付き）、失敗ジョブの履歴への移動、403 やサーバーのエラー表示に対応する。取り込み済み・削除済み・非公開チャンネルの扱いは Web と同じ規則に従う
  - 統合の状態: `GET /api/integrations/status` を取得し、サービスごとの有効・設定済み・ワーカーモード（組み込み/専用プロセス/停止）・期限が来た処理（上限超過・取得不可を含む）を表示し、失敗時は再試行できる
  - 共有 SIP 回線: 上記の SIP 電話の共有回線管理画面を管理者向けから開き、共有回線・利用メンバー・電話機を管理できる
- Web の PWA とオフラインシェル（`nsh.json` の `icon` と `web.host`）
  - `icon.svg` から favicon（32）、apple-touch-icon（180）、manifest 用の 192/512 アイコンを生成し、`manifest.webmanifest` を `display: standalone`・相対 `start_url` / `scope`・192/512 アイコン付きで出力する。サイトはサブディレクトリ配下でも動く
  - `host.js` はパッケージ済みの `host.<digest>.js` のときだけ同じファイルを module Service Worker として登録する（開発サーバーとテストでは登録しない）。`createHost(player)` は Web Push の購読操作と `mfm.click` を受け持ち、それ以外の host 呼び出しはエラーを返す
  - Service Worker は同一オリジンの静的 app shell だけを Cache Storage（`zoo-nsh-shell-<site>-<host digest>`）に保存する。初回インストールで `index.html`、manifest、アイコン、ページ CSS/JS、NSH ランタイム WASM、アプリ JS、facades、ブラウザーランタイム、Emoji Kitchen・数式・構文・WOFF のデータと side module を precache する
  - ページ遷移は network-first で、取得した HTML が変わっていれば新しい index と差分資産をキャッシュに反映し、ほかのタブが開いていなければ使わなくなった旧資産を消す。オフライン時はキャッシュ済み `index.html` を返す。静的資産は cache-first（初回取得時にキャッシュ）、`manifest.webmanifest` は network-first（オフライン時はキャッシュ）
  - `/api/`・`/auth/`・`/android/` と同一オリジンの API 応答、別オリジンのリクエストはキャッシュしない。オフライン時のチャンネル・メッセージ・下書き・送信待ちは従来どおりユーザー別の NSH `Storage` キャッシュ（`zoo.nsh.cache.v1`）から復元し、暗号化チャンネルの平文はキャッシュしない
  - Service Worker のモジュール登録は Chrome / Edge 91+、Safari 15+、Firefox 147+ で使える。それより古い Firefox（108〜146）では登録が失敗するが、アプリ本体は動作する（オフラインシェルのみ無効）
- 幅 720 未満は 1 ペイン（チャンネル一覧 → 会話 → スレッド）、720 以上は一覧・会話・スレッドの分割表示
- 未読位置の更新（`POST /api/channels/{id}/read-state`）

既存クライアント（Web / Android / iOS / TUI）と NSH の機能パリティは [docs/nsh-parity.md](../docs/nsh-parity.md) にまとめています。

## まだできないこと

- E2EE の残り: パスキー（解錠と鍵スロットの追加）
- 他のユーザーの検証の QR コードのライブカメラ読み取りは iOS / Android の WebView と Web の `host.js` で対応したが、実機・ブラウザーでの実際のカメラ権限・読み取りは未検証。写真ピッカーも引き続き使える
- 本番でブラウザーの認可コードログイン（と E2EE の再認証）を使うには、AuthZ の public client に認可コードグラント（PKCE S256）、`refresh_token`、対象 API の resource を許可し、リダイレクト URI（既定は `works.zli.zoo.nsh://oauth/reauth`、Web は同じオリジンの `/auth/reauth-callback.html`）を登録する。ログインと再認証は同じ設定「ログインと再認証のリダイレクト URI」を使う。E2EE の再認証では `OIDC_REAUTH_AUDIENCES` にクライアント ID も含める。既定のクライアント ID は TUI の public client なので、ブラウザーログインに対応していない環境では「確認コードでログイン」を使うか、詳細設定で NSH 用のクライアント ID を指定する。別のリダイレクト URI を使う場合は詳細設定で変更できる
- 失効とリセットはリカバリーキーで SSSS を開いて行う（パスキー未対応のため）。鍵スロットの一覧・削除・リカバリーキーの作り直しはできるが、パスキーのスロットは追加できない。AuthZ のセッション・トークンの失効はアプリからは行えず、画面に表示する手順に従って AuthZ の画面で利用者が行う
- 暗号化添付のアプリ外への保存・共有（NSH の `openUrl` は `blob:` / `data:` を開けず、ファイルシステムも既定で許可されないため、当面はアプリ内ビューアーのみ）
- PDF のアプリ内プレビューは NSH の `WebView` に PDF を埋め込むため、表示できるかはホストの WebView の PDF 対応に依存する。Android の標準 WebView は PDF を描画しないため、Android では表示できない見込みで、実機検証と代替表示は未対応（平文の PDF は Sheet の「添付を開く」で外部に開ける）
- 動画・音声の対応コーデックはプラットフォームのプレイヤーに依存する。暗号化された動画・音声は復号した全体をメモリに載せて `blob:` URL で再生するため、大きなファイルはメモリを多く使う
- SFU の大人数通話は Cloudflare Realtime のみ対応し、`/api/channels/{id}/call/sfu/*` と SSE の `sfu_tracks` / `sfu_reassign`、通話コントローラ、WebView 通話ページ、ブラウザーエンジン、UI まで配線済み（音声のみ）。LiveKit アダプターは持たず `cloudflare_only: true` 固定で参加する（SFU を有効にする backend は Cloudflare の設定が必須で、WebView から LAN の LiveKit には届かないため。LiveKit の利用者とも sfu-bridge 経由で同じ部屋に入れる）。実際の Cloudflare Realtime への接続と実機・ブラウザーでの SFU 音声通話の完全な接続は未検証（モック backend でのブラウザー検証と Android WebView の publish までは確認済み、[docs/nsh-verification.md](../docs/nsh-verification.md)）。SIP は既存の Web / Android も音声のみで、映像には対応しない（既存クライアントとの差分なし）。NSH は WebView（iOS / Android）とブラウザー（Web）の両方で mesh 通話のカメラ・画面共有の送受信、受信したカメラと画面共有の描画、カメラの前面・背面切替、手動の画質選択と受信一時停止、回線状況に応じた自動画質調整と自動受信一時停止、AI ノイズ除去（RNNoise / DeepFilterNet3）、ノイズ抑制・エコー除去・自動音量調整、マイク・スピーカーの選択に対応したが、実機・ブラウザーでの映像通話・音声処理検証は未実施。音声 SIP 通話とチャンネル/DM の音声 mesh / SFU 通話は WebView の WebRTC メディアエンジン（Web はブラウザーの WebRTC）で対応する。通話の効果音は `Sound` で再生する
- Android のネイティブ Push（FCM）。NSH の `Push` は Android では push サービス SDK の provider binding が必要で、`nsh-firebase-native` は crates.io に公開されておらず、Firebase プロジェクトの設定（`google-services.json` など）も未整備。iOS の APNs は対応済み
- APNs / Web Push の E2EE 通知の本文復号（iOS は Notification Service Extension がなく、Web の Service Worker は NSH Storage の鍵を読めないため、サーバーの汎用文面を表示する）
- シークレットストア（Keychain / Keystore など）の実機検証。`nsh-secure-storage` を組み込んだが、実機での保存・移行・ロック中の挙動は未検証。headless Linux では利用不可のため NSH Storage にフォールバックする
- macOS / Windows / iOS 向けのリリースと自動更新（Linux / Android / Web / TUI を先に対応）

## 構成

```text
nsh/
  App.tsx         エントリー（Window と App の mount）
  AppView.tsx     画面シェル（読み込み・ルーティング・レイアウト。各画面は下のディレクトリへ分割）
  app/
    Shell.tsx       ログイン後・前のシェルとルーティング
    LoginScreen.tsx ログイン画面
    Notices.tsx / MediaHosts.tsx 通知・確認・メディアのホスト
    prelude.ts      画面共通の読み込み・テーマ定義
  admin/AdminPanels.tsx 管理者向け設定（メンバー・既定チャンネル・テーマトピック・LTL・Slack・統合など）
  apps/           App 管理（一覧・詳細・編集・認証情報・配信・コラボレーター・Webhook・履歴・Slack）
  attachments/    AttachmentViews.tsx 添付の表示・再生・プレビュー
  calls/          CallBar.tsx 通話バーと音声・映像設定、IncomingCallPrompt.tsx 着信
  chat/           ChannelSidebar / ChannelRow / ChannelBrowserSheet / CreateSheet / Conversation / Composer
  e2ee/           SasVerificationSheet.tsx 他のユーザーの検証 UI
  emojis/         EmojiPickerSheet.tsx 検索付きの絵文字・リアクション・Kitchen シート
  home/           HomePane / HomeParts（タイムライン・投稿・詳細・プロフィール・検索）
  links/          Links.tsx チャンネル・メッセージリンクのカード
  messages/       MessageRow / Reactions
  mfm/            MfmContent.tsx MFM の描画
  notes/          ChannelNotesSheet.tsx チャンネルノート・Zeee 取り込み
  notifications/  NotificationsPane / notificationLogic
  search/         SearchPane.tsx メッセージ検索
  settings/       SettingsSheet / EncryptionSettingsPanel / EmojiSettingsPanel / NotificationKeywordsPanel / UpdaterSettings
  sip/            SipPanel.tsx SIP 回線の管理・接続・着信・DTMF と設定画面
  ui/
    controls.tsx     UiButton / TextField / CheckboxField / UiSwitch / SwitchRow / SegmentedTabs / SheetHeader と共通のヘッダー・Sheet クラス
    confirm.tsx      確認ダイアログ（OS の AlertDialog、端末ではアプリ内 Sheet にフォールバック）
  host.js         Web のホスト（Web Push の購読操作、`mfm.click` の橋渡し、カメラ QR の取得・フレーム送信）と module Service Worker（app shell の precache・更新・オフライン復帰・Web Push の表示/クリック）
  icon.svg        Web / 各プラットフォームのアプリアイコン（Zoo ロゴ）
  src/
    auth.ts       OIDC discovery、認可コード + PKCE の要求・トークン交換・ID トークン検証、デバイスコード認証、トークン更新、保存形式
    browserAuth.ts ログインと再認証で共有するシステムブラウザー認証（リダイレクト URI、カスタムスキーム / Web callback、キャンセル、10 分の期限）
    electric.ts   Shape プロキシの購読通信ループ（live / offset / cursor・409 再取得・認証更新・可視性・バッチ）
    electricProtocol.ts Shape の行プロトコル処理（境界・部分マージ・changes_only・seed / must-refetch・move-in / move-out）
    homeLive.ts   Home の WebSocket 接続・最初のフレーム認証・refresh の合流・再試行/再接続
    homeTimeline.ts Home タイムラインの新着件数と、履歴を残す先頭ウィンドウのマージ
    channelLinks.ts チャンネル・メッセージリンクの型・JSON 解析・プレビュー変換
    capabilities.ts プラットフォーム判定と機能フラグ（Web / 端末 / WebView・ブラウザー認証・システムダイアログ・入力挿入の対応）
    updater.ts    自動更新の状態管理（OTA パッケージ優先、shell 更新、設定保存、自動確認、適用）
    channelList.ts チャンネル一覧の純粋ロジック（セクション・テーマトピックのフォルダ・探索候補・並び替え・メンバー数）
    blurhash.ts   BlurHash の PNG プレースホルダー変換とセッション内キャッシュ
    notes.ts      ノートの入力検証（Rust の空白・文字数・NUL）と一覧カーソル
    rpc.ts        KeywordService の Connect バイナリ（protobuf）の最小エンコーダー/デコーダー
    e2ee.ts       E2EE マネージャー（端末登録、鍵補充、to-device、Megolm 送受信、鍵バックアップ、暗号化添付、再認証付き保存、端末管理、失効の手順、SAS/QR 検証の送受信、NSH Storage への永続化）
    sasEmoji.ts   Matrix の SAS の絵文字表（64 個）
    reauth.ts     E2EE の直前の再認証（共有ブラウザー認証経路に `max_age=0` を足し、ID トークン取得）
    revocation.ts 端末の失効の手順（鍵の差し替え、署名、鍵バックアップの移行、読み直しの確認、再開）
    attachments.ts 添付の種類・名前・MIME の判定と表示規則（暗号化添付の受信検証とメモリキャッシュのキーを含む）
    session.ts    公開エントリー（`session/contract` と `session/createSession` の再エクスポート）
    session/
      contract.ts Session インターフェース・公開型・定数
      createSession.ts シグナルと機能別モジュールを組み立てるセッションの入口
      state.ts      可変セッション状態（タイマー・AbortController・キャッシュ用の可変値）
      linkRuntime.ts / networkRuntime.ts / cacheRuntime.ts / notificationsRuntime.ts / shapeRuntime.ts / channelsRuntime.ts / e2eeRuntime.ts / authFlowRuntime.ts / nativePushRuntime.ts / callSoundRuntime.ts / messagesAndAttachments.ts / emojiRuntime.ts / previewRuntime.ts / loginAndPrefs.ts / identityRuntime.ts / apiHelpers.ts
      authMethods.ts / attachmentMethods.ts / messageMethods.ts / apubNotificationMethods.ts / apubApiMethods.ts / channelMethods.ts / deviceNotificationMethods.ts / pinMethods.ts と adminApi.ts / appsApi.ts / homeApi.ts / notesApi.ts / translationApi.ts / e2eeApi.ts / callMethods.ts / sipApiMethods.ts
    deviceNotifications.ts 端末通知を出すかの判定（許可・初回同期・DND・表示中チャンネル・通知レベル・アプリ内限定）とタイトル・本文・宛先入り通知 ID の組み立て
    webPush.ts   Web Push の購読・公開鍵・クリック URL/通知タグの検証
    secureStore.ts OS シークレットストア（`nsh-secure-storage`）の利用、旧 NSH Storage エントリの移行、利用不可時のフォールバック
    nativePush.ts APNs 登録・失効・トークン/アカウント切替・テスト通知・通知解析と `NativePushController`
    rtcMedia.ts  WebView 内の音声 WebRTC ページ、WebView/ブラウザーのメディアエンジン、シグナル検証
    mediaPages/
      rtcPage.ts    SIP/音声通話用 WebView ページの HTML/JS
      meshCallPage.ts mesh / SFU 通話用 WebView ページの HTML/JS
    adaptiveMedia.ts 回線統計からの送信段階・音声保護（LinkQuality）、受信健康状態による自動一時停止（ReceiveHealth）、映像エンコーディング計画
    denoise.ts    AI ノイズ除去（RNNoise / DeepFilterNet3）の Web Audio パイプライン、配信物の検証・取得、WebView 用アセットの変換
    sfu.ts         SFU 大人数通話（Cloudflare Realtime アダプター、SFU 応答・トラックイベント検証、Opus DTX）
    meshMedia.ts WebView の複数ピア mesh 通話エンジンと Cloudflare SFU メディアエンジン、映像ネゴシエーション、カメラ・画面共有、映像送信品質・適応制御
    meshBrowserEngine.ts ブラウザーの mesh / SFU メディアエンジン（`BrowserMeshMediaEngine`）
    call.ts      通話参加者・招待・状態の正規化と、招待の期限、CallController（SSE 参加・mesh シグナリング・Cloudflare SFU 参加・heartbeat・ミュート・退出）
    callSounds.ts 通話効果音の WAV 合成と、入退室効果音・設定値の判定
    qrScanner.ts WebView 内の QR ライブカメラページとフレームの検証（Web の host カメラフレームのデコードを含む）
    admin.ts / apps.ts / sip.ts / types.ts 管理者向け API の正規化、App 管理の正規化・判定、SIP の状態機械、Shape 行の正規化・DM 名・時刻表示
  vendor/denoise/
    rnnoiseWorklet.js / rnnoise.wasm / rnnoise_simd.wasm  RNNoise の worklet と wasm（`@sapphi-red/web-noise-suppressor` 0.4.2・MIT / RNNoise wasm は Apache-2.0、LICENSE-web-noise-suppressor を同梱）
  locales/        en.yml / ja.yml（キーとプレースホルダーの一致を src/locales.test.ts で確認）
  ext/zoo-native/ Rust nshm（client-types の MFM パーサーと zoo-crypto の E2EE ストアを TSX に公開。src/e2ee.rs は e2ee/{sas,megolm,revocation,tests}.rs に分割）
  test/           ドメイン別のヘッドレス UI テスト（activitypub / admin / apps / apps-extra / calls-sip-push / channels-ui / chat / content / custom-emoji / e2ee-* / home / home-media-profile / login / mfm-links / notifications / offline-pending / web-push / zeee-notes）と共通 fixture / helper（harness.ts / encryptedAttachments.ts / HomeLiveFixture.tsx）
  HomeLiveUi.test.tsx Home のライブ更新のヘッドレス UI テスト
  src/homeLive.test.ts / src/homeTimeline.test.ts 接続とマージの単体テスト
  src/channelList.test.ts チャンネル一覧のセクション・フォルダ・探索候補・並び替え・スレッド応答の単体テスト
  src/electric.test.ts 409 / 再取得・ライブ更新・可視性・部分マージ・changes_only・認証更新・失敗時処理の Electric テスト
  src/meshMedia.test.ts / src/meshMedia.browser.test.ts / src/rtcMedia.test.ts メディアページと WebView / ブラウザーエンジンのテスト
```

画面ごとに別の Shape を作らず、`createSession()` が 1 つのセッション状態として購読と書き込みを管理します。UI は既存の React / Compose / SwiftUI の見た目を写さず、NSH のネイティブな部品とテーマトークンで組んでいます。MFM は `ext/zoo-native` として Rust の共有パーサーを nshm で読み込み、TSX で NSH の `Text`（装飾・ルビ・絵文字）・`View` / `Animated`（関数の変形・アニメーション）・`TextView`（数式・コードブロック）・`Avatar`（アカウント画像）として描画します。関数の引数検証は [src/mfmEffects.ts](src/mfmEffects.ts) にまとめ、アカウント画像の一覧はセッションの共有経路で60秒キャッシュします。E2EE の鍵・暗号処理は TSX に書かず、`ext/zoo-native` の `E2eeStore` が `crates/zoo-crypto` を呼び出します。状態と保存鍵（`zoo.nsh.e2ee.<baseUrl のハッシュ>.<userId>.state` / `.key`）と認証トークンは `SecretStore` 経由で保存し、実機では OS のシークレットストア、利用できない環境では NSH Storage にフォールバックします。

## テスト

```sh
cd nsh
nsh check
nsh test

# Rust 側の QR 読み取り・QR 検証の単体テスト
cd ext/zoo-native
cargo test
```

リポジトリのルートで、NSH のターミナルバックエンド（`--target tui`）でのスモークテスト 24 件も実行できます。

```sh
nix develop -c make nsh-tui-test
```

`test/` のドメイン別テストと `HomeLiveUi.test.tsx` は実際のアプリ（または HomePane のフィクスチャー）をヘッドレスで開き、スタブした backend に対して次を確認します。`src/homeLive.test.ts` と `src/homeTimeline.test.ts` は接続クライアントとタイムラインのマージを単体テストします。

- 開発用サーバーでのログインとチャンネル・メッセージ表示
- OIDC 認可コードログイン: システムブラウザーで開く認可 URL（`response_type=code`、PKCE S256、`state`・`nonce`・`prompt=consent`、`max_age` なし）、カスタムリダイレクト URI の設定と保存、`state` が違うコールバックを無視すること、認可コードと PKCE verifier のトークン交換、ID トークンの `iss`・`aud`・`exp`・`nonce` 検証、アクセストークンの `Authorization` 付与、トークンと設定の保存
- OIDC 認可コードログインの失敗: ID トークンの `nonce` 不一致で接続・保存せずエラーを表示すること、待機中のキャンセルでリスナーとタイマーを閉じ、遅れて届いたコールバックを無視すること
- OIDC デバイスコードの表示（確認コードでのログイン）、確認ページを開く操作、承認待ちポーリング、トークン保存
- Electric の差分同期、楽観送信、失敗時のロールバック
- 期限切れトークンの refresh と `Authorization` の付け直し
- スレッド表示と `parent_id` 付き返信
- 編集・削除・リアクション、添付の presign/upload と送信
- MFM 描画とリンクを開く操作
- カスタム絵文字の画像表示・サーバー配信ショートコード、絵文字ピッカーの挿入
- カスタム絵文字の管理: 設定からの一覧表示、画像の未対応形式・種類不一致・2 MiB 超の拒否、名前・カテゴリ・エイリアスの検証、画像付き登録（`/api/emojis/upload` の本文と base64）、画像なしの名前・カテゴリ・エイリアス更新（`/api/emojis`）、403 の権限エラーと 500 の保存失敗の表示・入力保持、503 の削除停止と再試行・確認後の削除、削除後の一覧と絵文字ピッカーへの反映、共有管理サービスのリンクと同期
- Emoji Kitchen: 組み合わせの正規化・ショートコード変換・共有カタログの画像 URL と検索（`src/kitchen.test.ts`）、メッセージの本文ピッカーと Home の本文入力への挿入、本文表示の画像と画像取得失敗時の2絵文字フォールバック、メッセージのリアクション追加・表示・削除（送信する `emoji` とフォールバック）
- UI の共通化と操作性: 絵文字ピッカーとリアクション追加の検索・挿入、サイドバーと会話ヘッダーの高さ統一・会話ヘッダーだけにチャンネル名を出すこと・同期中表示を出さないこと、ソフトウェアキーボード表示時の入力欄の配置、ダークモードでの入力欄の背景とプレースホルダー表示・単一行入力欄の高さ 44 px、Android の戻る操作、設定のメッセージ翻訳スイッチ
- ターミナル実行: `--target tui` での開発サーバー/OIDC 確認コードログイン、チャンネル・送受信・スレッド・検索・DM・暗号化チャンネル/DM・翻訳・絵文字ピッカー（検索・カスタム絵文字）・Home・未読/通知・オフライン復元・MFM・暗号化設定/境界、およびアプリ内確認ダイアログ（`make nsh-tui-test`、24 件）
- リンクプレビューの取得と表示
- チャンネル・メッセージリンク: 共有 Rust パーサーのリンク計画と要約、短縮表示と埋め込みカード（通常・暗号化・App・添付・転送・見られない行き先・読み込み中/失敗）、カードと本文リンクからのチャンネル/メッセージ/スレッド移動（返信を含む）、開いているチャンネルでは一覧内の投稿を追加取得せず、範囲外の投稿だけを `id = $1` の subset snapshot で取得すること、リンク先の subset snapshot とタイムアウト後の回復、非表示チャンネルの共有購読による編集・削除の反映（1 チャンネル 1 本の changes_only 購読）、購読の 4xx でキャッシュを隠して止まること、チャンネルノート URL をカードにせず Summaly にも送らないこと、Home のカードからチャンネルペインへの移動
- 通知レベル（すべて・メンション・ミュート）の変更とロールバック
- キーワード通知の Connect バイナリ RPC、追加・端末通知の切替・削除・入力検証
- チャンネルノートの一覧・取得・作成・編集・削除、入力検証と一覧カーソル（`src/notes.test.ts`）、Zeee の AuthZ 連携・候補取得・検索/続きの読み込み・取り込み・同期解除・アカウント解除の警告、非公開チャンネルでの同期停止表示、並べ替えの移動・元に戻す・保存・409 競合の再読み込み
- センシティブ画像の覆い・表示・再非表示、BlurHash プレビュー（有効な値は覆いに表示し、欠損・不正な値は従来の覆いへフォールバック）
- 平文の動画・音声・PDF: 押すまで `Video` をマウントしないこと、音声の再生・一時停止、センシティブ動画の覆いと再非表示、PDF を開くまで取得しないこと、12 MiB 超の PDF を取得しないこと、`WebView` での表示と閉じる操作
- Labs のメッセージ翻訳、訳文のキャッシュと表示切り替え、下書き翻訳（訳先・日本語の文体・元に戻す、暗号化チャンネルでは非表示）
- 検索、チャンネル作成、DM 開始、ピン留め、Home 投稿と編集・削除、Home のいいね・リポスト・返信
- Home の引用投稿と投稿詳細: 引用元のプレビュー、`quote_post_id` 付きの投稿、引用カードの表示と本文末尾の引用リンク除去、引用元が利用できない場合の表示、投稿詳細のスレッド表示とタイムラインへの復帰
- Home のリンクプレビュー: 本文の外部 URL を 1 件だけプレビューし、引用元の URL と 2 件目以降の URL を取得しないこと
- Home の画像添付: 画像の選択・アップロード（base64 と content_type）、説明・センシティブ指定、下書き画像の削除、`image_ids` / `image_descriptions` / `sensitive_image_ids` 付きの投稿、投稿後の画像表示とセンシティブ画像の覆い・表示
- Home のライブ更新（接続）: WebSocket URL の組み立て、最初のフレームの認証と小文字のヘッダー名、refresh の合流、1 秒から最大 15 秒の指数バックオフ、再接続ごとの新しいトークン、失敗時の 3 秒再試行、停止時の接続終了とタイマー解除
- Home のライブ更新（マージ）: 新しい投稿の件数、リポストの entry ID、取得済み履歴の保持と行の再利用、表示中の更新・削除、重ならない先頭の据え置きと先頭での差し替え
- Home のライブ更新（UI）: スクロール中の挿入と位置の維持、新着件数ボタンと先頭への移動、先頭での即時反映と既存投稿の更新、50 件の先頭から外れた表示中の行の `/api/home/entries` での更新、バックグラウンド・オフラインでの切断と復帰時の再接続
- Home のユーザー検索・プロフィール・フォロー: Home の投稿者からプロフィールを開き、`GET /api/activitypub/accounts` の名前・自己紹介・ローカル/リモートの `@user@host`、`GET /api/home?timeline=social&author=...` の投稿と `before` での追加読み込み、戻ると元のタイムラインに戻ること、ローカルユーザーの検索とプロフィール表示（フォローボタンを出さない）、検索結果なしの表示、リモートユーザーの検索結果とプロフィールでフォロー・解除（`{actor}` の POST / DELETE、承認待ち・フォロー解除の表示、失敗時のロールバックとエラー、プロフィールの絵文字画像プロキシ、元のプロフィールを開く操作）
- 自分の公開プロフィール編集: ローカルプロフィールの編集ボタンから設定を開き、`GET /api/activitypub/profile` の読み込み、表示名 100 文字・自己紹介 1000 文字の超過エラーと保存無効化、`PUT /api/activitypub/profile` の `{display_name, summary}`、失敗時のエラーと入力保持、保存成功後の保存済み表示とキャンセルでの復元、保存後にプロフィール画面の名前・自己紹介が再取得されて更新されること
- 未読状態と通知インボックス、既読化
- ActivityPub 通知: チャンネル通知との時刻順統合と重複排除（未読件数・ミラー表示）、`before` での続きの読み込みと未取得の古いチャンネル通知の非表示、`Mark all read` で両系統に既読を送ること、フォロー申請の承認・拒否（リクエスト本文、失敗時のエラーと再試行、成功後のボタン非表示）、通知からローカル投稿を開いて Home の投稿詳細に移動し既読にすること
- キャッシュの保存とオフライン復元、古いキャッシュの破棄、下書きの復元
- 下書きの送信 ID 解決と編集済み表示: 平文送信の入力欄の即時クリア、要求前の送信待ち永続化、再起動後の照合（`ok` / `deleted` / `unavailable`）、応答失敗時の「確認し直す」、参加情報が未確定・不参加のあいだ失敗にしないことと live の参加情報更新後の再照合、「下書きに戻す」と元の送信 ID での再送、本文編集・入力欄の使用中・添付付き送信での扱い、`updated_at` による編集済み表示とアクセシビリティラベル
- ネイティブ Push: APNs config/receipt/通知ペイロードの検証、登録・トークン/アカウント切替/無効化時の失効・テスト通知・権限要求・未設定サーバー（`src/nativePush.test.ts`）、設定画面からの登録・テスト通知送信・無効化時の失効（ヘッドレス UI）
- シークレットストア: OS シークレットストアの利用と旧 Storage からの移行、利用不可時のフォールバック（`src/secureStore.test.ts`）
- WebRTC メディアと SIP 音声: シグナル検証、WebView メディアエンジンの ready 待ちキューとイベント配送、ブラウザーの WebRTC 未対応、WebRTC SIP ドライバーの発信 SDP/ICE 交換・着信応答・accepted と connected の両立・DTMF・切断（`src/rtcMedia.test.ts` / `src/sip.test.ts`）
- QR ライブカメラ: カメラページのメッセージ検証（base64 フレーム、エラー種別、上限）、背面カメラ要求・フレーム縮小・トラック停止（`src/qrScanner.test.ts`）、Web の host カメラ取得・フレーム送信・エラー・停止（`src/webHost.test.ts`）、NSH Web のカメラ読み取り UI（`camera.startQr` / `camera.stopQr` の送信、フレーム処理、権限拒否の表示、中止: `test/`）
- 通話効果音: 6 種類の WAV のヘッダー・長さ・波形、設定値（既定オン・オフ）、他参加者の入退室で鳴らすかの判定（`src/callSounds.test.ts`）、NSH のヘッドレス UI（着信音の再生・応答/拒否での停止、入室・ミュート・退出音、設定をオフにしたときに鳴らさないことと設定の保存）
- mesh 通話の映像: 圧縮 offer / answer（`z` と `mids`）・`video_declined`・`video_pause`・camera / screen 状態・video-active のメッセージ検証、`probeVideo()` と `supportsScreenShare()`、画面共有の開始・停止とエラー、映像品質の `setParameters` 値、受信一時停止の切り替え（`src/meshMedia.test.ts`、9件。fake `BrowserRuntime` によるブラウザーエンジンの映像ネゴシエーション・カメラ/画面共有送受信・DOM 映像ステージ・品質設定・`video_pause`・停止時解放、Cloudflare SFU の参加・publish/pull/answer・音声要素・スピーカー切替・トラック更新・失敗時解放を含む）、`CallController` の画面共有・映像品質・受信一時停止（`src/call.test.ts`）、`probeVideo()` の capability 待ち、WebView エンジンのカメラ操作とキュー（`src/meshMedia.test.ts`）、`CallController` の `video=1` 付与、参加者の `video_capable` による transceiver 選択、カメラ切替、`is_video_on` の state 送信、映像状態の反映（`src/call.test.ts`）、WebView 通話ページのスクリプトを疑似 `RTCPeerConnection` で実行した VP8 トランスシーバ・deflate-raw の offer/answer 往復・ローカルプレビュー/相手カメラ/画面共有タイル描画・`video_declined` の音声フォールバック・停止時のカメラと接続の解放の確認
- チャンネル/DM 通話: 参加者・通話状態・招待の正規化と期限切れ、`CallController` の SSE 参加、room_state / participant_joined / participant_updated / participant_left、offer/answer/candidate の送受信、ミュート、heartbeat、退出、チャンネル切替時の退出、満員・アーカイブ・404・再接続中・SFU 接続失敗・マイク拒否・切断のエラー（`src/call.test.ts`）、mesh 通話ページと WebView/ブラウザーエンジンのキュー・イベント・複数ピア（`src/meshMedia.test.ts`）、NSH のヘッドレス UI（チャンネルヘッダーからの参加、参加者表示、ミュート、メンバー招待の選択と送信、呼び出し中表示と取り消し、退出、着信 Sheet の応答から参加、拒否）
- 端末通知: 判定・タイトル・本文・宛先入り通知 ID の単体テスト（`src/deviceNotifications.test.ts`）、NSH のヘッドレス UI（新しい未読通知だけの表示、自分・既読・`in_app_only`・表示中チャンネルの抑止、通知レベルと未設定 `channel_message`、既読・削除での取り消し、未読バッジ、通知設定からの許可要求とオン・オフの保存、キーワードの端末通知オフ、無効化時の全解除、おやすみモードの更新と解除）
- 暗号化チャンネルで送信 UI を出さないこと（E2EE 未対応アカウント）
- E2EE のコア: 端末設定、Olm 経由の Megolm 鍵配布、別端末での復号、状態の復元、鍵バックアップのアップロードと新端末での取り込み、添付の暗号化・復号と改ざん拒否、Megolm 平文の `attachments` 往復
- E2EE の UI: 暗号化メッセージの復号表示、送信・スレッド返信・編集（PATCH の暗号文、平文を含まないこと）、鍵バックアップの HTTP 連携、新しい端末での過去ログ復号、初回設定のリカバリーキー表示、ログアウト時の端末削除と鍵消去
- E2EE の再認証: 初回設定の保存が 403 `E2EE_REAUTH_REQUIRED` のとき、共有するブラウザー認証経路で `max_age=0` / PKCE の認可 URL を開き、`works.zli.zoo.nsh://oauth/reauth` のコールバックを検証して ID トークンを取得し、`X-Zoo-Reauth` 付きで保存を完了すること（今のセッションのトークンは変えない）
- E2EE のリセット: 解錠できない状態から削除する他端末を選んで DELETE し、新しいリカバリーキーを表示し、古い SSSS の鍵と `secrets_revision` を前提に SSSS・クロス署名鍵・バックアップの版を保存して解錠状態になること
- E2EE の端末一覧: この端末・未署名の表示、端末名の変更（PATCH）、削除（DELETE、使用中の端末は削除不可）と確認ダイアログ
- E2EE の失効: 端末の削除、新しいリカバリーキーの表示、SSSS・クロス署名鍵・署名・バックアップの版の保存、読み直しの確認、`Storage` の状態更新と失効記録の消去、未完了時のログアウト警告
- E2EE の平文の区切りと警告: 会話・スレッドそれぞれで最初の暗号化メッセージの前の区切り、その後の平文への印、暗号化前の平文には印を付けないこと、暗号文のない `epoch` 行を表示しないこと
- E2EE の鍵スロット: 一覧と日時の表示、パスキーのスロットの削除、既存のリカバリーキーで開け直して新しいリカバリーキーに置き換えること、置き換え前のキーでは解錠できなくなること、最後の 1 つは削除できないこと
- 既存チャンネルの暗号化: 非公開チャンネルと DM の切り替え、止める理由（App・Webhook）の表示と再試行、切り替え直後から平文送信を止めること
- 他のユーザーの検証: 絵文字 SAS の要求・受け入れ・方式選択・鍵交換・絵文字の一致・MAC・done までを 2 台の暗号ストアで行い、両方の端末で検証済みになることと、ユーザー署名鍵でのマスター鍵への署名（ピンと署名の生成）
- QR 検証: QR の状態機械で表示側と読み取り側が確認し合って検証済みになること、署名を保存できること、バイナリを含む QR コードを PNG 画像から読み取れること（`ext/zoo-native` の `cargo test`）
- 他のユーザーの検証の画面: 設定から検証を開始すると QR コードが表示され、要求が Olm で暗号化されて to-device に送られること、中止して閉じられること
- AuthZ の失効手順: OIDC のときにセキュリティとサービス接続の画面へのリンクと手順を出し、確認するまで失効を開始できないこと
- 暗号化添付の UI: `encrypted.bin` の presign と暗号文の PUT、平文を含まない送信（`attachment_ids` と B 端末での復号）、受信したテキストのビューアー表示、開くまで取得しない暗号化動画・音声・PDF の再生と表示、12 MiB 超の暗号化 PDF を取得しないこと、センシティブの覆い、危険な種類の拒否（取得しない）、改ざんとサイズ不一致の拒否・再試行の抑止、編集時の添付保持、`Storage` に平文を保存しないこと
- 暗号化した非公開チャンネルと DM の作成
- モバイル 1 ペインとデスクトップ分割レイアウト

## ビルドと実行

NSH CLI は v0.12.0 を前提にしています（`nsh.json` の `"nsh"` で固定）。

```sh
# デスクトップ（このマシンのネイティブホスト）
nsh run nsh

# Web
nsh run nsh --target web

# Android（SDK と build-tools 35.0.1、platforms;android-36、NDK 29 と Rust の Android ターゲットが必要）
nsh package nsh --target android --abi arm64-v8a,armeabi-v7a,x86_64
# 出力: nsh/.nsh/out/Zoo NSH.apk

# Web（Rust nshm を含むため clang と llvm-ar が必要）
nsh package --target web
```

Android の application ID は `works.zli.zoo.nsh`、表示名は `Zoo NSH` です。既存アプリ `works.zli.zoo` と並存できます。

Web は同じ `App.tsx` から静的サイトとして出力できます（`nsh package --target web`、出力は `nsh/.nsh/out/Zoo NSH/`、16.3 MB）。既存 Web の nginx イメージ（`infra/Dockerfile-frontend-deploy`）に同梱し、同じオリジンの `/nsh/` で配信します。`nsh.json` の `icon.svg` から favicon・apple-touch-icon・manifest の 192/512 アイコンを生成し、`web.host` の `host.js` を `host.<digest>.js` として出力します。ブラウザーでは HTML/CSS と WASM の NSH ランタイムで動くため、配信元では `script-src 'self' 'wasm-unsafe-eval' blob:; style-src 'self'; img-src 'self' blob: data: https://www.gstatic.com https://emoji.zli.works https://avater.zliusercontent.com; connect-src 'self' https://<API のオリジン>; worker-src 'self' blob:` を CSP に許可してください（AI ノイズ除去の AudioWorklet を Blob URL で読み込みます。高品質の DeepFilterNet3 は API オリジンの `/denoise/dfn/` から取得し、取得できない環境では軽量の RNNoise にフォールバックします）（`https://www.gstatic.com` は Emoji Kitchen、`https://emoji.zli.works` と `https://avater.zliusercontent.com` は AuthZ アカウント絵文字の画像表示用。`worker-src 'self'` は Service Worker の登録に必要で、`script-src 'self'` だけでもフォールバックで許可されますが、`default-src` などを絞る場合は明示してください）。API と Shape はブラウザーから直接呼ぶので、別オリジンに配信する場合は backend の `CORS_ALLOWED_ORIGINS` にそのオリジンを追加するか、同じオリジンからリバースプロキシで配信します。`index.html` と `manifest.webmanifest` は `Cache-Control: no-cache`、それ以外の content-hash 付きファイルは `public, max-age=31536000, immutable`、`.wasm` は `application/wasm` で配信します。`host.<digest>.js` はパッケージ済みサイト（secure context）でのみ module Service Worker として登録され、オフライン再読み込み用に静的 app shell を Cache Storage に precache します。サイトをサブディレクトリに置く場合も相対 URL と既定 scope で動きます。`/api/`・`/auth/`・`/android/` はキャッシュせず、チャットデータのオフライン表示はユーザー別の NSH Storage キャッシュを使います。Web Push にも対応しています。設定の「プッシュ通知（Web）」から有効にし、backend の `VAPID_PUBLIC_KEY` が未設定のサーバーでは「未設定」と表示します（VAPID 鍵と配信の設定は docs/pwa-and-push.md）。E2EE チャンネルの Push は Service Worker が NSH の保存鍵を読めないため、サーバーの汎用文面で表示します。トークンと E2EE の状態・保存鍵は `SecretStore` 経由で保存し、ブラウザーでは `nsh-secure-storage` の WebCrypto+IndexedDB バックエンド、利用できない場合は NSH Storage（localStorage、`nsh:<app id>:<key>`）にフォールバックします。`nsh.json` の `capabilities` では、利用者が接続先を設定するため `network.hosts` を `*`、インライン PDF 用の `webview`（`localhost` と QR 読み取り・通話の `microphone` / `camera`）、デスクトップのウィンドウとステータスバー、クリップボード、ファイル・写真ピッカー、音声再生、外部 URL を開く操作、端末通知、埋め込みホストへの `mfm.click` 通知と Web Push の購読操作（`host` の `mfm.click` / `push.status` / `push.subscribe` / `push.unsubscribe` / `camera.startQr` / `camera.stopQr` / `reauth.start` / `reauth.stop`）を許可しています。`reauth.start` / `reauth.stop` で登録した NSH の再認証待機は、ページ終了時に `host.js` が待機印と未回収の認可コードを localStorage から削除します。

`nsh package` の Android ビルドは既定で平文 HTTP を許可しません。開発用サーバーへ HTTP でつなぐ場合は、`nsh run --target android` の開発ホストを使うか、`android.usesCleartextTraffic` を明示的に有効にした検証用ビルドを作ってください（本番用ビルドでは有効にしない）。

Nix 開発シェル（`nix develop`）には `nsh` CLI v0.12.0 と wasm ビルド用の clang / llvm-ar を入れ、`CC_wasm32_unknown_unknown` / `AR_wasm32_unknown_unknown` を設定しています。`make nsh-check` / `make nsh-test`、または `nix develop -c bash -c 'cd nsh && nsh check && nsh test'` で同じ検査を実行できます。Web のパッケージングも `nix develop -c bash -c 'cd nsh && nsh package --target web'` でできます。Android のパッケージングは `nix develop .#android` で `make nsh-android-build` を実行します（Android SDK、platform 36、build-tools 35.0.1、NDK、Rust の Android ターゲットが必要）。Nix ストアの nsh CLI は読み取り専用のため、Android シェルでは利用者のキャッシュに CLI を複製し、android ランタイムを追加できるようにしています。

本番の既定値は次のとおりです（`src/auth.ts`）。

| 設定 | 既定値 |
| --- | --- |
| API | `https://zli.chat` |
| OIDC issuer | `https://account.zli.works/api/auth` |
| client_id | `ldwuljsObQHzxCdMwnTsYLTrCwgHaRii`（TUI の public client。ブラウザーログインには認可コード対応のクライアントが必要。詳細設定で変更可能） |
| resource | `https://zli.chat/api` |
| scope | `openid profile offline_access` |

## 検証結果（2027-01-01）

- `nsh check`: 型エラーなし（自前の Rust nshm の doc comment 警告なし）
- `nsh test`: 324 テストすべて成功（ヘッドレス。Electric 16・ロケール一致 1 を含む）
- オフラインキャッシュは接続先・認証設定・確認済みユーザー ID ごとに分離し、別ユーザーのキャッシュを表示しない。OIDC のトークン更新は、送信前の通信失敗ならキャッシュを保持して再試行する。送信後に結果不明（通信失敗・408・429・5xx・`temporarily_unavailable` など）なら古い refresh token を自動再送せず、キャッシュと下書き・送信待ちを保存してログイン画面へ移り、同じユーザーの再ログインで復元する（DM・暗号化チャンネルの下書きと送信待ちは同じ起動中のみ保持し、再起動後は除く）。`invalid_grant` などの失効時はログアウトする
- E2EE の保存失敗は受信確認（ack）より前に呼び出し側へ返し、シークレットストアの読み取り失敗を未登録として上書きしない
- messages は親投稿の最新 50 件の subset snapshot + `changes_only` の live 更新にし、スレッドの返信と範囲外の親投稿は同じ接続の subset snapshot で別に取得する。添付 URL は表示中の行だけにする。Electric の delete は受信キーと保存キーの対応で削除する。添付だけの送信待ちの復元、入力中の下書きがあるときの失敗行保持、自動既読の応答反映、Web 再認証コールバックの NSH の state 接頭辞限定と後片付け、保存済み認証との一致確認による旧タブの書き戻し防止、ログアウト中のトークン更新の反映、HTTP 408 の一時失敗扱い、有効期限付きの待機印による遅延認可コードの破棄、親投稿と返信を分けたキャッシュ枠、範囲外の親投稿リンクからの移動、古いトークン更新結果の破棄、認証元の終了時の再認証待機印・結果の回収、セッション識別子によるアカウント切替後の再送・下書き復元・添付アップロードの中止（暗号化メッセージの下書き復元、複数ファイル選択後のアップロードを含む）、チャンネルとスレッドの下書き・添付先の分離（各入力欄の親投稿基準、チャンネル切替後のアップロード中止）、失敗後に削除した復元添付をチャンネル切替後に再追加しないことを追加した
- `make nsh-tui-test`: 24 テストすべて成功（`--target tui`）。`make tui-check`: 成功
- `ext/zoo-native` の `cargo test`: 5 テストすべて成功
- `nsh package --target web`: 成功。16.3 MB、アプリ JS 1,319,284 bytes（1,288.4 KB）、`app.a2b69a9722.js`・`host.7d5bad54de.js`
- `nsh package --target android --abi arm64-v8a,armeabi-v7a,x86_64`: 成功。APK 56,304,964 bytes（SHA-256 `7b5a2cfcfb0b489c849a3306d9ef10a412e547562b6aa5b0b5f5eb61176b6beb`）、アプリ JS 1,300,320 bytes
- 検証の詳細と未検証事項は [docs/nsh-verification.md](../docs/nsh-verification.md)、リリースと自動更新は [docs/nsh-updater.md](../docs/nsh-updater.md)

### 機能ごとの検証結果

- `nsh test`: 324 テストすべて成功（Electric 16・ロケール一致 1 を含む）。チャンネル一覧のセクション・テーマトピックのフォルダ・探索候補・並び替え・メンバー数・スレッド応答の単体テスト（[src/channelList.test.ts](src/channelList.test.ts)、7件）と、NSH のヘッドレス UI（Pinned / テーマトピックの最長プレフィックスのフォルダ / DMs の並び・開閉状態の端末保存と再起動後の復元、All / Unread / Threads の切り替え、スレッド一覧の続きの読み込みとチャンネル・スレッドを開く操作、チャンネルブラウザーの検索・並び替え・メンバー数・アーカイブ表示・参加・失敗表示・開いて閲覧）を含む。`ext/zoo-native` の `cargo test` は 5 テストすべて成功、`client-types` 全体は 95 件成功（MFM 23 件・リンク 19 件を含む）。MFM の数式・ルビ・アカウント絵文字・見出し・コード色付け・関数の装飾/アニメーションは、共有パーサーのテスト、関数の引数・キーフレームの単体テスト（[src/mfmEffects.test.ts](src/mfmEffects.test.ts)）、NSH のヘッドレス UI（不正な数式のフォールバック、ルビの読みの位置、60秒キャッシュの更新と失敗時のクリア、画像失敗時の頭文字、見出しのアクセシビリティ、コードの構文色、関数のスタイル・累積拡大上限・未知関数の原文・コード/plain の除外）で確認した。MFM の中央寄せ・`$[unixtime]`・`$[clickable]` は、共有パーサーのテスト（`center` 属性・行をまたぐ中央寄せ・`unix_time` メタデータ・TUI の従来テキスト）、[src/mfmEffects.test.ts](src/mfmEffects.test.ts) の日時ラベル・UTC ISO・不正値の検証、NSH のヘッドレス UI（中央揃えのレイアウト、枠線付きタイムゾーン付き日時バッジと読み上げの UTC ISO 説明、不正値の原文、ボタンのアクセシビリティと `mfm.click` の host post、ノートのプレビューでボタンにしないこと）で確認した。チャンネル・メッセージリンクは、共有 Rust パーサーのリンク計画・要約・ノート URL 除外、NSH のヘッドレス UI（短縮表示、カードの各種表示、見られない行き先、スレッド/返信への移動、Home からの移動、Summaly 非送信、タイムアウト後の回復、4xx の即時失敗、開いているチャンネルでは一覧内の投稿を追加取得せず、範囲外の投稿だけを `id = $1` の subset snapshot で取得すること、非表示チャンネルの 1 本の changes_only 購読による編集・削除の反映と購読 4xx での非表示）で確認した。BlurHash は、Rust の PNG デコードと不正値の拒否（`ext/zoo-native`）、キャッシュ付き変換（[src/blurhash.test.ts](src/blurhash.test.ts)）、NSH のヘッドレス UI（チャンネルのセンシティブ画像と Home 画像の覆いに有効な BlurHash を表示し、再表示で戻り、不正値は従来の覆いへフォールバックすること）で確認した。チャンネルノートは、入力検証・一覧カーソル（[src/notes.test.ts](src/notes.test.ts)）、NSH のヘッドレス UI（Zeee の AuthZ 連携、前面復帰後の候補取得、検索・続きの読み込み、同期中のページの無効化、Zeee ページの取り込みと詳細表示、Zeee を開く操作、確認後の同期解除、アカウント連携解除の `expected_revision` と失効警告、非公開チャンネルでの同期停止表示、全ページ取得による並べ替えの移動・元に戻す・保存・409 競合の再読み込み）で確認した。下書きの送信 ID 解決と編集済み表示は、NSH のヘッドレス UI（平文送信の要求前の送信待ち保存と再起動後の照合、`ok` / `deleted` / `unavailable` の反映、照合失敗後の再確認、参加情報の live 更新を待ってからの失敗確定、入力欄が使用中の下書き復元の抑止、添付付き送信の復元と元の ID での再送、本文編集による元の ID の破棄、編集済み表示のアクセシビリティラベルと編集時刻）で確認した。端末通知は、判定・タイトル・本文・宛先入り通知 ID の単体テスト（[src/deviceNotifications.test.ts](src/deviceNotifications.test.ts)）と、NSH のヘッドレス UI（新着未読だけの表示、表示中チャンネル・`in_app_only` の抑止、通知レベル、既読・削除での取り消し、未読バッジ、設定の許可要求とオン・オフ、キーワードの端末通知オフ、おやすみモード）で確認した。Web Push は、購読・公開鍵・クリック先と通知 ID の単体テスト（[src/webPush.test.ts](src/webPush.test.ts)）と、NSH のヘッドレス UI（設定の「プッシュ通知（Web）」のオン・オフと `POST` / `DELETE /api/push/subscriptions`、別アカウントの購読 409 での購読解除、`push.click` イベントでの会話・メッセージ移動と既読）で確認した。Web のカメラ QR は host カメラの取得・フレーム送信・停止と NSH Web の QR カメラ UI で確認し、ブラウザー映像は fake `BrowserRuntime` の単体テストで確認した
- SFU の大人数通話は、応答・トラック一覧の検証、Opus DTX の SDP 書き換え、ブリッジトラック名の話者変換、Cloudflare Realtime アダプターの publish・pull・answer 再交渉・音声配信・ミュート・マイク差し替え・一覧更新による購読解除・409 など結果不明の pull 失敗でのセッション失敗・切断時解放（[src/sfu.test.ts](src/sfu.test.ts)、2件）、`CallController` の `sfu=1` 付与・`/call/sfu/join` の `cloudflare_only`・publish/pull/answer の中継・`sfu_tracks` の版管理・`sfu_reassign` の無視・`mode_changed` での切替・SFU 失敗時のエラーと退出・遅延 join の破棄（[src/call.test.ts](src/call.test.ts)、10件）、WebView エンジンの `sfu-start` / `sfu-tracks` / `sfu-request`・`sfu-reply` ブリッジとエラー応答、ブラウザーエンジンの SFU 参加・音声要素・スピーカー切替・マイク差し替え・トラック更新・失敗時解放（[src/meshMedia.test.ts](src/meshMedia.test.ts)、9件）、通話バーの SFU 接続状態と映像ボタン非表示、SFU join 失敗のエラー表示（`test/`）で確認した。WebView 通話ページの SFU スクリプトも Node の疑似 `RTCPeerConnection` / DOM ハーネスで publish・pull・answer・DTX・音声要素・ミュート・マイク差し替え・停止・失敗表示を確認した。実際の Cloudflare Realtime への接続と実機・ブラウザーでの SFU 音声通話は未検証
- 下書きの翻訳は、NSH のヘッドレス UI（平文チャンネルで翻訳ボタンの有効化、英語への翻訳と `channel_id` / `text` / `target_lang` の送信、翻訳後の下書き置き換えと「元に戻す」、日本語の敬体指定 `form: "polite"`）で確認した
- UI の共通化と操作性は、NSH のヘッドレス UI（絵文字ピッカーとリアクション追加の検索・挿入・送信、サイドバーと会話ヘッダーの高さ一致・会話ヘッダーだけにチャンネル名があること・同期中表示がないこと、ソフトウェアキーボード表示時に composer がキーボードより上に収まること、ダークモードでの入力欄の背景切替とプレースホルダー表示・単一行入力欄の高さ 44 px、Android の戻る操作）で確認した
- 管理者向け設定は、レスポンス正規化・テーマトピック検証・Slack 対応付け/一覧分割/一括操作の単体テスト（[src/admin.test.ts](src/admin.test.ts)、5件）と、NSH のヘッドレス UI（非管理者で入口を出さないこと、メンバー権限の付与・剥奪・確認ダイアログ・最後の管理者の 409・検索、既定チャンネルの選択と `default_channel_unavailable` での再読み込み・選択の復元、テーマトピックの追加・不正値の拒否・保存、LTL ルールの 400 後の再試行と保存、App 投稿設定の切り替え、統合の状態の失敗後再試行と表示、Slack ZIP の選択・presigned PUT・解析依頼・対応付け・開始・進捗、ZIP 削除の確認、添付再取得、403 の表示）で確認した
- App の承認・管理は、一覧分類・権限判定・承認警告・Manifest/詳細の正規化の単体テスト（[src/apps.test.ts](src/apps.test.ts)、11件）と、NSH のヘッドレス UI（管理者の一覧分類、承認待ちとそのほかの App の表示、詳細での権限・イベント・接続・コマンド・警告・Manifest JSON の確認、`install` への `{revision}` 送信と承認後のレート上限・承認済みリビジョン表示、確認付きの無効化と再申請、一覧取得失敗の再試行、409 リビジョン競合時の最新詳細の再取得、標準 App の削除不可、確認付き削除と一覧への復帰、App 投稿設定から管理画面への移動）で確認した
- Android 17 エミュレーター（`t3code`）に APK をインストールして起動し、英語のログイン画面を表示（E2EE 追加前）
- 本番 AuthZ に対してデバイスコード認証を開始し、コードと確認 URL を受け取ることを確認（承認はせずキャンセル。E2EE 追加前）
- ローカルのモック backend に `adb reverse` で接続し、チャンネル一覧、会話表示、メッセージ送信、スレッド表示を Android 実機相当の画面で確認（E2EE 追加前）
- App 管理（作成・設定編集・認証情報・配信）は、イベントカタログと Scope 要件、編集下書きと PATCH 本文、認証情報・配信の正規化の単体テスト（[src/apps.test.ts](src/apps.test.ts)）と、NSH のヘッドレス UI（非管理者の設定「App 管理」からの新規作成、権限とイベントの編集・必要 Scope の自動追加とロック、HTTP 接続先・コマンド・Manifest の保存、409 競合時の編集保持と再読み込み、Bot トークン発行と一度きりの表示、署名 Secret の表示・作り直し、認証情報の失効、配信履歴の表示と再送）で確認した
- App 管理のコラボレーター・変更履歴/監査ログ・Incoming Webhook・承認済み URL の検証・同意の取り消しは、正規化・差分・URL 検証・候補絞り込みの単体テスト（[src/apps.test.ts](src/apps.test.ts)、3件）と、NSH のヘッドレス UI（候補から Bot・停止済み・追加済みを除外しての追加、追加上限のエラー、確認付きの削除、コラボレーター自身の退出と一覧への復帰、リビジョンの差分キーと承認済み表示、監査ログの操作者・対象・日時、投稿記録 100 件の keyset 続き読み込み、Webhook の隠れた件数・URL の表示/非表示・コピー・管理できるチャンネルだけの作成・確認付き再発行と削除・投稿 App の選択・詳細の再取得、承認済み URL の未承認/編集中 URL/検証失敗/検証成功、同意取り消しの失敗と成功）で確認した
- SIP 電話は、回線・接続情報の正規化、バックエンドと同じ入力検証、SSE の分割解析、登録タイムアウト・遅延応答の破棄・更新版不一致、制御ドライバーの登録/着信/拒否/通話終了/メディア未対応エラー、WebRTC ドライバーの発信 SDP/ICE 交換・着信応答・accepted と connected・DTMF・切断の単体テスト（[src/sip.test.ts](src/sip.test.ts)、11件）と、NSH のヘッドレス UI（個人回線の一覧・作成・編集・パスワード保持・確認付き削除、利用メンバーと電話機の管理、検証エラー、共有回線の管理者向け管理、接続・SSE での待ち受けと着信、着信拒否と切断、メディア未対応の表示）で確認した。WebRTC メディアページの実機・エミュレーターでの音声通話は未検証
- mesh 通話の映像・音声処理・AI ノイズ除去・オーディオデバイス・回線適応は、シグナル・エンジン・コントローラの単体テスト（[src/meshMedia.test.ts](src/meshMedia.test.ts)、9件 / [src/call.test.ts](src/call.test.ts)、10件 / [src/adaptiveMedia.test.ts](src/adaptiveMedia.test.ts)、4件 / [src/denoise.test.ts](src/denoise.test.ts)、6件）で確認した。AI ノイズ除去は Web Audio の疑似環境で、非対応環境で元のマイクを返すこと、RNNoise の AudioWorklet 接続と停止時のマイク解放、DeepFilterNet3 の assets 取得・worklet 初期化、取得失敗時の RNNoise へのフォールバック、準備中の loading → active と過負荷時の overloaded フォールバック、WebView 用アセットの結合と import/export 除去を確認した。回線適応は Web 版と同じ損失・RTT 閾値とヒステリシスで、悪化時に medium → low → 音声保護（audio、Opus 16 kbps 上限）へ段階を下げ、良好な状態が続くと回復すること、受信側は損失・フレーム落ちが続くとカメラを自動一時停止し、良好な状態が続くと再開することを確認した。WebView 通話ページのスクリプトを疑似 `RTCPeerConnection` と実際の `CompressionStream("deflate-raw")` で実行し、VP8 トランスシーバの追加、圧縮 offer / answer の往復、カメラ・画面共有の送信トラック差し替え、ローカルカメラ・ローカル画面共有・相手カメラ・相手画面共有のタイル描画、映像品質 `save` の sender parameters（camera 200 kbps / 12fps / 2倍、screen 800 kbps / 5fps / 1.5倍）、`video_pause` の送信と受信側 sender の `active=false`、停止時のカメラ・画面共有・マイク・接続の解放を確認した。ブラウザーエンジンも fake `BrowserRuntime` で同じ映像ネゴシエーション、DOM 映像ステージ、カメラ・画面共有、品質設定、`video_pause`、カメラ切替（向きの制約・旧トラック停止・差し替え）、音声処理（新しい制約でのマイク再取得・sender 差し替え・失敗時の旧マイク維持）、オーディオデバイス一覧（`enumerateDevices`、既定・通信デバイスの除外、汎用ラベル）、マイク切り替え（`deviceId: {exact}`、失敗時の旧マイク維持）、スピーカー切り替え（`setSinkId`、失敗時の旧出力維持）、開始時の保存マイクが使えない場合の既定マイクへのフォールバック、停止時解放を確認した。WebView 通話ページのスクリプトは Node の疑似 DOM / `RTCPeerConnection` でも実行し、音声処理の再取得、カメラ切替の成功・失敗、オーディオデバイス一覧・マイク切り替え・スピーカー切り替えの成功・失敗、回線統計による送信段階の低下（medium→low→audio）と Opus 上限、受信不調によるカメラの自動一時停止と再開を確認した。WebView 通話ページのスクリプトは Node の疑似 Web Audio 環境でも実行し、RNNoise の Active、処理済みトラックの送信、DeepFilterNet3 への切り替え、過負荷時の軽量フォールバック、停止時の元マイク解放を確認した。NSH のヘッドレス UI では通話中の音声設定シートで保存済み設定の読み込み・切り替え・`zoo.nsh.callAudioProcessing` への保存、AI ノイズ除去の選択（オフ・軽量・高品質）と保存を確認した。実機・エミュレーター・ブラウザーでの実際の映像通話・画面共有送受信は未検証
- 通話効果音は、WAV 合成の単体テスト（[src/callSounds.test.ts](src/callSounds.test.ts)、2件）と、NSH のヘッドレス UI（着信音の再生と応答/拒否時の停止、入室・ミュート・退出時の再生、設定をオフにしたときに再生しないことと設定の保存）で確認した。実機スピーカーでの音量・聞こえ方は未検証
- チャンネル/DM の音声通話は、参加者・状態・招待の正規化と `CallController` の単体テスト（[src/call.test.ts](src/call.test.ts)、10件。オーディオデバイス一覧・マイク/スピーカー切り替え・既定マイクへのフォールバック・出力非対応時の解除を含む）、mesh ページと WebView/ブラウザーエンジンの単体テスト（[src/meshMedia.test.ts](src/meshMedia.test.ts)、9件）、NSH のヘッドレス UI（チャンネルヘッダーからの参加、room_state の参加者表示、ミュートの state 送信、音声設定シートの保存済み設定の読み込みと切り替え・保存、既定マイクの既定選択とスピーカー非対応の表示、メンバー招待と取り消し、退出、着信招待の応答→参加、拒否）で確認した。WebView ページのスクリプトを疑似 `RTCPeerConnection` で実行し、offer / answer / candidate 交換・複数ピア・ミュート・停止時のトラック解放も確認した。WebView 内の実際の WebRTC 音声通話・複数人通話・実機のマイク権限は未検証
- QR ライブカメラは、WebView 用のカメラページとメッセージ検証・Web の host カメラフレームのデコードの単体テスト（[src/qrScanner.test.ts](src/qrScanner.test.ts)、3件）、Web の host カメラ取得・フレーム送信・エラー・停止のテスト（[src/webHost.test.ts](src/webHost.test.ts)、1件）、NSH の Web カメラ読み取り UI（`camera.startQr` / `camera.stopQr`、フレーム処理、権限拒否の表示、中止）で確認した。実機・エミュレーター・ブラウザーでの実際のカメラ許可と QR 読み取りは未検証
- ネイティブ Push とシークレットストアは、`src/nativePush.test.ts`（3件）・`src/secureStore.test.ts`（2件）・`src/rtcMedia.test.ts`（3件）の単体テストと、NSH のヘッドレス UI（iOS の設定画面での APNs 登録・テスト通知送信・無効化時の失効と receipt の削除）で確認した。実機の APNs 配送・権限ダイアログと iOS Keychain は未検証。Android 17.0 エミュレーターでは Dev server ログイン後に `no_backup/nsh-secure-storage` の暗号化ファイルへ `zoo.nsh.auth` が保存され、WebView/NSH Storage に平文が残らないことを確認した（[docs/nsh-verification.md](../docs/nsh-verification.md)）。画面ロック中の挙動・生体認証・実機での確認は未実施
- `nix develop .#android` から `nsh package --target android --abi arm64-v8a,armeabi-v7a,x86_64` が成功。APK 約 56.3 MB（56,304,964 bytes。arm64-v8a / armeabi-v7a / x86_64 と `icon.svg` から生成したランチャーアイコンを含み、`aapt2 dump permissions` で `android.permission.CAMERA`・`android.permission.RECORD_AUDIO`・`android.permission.MODIFY_AUDIO_SETTINGS` などを確認した。アプリ本体の JS バンドル 1,300,320 bytes（1,269.8 KB）、bytecode 約 1.6 MB。絵文字カタログ 1,850,567 bytes を含む。NSH 0.11.1 の 53,507,316 bytes から約 2.1 MB 増えた）
- `nix develop` から追加の環境変数なしで `nsh package --target web` が成功し、`.nsh/out/Zoo NSH/`（16.3 MB、WASM ランタイムと初回表示時に読み込む数式モジュール・フォント込み、アプリの JS は 1,300,320 bytes（1,269.8 KB）、`icon.svg` から生成した 32/180/192/512 のアイコンと `host.<digest>.js` を含む）を生成。`manifest.webmanifest` は `display: standalone`、相対 `start_url` / `scope`、192/512 アイコンの PNG を持ち、`index.html` には favicon と apple-touch-icon の link が入る。`nsh.json` のカスタムスキームは Web では使わず、同じオリジンの `/auth/reauth-callback.html` をログインと再認証の戻り先に使う。`nsh test --target web` ではブラウザー上で暗号化未設定の画面まで表示され、wasm の乱数バックエンドと E2EE の初期化が動くことを確認した（ブラウザーの既定ロケールが日本語のため、英語文言を待つテストは一致しない）
- 実際のブラウザーと Android エミュレーターでの確認: [docs/nsh-verification.md](../docs/nsh-verification.md) に手順と結果をまとめた。Firefox 159（headless、fake media）でパッケージ済み Web 版をモック backend に対して動かし、Dev server ログイン、SFU の join（`cloudflare_only`）、publish（Opus + `usedtx=1` + candidates）、pull（`t1` → `t2` の `sfu_tracks` 更新）、`sfu-connected` の表示、ミュートの `/call/state`、退出の `/call/leave` を確認した。Android 17.0 エミュレーター（`emulator-5554`）に APK を入れて同じモック backend に接続し、ログイン・チャンネル表示・マイク権限の許可・Android WebView からの `/call/sfu/cf/publish`（Opus + `usedtx=1` + candidates）・失敗時の通話エラーと退出を確認した。この検証で Android WebView の `getUserMedia` に `MODIFY_AUDIO_SETTINGS` が必須と分かったため `nsh.json` の `android.permissions` に追加した。実 Cloudflare Realtime・実機の音声通話・APNs・FCM・カメラ QR は引き続き未検証
- `make tui-check`: client-core と TUI の fmt・clippy・テストが成功。共有パーサーに追加した `center` / `unix_time` は TUI のテキスト表示を変えず、`center` は `<center>` のタグを外した文字列のまま
- メッセージ・ノート・ホーム等の MFM の中央寄せ・`$[unixtime]`・`$[clickable]` は、パッケージした Web サイトを Chromium で開いても確認した。中央寄せは外側ブロック 640px の中で内側の 96px テキストが 272px 右に置かれ、`$[clickable.ev=ping]` の `role="button"` を押すと `mfm-click` DOM イベント（detail `ping`）が発火し、`$[unixtime 0]` は `1970/1/1 9:00:00 JST` のラベルと UTC ISO の読み上げ説明を表示した
- Web Push は、ローカル配信したパッケージ済みサイトを通知許可済みの Chromium 永続コンテキスト（localhost の secure context、厳格な CSP）で確認した。設定の「プッシュ通知（Web）」をオンにするとブラウザーの `PushManager` が実際の購読を作成し、endpoint と `p256dh` / `auth` が `POST /api/push/subscriptions` に送られた。設定を開き直すと既存購読が再登録され、オフにすると購読が解除され `DELETE /api/push/subscriptions` に endpoint が送られた。CDP の `ServiceWorker.deliverPushMessage` で Push を届けると、Service Worker がタイトル・本文・`zoo:n1:c1:m1` タグ（NSH の端末通知と同じ形式）・`/channels/:id?message=:id`・192px アイコンの通知を表示した。Push クリックの保留を Cache Storage に置いて再読み込みすると、起動時に `host` 経由で `push.click` がアプリに渡り、キャッシュ済みのチャンネルとメッセージを開いて `/api/notifications/read` に通知 ID を送った
- Web の PWA とオフラインシェルは、パッケージ済みサイトをローカル配信した Chromium で確認した。Service Worker は `host.<digest>.js` として登録・activate され、Cache Storage に同一オリジンの app shell 33 件（index・manifest・アイコン 4 種・CSS/JS・WASM・facades・ブラウザーランタイム・Emoji Kitchen/数式/構文/WOFF の追加資産）を保存し、`/api/` の応答は 0 件だった。CDP の manifest 解析はエラー 0（インストール不可の理由は incognito のみ）で、192/512 アイコンを読み込んだ。認証とユーザー別キャッシュ（チャンネル `general` とメッセージ `hello cached offline`）を入れた状態でオフラインにすると、再読み込み後もステータス画面を隠してキャッシュ済みチャンネルとメッセージを表示し、`navigator.serviceWorker.controller` が制御していた。`default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self'; img-src 'self' blob: data: https://www.gstatic.com https://emoji.zli.works https://avater.zliusercontent.com; connect-src 'self'; worker-src 'self'; base-uri 'none'` の厳格な CSP でも登録・precache と画面表示に成功し、CSP 違反は出なかった。サブディレクトリ（`/apps/zoo/`）配信では scope が `/apps/zoo/`、キャッシュ名が `zoo-nsh-shell-apps_zoo-<host digest>` になり、オフライン再読み込みに成功した。`index.html`・app モジュール・manifest と追加ファイルを差し替えた更新をオンラインで読み込むと、新しい index・app・manifest・追加ファイルをキャッシュし、旧 app を削除してからオフライン再読み込みで新しい版を表示した。オンライン更新時にも `manifest.webmanifest` の変更を再取得した
- 動画・音声・PDF のプレビューはヘッドレスアプリのテストで確認した。Android の実機・エミュレーターとブラウザーでの PDF の WebView 表示、動画・音声のコーデック対応は未検証
