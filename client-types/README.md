# client-types（`zoo2-client-types`）

Zoo2 のクライアント間で共有するデータ型、Electric Shape の行モデル、本文リンク・MFM 解析、メッセージ部品モデル、ローカルストアの純粋関数を提供する Rust クレートです。

## 設計上の制約

現在は `zoo2-client-core`（`tui/` と `desktop-tauri/src-tauri/`）および `desktop-tauri/src-tauri/` から利用しています。`wasm32-unknown-unknown` ターゲットでもビルドできる構成を保つため、`tokio`・`reqwest`・ファイル I/O・システム時計などのネイティブ専用依存を入れません。通信や永続化は呼び出し側（`client-core` 等）が担います。

## 主なモジュール構成（`src/`）

| パス | 役割 |
| --- | --- |
| `rows.rs`・`shape.rs`・`store.rs`・`accounts.rs` | Electric Shape 行モデル、差分適用、クライアント状態ストア、アカウント表現 |
| `api.rs`・`ipc.rs` | REST API 応答および Tauri IPC で共有する型定義 |
| `links.rs`・`link_store.rs`・`mentions.rs`・`mfm.rs`・`text.rs`・`timestamps.rs` | 本文中のチャンネル・メッセージリンク解析、メンション、MFM 解析、テキスト・時刻処理 |
| `notify.rs` | 通知判定と表示整形の純粋ロジック |
| `omikuji.rs` | 元旦のおみくじの結果（ユーザー ID と年からの決定的なランク） |
| `components`（再エクスポート） | `zoo-components`（Discord Components V2 形式のメッセージ部品モデル） |

## 関連パッケージ・ドキュメント

- `zoo-components` を含む共有 Rust クレート一覧: [crates/README.md](../crates/README.md)
- ネイティブ通信・認証・設定基盤: [client-core/README.md](../client-core/README.md)
- 利用クライアント: [zoo2 デスクトップ版 (Tauri)](../desktop-tauri/README.md)、[zoo2 TUI](../tui/README.md)
