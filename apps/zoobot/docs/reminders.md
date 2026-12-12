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

manifest（標準 App の seed）には、`commands:read`・`ui:write`・`dm:write`・`messages:write.unjoined`・`users:read` が要ります。

## コマンド

```text
/remind [me|here|@user] <日時と本文>   作成（宛先を省くと自分）
/remind list                           有効なものの一覧（番号順）
/remind done <番号>                    完了
/remind snooze <番号> <日時>           次の 1 回だけずらす（完了済みなら有効に戻す）
/remind delete <番号>                  削除
/remind tz [<IANA 名>|reset]           タイムゾーンの表示・設定・解除
/remind block @user / unblock @user    その人からのリマインダーを止める・戻す
/remind help                           使い方
```

- 操作の語は日本語（`一覧`・`完了`・`スヌーズ`・`削除`・`ブロック`・`ヘルプ` など）でも書けます。操作の語の後ろが形に合わないとき（`/remind list the items tomorrow`）は、作成として読みます。
- 番号は作成者ごとの通し番号です（`#3`・全角数字も可）。削除しても詰めません。
- 本文は 1〜1000 文字です。日時は本文の前でも後ろでもよく、解析の規則は [日時の解析](schedule.md) のとおりです（繰り返しは 15 分以上の間隔）。
- 作成の確認には、必ず日付と曜日を出します（`日時: 2026年12月14日(月) 09:00`）。繰り返しは規則（`毎週月・水曜 10:00`）と次の 3 回、加えてタイムゾーンを出します。

### 宛先

| 宛先 | 書き方 | 届く場所 | 条件 |
| --- | --- | --- | --- |
| 自分 | 省略・`me`・`自分` | 作成者と zoobot の DM | なし |
| このチャンネル | `here`・`ここ` | コマンドを実行したチャンネル | 公開チャンネル。zoobot が参加していなければ、投稿許可（`POST /api/apps/v1/post-grants`）を取り、`context: {"grant_id"}` で投稿する |
| メンバー | `@user` | 相手と zoobot の DM（作成者の名前と、止めるボタンを付ける） | DM 以外のチャンネルで、作成者と相手の両方がそのチャンネルのメンバー。相手が Bot・無効化済みなら断る |

- 投稿許可は、同じ作成者・同じチャンネルの有効なリマインダーがあれば使い回します。使うリマインダーが無くなったら（削除・保持期間の削除・退会）、Zoo で取り消します（`DELETE /post-grants/{id}`）。
- 非公開チャンネル・DM で zoobot が参加していないときは、Zoo が `UNJOINED_CHANNEL_UNSUPPORTED` を返すので、投稿許可なしで作ります（zoobot が後で参加していれば届き、参加していなければ発火の時に失敗して作成者に知らせる）。投稿許可の上限（`APP_GRANT_LIMIT`、インストールごとに 1000 件）に達したときは作りません。

### メンバー宛ての制限（メンバーかどうかの確認）

メンバー宛ては、作成者と相手の両方がそのチャンネルのメンバーであることを、Zoo の Electric の Shape（`channel_users` の subset）で確かめます。ただし現状の Zoo では、App が `channel_users` を読むには `channels:read` と、zoobot 自身がそのチャンネルのメンバーであることが要ります。標準 App の manifest に `channels:read` が無い、または zoobot がチャンネルに参加していないときは、確かめられないので **作らずに理由を返します**（確かめずに送ると、チャンネルの外の人に DM を送れてしまうため）。メンバー宛てを広く使えるようにするには、backend にメンバーを確かめる App API を足すか、manifest に `channels:read` を足して zoobot がチャンネルに参加する必要があります（後続）。

### タイムゾーン

解析に使うタイムゾーンは、次の順に決めます。

1. `/remind tz <IANA 名>` で決めたもの。
2. イベントの `client_timezone`（Web・デスクトップが送る）。受け取ったら覚えておく。
3. 前に覚えた `client_timezone`（TUI・Android など送らないクライアントから実行したとき）。
4. 既定（`ZOOBOT_DEFAULT_TIME_ZONE`、既定は `Asia/Tokyo`）。このときは、確認に「既定のタイムゾーンで解釈しました。`/remind tz` で変えられます」と添えます。

繰り返しは、作成時のタイムゾーンの壁時計で数えます（DST で時刻はずれない）。

### 返事

コマンドとボタンの返事は、操作した人と zoobot の DM に `silent: true`（通知しない）で投稿します。DM 以外で実行したときは、そのチャンネルにエフェメラル（`response_path`）で「結果を DM に送りました」とだけ返します（エフェメラルは送れなくても続ける）。返事の ID はイベント ID から決める（UUID v5）ので、再送でも二重に投稿しません（409 は成功として扱う）。文言は日本語だけです（`client_locale` は使っていません）。

## ショートカット

メッセージショートカットのイベントには本文が無く、メッセージの ID・チャンネル・作成者・リンクだけがあります。zoobot も本文を読まず、DM に「このメッセージをいつ知らせますか」とリンクと選択肢のボタンを出し、選ぶと本文が `[このメッセージ](<リンク>)` の自分宛てのリマインダーを作ります。リンクは `ZOOBOT_PUBLIC_URL` があれば絶対 URL、無ければ Zoo が返した相対パスです。ボタンの `custom_id` に、メッセージとチャンネルの ID を入れます（Zoo は `custom_id` を保存したドキュメントと照らすので、書き換えられない）。

## 発火

### 2 段の処理

1. **確定**: 期限の来た `reminders`（`status = 'active' AND due_at <= now`）を `FOR UPDATE SKIP LOCKED` で最大 100 行取り、行ごとに `reminder_fires` への INSERT（`ON CONFLICT DO NOTHING`）と、次回（`next_fire_at`）・スヌーズ・状態の更新を、1 つのトランザクションで行います。本文（`rendered_content`）とメッセージ ID は、ここで決めて保存します。止まっていて過ぎた回は、まとめて 1 回にし、次回は今より後にします（遅れが 10 分を超えたら「… の予定でした」を添える）。
2. **投稿**: `reminder_fires` の `pending` で `next_attempt_at <= now` のものを `FOR UPDATE SKIP LOCKED` で最大 20 行取り、試行回数を足して、リース（2 分）を `next_attempt_at` に入れてから投稿します。成功したら `posted`。

メッセージ ID は `reminder_id` と予定の時刻から決める UUID v5 で、本文も確定時に保存したものを送るので、リースが切れて試し直しても、Zoo は同じ ID・同じ内容の再送として既存のメッセージを返します（409 にならない。`backend/src/routes/messages.rs` の冪等の判定）。DM 宛ての投稿先チャンネルは最初の試行で保存し、再試行でも同じチャンネルに送ります。

### ループ（ポーリングの必要性・頻度・停止条件）

- **必要性**: 期限は zoobot の DB にしか無く、Zoo からは時刻のイベントが届かないので、zoobot が時刻を見て動く必要があります。
- **頻度**: 次の期限（`min(due_at)`）か再試行（`min(next_attempt_at)`）まで眠ります。どちらも索引の先頭 1 行で求めます。眠る長さは最大 30 秒です（ほかのプロセスが足した行や時計のずれに追いつく）。作成・スヌーズでは起こします。期限の来た行が残っている間は待たずに続けます。DB の失敗の後は 5 秒待ちます。10 分ごとに保持期間の削除を行います。
- **停止条件**: Zoo との接続（セッション）が終わったとき（切断・資格情報の失効・停止）。新しい発火は取らずに抜け、投稿中のものは `ZOOBOT_SHUTDOWN_GRACE_SECONDS` まで待ちます。打ち切った投稿は、リースが切れた後に同じ ID で投稿し直します。接続し直したら、ループも始め直します。
- **再試行**: 通信の失敗・5xx・429 は 30 秒から倍にして最大 1 時間の間隔で、最大 10 回。400・403・404・409・410・422（チャンネルが見えない、投稿許可の取り消し・期限切れ、メッセージが消されて ID が衝突した、など）は試し直さず `failed` にします。`failed` になったら作成者の DM に知らせ、チャンネル宛てならそのリマインダーを完了にします。

### ボタン

自分・メンバー宛ての発火には、ボタン（完了・20 分後・1 時間後・明日の朝）を付けます。メンバー宛てには「この人からのリマインダーを止める」も付けます。ボタンは受け取った人（`target_user_id`）だけが使えます。チャンネル宛てにはボタンを付けません（誰でも押せてしまうため）。

## 上限とスパム対策

| 上限 | 値 | 超えたとき |
| --- | --- | --- |
| 1 人の有効なリマインダー | 100 | 作らずに理由を返す |
| 1 人の作成の頻度 | 1 分に 5・1 日に 200 | 同上 |
| 1 人のメンバー宛て（有効なもの） | 20 | 同上 |
| 1 人が受け取るメンバー宛て（有効なもの） | 50 | 同上（相手の名前は出さない） |
| ブロック | 1 人 500 | 同上 |
| `/remind`・ボタンの操作 | 1 人 1 分に 10（プロセスのメモリ） | 処理せずに「少し待って」と返す |

上限の確認と追加は、作成者（と相手）ごとの advisory lock（`pg_advisory_xact_lock`）で直列にします。ブロックされた作成者からのメンバー宛ては作れず、ブロックした時点で有効なものは完了にします。

## 保持と削除

- 完了したリマインダーは 30 日後、終わった発火の記録（`posted`・`failed`）は終わってから 30 日後に、10 分ごとに最大 1000 行ずつ消します。
- 利用者が無効化された（`user.changed` で `guest_kind = "deactivated"`）ら、その人が作ったもの・その人宛てのもの・ブロック（両方向）・設定を消し、使われなくなった投稿許可を取り消します。zoobot が Zoo の配信の保持期間（24 時間）を超えて止まっていると、このイベントを受け取れないことがあります（そのときは残ります。発火は無効化された人の DM には届かず `failed` になる）。
- ログには本文・`data` の値・トークンを出しません。`reminder_fires.last_error` は HTTP の状態と Zoo のエラーコードだけです。

## SQL の探索上限

変数:

- `N`: `reminders` の総行数。`F`: `reminder_fires` の総行数。`B`: `reminder_blocks` の総行数。
- `A_u ≤ 100`: 1 人の有効なリマインダー。`D_u`: 1 人の完了済み（保持期間 30 日 × 1 日 200 件で `D_u ≤ 6000`）。`R_u = A_u + D_u ≤ 6100`。
- `T_u`: 1 人が受け取るメンバー宛て（有効は `≤ 50`、完了済みを含めて保持期間で上限がある）。`F_r`: 1 つのリマインダーの発火の記録（15 分間隔の繰り返しで 30 日分 `≤ 2880`）。
- `K_c = 100`（確定のバッチ）、`K_p = 20`（投稿のバッチ）、`K_g = 1000`（保持期間の削除のバッチ）。

| 処理 | SQL | 索引 | 探索上限 |
| --- | --- | --- | --- |
| 確定 | `status='active' AND due_at<=$1 ORDER BY due_at LIMIT K_c FOR UPDATE SKIP LOCKED` | `reminders_due (due_at) WHERE active` | 索引の先頭から `K_c` 行（＋ほかのプロセスがロック中の行） |
| 確定（行ごと） | `INSERT reminder_fires … ON CONFLICT`・`UPDATE reminders WHERE id` | 主キー | 1 行 × `K_c` |
| 取り出し | `state='pending' AND next_attempt_at<=now() ORDER BY next_attempt_at LIMIT K_p FOR UPDATE SKIP LOCKED` ＋主キーで結合 | `reminder_fires_pending (next_attempt_at) WHERE pending` | `K_p` 行 |
| 次の時刻 | 2 つの `ORDER BY … LIMIT 1` | `reminders_due`・`reminder_fires_pending` | 2 行 |
| 投稿の結果 | `UPDATE reminder_fires WHERE reminder_id AND fire_at` | 主キー | 1 行 |
| 作成: 冪等 | `source_event_id = $1` | 一意索引 | 1 行 |
| 作成: 有効な件数 | `creator_id AND active LIMIT 100` | `reminders_active_by_creator` | 100 行 |
| 作成: 1 分・1 日 | `creator_id AND created_at > … LIMIT 5 / 200` | `reminders_created_by_creator` | 5・200 行 |
| 作成: メンバー宛ての件数 | `creator_id AND active AND kind='user' LIMIT 20` | `reminders_active_by_creator` | `A_u ≤ 100` 行 |
| 作成: 受け取る件数 | `target_user_id AND active AND kind='user' LIMIT 50` | `reminders_target_user` | 50 行＋受け取る自分宛て（`A_u`）`≤ 150` 行 |
| 作成: ブロック | `(user_id, blocked_user_id)` | 主キー | 1 行 |
| 作成: 番号 | `max(number) WHERE creator_id` | `reminders_number_key` を逆順 | 1 行 |
| 一覧 | `creator_id AND active ORDER BY number LIMIT 100` | `reminders_active_by_creator` | 100 行 |
| 番号・ID で引く・完了・スヌーズ | `(creator_id, number)`・`id` | 一意索引・主キー | 1 行 |
| 投稿許可の使い回し | `creator_id, target_channel_id … ORDER BY created_at DESC LIMIT 1` | `reminders_channel_grant`（有効・許可ありの部分索引） | 1 行 |
| 投稿許可が使われているか | `EXISTS(post_grant_id = $1)` | `reminders_post_grant` | 1 行 |
| ブロックで完了 | `target_user_id AND active AND creator_id` | `reminders_target_user (target_user_id, status, creator_id)` | 該当行（`≤ 20`） |
| 保持期間（リマインダー） | `done AND completed_at < … ORDER BY completed_at LIMIT K_g` ＋主キーで削除（発火は外部キーの CASCADE で主キーの範囲） | `reminders_completed`・主キー | `K_g` 行＋その発火 `K_g × F_r` |
| 保持期間（発火） | `state<>'pending' AND finished_at < … ORDER BY finished_at LIMIT K_g` | `reminder_fires_finished` | `K_g` 行 |
| 退会 | `DELETE WHERE creator_id` / `target_user_id`・ブロック 2 つ・設定 | `reminders_created_by_creator`・`reminders_target_user`・主キー・`reminder_blocks_blocked` | `R_u + T_u` 行とその発火（その人のデータの量。全体の `N` には比例しない） |

`ORDER BY … LIMIT` は、どれも索引の順序で読み、ソートの入力は `LIMIT` の行数を超えません。`OFFSET` と上限の無い集計はありません。

### 実行計画（zoobot の DB、PostgreSQL 16）

計測の条件: docker の `postgres:16`（設定は既定）。データは偏りを持たせて作りました。

- 普通の作成者（1 人約 20 行。有効 3・完了 17。1 割がメンバー宛て、1 割がチャンネル宛て）。
- 有効 100・完了 6000（直近 1 日に 200 件）の作成者 `heavy`。
- メンバー宛てを 5050 件（有効 50）受け取る `target`。
- 15 分ごとの発火を 30 日分（2880 件）持つリマインダー。
- 500 人をブロックしている人。

`VACUUM ANALYZE` の後、`EXPLAIN (ANALYZE, BUFFERS)` を初回と再実行の 2 回、加えて `plan_cache_mode = force_generic_plan` の準備済み文（sqlx は準備済み文を使う）で測りました。どの計画にも Seq Scan はありません。

| 処理 | 索引 | 300k（`N`=311,150・`F`=314,030）の共有バッファ | 1M（`N`=1,011,150・`F`=1,014,030）の共有バッファ |
| --- | --- | --- | --- |
| 確定（期限 23・80 行） | `reminders_due` | 58 | 194 |
| 確定（停止明け、期限 20,000 行） | `reminders_due`（100 行で止まる） | 211 | 233 |
| 取り出し（pending 11〜20 行） | `reminder_fires_pending`・主キー | 488 | 484 |
| 取り出し（停止明け、期限の来た pending 20,000 行） | 同上（20 行で止まる） | 564 | 563 |
| 次の時刻 | 2 つの索引の先頭 | 6 | 7 |
| 冪等・番号・ID で引く | 一意索引 | 4 | 4 |
| 有効な件数（`heavy`、100 行） | `reminders_active_by_creator`（Index Only） | 6 | 7 |
| 1 日の件数（`heavy`、200 行） | `reminders_created_by_creator`（Index Only） | 9 | 9 |
| 受け取る件数（`target`、50 行） | `reminders_target_user` | 6 | 7 |
| 一覧（`heavy`、100 行） | `reminders_active_by_creator` | 4 | 6 |
| 投稿許可の使い回し（`heavy`、完了 500 行を含むチャンネル） | `reminders_channel_grant`（逆順、1 行） | 3 | 3 |
| 投稿許可が使われているか | `reminders_post_grant`（Index Only） | 2 | 2 |
| ブロックで完了（25 行） | `reminders_target_user`（3 列が一致） | 540 | 516 |
| 保持期間（リマインダー 1000 行と発火） | `reminders_completed`・主キー | 9,003 | 9,004 |
| 保持期間（発火 1000 行） | `reminder_fires_finished`・主キー | 6,002 | 6,004 |
| 退会（作成者 `heavy`、6100 行） | `reminders_created_by_creator` | 18,829 | 20,050 |
| 退会（受け取る `target`、6575 行） | `reminders_target_user` | 13,488 | 13,636 |

総行数を 3.25 倍にしても、どの処理の走査行数・バッファも、対象の行数（`LIMIT`・その人の行数）で決まり、ほぼ変わりません。更新を伴うもの（ブロック・保持期間・退会）のバッファは、更新した行と索引・外部キーの CASCADE の分です。

索引を見直した点（計測で見つけたもの）:

- 投稿許可の判定は、はじめ `(creator_id, target_channel_id)` の索引で、作成者がそのチャンネルに作った完了済みの行（`heavy` で 509 行）まで読んでいました。使い回しは「有効・許可あり」の部分索引（`created_at` 付き）で 1 行、使われているかは `post_grant_id` の索引で 1 行にしました。
- ブロックで完了は、はじめ `reminders_target_user` と `reminders_created_by_creator` の BitmapAnd で、作成者の全行（6100）を読んでいました。`reminders_target_user` に `creator_id` を足し、該当行だけにしました。

死んだタプル: 確定のたびに `due_at` が変わる（HOT にならない）ので、`reminders_due` には死んだ索引の項目が残ります。停止明けの大量の確定をまとめて取り消した直後（`VACUUM` が索引の掃除を省いたとき）は、準備済み文の取り出しで、死んだ 20,000 件を 1 回だけ読みました（20,025 バッファ）。2 回目からは、死んだ項目に印が付き、106 バッファでした。読む量は、直近の更新の件数で決まり、総履歴には比例しません。autovacuum が既定のまま動いていることが前提です。

競合: `tests/reminders.rs` で、2 つの接続から同時に確定して、60 行が二重にならず 1 回ずつ確定することを確かめています（`SKIP LOCKED`）。作成の上限は advisory lock で直列にしています。

計測していないもの: このマシンは計測時に負荷が非常に高く（load average 1000 超）、実行時間の p50・p95 は意味のある値にならないので載せていません。走査行数とバッファで判断しています。

計測に使った SQL（データの作成・計測）は PR の本文に載せています。
