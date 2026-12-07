# キャッチアップとチャンネル表示の性能計測

このブランチで行った改善の計測条件と生データ。数値はすべて手元の Linux 環境での値で、再現コマンドを併記する。

## 環境

- PostgreSQL 16（Docker コンテナ `zoo2-postgres-1`）
- Electric 1.8.1（`zoo2-electric-1`、既定 DB は `zoo`）
- backend は `DEV_AUTH_ENABLED=true`、`METRICS_PORT=0`、CORS に `http://127.0.0.1:4173` を指定
- frontend は `vp build --sourcemap` 後に `vp preview --host 127.0.0.1 --port 4173`
- ブラウザは Playwright の Chromium（headless、ロケール `ja-JP`、1440x900）
- 大規模 DB: `zoo`（users 100,107 件、messages 2,161,532 件）
- 小規模 DB: `zoo_perf`（users 2 件、1 チャンネル、messages 120 件、未読 100 件）
- Electric は DB ごとに `ELECTRIC_REPLICATION_STREAM_ID` を分ける（`zoo_perf` 側は `perftest`）

## キャッチアップ「既読にする」が有効になるまで

スクリプトは `frontend/scripts/bench-catchup.mjs` を使った。5 runs の中央値で比較する。

| 条件 | before | after |
| --- | --- | --- |
| 大規模 DB（`zoo`） | 16,951ms | 670ms |
| 小規模 DB（`zoo_perf`） | 812ms | 691ms |

大規模 DB の改善は Web の `users` Shape を `?scope=shared` で共同チャンネル member に絞った効果が主。小規模 DB の改善はキャッチアップのメッセージ取得を1ページ50件から150件にした効果。

再現例:

```sh
BENCH_BASE_URL=http://127.0.0.1:4173 node frontend/scripts/bench-catchup.mjs 5 label
```

`bench-catchup.mjs` は `http://127.0.0.1:4173/catch-up` を開き、`a[href="/catch-up"]` をクリックしてから「既読にする」が有効になるまでの `Date.now()` 差を測る。

## ページロード

perf-kit の既定スロットル（net x2、RTT 150ms、CPU 4倍）で3 runs を計測した。

| 変更 | LCP before → after |
| --- | --- |
| QR 検証部品の遅延読み込み | 4,905ms → 4,786ms（−2.4%、noise 98ms） |
| AppsDialog の遅延読み込み | 4,792ms → 4,694ms（−2%、5 runs、noise 96ms） |
| OPFS 早期オープンを取りやめた後の現状 | 4,943ms（元の 4,905ms に対して +38ms、noise 94ms で変化なし） |

OPFS の早期オープンは −169ms だったが、Service Worker の更新チェックより先に SQLite を開く順序の問題が見つかったため取りやめた。取りやめによりページロードの改善は相殺され、現状は誤差範囲内として扱う。

再現例:

```sh
CHROME_PATH=/usr/bin/google-chrome-stable npx @rolldown/perf-kit scan --app frontend --dist frontend/dist/client
```

## Web の起動用シェル

`origin/main` の `915f8af8b` とシェル先行表示を比較した。Linux x86_64（Ryzen 9 7945HX）上の
headless Chromium 154.0.8037.97、1440×900、ja-JP、CPU 4 倍スロットルで、前後を交互に各 5 回測った。
両方とも同じ設定の本番ビルドをループバックで配信した。API は開発ユーザー 1 人と空の Shape を返す
ローカルのスタブを使った。通信のスロットルはかけず、毎回新しいブラウザーコンテキストを使った。
全試行で OPFS に SQLite ファイルが作成された。

| 指標（ナビゲーション開始からの経過時間） | before 中央値 | after 中央値 |
| --- | ---: | ---: |
| ナビゲーションを備えたシェルの最初のフレーム | 801 ms | 425 ms |
| コレクション準備後の通常シェルの最初のフレーム | 801 ms | 814 ms |
| 通常シェルが出てから約 1 秒後までに記録した LCP | 952 ms | 956 ms |

| 試行 | before シェル / 通常シェル / LCP（ms） | after シェル / 通常シェル / LCP（ms） |
| --- | --- | --- |
| 1 | 806 / 806 / 956 | 428 / 815 / 964 |
| 2 | 805 / 805 / 952 | 424 / 814 / 956 |
| 3 | 801 / 801 / 948 | 472 / 918 / 1104 |
| 4 | 798 / 798 / 940 | 425 / 798 / 940 |
| 5 | 789 / 789 / 952 | 418 / 813 / 956 |

追加した `zoo.startup.*` マークの after 中央値は、シェルの DOM 反映 413 ms、SW 準備終了 522 ms、
entry 確認終了 524 ms、OPFS オープン終了 573 ms、コレクション生成終了 583 ms だった。
試行ごとに準備の終了時刻を記録するため、SW や OPFS が使えずフォールバックしたときも終了マークは残る。

再計測は `nix develop` 内で、各版の `dist/client` を異なるポートに配信し、両方に同じ API を向けて行う。
今回のビルド設定と計測コマンドは次のとおり。

```sh
VITE_PREVIEW_AUTH=true VITE_TELEMETRY_ENABLED=false VITE_API_BASE_URL=http://127.0.0.1:8000 \
  pnpm --dir frontend build
BENCH_CPU_RATE=4 BENCH_BASE_URL=http://127.0.0.1:4173/ node frontend/scripts/bench-startup.mjs 5 before
BENCH_CPU_RATE=4 BENCH_BASE_URL=http://127.0.0.1:4174/ node frontend/scripts/bench-startup.mjs 5 after
```

保存済みの会話本文が出るまでの時間や、実データと配信環境での LCP は計測していない。

## 実行計画

`docs/query-design.md` の「Users Shape の共同チャンネル絞り込み」を参照。100,107 件で 0.095ms / 11 blocks、1,000,000 件で M=2 のとき 0.139ms / 15 blocks。M=300,000 のとき 970ms / 903,415 blocks で、共同メンバー数に比例する。

## 未計測

- TUI、Android、desktop-tauri の実機検証
- 1,000,000 件で M が大きい場合の API 同時実行
- 本番相当の HTTPS / HTTP2 構成での API 応答時間
