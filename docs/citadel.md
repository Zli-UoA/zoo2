# Citadel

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
DB 操作は所有側の非公開モジュールに集める。ActivityPub の配送取得と結果記録は
federation 内で実行する。ワーカーが取得のコミットと停止を調整し、送信後に元の試行番号を
渡して結果を記録する。Home のチャンネル正規表現も、管理者の認可と入力検証を済ませた
トランザクションで federation に保存を依頼する。

Slack の書式補完は Core の `MessageMaintenance` を同じトランザクションで使う。
補完時は取得後に本文や編集状態が変わった投稿を飛ばし、復元時はバックアップに記録した
変換後の本文と照合する。バックアップと App イベント抑止は既存のバッチ処理が担当する。
ZIP・差分同期は [Slack の取り込みと専用ロール](slack-core.md) の Core・Media コマンドを使う。

### 静的な越境書き込みの残件

backend で `python3 check_domains.py` を実行すると、Cargo の依存、表の所有漏れ・重複、
静的 SQL の他ドメインへの書き込みを検査する。既存コードは legacy-writes.json の
ファイル・操作・テーブルごとの件数と一致させる。移行時に該当件数を減らし忘れた場合も検査が失敗する。
この検査は動的 SQL、ORM、トリガー、同数の文の入れ替えを判別できないため DB 権限も併用する。

#1087 統合後から今回の移管までの静的 SQL の件数。行は検査上の呼び出し元ドメイン。

| ドメイン | 移管前 | 移管後の運用コード | 移管後のテスト用 SQL |
| --- | ---: | ---: | ---: |
| Apps | 47 | 47 | 0 |
| Calls | 1 | 1 | 0 |
| Core | 11 | 10 | 0 |
| Federation | 18 | 0 | 18 |
| Notify | 36 | 1 | 35 |
| Slack | 74 | 0 | 72 |
| 合計 | 187 | 59 | 125 |

次に、App のボット利用者・参加・投稿とユーザー設定を Core の操作に分ける。
Core 側では添付 4 件、チャンネルのセンシティブ設定による配送投入 1 件、
App の無効化・コンポーネント補完 5 件が残る。Calls の不在着信通知と Notify の
メンションによるスレッド参加は、行ロックと通知の同一トランザクションを保った
所有側の操作が必要になる。この集計に含まれない ORM・動的 SQL・トリガーは
経路ごとに別途確認する。

### 役割ごとの設定と権限

#1091 で統合ごとの設定宣言、ルーターとワーカーの登録、専用プロセスの設定検証を進める。
#1074 には API の `Config`・`AppState` で共有する設定の縮小、実行ロールごとの
接続と付与権限の確認が残る。公開 Shape と認可テーブルは引き続き public に置く。

- Push は [専用ワーカーの切り替え](notify-worker.md)を参照。通知 inbox と設定の正本、Electric の認可は Core に残す。
- Slack の [取り込みと専用ロールの切り替え](slack-core.md) は既存のキューと対応表を引き継ぐ。
- [App/ZAP の失効判定と連合の分離](federation-isolation.md)を参照。同期取得と署名鍵の分離には専用配備に加えて FEDERATION_WORKER_SOCKET と DB ロールの設定が必要。

Lilac は対象外。クライアント、公開 API 契約、Shape、アプリケーション SQL の内容は変更しない。
