# Citadel Phase 1-A

## 配備と資格情報

各プロセスには個別に `DATABASE_URL`（従来の `POSTGRES_*` も可）と
`DB_MAX_POOL_SIZE` を渡す。URL を共有する必要はない。専用プロセスには
API の Secret 一式や共有の .env をマウントしない。既定の構成は変わらない。

| プロセス | 設定と担当 |
| --- | --- |
| zoo_backend | HTTP、Shape 認可、WebSocket、内部同期と保守。従来どおり本番は OIDC と S3 を検証する。 |
| zoo_dispatcher | App HTTP 配送と履歴削除。既存の zoo_dispatcher ロールを利用し、LISTEN 用に直接接続する。内部 API が必要な場合だけ DISPATCHER_TOKEN を渡す。 |
| zoo_slack_worker | DB、ENVIRONMENT、S3、Slack 取り込み設定。差分同期とユーザートークンによる添付取得には SLACK_TOKEN_ENCRYPTION_KEY が必要。未設定ならこれらを停止し、ZIP 取り込みは継続できる。不正な鍵は起動時に拒否する。SLACK_IMPORT_BOT_TOKEN は任意。OIDC、OAuth クライアント情報、Events 署名鍵は不要。 |
| zoo_federation_worker | DB と ACTIVITYPUB_BASE_URL が必要。API と同一の公開 origin と ENVIRONMENT を指定する。既存の配送、再試行、プロフィール更新、BlurHash 生成ループを実行する。 |
| 保守コマンド | zoo_components_backfill と zoo_slack_reformat は DB のみ。zoo_slack_backfill_forwards は DB、Slack API、暗号鍵、添付サイズ上限を使う。 |

`ZOO_DELIVERY_MODE` は API の起動時に決める。未設定、空、`embedded` なら
従来の `APP_HTTP_DELIVERY_WORKER` と `SLACK_IMPORT_WORKER` を尊重し、連合設定があれば配送する。
`dedicated` では両スイッチに優先して App HTTP 配送、Slack 取り込み・同期、
ActivityPub 配送と BlurHash のループをまとめて停止する。その他の値は起動エラーになる。
有効な機能ごとに専用プロセスを先に立ち上げてから API を切り替える。
未配備のまま切り替えるとキューが滞留する。戻す場合は先に API を従来モードで起動する。
App ソケット、期限切れ削除、表示更新は引き続き API が担当する。

### Dispatcher と Slack の配送用接続で work_mem を確認する

`zoo_dispatcher` と `zoo_slack_worker` だけが任意の環境変数 `WORKER_EXPECTED_WORK_MEM_KB` を読む。
未設定なら起動時に配送プールの最初の物理接続だけを計測し、取得できなくても警告して起動する。
応答が1秒以内に返らない場合や接続が切れた場合は、その接続をプールに入れず、
代替接続を1回だけ開く（上限5秒）。代替接続では計測せず、接続自体に失敗した場合は起動できない。
指定する場合は KiB 単位の半角数字（64～2147483647）を使う。4 MiB なら `4096`。
空、符号、空白、単位付きの値は起動エラーになる。この変数は DB の設定を変更しない。

1. DB への直接接続を使い、旧 Pod と新 Pod の重複、再起動、プール上限、Dispatcher の別の LISTEN 接続を含めて予算を確認する。
   トランザクションプールや接続後の SET で値が変わる構成は検査の対象外。既存セッションも自動では切り替わらない。
2. 検査対応版を使い、対象ロールの設定と対象ワーカーの期待値を zoo2-infra の PR で管理する。
   一度に1種類ずつ反映し、Flux の反映後に新 Pod のログで `worker`、`work_mem`、`expected_kb` と待ち受け開始を確認する。
   成功ログは起動ごとに1回。初回は1プロセスにつき1本だけ検査し、接続失敗（上限5秒）、取得失敗（上限1秒）、
   不一致なら配送・LISTEN の開始前に再試行せず異常終了する。Pod の再起動は別の試行になる。
3. 起動後もプールが新規・再接続するたびに1本ずつ検査する。失敗した接続を破棄し、5秒間は新規接続要求を拒否する。
   検査済みの既存接続は動作を続ける。待ち受けだけで判断せず、不一致ログやキューの滞留も確認する。
   失敗時は後続の切り替えを止め、ロール、接続先、期待値を確認し、予算内で動く組み合わせに Git で戻す。
   期待値を削除すると検査による停止も無効になる。

### 専用連合ワーカーの監視と停止

`FEDERATION_WORKER_HOST`（既定 `0.0.0.0`）と `FEDERATION_WORKER_PORT`（既定 `8083`）で
内部監視用の `/healthz` と `/metrics` を提供する。配送と BlurHash のループは同一タスクで動き、
タスクが終了すると `/healthz` は 503 を返す。DB エラーを再試行している間は 200 を返す。
SIGTERM または Ctrl+C で新規取得を停止する。配送と BlurHash の取得 SQL がロック待ちの間に
停止した場合、コミット直前に停止を確認し、試行回数とリースの変更をロールバックする。
プロフィール更新もキューへの反映前に停止を確認する。取得のコミットを開始した処理は
進行中として扱い、配送・結果記録と画像処理を最大 45 秒待つ。
期限を超えた処理は中断し、リース失効後に再試行する。送信済みで記録が間に合わない場合は
再送されることがある。終了猶予には 45 秒に加えてテレメトリーの終了時間を確保する。

## PostgreSQL

公開 Shape、認可用テーブル、外部キー、トリガーは public に維持する。
スキーマ所有者とマイグレーション権限を実行ロールに渡さない。
連合の専用配備では、他の権限を継承しない zoo_federation_worker を別途用意し、
スキーマ適用後にオブジェクト所有者が [権限 SQL](../backend/sql/federation-grants.sql) を適用する。
新しい環境の構成変更は zoo2-infra で管理する。既存配備にロール作成を要求しないため
Atlas からは独立させた。GRANT は再適用できるが、既存の過剰な権限は取り消さない。
CI では空の DB に [権限テスト](../backend/sql/test-federation-grants.sql) を実行する。

## 所有権と後続作業

backend/domains の各 Cargo.toml の package.metadata.citadel.tables が所有表の一覧。
core は投稿、会話、参加者、既読、E2EE と Shape 認可を担当する。
calls は通話・SIP、media は添付・画像・絵文字、notify は通知、apps は App・MCP、
federation は連合、slack は取り込み・同期を担当する。zap は #1053 の 3 表を予約する。

各 crate は他のドメインや backend に依存できない。既存 API から純粋な処理を順次移し、
DB 操作は所有側の非公開モジュールに集める。最初の対象は ActivityPub の配送リースと完了処理。
backend で `python3 check_domains.py` を実行すると、Cargo の依存、表の所有漏れ・重複、
静的 SQL の他ドメインへの書き込みを検査する。既存コードは legacy-writes.json の
ファイル・操作・テーブルごとの件数と一致させる。移行時に該当件数を減らし忘れた場合も検査が失敗する。
この検査は動的 SQL、ORM、トリガー、同数の文の入れ替えを判別できないため DB 権限も併用する。

- Push は [専用ワーカーの切り替え](notify-worker.md)を参照。通知 inbox と設定の正本、Electric の認可は Core に残す。
- Slack の [取り込みと専用ロールの切り替え](slack-core.md) は既存のキューと対応表を引き継ぐ。
- [App/ZAP の失効判定と連合の分離](federation-isolation.md)を参照。同期取得と署名鍵の分離には専用配備に加えて FEDERATION_WORKER_SOCKET と DB ロールの設定が必要。

Lilac は対象外。クライアント、公開 API 契約、Shape、アプリケーション SQL の内容は変更しない。
