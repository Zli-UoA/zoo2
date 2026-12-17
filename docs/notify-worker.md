# Push 配送

## 探索上限（実装前）

対象 P 人、該当する登録を合計 D 件、キューを Q 件、各参照表を最大 N 件とする。
登録は利用者索引への P 回の探索と D 件の列挙、投入は O(P log N + D log Q)。
リース取得は (ready_at,id) 索引の先頭から O(log Q + W)。W は競合しているロック行数。
処理済み行も同じ索引から 1 件ずつ消す。滞留は未処理行の部分索引の先頭 1 行。
送信開始と失効はジョブ・登録・投稿・招待・設定を各主キー 1 行、利用者は 2 行以内。
Android プレビューの添付候補は対象投稿の A 件を調べ先頭 1 件を選ぶ。失効記録の掃除は
1 回最大 128 件とロック行のスキップ。履歴の集計、再帰、OFFSET はない。

## 切り替え

1. 追加のみのマイグレーションを適用する。API の DB ロールは notify_jobs に INSERT と SELECT が必要。専用の非所有者 LOGIN ロール zoo_notify_worker を他の権限を継承しない構成で用意し、所有者が [権限 SQL](../backend/sql/notify-grants.sql) を適用する。DB への接続権限は別途必要。public と notify_private に信頼しないロールの CREATE 権限を与えない。psql -X -f backend/sql/notify-grants.sql を使い、同梱のビューも更新する。ワーカーは Core の実表や購読表を直接読めない。notify_private.delivery は有効なリースと端末世代に対応する配送データを返し、失効関数は送信開始済みの世代だけを処理する。
2. zoo2-infra の Git 管理で同じイメージの /home/nonroot/zoo_notify_worker を先に起動する。専用 DATABASE_URL は LISTEN 可能な直接接続を使う。レプリカ当たり DB_MAX_POOL_SIZE と常設 1 接続を確保する。公開 API の .env、S3 や OIDC の秘密情報は渡さない。
3. 既存の資格情報を有効な配送先ごとにワーカーに渡す。Web Push は VAPID_PUBLIC_KEY、VAPID_PRIVATE_KEY、VAPID_SUBJECT。Android は zoo2-fcm の FCM_SERVICE_ACCOUNT_JSON。APNs は zoo2-apns の APPLE_TEAM_ID と環境ごとの APNS_SANDBOX_KEY_ID、APNS_SANDBOX_PRIVATE_KEY または APNS_PRODUCTION_KEY_ID、APNS_PRODUCTION_PRIVATE_KEY。各組の未設定はその配送を無効化し、不完全な鍵は起動時に拒否する。新規の秘密鍵は不要。全方式が無効なら取得前に起動を拒否する。一部の方式が無効でも既存の該当登録が残ると準備に失敗し、リースごとに再試行する。稼働中の全レプリカに同じ有効方式を設定する。
4. 内部監視用の NOTIFY_WORKER_HOST（既定 0.0.0.0）、NOTIFY_WORKER_PORT（8084）で /healthz と /metrics を確認する。ループの停止は 503、DB 再試行中は 200。zoo_notify_ready_lag_seconds は各スクレイプ時点で処理可能な最古の未処理ジョブの期限超過秒数。空なら 0、DB 取得失敗時は NaN。処理中のリースと削除待ちは除く。success_total、failure_total、invalid_tokens_total は端末への送信成功、失敗、失効応答の件数。失効は失敗にも含む。
5. API に ZOO_NOTIFY_MODE=dedicated と有効な方式の公開設定だけを渡す。VAPID_PUBLIC_KEY、FCM_PROJECT_ID、APNS_SANDBOX_ENABLED=true、APNS_PRODUCTION_ENABLED=true をワーカーと一致させる。未設定の方式は登録を受け付けない。API から配信用の秘密鍵を外す。ZOO_DELIVERY_MODE とは独立で、ZOO_NOTIFY_MODE の未設定、空、embedded は従来のプロセス内配送。不正値は起動エラー。戻す場合は鍵と embedded を API に戻してから、残ったジョブを処理したワーカーを止める。

移行中は embedded と API の鍵読み込み、切替フラグを残す。全サービスの移行完了後、旧版の稼働がなく、
未処理ジョブを解消し、切り戻し期間も終了した時点で、移行専用の経路と設定を別変更で撤去する（item 130）。

## 配送の保証

dedicated では投稿・リアクション・招待の変更と同じトランザクションで、端末・登録世代ごとの参照を
notify_jobs に書き、NOTIFY する。投入失敗は Core の変更もロールバックする。API がコミット後に
停止してもジョブは残る。通知一覧と Electric の認可は Core が引き続き扱う。
送信準備後に一つの SQL でリース、登録世代、閲覧権限、削除、設定、配送内容の一致を確認して
送信開始を記録する。明示メンションと不在着信はミュートの例外で、通常のチャンネル投稿には all が必要。
Web と FCM の着信には DB 上の残存秒数を使う。通話終了はミュートや DND 変更後でも、
閲覧権限と登録を確認して別端末の着信を閉じる。

LISTEN の取りこぼしとリース切れを拾うため、空のときは最長 2 秒で再確認する。再接続の試行時間は別に最大 2 秒。1 プロセスで最大 8 件を並行処理する。30 秒のリース中に所有者が送信開始を記録し、失効した所有者は送れない。記録後は再送せず、同一イベントと同一招待の開始・終了それぞれを 1 日重複排除する。送信準備の失敗や停止で未着手の端末は、リース期限後に再取得する。APNs テストは端末の世代を照合し、API が 250 ms ごとに結果を確認して最大 15 秒で応答する。タイムアウト後に届く場合もある。SIGTERM と Ctrl+C で新規取得を止め、処理中のジョブを最大 45 秒待つ。

## 隔離 DB での検証

スキーマ適用済みの空 DB で所有者として psql から backend/sql/test-notify-grants.sql を実行する。ロール作成と権限 SQL の適用後、DATABASE_URL に隔離 DB 所有者、NOTIFY_TEST_DATABASE_URL に同じ DB の専用ロールを指定する。backend で次を実行する。

```sh
cargo test -p backend --lib -- --include-ignored push:: apns:: --skip incoming_call_query_budget --skip enqueue_api --test-threads=1
cargo test -p backend --bin zoo_notify_worker
```

backend/sql/test-notify-budget.sql は psql の -v total=300000 と -v total=1000000 で実行する。通話の計測は既存の incoming_call_query_budget を使う。
別途、処理済みの全行が削除期限を過ぎた分布で、未処理が 1 件と 0 件の両方を確認した。
両規模とも滞留の検索は部分索引の Index Only Scan で 1 行または 0 行、各 1 loop。
処理済み行がすべて未来のケースでは通常の ready_at 索引も選ばれる。

### 追加計測の上限

投入 1 回の P 件に対して JSON 展開は P 件、登録 D 行に対し競合確認は D 件、各行の索引更新は最大 3 本。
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
- 全標本で除外行と loops を含む走査・中間行数を検査し、各ソート入力にも上限を設け、ディスクソートと再帰を禁止する。
  100 万件時の最大論理ブロック数は同条件の 30 万件時の 2 倍 + 32 以下とした。索引高の差やページ分割を許容する。
  書き込みは ROLLBACK する。空の取得でも直前に取り消した挿入の索引エントリを処理しうるため、
  表の可視行数と論理ブロック数は区別する。初回の連続試験では取り消した大量投入の影響で
  delivery が 44 → 419 ブロックとなった。試験間の影響を分けるためキューの異なる処理の間に
  VACUUM (INDEX_CLEANUP ON) を入れた。同じ処理の 30 回の間には入れない。
  新設キューにはトリガーがない。失効関数の内部は論理ブロックで確認し、実際のトリガーは権限テストで確認する。
- API は本物のスキーマ上で、開発用認証とローカル HTTP を使い、非公開チャンネルの 1 人をメンションする
  POST /api/messages を実行する。履歴件数は処理済みキューの行数で、試行ごとの未処理ジョブは残す。
  プール上限は競合を観測できるよう 4 とし、テストビルドのみ、投稿トランザクション開始時に Toasty の接続取得を明示して計時する。
  プールの時間には新規接続も含む。投入時間は outbox 書き込み開始から投稿のコミット完了まで。
  強制競合は通常計測と別に、テスト側でキューを排他ロックし、投入の RowExclusiveLock 待ち開始から
  10 ms 以上経過したことを pg_locks.waitstart で観測してから解放する。観測値には解放後の再開時間を含めない。
  外部配信時間と本番 OIDC は対象外。送信・失効処理は別途 HTTP モックで検証する。

### 障害時の範囲

送信開始を確定した後に停止すると、その 1 端末の登録世代では実際の送信前でも欠落しうる。
外部事業者が受理した後に応答が失われた場合と区別できないため、自動再送をしない。
複数並列なら開始済みの各端末で起こりうる。事業者側の冪等性保証なしに重複と欠落の両方は防げない。
最終 SQL のスナップショット後に確定した権限変更は配信を取り消せない。外部通信中は DB ロックを保持しない。
