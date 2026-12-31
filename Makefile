.PHONY: migrate migrate-diff migrate-validate migrate-status db-up db-down db-restart db-reset backend-dev dispatcher-dev backend-build test test-unit test-e2e frontend-install frontend-dev frontend-build frontend-check frontend-test frontend-e2e

test: test-unit test-e2e

# ユニットテスト (DB 不要)
test-unit:
	cd backend && cargo test --lib

# E2E: 本物の PostgreSQL + Electric を起動し、migration 適用後に tests/ を実行する (Docker / atlas 必須)
test-e2e:
	$(MAKE) -C infra db-up
	$(MAKE) -C infra migrate
	cd backend && DEV_AUTH_ENABLED=true cargo test --test '*'

backend-dev:
	cd backend && DEV_AUTH_ENABLED=true cargo run -- --local

# App HTTP 配信と履歴削除は専用プロセスで実行する。
dispatcher-dev:
	cd backend && cargo run --bin zoo_dispatcher

backend-build:
	cd backend && cargo build --release

frontend-install:
	cd frontend && pnpm install

frontend-dev:
	cd frontend && pnpm dev

frontend-build: crypto-wasm
	cd frontend && pnpm build

frontend-check: crypto-wasm
	cd frontend && pnpm check

frontend-test: crypto-wasm
	cd frontend && pnpm test

# E2E スモーク: PostgreSQL + Electric + バックエンドを起動しておく (起動→送信→反映)
frontend-e2e:
	cd frontend && pnpm test:e2e

migrate:
	$(MAKE) -C infra migrate

migrate-diff:
	@if [ "$(origin name)" != "command line" ] || [ -z "$(name)" ]; then \
		echo "name is required (example: make migrate-diff name=add_example)" >&2; \
		exit 1; \
	fi
	$(MAKE) -C infra migrate-diff name=$(name)

migrate-validate:
	$(MAKE) -C infra migrate-validate

migrate-status:
	$(MAKE) -C infra migrate-status

db-up:
	$(MAKE) -C infra db-up

db-down:
	$(MAKE) -C infra db-down

db-restart:
	$(MAKE) -C infra db-restart

db-reset:
	$(MAKE) -C infra db-reset

.PHONY: sdk-check sdk-test
sdk-check:
	frontend/node_modules/.bin/tsc --project sdk/tsconfig.json

sdk-test:
	node --experimental-strip-types --test sdk/src/index.test.ts

# TUI クライアント。tui-dev は backend の dev モード (make backend-dev) に X-Dev-User で接続する。
.PHONY: tui-dev tui-build tui-check
tui-dev:
	cd tui && ZOO_API_BASE_URL=$${ZOO_API_BASE_URL:-http://localhost:8000} ZOO_DEV_USER=$${ZOO_DEV_USER:-00000000-0000-0000-0000-000000000001} cargo run -- run

tui-build:
	cd tui && cargo build --release

tui-check:
	cd client-core && cargo fmt --check && cargo clippy --all-targets -- -D warnings && cargo test
	cd tui && cargo fmt --check && cargo clippy --all-targets -- -D warnings && cargo test

# NSH クライアント（nsh/）。nsh CLI は flake.nix の開発シェルに入っている（nsh v0.12.0）。
.PHONY: nsh-check nsh-test nsh-tui-test nsh-android-build
nsh-check:
	cd nsh && nsh check

nsh-test:
	cd nsh && nsh test

# NSH のターミナルバックエンド（--target tui）で共通の画面・操作を確認する。
nsh-tui-test:
	cd nsh && nsh test App.test.tsx --target tui \
		--filter "signs in with a dev server and reads a channel" \
		--filter "signs in with the OIDC device code flow" \
		--filter "reads messages from Electric and sends optimistically" \
		--filter "opens a thread, shows replies and sends a reply with parent_id" \
		--filter "edits, deletes and reacts to messages" \
		--filter "searches messages and opens the result's channel" \
		--filter "creates a channel and starts a direct message" \
		--filter "creates an encrypted channel and an encrypted direct message" \
		--filter "pins and unpins a channel" \
		--filter "changes the notification level for a channel" \
		--filter "translates a message when the Labs feature is enabled" \
		--filter "translates a plaintext composer draft and restores it with undo" \
		--filter "shows unread state and a notification inbox" \
		--filter "caches channels, messages and drafts, and restores them offline" \
		--filter "inserts standard and custom emoji from the composer picker" \
		--filter "searches emoji in the composer and message reaction pickers" \
		--filter "renders MFM spans and opens links" \
		--filter "renders MFM headings and highlighted code blocks" \
		--filter "offers encryption setup and keeps the recovery key on screen" \
		--filter "shows the encryption boundary and warns about plaintext messages after it" \
		--filter "lists joined threads, loads more, and opens a thread from the sidebar" \
		--filter "shows the edited indicator with an accessible label and edit time" \
		--filter "blocks returning a pending send to a non-empty composer" \
		--filter "shows the Home timeline, posts and deletes a post"

# `nix develop .#android -c make nsh-android-build` で Android SDK と build-tools 35.0.1 を使う。
nsh-android-build:
	cd nsh && nsh package --target android --abi arm64-v8a,armeabi-v7a,x86_64

# E2EE の暗号コア（docs/e2ee.md）。CI Crypto と同じく、Web 向けの wasm32 でもビルドする。
.PHONY: crypto-check
crypto-check:
	cd crates/zoo-crypto && cargo fmt --check && cargo clippy --all-targets --locked -- -D warnings && cargo test --locked && cargo build --locked --target wasm32-unknown-unknown
	cd crates/zoo-crypto-wasm && cargo fmt --check && cargo clippy --all-targets --locked -- -D warnings && cargo clippy --locked --target wasm32-unknown-unknown -- -D warnings

# 外部 App・Bot 向けの Rust SDK（crates/zoo-app-sdk）。CI Zoo App SDK と同じ検査。
.PHONY: zoo-app-sdk-check
zoo-app-sdk-check:
	cd crates/zoo-app-sdk && cargo fmt --check && cargo clippy --all-targets --locked -- -D warnings && cargo test --locked

# ワークスペース標準 App（apps/zoobot）。CI zoobot の check と同じ検査（DB・backend なし）。
.PHONY: zoobot-check zoobot-it
zoobot-check:
	cd apps/zoobot && cargo fmt --check && cargo clippy --all-targets --locked -- -D warnings && cargo test --locked

# 実際の backend（開発用の認証）と Postgres を docker compose で起動し、zoobot の統合テストまで行う（Docker 必須）。
# ZOOBOT_IT_ZOO_PORT・ZOOBOT_IT_DB_PORT（既定 18000・15433）でホスト側のポートを変えられる。
zoobot-it:
	docker compose -f apps/zoobot/compose.test.yaml up -d --build --wait zoo-postgres zoobot-postgres
	docker compose -f apps/zoobot/compose.test.yaml up -d --build backend
	@for i in $$(seq 1 60); do curl -fsS http://127.0.0.1:$${ZOOBOT_IT_ZOO_PORT:-18000}/health >/dev/null 2>&1 && exit 0; sleep 1; done; \
		echo "backend did not become healthy in 60s" >&2; \
		docker compose -f apps/zoobot/compose.test.yaml logs migrate backend >&2; \
		exit 1
	cd apps/zoobot && ZOOBOT_IT_ZOO_URL=http://127.0.0.1:$${ZOOBOT_IT_ZOO_PORT:-18000} \
		ZOOBOT_TEST_DATABASE_URL=postgres://zoobot:zoobot@127.0.0.1:$${ZOOBOT_IT_DB_PORT:-15433}/zoobot \
		cargo test --locked -- --include-ignored

# Web（frontend）が link: 依存で読む wasm のパッケージ（crates/zoo-crypto-wasm/pkg）を作る（#352）。
.PHONY: crypto-wasm
crypto-wasm:
	crates/zoo-crypto-wasm/build.sh

# 通話の AI ノイズ除去（高品質、DeepFilterNet3）の配信物を frontend/public/denoise/dfn に作る。
# 手元で高品質を試すときだけ要る（配信イメージは infra/Dockerfile-frontend-deploy で作る。docs/calls.md）。
.PHONY: deepfilter-wasm
deepfilter-wasm:
	crates/zoo-deepfilter-wasm/build.sh

# zoo-crypto の UniFFI バインディング（#353）。Android 向けのクロスビルドは
# `nix develop .#android -c make crypto-ffi-android` で行う。
.PHONY: crypto-ffi-check
crypto-ffi-check:
	cd crates/zoo-crypto-ffi && cargo fmt --check && cargo clippy --all-targets --locked -- -D warnings && cargo test --locked

.PHONY: crypto-ffi-android
crypto-ffi-android:
	cd crates/zoo-crypto-ffi && cargo ndk -t arm64-v8a -t armeabi-v7a -t x86_64 -P 26 build --locked --release --lib

# iOS 向けの XCFramework と Swift のバインディング（#685）。macOS と Xcode が要る。
.PHONY: crypto-ffi-ios
crypto-ffi-ios:
	nix develop .#ios -c ios/Scripts/build-crypto-xcframework.sh

# ローカル監視スタック (Prometheus / Loki / Alloy / Grafana / Tempo)
.PHONY: observability-up observability-up-traces observability-down observability-reset observability-logs
observability-up:
	mkdir -p .local/logs
	docker compose -f infra/compose.observability.yaml up -d --wait

observability-up-traces:
	mkdir -p .local/logs
	docker compose -f infra/compose.observability.yaml --profile traces up -d --wait

observability-down:
	docker compose -f infra/compose.observability.yaml --profile traces down

observability-reset:
	docker compose -f infra/compose.observability.yaml --profile traces down --volumes
	rm -f .local/logs/*.jsonl

observability-logs:
	docker compose -f infra/compose.observability.yaml logs -f

# Commit generated API bindings with the schema change.
.PHONY: rpc-generate rpc-check
rpc-generate:
	buf generate

rpc-check:
	./scripts/rpc-check.sh
