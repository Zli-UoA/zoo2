# Push 配送

## 探索上限（実装前）

キュー Q 件、今回の宛先 P 件、各利用者の登録 D 件、各参照表最大 N 件。
投入は一括で O(P log Q)。取得は (ready_at,id) の先頭 1 行を対象に
O(log Q)、競合中は同時 claim 数 W 分までのロック行を飛ばす。
リースの照合と完了は主キー 1 行。外部通信の前にトランザクションを閉じる。
期限切れの処理済み行も同じ索引から 1 件ずつ消す。全件集計はせず先頭の遅延を測る。
通知、招待、会員、ミュート、DND、投稿、登録は各キー 1 行、端末列挙は
user_id 索引の D 行で O((D+1) log N)。履歴のソート、再帰、OFFSET はない。

## 切り替え

1. 追加のみのマイグレーションを適用する。API の DB ロールは notify_jobs に INSERT と SELECT が必要。専用の非所有者 LOGIN ロール zoo_notify_worker を他の権限を継承しない構成で用意し、所有者が [権限 SQL](../backend/sql/notify-grants.sql) を適用する。DB への接続権限は別途必要。新規ロールで検証し、既存の過剰な権限は別途取り除く。
2. zoo2-infra の Git 管理で同じイメージの /home/nonroot/zoo_notify_worker を先に起動する。専用 DATABASE_URL は LISTEN 可能な直接接続を使う。レプリカ当たり DB_MAX_POOL_SIZE と常設 1 接続を確保する。公開 API の .env、S3 や OIDC の秘密情報は渡さない。
3. 既存の資格情報を有効な配送先ごとにワーカーに渡す。Web Push は VAPID_PUBLIC_KEY、VAPID_PRIVATE_KEY、VAPID_SUBJECT。Android は zoo2-fcm の FCM_SERVICE_ACCOUNT_JSON。APNs は zoo2-apns の APPLE_TEAM_ID と環境ごとの APNS_SANDBOX_KEY_ID、APNS_SANDBOX_PRIVATE_KEY または APNS_PRODUCTION_KEY_ID、APNS_PRODUCTION_PRIVATE_KEY。各組の未設定はその配送を無効化し、不完全な鍵は起動時に拒否する。新規の秘密鍵は不要。全配送先が無効でもジョブを消費するので、切り替える前に設定を確認する。
4. 内部監視用の NOTIFY_WORKER_HOST（既定 0.0.0.0）、NOTIFY_WORKER_PORT（8084）で /healthz と /metrics を確認する。ループの停止は 503、DB 再試行中は 200。zoo_notify_ready_lag_seconds は直近の取得時の期限超過秒数で、空なら 0。success_total、failure_total、invalid_tokens_total は端末への送信成功、失敗、失効応答の件数。失効は失敗にも含む。
5. API に ZOO_NOTIFY_MODE=dedicated と有効な方式の公開設定だけを渡す。VAPID_PUBLIC_KEY、FCM_PROJECT_ID、APNS_SANDBOX_ENABLED=true、APNS_PRODUCTION_ENABLED=true をワーカーと一致させる。未設定の方式は登録を受け付けない。API から配信用の秘密鍵を外す。ZOO_DELIVERY_MODE とは独立で、ZOO_NOTIFY_MODE の未設定、空、embedded は従来のプロセス内配送。不正値は起動エラー。戻す場合は鍵と embedded を API に戻してから、残ったジョブを処理したワーカーを止める。

## 配送の保証

Core の投稿・通知・招待のコミット後に、API が送信先ごとの参照をまとめて登録し、同じトランザクションで NOTIFY する。API の異常終了や登録失敗で Push が欠ける可能性がある。通知一覧と Electric の認可は変わらない。端末には送信前に権限、ミュート、DND、削除、登録を再照合する。ミュート中はメンションも外部配送を抑止する。着信は有効な招待だけを送り、終了通知は終了済みの招待だけを送る。

LISTEN の取りこぼしとリース切れを拾うため、空のときは最長 2 秒で再確認する。再接続の試行時間は別に最大 2 秒。1 プロセスで最大 8 件を並行処理する。30 秒のリース中に所有者が送信開始を記録し、失効した所有者は送れない。記録後は再送せず、同一イベントと同一招待の開始・終了それぞれを 1 日重複排除する。開始後の障害やタイムアウトで未送信の端末に届かない場合がある。APNs テストは端末の世代を照合し、API が 250 ms ごとに結果を確認して最大 15 秒で応答する。タイムアウト後に届く場合もある。SIGTERM と Ctrl+C で新規取得を止め、処理中のジョブを最大 45 秒待つ。

## 隔離 DB での検証

スキーマ適用済みの空 DB でロール作成前に psql から backend/sql/test-notify-grants.sql を実行する。ロール作成と権限 SQL の適用後、DATABASE_URL に隔離 DB 所有者、NOTIFY_TEST_DATABASE_URL に同じ DB の専用ロールを指定する。backend で次を実行する。

```sh
cargo test -p backend --lib -- --include-ignored push:: apns:: --skip incoming_call_query_budget --skip enqueue_api --test-threads=1
cargo test -p backend --bin zoo_notify_worker
```

backend/sql/test-notify-budget.sql は psql の -v total=300000 と -v total=1000000 で実行する。通話の計測は既存の incoming_call_query_budget を使う。

### 追加計測の上限

投入 1 回の P 件に対して JSON 展開と競合確認は P 件、各行の索引更新は最大 2 本。
状態照会・送信開始・テスト完了・掃除・購読世代確認と削除は主キー各 1 行。
同時に取得中の W 接続に対して先頭から最大 W 行を検査する（別の長時間ロックを除く）。
権限確認は users が受信者と送信者の合計 2 行、他表は各 1 行。
1 チャンネルへの投稿 API は参加者 2 人、宛先 1 人で固定する。

[条件別の実測値](notify-worker-results.md) は Docker Desktop（12 vCPU、約 7.75 GiB）上の
PostgreSQL 16.15、shared_buffers 128 MiB、work_mem 4 MiB、effective_cache_size 4 GiB、
random_page_cost 4、統計目標 100、JIT 無効で測った。データ投入後に ANALYZE し、キャッシュは捨てていない。
初回も含めて各接続 30 回、単独と 8 同時、custom と generic の両方で実行した。

再現には schema.sql を適用した使い捨て DB を使う。API テストは投稿とジョブを残すため、毎回空の DB を用意する。
NOTIFY_BUDGET_URL は 127.0.0.1 のテスト用接続先、NOTIFY_BUDGET_OUTPUT はローカルの出力先に設定する。
ワーカーや外部サービスを起動せず、配送資格情報も設定しない。backend から実行する。

```sh
mkdir -p "$NOTIFY_BUDGET_OUTPUT"
python3 tests/notify/plans.py
ZOO_NOTIFY_MODE=dedicated cargo test -p backend --lib push::worker::budget::enqueue_api -- --ignored
python3 tests/notify/report.py > ../docs/notify-worker-results.md
```

- plans.py は本体の SQL リテラルと、Toasty のモデル・登録照合条件に対応する SELECT と DELETE を使う。
  参照表の検索キーと型を再現した別スキーマを作り、履歴の大半を同じ受信者に集中させる。
  対象あり（末尾 1）、ミュート（末尾 2）、存在しない通知、終了前の招待、失効したリースも検査する。
  SQL の初回計画と全標本は規模・計画・同時数別の JSON に保存する。NOTIFY は実行計画を持たず、API 計測に含める。
- 全標本で除外行と loops を含む走査・中間行数を検査し、ソートと再帰を禁止する。
  100 万件時の最大論理ブロック数は同条件の 30 万件時の 2 倍 + 32 以下とした。索引高の差やページ分割を許容する。
  書き込みは ROLLBACK する。空の取得でも直前に取り消した挿入の索引エントリを処理しうるため、
  表の可視行数と論理ブロック数は区別する。新設キューにはトリガーがない。
- API は本物のスキーマ上で、開発用認証とローカル HTTP を使い、非公開チャンネルの 1 人をメンションする
  POST /api/messages を実行する。履歴件数は処理済みキューの行数で、試行ごとの未処理ジョブは残す。
  プール上限は競合を観測できるよう 4 とし、テストビルドのみ、投入時に Toasty の接続取得を明示して計時する。
  プールの時間には新規接続も含む。投稿本体の接続取得は HTTP 全体にだけ含む。
  強制競合は通常計測と別に、テスト側でキューを排他ロックし、投入の RowExclusiveLock 待ち開始から
  10 ms 以上経過したことを pg_locks.waitstart で観測してから解放する。観測値には解放後の再開時間を含めない。
  外部配信時間と本番 OIDC は対象外。送信・失効処理は別途 HTTP モックで検証する。

### 障害時の範囲と対策候補

Core のコミット後、キューのコミット前に API が停止すると、その一括投入の全宛先で Push が欠けうる。
投稿・招待・通知一覧は残り、API は投入エラーを記録しても投稿の成功を返す。
対策候補は、宛先決定と同一トランザクションで配送参照を書き込む outbox 方式。
キュー障害が投稿を止める場合の扱いと、旧 API との混在期間を決めてから導入する。

取得後でも started を記録する前ならリース切れで再取得できる。記録後に停止すると、そのジョブの
利用者の未送信端末（初回送信前なら全端末）に欠落しうる。他のジョブはそれぞれの状態に従う。
端末・登録世代ごとの進捗を保存すれば、未着手の端末だけを再開できる。
事業者が受理してから記録するまでの通信断には、事業者側の冪等性保証がない限り重複リスクが残る。
