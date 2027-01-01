# zoo2

[![Flux main](https://img.shields.io/endpoint?url=https%3A%2F%2Fgist.githubusercontent.com%2Fkashu-02%2F4def5a543fcb732d3ed5aa9182568925%2Fraw%2Fzoo2-main.json&cacheSeconds=300)](https://github.com/Zli-UoA/zoo2/commits/main)
[![Production commit](https://img.shields.io/endpoint?url=https%3A%2F%2Fgist.githubusercontent.com%2Fkashu-02%2F4def5a543fcb732d3ed5aa9182568925%2Fraw%2Fzoo2-production.json&cacheSeconds=300)](https://github.com/Zli-UoA/zoo2/deployments/production)
[![Last checked UTC](https://img.shields.io/endpoint?url=https%3A%2F%2Fgist.githubusercontent.com%2Fkashu-02%2F4def5a543fcb732d3ed5aa9182568925%2Fraw%2Fzoo2-updated.json&cacheSeconds=300)](https://github.com/Zli-UoA/zoo2/actions/workflows/deployment-badges.yaml)

ElectricSQL によるリアルタイム差分同期と AuthZ（OIDC）認証を備えた、セルフホスト可能なメッセージング基盤です。

## 主な機能

- チャンネル（公開・非公開・デフォルト参加）、DM・グループ DM、スレッド、チャンネルノート、全文検索、未読管理・Catch Up
- MFM（数式・コード・アニメーション等）、絵文字リアクション（カスタム絵文字・アカウント絵文字・Emoji Kitchen）、ファイル添付、URL カード、多言語表示・翻訳
- エンドツーエンド暗号化（E2EE チャンネル／DM、クロス署名、鍵バックアップ）
- 音声・映像通話・画面共有（WebRTC、LiveKit・Cloudflare Realtime SFU、DeepFilterNet3 による AI ノイズ除去）、SIP 電話連携
- Home タイムラインとチャンネル連携、ActivityPub による外部サーバー連合
- App・Bot 基盤（OAuth、HTTP イベント配信、Components V2）、Slack 互換 Webhook、Slack エクスポート取り込み・連携、GitHub 通知 Bot、MCP サーバー

## クライアントとディレクトリ構成

### クライアント

| ディレクトリ | 対象・技術 | 案内 |
| --- | --- | --- |
| `frontend/` | Web（React / TanStack Start） | [frontend/README.md](frontend/README.md) |
| `frontend-compose/` | Android（Compose Multiplatform） | [frontend-compose/README.md](frontend-compose/README.md) / [Android 版](docs/android.md) |
| `ios/` | iPhone・iPad・Apple Watch（SwiftUI） | [iOS版](ios/README.md) |
| `desktop-tauri/` | Linux・macOS・Windows（Tauri v2） | [desktop-tauri/README.md](desktop-tauri/README.md) |
| `tui/` | ターミナル（Rust / ratatui） | [zoo2 TUI](tui/README.md) |

Compose for Android に廃止予定はなく、開発・検証・配布を継続します。動作が重く実用に耐えないため実験を中止したのは、このプロジェクトの Compose for Web のみです。Web は React で開発を継続します。ビルド・認証設定は [Android 版](docs/android.md) を参照してください。

### サーバー・共通ライブラリ・インフラ

| ディレクトリ | 役割 | 案内 |
| --- | --- | --- |
| `backend/` | Rust API サーバー・Shape プロキシ・各種ワーカー | [backend/README.md](backend/README.md) |
| `sfu-bridge/` | LiveKit と Cloudflare Realtime 間の Opus RTP 中継サービス（Go） | [sfu-bridge/README.md](sfu-bridge/README.md) |
| `client-core/` | TUI・デスクトップ版で共有するネイティブ Rust 通信・認証基盤 | [client-core/README.md](client-core/README.md) |
| `client-types/` | クライアント共通の型・Shape 行モデル・純粋関数（`wasm32` 対応） | [client-types/README.md](client-types/README.md) |
| `crates/` | 暗号コア（E2EE）・メッセージ部品・ノイズ除去の共有 Rust クレート | [crates/README.md](crates/README.md) |
| `sdk/` | App・Bot 向け TypeScript SDK（`@zoo/app-sdk`） | [sdk/README.md](sdk/README.md) |
| `apps/github-bot/` | GitHub のコメント・状態変更を Zoo に通知する外部 Bot | [GitHub 通知 Bot](apps/github-bot/README.md) |
| `apps/mcp/` | MCP クライアントから Zoo を読み書きするサーバー | [Zoo2 MCP サーバー](apps/mcp/README.md) |
| `apps/zoobot/` | ワークスペース標準 App（zoobot）。Zoo へ WebSocket で接続する Rust の外部 App（骨組み） | [zoobot](apps/zoobot/README.md) |
| `infra/` | Docker Compose・PostgreSQL・ElectricSQL・Atlas migration・nginx / Traefik | [infra/README.md](infra/README.md) |
| `docs/` | 開発手順・機能仕様・設計基準・DB ER 図・運用手順 | [ドキュメント索引](#ドキュメント索引) |

## 開発・セルフホスト

- ローカル環境の構築・起動・テスト手順は [ローカル開発手順](docs/local-development.md) を参照してください。
- コンテナ構成・本番やセルフホストでの運用・配布イメージは [インフラ構成](infra/README.md)、[GHCR イメージ](docs/ghcr-images.md)、[.env.example](.env.example)、[frontend/.env.example](frontend/.env.example) を参照してください。
- DB マイグレーション・SQL 設計・Secret 管理などの開発規約は [AGENTS.md](AGENTS.md) にまとめています。

## ドキュメント索引

### 開発・同期・設計基盤

| ドキュメント | 内容 |
| --- | --- |
| [ローカル開発手順](docs/local-development.md) | Nix 開発シェルでの環境構築・起動・テスト実行 |
| [DB の ER 図](docs/db-erd.md) | データベースの構造とテーブル関連 |
| [SQL の設計と性能基準](docs/query-design.md) | 実行計画の探索上限・インデックス設計・測定基準 |
| [リクエストと接続の設計](docs/request-design.md) | 共有取得経路・キャッシュ・接続数と再検証の基準 |
| [ElectricSQL 同期連携要件](docs/electric-sync-requirements.md) | フロントエンド・バックエンド間の Shape 同期要件 |
| [オフライン閲覧とメッセージの範囲](docs/offline-windowed-messages.md) | on-demand 同期とオフライン永続化の設計 |
| [Web の認証ワーカーと更新トークンの復元](docs/oidc-refresh.md) | SharedWorker による OIDC トークン更新と保持設計 |
| [OIDC のユーザーアイコン](docs/oidc-avatar.md) | OIDC 由来のプロフィール画像取得とキャッシュ |
| [翻訳辞書](docs/i18n.md) | 翻訳辞書の構成と x18n による検査 |

### クライアント・モバイル・デスクトップ

| ドキュメント | 内容 |
| --- | --- |
| [Android 版](docs/android.md) | Compose Multiplatform を使う Android 版のビルド・認証設定・配布 |
| [Web・Android の設定画面](docs/settings.md) | 設定の分類、適用範囲の表示、現行画面からの移行先 |
| [Android のデザイン規則](docs/android-design.md) | Android 画面・Compose 部品の設計基準と数値定義 |
| [デスクトップ版（Tauri）の設計](docs/desktop-tauri.md) | Tauri v2 クライアントの構成と動作仕様 |
| [PWA とプッシュ通知](docs/pwa-and-push.md) | PWA のインストールとプッシュ通知の設定・動作 |
| [iOS の着信](docs/ios-incoming-calls.md) | iOS アプリの VoIP 着信・CallKit 連携 |

### メッセージング・コンテンツ・セキュリティ

| ドキュメント | 内容 |
| --- | --- |
| [E2EE](docs/e2ee.md) | エンドツーエンド暗号化の鍵の設計、脅威モデル、失効と復旧の手順 |
| [スレッドの一覧とアーカイブ](docs/threads.md) | スレッドツリー表示と自動アーカイブの仕様 |
| [新規アカウントの参加チャンネル](docs/default-channels.md) | デフォルト参加チャンネルの設定と動作 |
| [チャンネルノート API](docs/channel-notes-api.md) | チャンネルノートの作成・編集・削除、Web・デスクトップ版での Zeee からの取り込みと自動同期 |
| [全文検索](docs/search.md) | `pg_bigm` を使ったメッセージ・添付ファイル名・ノート検索 |
| [通知の保存と管理](docs/notifications.md) | 通知データの保存・既読管理・配信仕様 |
| [MFM 対応表](docs/mfm.md) | 数式・コード・アニメーション等の MFM 記法対応状況 |
| [URLカード](docs/link-previews.md) | 投稿 URL のカード展開と画像プロクシの設定 |
| [メディア・添付ファイルのプレビュー](docs/media-previews.md) | 画像・動画・音声・ファイル添付のプレビュー仕様 |
| [NSFW チャンネルとセンシティブ画像](docs/content-sensitivity.md) | NSFW 指定とセンシティブ画像の表示制御 |
| [共通カスタム絵文字サービス](docs/custom-emojis.md) | `Zli-UoA/emoji` 連携、停止・移行手順、gemoji ショートコード辞書 |
| [AuthZ アカウントの絵文字とメンション](docs/account-emojis.md) | AuthZ 連携のアカウント絵文字・メンション表示仕様 |
| [メッセージ翻訳](docs/translation.md) | 受信メッセージと送信前下書きの翻訳仕様 |
| [元旦のおみくじ](docs/new-year-omikuji.md) | 元日の自動表示、ユーザーごとの固定結果、再表示の入口 |

### 通話・電話・外部連携・連合

| ドキュメント | 内容 |
| --- | --- |
| [音声通話と呼び出し](docs/calls.md) | WebRTC 通話、AI ノイズ除去、着信呼び出しの仕様 |
| [通話の SFU](docs/calls-sfu.md) | LiveKit・Cloudflare Realtime の併用と SFU ブリッジ設計 |
| [SIP電話](docs/sip.md) | 個人用・サークル共有の電話回線と電話機の登録、SIP 発着信 |
| [Home / ActivityPub](docs/activitypub.md) | Home・チャンネル連携と ActivityPub の対応範囲・設定 |
| [App・Bot基盤](docs/apps.md) | App・Bot の開発、認証、イベント配信、既存 Webhook の移行 |
| [Webhook設定](docs/webhooks.md) | Slack 互換 Webhook での通知連携 |
| [Slack からの取り込みとアカウント連携](docs/slack-import.md) | Slack エクスポートの取り込みとアカウント連携 |

### 運用・CI・観測性

| ドキュメント | 内容 |
| --- | --- |
| [GHCR イメージ](docs/ghcr-images.md) | コンテナイメージの構成・タグ・公開手順 |
| [Flux の通知](docs/flux-status.md) | 本番の配備結果と履歴の記録 |
| [配備状況のバッジ](docs/deployment-badges.md) | README 冒頭の配備バッジの更新仕組み |
| [PR Preview Environment](docs/preview-environments.md) | PR ごとの k3s 検証環境の作成と運用 |
| [可観測性](docs/observability.md) | OpenTelemetry・Prometheus・Loki・Grafana の構成とローカル起動 |
| [CI の Runner 選択](docs/ci-runners.md) | GitHub Actions の Runner 割り当て方針 |
| [Storybook の PR プレビュー](docs/storybook-preview.md) | PR ごとの Storybook ビルド・プレビュー配信 |
