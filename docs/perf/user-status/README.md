# PATCH /api/users/me/profile の計測（ステータスの保存、`profile_rev` 込み）

PR #1150 のステータスの保存（`profile_rev` の加算と `base_rev` の確認を含む）を、[docs/query-design.md](../../query-design.md) に従って 300k と 1M で測った記録です。計測に使ったスクリプト、実行計画、生の結果を、このディレクトリにまとめています。

## 計測条件

| 項目 | 値 |
| --- | --- |
| DB | PostgreSQL 16.15（Docker、`shared_buffers=128MB`、`work_mem=4MB`、`jit=off`）。`pg_stat_statements.track_planning=on` |
| マシン | Xeon Gold 5220R（96 スレッド）、メモリ 31GB、ローカル SSD。DB、バックエンド、負荷生成は同じマシンで動かした。計測中は別の作業の負荷があり、load average は 3〜12 だった |
| スキーマ | このブランチの `infra/db/migrations` を全件適用（`20261229150000_user_profile_rev.sql` を含む。計測時の名前は `20261229050000_user_profile_rev.sql` で、内容は同じ） |
| N（users） | 300,006 / 1,000,006（[load.sql](load.sql)。1M は 300k に追加して作る） |
| 偏り | `channel_user` は 1.0M / 3.1M 行。`c0` は 10 万人。利用者 1 は全チャンネル（3,000 / 10,000）に参加。30% がステータスあり |
| App | 5 件をインストールし、全 `user.*` を購読。`app_deliveries` は過去分 N/2 行。今の 1 時間の配信数 H は inst-0 が上限の 30,000、ほか 4 件が 1,000 |
| 初回 | PostgreSQL を再起動した直後の 1 回目（共有バッファは空、OS のキャッシュは残る） |
| API | `zoo_backend` の debug ビルド。`DEV_AUTH_ENABLED=true`、`X-Dev-User` を使用。接続プールは既定の 10（`DB_MAX_POOL_SIZE`）。HTTP keep-alive のクライアントで、毎回ステータスの文言を変えて送る |
| 内訳 | [bench-timing.patch](bench-timing.patch) を当てたビルドで、要求ごとに接続の取得（acquire）、各 SQL、ハンドラー全体の時間をログに出した。SQL の計画と実行の時間は `pg_stat_statements` の `mean_plan_time` と `mean_exec_time` から取った。パッチは計測用で、コミットしたコードには含めていない |

## 1 回の PATCH で発行する SQL

ステータスだけを送る場合、往復は 8 回です。認証で `BEGIN` → `active_user` → `ROLLBACK`、本体で `BEGIN` → `SELECT … FOR UPDATE` → `UPDATE users` → `own_profile` → `COMMIT` を送ります。

- `profile_rev=profile_rev+1` は同じ `UPDATE users` の SET に入れたので、文と往復は増えていません。
- `base_rev` は、`FOR UPDATE` で読んだ行の `profile_rev` とハンドラーの中で比べます。SQL は増えません。
- 409 のときは `FOR UPDATE` と `own_profile` だけを実行し、何も書かずにロールバックします。

## 探索上限と論理バッファ（トリガー内の SQL を含む）

論理バッファは、`pg_stat_statements` の `track=all` で取った shared hit＋read です（[explain.sh](explain.sh)）。トリガー内の SQL の分も含みます。各セルは 2 回目の値で、括弧内は初回の値です。生の値は [results/buffers/](results/buffers/) にあります。

| SQL | 計算量・探索上限 | 300k | 1M |
| --- | --- | --- | --- |
| 認証 `active_user` | PK 1 行。O(log N) | 119 | 120 |
| `SELECT … FOR UPDATE` | PK 1 行 | 62 | 65（66） |
| `UPDATE users`（`profile_rev` を含む、トリガー込み） | users は PK 1 行。トリガーの `app_emit` は E×I×(O(1)+H_i) | 8,597（8,574） | 8,427（8,408） |
| 応答の `own_profile` | PK 1 行と LEFT JOIN 1 行 | 20 | 21 |
| 全チャンネルに参加する利用者 1 の `UPDATE users` | 同上。`channel_user` は読まない | 8,735 | 8,507 |

- 認証の 119 は、計測ごとに新しく接続したセッションでの値で、カタログの読み込みを含みます。前回、同じ接続で 2 回目に測ったときは 5〜6 でした。
- 300k から 1M（3.3 倍）での論理バッファの差は、次のとおりです。
  - 標準条件の `UPDATE users`：8,597 → 8,427（−2.0%）。初回は 8,574 → 8,408（−1.9%）。`profile_rev` を加える前の計測では 8,405 / 8,484 で、加えた後も同じ水準です。
  - 全チャンネルに参加する利用者 1 の `UPDATE users`：8,735 → 8,507（−2.6%）。
  - `SELECT … FOR UPDATE`：62 → 65（+4.8%、3 バッファ）。初回は 66 です。増えたのは 3 バッファで、N に比例する増え方ではありません。
  - 認証：119 → 120（+0.8%）。`own_profile`：20 → 21（+5%、1 バッファ）。
  - 差は、最大でも数バッファか、`UPDATE users` のクォータ集計の揺れ（数百バッファ）の範囲です。どれも 3.3 倍の行数に比例していません。
- 実行計画は [results/plans/](results/plans/) にあります。`plan-*.txt` は 0.2ms 以上の入れ子の計画をすべて残しています。`*-rowsxloops.txt` は、行×loops が 100 以上のノードを並べたものです。
  - `users` は `Index Scan using "User_pkey"` で 1 行だけ読みます。
  - 行×loops が最大なのは、`app_emit` のクォータ集計（`Bitmap Index Scan on app_deliveries_hourly_count`、30,000 行）です。これは H_i に比例し、N には比例しません。この PR より前からある処理です。

## 同時更新（SQL だけ。pgbench `-M prepared`、30 秒）

1 トランザクションは、認証の SELECT と `BEGIN`〜`COMMIT` を合わせたものです（[run-pgb.sh](run-pgb.sh)、[results/pgbench/](results/pgbench/)）。

| 条件 | N | TPS | p50 | p95 | 最大 | 文ごとの平均（計画／実行） | 待機（100ms ごとの抽出） | デッドロック |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 1 並列、別の利用者 | 300k | 23.3 | 43.3ms | 49.5ms | 70.8ms | UPDATE 0.07／39.1ms、COMMIT 2.4ms | CPU 91% | 0 |
| 1 並列、別の利用者 | 1M | 27.3 | 35.9ms | 42.2ms | 57.5ms | UPDATE 0.07／32.9ms、COMMIT 2.5ms | CPU 89% | 0 |
| 16 並列、別の利用者 | 300k | 187.3 | 83.2ms | 129.5ms | 236.4ms | UPDATE 0.09／77.1ms、COMMIT 7.2ms | CPU 91%、Lock:object 6% | 0 |
| 16 並列、別の利用者 | 1M | 196.1 | 82.4ms | 126.1ms | 158.2ms | UPDATE 0.08／73.7ms、COMMIT 6.6ms | CPU 90%、Lock:object 7% | 0 |
| 16 並列、同じ利用者 | 300k | 19.5 | 627ms | 2,317ms | 4,566ms | FOR UPDATE の待ち 758ms、UPDATE 47.1ms | Lock:tuple 54%、transactionid 39% | 0 |
| 16 並列、同じ利用者 | 1M | 26.0 | 316ms | 2,158ms | 9,367ms | FOR UPDATE の待ち 570ms、UPDATE 34.9ms | Lock:tuple 54%、transactionid 39% | 0 |

- 計画の時間は、どの文も 0.5ms 以下でした。時間の大半は `UPDATE users` の実行で、その中身はトリガーの `app_emit` のクォータ集計です。
- 別の利用者でも COMMIT で待つのは、`users_update_home_live` の `pg_notify` のためです。COMMIT のときに、DB 全体で 1 つのロック（`Lock:object`）を取ります。
- 同じ利用者への並列の保存は、`FOR UPDATE` で 1 件ずつ順に処理されます。`base_rev` もこのロックの下で比べるので、遅れて届いた保存が後の保存を上書きすることはありません。

## API 全体と内訳（debug ビルド、30 秒）

[run-api.sh](run-api.sh) で測りました。結果は [results/api/](results/api/) にあります。各セルは平均で、括弧内は p95 です。単位は ms です。

- 「接続待ち」は、認証と本体のそれぞれが、プールから接続を得るまでの時間です。
- 「SQL」は、`FOR UPDATE`、`UPDATE`、`own_profile`、`COMMIT` を合わせた時間です。そのうち、計画の時間は `pg_stat_statements` の値です。
- 「ハンドラー」は、本体の接続待ちから COMMIT までの時間です。
- 「要求全体」には、HTTP と JSON の処理、認証のハンドラー外の部分も入ります。クライアント側で測った値です。

| 条件 | N | 件数/秒 | 要求全体 p50 / p95 / 最大 | 初回の要求 | 接続待ち 認証＋本体 | FOR UPDATE（行ロック待ちを含む） | UPDATE | COMMIT | SQL の計画 | ハンドラー |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 1 クライアント | 300k | 20.5 | 47.7 / 59.6 / 91.8 | 92.7 | 0.5＋0.5 | 0.6 | 40.8（49.5） | 3.4 | 各文 ≤0.13 | 46.1（56.5） |
| 1 クライアント | 1M | 14.5 | 65.5 / 89.5 / 148.1 | 329.8 | 0.6＋0.6 | 0.7 | 59.1（77.9） | 4.4 | 各文 ≤0.14 | 65.8（86.5） |
| 16、別の利用者 | 300k | 138.4 | 110.0 / 175.8 / 198.3 | 50〜118 | 21.7（66.0）＋21.6（66.1） | 0.6 | 61.6（88.1） | 7.2 | 0（汎用計画） | 91.7（153.4） |
| 16、別の利用者 | 1M | 114.7 | 133.4 / 209.4 / 295.0 | 76〜175 | 27.3（64.4）＋28.0（66.5） | 0.7 | 73.7（105.8） | 5.9 | 0（汎用計画） | 109.1（171.2） |
| 16、同じ利用者 | 300k | 23.5 | 418.6 / 2,321 / 3,682 | 48〜2,232 | 125.8＋125.1 | 378.6（2,034） | 38.1 | 3.2 | 0 | 545.8（2,206） |
| 16、同じ利用者 | 1M | 13.1 | 776.6 / 3,067 / 3,960 | 88〜4,572 | 224.0＋220.9 | 676.0（2,588） | 70.4 | 4.1 | 0 | 972.5（2,861） |
| 16、同じ利用者、`base_rev` あり | 300k | 275.2 | 57.2 / 65.1 / 121.3 | 44 | 10.5＋3.5 | 7.5 | 37.3 | 3.1 | 0 | 52.1（58.0） |
| 16、同じ利用者、`base_rev` あり | 1M | 144.7 | 68.1 / 308.1 / 2,161 | 56 | 20.0＋4.9 | 10.7 | 55.6 | 18.3 | 0 | 90.5（262.9） |

- 「`base_rev` あり」は、クライアントと同じく直前の応答（409 なら返ったプロフィール）の版を送ります。
  - 300k では 8,263 件のうち 7,740 件、1M では 4,386 件のうち 4,105 件が、409 `profile_conflict` でした。保存できたのは、それぞれ 523 件と 281 件です。
  - この行のハンドラー以降の列は、保存できた要求だけの値です。409 は書き込まずに返すので、`FOR UPDATE` の待ちが短く、同じ利用者への要求が詰まりません。
- 16 クライアントでは、プールの上限 10 を超えた分が接続待ちになります。別の利用者の場合、要求全体の p50 のおよそ 4 割が接続待ちです（認証と本体の 2 回）。
- 同じ利用者で `base_rev` がない場合（App と旧クライアント）は、行ロックの待ちで接続を握ったままになり、接続待ちも長くなります。これは `profile_rev` を加える前と同じ傾向です。前回は p95 が 1,980ms と 2,207ms でした。
- 1M の 1 クライアントの UPDATE（59.1ms）は、pgbench の 1M（32.9ms）や 300k より遅くなりました。計測中、同じマシンで別の作業が動いていて、load average は約 12 でした。SQL の論理バッファは 300k と同じなので、N に比例して遅くなったものではありません。
- 「SQL の計画」は、16 クライアントの計測では 0 です。接続ごとの準備済み文が汎用計画を使うためです。1 クライアントでは 1 文あたり 0.14ms 以下でした。

## 判定

- 合格：N と所属数に比例する走査はありません。`users` は PK で 1 行だけ読みます。デッドロックは 0 件でした。
  - 標準条件の `UPDATE users` は、300k と 1M（3.3 倍）で論理バッファの差が 2.0%（初回は 1.9%）です。
  - ほかの条件と文の差は、所属の多い利用者の `UPDATE users` が 2.6%、`FOR UPDATE` が 4.8%（3 バッファ）、`own_profile` が 5%（1 バッファ）、認証が 0.8% です。割合が大きいものは元のバッファ数が小さく、増えたのは 1〜3 バッファです。
- `profile_rev` の加算は同じ UPDATE の中で行うので、文、往復、論理バッファは増えていません。`base_rev` の確認も、既存の `FOR UPDATE` の行で行います。
- 既知の懸念（この PR より前からあり、この PR では変えていない処理）：
  1. `app_emit` のクォータ集計は、イベントごと・インストールごとに、その時間の配信 H_i 行を数えます。最悪時は 2 × Σ min(H_i, 30,000) 行です。
  2. `users_update_home_live` の `pg_notify` のため、users を更新するトランザクションは COMMIT で DB 全体のロックを取ります。
  3. 期限切れ処理（`expire_presence_and_status`）は、件数の上限なしに 1 つの UPDATE で処理します。

## 再実行の手順

計測専用の PostgreSQL コンテナ（既定は `zoo2-user-status-bench`、ポート 55480）を [start-db.sh](start-db.sh) で起動し、その中に `bench` という DB を作り直して測ります。イメージと設定は `infra/db/compose.yml` と同じです。`explain.sh` と `run-api.sh` は、共有バッファを空にする（初回を測る）ために PostgreSQL のサーバーを再起動します。再起動すると、そのサーバーへの接続はすべて切れるため、開発用の PostgreSQL（`zoo2-postgres-1` など）とは分けています。`start-db.sh` が付けるラベルのないコンテナは再起動せずに止まります（`BENCH_ALLOW_RESTART=1` を付けると、そのコンテナでも再起動して測ります）。`pg_stat_statements` の統計のリセットは `bench` DB の分だけで、ほかの DB の統計は消しません。この PR の結果は、作業ツリーごとに分けた環境のコンテナ `zoo2pearl-postgres-1`（ポート 55491）で測ったものです。コンテナ名、DB 名、ポート、出力先は、[env.sh](env.sh) の環境変数（`PG_CONTAINER`、`BENCH_DB`、`PG_PORT`、`OUT`）で変えられます。リポジトリのルートで `nix develop` に入ってから実行し、終わったら `docker rm -f zoo2-user-status-bench` で消します。

```sh
cd docs/perf/user-status
./start-db.sh                   # 計測専用のコンテナを起動（なければ作る）
./reset.sh                      # bench を作り直し、全マイグレーションを適用
./load.sh 300k                  # 300k のデータ（期限切れの残りも片付ける）
./explain.sh 300k               # 実行計画と論理バッファ（初回／2回目、標準の利用者と全チャンネルの利用者）
./run-pgb.sh 300k-distinct-c1 distinct 300000 1 30
./run-pgb.sh 300k-distinct-c16 distinct 300000 16 30
./run-pgb.sh 300k-same-c16 same 300000 16 30
git -C ../../.. apply docs/perf/user-status/bench-timing.patch
(cd ../../../backend && cargo build --bin zoo_backend)
./run-api.sh 300k 300000        # 1 / 16（別の利用者）/ 16（同じ利用者）/ 16（同じ利用者、base_rev あり）
./load.sh 1m                    # 1M に増やして、explain.sh・run-pgb.sh・run-api.sh を 1m で繰り返す
git -C ../../.. apply -R docs/perf/user-status/bench-timing.patch
```

出力は `$OUT`（既定は `/tmp/user-status-bench`）に書きます。`explain.sh` の全出力（1 回あたり約 1MB）もそこに残ります。
