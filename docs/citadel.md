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
ファイル・操作・テーブルごとの件数を上限とする。移行時は該当件数を減らす。
この検査は動的 SQL、ORM、トリガー、同数の文の入れ替えを判別できないため DB 権限も併用する。

- #1075 で Push 配送と鍵、配送前の再認可、専用 DB ロールを移す。現段階では Push は API に残る。
- #1076 で Slack のコア表への書き込みを冪等な適用処理に移す。それまでは取り込みに既存の DB 権限が必要。
- #1077 で App/ZAP の失効判定、連合の同期リクエストと署名鍵の隔離を進める。現段階では API も署名やリモート取得を行う。

Lilac は対象外。クライアント、公開 API 契約、Shape、アプリケーション SQL の内容は変更しない。
