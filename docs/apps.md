# Zoo App・Bot基盤

ZooはAppの認証、操作API、イベント、対話画面を提供します。Botプログラムは外部で実行します。1つのZoo環境が1ワークスペースです。既存のSlack SDKやBlock Kitのワイヤー互換ではありません。共通の業務処理層を使っているため、互換アダプターは別途追加できます。

API定義は [apps.openapi.json](apps.openapi.json)、イベント形式は [app-events.schema.json](app-events.schema.json) を参照してください。

Zoo の画面から操作するミニアプリの試作と設計は [ZAP](mini-apps.md) を参照してください。

## 最初のBotを動かす

1. マイグレーションを適用してバックエンドとフロントを更新します。`make migrate` が新しいテーブル・トリガーを作成します。バックエンド本体がHTTPイベント配信ワーカーも起動します。環境変数 `APP_HTTP_DELIVERY_WORKER=false` を設定したプロセスはHTTP配信と配信履歴（30日保持）の削除を行いません（`zoo-dispatcher` への移行用）。配信はキューに溜まるだけで、配信ワーカーを持つプロセスが動けば再開します（配信の有効期限は作成から24時間で、過ぎた配信は自動では送られません）。在席・ステータス期限・リマインダーのメンテナンスと、WebSocket・OAuth・UI・レート制限などAPI側の期限切れ行の削除は、この設定にかかわらず動きます。値の書き間違いは有効扱いになり、警告をログに出します。
2. 左レールの「App・連携」からAppを作成します。メンバーが開発者となり、設定をJSONで登録します。
3. 「承認を申請」します。管理者は表示される権限と接続先を確認し、「承認してインストール」を選びます。承認は特定の設定リビジョンに対して行われます。
4. Appを使うチャンネルでApp詳細を開き、「このチャンネルに追加」します。非公開チャンネルには、そのチャンネルへのアクセスと管理権限が必要です。
5. 開発者が「トークンを発行」で認証情報をコピーし、外部実行環境へ保存します。access tokenとrefresh tokenはハッシュだけをDBへ保存し、発行時にだけ平文を返します。
6. Node.js 22.18以降で `node --experimental-strip-types examples/echo-bot/bot.ts` を実行します。`ZOO_URL`、`ZOO_ACCESS_TOKEN`、`ZOO_REFRESH_TOKEN` を環境変数で渡します。Botのユーザー名でメンションするとスレッド返信します。

設定例:

```json
{
  "scopes": ["messages:read", "messages:write", "dm:write", "ui:write"],
  "events": ["app.mentioned"],
  "transport": "websocket",
  "dm_enabled": true
}
```

ユーザー名はApp登録時の `bot_username` で指定でき、省略すると名前から一意なハンドルを生成します。名前、説明、アイコンはAppプロフィールです。人の一覧・招待候補にはBotを出しません。参加者パネルではAppを別グループにし、会話対応Botだけをメンション・DM候補に出します。新規 DM の宛先候補には、承認済みで `dm_enabled` の（通知専用でない）App の Bot を出します（`users.bot_dm_enabled`。`apps` の更新でトリガー `sync_app_profile` が入れ、`POST /api/dms` の判定と同じ条件です）。暗号化 DM の宛先には Bot を出しません。Appアイコンは任意のHTTPS URLを指定でき、本番では画像配信元のオリジンを `CSP_APP_IMAGE_SRC` に追加します。未設定や取得失敗時はBotアイコンを表示します。

## 権限・認証

App設定の `scopes` は [OpenAPI の Manifest 定義](apps.openapi.json) に列挙しています。各イベントの必要な scope は [対応表](slack-event-coverage.md) で確認できます。

管理者の承認、トークンのscope、操作主体の権限、対象への現在のアクセスをすべて満たす必要があります。Botは参加しているチャンネルだけを読み書きできます（自分宛てのイベントの例外は[参加していないチャンネルでのコマンド](#参加していないチャンネルでのコマンド)）。ユーザー代理操作も本人の権限を超えません。scopeのないAPI呼び出しは403、閲覧できないチャンネルは404です。インストール単位で毎分120リクエスト（[標準 App](#標準-app) は App ごとの値。承認時にトリガーがインストールの `rate_limit_per_minute` へ入れます）に制限し、超過時は429と `Retry-After: 60` を返します。

アクセストークンは1時間、更新トークンは発行から30日間です。更新は単回使用で、旧アクセストークンも失効します。外部プログラムは更新後の認証情報を安全な永続ストアへ保存してください。SDKの `saveCredentials` で更新を受け取れます。

設定の変更は新しいリビジョンを作り、再承認までAppを停止します。名前・説明・アイコンだけの変更では再承認しません。再承認時は古いトークンを失効させます（例外は[標準 App](#標準-app) の、scope を狭めない再承認）。「無効化」はトークンを失効させ、Botをチャンネルから外します。投稿履歴とプロフィールは保持します。API・継続中のShape・WebSocketも停止します。チャンネル退出時にも配信とShapeのアクセスを再確認します。

開発者・管理者・コラボレーターは `/api/apps/{id}/records/credentials` で認証情報のID・scope・状態を確認し（`expires_at` はアクセストークン、`refresh_expires_at` は refresh token の期限で、後者までは失効しない限り新しいトークンを発行できます）、`DELETE /api/apps/{id}/credentials/{credential}` で個別失効できます。秘密値は一覧へ返しません。設定履歴は `records/versions`、監査履歴は `records/audit` です。

設定の保存（`PATCH /api/apps/{id}`）は名前・説明・アイコン・`bot_username`・manifest の全体を置き換えます。一部の項目だけを送ると、残りは既定値になります。管理画面などで同時編集を防ぐには、`GET /api/apps/{id}` の `updated_at` を `expected_updated_at` として送ります。その後に別の保存があると 409 を返し、上書きしません。応答の `updated_at` を次の保存に使えます。

`GET /api/apps/{id}` は、呼び出した利用者が開発者・管理者・コラボレーターのどれかかを `can_manage` で返します（一覧 `GET /api/apps` の各行と同じ判定です）。Web の管理画面は、起動時に取った管理者フラグではなくこの値で、設定を開けるか閲覧専用かを決めます。開発者・管理者・コラボレーターには `installation` も返します。承認済みインストールの `revision`・`active`・`transport`・`event_url`・`endpoint_verified_at`・`rate_limit_per_minute` で、編集中の `manifest` とは再承認まで異なる場合があります。配信と受信 URL の検証は `installation` 側の設定を使います。未承認の App では `null` です。詳細には Bot ユーザーの現在の `bot_username` も含まれます。

### コラボレーター

App は、開発者（作成者）と管理者に加えて、**コラボレーター**にも管理を任せられます。

| 役割 | 判定 | できること |
| --- | --- | --- |
| 開発者 | `apps.owner_id` | 承認以外のすべて（App の削除、コラボレーターの追加・削除を含む） |
| 管理者 | ワークスペース管理者 | すべて（承認は管理者だけ） |
| コラボレーター | `app_collaborators` の行 | 設定の編集、承認の申請（承認するのは管理者だけ）、無効化、トークン発行・失効、配信の確認・再送、メトリクス、設定・監査の履歴、Webhook の関連付け |

- コラボレーターにできないのは、**App の削除、コラボレーターの追加・削除（自分を外すことだけはできます）、承認（`install`）**です。所有権の移譲はありません。
- 追加できるのは、停止されていない人間のメンバーです（Bot と開発者自身は不可）。標準 App には付けられません。1 つの App に最大 20 人で、追加は冪等です。
- API: `GET /api/apps/{id}/collaborators`（開発者・管理者・コラボレーター）、`PUT /api/apps/{id}/collaborators/{user}`（追加。開発者・管理者）、`DELETE /api/apps/{id}/collaborators/{user}`（開発者・管理者。コラボレーター本人は自分だけ）。
- 監査履歴（`records/audit`）には `collaborator.added` と `collaborator.removed` が、操作した人（`actor_id`）と対象（`target_user_id`）つきで残ります。すでにいる人の追加と、いない人の削除は記録しません。
- `GET /api/apps` の各行と `GET /api/apps/{id}` は、呼び出した利用者の `can_manage` と `role`（`owner`・`admin`・`collaborator`。管理できなければ `null`）を返します。権限の判定は、バックエンドは `apps::app_role`（一覧の SQL は `ROLE_SQL`）、Web は `appAccess` に集約しています。
- 管理画面の「コラボレーター」から追加・削除します。App の管理画面は Web 専用なので、ほかのクライアントに変更はありません。

### 標準 App

Zoo に同梱する App です。`apps.system_key` に固定の名前が入り（一般の App は `null`）、`GET /api/apps` と `GET /api/apps/{id}` の `system_key` で区別できます。今は `zoobot`（Zoo Bot。リマインダー `/remind`。本体は外部 App として別プロセスで動きます）だけです。ヘルプのコマンドは、zoobot が実装してから manifest に足します（後続の PR。実装していないコマンドを候補に出さないため）。

- **登録**: マイグレーション `20261213020000_zoobot_standard_app` が、Bot ユーザー（ユーザー名 `zoobot`、表示名 `Zoo Bot`）と App を**承認待ち（`pending`）**で作ります。強い scope（`messages:read.addressed`・`messages:write.unjoined` など）をマイグレーションが勝手に承認済みにしないため、管理者が App 管理画面で承認してインストールします。ユーザー名 `zoobot` は予約語で、利用者も一般の App の Bot も使えません。**既に `zoobot` という名前の利用者がいると、マイグレーションは明確なエラーで止まります**（黙って名前を奪いません）。その利用者の名前を変えてから適用し直してください。Bot は承認されるまでメンションできません（承認でトリガー `sync_app_profile` が `bot_mentionable` を立てます）。
- **アイコン**: zoobot のアイコンは Zoo 本体と同じ `frontend/public/icons/icon-192.png`（PWA のアイコン）で、マイグレーション `20261216020000_zoobot_icon` が `apps.icon_url` に相対パス `/icons/icon-192.png` を入れます（Bot ユーザーの `avatar_url` はトリガー `sync_app_profile` が同じ値にします）。外部 URL は使いません。名前・説明・アイコンだけの変更なので、再承認は要らず `revision` と `status` も変えません。`icon_url` が NULL の行だけを更新するので、すでに値があれば上書きしません（標準 App は API から変えられないため、通常は NULL です）。画像は不透明な PNG で、ライト・ダークとも同じ見た目です。クライアントは `/icons/` 配下の相対パスを同じオリジンから読み（Web の `AppAvatar`）、iOS は接続先のサーバーを補います（`Person.resolved(relativeTo:)`）。Android は既存の `timelineImageUrl` が相対パスに接続先を補って表示します（変更なし）。TUI はアバター画像を表示しません。
- **設定**: 名前・説明・アイコン・manifest は Zoo のマイグレーションが管理し、`PATCH /api/apps/{id}` は 403 です。DB のトリガー `apps_keep_system` も、`system_key` のある行の名前・説明・アイコン・manifest・`revision`・`system_key`・所有者・Bot の変更を拒否し（旧 backend の `PATCH` も止まります）、`users_keep_system_bot` が Bot のユーザー名の変更を拒否します。状態（`status`。承認・無効化）は変えられます。manifest を変えるマイグレーションは、同じトランザクションの先頭で `SET LOCAL zoo.system_app_migration = 'on';` としてから、`manifest` を書き換え、`revision` を 1 つ上げ、`status` を `pending` にします（管理者の再承認までは止まります。Atlas はマイグレーションのファイルを 1 トランザクションで流すので、`SET LOCAL` はそのファイルの中だけで効きます）。
- **削除と無効化**: 削除（`actions/delete`）は 403 です（DB のトリガー `apps_keep_system` も、`deleted_at` を入れる更新を、`zoo.system_app_migration` の指定があっても拒否します）。無効化はできます。無効化すると、一般の App と同じく、トークンが失効し、Bot はすべてのチャンネルと DM から外れ、投稿グラントも失効します。再び使うには、`submit` → 承認 → トークンの発行（`actions/token`）が要ります。
- **再承認で資格情報を保つ**: 有効なインストールの scope を**狭めない**（承認済みの scope をすべて含む）manifest を再承認したときは、発行済みの資格情報（と OAuth の code）を失効させません（監査履歴に `install.credentials_kept`）。外部プロセスの Secret を差し替えずに manifest を更新するためです。承認待ちの間は、トークンは使えません。App のトークンで呼ぶ App API（`/api/apps/v1`。OpenAPI の `appBearer`）に期限内のアクセストークンを送ったときと、更新トークンの交換（`POST /api/apps/oauth/token` の `grant_type=refresh_token`）に使用済みでない更新トークンを送ったときだけ、恒久的な拒否（401）と分けて **403 `APP_PENDING_APPROVAL`** を返します（更新トークンは使用済みにしません）。利用者・管理者のトークンで呼ぶ API（App の管理・承認など）の 403 は権限不足で、承認を待っても変わりません。App は資格情報を捨てずに待ち、承認の後に同じ資格情報で使い直せます（期限の切れたアクセストークンは 401 なので、SDK は更新を試み、更新が 403 `APP_PENDING_APPROVAL` になります）。失効・無効化・期限切れの資格情報は、承認待ちでも 401 です。再承認のあと、Bot の資格情報を更新（`grant_type=refresh_token`）すると、足された scope を含む承認済みの scope のトークンになります（一般の App と利用者の委任の資格情報は、元の scope のままです）。scope を狭める再承認では、一般の App と同じく失効させます。投稿グラントは、どの App でも、無効化と `messages:write.unjoined` を外す再承認でだけ失効します。再承認の前に配信したイベントは、これまでどおり未 ACK のものを期限切れにし、イベント文脈にも使えません。
- **資格情報の漏えい**: 標準 App の資格情報を一括で差し替える操作はありません。漏れたときは、`DELETE /api/apps/{id}/credentials/{credential}` で 1 つずつ失効させるか、App を無効化します（無効化すると、Bot はすべてのチャンネルと DM から外れ、投稿グラントも失効します。戻すには上の再承認とトークンの発行が要ります）。
- **レート上限**: インストールの `rate_limit_per_minute` へ、DB の関数 `app_system_rate_limit` が返す `system_key` ごとの値を、トリガー `app_installations_rate_limit` が承認・無効化のたびに入れます（`zoobot` は 600/分。リマインダーが朝にまとまるため。旧 backend の承認でも同じ値になります）。一般の App は列の既定値の 120/分です。管理画面からは変えられません。標準 App を足すときは、マイグレーションで `app_system_rate_limit` を置き換えます。1 時間 30,000 件のイベント上限は一般の App と同じです。
- **無効化から戻したあとの Bot DM**: 無効化で Bot は DM の `channel_user` からも外れるので、前の DM へそのまま投稿すると 404 です。投稿の前に `POST /api/apps/v1/dms` で DM を開き直すと、同じ DM に Bot が戻ります（利用者が `POST /api/dms` で開いた場合も同じ DM になります）。
- **ほかのクライアント**: 承認・無効化・トークンの発行は管理者向けの操作なので、Web の App 管理画面だけにあります。

`zoobot` の manifest:

```json
{
  "scopes": ["messages:read", "messages:write", "messages:read.addressed", "messages:write.unjoined",
             "dm:write", "commands:read", "ui:write", "users:read"],
  "events": ["message.created", "app.mentioned", "command.invoked", "shortcut.invoked",
             "action.invoked", "view.submitted", "home.opened", "user.changed"],
  "dm_enabled": true,
  "transport": "websocket",
  "commands": ["remind"],
  "message_shortcuts": ["remind_me"],
  "command_availability": "workspace"
}
```

### ユーザー代理操作

Appの `redirect_uris` にHTTPSのコールバックURLを登録し、管理者の承認を受けます。ブラウザで次の画面へ誘導します。

```
/apps-authorize?app_id=...&redirect_uri=...&scope=messages%3Awrite&state=...&code_challenge=...&code_challenge_method=S256
```

画面は要求権限と開発者を表示し、本人が許可するscopeを選択します。認可コードは5分間・単回使用で、登録済みの正確なredirect URIとS256 PKCEに紐づきます。本人の画面から許可を取り消せます。OAuth token/revoke APIはJSONを受け付けます。Appクライアントはコールバックで `state` を検証してください。

## API・イベント

外部App用の操作APIは `/api/apps/v1` です。読めない要求（必須項目の欠落、型の誤り、壊れた JSON、Content-Type の誤り、読めないクエリ、未知の項目を拒否する入力の型での未知の項目）は、ハンドラーに届く前でも 400 と JSON の `{"error": …}` を返します（422・415 や本文が文字列の応答にはしません。応答には他の App API と同じく `Cache-Control: private, no-store` が付きます）。未知の項目をどう扱うかは入力ごとに決まっていて、メッセージの作成（`POST /api/apps/v1/messages`）などは、これまでどおり未知の項目を無視します。メッセージ、リアクション、チャンネル操作、DMは人向けAPIと共通の処理を使います。書き込みは既存の `{data,txid}` を返し、プラットフォーム設定・対話APIはJSONを直接返します。メッセージ作成のUUID `id` は冪等キーです。同じ投稿内容の再送は既存メッセージを返し、別の内容・別の投稿者への再利用は409です。なお `POST /api/apps/v1/messages` は `forwarded_message_ids`（メッセージ転送）に未対応で、指定された場合は `400 Bad Request` を返します。

読み取りは `/api/apps/v1/shapes/{shape}` に統一します。対応するshapeは `messages`、`message_reactions`、`channels`、`channel_users`、`users` です。会話データには `channel_id` を指定します。Electricの `offset`、`live`、`subset__*` を使用でき、SDKの `shape()` は認証付きResponseを返します。これはチャットイベント配信とは別の、状態の読み取り・同期APIです。

イベントは業務データと同じDBトランザクションで記録されます。投稿・編集・削除、メンション、リアクション、参加・退出、チャンネル変更、ファイル作成、対話操作、Appのインストール・無効化を扱います。`events` に型を登録します。Bot由来の会話イベントは既定で配信せず、必要な場合だけ `include_bot_events` を有効にします。

配信は最低1回で、厳密な順序は保証しません。イベントIDで重複を排除してください。SDKは同じクライアント内で非同期 `EventStore.has()` を含む処理全体をイベント ID ごとに共有し、同時処理と直近1,000件を重複排除します。再起動をまたぐ排除には `EventStore` を実装し、副作用も冪等にしてください。ACK期限は3秒、失敗時は指数バックオフ（最大1時間）で最大24時間再送します。配信履歴は30日保持し、開発者・管理者が確認・再送できます。

### WebSocket

`transport: "websocket"` を指定します。Botトークンで `/api/apps/v1/socket-ticket` を呼び、30秒・単回使用のチケットで返却先のWebSocketへ接続します。長期トークンはURLに含めません。配信の `delivery_id` と `ack_token` を、`{"ack":"...","ack_token":"..."}` として返します。ACKはその試行に紐づきます。

無効化イベントは接続中のSocketへ最後に配信して切断します。無効化後の新規接続は許可しないため、切断済みSocketへの無効化通知は受信できません。状態の最終確認には管理画面・監査履歴を使ってください。

### HTTP

`transport: "http"` と公開HTTPSの `event_url` を指定します。「接続情報」で署名Secretを取得し、受信側で生本文を検証します。署名 Secret は配信の署名に使うためサーバーが保持しており、開発者・管理者は何度でも再取得できます。取得するたびに監査履歴へ `connection` として記録します。漏えいが疑われる場合は `rotate-signing-secret` で作り直してください。`x-zoo-timestamp` と `x-zoo-signature` は `v1:<timestamp>:<raw body>` に対するHMAC-SHA256です。SDKの `verifySignature` は5分の許容時間も検証します。3秒以内の2xxがACKです。受信例は `examples/echo-bot/http.ts` です。

宛先のDNSを各試行で解決し、公開IPだけを許可します。解決結果をリクエストへ固定し、リダイレクトは追いません。HTTPとWebSocketで配信履歴を共用し、インストールごとに一方を選びます。署名Secretは配信のためDBに保存するので、DB・バックアップへのアクセスを管理してください。

## 対話画面・ファイル・リンク

`GET /api/apps/commands?channel_id=...` は、そのチャンネルで実行可能な承認済みコマンドを `app_id`・`app_name`・`name` の配列で返します。Bot と本人が参加しているチャンネルのコマンドに加えて、`command_availability: "workspace"` の App のコマンドを、本人が見られるチャンネルで返します（[参加していないチャンネルでのコマンド](#参加していないチャンネルでのコマンド)）。通常投稿・スレッド返信で `/` を入力すると補完候補を表示し、同名コマンドはApp名で選択できます。スレッドからも現在のチャンネルでコマンドを実行します。

`commands` に登録したコマンドはチャンネルで `/コマンド 引数` として実行できます。同名コマンドが複数のAppにある場合はApp詳細から選択します。`shortcuts` はApp詳細から実行します。`message_shortcuts` はメッセージのApp操作ボタンから実行でき、対象メッセージのIDをイベントへ渡します。メッセージ用ショートカットには `messages:read` が必要です。`shortcut.invoked` の `data.message` には、対象メッセージの `id`・`channel_id`・`user_id`（投稿者）・`created_at` と、`link`（Zoo の origin からの相対パス。例 `/channels/{channel}?message={id}`）だけが入り、本文は入りません。

対話画面は宣言型の[メッセージ部品](#メッセージ部品)で構成し、任意HTML・JavaScriptを実行しません。メッセージの `components` API（旧名 `blocks`）と、Appホーム・モーダル・本人だけに表示する一時メッセージの `surfaces` APIで共用します。操作はApp・本人・元の画面／メッセージ・チャンネルに紐づきます。

モーダルの起動には対話イベントで受け取る `trigger_id` が必要です。3秒・単回使用で、対象ユーザーとチャンネルを変更できません。イベントの `response_path` は15分・単回使用の非同期応答用で、元のユーザー・チャンネルへの一時メッセージだけを作成できます。どちらの期限も、使った時点に加えて、画面を保存した後・コミットの直前にも今の時刻で確かめます。保存がチャンネルの行などを待つ間に期限を過ぎたときは、期限切れで使ったときと同じ 404 にし、画面を保存せず、`trigger_id`・`response_path` も使っていない状態のまま残します。これらの値は秘密情報として扱ってください。個人向けの画面は共有Shape・オフラインキャッシュへ保存しません。

### 対話イベントの共通の値

`invoke`（コマンド・ショートカット・ホーム・ボタン・送信・選択肢の問い合わせ）で起きるイベントの `data` には、次の値も入ります。

| キー | 内容 |
| --- | --- |
| `actor` | 操作した利用者 `{"id": "...", "is_admin": true}`。`is_admin` はワークスペースの管理者か。App が管理者向けの操作を、Zoo の API で調べ直さずに判断できます（実行時の権限は App 側でも確かめてください） |
| `client_timezone` | 利用者の端末のタイムゾーン（IANA 名。例 `Asia/Tokyo`）。送らないクライアント（Android・iOS・古い Web・0.24.0 より前の TUI）からは `null` です。TUI は 0.24.0 から OS のタイムゾーン（`TZ` かシステムの設定）を送ります。分からないときは送りません。App は既定のタイムゾーンを持ち、`null` のときは利用者に設定を案内してください |
| `client_locale` | 利用者の表示言語（BCP 47。例 `ja`）。送らないクライアントからは `null` です。TUI は表示言語の `ja` を送ります |
| `channel_name` | コマンド・ショートカット・ボタンなどを実行したチャンネルの名前（DM・削除済みは `null`）。`/remind #名前 …` のように、利用者が書いたチャンネル名を、Bot が参加していないチャンネルでも実行したチャンネルと突き合わせるために使います。チャンネルを持たない操作（ホームなど）は `null` です |

クライアントは `POST /api/apps/commands/{name}` と `POST /api/apps/{id}/invoke` の本文に `client_timezone`・`client_locale` を添えます。Web は、コマンドの実行と、すべての種類の `invoke`（ショートカット・ホーム・ボタン・送信・選択肢の問い合わせ）に添えます（端末のタイムゾーンが分からないときは `client_timezone` を省きます）。省略・`null`・空の文字列は「送らなかった」として扱います。サーバーは形（長さと使える文字）だけを確かめ、合わなければ 400 にします。実在するタイムゾーンかどうかは App が確かめてください。

### 参加していないチャンネルでのコマンド

scope `messages:read.addressed` を持つ App は、Bot が参加していない**公開チャンネル**でも、**自分宛てのイベント**だけを受け取れます。非公開チャンネルでは、メンションもコマンドも、Bot を招待（参加）したときだけ動きます。管理者の承認画面には、この scope と下の `command_availability` の警告が出ます。

- **メンション**: 公開チャンネルで Bot がメンションされると、Bot が参加していなくても `app.mentioned` が届きます（`app.mentioned` の購読と `messages:read` も必要です）。メンションは `@ユーザー名` の形だけで、アカウント絵文字の `:@ユーザー名:`（[account-emojis.md](account-emojis.md)）はメンションとみなしません。`@ユーザー名@ホスト` はリモートアカウント宛てで、同じ名前のローカルの Bot には届きません（表示のメンションと同じく、末尾の `.` と `@` は除いて比べます。Bot が参加しているチャンネルでも同じです）。Bot が参加していないチャンネルでは、本文を渡すので、さらに保守的に判定します（`is_addressed_mention`）。**MFM の記法を含む投稿は、参加していない App には届きません**。具体的には、Bot 自身の `@ユーザー名` を除いた本文に、記法を始めうる ASCII の記号（`` ` ``・`<`・`>`・`[`・`]`・`\`・`$`・`*`・`~`・`#`・`:`・`/`・`|`・`{`・`}`・`^`・`=`・`+`・`&`・`%`・`;`・`_`）のどれかを含む投稿（コード、URL、リンク、`<plain>`・`<center>` などのタグ、`$[...]` の関数、引用、数式、ハッシュタグ、絵文字、太字・斜体・取り消し線など）と、行末が「検索」「Search」の投稿（検索の記法）です。この判定は、表示の MFM パーサー（`client-types/src/mfm.rs`）でメンションにならない投稿に一致しないことを、記法の組み合わせのコーパスで突き合わせてテストしています。そのほかの投稿でも、`@` の直前が行頭・空白・`(`・`（`・`「`・`『`・`、`・`。` のときだけ、表示と同じくメンションの文字列（英数字と `._-@` の続く限り）を取り出し、末尾の `.` と `@` を除いたものが Bot のユーザー名全体と一致するときだけメンションとみなします（末尾が `.` のユーザー名は、表示でもメンションにならないので届きません。Web の表示（mfm-js）は末尾の `-` も除き、先頭が `-`・`.` の名前をメンションにしません。表示によって宛先が変わる、末尾が `-` のユーザー名と先頭が `-`・`.` のユーザー名にも、参加していないチャンネルでは届きません）（`**@ユーザー名**` のような装飾の中は、表示ではメンションでも届きません）。届かなかったときは、記法を使わずにメンションし直すか、Bot をチャンネルに追加してください。Bot が参加している間に積まれたメンションも、配信までに Bot がチャンネルを抜けていれば、積んだときにこの判定を満たしたもの（`app_deliveries.mention_addressed`）だけを配信します。投稿した利用者が無効化されたら配信しません。投稿したのがゲストなら、ゲストが今もそのチャンネルのメンバーである間だけ配信します。非公開チャンネルでは、これまでどおり Bot が参加しているときだけ届きます。
- **コマンド・ショートカット・部品の操作**: manifest に `"command_availability": "workspace"`（既定は `"joined"`）を書くと、利用者が見られる公開チャンネル（ゲストは、メンバーである公開チャンネルだけ）で、Bot が参加していなくても、コマンドの一覧・実行、ショートカット、`invoke` を受け付けます。`workspace` には `messages:read.addressed` が必要です（無いと設定の保存が 400）。`joined` では、これまでどおり Bot と利用者の両方が参加しているチャンネルだけです。コマンドの一覧と名前での実行（`/api/apps/commands`）は、`command.invoked` を購読していない App を候補に入れません（同じ名前のコマンドを持つ別の App を妨げません）。購読していない App だけがその名前のコマンドを持つときは、名前での実行は `invoke` と同じく 403 を返します（404 だとクライアントはコマンドではないとみなし、入力をメッセージとして投稿するため）。

次のチャンネルでは、Bot が参加していない限り、サーバーが常に拒否します（一覧に出さず、実行・`invoke` は 404、配信もしません）。

- 非公開チャンネル（Bot を招待すれば、これまでどおり Bot と利用者の両方が参加しているチャンネルとして使えます）
- 暗号化チャンネル（本文やコマンドの文字を App に渡さないため。Web もコマンドを実行しません）。暗号化チャンネルでは、Bot を招待（`e2ee:device` の許可）していても、コマンドの一覧・実行、ショートカット、`invoke` を受け付けず、待っている操作のイベントも配信しません
- 人間同士の DM・グループ DM（Bot との DM は、Bot が当事者なので、これまでどおり使えます）
- アーカイブ済み・削除済みのチャンネル

配信（claim）のときにも、同じ条件を確かめ直します（`app_addressed_access`）。たとえば、操作したゲストがチャンネルを抜けた、メンションを投稿した利用者が無効化された、チャンネルが非公開・暗号化に変わった、App の承認から scope が外れた、といった場合は、未配信のイベントは届きません。対話イベントの配信行には、`invoke` が受け付けたときに求めた scope（コマンドは `commands:read`、ホーム・部品の操作・モーダルの送信・選択肢の要求は `ui:write`、メッセージのショートカットは `messages:read`）を保存し、管理画面からの再送でも今の承認と照らし合わせます。判定には配信の行の `actor_id`（操作した利用者）を使います。Bot が参加しているチャンネルでも、チャンネル内の操作（コマンド・ショートカット・部品の操作・モーダルの送信・選択肢の要求）は、`invoke` と同じく操作した利用者も確かめ直します（無効化されておらず今もメンバーであるか、`app_addressed_access` の条件で見られる公開チャンネルであること）。暗号化チャンネルでは、チャンネルを指定した `home.opened` も配信しません。

この scope は**受け取り**を広げます。あわせて、自分宛てのコマンドへの応答として、次の操作は Bot が参加していなくてもできます。

- `response_path`（`/api/app-responses/{token}`）での一時メッセージと、`/api/app-surfaces` への表示
- チャンネルを指定したモーダル・一時メッセージ（`POST /api/apps/v1/surfaces`）。次の 2 つを満たすときだけです。
  - **今のアクセス条件**（`app_addressed_access`。要求のたびに確かめます）: App が `messages:read.addressed` を持ち、`command_availability` が今も `"workspace"` であること。チャンネルが今も公開で、暗号化・アーカイブ・削除されておらず、DM でないこと。対象の利用者（`user_id`）が停止中でない人間で、ゲストならそのチャンネルのメンバーであること。過去にイベントを配信したかどうかは、この条件に含みません。
  - **根拠になる配信済みのイベント**: 一時メッセージは、`context` に `{"event_id":"…"}` を付けます。その利用者がそのチャンネルで起こし、このインストールに初めて配信してから 15 分以内の `command.invoked`・`shortcut.invoked`・`action.invoked`・`view.submitted`・`app.mentioned` のイベントです（投稿許可の `grant_id` は表示の根拠にならず 400）。モーダルは、これまでどおり `trigger_id`（その利用者とチャンネルに結び付き、3 秒・単回使用）で確かめます。ホームはチャンネルを持たないので、Bot が参加していないチャンネルの `channel_id` を付けると 404 です。
  - 根拠をアクセス条件より先に確かめ、根拠が無い要求と条件を満たさない要求は、チャンネルが公開・非公開・暗号化のどれでも、存在しなくても、同じ 404 にします。

参加していないチャンネルへの通常の投稿には、下の `messages:write.unjoined` が要ります。メッセージの読み取りは、引き続き Bot の参加が必要です。

### 参加していないチャンネルへの投稿

scope `messages:write.unjoined`（`messages:write` も必要。無いと manifest の保存が 400）を持つ App は、Bot が参加していない**公開チャンネル**に、Bot のトークンで投稿できます。承認画面には、この scope の警告が出ます。ユーザー代理トークンでは使えません。本人が参加していないチャンネルへの `context` 付きの要求は 403 です（本人が参加しているチャンネルでは、これまでどおり本人として投稿し、`context` は使いません）。

投稿・編集・部品の差し替えには、毎回、本文に `context` を付け、次のどちらか一方だけを指定します。`context` を省いた要求は、これまでどおり Bot が参加していないチャンネルとして 404 です。`context` に両方を指定したとき、`{}` のとき、ID が UUID でないときは 400、別のチャンネルや別の App のものは 404 です。UUID は大文字などの表記でも、小文字のハイフン区切りにそろえて照合します。

| `context` | 根拠 | 期限・回数 | 投稿制限の対象 |
| --- | --- | --- | --- |
| `{"event_id":"…"}` | 同じチャンネルで配信された `command.invoked`・`shortcut.invoked`・`action.invoked`・`view.submitted`・`app.mentioned` | 最初の配信（claim）から 15 分、1 イベントにつき投稿・編集・部品の差し替えの合計 3 回 | イベントを起こした利用者 |
| `{"grant_id":"…"}` | `POST /api/apps/v1/post-grants` で作った投稿許可 | 400 日。回数の上限なし | 許可を作った利用者 |

- **イベントの期限**: 最初に配信キューから取得した時点で 15 分の計測が始まります。送信直前の再確認で配信が見送られても、自動・手動の再送で期限は延びません。期限を過ぎた場合は利用者が操作をやり直してください。
- **投稿許可**: `POST /api/apps/v1/post-grants` に `{"event_id":"…"}` を送ると、そのイベントのチャンネルだけを対象にした許可を作ります。根拠になれるのは、初めて配信してから 15 分以内の `command.invoked`・`shortcut.invoked`・`action.invoked`・`view.submitted` だけです（`app.mentioned` は 403 `APP_CONTEXT_INVALID`）。同じイベントからは同じ許可を返します。`GET /api/apps/v1/post-grants?after=&limit=`（id 順、既定 100 件・最大 200 件、`next_after` で続き）で一覧、`DELETE /api/apps/v1/post-grants/{id}` で取り消します。作成・一覧・取り消しは Bot のトークンだけで、ユーザー代理トークンは 403 です（許可はインストール単位なので、代理トークンに他の利用者の許可を見せない）。作成は App の承認・無効化と直列にし、作成の時点で App が有効で scope があることを確かめ直します。
- **「15 分・3 回」が効く範囲**: 利用者の操作（`command.invoked`・`shortcut.invoked`・`action.invoked`・`view.submitted`）は、1 回で投稿許可を作れます。許可は 400 日、回数の上限なく使えるので、操作を根拠にした投稿では、15 分・3 回の制限は実質的に App の自主的な選択です。この制限が必ず効くのは、投稿許可を作れない `app.mentioned` だけです。投稿許可は利用者の 1 回の操作で成立する設計で、承認画面の警告にもこの点を書いています。
- **件数の上限**: 取り消していない投稿許可は、1 インストールにつき 1,000 件までです（期限切れで、まだ失効の処理をしていないものを含む）。超えると 409 `APP_GRANT_LIMIT`（`limit` に上限）で、要らなくなった許可を `DELETE` で取り消すと作れます。同じイベントからの要求は、上限に達していても既存の許可を返します。上限は、App を無効にしたときや scope を外したときに一括で取り消す行数の上限にもなります。
- **期限切れと削除**: 期限（400 日）を過ぎた許可は、毎分の保守処理が取り消し済みにします（1 回 1,000 件まで。上限の枠もここで空きます）。取り消しから 30 日を過ぎた許可は削除し、その `grant_id` は 403 `APP_GRANT_REVOKED` ではなく 404 になります。
- **投稿制限**: Bot ではなく、上の表の利用者で `posting_policy` などの投稿制限を確かめます（403 `POSTING_RESTRICTED`）。その利用者が Bot・停止中のときや、ゲストがチャンネルのメンバーでなくなったときは 403 `APP_CONTEXT_USER_FORBIDDEN` です。
- **通知**: 本文の `@channel`・`@here` は、Bot が参加しているチャンネルへの投稿と同じように、チャンネルのメンバーへの通知になります。`@channel`・`@here` だけを制限する設定は無く、投稿できるかどうか（上の投稿制限）だけで決まります。通知を出したくない App は、本文に書かないでください。
- **対象のチャンネル**: 公開チャンネルだけです。非公開チャンネル・DM・グループ DM は 403 `UNJOINED_CHANNEL_UNSUPPORTED`、暗号化チャンネルは 403 `E2EE_APPS_FORBIDDEN`、アーカイブ済みは 400、削除済みは 404 です。判定は書き込みのたびに、チャンネルの行をロックしてから行います。期限は、そのロックを待った後の時刻で判定します。トークン（失効・期限・App とインストールの状態・scope・トークンの利用者や Bot の停止）、文脈（期限・投稿許可の取り消し）、チャンネル、文脈の利用者（停止・ゲストの所属）も、受け付けと同じ判定で、書き込みのトランザクションの中の最後の書き込みの文の後、コミットの直前に今の時刻で確かめ直します（行のロックのほか、投稿の更新でトリガーがスレッドの親の行をロックするなど、書き込みの文の中でも待つことがあるため）。投稿（スレッドへの返信を含む）・編集・部品の差し替え・削除・再送・投稿許可の作成と取り消しのどれも、ロックを待つ間に失効したトークンでは書き込まず 401 に、待つ間にイベント文脈が 15 分を過ぎたら 403 `APP_CONTEXT_EXPIRED`（投稿許可の期限切れは 403 `APP_GRANT_REVOKED`）にして、投稿・監査・使用回数を変えません（再承認・失効の処理とは直列にしません）。誤りが重なったときは、資格情報の失効（401）、チャンネルの削除（404）、文脈・チャンネルの種類（403）の順に返します（Bot 自身の投稿の削除でも、削除済みのチャンネルは非公開でも 404 です）。イベントの使用回数の行を待つ間に期限が過ぎたときは、上限（403 `APP_CONTEXT_LIMIT`）ではなく、待たずに送ったときと同じ 403 `APP_CONTEXT_EXPIRED` です。イベントの 15 分は、そのインストールへの配信の順番待ちを終えて初めて配信した時刻から数えます。再承認は古いトークンを失効させると同時に承認より前のイベントを使えなくするので、そのときは 401 で、資格情報を更新すべきことが分かります。チャンネルが暗号化されると（暗号化は戻せません）、そのチャンネルの投稿許可は使えなくなります。非公開にしたチャンネルを公開に戻すと、取り消していない投稿許可は再び使えます。
- **編集・部品**: `PATCH /api/apps/v1/messages/{id}` と `POST /api/apps/v1/messages/{id}/components`（`/blocks`）でも、本文に同じ `context` を付けます。自分の投稿だけが対象です。投稿先が非公開・暗号化に変わった後の編集も、投稿と同じ 403（`UNJOINED_CHANNEL_UNSUPPORTED`・`E2EE_APPS_FORBIDDEN`）です。削除はチャンネルと投稿の行をロックしてから確かめ直すので、非公開化・暗号化と重なっても同じ 403 になり、同じ投稿の同時の削除は 1 件だけが成功します（もう一方は 404。監査も 1 件）。部品の差し替えを待つ間に投稿が削除されたときは 404 で、使用回数も監査も残りません。
- **再送**: `id` を指定した再送でも、保存済みの投稿を返す前に、チャンネルの状態と `context` を、保存済みの投稿の照合と同じトランザクションで確かめ直します（使用回数は数えません）。同時に送った同じ ID の投稿が一意制約で競合したあとの読み直しも同じです。同じ ID の要求が重なり、先にコミットした要求がイベントの最後の 1 回を使ったときも、後続の要求は `APP_CONTEXT_LIMIT` にせず、同じ照合で保存済みの投稿を返します（別の ID の新しい投稿は、これまでどおり 403 `APP_CONTEXT_LIMIT`）。そのため、チャンネルが暗号化された後や、イベント文脈の期限（15 分）を過ぎた後の再送は、投稿済みでも 403 になります。削除（`DELETE /api/apps/v1/messages/{id}`）には `context` は不要で、この scope があれば自分の投稿を消せます。投稿先が非公開・暗号化に変わった後は、削除も投稿と同じ 403（`UNJOINED_CHANNEL_UNSUPPORTED`・`E2EE_APPS_FORBIDDEN`）です。
- **存在を隠す**: Bot が参加していないチャンネルの他人の投稿、削除済みの投稿、存在しない投稿、Bot が見られないチャンネルの投稿への編集・部品の差し替え・削除は、`context` の有無や形（`{}`・UUID でない ID などの 400 になる形を含む）、トークンの scope（`messages:write.unjoined` の有無）に関わらず、どれも同じ 404（同じ文言）です。投稿者と削除の状態を、`context` と scope より先に確かめます。投稿でも、`context` が投稿先を指さない要求は、チャンネルが存在しない・削除済み・非公開・暗号化・別の公開チャンネルのどれでも同じ 404 です。チャンネルの状態に応じた理由（403）を返すのは、Bot 自身の投稿と、`context` がそのチャンネルを指すときだけです。Bot 自身の投稿の削除も、アーカイブ済みのチャンネルでは、投稿・編集と同じ 400 です（Bot がチャンネルの作成者で、参加したままでも消せません。投稿も監査も変えません）。
- **期限切れ・取り消し**: イベントの期限切れや、App を承認し直す前のイベント（承認が App の行を書き換えた時刻 `authorized_at` より前に配信したもの。時刻はトランザクションの開始ではなく書き換えた時点の `clock_timestamp()`）は 403 `APP_CONTEXT_EXPIRED`、3 回を超えると 403 `APP_CONTEXT_LIMIT`、取り消し・期限切れの許可は 403 `APP_GRANT_REVOKED` です。承認から `messages:write.unjoined` を外す、App を無効にする、のどちらでも、その App の投稿許可はすべて取り消されます。scope を残したまま承認し直したときは、許可は残り、承認前のイベントだけが使えなくなります。
- **ワークスペースの設定**: 管理者は設定の「App」で、参加していないチャンネルへの投稿を止められます（`GET`/`PATCH /api/workspace/app-settings` の `unjoined_posts_enabled`、既定は許可）。止めている間は 403 `UNJOINED_POSTS_DISABLED` です。投稿済みのメッセージの削除はできます。設定を変えると、変えた管理者と時刻を `workspace_audit_log`（`app_settings.unjoined_posts enabled:true|false`）に残します。今と同じ値を送ったときは記録しません。この記録は消しません。設定の行のロックを待つ間に、変えようとした管理者が停止されたり管理者でなくなったりしたときは、コミットの前に 403 にして、設定も記録も変えません。
- **監査**: 投稿・編集・部品の差し替え・削除と、投稿許可の作成・取り消しを、App の監査ログ（`app_audit_log`）に `unjoined.` で始まる action で残します（`unjoined.posted`・`unjoined.edited`・`unjoined.components`・`unjoined.deleted`・`unjoined.grant_created`・`unjoined.grant_revoked`）。操作主体は上の表の利用者（削除と取り消しは Bot）で、`unjoined.posted event:… channel:…` のように根拠とチャンネルを記録します（取り消しも `unjoined.grant_revoked grant:… channel:…`）。削除の記録は削除と同じトランザクションで書きます。取り消しの記録は、取り消していなかった許可を取り消したときだけ書き、期限切れの失効は記録しません。
- **監査の表示と保持**: AppConsole の「監査履歴」（`GET /api/apps/{id}/records/audit`）は管理操作だけを新しい順に 100 件表示し、投稿の記録は別の一覧「参加していないチャンネルへの投稿の記録」（`?category=posts`、新しい順に 100 件、続きは最後の行の `created_at`・`id` を `before_at`・`before_id` に渡す keyset）に出します。投稿の記録がどれだけ増えても、管理操作の履歴は押し出されません。投稿の記録は、利用者の操作の回数に比例して増えるので、作成から 90 日で消します（毎分の保守処理、1 回 1,000 件まで）。管理操作の記録は消しません。

**通知を出さない投稿**: `POST /api/apps/v1/messages` に `"silent": true` を付けると、通知を送りません。Bot と人間 1 人だけの DM に限ります（Bot 同士の DM などそれ以外は 403 `SILENT_TARGET_UNSUPPORTED`）。

メンションやコマンドに答える方法は、`messages:write.unjoined` を使う、Bot との DM（`dm:write`）を使う、Bot をチャンネルに追加する、のいずれかです。

ファイルはS3互換ストレージを使用します。`APP_S3_ENDPOINT`（HTTPS origin）、`APP_S3_BUCKET`、`APP_S3_REGION`、`APP_S3_ACCESS_KEY_ID`、`APP_S3_SECRET_ACCESS_KEY` を設定します。バケットを非公開にし、ブラウザからPUTする場合はZoo origin・PUT・Content-Type・If-None-MatchをCORSで許可します。アップロードは5分、ダウンロードは60秒の署名付きURLです。25 MiBまでで、サイズ・Content-Type・上書き禁止条件を署名します。アップロード後にcomplete APIが実サイズを確認します。未完了オブジェクトはバケットのライフサイクルルールで削除してください。

Appは完了済みファイルを自分のメッセージへ添付できます。ダウンロード時に現在の閲覧権限を確認し、添付として配信します。

`link_domains` に登録したドメインのリンクを `link.shared` で受け取り、`unfurls` APIでリンクの展開を設定できます。本文は `{"url":"…","components":[…]}`（メッセージ部品）か `{"url":"…","blocks":[…]}`（Slack Block Kit）です。旧形式の `{"url":"…","card":{…}}` も受け付けます。展開には操作部品（`custom_id` のある部品）を置けません。Zooは任意のリンク先を取得しません。展開には提供Appを表示します。


## メッセージ部品

App のメッセージ・ホーム・モーダル・一時メッセージ・リンクの展開は、**メッセージ部品**で作ります。構造と JSON は [Discord Components V2](https://discord.com/developers/docs/components/reference) と同じです（数値の `type` と Discord のフィールド名）。Slack Block Kit の `blocks` も受け付け、同じ部品に変換します。受信 Webhook も同じ部品に変換します（[Webhook](webhooks.md)）。

### 送り方

| API | 用途 |
| --- | --- |
| `POST /api/apps/v1/messages/{id}/components`（旧名 `/blocks`） | 自分が投稿したメッセージに部品を付ける。`messages:write` と投稿の所有者であることが必要 |
| `POST /api/apps/v1/surfaces` | ホーム・モーダル・一時メッセージ（`ui:write`）。`components`（と `flags`）か `blocks` を渡す |
| `POST /api/app-responses/{token}` | イベントの `response_path` に一時メッセージを返す |
| `POST /api/apps/v1/messages/{id}/unfurls` | リンクの展開（`links:write`） |
| `POST /api/apps/v1/options/{request_id}` | external select の選択肢を返す（下の「選択肢の問い合わせ」） |
| `GET /api/apps/v1/uploads/{id}/download` | モーダルで利用者が送ったファイルを取得する（下の「ファイルの送信」） |

本文は次のどれかです。形式は自動で見分けます。`"format": "discord" | "slack" | "legacy"` で明示もできます。

- **Discord**：`{"flags": 32768, "components": [...]}`。`type` は数値でも Discord の名前（`"container"` など）でもよく、保存と応答では数値になります。
- **Slack**：`{"blocks": [...]}`（Block Kit）。select の選択肢は部品の上限の 25 件までです（26 件以上は 400）。対応はブロック・要素ともに [Webhook の部品の一覧](webhooks.md#部品の一覧)と同じです。App API では、知らないブロックや要素は 400 にします（Webhook では文字だけ残します）。
- **旧形式**：`[{"type":"text"|"card"|"button"|"input"|"select", ...}]`。廃止予定です。受け付けますが、応答に `Deprecation: true` ヘッダーを付けます。旧形式の入力には旧形式の上限（50 件、text は各 4,000 文字、ラベルは 200 文字）を使い、部品の上限（部品の数・文字数の合計・ラベルの長さ）では 400 にしません。部品に変換すると欠ける select（選択肢が 25 件を超える、または 100 文字を超える）だけは 400 にします。

`flags` に `32768`（IS_COMPONENTS_V2）を立てると、本文（`content`）を表示せず部品だけを表示します（クライアントの描画は Zli-UoA/zoo2#600 から。それまでは本文だけを表示します）。立てなければ、本文の下に部品を表示します。部品を付けたとき本文が空か、前の部品から作った代わりの文字のままなら、新しい部品の文字から作った代わりの文字を本文に入れます（通知・検索・TUI 用）。アプリが書いた本文は変えません。部品を付けるときは、本文も通知に適した文に更新してください。

`text_display.content` などの文字は zoo の MFM（[MFM 対応表](mfm.md)）です。Discord markdown の `-#`・`||…||`・`<t:…>` は MFM に直します（[記法](webhooks.md#記法テキストの書き方)）。利用者の入力など信頼できない文字は、SDK の `plain()` で囲んでください。

### 部品

Discord の部品（1〜14、17〜19、21〜23）と、Slack にしかない部品（zoo 独自の 1000 番台）を使えます。

| type | 部品 | 置ける場所 |
| --- | --- | --- |
| 1 | Action Row（ボタン 1〜5 個と overflow、または select などを 1 つ） | 直下、Container |
| 2 | Button（style 1〜5。5 はリンク。zoo 独自の `value`・`confirm`） | Action Row、Section の横、Card、表のセル |
| 3、5〜8 | String / User / Role / Mentionable / Channel Select | Action Row、Section の横、Label |
| 4 | Text Input（zoo 独自の `format`：`number`・`email`・`url`・`rich`、`min_value`・`max_value`・`decimal`） | Label |
| 9 | Section（Text Display 1〜3 個と、横に Thumbnail・Button・select など） | 直下、Container |
| 10 | Text Display | 直下、Container、Section |
| 11 | Thumbnail | Section の横 |
| 12 | Media Gallery（1〜10 枚） | 直下、Container |
| 13 | File（App のメッセージでは、そのメッセージに添付した `attachment://名前` だけ） | 直下、Container |
| 14 | Separator | 直下、Container |
| 17 | Container（`accent_color`、`spoiler`。zoo 独自の `title`・`subtitle`・`collapsible`・`collapsed`） | 直下 |
| 18 | Label（入力欄の見出し） | 直下、Container |
| 19 | File Upload | Label |
| 21、22、23 | Radio Group、Checkbox Group、Checkbox | Label、Action Row |
| 1000 | 未対応の部品（Webhook・Slack 取り込みで、知らない部品の文字を残したもの） | どこでも |
| 1001 | External Select（入力に合わせて選択肢をアプリに問い合わせる） | Action Row、Section の横、Label |
| 1002 | Overflow（「…」メニュー） | Action Row、Section の横 |
| 1003、1004、1005 | Date / Time / DateTime Picker | Action Row、Section の横、Label |
| 1008 | Video | 直下、Container |
| 1009 | Table（`header` で見出し行、`page_size`、セルにボタン） | 直下、Container |
| 1010 | Alert（`level`） | 直下、Container |
| 1011、1012 | Card、Carousel（Card を 1〜10 枚） | 直下、Container |
| 1013 | Chart（pie・bar・area・line） | 直下、Container |
| 1014 | Grid（1〜5 行 × 1〜3 個。Slack の layout） | 直下、Container |
| 1015、1016 | Plan、Task Card | 直下、Container |

上限：部品の数は入れ子を含めて 40（ホームとモーダルは 100）、文字の合計は 4,000（ホームは 8,000）、JSON は 64 KB、`custom_id` は 1〜100 文字で文書の中で重複しません。画像・動画・リンクの URL は `https://` だけです。リンクの展開には操作部品を置けません。

SDK（`sdk/src/components.ts`）に型とビルダー（`container()`・`textDisplay()`・`button()` など）があります。

```ts
await zoo.setComponents(id, message([
  container([textDisplay("**Deploy** complete"), actionRow([button("Retry", "retry", { style: 1 })])], "#2da44e"),
]));
```

### 操作とイベント

利用者がボタンを押す・select で選ぶと `action.invoked`、モーダルやホームの送信で `view.submitted` が届きます。Label の中の入力欄は、選んだときには送らず、送信でまとめて送ります。メッセージに Label があると、モーダルと同じく下に「送信」ボタンが付き、押すと `view.submitted` が届きます（`data.message_id` が入ります）。`data` は次の値を持ちます。

| キー | 内容 |
| --- | --- |
| `custom_id`（と、旧名の `action_id`） | 操作した部品の `custom_id` |
| `component_type` | 操作した部品の type |
| `values` | `custom_id` ごとの値。select・checkbox group は配列（1 つでも配列）、radio group・ボタンの `value`・入力欄は文字列、checkbox は真偽値、datetime picker は UNIX 秒、user / channel select は zoo の ID の配列 |
| `trigger_id`、`response_path` | モーダルを開く、一時メッセージを返すための値（下を参照） |

サーバーは、値が選択肢の中にあるか、個数が `min_values`〜`max_values` に収まるか、送信で `required` の入力が空でないか、`format` に合うかを確かめ、合わなければ 400 にします。押せない状態（`disabled`）の部品とリンクボタンは操作できません。Label の中の `disabled` の欄も、クライアントは変更させず、初期値のまま送ります。

### ファイルの送信（file upload）

モーダルの File Upload（19）では、利用者がそのチャンネルに添付としてファイルを上げ、送信の `values[custom_id]` に添付の ID の配列が入ります。サーバーは、送信した本人がそのチャンネルに上げ、まだ投稿に付けていない添付かを確かめます。アプリは送信から 1 日のあいだ、`GET /api/apps/v1/uploads/{添付の ID}/download`（`ui:write`）で、60 秒有効のダウンロード URL を受け取れます。

ファイルはチャンネルに上げるので、File Upload はチャンネルのある画面（`channel_id` を付けたモーダル・一時メッセージ、メッセージ）でだけ使えます。ホームと、`channel_id` のないモーダルに置くと、`POST /api/apps/v1/surfaces` は 400 を返します。

### 選択肢の問い合わせ（external select）

External Select（1001、Slack の `external_select`）は、利用者の入力に合わせて選択肢をアプリに問い合わせます。

1. クライアントが `invoke` の `kind: "options"`（`values.query` に入力）を送ると、アプリに `options.requested` イベントが届きます。`data.request_id` と、入力を入れた `data.values.query` を持ちます。
2. アプリは 1 分以内に `POST /api/apps/v1/options/{request_id}` に `{"options":[{"label":"…","value":"…"}]}` を返します。Slack 形式（`{"text":{"type":"plain_text","text":"…"},"value":"…"}` と `option_groups`）も受け付けます。最大 100 件です。
3. クライアントは `GET /api/apps/{app_id}/options/{request_id}` で選択肢を受け取ります。サーバーはアプリの応答を最大 3 秒待ち（150 ms ごとに最大 20 回確かめて止めます）、応答がなければ `{"options":null}` を返します。クライアントは入力が変わったときだけ問い合わせ直します。

### 移行

旧形式の `messages.card`（Webhook と Slack 取り込みのカード）と `messages.app_blocks`（旧 Block）は、`messages.components` に移しました。

- 新しい書き込みは `components` に入ります。旧形式の入力（旧 Block 一覧、`card` の展開）は、移行前のクライアントのために旧列（`app_blocks`、`app_link_unfurls.card`、`app_ui.document.blocks`）にも同じ内容を書きます。旧列は後のマイグレーションで消します。
- 既存の行は `zoo_components_backfill` で移します。旧列と `app_ui` の文書の `blocks` は残すので、移行前のクライアントでも今までどおり表示・操作できます。旧データから作った部品は、部品の上限（数・文字数）を超えることがあります。クライアントは上限を超えた文書もそのまま表示します（上限は書き込みの検証だけに使います）。旧形式の select で、選択肢が 25 件を超えるものや 100 文字を超えるものは、変換すると欠けるので移さず、旧形式のまま残します（件数を出力します）（既定は dry-run。`--apply` で書き込み、変更前後を JSON Lines で標準出力に出します。`--restore <file>` で戻せます）。暗号化チャンネルの行は移しません。
- 移す前の行は、クライアントが旧列を読んで同じ形に変換して表示します。

## 既存Webhookと移行

既存のWebhookユーザーは、同じIDを持つ通知専用Appへ移行します。Webhookの受信仕様はSlack互換形式へ変更します。送信元のURLと本文形式の更新手順は [Webhook設定](webhooks.md) を参照してください。既存の投稿者・投稿ID・保存済み通知カードは保持します。削除済みのBotも過去ログの表示用に残します。同じ名前という理由では統合しません。

新しいWebhookも通知専用Appを使います。設定名とAppの表示名は独立しています。「投稿Appを変更」から、自分が管理する通知専用Appを複数のWebhookで共有できます。既存メッセージの投稿者IDは書き換えません。最後のWebhookを削除したAppは無効化し、過去のプロフィールは保持します。

通知専用Appの管理権限は従来のチャンネルWebhook権限を維持し、会話の読み取りやDMの権限を与えません。会話機能への拡張には管理者の承認が必要です。GitHub 専用の受信口と環境変数設定は削除しました。GitHub 連携は Bot アプリとして実装します。共通 Webhook の仕様は [Webhook設定](webhooks.md) を参照してください。

## 配信プロセス（zoo-dispatcher）

HTTP App へのイベント送信は、backend から独立した `zoo-dispatcher`（`zoo_dispatcher` バイナリ。backend と同じイメージに入っています）に分けて動かせます。外向きの HTTP 送信を 1 か所に集め、API と配信の障害・スケールを切り離すためです。

| 環境変数 | 対象 | 内容 |
|---|---|---|
| `DATABASE_URL` / `POSTGRES_*` | dispatcher | 接続先。LISTEN を使うため、トランザクションプールのプーラーを経由しない直接接続にする（経由しても配信は 3 秒ポーリングで動く） |
| `DB_MAX_POOL_SIZE` | dispatcher・backend | DB 接続プールの上限（未設定なら 10）。以前はドライバの既定（論理 CPU 数 × 2）で、CPU の limit が無い Pod ではノードの CPU 数で決まっていた。不正な値は警告を出して既定値になる。`http_pass` は最大 8 インストール × 16 件の claim を同時に出すので、Postgres の `max_connections` が小さい環境では絞る。LISTEN 用の接続はこのプールの外で、dispatcher は 1 本（`app_delivery`）、backend は最大 2 本（`zoo_call_events` と `home_timeline`。`home_timeline` はホーム通知が一度でも購読されると開き、購読者がいなくなってもプロセスが終了するまで維持する。backend ごとに共有され、購読者の数では増えない）。backend の HTTP 配信（`APP_HTTP_DELIVERY_WORKER`）はポーリングで、`app_delivery` を LISTEN しない。プールの上限は DB の総接続数ではない |
| `DISPATCHER_PORT` / `DISPATCHER_HOST` | dispatcher | `/healthz`・`/metrics` の待ち受け（既定 8081 / 0.0.0.0）。配信ループが終わると `/healthz` は 503 を返す。不正な値・`0`・解決できないホスト・使用中のポートは、配信を始める前に起動エラーになる。Kubernetes で Service 名を `dispatcher` にすると `DISPATCHER_PORT=tcp://…` が注入されて起動エラーになるので、Deployment に `enableServiceLinks: false` を付ける |
| `DISPATCHER_TOKEN` | dispatcher・backend | 内部 API の共有トークン。dispatcher 側が未設定なら内部 API は無効 |
| `DISPATCHER_URL` | backend | challenge 検証を委譲する dispatcher の URL。未設定なら backend が自分で送る |
| `APP_HTTP_DELIVERY_WORKER` | backend | `false` で backend の HTTP 配信と配信履歴の削除を止める（API 側の期限切れ削除は止まらない） |

**ローカルで動かす**: `make db-up && make migrate` のあと、別々のターミナルで `APP_HTTP_DELIVERY_WORKER=false make backend-dev` と `make dispatcher-dev` を実行します。challenge 検証も dispatcher 経由にするには、**両方に同じトークン**を渡します（dispatcher 側が未設定だと内部 API が無効のままで、検証は 503 になります）。例: `DISPATCHER_TOKEN=dev-token make dispatcher-dev` と、`DISPATCHER_URL=http://127.0.0.1:8081 DISPATCHER_TOKEN=dev-token APP_HTTP_DELIVERY_WORKER=false make backend-dev`。分離しない場合は従来どおり `make backend-dev` だけで配信まで動きます。

**本番の移行順**:

1. インフラ側で DB ロール `zoo_dispatcher`（`LOGIN`、パスワード付き）を先に作る（アプリ用ロールにはロールを作る権限がないため。下の「DB ロール」の節を参照）。
2. マイグレーションを適用する（NOTIFY トリガーと配信用ロールの権限。どちらも追加のみで、旧 backend のまま動く）。
3. dispatcher を起動して確認する。(a) `/healthz` が 200 を返す。(b) テスト用の App に、複数件（たとえば 10 件以上）のイベントを続けて流し、dispatcher の `zoo_dispatch_attempts_total` が増える、または dispatcher のログに `App event claimed` が出る（この間は backend のワーカーも配信しているので、1 件だけだと backend が先に配信して dispatcher の値が増えないことがある。配信が無い時間帯も増えない）。`zoo_dispatch_queue_depth` は、backend のワーカーも配信している間は滞留がもともと少ないので、確認には向かない。この間、backend のワーカーと dispatcher が同時に動くが、`FOR UPDATE SKIP LOCKED` とインストール単位の advisory lock により同じ配信を二重に取らない。
4. backend に `APP_HTTP_DELIVERY_WORKER=false` を設定して再起動する。
5. （任意）`DISPATCHER_URL` と `DISPATCHER_TOKEN` を設定し、challenge 検証を dispatcher に移す（トークンを持つ dispatcher を先に出し、そのあとに backend へ設定する。逆だとその間 challenge 検証が 503 になる）。
6. （任意）インフラ側で backend の外向き通信を絞る。**5 を済ませ、dispatcher 経由で検証できることを確かめてから行う**（5 が無いと challenge 検証は backend が自分で送ろうとして失敗する。`DISPATCHER_URL` と `DISPATCHER_TOKEN` は片方だけだと設定なし扱いで backend が送る）。ただし backend は App の配信先以外にも外へ出る（ActivityPub の配送・取得、Web Push、S3、OIDC）ので、「dispatcher だけが外へ出る」状態にはできません。NetworkPolicy は宛先の用途（App の配信先か、ActivityPub か）を区別できないので、塞ぐなら、backend に必要な宛先（ActivityPub の連合先、Web Push のサービス、S3、OIDC）を許可リスト（FQDN ポリシーが使える CNI なら FQDN、そうでなければ egress プロキシ）で持つ形になります。連合先は事前に決まらないため、実質的には App の配信先だけを選んで塞ぐことはできず、この手順は連合を使わない構成向けです。

**戻し方と障害時**: backend の `APP_HTTP_DELIVERY_WORKER` は起動時に読むので、外して**再起動**すれば backend が配信を再開します。手順 5 まで進めた環境では `DISPATCHER_URL`（と `DISPATCHER_TOKEN`）も外してください（そうしないと challenge 検証は dispatcher に委譲されたままで、dispatcher が 0 台の間は 503 になります）。手順 6 まで進めた環境では、さらに外向きの許可も元に戻してください（そうしないと backend の配信は外へ出られず失敗し、`attempts` と `available_at` を消費します）。dispatcher が 0 台でも API は動き、配信はキューに溜まり、dispatcher が戻れば送られます。例外が 2 つあります。

- 手順 5 のあとに dispatcher が 0 台だと、`actions/verify-endpoint` は 503 を返します（backend 自身には切り替えません）。
- 配信には有効期限（作成から 24 時間）があり、それを過ぎた配信は取り直されず、`zoo_dispatch_queue_depth` にも数えられません。24 時間を超えて dispatcher を止めないでください（配信履歴の削除も止まります。API 側の期限切れ行の削除は backend が続けます）。期限切れの配信は、App の開発者・管理者が `POST /api/apps/{id}/deliveries/{delivery}/retry`（期限を 24 時間延ばして送り直す）で再送でき、`/api/apps/metrics` では `failed` に数えられます。
- API は未 ACK の配信を期限順に 256 件ずつ確認し、期限切れの配信と削除済み投稿の配信を取得対象から外します。履歴は残ります。投稿が残っている場合、自然に期限が切れた配信は手動再送で取得対象に戻ります。投稿が削除されている場合、手動再送で期限を更新しても元の投稿は配信されません。再送時にも現在の公開状態と権限を確認します。削除通知に本文は含めません。メタデータだけを削除した場合、投稿が残っていて `metadata:read` が有効な間は `message.metadata_deleted` に `previous_metadata` を含めます。暗号化投稿の削除通知は [E2EE の契約](e2ee.md) に従い、暗号文を null にします。

配信は at-least-once で順序保証なし、署名は従来どおり `v1:<timestamp>:<raw body>` の HMAC-SHA256 です。dispatcher は SIGTERM を受けると、新しいリースを取らなくなり（実行中のバッチも、送信枠の待ちの後も claim の前に打ち切ります）、取得済みの送信を最大 8 秒待ちます（Pod の `terminationGracePeriodSeconds` はこれより長くしてください）。待ちきれなかった配信は HTTP のリース（5 秒。送信の 3 秒タイムアウトに ACK の余裕を足したもの）が切れますが、再送は失敗時のバックオフ（試行回数に応じて 2 秒から最大 1 時間）が明けてからです。

**監視**: `/metrics` に `zoo_dispatch_attempts_total{result,status_class}`、`zoo_dispatch_latency_seconds`（作成から ACK まで）、`zoo_dispatch_queue_depth`、`zoo_dispatch_oldest_pending_seconds`、`zoo_dispatch_circuit_open{host}`（開放中の上位 20 件）、`zoo_dispatch_circuit_open_hosts`（開放中のホスト数）があります。ブレーカーの状態はプロセスごとなので、`zoo_dispatch_circuit_open` と `zoo_dispatch_circuit_open_hosts` を複数レプリカで集計するときは `sum` にせず `max` にしてください（同じホストを複数のレプリカが数えて過大になります）。`zoo_dispatch_queue_depth` と `zoo_dispatch_oldest_pending_seconds` は DB 全体の値で、各レプリカが同じクエリで 15 秒ごとに計測するので、複数台の集計は `sum` にせず、`zoo_dispatch_queue_depth` は `max`（または `avg`）、`zoo_dispatch_oldest_pending_seconds` は `max` にしてください（計測に失敗したレプリカは警告 `Queue metrics refresh failed` を出して前回の値のままです）。`zoo_dispatch_latency_seconds` のバケットは配信の有効期限（24 時間）に合わせて 24 時間まであります。手動で再送した配信は作成時刻から数えるので、24 時間を超えて `+Inf` にだけ入ることがあります（`zoo_dispatch_oldest_pending_seconds` も同様）。8081 番は `/metrics` と内部 API（`/internal/verify-endpoint`）を兼ねるので、NetworkPolicy では Prometheus と backend だけに届くようにしてください（内部 API はトークンで守られます）。

## 運用・検証

APIの失敗はHTTPステータスと `error` を返します。Appルートは `private, no-store` を返し、本番プロキシでも保持します。`/api/apps/metrics` は管理者に配信待ち・失敗・再送・最古の待ち時間を返します。`GET /api/apps/{id}/metrics?hours=24` は開発者（と管理者）に、その App の直近 `hours` 時間（1〜720、既定 24）の配信を返します。窓は現在の時間を含む `hours` 個の時間（先頭は時の頭から、末尾は集計途中）で、`hourly` は必ず `hours` 要素です。`totals` は `delivered`（ACK 済み）・`failed`（ACK されないまま期限切れ）・`pending`（窓と無関係に、いま滞留している配信。`app.rate_limited` は除く）・`retried`・`success_rate`（`delivered / (delivered + failed)`、完了分が無ければ `null`）・`oldest_pending_seconds`（`pending` の最古。同じく窓と無関係）・`p50_seconds` / `p95_seconds`（作成から ACK まで）で、`hourly` は 1 時間ごとの `delivered`・`failed`・`pending`・`p95_seconds` です。HTTP と WebSocket の両方を含み、配信上限の通知 `app.rate_limited` は集計に含めません（管理者向けの `GET /api/apps/metrics` は含めるので、滞留に `app.rate_limited` があると `pending` の値がその分だけ違います）。配信履歴から直接集計するため `zoo-dispatcher` が停止していても取得できます（集計には 5 秒の時間制限があり、超えると 503 を返します。`hours` を小さくしても改善しないときは、受信先の停止などで未 ACK の配信が大量に溜まっています（`pending` の走査は `hours` と無関係に全件を読みます）。手元の計測では、窓に 30,000 行ある App で `hours=24` が約 0.1 秒、`hours=720` が約 1 秒でした。行数にほぼ比例するので、窓に十数万行を超える App の長い窓は制限に当たります）。ログはevent IDとdelivery IDで追跡でき、本文やSecretを記録しません。

検証コマンドは `make test-unit`、`make test-e2e`、`make frontend-check`、`make frontend-test`、`make sdk-check`、`make sdk-test` です。S3接続先の実運用検証は、対象バケットに対してアップロード・complete・ダウンロードを実施してください。

## Slack イベントの対応範囲

公式一覧との全件対応・例外理由は [Slack イベント対応表](slack-event-coverage.md)、機械可読の一覧は [slack-event-coverage.json](slack-event-coverage.json) です。`GET /api/apps/events` でも取得できます。Slack のイベント名も購読名として指定でき、対応する Zoo のイベント名で届きます。公開／非公開／DM／グループ DM の区別を保ちます。既存 Slack SDK のペイロードとは互換ではありません。

新しい scope は `messages:read.addressed`（[参加していないチャンネルでのコマンド](#参加していないチャンネルでのコマンド)）、`messages:write.unjoined`（[参加していないチャンネルへの投稿](#参加していないチャンネルへの投稿)）、`users:write`、`preferences:read/write`、`pins:read/write`、`stars:read/write`、`emoji:read/write`、`usergroups:read/write`、`workspace:read/write`、`apps:read`、`invites:read/write`、`reminders:read/write`、`files:share`、`metadata:read/write`、`assistant:write`、`functions:execute`、`e2ee:device` です。`e2ee:device` は、Bot が E2EE の端末として、メンバーの明示的な許可のある暗号化チャンネルに参加するための scope です（`/api/apps/v1/e2ee/...`。仕様は [e2ee.md の「Bot の端末」](e2ee.md#bot-の端末)、Bot 側は `sdk/src/e2ee.ts` とサンプルの `examples/e2ee-echo-bot`）。管理操作には scope に加えて操作主体の管理者権限が必要です。Bot に管理者権限を自動付与しません。

### 状態を変更する API

以下は人の認証を受け付けるパスです。App は対応する `/api/apps/v1/` パスと scope を使います。JSON フィールドの省略は現在値の維持です。時刻は RFC3339、明示的な `null` で期限を解除します。

| 操作 | API | 主な入力 |
| --- | --- | --- |
| 自分のプロフィール・状態・設定 | `GET/PATCH /api/users/me/profile` | `display_name`, `status_text`, `status_emoji`, `status_expires_at`, `fields`, `preferences`, `presence: auto/away`, `dnd_until` |
| 公開プロフィール | `GET /api/users/{id}/profile` | 私的な設定や DND 終了時刻は返さない |
| ゲスト・利用停止 | `PATCH /api/users/{id}/guest` | 管理者のみ。`kind: none/single/multi/deactivated` |
| 在席の更新 | `POST /api/presence/heartbeat` | 可視のクライアントが30秒ごとに更新、90秒で away |
| トピック・説明・投稿制限 | `GET/PATCH /api/channels/{channel}/settings` | `topic`, `purpose`, `posting_policy: members/managers` |
| 会話の表示・非表示 | `POST /api/channels/{channel}/view` | `open: boolean`。所属の追加・削除とは別 |
| 履歴の一括削除 | `DELETE /api/channels/{channel}/history` | チャンネル管理者のみ、メッセージを論理削除 |
| ピン | `GET/POST /api/channels/{channel}/pins` | `item_type: message/file`, `item_id` |
| ピンの解除 | `DELETE /api/channels/{channel}/pins/{kind}/{id}` | — |
| 自分の保存項目 | `GET/POST /api/stars` | `item_type: message/channel/file`, `item_id`, 必要なら `channel_id` |
| 保存の解除 | `DELETE /api/stars/{kind}/{id}` | — |
| カスタム絵文字 | `GET/POST /api/emojis`, `DELETE /api/emojis/{name}` | `name`, `url` (HTTPS)。リアクションは `:name:` |
| ワークスペース設定 | `GET/PATCH /api/workspace` | `name`, `preferences`, `profile_fields: [{id,label,type}]`。編集は管理者のみ |
| ユーザーグループ | `GET/POST /api/usergroups`, `PATCH /api/usergroups/{id}` | `name`, `handle`, `description`, `active`。編集は管理者のみ |
| グループメンバー | `GET/PUT /api/usergroups/{id}/members` | PUT はユーザー ID 配列、管理者のみ |
| 招待申請 | `GET/POST /api/invite-requests` | `email`, `channel_id` (任意) |
| 招待申請の判断 | `PATCH /api/invite-requests/{id}` | 管理者のみ、`status: approved/rejected` |
| リマインダー | `GET/POST /api/reminders`, `PATCH/DELETE /api/reminders/{id}` | `content`, `due_at`, `channel_id` (任意) |
| メッセージ metadata | `PATCH/DELETE /api/messages/{id}/metadata` | `event_type`, `event_payload`。投稿者のみ |
| Assistant セッション | `GET/POST /api/assistant-sessions`, `PATCH /api/assistant-sessions/{id}` | 作成: `app_id`, `user_id`, `channel_id`, `parent_id` (任意), `title`, `context`。更新: `title`, `context`, `state: stopped` |
| App の表示コンテキスト | `POST /api/apps/{id}/context` | `channel_id`, `context` |
| 外部アカウント接続要求 | `GET/POST /api/apps/{id}/connection` | `connect: boolean`, `channel_id` (任意)。manifest の `user_connections: true` が必要 |
| 接続結果の通知 | `POST /api/apps/v1/user-connections/{user}` | App が `connected: boolean` を返す。接続要求のある本人のみ |
| 関数の実行 | `POST /api/apps/{id}/functions/{name}/invoke` | manifest の `functions` に登録。`id` (任意、冪等キー), `channel_id` (任意), `inputs` |
| 関数の完了 | `POST /api/apps/v1/function-executions/{id}/complete` | 対象 App のみ、`outputs` または `error` |
| 外部エンティティの取得要求 | `POST /api/apps/{id}/entities/requests` | `kind: details/comments`, `url`, `message_id`, `channel_id`, `cursor`, `limit`。実際に unfurl されたリンクに限定 |
| ファイルの情報・編集・削除 | `GET/PATCH/DELETE /api/apps/v1/files/{id}` | `name`, `description`。削除後はダウンロード・公開リンクとも使用不可 |
| ファイルの共有先追加・削除 | `POST /api/apps/v1/files/{id}/shares`, `DELETE .../shares/{channel}` | `channel_id`。共有先へのアクセスが必要 |
| ファイルの公開リンク | `POST /api/apps/v1/files/{id}/public-link` | `public: boolean`。作成時だけ無作為な URL を返し、DB はハッシュだけ保存 |
| App の削除 | `POST /api/apps/{id}/actions/delete` | 開発者・管理者のみ（コラボレーターは不可）。失効・チャンネル退出と論理削除。過去の投稿は保持 |

招待申請の承認は Zoo の管理記録です。外部 IdP でのアカウント発行は IdP 側で行います。カスタム絵文字の配信元は既存の App 画像と同様に CSP 設定が必要です。DND はプッシュ送信を抑止し、通知一覧には記録を残します。期限切れ状態とリマインダーはバックエンドのワーカーで処理します。ゲストは未参加の公開チャンネルも閲覧できず、single ゲストは通常チャンネル1件に制限されます。利用停止はキャッシュ済みの認証情報でも拒否します。

Assistant・外部接続・リンク詳細要求は対応する App にだけ配信します。外部サービス自体の接続処理や AI の生成処理は Bot 側の責務です。App 詳細画面から接続要求と Assistant の開始・改名・停止、展開済みリンクから詳細／コメント要求を実行できます。その他の追加リソースは上記 API で操作できます。

### 通信制御

WebSocket は接続時に `{"type":"hello","version":1,"installation_id":"..."}`、終了時に送信可能なら `{"type":"goodbye","reason":"connection_closed"}` を返します。ネットワーク切断では goodbye の到達は保証されません。通常の Delivery と区別し、ACK は Delivery に対してだけ返します。

`users:read` を持つ Socket から `{"type":"presence_query","id":"request-id","users":["user-id"]}` を送ると `{"type":"presence_snapshot","request_id":"request-id","users":[{"user_id":"...","presence":"active"}]}` が返ります。`presence_sub` は最大500件の購読集合を置き換え、変更時に snapshot を送信します。空配列で解除します。接続し直した際は再購読してください。権限のない要求は `type: error` になります。

HTTP App は `POST /api/apps/{id}/actions/verify-endpoint` で署名付き `{"type":"url_verification","challenge":"..."}` を受けます。同じ challenge を JSON オブジェクトまたはプレーンテキストで返すと検証時刻を記録します。応答上限は4KiB、リダイレクトは禁止、送信先は公開 IP に固定して検証します。manifest または署名鍵の変更で検証記録を解除します。検証の実行は任意です。サンプル HTTP Bot は challenge にも対応します。

`DISPATCHER_URL` と `DISPATCHER_TOKEN` を backend に設定すると、この検証は `zoo-dispatcher` の内部 API（`POST /internal/verify-endpoint`、`Authorization: Bearer`）に委譲され、backend は外向き HTTP を行いません。dispatcher 側にも同じ `DISPATCHER_TOKEN` を設定します（未設定なら内部 API は無効）。どちらかが未設定なら backend が自分で送ります（移行中・ローカル開発用）。dispatcher に届かないときは 503 を返し、backend には切り替えません。内部 API は署名鍵とトークンを平文の JSON で運ぶので、`DISPATCHER_URL` は信頼できるネットワーク内（クラスタ内通信、または TLS で終端する経路）の宛先にし、dispatcher のポートは backend と監視からだけ届くよう NetworkPolicy などで絞ってください。

配信ワーカーは宛先ホストごとにサーキットブレーカーを持ちます（プロセス内の状態）。DB の再認可に 100 ms を超えた場合、送信全体の 3 秒の期限切れは宛先の障害に数えません。宛先のタイムアウト・接続失敗・名前解決失敗・5xx が連続 5 回で開き、開いている間は配信を取らず（`attempts` を消費せず）そのホストの配信を開放時刻まで先送りします。30 秒で 1 件だけ試し（試し送りが戻るまで、同じホストの他のインストールの配信は最大 10 秒先送りされます）、成功で閉じ、失敗なら期間を倍（最大 5 分）にして開き直します。4xx など応答があれば生きているとみなします。同じホストへの同時送信は 16 件までで、ポートは区別せず、同じホストの別ポートは同じ枠・ブレーカーを共有します。1 つのインストールが 1 回の巡回（`http_pass`）で同時に出すのは 16 件までで、1 回の巡回で 1 ホストに claim して送るのは 32 件までです（遅いが成功するホストで巡回が長引かないように、また同じホストの別のインストールにも順番が回るように。残りは次の巡回が続けます。予算が尽きて見送ったインストールは、次の巡回で先に回ります）。先送りは 1000 行ずつに分けて行います。ホストが共有されている場合、一方の App の URL が 5xx を返すと、そのホスト全体の回路が開き、同じホストの別の App の配信も 30 秒から 5 分遅れます（開いている間の成功では閉じません）。ブレーカーの状態はプロセスごとです。先送りは DB に書くので 1 つのプロセスが開ければ全プロセスの配信が遅れますが、まだ開いていない別のプロセスは、開放時刻の後に最初の数件を試すため、その分の `attempts` を消費します。`/metrics` の `zoo_dispatch_circuit_open{host}` は開放中のホスト（上位 20 件）、`zoo_dispatch_circuit_open_hosts` は総数です。

### DB ロール

`zoo-dispatcher` は専用の DB ロール `zoo_dispatcher` で接続できます（マイグレーション `20261109010000_app_delivery_role`）。本番のアプリ用ロールにはロールを作る権限がないので、`zoo_dispatcher`（`LOGIN`、パスワード付き）はインフラ側（CNPG の managed role など）で**マイグレーションより先に**作ってください。マイグレーションは、ロールがあれば権限を付け、無くて作る権限があれば（ローカル・CI）`NOLOGIN` で作り、作れなければ `NOTICE` を出して権限の付与だけ飛ばします（失敗はしません）。飛ばしたときは、ロールを作ったあとにそのマイグレーションのファイルを DB のオーナーで `psql -f` してください（何度流しても同じです）。持つ権限は、配信キュー（`app_deliveries` の SELECT/INSERT/DELETE と進行用の列の UPDATE）、`app_installations`（SELECT と `last_http_dispatch_at` の UPDATE）、配信可否の判定に要る表の必要な列の SELECT だけです（`channels` の `encrypted`・`archive_at` は、自分宛てのイベントの判定のため `20261212000001_app_addressed_dispatcher_grant` で足しました。ロールを後から作った環境では、このファイルも `psql -f` してください。権限の付与だけのファイルなので、何度流しても同じです）。API 側の期限切れ行の削除は backend が行うので、その表の権限はありません。投稿の配送判定用に `20261218000001_app_message_delivery_grant` で `messages` の `id, channel_id, deleted_at` と `e2ee_bot_grants` の `channel_id, bot_user_id` を追加しました。ロールを後から作った場合はこのファイルも適用してください。投稿の本文・暗号文、ユーザー名・チャンネル名、トークンのハッシュは読めず、`last_http_dispatch_at` 以外の `app_installations` の列も書けません。一方、送信に必要なので、配信キューの `payload`（イベントの中身。メッセージ本文を含みうる）と全アプリの署名鍵は読めます。このロールの接続情報が漏れると、キュー内のイベントと署名鍵が漏れ、署名付き配信を偽造されうるため、アプリの署名鍵と同等に扱ってください。配信関数が `SECURITY DEFINER` でないため、関数が触る表の権限もこのロールが持つ必要があります（`tests/app_event_sources_test.rs` の `delivery_role_*` が、このロールで `http_pass`・`cleanup_deliveries`・ACK・`app_emit` を実行して確認します）。配信に使う表や関数を変えたら、このテストが落ちるので権限を足してください。

**dispatcher をやめるとき**: `zoo_dispatcher` は配信キューの `payload` と全アプリの署名鍵を読めるので、dispatcher を使わなくなったあとも接続情報を有効なままにしないでください。次の操作のうち、ロールの接続の切断（`pg_terminate_backend`）と `DROP OWNED BY` / `DROP ROLE` は、アプリ用ロール（`zoo2`。superuser ではない）では実行できないので、`kubectl cnpg psql <クラスタ名>`（`postgres` として接続）など、必要な権限を持つ接続で実行してください。まず dispatcher を 0 台にして、既存の接続を `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE usename = 'zoo_dispatcher'` で切ります（`ALTER ROLE zoo_dispatcher NOLOGIN` は新しいログインを止めるだけで、パスワードは残り、既存の接続も切れません）。ロールを CNPG の `spec.managed.roles` で作っている場合、spec に残したままでは operator がロールを作り直すので、次のどちらかの順にします。一時的に止めるだけなら、spec の `login: false` にするかパスワードの Secret を差し替える（再開は spec を戻す）。恒久的にやめるなら、権限を付けた**各 DB で** `DROP OWNED BY zoo_dispatcher`（付与済みの権限を剥がす。所有物は無い。現在の DB の分だけなので、同じクラスタの複数の DB にこのマイグレーションを適用していれば、それぞれで実行する）を行い、spec の該当ロールを `ensure: absent` にして operator に消させる（operator を使わない環境では `DROP ROLE zoo_dispatcher`）。再開するときは、spec にロールを戻し、権限を付けていた各 DB で、DB のオーナーが `infra/db/migrations/` の `20261109010000_app_delivery_role.sql`、`20261212000001_app_addressed_dispatcher_grant.sql`、`20261218000001_app_message_delivery_grant.sql` をこの順に `psql -f` で実行して権限を戻してください。

通常イベントの配信はインストールごと毎時30,000件までとし、再送は同じイベントとして扱います。`app.uninstalled`・`tokens.revoked`・`app.deleted` と上限通知は、記録・初回配信の両方でこの上限の対象外です。超過すると `app.rate_limited` を1時間に1件配信します。発火側でも不要なキューの増大を抑止し、並行トランザクションの境界で作られた余剰分は配信側で上限を適用します。イベント ID はトランザクションと内容から決定し、同一操作による重複通知を避けます。

契約更新時は `python3 scripts/sync-app-contracts.py` で対応表・JSON Schema・OpenAPI・SDK（TypeScript の `sdk/src/events.ts` と Rust の `crates/zoo-app-sdk/src/event_types.rs`）のイベント型を再生成します。

## 認可・配信の境界

チャンネル本文・ファイル・リンク通知は、ユーザー代理トークンの同意だけでは配信しません。App の Bot 自体が参加している会話だけを対象にし、配信時にも Bot の参加状態を再確認します。例外は `messages:read.addressed` の自分宛てのイベント（公開チャンネルの `app.mentioned` と、`command_availability: "workspace"` の対話イベント）で、配信時に同じ条件と、操作した利用者のアクセスを確かめ直します（[参加していないチャンネルでのコマンド](#参加していないチャンネルでのコマンド)）。書き込みの例外は `messages:write.unjoined` で、公開チャンネルに限り、配信済みのイベントか投稿許可を根拠に、その利用者の投稿制限で書き込みます（[参加していないチャンネルへの投稿](#参加していないチャンネルへの投稿)）。公開チャンネルのメタデータ発見（`channels:read`）は例外ですが、本文と DM の内容は含みません。本人向けの既読・設定などは、Bot の参加が必要な場合に加えて、その本人の有効な同意が必要です。

`link.shared` は投稿 ID と登録ドメインに一致する `links` 配列だけを渡します。本文は `messages:read`、metadata は `metadata:read` が必要です。metadata のない資格情報には、通常の投稿イベント・変更前の値・返信・Shape のいずれからも metadata を返しません。

ユーザーの委譲トークンは、その人の招待申請と、そのトークンを発行した App の Assistant セッションだけを扱います。外部アカウント接続の確認 API は Bot トークンで呼び出してください。再承認・無効化では、古い private UI・応答トークンも失効します。対話イベントは `events` に購読を登録する必要があり、画面操作には現在の `ui:write` も必要です。

同意取消・認可コード交換・更新・再承認はインストール単位で直列化します。資格情報の scope が現在の承認範囲を超える場合、その資格情報は受け付けません。

Socket はインストールごと同時4接続まで、各接続の受信は毎秒20フレームまでです。`presence_query` / `presence_sub` は全接続合計で毎分30要求まで、最大500ユーザーです。在席の自動更新は5秒間隔、アイドル時の配信確認は1秒間隔です。切断後は接続枠を解放し、サーバー停止時の未解放枠も30秒で失効します。

HTTP は1インストールにつき最大32件を並行処理し、ワーカー全体では最大8インストールを処理します。通常配信と独立したメンテナンス処理で、30日を超える履歴を1トランザクション1,000件、1回最大10バッチずつ削除します。無効化後も購読済みの失効通知を配信し、Socket では `app.uninstalled` を優先してから残る失効通知を送ります。

GitHub 専用 Webhook を使っている場合の導入前手順は [リリースノート](releases/app-platform.md) を確認してください。

HTTP の候補は、未 ACK・送信可能時刻・リース・現在の閲覧権限を確認して選びます。候補として選んだ時刻をインストールごとに記録し、未選択・長く待った App から100件ずつ巡回します。複数ワーカーではロック済みのインストールを飛ばし、退出済み Bot の配信不能イベントや応答待ちのリースが候補枠を占めないようにします。

## 基盤を使ったアプリ

[GitHub 通知 Bot](../apps/github-bot/README.md) は、この基盤の HTTP 配信・投稿 API・汎用リンクカード・SDK を使う独立したアプリです。GitHub の変更を Zoo の返信・メッセージ編集へ反映します。Zoo 本体の GitHub 専用 Webhook は復活させません。

[zoobot](../apps/zoobot/README.md) は、ワークスペース標準 App として作っている Rust の外部 App です（いまは骨組み）。WebSocket で接続し、資格情報を専用の Postgres に置いて、更新を行ロックで直列化します。1 台・`Recreate` で動かします。

Rust で書く App には [`crates/zoo-app-sdk`](../crates/zoo-app-sdk/README.md) があります。TypeScript の SDK（`sdk/`）と同じく、401 での資格情報の更新（同時に 1 回だけ）と `saveCredentials` 相当の保存、WebSocket での受信とハンドラー成功後の ACK・再接続、イベント ID での重複排除、`verifySignature` 相当の署名検証を持ち、メッセージ部品は `zoo-components` をそのまま使います。資格情報を複数のプロセスで共有するときは、更新を `refresh_with` で置き換えて外部のロックで直列化でき、`socket_observer` で接続・切断・ACK を監視に使えます。
