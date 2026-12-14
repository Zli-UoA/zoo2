# client-core（`zoo2-client-core`）

`tui/` と `desktop-tauri/src-tauri/` が共有するネイティブ Rust クライアント基盤です。認証・REST API 通信・Electric 差分購読・ローカル設定管理を担当します。

## 主なモジュール構成（`src/`）

| パス | 役割 |
| --- | --- |
| `auth/`（`device.rs`・`token.rs`・`reauth.rs`） | AuthZ のデバイスコード認証・PKCE・トークンの保持と更新・E2EE 再認証 |
| `api.rs`・`api/e2ee.rs`・`http.rs` | REST API クライアント（通常 API・E2EE API）と共通 HTTP 処理 |
| `electric/`（`shape.rs`・`linked.rs`・`linked_cache.rs`） | バックエンド `/api/shapes/*` の Electric 差分購読とリンク先キャッシュ |
| `config.rs`・`poll.rs`・`update.rs` | ローカル設定ファイルの読み書き、ポーリング制御、クライアント更新確認 |
| `lib.rs` の再エクスポート | `zoo2-client-types` の `links`・`mentions`・`mfm`・`notify`・`store`・`text`・`timestamps`・`components` を公開 |

## 関連パッケージ・ドキュメント

- 共有型と純粋関数（`wasm32` 対応）: [client-types/README.md](../client-types/README.md)
- 利用クライアント: [zoo2 TUI](../tui/README.md)、[zoo2 デスクトップ版 (Tauri)](../desktop-tauri/README.md)
- チェックコマンド（`make tui-check` 等）: [ローカル開発手順](../docs/local-development.md)
- 通信・再検証の共通設計: [リクエストと接続の設計](../docs/request-design.md)
