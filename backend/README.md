# Backend

Zoo2 の Rust バックエンドです。REST API、ElectricSQL の認可付き Shape プロキシ、WebSocket、各種バックグラウンドワーカー、および保守用コマンドを提供します。

## アーキテクチャ概要

| 領域 | 採用技術・役割 |
| --- | --- |
| HTTP / WebSocket | Axum と `tower-http`（CORS・トレース制御） |
| データベース | PostgreSQL と Toasty ORM（スキーマ定義とマイグレーションは `infra/db/`） |
| リアルタイム同期 | バックエンドが `/api/shapes/*` で認可・フィルタ条件を確定し、ElectricSQL へ転送 |
| 認証 | 本番は AuthZ（OIDC JWT 検証と JIT プロビジョニング）。開発時のみ `DEV_AUTH_ENABLED=true` で `X-Dev-User` を許可（`ENVIRONMENT=production` では強制無効） |
| オブジェクトストレージ | S3 互換ストレージ（添付ファイル・App ファイル・カスタム絵文字等） |
| 可観測性 | OpenTelemetry（OTLP）・Prometheus `/metrics`・構造化ログ |

## 同梱バイナリ

[Citadel の配備モード、資格情報とテーブル所有権](../docs/citadel.md)

| バイナリ | エントリポイント | 役割 |
| --- | --- | --- |
| `zoo_backend`（既定） | `src/main.rs` | REST API・Shape プロキシ・WebSocket・定期ワーカーを担う本体サーバー |
| `zoo_federation_worker` | `src/bin/zoo_federation_worker.rs` | ActivityPub の配送とリモート画像の BlurHash 生成 |
| `zoo_dispatcher` | `src/bin/zoo_dispatcher.rs` | App の HTTP イベント配信を分離実行する独立プロセス |
| `zoo_slack_worker` | `src/bin/zoo_slack_worker.rs` | Slack の ZIP 取り込み・添付取得・差分同期を分離実行する独立プロセス |
| `zoo_slack_reformat` | `src/bin/zoo_slack_reformat.rs` | 取り込み済み Slack 投稿の書式変換を行う保守用コマンド（既定 dry-run） |
| `zoo_slack_backfill_forwards` | `src/bin/zoo_slack_backfill_forwards.rs` | 取り込み済み Slack チャンネルの転送・引用情報を補完する保守用コマンド（既定 dry-run） |
| `zoo_components_backfill` | `src/bin/zoo_components_backfill.rs` | 旧形式のカードとブロックをメッセージ部品へ移行する保守用コマンド（既定 dry-run） |

保守用バイナリ（`zoo_slack_reformat`、`zoo_slack_backfill_forwards`、`zoo_components_backfill`）の実行フラグやバックアップ・復元手順の詳細は、各 `src/bin/*.rs` 先頭のドキュメントコメントを参照してください。

## 主なモジュール構成（`src/`）

| パス | 役割 |
| --- | --- |
| `routes/` | チャンネル・メッセージ・スレッド・ノート・DM・検索・Shape プロキシ・E2EE・通話・SIP・Home・通知・認証等の HTTP / WS ルーター |
| `models/`・`db.rs`・`config.rs`・`state.rs` | Toasty モデル、DB 接続プール、環境変数設定、アプリケーション状態 |
| `auth.rs`・`auth/` | OIDC JWT 検証、JIT ユーザー作成、開発用認証 |
| `apps/`・`components/`・`cards.rs` | App・Bot 基盤、OAuth、HTTP イベント配信、MCP、Components V2 |
| `activitypub/` | Home タイムラインと ActivityPub 連合の送受信・ワーカー |
| `slack/` | Slack エクスポート取り込み、差分同期、Events API、書式変換 |
| `routes/{calls,call_invites,call_sfu,phone_sessions,pbx,sip}.rs` | 通話・SIP の HTTP 認可と配線。レジストリや状態遷移、SQL は [citadel-calls](domains/calls/src) |
| `storage/`・`push/`・`apns/`・`notifications.rs` | S3 互換ストレージ、Web Push、APNs、通知管理 |
| `emoji_service.rs`・`emoji_accounts.rs`・`emoji_shortcodes.rs`・`display_refresh.rs`・`translate.rs` | 共通カスタム絵文字サービス同期、アカウント絵文字、ショートコード辞書、表示キャッシュ再計算、翻訳 |
| `telemetry.rs`・`metrics.rs`・`validation.rs`・`error.rs` | OpenTelemetry・Prometheus 計装、入力検証、エラー変換 |

## 関連ドキュメント

- ローカル起動・ユニットテスト・E2E テスト手順: [ローカル開発手順](../docs/local-development.md)
- DB・マイグレーション・コンテナ構成: [infra/README.md](../infra/README.md)、[DB の ER 図](../docs/db-erd.md)
- SQL 設計と実行計画の探索上限: [SQL の設計と性能基準](../docs/query-design.md)
- 通信・キャッシュ・再検証の設計: [リクエストと接続の設計](../docs/request-design.md)
- 開発規約・マイグレーション後方互換・Secret 管理: [AGENTS.md](../AGENTS.md)
