# リマインダー（`/remind`）

zoobot のリマインダーの仕様です。データは zoobot 自身の DB（`migrations/20261213000000_reminders.sql`）に置き、Zoo の `user_reminders` は使いません。実装は `src/reminders/`、日時の解析は [日時の解析](schedule.md)（`src/schedule/`）です。

## 入口

| 入口 | イベント | 内容 |
| --- | --- | --- |
| `/remind …` | `command.invoked`（`data.name = "remind"`） | 作成・一覧・完了・スヌーズ・削除・タイムゾーン・ブロック |
| メッセージショートカット「リマインド」（`remind_me`） | `shortcut.invoked` | そのメッセージへのリンクを、自分宛てのリマインダーにする（下の「ショートカット」） |
| 発火したメッセージのボタン | `action.invoked`（`custom_id` が `rm:` で始まる） | 完了・20 分後・1 時間後・明日の朝・この人からのリマインダーを止める |
| ショートカットの選択肢 | `action.invoked`（`custom_id` が `rs:` で始まる） | 「20 分後」「1 時間後」「3 時間後」「明日 9 時」「来週月曜 9 時」 |
| 利用者の無効化 | `user.changed`（`guest_kind = "deactivated"`） | その人のデータを消す（下の「保持と削除」） |

**クライアントの前提**: `/remind` は `command.invoked` で届くので、入力欄の `/remind …` を App コマンドの API（`POST /api/apps/commands/{name}`）に渡すクライアントでだけ使えます。Web と Android（`frontend-compose`）は対応済み、TUI は #1018、iOS は #1020 の対応が、その環境で機能を公開する前提です（対応前は、通常の投稿としてチャンネルに出ます）。

manifest（標準 App の seed）には、`commands:read`・`ui:write`・`dm:write`・`messages:write.unjoined`・`users:read` が要ります。

## コマンド

```text
/remind [me|here|@user] <本文> <日時> 作成（日時は末尾。宛先を省くと自分）
/remind list [ページ]                  有効なものの一覧（番号順。1 ページは 4,000 文字以内）
/remind done <番号>                    完了
/remind snooze <番号> <日時>           日時だけを書く。次の 1 回だけずらす（完了済みなら、その 1 回だけ有効に戻す）
/remind delete <番号>                  削除
/remind tz [<IANA 名>|reset]           タイムゾーンの表示・設定・解除
/remind block @user / unblock @user    その人からのリマインダーを止める・戻す
/remind help                           使い方
```

- 操作の語は日本語（`一覧`・`完了`・`スヌーズ`・`削除`・`ブロック`・`ヘルプ` など）でも書けます。操作の語の後ろが形に合わないとき（`/remind list the items tomorrow`）は、作成として読みます。
- 番号は作成者ごとの通し番号です（`#3`・全角数字も可）。最後に発行した番号を `zoobot_users.last_reminder_number` に持ち、作成と同じトランザクションで進めるので、削除した番号を別のリマインダーに使い回しません（前の確認に残る `/remind delete 2` が新しいものを消さない）。
- 「20分後」「明日 9時」などの基準は、処理した時刻ではなく操作した時刻（イベントの `occurred_at`）です。配信が遅れても、返事に失敗して再送されても、同じ予定になります（未来の値・24 時間より古い値は処理した時刻にする）。ボタンのスヌーズも同じです。
- 作成は「宛先 本文 日時」の順に書き、日時は末尾にだけ書けます（`/remind me 明日にんじんを買う 明日21:00`、`/remind me MTG 21:00`、`/remind me 来週MTG 明日09:00`、`/remind here 水やり 毎日9時`、`/remind @alice 資料を送る 30分後`）。本文の中の「明日」「来週」などは本文のままです。解析の規則は [日時の解析](schedule.md) のとおりです（繰り返しは 15 分以上の間隔）。
- 先頭に日時を書いた形（`/remind 明日 9時 資料を送る`）は、末尾に日時が無いので作らず、「日時は本文の後ろ（末尾）に書いてください」と例を付けて返します。日時だけで本文が無いとき（`/remind me 明日 9時`）も作らず、本文を書くように返します。
- スヌーズ（`/remind snooze 3 1分後`）とショートカット・ボタンの選択肢は、日時だけを読みます。`schedule::parse` は本文の無い入力を `EmptyMessage` にするので、日時の語にならない仮の本文（`※`）を前に置いて読み、本文が仮の本文のままのときだけ使います（`/remind snooze 3 買い物 1分後` のように日時のほかの語があれば、日時だけを書くように返す）。
- 本文は 1〜1000 文字です。
- 作成の確認には、必ず日付と曜日を出します（`日時: 2026年12月14日(月) 09:00`）。繰り返しは規則（`毎週月・水曜 10:00`）と次の 3 回、加えてタイムゾーンを出します。
- 完了（コマンド・ボタン）は、同じトランザクションで、その行の未投稿の発火（再試行待ちを含む）を `cancelled` にします（完了の返事の後に通知が届かない）。期限で自動的に完了する 1 回の予定は、その回を投稿します。
- 一覧は 1 ページを 4,000 文字以内にし（DM に送れず一時メッセージで返すときも上限で断られない）、続きがあれば `/remind list 2` のように案内します。規則どおりの次回があるときだけ繰り返しの規則を出します（完了済みを 1 回だけスヌーズで戻したものは、あと 1 回だけなので出さない）。
- スヌーズ（コマンド・ボタン）は、有効なものなら規則どおりの回を変えずに次の 1 回を足します。完了済みのものは、その 1 回だけ有効に戻します。繰り返しの規則は再開しない（`next_fire_at` を NULL にする）ので、古い規則の回がすぐに発火することはなく、発火したらまた完了になります。戻すときは、作成と同じ advisory lock の中で、有効な件数（100）と、メンバー宛てならブロック・送る側（20）・受け取る側（50）の上限を確かめ直し、超えるなら戻しません。

### 宛先

| 宛先 | 書き方 | 届く場所 | 条件 |
| --- | --- | --- | --- |
| 自分 | 省略・`me`・`自分` | 作成者と zoobot の DM | なし |
| このチャンネル | `here`・`ここ` | コマンドを実行したチャンネル | zoobot が参加済みと確かめられたチャンネルは、許可なしで Bot として投稿する（管理者が未参加チャンネルへの投稿を止めていても使える）。確かめられない公開チャンネルは、投稿許可（`POST /api/apps/v1/post-grants`）を取り、`context: {"grant_id"}` で投稿する |
| メンバー | `@user` | 相手と zoobot の DM（作成者の名前と、止めるボタンを付ける） | DM 以外のチャンネルで、作成者と相手の両方がそのチャンネルのメンバー。相手が Bot・無効化済みなら断る |

- 投稿許可は作成者×チャンネルで 1 つにし（`reminder_grants`）、チャンネル宛てを作るたびに、そのイベントから取り直した許可に差し替えて、古い許可を Zoo で取り消します（`DELETE /post-grants/{id}`）。差し替えは作成と同じトランザクションで確定し、取り消しはコミットの後に行います（作成の直後に止まって再送になっても、古い許可を使い続けない。取り消す前に止まった古い許可は Zoo に残りますが、使いません）。取り消された・期限（400 日）の近い許可を使い続けないためです。発火は、そのときの作成者×チャンネルの許可を使います。チャンネル宛てが 1 つも無くなったら（削除・保持期間の削除・退会）、許可を取り消します。
- 参加済みかは、`channel_users` の Shape で zoobot の Bot ユーザー（`GET /auth` の `bot_user_id`）を引いて確かめます（`channels:read` が要る。無ければ確かめられず、許可を取る）。
- 発火を取り出した後に、同じ作成者の新しいチャンネル宛てで許可が差し替わり、古い許可が取り消されることがあります。投稿が `APP_GRANT_REVOKED` になったら、いまの許可を読み直し、差し替わっていればそれで同じ発火を 1 回だけ送り直します（繰り返しを止めない）。
- 上限（有効な件数・作成の頻度）で断ったときは、そのイベントで取った許可をすぐに取り消します（インストールごとの上限 1000 件を使い切らないため）。
- 投稿許可を取れないとき（非公開チャンネル・DM の `UNJOINED_CHANNEL_UNSUPPORTED`、管理者が未参加チャンネルへの投稿を止めている `UNJOINED_POSTS_DISABLED`）は、投稿許可なしで作ります。zoobot が参加していれば Bot として届き、参加していなければ発火の時に失敗して作成者に知らせます。標準 App は `channels:read` を持たず参加を確かめられないので、作成の確認に「zoobot がこのチャンネルに参加していないと届きません」と添えます（参加を確かめる App API は後続）。投稿許可の上限（`APP_GRANT_LIMIT`）に達したときは作りません。そのほかで Zoo が断ったときは、エラーコードではなく日本語の理由を返します（コードはログにだけ出す）。
- チャンネル宛ての本文の `@channel`・`@here` は、`@` の後ろに WORD JOINER（U+2060）を入れて、メンバー全員への通知にならないようにします（zoobot が参加していない公開チャンネルにも作れるので、作成者が自分では送れない一斉通知を zoobot に送らせないため）。`@user` のメンションはそのままです。

### メンバー宛ての制限（メンバーかどうかの確認）

メンバー宛ては、作成者と相手の両方がそのチャンネルのメンバーであることを、Zoo の Electric の Shape（`channel_users` の subset）で確かめます。並べ替えは `channel_users` の公開列（`user_id`）で書きます（Zoo は並べ替えにも公開列の制約をかける）。ただし現状の Zoo では、App が `channel_users` を読むには `channels:read` と、zoobot 自身がそのチャンネルのメンバーであることが要ります。標準 App の manifest に `channels:read` が無い、または zoobot がチャンネルに参加していないときは、確かめられないので **作らずに理由を返します**（確かめずに送ると、チャンネルの外の人に DM を送れてしまうため）。メンバー宛てを広く使えるようにするには、backend にメンバーを確かめる App API を足すか、manifest に `channels:read` を足して zoobot がチャンネルに参加する必要があります（後続）。ヘルプ（`/remind help`）にも、いまの標準の設定では作れないことがあると書いています。

前提: メンバーかどうかは作成の時だけ確かめます。作成の後に作成者や相手がチャンネルを抜けても、そのリマインダーは相手の DM に届きます。相手はボタンで完了・ブロックでき、作成者は削除できます（発火のたびに確かめるには、上と同じ API が要るため）。

### タイムゾーン

解析に使うタイムゾーンは、次の順に決めます。

1. `/remind tz <IANA 名>` で決めたもの。
2. イベントの `client_timezone`（Web・デスクトップが送る）。受け取ったら覚えておく。
3. 前に覚えた `client_timezone`（TUI・Android など送らないクライアントから実行したとき）。
4. 既定（`ZOOBOT_DEFAULT_TIME_ZONE`、既定は `Asia/Tokyo`）。このときは、作成・スヌーズ（コマンドとボタン）・ショートカットの確認と一覧に「既定のタイムゾーンで解釈しました。`/remind tz` で変えられます」と添えます（どのタイムゾーンの時刻か分かるように）。

繰り返しは、作成時のタイムゾーンの壁時計で数えます（DST で時刻はずれない）。

### 返事

コマンドとボタンの返事は、操作した人と zoobot の DM に `silent: true`（通知しない）で投稿します。DM 以外で実行したときは、そのチャンネルにエフェメラル（`response_path`）で「結果を DM に送りました」とだけ返します（エフェメラルは送れなくても続ける）。返事の ID はイベント ID から決める（UUID v5）ので、再送でも二重に投稿しません（409 は成功として扱う）。文言は日本語だけです（`client_locale` は使っていません）。

Bot との DM は `zoobot_users.dm_channel_id` に覚えて使い回します。App の無効化と再承認などで、覚えた DM への投稿が 403・404 になったときは、覚えた値を捨てて `open_dm` で開き直し、1 回だけ送り直します（別のチャンネルには同じ ID で投稿できないので、ID は前の ID とチャンネルから決め直す）。それでも 4xx なら、ログに残して終えます（ACK しないと、Zoo が再送し続けるため。作成などの操作そのものは済んでいる）。DM を開くこと自体が 4xx で拒まれたときも同じで、実行したチャンネルに一時メッセージで結果を出します。チャンネル・メンバー宛ての作成は、Bot DM を開けなくても続けます（DM は、実行したチャンネルが Bot DM かを見分けるのに使うだけ）。自分宛て（ショートカットを含む）は Bot DM が届け先なので、開けなければ作らずに、実行したチャンネルへ理由を返します。

## ショートカット

メッセージショートカットのイベントには本文が無く、メッセージの ID・チャンネル・作成者・リンクだけがあります。zoobot も本文を読まず、DM に「このメッセージをいつ知らせますか」とリンクと選択肢のボタンを出し、選ぶと本文が `[このメッセージ](<リンク>)` の自分宛てのリマインダーを作ります。リンクは `ZOOBOT_PUBLIC_URL` があれば絶対 URL、無ければ相対パス（`/channels/…?message=…`）です。Android・TUI は絶対 URL だけをリンクにするので、本番では `ZOOBOT_PUBLIC_URL`（Zoo の公開 URL）を設定します。未設定なら起動時に警告を出します。ボタンの `custom_id` に、メッセージとチャンネルの ID を入れます（Zoo は `custom_id` を保存したドキュメントと照らすので、書き換えられない）。メッセージとチャンネルの ID は、イベントの表記のまま（大文字・ハイフンなし・波括弧付き・`urn:uuid:` も）リンクと選択肢のボタンに使います（Zoo は `Uuid::parse_str` が受け付ける表記を、正規化せずに保存するため）。ボタンの `custom_id` は `:` で区切るので、ID の `:` は `!` に置き換えて入れ、選んだときに戻します（UUID の表記に `!` は現れない。最も長い表記でも `custom_id` は 100 文字以内）。

## 発火

### 2 段の処理

1. **確定**: 期限の来た `reminders`（`status = 'active' AND due_at <= now`）を `FOR UPDATE SKIP LOCKED` で最大 100 行取り、行ごとに `reminder_fires` への INSERT（`ON CONFLICT DO NOTHING`）と、次回（`next_fire_at`）・スヌーズ・状態の更新を、1 つのトランザクションで行います。本文（`rendered_content`）とメッセージ ID は、ここで決めて保存します。止まっていて過ぎた回は、まとめて 1 回にし、次回は今より後にします（遅れが 10 分を超えたら「… の予定でした」を添える）。
2. **投稿**: `reminder_fires` の `pending` で `next_attempt_at <= now` のものを `FOR UPDATE SKIP LOCKED` で最大 20 行取り、リース（2 分）を `next_attempt_at` に入れてから投稿します。各投稿を始める直前に、発火の行がまだあり `pending` かを主キーで確かめ、取り出した後（同じバッチの前の投稿を待つ間など）に完了・削除されたものは投稿しません（メンバー宛ては、ブロックもここで確かめて取り消す）。成功したら `posted`。試行の回数（`attempts`）は、投稿を試して結果が出たとき（成功・失敗）に数えます。取り出した後、停止で投稿しなかったものは数えません。

メッセージ ID は `reminder_id` と予定の時刻から決める UUID v5 で、本文も確定時に保存したものを送るので、リースが切れて試し直しても、Zoo は同じ ID・同じ内容の再送として既存のメッセージを返します（409 にならない。`backend/src/routes/messages.rs` の冪等の判定）。DM 宛ての投稿先チャンネルは最初の試行で保存し、再試行でも同じチャンネルに送ります。保存した DM への投稿が 403・404 なら、DM を開き直して 1 回だけ送り直し、発火の行の投稿先とメッセージ ID（前の ID と新しいチャンネルから UUID v5 で決める）を新しいものに移します。その後の再試行も、新しいチャンネルに同じ ID で送ります。

### ループ（ポーリングの必要性・頻度・停止条件）

- **接続との連動**: WebSocket が接続している間だけ、確定・投稿します（SDK の `SocketEvent::Connected`・`Disconnected` を発火のループに渡す）。切断中（SDK が再接続している間）は待つので、Zoo の障害の間に投稿の失敗を数えて再試行の上限を使い切りません。切断した時点で取り出し済みのものは投稿せず、リースの後に試します（試行の回数には数えない）。

- **必要性**: 期限は zoobot の DB にしか無く、Zoo からは時刻のイベントが届かないので、zoobot が時刻を見て動く必要があります。
- **頻度**: 次の期限（`min(due_at)`）か再試行（`min(next_attempt_at)`）まで眠ります。どちらも索引の先頭 1 行で求めます。眠る長さは最大 30 秒です（ほかのプロセスが足した行や時計のずれに追いつく）。作成・スヌーズでは起こします。期限の来た行が残っている間は待たずに続けます。DB の失敗の後は 5 秒待ちます。10 分ごとに保持期間の削除を行います。
- **停止条件**: Zoo との接続（セッション）が終わったとき（切断・資格情報の失効・停止）。新しい発火は取らずに抜け、投稿中のものは `ZOOBOT_SHUTDOWN_GRACE_SECONDS` まで待ちます。待ちきれなければタスクを abort します（JoinHandle を捨てるだけではタスクが動き続け、次のセッションのループと重なるため）。打ち切った投稿は、リースが切れた後に同じ ID で投稿し直します。接続し直したら、ループも始め直します。
- **再試行**: 通信の失敗・5xx・429 は 30 秒から倍にして最大 1 時間の間隔で、最大 10 回。400・403・404・409・410・422（チャンネルが見えない、投稿許可の取り消し・期限切れ、メッセージが消されて ID が衝突した、など）は試し直さず `failed` にします。`failed` になったら作成者の DM に「リマインダー #3: チャンネルに投稿できなかったため、止めました。理由: 管理者が、zoobot が参加していないチャンネルへの投稿を止めています。」のように、日本語の理由で知らせます（Zoo のエラーコードは利用者に出さず、ログと `last_error` にだけ残す）。チャンネル宛てなら、そのリマインダーを完了にします。

### ボタン

自分・メンバー宛ての発火には、ボタン（完了・20 分後・1 時間後・明日の朝）を付けます。メンバー宛てには「この人からのリマインダーを止める」も付けます。ボタンは受け取った人（`target_user_id`）だけが使えます。チャンネル宛てにはボタンを付けません（誰でも押せてしまうため）。

## 上限とスパム対策

| 上限 | 値 | 超えたとき |
| --- | --- | --- |
| 1 人の有効なリマインダー | 100 | 作らずに理由を返す |
| 1 人の作成の頻度 | 1 分に 5・1 日に 200（削除しても戻らない） | 同上 |
| 1 人のメンバー宛て（有効なもの） | 20 | 同上 |
| 1 人が受け取るメンバー宛て（有効なもの） | 50 | 同上（相手の名前は出さない） |
| ブロック | 1 人 500 | 同上 |
| `/remind`・ボタンの操作 | 1 人 1 分に 10（プロセスのメモリ） | 処理せずに「少し待って」と DM で返す（ボタンは置き換えず、押し直せる） |

上限の確認と追加は、作成者（と相手）ごとの advisory lock（`pg_advisory_xact_lock`）で直列にします。作成の頻度は、リマインダーの行ではなく作成の記録（`reminder_creations`、直近 1 日の行だけを数える）で数えるので、作ってすぐ削除しても数は戻りません。作成の記録には作成イベントの ID と発行した番号も持ち、作成のイベントが再送されたら（返事の失敗などで ACK されなかった）、リマインダーを削除した後でも作り直さず、同じ番号の作成済みとして答えます（削除した予定を復活させない）。Zoo は未 ACK の配信を作成から 30 日残し、管理者の手動の再送はその時点から 24 時間有効にするので、作成の記録は 31 日残します（頻度は直近 1 日だけを数え、再送の判定は 31 日を見る）。ブロックされた作成者からのメンバー宛ては作れず、ブロックした時点で有効なものは完了にします。完了済みをスヌーズで戻すときも、同じ上限とブロックを確かめます。ブロックのトランザクションでは、その作成者からの確定済みで未投稿の発火（再試行待ちを含む）も `cancelled` にし、投稿の直前にもブロックを確かめます（取り出した後にブロックされたもの）。

## 保持と削除

- 完了したリマインダーは 30 日後、終わった発火の記録（`posted`・`failed`）は終わってから 30 日後、作成の記録は 31 日後に、10 分ごとに最大 1000 行ずつ消します。
- 利用者が無効化された（`user.changed` で `guest_kind = "deactivated"`）ら、その人が作ったもの・その人宛てのもの・作成の記録・投稿許可の行・ブロック（両方向）・設定を消し、使われなくなった投稿許可を取り消します。zoobot が Zoo の配信の保持期間（24 時間）を超えて止まっていると、このイベントを受け取れないことがあります（そのときは残ります。発火は無効化された人の DM には届かず `failed` になる）。
- ログには本文・`data` の値・トークンを出しません。`reminder_fires.last_error` は HTTP の状態と Zoo のエラーコードだけです。

## SQL の探索上限

変数:

- `N`: `reminders` の総行数。`F`: `reminder_fires` の総行数。`B`: `reminder_blocks` の総行数。
- `A_u ≤ 100`: 1 人の有効なリマインダー。`D_u`: 1 人の完了済み（保持期間 30 日 × 1 日 200 件で `D_u ≤ 6000`）。`R_u = A_u + D_u ≤ 6100`。
- `T_u`: 1 人が受け取るメンバー宛て（有効は `≤ 50`、完了済みを含めて保持期間で上限がある）。`F_r`: 1 つのリマインダーの発火の記録（15 分間隔の繰り返しで 30 日分 `≤ 2880`）。
- `K_c = 100`（確定のバッチ）、`K_p = 20`（投稿のバッチ）、`K_g = 1000`（保持期間の削除のバッチ）。

| 処理 | SQL | 索引 | 探索上限 |
| --- | --- | --- | --- |
| 確定 | `status='active' AND due_at<=$1 ORDER BY due_at LIMIT K_c FOR UPDATE SKIP LOCKED`（投稿許可は `reminder_grants` を主キーで引く副問い合わせ） | `reminders_due (due_at) WHERE active`・`reminder_grants` の主キー | 索引の先頭から `K_c` 行（＋ほかのプロセスがロック中の行）、許可は 1 行 × `K_c` |
| 確定（行ごと） | `INSERT reminder_fires … ON CONFLICT`・`UPDATE reminders WHERE id` | 主キー | 1 行 × `K_c` |
| 取り出し | `state='pending' AND next_attempt_at<=now() ORDER BY next_attempt_at LIMIT K_p FOR UPDATE SKIP LOCKED` ＋主キーで結合（許可は `LEFT JOIN reminder_grants`） | `reminder_fires_pending (next_attempt_at) WHERE pending` | `K_p` 行 |
| 次の時刻 | 2 つの `ORDER BY … LIMIT 1` | `reminders_due`・`reminder_fires_pending` | 2 行 |
| 投稿の結果・投稿先の移動 | `UPDATE reminder_fires WHERE reminder_id AND fire_at` | 主キー | 1 行 |
| DM を忘れる・覚える | `zoobot_users WHERE user_id` | 主キー | 1 行 |
| 作成: 冪等 | `source_event_id = $1`（`reminders`、無ければ削除後も残る `reminder_creations`） | 一意索引・`reminder_creations_event` | 1 行ずつ |
| 作成・スヌーズ: 有効な件数 | `creator_id AND active LIMIT 100` | `reminders_active_by_creator` | 100 行 |
| 作成: 1 分・1 日 | `reminder_creations WHERE creator_id AND created_at > … LIMIT 5 / 200` | `reminder_creations_by_creator` | 5・200 行 |
| 作成・スヌーズ: メンバー宛ての件数 | `creator_id AND active AND kind='user' LIMIT 20` | `reminders_sent (creator_id) WHERE active AND user` | 20 行 |
| 作成・スヌーズ: 受け取る件数 | `target_user_id AND active AND kind='user' LIMIT 50` | `reminders_received (target_user_id, creator_id) WHERE active AND user` | 50 行 |
| 作成・スヌーズ: ブロック | `(user_id, blocked_user_id)` | 主キー | 1 行 |
| 作成: 番号 | `zoobot_users` の `last_reminder_number` を `INSERT … ON CONFLICT DO UPDATE`（`max(number)` と比べる） | 主キー・`reminders_number_key` を逆順 | 1 行＋1 行 |
| ブロック: 未投稿の発火の取り消し | `reminders (target_user_id, creator_id, kind='user')` と `reminder_fires` を主キーで結合、`state='pending'` | `reminders_target_user (target_user_id, creator_id)`・`reminder_fires` の主キー | その作成者からその人宛ての行（完了済みを含む、`≤ R_u`）。プランナーが pending の索引から引く計画を選んだときは、そのときの pending の行数 |
| 投稿の直前の確認（発火がまだ `pending` か、メンバー宛てはブロック）・いまの許可 | 主キー | 主キー | 1 行 |
| 一覧 | `creator_id AND active ORDER BY number LIMIT 100` | `reminders_active_by_creator` | 100 行 |
| 完了（未投稿の発火の取り消しを含む） | 主キーで 1 行、`reminder_fires` は `reminder_id = $1 AND state = 'pending'` | 主キー・`reminder_fires` の主キーの先頭 | 1 行＋その行の発火 `F_r`（保持期間の中の数） |
| 番号・ID で引く・完了・スヌーズ | `(creator_id, number)`・`id` | 一意索引・主キー | 1 行 |
| 投稿許可の差し替え | `reminder_grants WHERE (creator_id, channel_id) FOR UPDATE`・`INSERT … ON CONFLICT DO UPDATE` | 主キー | 1 行（リマインダーの数によらない） |
| 投稿許可の解放 | `DELETE reminder_grants … AND NOT EXISTS(reminders WHERE creator_id AND target_channel_id AND kind='channel')` | 主キー・`reminders_channel_grant` | 1 行＋`EXISTS` の 1 行 |
| ブロックで完了 | `target_user_id AND active AND kind='user' AND creator_id` | `reminders_received` | 該当行（`≤ 20`） |
| 保持期間（リマインダー） | `done AND completed_at < … ORDER BY completed_at LIMIT K_g` ＋主キーで削除（発火は外部キーの CASCADE で主キーの範囲） | `reminders_completed`・主キー | `K_g` 行＋その発火 `K_g × F_r`＋許可の解放（作成者×チャンネルごとに 1 回） |
| 保持期間（発火） | `state<>'pending' AND finished_at < … ORDER BY finished_at LIMIT K_g` | `reminder_fires_finished` | `K_g` 行 |
| 保持期間（作成の記録） | `reminder_id = ANY(ARRAY(… created_at < now()-31 days ORDER BY created_at LIMIT K_g))` | `reminder_creations_created`・主キー | `K_g` 行 |
| 退会 | `DELETE WHERE creator_id` / `target_user_id`・作成の記録・許可・ブロック 2 つ・設定 | `reminders_number_key`・`reminders_target_user`・`reminder_creations_by_creator`・主キー・`reminder_blocks_blocked` | `R_u + T_u` 行とその発火（その人のデータの量。全体の `N` には比例しない） |

`ORDER BY … LIMIT` は、どれも索引の順序で読み、ソートの入力は `LIMIT` の行数を超えません。`OFFSET` と上限の無い集計はありません。

### 実行計画（zoobot の DB、PostgreSQL 16）

計測の条件: docker の `postgres:16`（設定は既定）。データは偏りを持たせて作りました。

- 普通の作成者（1 人約 20 行。有効 3・完了 17。1 割がメンバー宛て、1 割がチャンネル宛て）。
- 有効 100・完了 6000（直近 1 日に 200 件）の作成者 `heavy`。チャンネル `c1` には 509 行。
- メンバー宛てを 5050 件（有効 50）受け取る `target`。
- 15 分ごとの発火を 30 日分（2880 件）持つリマインダー。
- 500 人をブロックしている人。
- 作成の記録は直近 32 日分（31 日を過ぎた行を含む）。

`VACUUM ANALYZE` の後、`EXPLAIN (ANALYZE, BUFFERS)` を初回と再実行の 2 回、加えて `plan_cache_mode = force_generic_plan` の準備済み文（sqlx は準備済み文を使う）で測りました。どの計画にも Seq Scan はありません。

| 処理 | 索引 | 300k（`N`=311,150・`F`=314,030）の共有バッファ | 1M（`N`=1,011,150・`F`=1,014,030）の共有バッファ |
| --- | --- | --- | --- |
| 確定（期限 22・75 行、許可の副問い合わせ込み） | `reminders_due`・`reminder_grants` の主キー | 60 | 195 |
| 確定（停止明け、期限 20,000 行） | `reminders_due`（100 行で止まる） | 211 | 233 |
| 取り出し（pending 20 行まで） | `reminder_fires_pending`・主キー・`reminder_grants` の主キー | 412 | 495 |
| 取り出し（停止明け、期限の来た pending 20,000 行） | 同上（20 行で止まる） | 565 | 566 |
| 番号の発行（`heavy`） | `zoobot_users` の主キー・`reminders_number_key` | 11 | 11 |
| 削除後の再送の判定（作成の記録、1 行・0 行） | `reminder_creations_event` | 3・2 | 4・3 |
| ブロック: 未投稿の発火の取り消し（`target` ← `heavy`） | 300k は `reminder_fires_pending` から、1M は `reminders_target_user`（1,525 行）から | 77 | 6,201 |
| 投稿の直前の確認（`pending` とブロック） | 主キー | 10 | 10 |
| 次の時刻 | 2 つの索引の先頭 | 6 | 7 |
| 冪等・番号・ID で引く | 一意索引 | 4 | 4 |
| 有効な件数（`heavy`、100 行） | `reminders_active_by_creator`（Index Only） | 6 | 7 |
| 1 日の件数（`heavy`、200 行） | `reminder_creations_by_creator`（Index Only） | 5 | 5 |
| 送る側の件数（`heavy`、20 行） | `reminders_sent` | 4 | 4 |
| 受け取る件数（`target`、50 行） | `reminders_received` | 4 | 4 |
| 一覧（`heavy`、100 行） | `reminders_active_by_creator` | 4 | 6 |
| 完了の発火の取り消し（発火の最も多い 1 行、2,881 件） | `reminder_fires` の主キー・`reminder_fires_pending`（BitmapAnd） | 31 | 29 |
| 投稿許可の差し替え（`heavy`・`c1`） | `reminder_grants` の主キー | 5 | 5 |
| 投稿許可の解放（`heavy`・`c1`、509 行が残る） | `reminder_grants` の主キー・`reminders_channel_grant` | 4 | 3 |
| ブロックで完了（25 行） | `reminders_received`（2 列が一致） | 439 | 449 |
| 保持期間（リマインダー 1000 行と発火） | `reminders_completed`・主キー | 9,003 | 9,004 |
| 保持期間（発火 1000 行） | `reminder_fires_finished`・主キー | 6,002 | 6,004 |
| 保持期間（作成の記録 1000 行） | `reminder_creations_created`・主キー | 5,286 | 5,287 |
| 退会: 作成の記録（作成者 `heavy`、31 日分 6100 行。作成の頻度の上限 1 日 200 件 × 31 日 = 6,200 行が上限） | `reminder_creations_by_creator` | 6,309 | 6,309 |
| 退会（作成者 `heavy`、6100 行） | `reminders_number_key` | 12,436 | 12,435 |
| 退会（受け取る `target`、6575 行） | `reminders_target_user` | 13,407 | 13,409 |

総行数を 3.25 倍にしても、どの処理の走査行数・バッファも、対象の行数（`LIMIT`・その人の行数）で決まり、ほぼ変わりません。更新を伴うもの（ブロック・保持期間・退会）のバッファは、更新した行と索引・外部キーの CASCADE の分です。

索引と SQL を見直した点（計測で見つけたもの）:

- 投稿許可は、はじめリマインダーの行ごとに持ち、作成のたびに作成者×チャンネルの全行（`heavy` の `c1` で 509 行、14,000 バッファ）を書き換えていました。作成者×チャンネルで 1 行の `reminder_grants` に分け、差し替えを 1 行の更新にしました。
- ブロックで完了は、はじめ BitmapAnd で作成者の全行（6100）を読んでいました。また 300k では、送る側・受け取る側の件数で、プランナーが期限の索引（`reminders_due`）を選び、有効な行を 45,075 行読んで捨てる計画になりました。条件と同じ部分索引（`reminders_sent`・`reminders_received`）にして、どちらも `LIMIT` の行数だけにしました。
- 作成の記録の削除は、`IN (副問い合わせ)` だと Hash Semi Join で表を Seq Scan したので、`= ANY(ARRAY(…))` にして主キーで引くようにしました。

死んだタプル: 確定のたびに `due_at` が変わる（HOT にならない）ので、`reminders_due` には死んだ索引の項目が残ります。停止明けの大量の確定をまとめて取り消した直後（`VACUUM` が索引の掃除を省いたとき）は、準備済み文の取り出しで、死んだ 20,000 件を 1 回だけ読みました（約 20,000 バッファ）。2 回目からは、死んだ項目に印が付き、約 100 バッファでした。読む量は、直近の更新の件数で決まり、総履歴には比例しません。autovacuum が既定のまま動いていることが前提です。

競合: `tests/reminders.rs` で、2 つの接続から同時に確定して、60 行が二重にならず 1 回ずつ確定することを確かめています（`SKIP LOCKED`）。作成の上限とスヌーズで戻すときの確認は、advisory lock で直列にしています。

計測していないもの: このマシンは計測時に負荷が非常に高く（load average 1000 超）、実行時間の p50・p95 は意味のある値にならないので載せていません。走査行数とバッファで判断しています。

計測に使った SQL（データの作成・計測）は PR の本文に載せています。
