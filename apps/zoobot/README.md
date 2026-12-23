# zoobot（ワークスペース標準 App）

zoobot は、Zoo の標準 App として動く外部 App です。Zoo 本体（backend）には組み込まず、[App・Bot 基盤](../../docs/apps.md) の WebSocket 配信と App API を、Rust の SDK（[`crates/zoo-app-sdk`](../../crates/zoo-app-sdk/README.md)）で使います。

Zoo に接続してイベントを受け、ログとメトリクスに記録して ACK します。機能は [リマインダー（`/remind`）](docs/reminders.md) です。ヘルプ（`/zoobot`）などの機能は、後続の PR（PR9）で足します。manifest の `commands` には、実装したコマンド（今は `remind` だけ）を載せます。実装していないコマンドを載せると、`/` の補完に出て、実行しても何も返らないためです。コマンドを足すときは、zoobot の実装と同じ PR で manifest を変えるマイグレーションを足します（再承認が要ります）。標準 App としての登録は、マイグレーション `20261213020000_zoobot_standard_app` が行います（`system_key = zoobot`、Bot のユーザー名 `zoobot`、承認待ち。[App・Bot 基盤の「標準 App」](../../docs/apps.md#標準-app)）。管理者が承認し、トークンを発行します。

## 構成

- **受信**: zoobot から Zoo へ WebSocket で接続します（`transport: "websocket"`）。外から zoobot に入る口（Ingress）と署名の Secret は要りません。ハンドラーが成功してから ACK し、失敗した配信は ACK しません（Zoo が再送します）。
- **状態**: zoobot 専用の Postgres に置きます（本番は Zoo の CNPG と同じクラスタの別 DB・別ロール `zoobot`）。Zoo の DB には接続しません。マイグレーション（`migrations/`）は、起動時に zoobot が適用します。
- **資格情報**: access は 1 時間、refresh は 30 日で単回使用です（更新のたびに入れ替わる）。zoobot は資格情報を DB に暗号化（AES-256-GCM）して置き、更新は DB の行ロック（`SELECT … FOR UPDATE`）で直列化して、交換した結果を同じトランザクションで保存します。10 分ごとに `GET /api/apps/v1/auth` で確かめるので、アクセストークンは期限が切れるたびに更新され、更新トークンも入れ替わり続けます。
- **HTTP**: `ZOOBOT_HTTP_ADDR`（既定 `0.0.0.0:8080`）で `/healthz` と `/metrics` だけを出します。
- **レプリカ**: **1 台・`strategy: Recreate`** で動かします。資格情報の更新は行ロックで直列化するので、2 台が重なっても更新トークンを失いませんが、後続の機能（リマインダーの発火など）は 1 台を前提に作ります。ローリング更新にすると、新旧の Pod が同時に Zoo に接続して、配信を分け合います。

## 日時の解析

`/remind` などで使う日時の解析（「本文 日時」の形で、末尾の日時だけを読む。「にんじんを買う 明日21:00」「MTG 21:00」「牛乳を買う 毎日9時」「水やり 30分後」「standup every weekday at 9am」など）は、`src/schedule/` の純粋な関数です。対応する書式・繰り返しの規則・DST と月末の扱い・エラーは [日時の解析](docs/schedule.md) にまとめています。

## リマインダー

`/remind`（自分・このチャンネル・同じチャンネルのメンバー宛て。`/remind me 資料を送る 明日 9時` のように日時は末尾に書く）、メッセージショートカット `remind_me`、発火したメッセージのボタン（完了・スヌーズ・止める）を扱います。データは zoobot の DB に置き、zoobot 自身のループが期限を見て投稿します。コマンドの仕様・上限・保持期間・発火の再試行・SQL の探索上限は [リマインダー](docs/reminders.md) にまとめています。

## 環境変数

必須の Secret を後から足しても起動できなくならないよう、接続の設定が 1 つも無いときは、Zoo に接続せず、`/healthz` と `/metrics` だけで動きます（`status` は `disabled`）。組になっている値が一部だけ設定されているときは、設定の誤りとして起動時にエラーで止まります。空の値は未設定と同じに扱います。

| 変数 | 必須か | 未設定のときの挙動 | 置き場所 |
| --- | --- | --- | --- |
| `ZOO_URL` | 接続の組（3 つ）の 1 つ | 3 つとも未設定なら接続しない（`disabled`）。一部だけなら起動エラー | ConfigMap。クラスタ内の backend の Service の URL（`http://…`）。末尾の `/` は付けても付けなくてもよい |
| `DATABASE_URL` | 接続の組の 1 つ | 同上 | Secret（sops）。zoobot 専用の DB と `zoobot` ロール |
| `ZOOBOT_TOKEN_ENCRYPTION_KEY` | 接続の組の 1 つ | 同上。base64 で 32 バイトでなければ起動エラー | Secret（sops）。変えると DB の資格情報を読めなくなる（下の「鍵を変えるとき」） |
| `ZOOBOT_BOOTSTRAP_ACCESS_TOKEN` | bootstrap の組（2 つ）の 1 つ | 2 つとも未設定なら DB の資格情報だけを使う。DB も空なら `no_credentials` で待つ。一部だけ、または接続の組が無いのに設定すると起動エラー | Secret（sops）。管理者が App の「トークンを発行」で作った値 |
| `ZOOBOT_BOOTSTRAP_REFRESH_TOKEN` | bootstrap の組の 1 つ | 同上 | Secret（sops） |
| `ZOOBOT_HTTP_ADDR` | 任意 | `0.0.0.0:8080` | Deployment の `env` |
| `ZOOBOT_SHUTDOWN_GRACE_SECONDS` | 任意 | `20`。停止時に、処理中の配信の ACK を待つ上限 | Deployment の `env`。`terminationGracePeriodSeconds` はこれより長くする（例: 30） |
| `ZOOBOT_CREDENTIAL_CHECK_SECONDS` | 任意 | `600`。`GET /auth` で資格情報を確かめる間隔 | Deployment の `env` |
| `ZOOBOT_DEFAULT_TIME_ZONE` | 任意 | `Asia/Tokyo`。`/remind tz` の設定も `client_timezone` も無い人の日時を解釈するタイムゾーン（IANA 名）。不正な名前なら起動エラー | ConfigMap（Secret ではない） |
| `ZOOBOT_PUBLIC_URL` | 任意（本番では設定する） | 未設定なら、ショートカットのリマインダーのリンクを相対パスのまま書き、起動時に警告を出す（相対パスは Android・TUI ではリンクにならない）。設定すると `https://…` を付けた絶対 URL にする（`http`・`https` だけ。末尾の `/` は除く） | ConfigMap（Secret ではない）。Zoo の公開 URL |
| `LOG_FORMAT` | 任意 | 人が読む形式。`json` で JSON | Deployment の `env` |
| `RUST_LOG` | 任意 | `info` | Deployment の `env` |

bootstrap は、次のときだけ使います（Secret は使用済みでも残しておいてかまいません）。

- DB に資格情報が無いとき。
- DB の資格情報を Zoo が拒んだ（更新トークンが失効・使用済み。App の無効化・再承認でも失効する）とき、かつ Secret の値が DB の資格情報の元と別の値のとき。比べるのは、Secret の更新トークンの指紋（HMAC-SHA256）だけで、値は DB に残しません。

DB の資格情報がまだ有効なのに Secret だけ差し替えても、zoobot は DB の資格情報を使い続けます（ログに警告を出します）。切り替えるときは、古い資格情報を App の管理画面で失効させてから、起動し直してください。

### zoo2-infra で入れる Secret

値はこのリポジトリに置きません。[Zli-UoA/zoo2-infra](https://github.com/Zli-UoA/zoo2-infra) に、既存の `*.sops.yaml`・`.sops.yaml`・`docs/secrets.md` に合わせて、sops（age）で暗号化して置きます。

| Secret | キー | 内容 |
| --- | --- | --- |
| `zoobot`（`zoobot.sops.yaml`） | `DATABASE_URL` | `postgres://zoobot:<パスワード>@<CNPG の rw Service>:5432/zoobot`（パスワードは URL エンコードする） |
| 〃 | `ZOOBOT_TOKEN_ENCRYPTION_KEY` | `openssl rand -base64 32` などで作った 32 バイトの鍵 |
| 〃 | `ZOOBOT_BOOTSTRAP_ACCESS_TOKEN` | 「トークンを発行」の `access_token` |
| 〃 | `ZOOBOT_BOOTSTRAP_REFRESH_TOKEN` | 「トークンを発行」の `refresh_token` |
| `zoobot-db`（`zoobot-db.sops.yaml`、`kubernetes.io/basic-auth`） | `username`・`password` | CNPG の managed role（`zoobot`）のパスワード。`DATABASE_URL` と同じ値 |

トークンは、App を承認した後でないと発行できません。最初の Deployment は bootstrap の 2 つを入れずに出してもかまいません（`no_credentials` で待ちます）。発行したら Secret に足し、起動し直します。

## デプロイ

zoobot のイメージは `ghcr.io/zli-uoa/zoo2-zoobot` です。Publish images（`cd-images.yaml`）が、ほかのコンポーネントと同じタグ（`<SHA>`・`latest`・`0.0.<実行番号>`、PR は `pr-<番号>-<SHA>`）を付けます（[GHCR イメージ](../../docs/ghcr-images.md)）。クラスタへの反映は zoo2-infra の Flux が行います。クラスタを手で変えず、次の内容を zoo2-infra の PR にします。

- Deployment `zoobot`: `replicas: 1`、`strategy: {type: Recreate}`、非 root（イメージは `nonroot`）、`terminationGracePeriodSeconds: 30`、`envFrom` で上の Secret と ConfigMap、`livenessProbe` は `GET /healthz`（ポート 8080）。`readinessProbe` は付けなくてよい（受ける通信がない）。
- Service（任意）: メトリクスの収集用に 8080。ServiceMonitor（または既存の収集設定）で `/metrics` を集める。
- CNPG: 同じクラスタに managed role `zoobot`（`zoobot-db` を参照）と、`owner: zoobot` の Database `zoobot`。
- NetworkPolicy: 外向きは、Zoo の backend の Service と DB、それらの名前を引くクラスタ DNS（kube-dns の 53 番、UDP と TCP）だけ。名前空間で DNS を既に許可していなければ、DNS の許可も入れる（無いと名前を引けず、`starting` や `reconnecting` のままになる）。内向きは、メトリクスの収集だけ。
- ConfigMap: `ZOO_URL`。
- Secret: 上の表。

App の準備（Zoo の管理画面で行う）:

1. App はマイグレーションが承認待ちで作る（manifest も同じマイグレーションが決め、管理画面からは変えられない。変えるときはマイグレーションで行い、再承認する）。
2. 管理者が App 管理画面で承認し、「トークンを発行」で access と refresh を受け取る（この画面でしか見られない）。
3. zoo2-infra の Secret に入れ、Flux で反映する。`/healthz` が `connected` になれば、Zoo への接続は完了。
4. 通常の投稿（`message.created`）を zoobot に受けさせるチャンネルで、App 詳細を開いて「このチャンネルに追加」する（[App・Bot 基盤](../../docs/apps.md)。非公開チャンネルには、そのチャンネルへのアクセスと管理権限が要る）。Bot が参加していないチャンネルの `message.created` は配信されない。一方、`/remind` などのコマンドと `@zoobot` のメンションは、manifest の `command_availability: "workspace"` と scope `messages:read.addressed` により、Bot が参加していない**公開チャンネルでも届く**（[参加していないチャンネルでのコマンド](../../docs/apps.md#参加していないチャンネルでのコマンド)）。次の点に注意する。
   - 非公開チャンネルでは、コマンドもメンションも Bot の参加が要る。
   - 未参加のチャンネルで届くメンションは、本文に `:`・`/`・`*`・`_`・`#` などの記号を含まないものだけ（`10:00` のような時刻、URL、太字などの装飾があると届かない）。記号がなくても、空白に続く `検索` または `Search` で行が終わる本文（`@zoobot 資料 検索`、`[検索]` など）は、検索記法として除外され、届かない（`is_addressed_mention`）。参加済みのチャンネルでは、この制限はない。
   - 管理者が「参加していないチャンネルへの投稿」を止めている環境で、`/remind here` の宛先にするチャンネルには、Bot の参加が要る（予定時刻に投稿できない）。
   - `/remind #チャンネル 本文 日時` で別のチャンネルを宛先にするには、zoobot がそのチャンネルに参加していて、作成者もメンバーである必要がある（`channels:read` scope。実行したチャンネル自身なら、参加していなくても `#名前` で指定できる）。結果は実行したチャンネルの、本人だけに見えるメッセージで返り、Bot DM にも同じ内容が残る（一時メッセージを表示できない TUI・Android 向け）。
   - `20261215010000_zoobot_channels_read` で scope に `channels:read` が足される。デプロイ後に管理者が一度、再承認する（承認まで zoobot は `awaiting_approval` で待つ。資格情報は失効しない）。
   - Bot が参加していない**公開チャンネル**では、`/remind` を `me`（自分宛て）で使うだけなら、チャンネルへの追加は要らない（非公開チャンネルでは、Bot が参加していないと `/remind` は候補に出ず、実行もできない）。
5. 動作を確かめる。
   - コマンド: `/remind me テスト 1分後` を実行し、1 分後に、実行した本人と zoobot の DM にリマインダーが届けば完了（チャンネルに追加していなくてよい）。
   - 通常の投稿（手順 4 でチャンネルに追加した場合だけ）: そのチャンネルに人が投稿し、zoobot のログに `zoobot received an event` が出て、`zoobot_events_total{result="acked"}` が増えることを確かめる。

## ロールバック

- **イメージ**: zoo2-infra で、zoobot のイメージを前のタグに戻す PR を出します。Recreate なので、新しい Pod は古い Pod が止まってから起動します。
- **DB**: zoobot のマイグレーションは「追加だけ」にします（列・表の追加。削除・名前変更・型変更をしない）。旧版は、新しい版が適用したマイグレーションを無視して起動します（`set_ignore_missing`）。新しい版が足した列は、旧版からは見えないだけです。DB を戻す操作は要りません。
- 削除・名前変更が必要になったら、backend の [DB マイグレーション](../../AGENTS.md) の規則と同じく、追加・移行・削除の PR に分け、削除は移行した版が本番に出て、戻す必要がなくなってから行います。
- 適用済みのマイグレーションファイルは編集・削除しません（`sqlx` が checksum の違いで起動を止めます）。直すときは新しいファイルを足します。

## 運用

### 状態（`/healthz` の `status`、メトリクスの `zoobot_state`）

| `status` | 意味 | 対応 |
| --- | --- | --- |
| `disabled` | 接続の設定が無い | 意図したものでなければ Secret・ConfigMap を入れる |
| `starting` | DB の準備・資格情報の確認中 | 続くなら DB への接続をログで確かめる |
| `no_credentials` | DB にも bootstrap にも資格情報が無い | トークンを発行して Secret に入れ、起動し直す |
| `connected` | 接続してイベントを受けている | — |
| `reconnecting` | 切断され、接続し直している（1 秒から倍にして最大 60 秒） | 長く続くなら Zoo の backend と NetworkPolicy を確かめる |
| `credentials_invalid` | Zoo が資格情報を拒んだ（401。App の無効化も資格情報を失効させるので、ここになる） | 下の「資格情報が失効したとき」 |
| `awaiting_approval` | App が再承認を待っている（403 `APP_PENDING_APPROVAL`）。資格情報は有効なまま残す | 管理者が承認する。5 分ごとに確かめ直し、承認の後は同じ資格情報で接続し直す（bootstrap の差し替えは要らない） |
| `app_disabled` | Zoo が 403 で断った（承認待ち以外。scope が足りないなど） | ログを確かめ、管理者が直す。5 分ごとに確かめ直す |
| `storage_error` | zoobot の DB に、待っても直らない問題がある（適用済みのマイグレーションの checksum の不一致、`ZOOBOT_TOKEN_ENCRYPTION_KEY` の変更で資格情報を復号できない） | ログを確かめる。checksum の不一致は、編集した適用済みのマイグレーションを元に戻す（直すときは新しいファイルを足す）。復号の失敗は下の「鍵を変えるとき」。直るまで、状態を変えずに最大 60 秒の間隔で試し直す |
| `stopping` | 停止中 | — |

`/healthz` は、プロセスが応答できれば常に 200 を返します。資格情報の失効などは再起動では直らないので、liveness を失敗させません。止まっていることの検知は、メトリクスとアラートで行います。

### メトリクス

| 名前 | 内容 |
| --- | --- |
| `zoobot_state{state}` | いまの状態（該当するものだけ 1） |
| `zoobot_socket_connected` | WebSocket が接続中なら 1 |
| `zoobot_socket_connections_total`・`zoobot_socket_disconnects_total{reason}` | 接続と切断の回数（`reason` は `error`・`closed`） |
| `zoobot_events_total{type,result}` | 受けた配信（`result` は `acked`・`not_acked`・`ack_dropped`（処理したが ACK の前に切断した。Zoo が再送する）。`type` は既知のイベント名か `other`） |
| `zoobot_event_redeliveries_total` | 再送（2 回目以降の試行）を ACK した回数 |
| `zoobot_event_ack_delay_seconds` | イベントの発生から ACK を送るまでの時間（ヒストグラム） |
| `zoobot_last_ack_timestamp_seconds` | 最後に ACK した時刻 |
| `zoobot_event_handlers_in_flight` | 処理して ACK をまだ送っていない配信の数（ACK を送るか、切断で捨てると減る） |
| `zoobot_credentials_valid` | 最後の確認で Zoo が資格情報を受け付けたなら 1 |
| `zoobot_credential_refresh_expires_timestamp_seconds` | 更新トークンが切れる見込みの時刻（受け取ってから 30 日） |
| `zoobot_credentials_unsaved` | Zoo で更新した資格情報を DB に保存できていないなら 1（メモリで使い続け、30 秒ごとに保存をやり直す） |
| `zoobot_credential_refreshes_total{result}` | 更新（`refreshed`・`unsaved`・`adopted`・`rejected`・`error`） |
| `zoobot_credential_checks_total{result}` | 定期確認（`ok`・`unauthorized`・`forbidden`・`error`） |
| `zoobot_reminder_commands_total{command}` | `/remind` の実行（`help`・`list`・`done`・`snooze`・`delete`・`tz`・`block`・`unblock`・`create_self`・`create_channel`・`create_user`） |
| `zoobot_reminder_confirmed_total` | 期限を確定して発火の記録を作った回数 |
| `zoobot_reminder_fires_total{result}` | 発火の投稿（`posted`・`retry`・`failed`・`paused`（App の再承認待ち。試行の回数に数えず、承認の後に送る）・`cancelled`） |
| `zoobot_reminder_deferred_total` | App の再承認待ちで続けられなかった操作（イベントを ACK し、承認の後に操作した人へ Bot DM で知らせる。[リマインダー](docs/reminders.md)） |
| `zoobot_reminder_fire_delay_seconds` | 発火の予定の時刻から投稿できるまでの時間（ヒストグラム） |
| `zoobot_build_info{version}` | 版 |

アラートの例（zoo2-infra の PrometheusRule に置く）:

- 停止: `zoobot_socket_connected == 0 and on() zoobot_state{state="disabled"} == 0` が 10 分続く、または `up{job="zoobot"} == 0`（接続の設定が無い `disabled` は、意図して接続していないので除く）。コマンドは zoobot が止まっていても Zoo が即 200 を返す（`backend/domains/apps/src/ui.rs`）ので、利用者からは止まっていることが見えません。
- 資格情報・保存先: `zoobot_credentials_valid == 0 and on() zoobot_state{state="disabled"} == 0`、`zoobot_state{state=~"no_credentials|credentials_invalid|awaiting_approval|app_disabled|storage_error"} == 1`、または `zoobot_credentials_unsaved == 1` が 10 分続く。
- 更新トークンの残り: `(zoobot_credential_refresh_expires_timestamp_seconds > 0) - time() < 7 * 86400`（定期確認で入れ替わるので、通常は 30 日近くに保たれる）。資格情報が無いとき（`disabled`・`no_credentials`）は値が 0 なので、`> 0` で判定から外す（資格情報が無いことは上の「資格情報・保存先」で検知する）。
- ACK の遅れ: `histogram_quantile(0.95, rate(zoobot_event_ack_delay_seconds_bucket[10m])) > 60`、または `rate(zoobot_events_total{result="not_acked"}[10m]) > 0`。Zoo 側の滞留は `zoo_dispatch_oldest_pending_seconds`（全 App の合計）と、管理画面の App ごとのメトリクスで見られます。

- リマインダーの遅れ・失敗: `histogram_quantile(0.95, rate(zoobot_reminder_fire_delay_seconds_bucket[10m])) > 120`、または `increase(zoobot_reminder_fires_total{result="failed"}[1h]) > 0`。`result="retry"` が増え続けるときは、Zoo の 5xx・通信を確かめます。

ログは、イベント ID・種類・チャンネル ID・操作者 ID だけを出し、本文・`data` の値・トークンは出しません。

### 資格情報が失効したとき

App の無効化、scope を狭める再承認、更新トークンの期限（30 日）切れ、zoobot の外での更新トークンの使用では、Zoo が資格情報を拒みます（401）。zoobot は DB に「拒否」を記録し（`rejected_at`）、`credentials_invalid` で待ちます（以後、同じ更新トークンを Zoo に送りません）。

1. 管理者が App の「トークンを発行」で新しいトークンを作る。
2. zoo2-infra の `zoobot` Secret の bootstrap の 2 つを差し替え、Flux で反映し、Pod を起動し直す（Secret の変更だけでは Pod は起動し直さないので、Deployment の注釈を変えるなど、zoo2-infra の手順に従う）。
3. zoobot は、拒否の記録と Secret の指紋の違いを見て、新しい値に置き換える。`/healthz` が `connected` になれば完了。

更新トークンを Zoo で交換した直後に DB への保存が失敗した場合（DB の障害）は、別の接続で数回やり直し、それでも保存できなければ、新しい資格情報をメモリで使い続けます（`zoobot_credentials_unsaved` が 1）。保存は 30 秒ごと・次の更新の前・次の接続の前にやり直し、DB の行が交換に使った資格情報のままなら上書きします（その間に別のプロセスが使用済みの更新トークンを送って `rejected_at` を記録していても上書きします）。DB に保存できないまま Zoo がメモリの更新トークンを拒んだ（App の無効化など）ときは、以後その更新トークンを送らずに `credentials_invalid` で待ち、DB が直ったら拒否（`rejected_at`）を記録します。保存できないまま zoobot のプロセスが止まると、メモリの資格情報は失われ、上の手順が要ります。停止（SIGTERM）を受けると、以後は Zoo での交換を始めません（行ロックを待っていた更新も、ロックが外れた後に交換せずに終わります）。停止の前に交換が始まっていれば、停止の期限（`ZOOBOT_SHUTDOWN_GRACE_SECONDS`。ACK の待ちと共有）のうちは、新しい資格情報を保存し終えるまで待ちます。保存できていない資格情報が残っていれば、止まる前にもう一度保存を試します。DB に保存済みの更新トークンを Zoo が拒み、拒否の記録だけが失敗したときも、拒否をメモリに残して同じ更新トークンを送り直さず、DB が直ったら記録します。

**標準 App の再承認との関係**: `system_key` の標準 App は、scope を狭めない再承認では資格情報を失効させません（[標準 App](../../docs/apps.md#標準-app)）。再承認の待ち（`pending`）の間、Zoo は期限内のアクセストークンと使用済みでない更新トークンに 403 `APP_PENDING_APPROVAL` を返し、更新トークンを使用済みにしません。zoobot はこれを拒否として扱わず（`rejected_at` を記録しない）、`awaiting_approval` で 5 分ごとに確かめ直します。期限の切れたアクセストークンは 401 になりますが、続く更新が 403 `APP_PENDING_APPROVAL` になるので同じ扱いです。承認の後は、同じ資格情報（必要なら同じ更新トークンで更新）で接続し直し、bootstrap の差し替えは要りません。scope を狭める再承認と無効化は資格情報を失効させるので、401 になり、上の手順が要ります。

### 鍵を変えるとき

`ZOOBOT_TOKEN_ENCRYPTION_KEY` を変えると、DB の資格情報を読めなくなります。bootstrap が無ければ `storage_error` になり、最大 60 秒の間隔で試し直し続けます。鍵を変えるときは、新しいトークンを発行して bootstrap も差し替えてから起動し直します。zoobot は、読めない行を bootstrap で置き換えます（DB の手作業は要りません）。bootstrap が使用済みの古い値のままだと、置き換えた後に Zoo が拒み、`credentials_invalid` になります。

鍵を誤って変えたときは、bootstrap を差し替える前に鍵を元に戻せば、DB の資格情報をそのまま使えます。bootstrap があると読めない行を置き換えるので、置き換えた後に鍵を戻しても、前の資格情報は戻りません。

## SQL の探索上限

リマインダーの表（`reminders`・`reminder_fires`・`reminder_blocks`・`zoobot_users`）の索引・探索上限・30 万行と 100 万行での実行計画は、[リマインダー](docs/reminders.md) の「SQL の探索上限」にあります。

`zoobot_credentials` は、主キーが `singleton boolean CHECK (singleton)` の 1 行だけの表です。zoobot の SQL（読み込み・`FOR UPDATE` でのロック・更新・挿入）はすべて、この 1 行の主キー検索で、走査する行数は常に 1 行です。履歴や利用者の数に比例する走査はありません。行ロックを待つのは、同時に更新しようとした処理だけです（更新は 1 時間に 1 回程度）。マイグレーションは `sqlx` の advisory lock で直列化されます。表を足す PR では、[クエリ設計](../../docs/query-design.md) に従って、索引・探索上限・実行計画を書きます。

## 検証

```sh
make zoobot-check   # fmt・clippy（-D warnings）・単体テスト（DB・backend なし）
make zoobot-it      # 実際の backend と Postgres を docker compose で起動し、統合テストまで行う
```

`make zoobot-it` は、`apps/zoobot/compose.test.yaml` で、backend（`infra/Dockerfile-backend-deploy`、開発用の認証）・Zoo の Postgres とマイグレーション・zoobot 専用の Postgres を起動し、`cargo test -- --include-ignored` を実行します。統合テストは次を確かめます。

- 実際の backend で App を作って承認し、発行したトークンで起動して、WebSocket で受けた配信を ACK する（Zoo の側でも滞留が 0 になる）。
- アクセストークンが切れた状態で起動し直すと、DB の更新トークンで更新して保存する。元の更新トークンは Zoo が拒み、保存した新しい資格情報は使える。
- 2 つのプロセス（別の接続プール）が同時に 401 を受けても、Zoo での交換は 1 回で、両方が同じ新しい資格情報を使う（行ロックを外すとこのテストは失敗する）。
- App を無効化すると、定期確認で検知して `credentials_invalid` になり、DB に拒否を記録する。
- DB の資格情報が拒まれた後に新しい bootstrap を入れると、置き換えて接続する。鍵を変えて読めない行も、bootstrap で置き換える。
- Zoo での交換の後に保存できなくても、新しい資格情報を返して使い続け、DB が直ったら保存する（別のプロセスが記録した `rejected_at` も上書きする）。
- 後から保存した資格情報の `obtained_at` は、交換した時刻のままにする。保存のコミットが成功していれば（応答だけ失っても）保存できたとして扱い、やり直しの間に行が置き換えられたら DB の値に従う。応答を失った保存の後に DB が使えないままメモリでさらに交換しても、DB が直ったら最新の資格情報を保存する。
- 処理中の配信がある状態で停止すると、残りの ACK を Zoo に届けてから、上限（`ZOOBOT_SHUTDOWN_GRACE_SECONDS`）より早く止まる（モックの Zoo）。
- 別のトランザクションが資格情報の行をロックしたまま起動しても、停止の通知ですぐに止まる。
- 保存できていない資格情報を Zoo が拒んだら、以後は送り直さず、DB が直ったら拒否を記録する。
- DB に保存済みの更新トークンを Zoo が拒み、拒否の記録が失敗しても、送り直さず、DB が直ったら記録する。
- Zoo での交換が始まった後に停止しても、新しい資格情報を保存し終えてから止まる。
- 更新が行ロックを待っている間に停止すると、ロックが外れても Zoo での交換を始めない。停止の通知を受けた時点で、新しい交換を始めない。
- マイグレーションは何度でも適用でき、新しい版が適用したマイグレーションがあっても起動できる。
- リマインダー（`tests/reminders.rs`、zoobot の Postgres とモックの Zoo）: 作成の冪等・番号・上限、2 つの接続から同時に確定しても二重にならない（`SKIP LOCKED`）、繰り返しとスヌーズ、取り出しのリースと再試行、ブロックと退会の掃除、`/remind` から発火までの通し（5xx の後に同じ ID で投稿し直す）、チャンネル宛ての投稿許可（作成者×チャンネルで 1 つに差し替える、上限で断ったら取り消す）、完了済みのスヌーズで上限とブロックを確かめ直す、削除しても作成の頻度が戻らない、覚えた Bot DM が 404 なら開き直す（返事と発火）、ショートカットとボタンと権限、日時は末尾だけを読み、先頭に日時を書いた形と本文の無い形を案内で断る、スヌーズは日時だけで書ける。

リマインダーの DB のテストだけを動かすときは、`ZOOBOT_TEST_DATABASE_URL` に Postgres の管理用の URL を指定して（テストごとに DB を作る） `cargo test --test reminders -- --include-ignored` を実行します。

手で動かすときは、`make zoobot-it` と同じ compose で backend を起動し、開発用の認証で App を作ってトークンを発行し、環境変数を渡して `cargo run` します。CI は [CI zoobot](../../.github/workflows/ci-zoobot.yaml) です（check は DB なし、integration は Docker で上の統合テストと、配布するイメージの起動を確かめます）。
