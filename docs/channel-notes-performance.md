# チャンネルノートの取得・書き込み・期限切れ削除の探索量

## 設計時の変数と上限

無関係なノート履歴を N、対象チャンネルの有効ノート数を K（API 上限 500）、旧版の API が論理削除で残した行の数を D、期限切れノートの削除バッチを B、cleanup が 1 回で調べるチャンネル数を C とする。削除は物理削除になったため、新しく D が増えることはない。K・D は固定し、N を 30 万件・100 万件へ増やして比較する。

| 処理 | 探索の上限 | 主な索引 |
| --- | --- | --- |
| 一覧 | 応答・メモリは 1 ページ K_page ≤ 200（既定 50）。本文を含まないため、応答サイズは K_page × メタデータ分。SQL は 2 つに分かれる: (1) `order_token` の集約 (ページ継続時の並び競合検出) がチャンネルの有効ノート K 行全体、(2) ページ読み取りが O(log N + K)。`idx_channel_notes_channel_position` は (channel_id, position) で id を含まないため、走査のあと (position, id) の Incremental Sort を挟む。after が空でないページも `CASE WHEN $2 = ''` は (position, id) への直接シークにならず、同じチャンネルの K ≤ 500 範囲内の走査になる | `idx_channel_notes_channel_position` |
| 単一取得 | O(log N + K)。generic plan でも K 行以内 | 主キー、`channel_id` 索引 |
| 作成 | 有効ノート数の確認が O(K)（上限判定）、最大位置の取得が O(log K + 1)、INSERT 1 行。最大 position が `i32::MAX` のときだけ、有効ノート K 行の `(position, id)` 連番への詰め直し (O(K log K)) が追加で走る。E2EE trigger は `channels` の主キー | 有効ノートの部分索引、`Channel_pkey` |
| 更新・削除 | 主キーと `channel_id` で 1 行。削除は `DELETE` で 1 行を物理削除する。generic plan でも K 行以内 | 主キー、`channel_id` 索引 |
| 並べ替え | 現在順序の読み取りが ORDER BY 込みで K 行、更新は有効ノート K 行。API 全体は要求順のソートを含め最悪 O(K log K) | 有効ノートの部分索引 |
| 期限切れ削除 | 1 回の page は C=100 チャンネル。各チャンネルの存在確認は期限切れ索引で `LIMIT 1` の点検索（返却 0〜1 行）。削除は候補 B=100 行を読み、その中の未ロック行を削除する。ロック済み行は走査を延ばさず、次の回転で再訪する | `idx_channel_notes_expired`、主キー |
| 暗号化 trigger | 対象チャンネルの有効ノート K 行と、旧版の論理削除行（24 時間以内）の存在確認。返却は 0〜1 行 | `idx_channel_notes_channel_updated` |

N はどの処理の探索上限にも入れない。無関係なチャンネルのノートは `channel_id` の索引範囲外であり、一覧・書き込み・削除の対象にならない。API は有効ノートが 500 件に達している状態の作成を `409 Conflict` で拒否するため、K の最悪値は 500 件である。一覧は、1 要求あたりの応答件数・転送量・メモリが SQL の LIMIT で K_page ≤ 200（既定 50）に制限される一方、SQL 側の走査は対象チャンネルの有効ノート K ≤ 500 の範囲に収まる。有効ノート一覧はページ継続の競合検出に `order_token` を使うため、同じ文でチャンネルの有効ノート K 行全体を (position, id) 順に 1 回集約する。これは K に比例し N に依存しない。`idx_channel_notes_channel_position` は (channel_id, position) で id を含まないため、一覧の走査は (position, id) の Incremental Sort を挟み、after が空でないページでも `CASE WHEN $2 = ''` は (position, id) への直接シークにならず、同じチャンネルの K ≤ 500 範囲内の走査になる。以下の 50 件計測は代表値で、一覧は O(K)、並べ替えは更新 O(K) に加えてソート分の O(K log K) が上乗せされる。

### 削除済みノートの保持量

削除したノートは保持しない。`DELETE /api/channels/{channel_id}/notes/{note_id}` は主キーで 1 行を物理削除し、削除済み一覧と復元の API はない。旧版の API が論理削除で残した行（D）は API から読めず、cleanup ワーカーが削除から 24 時間後に最大 100 行のバッチで物理削除する。cleanup と `deleted_at` 列・索引は、旧版の行がなくなってから別の PR で削除する。

## 検証結果

PostgreSQL 16.15、JIT 無効。`infra/db/compose.yml` の PostgreSQL（`infra/db/postgres` の pg_bigm 入りイメージ。WSL2 上の Docker）に規模ごとの空の DB を作り、全 migration を適用して、Rust の統合テストから `EXPLAIN (ANALYZE, BUFFERS, TIMING OFF, FORMAT JSON)` を実行した。probe は本番と同じ位置にパラメーターを置き、対象 ID を `EXECUTE` の引数で渡す。単独 30 回は custom plan（バインド値で計画）、8 同時×30 回は `force_generic_plan`（値を参照しない計画）で、初回も捨てない。API は実際の Axum Router を in-process で呼び、認証・プール待ち・トランザクション・シリアライズを含む。HTTP ネットワークとブラウザー描画は含まない。debug build の参考値である。有効ノート一覧の probe は本番と同じ SQL（メタデータ列 + `order_token` を出す `ordering` CTE + 外側の `ORDER BY page.position, page.id`）を使う。

### fixture

- 対象チャンネル: 有効 50 件（API 上限 K=500 の代表値）、空 0 件、旧版の論理削除行 100 件（24 時間以内 50 件、期限切れ 50 件。cleanup の計測用）。
- 無関係な履歴: 別チャンネルに N=300,000 / 1,000,000 件のノート。10% は期限切れ、残りは有効。
- API 書き込み用に UUID のノートを 8 件作成し、8 同時の更新で共有する。削除は、各回で対象のノートを先にすべて作成し、作成が終わってから削除をまとめて始めて、削除だけの時間を計測する（有効ノート数は変わらない）。
- 計測対象の INSERT/UPDATE/DELETE は本番 trigger を有効にする。fixture の大量投入だけ trigger を外す。
- deep page の probe は、50 件の対象チャンネルで有効一覧の 40 番 (41 件目) の `(position, id)` をカーソルに使い、LIMIT 10 で続きのページを読む。

### SQL の走査量と論理バッファ

行数は関係ごとの Actual Rows と除外行に loops を掛けた合計。論理バッファは hit+read。`work()` が合否に使うのは「各条件の絶対上限（ノート系 256 行、cleanup page 2,048 行）」と「`Temp Written Blocks == 0`（ディスク退避なし）」で、custom plan (同時 1) と generic plan (同時 8) の両サンプルに適用し、`work.json` には deep page の 1 条件を含む全 12 条件を `/custom` と `/generic` の計 24 エントリに分けて記録する。論理バッファと中間行・ソート入力は記録値であり、合否の上限ではない (`compare-channel-notes-work.py` が 24 エントリすべてについて 2 規模間の比率で別途検証する)。

全条件を、物理削除にした版（2026-12-17）で計測し直した。値は custom plan と generic plan の大きい方。

| 条件 | 30 万件 行数 / ブロック | 100 万件 行数 / ブロック |
| --- | ---: | ---: |
| 一覧（after なし・既定 50 件ページ） | 100 / 19 | 100 / 19 |
| 一覧（空） | 0 / 15 | 0 / 15 |
| 一覧 deep page（after = 40 番の位置・10 件） | 100 / 19 | 100 / 19 |
| 単一取得 | 1 / 4 | 1 / 4 |
| 作成位置の最大値 | 1 / 4 | 1 / 4 |
| 更新（trigger 込み） | 2 / 254 | 2 / 257 |
| 削除（物理削除） | 2 / 8 | 2 / 8 |
| 並べ替え 1 行（trigger 込み） | 1 / 289 | 1 / 290 |
| cleanup page（100 チャンネル） | 200 / 404 | 200 / 404 |
| cleanup delete（候補 100 行） | 150 / 505 | 150 / 505 |
| 平文 trigger の channels 点検索 | 1 / 4 | 1 / 4 |
| 暗号化 trigger の存在確認 | 1 / 4 | 1 / 4 |

`compare-channel-notes-work.py` は 24 エントリすべてを `bounded` と判定した。

N が 3.3 倍になっても、全条件で走査行数は同じで、論理バッファの差は索引の高さ・ページ配置による数ブロック以内だった。一覧の 100 行は、`order_token` の集約が対象チャンネルの有効ノート 50 行を読み、ページ読み取りが同じ 50 行 (ページ末尾で LIMIT が打ち切る前に索引範囲をなめる generic plan サンプルを含む) を読む合計である。deep page も同じ 100 行で、custom plan では `position >= カーソル位置` が索引条件に入るためページ側は 9 行だけ読むが、generic plan では `CASE WHEN $2 = ''` が Filter に残りチャンネルの有効範囲の先頭から読み直すため、上限値は最初のページと同じになる。一覧のブロックは旧計測 (本文を含む 1 文クエリ) の 5 から 19 へ増えたが、増分は集約の追加走査 (索引・ヒープの再訪問) であって N には依存しない (2 規模で同値)。更新・並べ替えの 250〜290 ブロックは、対象チャンネルの 50 件の索引・ヒープ更新と trigger の点検索であり、無関係な N 件の履歴ではない。物理削除は主キーで 1 行を読んで消すだけで 6〜8 ブロックだった。`DELETE` は行を削除済みにするだけで、索引の項目は更新しない（索引と GIN の片付けは VACUUM が行う）。また `BEFORE INSERT OR UPDATE` の平文 trigger も動かない。cleanup delete の 150 行は、候補 100 行の索引走査とその中の未ロック 50 行の削除である。ロック済み行が先頭にあっても候補の読み取りは 100 行で止まり、スキップした行は次の回転で再び候補になる。暗号化 trigger の存在確認は、両規模とも 1 行・4 ブロックだった。並べ替え・作成の位置詰め直し (`i32::MAX` 回避) は有効ノート K 行の更新であり、この fixture では発生しない (位置が 0..49 のため)。

実行計画の形は、一覧が `idx_channel_notes_channel_position` の Index Scan（チャンネルの有効範囲を位置順に読む）→ (position, id) の Incremental Sort → `md5` 集約 (`ordering`) と、同じ Index Scan → Incremental Sort → LIMIT (`page`) を Nested Loop Left Join で結合した形 (空ページでも `order_token` 行を必ず返す LEFT JOIN) で、物理削除が `channel_notes_pkey` の Index Scan（1 行。`channel_id`・`version`・`deleted_at` は Filter）、cleanup の存在確認と削除候補が `idx_channel_notes_expired`、暗号化 trigger が `idx_channel_notes_channel_updated` の Index Scan で、いずれも対象チャンネルの索引範囲で止まる。一覧の after が空のページは `page` 側の Incremental Sort が LIMIT に 50 行流した時点で走査を止め、after が空でないページも custom plan では `position >= カーソル位置` が索引条件に入る一方、generic plan（8 同時）では `CASE WHEN $2 = ''` が Filter に残ってチャンネルの有効範囲の先頭から読み直す。いずれの形でも走査は対象チャンネルの K ≤ 500 範囲内であり、無関係な N 件を全件走査する Seq Scan はない。

100 万件の DB（`channel_notes` 973,478 行）で物理削除を `EXPLAIN (ANALYZE, BUFFERS)` した結果は次のとおり（ROLLBACK して計測）。

```text
Delete on channel_notes (actual rows=1 loops=1)
  Buffers: shared hit=7
  ->  Index Scan using channel_notes_pkey on channel_notes (actual rows=1 loops=1)
        Index Cond: (id = '...'::text)
        Filter: ((deleted_at IS NULL) AND (channel_id = '...'::text) AND (version = 1))
        Buffers: shared hit=5
Execution Time: 0.474 ms
```

### API 全体

各エンドポイントを単独 30 回、8 同時×30 回（240 サンプル）実行した。初回を含む。単位は ms。一覧は after なしの先頭ページ（既定の 50 件）で計測した。対象チャンネルは有効 50 件のため、このページはチャンネルの有効ノートを全て返す。削除は、各回の対象を作成し終えてから削除だけを計測した。deep page（after 付き）の API 時間はこの計測の対象外だが、SQL probe が同じページ形式で 2 規模・両 plan で O(K) 以内を検証しており、ページングは 1 要求あたりの応答を LIMIT で 200 行以内に保つ。API 計測の合否は「全応答が 200 OK であること（認証・認可・直列化・trigger を含む）」だけで、時間は記録値であり合否に使わない。WSL2 上の Docker の DB と debug build で測ったため、以前のローカル DB での値より全体に遅い。値は同じ表の中だけで比べる。

| API | 規模 | 同時 | p50 | p95 | 最大 |
| --- | ---: | ---: | ---: | ---: | ---: |
| 一覧 | 30 万 | 1 | 11.836 | 14.492 | 14.794 |
| 一覧 | 30 万 | 8 | 36.093 | 52.121 | 546.412 |
| 一覧 | 100 万 | 1 | 11.762 | 15.281 | 16.331 |
| 一覧 | 100 万 | 8 | 35.287 | 50.667 | 640.401 |
| 一覧（空） | 30 万 | 1 | 8.500 | 9.346 | 9.601 |
| 一覧（空） | 30 万 | 8 | 20.657 | 23.104 | 25.753 |
| 一覧（空） | 100 万 | 1 | 7.859 | 9.424 | 9.970 |
| 一覧（空） | 100 万 | 8 | 21.234 | 26.078 | 28.020 |
| 単一取得 | 30 万 | 1 | 9.317 | 10.612 | 11.053 |
| 単一取得 | 30 万 | 8 | 24.478 | 29.900 | 33.901 |
| 単一取得 | 100 万 | 1 | 8.346 | 10.190 | 10.371 |
| 単一取得 | 100 万 | 8 | 24.027 | 27.474 | 29.602 |
| 作成 | 30 万 | 1 | 14.501 | 15.844 | 16.185 |
| 作成 | 30 万 | 8 | 54.909 | 96.736 | 183.362 |
| 作成 | 100 万 | 1 | 13.070 | 19.379 | 225.921 |
| 作成 | 100 万 | 8 | 52.993 | 101.373 | 143.578 |
| 更新 | 30 万 | 1 | 14.341 | 15.186 | 15.675 |
| 更新 | 30 万 | 8 | 51.555 | 83.944 | 106.165 |
| 更新 | 100 万 | 1 | 12.147 | 13.409 | 13.714 |
| 更新 | 100 万 | 8 | 52.718 | 92.039 | 128.196 |
| 削除 | 30 万 | 1 | 12.043 | 12.902 | 13.136 |
| 削除 | 30 万 | 8 | 42.340 | 69.613 | 89.580 |
| 削除 | 100 万 | 1 | 11.202 | 13.231 | 14.556 |
| 削除 | 100 万 | 8 | 40.099 | 66.147 | 106.090 |
| 並べ替え（50 件） | 30 万 | 1 | 73.297 | 86.781 | 86.842 |
| 並べ替え（50 件） | 100 万 | 1 | 60.644 | 73.305 | 75.130 |
| 期限切れ削除 | 30 万 | 1 | 82.676 | 91.357 | 98.625 |
| 期限切れ削除 | 30 万 | 8 | 390.058 | 684.775 | 749.472 |
| 期限切れ削除 | 100 万 | 1 | 85.092 | 110.924 | 121.947 |
| 期限切れ削除 | 100 万 | 8 | 377.351 | 708.489 | 975.769 |

書き込みはチャンネル単位の `pg_advisory_xact_lock(hashtextextended('channel-notes:' || channel_id, 0))` で直列化される。8 同時の作成・更新・削除の p95 は 66〜101ms で、ロック待ちを含む。削除の p50・p95 は作成・更新より小さく、30 万件と 100 万件でほぼ同じだった。8 同時の一覧は p95 が約 51〜52ms で、最大は 546〜640ms だった。最大は 240 サンプル中の外れ値で、読み取り専用のためロック待ちは含まない。期限切れ削除は cleanup カーソル行の `FOR UPDATE` と削除バッチで 8 同時が競合し、p95 は約 685〜708ms、最大は 975.769ms だった。100ms は参考値であり、これらの最大値も隠さず記録する。デッドロック・タイムアウト・ディスク退避は全条件で 0。N が 3.3 倍になっても、どの API も p50/p95 はほぼ変わらない。

### 削除 API の内訳

`persisted_channel_notes_delete_breakdown` で、削除 API の時間を分けて測った。各条件 30 回（1 回 = 同時数ぶんの削除要求。8 同時は 240 要求）で、初回を含む。値は p50 / p95 / 最大（ms）。

要求ごとの接続待ちとロック待ちは、そのままでは測れない。プールは toasty の内部にあり、`pg_stat_statements` は文ごとの合計・平均・最大だけを持つからである。そこで、次の値を記録した。表の見出しは、測った対象と集計の単位を示す。

- 接続取得（代替値）: 削除要求の前に、API と同じプール（`toasty::Db`、既定の上限 10）から、同じ同時数で接続を取り出した時間。削除要求の中の待ちではない。集計は取り出し 1 回ごと。
- SQL の回数・DB 時間: 各回の削除要求だけを流している間の `pg_stat_statements`。各回の前に、計測している DB の統計だけをリセットする（`pg_stat_statements_reset(0, <この DB の OID>, 0)`）。値は、その回の合計を要求数で割った 1 要求あたりの平均で、30 回ぶんの分布を示す。
- 文の実行時間（ロック待ちを含む）: メンバーシップ行の `SELECT ... FROM channel_user ... FOR UPDATE`、advisory lock、`DELETE` の各文の `mean_exec_time`（回の平均）と `max_exec_time`（回の最大）。各文は 1 要求に 1 回だけ実行されるので、回の平均は 1 要求あたりの平均になる。ロックの待ちと、ロックを取った後の処理の両方を含む。
- デッドロック: `pg_stat_database.deadlocks` の増分。

| 規模 | 同時 | API 全体（要求ごと） | 接続取得（代替値。取り出しごと） | SQL 回数 / 要求（回の平均） | DB 時間 / 要求（回の平均） | メンバーシップ行の FOR UPDATE（回の平均） | 同（回の最大） | advisory lock（回の最大） | DELETE 文（回の最大） | デッドロック |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 30 万 | 1 | 12.425 / 30.703 / 30.876 | 0.448 / 0.932 / 168.962 | 14 | 0.211 / 0.349 / 0.540 | 0.019 / 0.047 / 0.050 | 0.019 / 0.047 / 0.050 | 0.009 / 0.031 / 0.034 | 0.031 / 0.082 / 0.107 | 0 |
| 30 万 | 8 | 52.188 / 93.626 / 172.584 | 1.159 / 2.122 / 455.928 | 14 | 29.229 / 46.093 / 55.287 | 28.957 / 45.586 / 54.935 | 58.318 / 77.028 / 115.569 | 0.021 / 0.070 / 0.070 | 0.073 / 0.261 / 0.649 | 0 |
| 100 万 | 1 | 11.230 / 19.402 / 22.021 | 0.492 / 0.839 / 440.966 | 14 | 0.185 / 0.308 / 0.322 | 0.013 / 0.025 / 0.040 | 0.013 / 0.025 / 0.040 | 0.008 / 0.028 / 0.030 | 0.031 / 0.092 / 0.106 | 0 |
| 100 万 | 8 | 45.907 / 138.894 / 919.531 | 0.968 / 2.095 / 453.787 | 14 | 26.702 / 148.185 / 412.267 | 26.334 / 147.915 / 411.894 | 50.920 / 339.697 / 817.390 | 0.023 / 0.057 / 0.062 | 0.057 / 0.096 / 0.110 | 0 |

削除 1 要求の SQL は 14 文（トランザクションの開始と確定、認証と認可でのユーザー・チャンネル・メンバーシップの確認とロック、advisory lock、`DELETE`、txid の取得など）で、規模によらず同じだった。`DELETE` 文は回の最大でも 0.65ms 以下で、N に依存しない。8 同時の 1 要求あたりの DB 時間は、ほぼすべてがメンバーシップ行の `FOR UPDATE` の時間だった（回の平均で比べると、DB 時間 26.7〜29.2ms のうち 26.3〜29.0ms）。単独ではこの文は 0.05ms 以下なので、8 同時で増えた分はロックの待ちと見られる。この計測は 8 要求とも同じ実行者・同じチャンネルなので、同じ行で直列になる。作成・更新も同じ認可を通るので、削除に限った待ちではない。advisory lock は、メンバーシップ行で直列になった後に取るので、回の最大でも 0.07ms 以下だった。100 万件の 8 同時で p95・最大が大きいのは、メンバーシップ行の待ちが長かった回があったためで（回の最大 817ms）、`DELETE` 文や advisory lock は伸びていない。WSL2 上の Docker の DB での揺れを含む。接続取得の最大（169〜456ms）は、プールが新しい接続を開く初回で、p95 は 2.2ms 以内だった。

準備・計画・実行と SQL 往復は、新しい接続で削除の SQL を 30 回ずつ測った（`BEGIN` … `ROLLBACK`。EXPLAIN ANALYZE の Planning/Execution Time と、クライアントから見た DELETE 1 文の時間）。

| 規模 | 接続の準備 | 初回の計画 / 実行 / 往復 | 計画（p50 / p95 / 最大） | 実行（p50 / p95 / 最大） | 往復（p50 / p95 / 最大） |
| --- | ---: | ---: | ---: | ---: | ---: |
| 30 万 | 151.002 | 1.017 / 0.224 / 0.873 | 0.118 / 0.305 / 1.017 | 0.068 / 0.171 / 0.224 | 0.824 / 1.564 / 1.639 |
| 100 万 | 134.238 | 0.681 / 0.238 / 0.716 | 0.102 / 0.338 / 0.681 | 0.059 / 0.238 / 0.350 | 0.634 / 1.055 / 1.068 |

計画は初回が最大で、再実行では 0.1ms 前後に下がる。実行は 0.06〜0.07ms（p50）。往復は 1ms 前後で、そのほとんどは Docker（WSL2）との通信だった。

### Zeee 連携追加後の通常ノート更新（2026-12-28）

通常ノートの PATCH は UPDATE を 1 回実行する。更新対象に紐付けがないことを `NOT EXISTS` で確認する。紐付け数を L とすると、追加の探索は `channel_note_zeee_links_pkey` による O(log L) の点検索で、該当する行は最大 1 件。通常更新では紐付けの索引に書き込まない。

下記の再実行手順で無関係な有効ノートすべてに紐付けを追加した。PostgreSQL 16.15（Docker、arm64、8 CPU、メモリ約 7.7 GiB、shared_buffers 128 MiB、work_mem 4 MiB）で JIT を無効にし、ANALYZE 後にキャッシュを消さず初回を含めて各接続で 30 回測った。単独は custom、8 同時は generic。SQL は同じ行を更新して毎回ロールバックし、API は各ワーカーが別のノートを更新した。

| 無関係な履歴 / 紐付け | 同時数 | 最大走査行 / 論理ブロック | PATCH の p50 / p95 / 最大（ms） |
| --- | ---: | ---: | ---: |
| 30 万 / 27 万 | 1 | 2 / 257 | 3.26 / 4.73 / 5.03 |
| 30 万 / 27 万 | 8 | 2 / 261 | 17.25 / 26.80 / 29.85 |
| 100 万 / 90 万 | 1 | 2 / 257 | 2.62 / 3.97 / 5.08 |
| 100 万 / 90 万 | 8 | 2 / 262 | 12.64 / 20.22 / 26.13 |

両規模で紐付けの主キー索引を使用し、紐付けの該当行は 0 件。ディスク退避とデッドロックは 0 件で、`compare-channel-notes-work.py` の全 24 条件を満たした。別途、同じ UPDATE を psql から EXPLAIN ANALYZE で再計測した。以下は初回（8 同時では先頭の接続）/ p50 / p95 / 最大の順で、単位は ms。往復には実行計画の転送とロック待ちを含む。ロック待ちは次節で別に計測した。

| 履歴 | 同時数 | 計画 | 実行 | SQL 往復 |
| --- | ---: | ---: | ---: | ---: |
| 30 万 | 1 | 3.11 / 0.09 / 0.26 / 3.11 | 4.03 / 0.22 / 0.96 / 4.03 | 8.33 / 0.97 / 2.29 / 8.33 |
| 30 万 | 8 | 1.53 / 0.01 / 0.04 / 1.53 | 13.02 / 2.51 / 7.85 / 23.09 | 16.82 / 3.35 / 10.08 / 28.62 |
| 100 万 | 1 | 0.62 / 0.04 / 0.09 / 0.62 | 1.58 / 0.06 / 0.27 / 1.58 | 3.25 / 0.35 / 0.74 / 3.25 |
| 100 万 | 8 | 0.33 / 0.004 / 0.02 / 0.90 | 1.66 / 1.63 / 4.86 / 12.30 | 2.53 / 2.30 / 5.96 / 13.09 |

### 通常ノート更新のロック待ち

上記と同じ環境・SQL・計画モードで、検証用 DB のみで `log_lock_waits = on`、`deadlock_timeout = '1ms'`、`log_line_prefix = '%a [%p] '` を設定した。各接続で 30 回、トランザクションごとに `SET LOCAL application_name` で規模・条件・接続番号・試行番号を識別し、全接続の開始をそろえて `EXPLAIN (ANALYZE, BUFFERS, TIMING OFF, FORMAT JSON) EXECUTE` 後にロールバックした。単独と同一行の条件は対象チャンネルのノート番号 0、別行の条件は接続ごとに 0〜7 を使った。

各試行のロック取得ログ（`acquired ... after`）の待ち時間を合計し、同じ試行の Execution Time から引いた。途中の待機通知は加算しない。ログがない試行の検出分は 0 とした。短い待ちは記録されないため、検出分は待ち時間の下限で、差し引いた残りには未検出の待ちも含む。各列は初回（接続番号 0）/ p50 / p95 / 最大、単位は ms。

| 履歴 | 更新条件 | 待ち検出数 / 試行数 | 実行時間 | ロック待ち検出分 | 検出分を引いた実行時間 |
| --- | --- | ---: | ---: | ---: | ---: |
| 30 万 | 単独 | 0 / 30 | 4.961 / 0.069 / 0.279 / 4.961 | 0 / 0 / 0 / 0 | 4.961 / 0.069 / 0.279 / 4.961 |
| 30 万 | 8 同時・同一行 | 90 / 240 | 7.404 / 1.649 / 4.690 / 9.105 | 5.935 / 0 / 3.868 / 8.392 | 1.469 / 0.678 / 2.094 / 3.861 |
| 30 万 | 8 同時・別行 | 0 / 240 | 1.476 / 0.189 / 0.494 / 1.476 | 0 / 0 / 0 / 0 | 1.476 / 0.189 / 0.494 / 1.476 |
| 100 万 | 単独 | 0 / 30 | 1.289 / 0.059 / 0.131 / 1.289 | 0 / 0 / 0 / 0 | 1.289 / 0.059 / 0.131 / 1.289 |
| 100 万 | 8 同時・同一行 | 104 / 240 | 2.477 / 1.766 / 4.369 / 7.660 | 0 / 0 / 3.509 / 7.081 | 2.477 / 0.561 / 1.908 / 5.168 |
| 100 万 | 8 同時・別行 | 0 / 240 | 0.769 / 0.145 / 0.450 / 1.553 | 0 / 0 / 0 / 0 | 0.769 / 0.145 / 0.450 / 1.553 |

両規模で同一行を取り合った場合にだけ待ちを検出した。`pg_stat_database.deadlocks` は両 DB とも 0 件だった。

### Zeee の資格情報の保存と復元

[access_or_rotate](../backend/src/routes/channel_notes/zeee/oauth.rs) の `WITH locked AS MATERIALIZED` から始まる 2 文を計測した。更新用トークンの交換 1 回につき、成功時は保存（save）、失敗時は復元または更新枠の解放（restore）のいずれか 1 文を実行する。復元は 429 を想定し、元の資格情報を渡した。初回認可の保存は対象外。

全条件の計画は次のとおり。N は OAuth アカウント数。主キーで 1 行をロックし、ロック取得後に期限を判定する。期限内なら主キーでもう一度 1 行を探して更新する。計算量は O(log N)、実表の走査は計 2 行以下、更新・返却は最大 1 行。索引追加はなく、資格情報と更新枠の変更に伴う行版が生じる。

```text
Update on zeee_oauth_accounts
  CTE locked
    LockRows
      Index Scan using zeee_oauth_accounts_pkey (identity_id, filter: revision)
  InitPlan
    CTE Scan on locked (filter: refreshing_until > clock_timestamp())
  Index Scan using zeee_oauth_accounts_pkey (identity_id = InitPlan result)
```

PostgreSQL 16.15（Docker arm64、8 CPU、約 7.7 GiB、shared_buffers 128 MiB、work_mem 4 MiB）。ANALYZE 後にキャッシュを消さず、JIT を無効化。単独は custom、8 同時は generic。各接続で 30 回、同じ行に対して開始をそろえ、毎回ロールバックした。通常の更新枠による排他を外して競合させた SQL 単体の測定で、AuthZ 通信や API 全体の時間は含まない。時間は初回（接続 0）/ p50 / p95 / 最大、単位は ms。往復は EXPLAIN の結果受信まで。待ちの集計は前節と同じで 1 ms 未満の待ちは検出できない。

| N | SQL | 同時数 | 最大論理ブロック | 計画 | 実行 | 往復 | 待ち検出試行数 | ロック待ち検出分 |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 30 万 | save | 1 | 24 | 1.007/0.049/0.356/1.007 | 0.309/0.031/0.166/0.309 | 2.378/0.431/1.162/2.378 | 0 | 0/0/0/0 |
| 30 万 | save | 8 | 51 | 0.366/0.012/0.050/0.656 | 0.959/1.693/3.705/5.133 | 2.007/2.414/4.458/6.038 | 100 | 0.000/0.000/3.266/5.068 |
| 30 万 | restore | 1 | 30 | 1.001/0.079/0.277/1.001 | 0.784/0.062/0.194/0.784 | 3.145/0.670/1.923/3.145 | 0 | 0/0/0/0 |
| 30 万 | restore | 8 | 36 | 0.430/0.022/0.071/0.723 | 0.981/2.124/5.123/16.378 | 2.044/2.950/6.142/18.311 | 111 | 0.000/0.000/4.467/15.837 |
| 100 万 | save | 1 | 25 | 0.310/0.032/0.066/0.310 | 0.168/0.020/0.109/0.168 | 0.923/0.334/0.887/0.923 | 0 | 0/0/0/0 |
| 100 万 | save | 8 | 45 | 0.564/0.011/0.058/0.564 | 1.776/1.356/3.350/5.078 | 2.920/2.097/4.127/5.535 | 69 | 0.000/0.000/2.803/4.001 |
| 100 万 | restore | 1 | 25 | 0.725/0.035/0.223/0.725 | 0.672/0.022/0.111/0.672 | 2.207/0.363/1.694/2.207 | 0 | 0/0/0/0 |
| 100 万 | restore | 8 | 35 | 0.379/0.012/0.046/0.773 | 4.439/1.583/3.816/4.990 | 6.416/2.180/4.566/6.416 | 95 | 3.689/0.000/3.369/4.943 |

全 1,080 試行で返却 1 行、主キー索引の走査は各 1 行（loops と除外行を含む）。全件走査・ソート・一時書き出し・デッドロックは 0 件。最大論理ブロック数は親の hit + read。N が約 3.3 倍になっても、各条件の増加は最大 1 ブロックだった。接続（psql 起動から SELECT 1 完了まで）と PREPARE は接続ごとに 1 回。下表の単独値は 1 標本、8 同時は接続 0 / p50 / p95 / 最大。

| N | SQL | 同時数 | 接続 | PREPARE |
| --- | --- | ---: | ---: | ---: |
| 30 万 | save | 1 | 41.629 | 2.045 |
| 30 万 | save | 8 | 45.131/46.064/55.335/55.335 | 1.201/0.984/1.355/1.355 |
| 30 万 | restore | 1 | 253.198 | 2.579 |
| 30 万 | restore | 8 | 78.932/73.263/84.615/84.615 | 1.096/1.130/1.263/1.263 |
| 100 万 | save | 1 | 23.543 | 0.737 |
| 100 万 | save | 8 | 41.686/45.513/49.143/49.143 | 1.688/0.662/1.770/1.770 |
| 100 万 | restore | 1 | 26.920 | 1.347 |
| 100 万 | restore | 8 | 44.786/44.786/48.269/48.269 | 1.655/0.668/1.725/1.725 |

#### 再現手順と期限切れの検証

規模ごとに空の検証用 DB に `infra/db/schema.sql` を適用し、次の SQL を psql で実行する。100 万件は n を 1000000 に替える。実データやトークンは使わない。

```sql
\set n 300000
BEGIN;
SET LOCAL session_replication_role = replica;
INSERT INTO users(id,user_name,display_name) SELECT 'u'||i,'u'||i,'u' FROM generate_series(1,:n) i;
INSERT INTO user_identities(id,user_id,iss,sub) SELECT 'i'||i,'u'||i,'test',i FROM generate_series(1,:n) i;
INSERT INTO zeee_oauth_accounts(identity_id,revision,credentials,refreshing_until)
SELECT 'i'||i, md5(i::text)::uuid, CASE WHEN i>8 THEN repeat('x',256) END,
       CASE WHEN i<=8 THEN now()+interval '2 hours' END FROM generate_series(1,:n) i;
COMMIT;
ANALYZE zeee_oauth_accounts;
```

1. `SET jit=off`、`SET plan_cache_mode=force_custom_plan`（8 同時は `force_generic_plan`）。上記の Rust 文字列をそのまま `PREPARE probe(...)` に渡す。引数型はすべて text。各試行で BEGIN、前節と同じ application_name の設定、`EXPLAIN (ANALYZE, BUFFERS, TIMING OFF, FORMAT JSON) EXECUTE probe(...)`、ROLLBACK を順に行う。save の引数は `repeat('t',256),'3600','i1',md5('1')`、restore は `'i1',md5('1'),repeat('t',256)`。
2. 期限切れの試験では別途、接続 A で `UPDATE zeee_oauth_accounts SET refreshing_until=clock_timestamp()+interval '1 second' WHERE identity_id='i1'` をコミットし、すぐに `BEGIN; SELECT identity_id FROM zeee_oauth_accounts WHERE identity_id='i1' FOR UPDATE;` を実行する。
3. 接続 B で同じ EXECUTE を開始する。約 150 ms 後、A から B の `pg_stat_activity.wait_event_type='Lock'`、`pg_blocking_pids` が空でないこと、対象行がまだ期限内であることを確認した。さらに 1 秒待って A をコミットした。
4. 30 万件の save / restore は 1167.027 / 1165.900 ms、100 万件は 1168.583 / 1164.548 ms 待機した。4 条件とも返却 0 行、`credentials IS NULL`、更新枠は期限切れのままだった。期限後に資格情報が復活しないことを確認した。

#### 模擬 AuthZ を使った API 全体の計測

`backend/tests/channel_notes_scale_test.rs` の `zeee_oauth_rotation_api_budget` で、実 Axum Router（in-process、debug build）と `wiremock::MockServer`（模擬 AuthZ・模擬 Zeee、追加遅延なし）を使い、`GET /api/channels/{channel_id}/zeee-notes` 経由の更新（save）と 429 時の復元（restore）を計測した。

環境は前節と同じ PostgreSQL 16.15（Docker arm64、8 CPU、約 7.7 GiB、`shared_buffers 128 MiB`、`work_mem 4 MiB`、`pg_stat_statements` 有効、JIT 無効、ANALYZE 後にキャッシュを消さない）。規模ごとに空の DB へ `infra/db/schema.sql` を適用し、`users`・`user_identities`・`zeee_oauth_accounts` を各 30 万件・100 万件投入したうえで、先頭 8 アカウントに OAuth コールバック経路で暗号化資格情報を登録した。各条件 30 ラウンド（初回を含む）、8 同時は 8 アカウントが同じ公開チャンネルに対して同時に期限切れトークンを更新する条件で 240 要求を実行した（同一アカウントへの同時要求は `refreshing_until` の待機ループで直列化され、同一行の SQL ロック待ちは前節で計測済み）。各ラウンドの前に `expires_at` を過去に戻し、対象の DB のみ `pg_stat_statements_reset` して統計を集計した。API 全体と接続取得代替値は個々の要求・取り出しごとの分布（単独 30 標本・8 同時 240 標本）、クエリ数と合計 DB 時間は各ラウンドの `pg_stat_statements` 合計を同時数で割った「ラウンド内の 1 要求当たり平均」の 30 ラウンド分の分布を示す。CTE UPDATE は `pg_stat_statements` のラウンド別平均の中央値（p50）とラウンド別最大の最大値（max）を示す。単位は ms。デッドロックは全条件で 0 件だった。

| N | 経路 | 同時数 | 応答 | クエリ数（ラウンド内の1要求当たり平均） | API 全体（初回 / p50 / p95 / 最大） | 合計 DB 時間（ラウンド内の1要求当たり平均の初回 / p50 / p95 / 最大） | CTE UPDATE（平均 p50 / 最大） | 接続取得代替値（初回 / p50 / p95 / 最大） |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 30 万 | save | 1 | 200 | 31 | 10.956 / 6.917 / 9.688 / 10.956 | 0.109 / 0.100 / 0.116 / 0.146 | 0.012 / 0.026 | 0.223 / 0.191 / 0.223 / 0.230 |
| 30 万 | save | 8 | 200 | 31 | 26.626 / 22.662 / 31.088 / 34.280 | 6.414 / 4.359 / 6.414 / 6.434 | 0.015 / 0.103 | 0.719 / 0.408 / 1.310 / 109.621 |
| 30 万 | restore | 1 | 502 | 20 | 4.924 / 4.337 / 5.859 / 6.021 | 0.079 / 0.067 / 0.083 / 0.089 | 0.012 / 0.030 | 0.199 / 0.183 / 0.209 / 0.210 |
| 30 万 | restore | 8 | 502 | 20 | 13.069 / 14.071 / 18.412 / 21.723 | 3.098 / 2.739 / 4.314 / 4.450 | 0.012 / 0.073 | 0.356 / 0.392 / 1.363 / 1.954 |
| 100 万 | save | 1 | 200 | 31 | 9.427 / 6.937 / 8.609 / 9.427 | 0.106 / 0.099 / 0.106 / 0.112 | 0.012 / 0.021 | 0.221 / 0.191 / 0.283 / 0.354 |
| 100 万 | save | 8 | 200 | 31 | 24.155 / 23.592 / 30.343 / 38.927 | 5.698 / 4.271 / 6.214 / 8.847 | 0.017 / 0.133 | 2.069 / 0.414 / 4.475 / 113.763 |
| 100 万 | restore | 1 | 502 | 20 | 6.205 / 4.375 / 6.205 / 6.946 | 0.075 / 0.067 / 0.084 / 0.094 | 0.012 / 0.025 | 0.195 / 0.186 / 0.215 / 1.712 |
| 100 万 | restore | 8 | 502 | 20 | 12.048 / 14.538 / 19.823 / 22.361 | 2.367 / 2.927 / 5.512 / 6.812 | 0.012 / 0.099 | 0.440 / 0.380 / 1.470 / 1.686 |

- 発行クエリ数（ラウンド内の 1 要求当たり平均）は両規模・全 30 ラウンドで一定だった。save は 31 文（認証、初回認可、更新枠確保、保存 CTE UPDATE、外部取得後の再認可、同期済み候補照合と各 BEGIN / COMMIT）、restore は 20 文（429 で戻るため再認可と候補照合を実行しない）。
- 8 同時で合計 DB 時間（ラウンド内の 1 要求当たり平均）が増える主因は、同一チャンネルに対する認可時の `pg_advisory_xact_lock` の待ちである。`WITH locked AS MATERIALIZED` の保存・復元文自体は 100 万件・8 同時でも平均 p50 0.012〜0.017 ms、最大 0.133 ms 以内に収まり、N が 3.3 倍になっても p50 はほぼ変わらなかった。
- 接続取得代替値の最大（110〜114 ms）は、8 同時でプールが新規接続を張る初回の待ちによるもので、p50 は 0.42 ms 以内だった。
- 各ラウンドの後に DB の行を照合し、save は全要求で新しい期限と資格情報が保存済み、restore は 429 応答後の保存値が要求前の資格情報と一致して復元済み（いずれも `refreshing_until IS NULL`、資格情報の値はログへ出力しない）であることを確認した。実ネットワーク越しの AuthZ・Zeee との往復時間は含まない。

## 再実行

空の使い捨て DB を規模ごとに用意し、全 migration を適用してから実行する。fixture は COMMIT するため、同じ DB で再実行しない。fixture の大量投入は `session_replication_role=replica` を使うため、計測ロールにはこの設定（スーパーユーザー、または該当設定を GRANT されたロール）が必要である。

```sh
psql "$ADMIN_DATABASE_URL" -c 'CREATE DATABASE notes_scale_300k'
atlas migrate apply --dir file://infra/db/migrations \
  --url "postgres://.../notes_scale_300k?sslmode=disable"
DATABASE_URL="postgres://.../notes_scale_300k?sslmode=disable" \
  SCALE_NOTES=300000 SCALE_PLAN_DIR=performance-results/notes-300000 \
  cargo test --manifest-path backend/Cargo.toml --test channel_notes_scale_test \
  channel_notes_work_is_bounded_by_channel_notes_not_history -- --ignored --nocapture
DATABASE_URL="postgres://.../notes_scale_300k?sslmode=disable" \
  SCALE_PLAN_DIR=performance-results/notes-300000 \
  cargo test --manifest-path backend/Cargo.toml --test channel_notes_scale_test \
  persisted_channel_notes_api_budget -- --ignored --nocapture
DATABASE_URL="postgres://.../notes_scale_300k?sslmode=disable" \
  SCALE_PLAN_DIR=performance-results/notes-300000 \
  cargo test --manifest-path backend/Cargo.toml --test channel_notes_scale_test \
  persisted_channel_notes_delete_breakdown -- --ignored --nocapture
# 100 万件は別の空 DB を作り、SCALE_NOTES=1000000 で同じ 3 コマンドを実行する。

# Zeee 資格情報の更新・復元 API 計測（pg_stat_statements を preload した空 DB で規模ごとに実行）
DATABASE_URL="postgres://.../zeee_rot_300k?sslmode=disable" \
  SCALE_ACCOUNTS=300000 SCALE_PLAN_DIR=performance-results/zeee-rot-300000 \
  cargo test --manifest-path backend/Cargo.toml --test channel_notes_scale_test \
  zeee_oauth_rotation_api_budget -- --ignored --nocapture
# 100 万件は別の空 DB を作り、SCALE_ACCOUNTS=1000000 で実行する。
```

`channel_notes_work_is_bounded_by_channel_notes_not_history` は対象チャンネルと無関係履歴を作り、SQL の走査行数・中間行・ソート入力・論理バッファを検証して `work.json` に全 12 条件（deep page の 1 条件を含む）× 2 plan（`custom` と `generic`）の計 24 エントリを保存する（`deep.json` は作らない）。各条件の絶対上限（ノート系 256 行、cleanup page 2,048 行）と `Temp Written Blocks == 0` を超えるサンプルが 1 つでもあれば失敗する。`persisted_channel_notes_api_budget` は同じ DB の fixture を使い、単独 30 回・8 同時 240 回の API 時間と cleanup の実行時間を `api.json` に保存する。API 側の合否は応答が 200 OK であることだけで、時間は記録するだけで合否に使わない。

二規模の比較は、それぞれの `work.json` に対して次を実行する。`compare-channel-notes-work.py` は 24 エントリすべて（deep page の 1 条件を含む）を両規模で検証し、履歴に比例した走査・中間行・ソート・論理バッファの増加があると失敗する。

```sh
python3 infra/db/compare-channel-notes-work.py \
  performance-results/notes-300000 performance-results/notes-1000000
```
