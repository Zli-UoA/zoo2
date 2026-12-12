# crates

バックエンドおよび各クライアントからパス依存で利用する、共有 Rust クレート群です。

## クレート一覧

| クレート | 役割 | 主な利用先 | 関連仕様 |
| --- | --- | --- | --- |
| `zoo-crypto` | I/O を持たない E2EE 暗号コア（Olm / Megolm、クロス署名、SSSS、鍵バックアップ） | `backend`、`tui`、`zoo-crypto-wasm`、`zoo-crypto-ffi` | [E2EE](../docs/e2ee.md) |
| `zoo-crypto-wasm` | `zoo-crypto` の `wasm-bindgen` バインディング（`wasm32-unknown-unknown` 向け） | `frontend`（Web / React）、`sdk`（`./e2ee`） | [E2EE](../docs/e2ee.md) |
| `zoo-crypto-ffi` | `zoo-crypto` の UniFFI バインディングと `uniffi-bindgen` CLI | `frontend-compose`（Android / Kotlin）、`ios`（iOS / Swift） | [E2EE](../docs/e2ee.md) |
| `zoo-components` | メッセージ部品（Discord Components V2 形式）のモデル・検証・代替テキスト（`wasm32` 対応） | `backend`、`client-types`（TUI・Tauri） | [App・Bot基盤](../docs/apps.md) |
| `zoo-app-sdk` | 外部 App・Bot 向けの Rust SDK（認証・トークン更新・App API・WebSocket でのイベント受信）。TypeScript の `sdk/` と同じ挙動 | 外部 App（標準 App の [`apps/zoobot`](../apps/zoobot/README.md)） | [App・Bot基盤](../docs/apps.md)、[README](zoo-app-sdk/README.md) |
| `zoo-deepfilter-wasm` | 通話の AI ノイズ除去（高品質、DeepFilterNet3）の `wasm-bindgen` バインディング | `frontend`（Web 通話） | [音声通話と呼び出し](../docs/calls.md) |

## ビルド・チェック手順

`make crypto-check`、`make zoo-app-sdk-check`、`make crypto-wasm`、`make crypto-ffi-check`、`make deepfilter-wasm` などの検証・生成コマンドと前提環境は [ローカル開発手順](../docs/local-development.md) を参照してください。Android 向けクロスビルドは [Android 版](../docs/android.md)、iOS 向け XCFramework 生成は [iOS版](../ios/README.md) にまとめています。
