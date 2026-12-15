# ローカル開発手順

Zoo2 のバックエンド、Web（React）、TUI を手元の環境で起動し、各種テストやチェックを実行する手順をまとめています。開発モード（`DEV_AUTH_ENABLED=true`）を使うため、外部の AuthZ（OIDC）を立てずにローカルで動作確認できます。

## 前提環境

- Git
- Flakes を有効にした Nix
- Docker Engine と Docker Compose v2

## 開発シェルに入る

リポジトリルートで Nix の開発シェルを起動します。必要なツール（Rust、Node.js、pnpm、Atlas、`wasm-bindgen-cli` 等）と環境変数が揃います。

```bash
nix develop
```

`nix develop` は子シェルを起動します。以降のコマンドはすべて、この開発シェル内のリポジトリルートで実行します。

## 初回セットアップ

まず環境変数ファイルのひな形をコピーします。すでにファイルがある場合は上書きしません。

```bash
[ -e .env ] || cp .env.example .env
[ -e frontend/.env ] || cp frontend/.env.example frontend/.env
```

続いて、E2EE 用の WebAssembly パッケージ生成、フロントエンド依存関係のインストール、PostgreSQL・ElectricSQL・RustFS の起動、マイグレーション適用を順に行います。`frontend/package.json` は Git 管理下の `crates/zoo-crypto-wasm` を `link:` 参照しており、その配下に生成される `crates/zoo-crypto-wasm/pkg`（Git 管理外）は Web の起動・型検査・テストや SDK の型検査に必要です。初回セットアップの段階で先に生成しておきます。

```bash
make crypto-wasm
make frontend-install
make db-up
make migrate
```

## 起動と初回ユーザー作成

### 1. バックエンドを起動する

```bash
HOST=127.0.0.1 make backend-dev
```

`DEV_AUTH_ENABLED=true` で起動し、`http://127.0.0.1:8000` で待ち受けます。`HOST` の既定値は `0.0.0.0` で、既定の開発ユーザーは管理者として扱われるため、開発用認証を有効にするときは `HOST=127.0.0.1` で待受先をループバックに限定してください。App の HTTP イベント配信ワーカー（`zoo_dispatcher`）を分離して動かす場合は、バックエンド側を `HOST=127.0.0.1 APP_HTTP_DELIVERY_WORKER=false make backend-dev` で起動し、別ターミナルで `DISPATCHER_HOST=127.0.0.1 make dispatcher-dev` を実行します。

### 2. 開発用ユーザーを作成する（初回のみ）

`frontend/.env` の既定値 `VITE_DEV_USER_ID=00000000-0000-0000-0000-000000000001`（バックエンドの既定ユーザー `DEV_DEFAULT_USER_ID` と同じ値）に合わせて、別のターミナルから初回ユーザーを作成します。

```bash
curl -fsS -X POST http://127.0.0.1:8000/api/users \
  -H 'Content-Type: application/json' \
  -d '{
    "id": "00000000-0000-0000-0000-000000000001",
    "user_name": "dev",
    "display_name": "Dev User"
  }'
```

### 3. Web（React）を起動する

別のターミナルで開発シェルに入り、フロントエンドを起動します。

```bash
make frontend-dev
```

ブラウザで `http://localhost:5173` を開きます。

### 4. TUI で接続する（任意）

別のターミナルで開発シェルに入り、TUI クライアントを起動します。既定では `http://localhost:8000` に `ZOO_DEV_USER=00000000-0000-0000-0000-000000000001` で接続します。

```bash
make tui-dev
```

## 停止と DB・マイグレーション操作

### コンテナの停止・再開・再起動

PostgreSQL・ElectricSQL・RustFS のコンテナを停止・削除します。データボリュームは保持されます。

```bash
make db-down
```

`make db-down` で停止した後にローカル開発を再開する場合は、保持されたデータボリュームを使ってコンテナを再作成する `make db-up` を実行します。

```bash
make db-up
```

起動中のコンテナをそのまま再起動する場合は次を実行します（`make db-down` で削除したコンテナは再作成しません）。

```bash
make db-restart
```

### マイグレーションの確認と生成

適用状況や `atlas.sum` との整合性は次で確認できます。

```bash
make migrate-status     # マイグレーション適用状況を確認
make migrate-validate   # マイグレーションと atlas.sum の整合性を確認
```

スキーマを変更するときは `infra/db/schema.sql` を編集し、`make migrate-diff name=<名前>` でマイグレーションを生成します。詳しい運用・ステージング構成は [infra/README.md](../infra/README.md)、後方互換ルールと ER 図再生成は [AGENTS.md](../AGENTS.md) を参照してください。

### ローカルデータの初期化

ローカルのデータを完全に消去してやり直す場合だけ次を実行します。投稿やユーザーを保存した PostgreSQL ボリュームに加えて、添付ファイルを保存した RustFS ボリュームも削除され、復元できません。再起動後は `make db-up` と `make migrate` が必要です。

```bash
make db-reset
```

## ローカル監視スタック

Prometheus・Loki・Alloy・Grafana（任意で Tempo を含むトレース収集）をローカルで起動できます。設定やダッシュボードの詳細は [可観測性](observability.md) を参照してください。

```bash
make observability-up         # Prometheus / Loki / Alloy / Grafana を起動
make observability-up-traces  # トレース収集（Tempo）を含めて起動
make observability-down       # 監視スタックを停止
```

## テスト・品質チェック

リポジトリルートの `Makefile` から実行できる主な検証コマンドです。

| コマンド | 内容 | 前提条件 |
| --- | --- | --- |
| `make test-unit` | バックエンドのユニットテスト（`cargo test --lib`） | DB 不要 |
| `make test-e2e` | バックエンドの結合テスト（`backend/tests/`） | Docker・Atlas（DB 起動とマイグレーション適用を自動実行） |
| `make frontend-check` | Web の format・lint（`@shadcn/lint` を含む）・typecheck | `crypto-wasm` を自動生成 |
| `make frontend-test` | Web の Vitest ユニットテスト | `crypto-wasm` を自動生成 |
| `make frontend-e2e` | Web の Playwright スモークテスト | DB・Electric・バックエンド起動済み。初回のみ `pnpm --dir frontend exec playwright install chromium` が必要 |
| `make tui-check` | `client-core` と `tui` の `fmt`・`clippy`・`test` | DB 不要 |
| `make crypto-check` | `zoo-crypto` と `zoo-crypto-wasm` の検査・`wasm32` ビルド | DB 不要 |
| `make crypto-ffi-check` | `zoo-crypto-ffi` の `fmt`・`clippy`・`test` | DB 不要 |
| `make sdk-check` | `@zoo/app-sdk` の TypeScript 型検査 | `make crypto-wasm` と `make frontend-install` 済み |
| `make sdk-test` | `@zoo/app-sdk` のユニットテスト | DB 不要 |
| `make zoo-app-sdk-check` | Rust の App SDK（`crates/zoo-app-sdk`）の `fmt`・`clippy`・`test` | DB 不要 |
| `make zoobot-check` | ワークスペース標準 App（`apps/zoobot`）の `fmt`・`clippy`・単体テスト | DB 不要 |
| `make zoobot-it` | `apps/zoobot` の統合テスト（実際の backend と Postgres を docker compose で起動） | Docker 必須 |

Web 通話の AI ノイズ除去（DeepFilterNet3）を手元で試すときは `make deepfilter-wasm` で配信物を生成します。PR 作成前の規約やクライアント追従ルールは [AGENTS.md](../AGENTS.md) を確認してください。

## 各クライアント個別の開発ガイド

- Web（React）の設計・OIDC E2E・CSP テスト・Storybook: [frontend/README.md](../frontend/README.md)
- Android（Compose Multiplatform）: [android.md](android.md)
- iOS（SwiftUI）: [ios/README.md](../ios/README.md)
- デスクトップ版（Tauri）: [desktop-tauri/README.md](../desktop-tauri/README.md)
- TUI（Rust / ratatui）: [tui/README.md](../tui/README.md)
