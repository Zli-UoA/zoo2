# Zoo App SDK（`@zoo/app-sdk`）

Zoo2 の App・Bot を実装するための TypeScript SDK です。Node.js `>= 22.18` を対象としたプライベートパッケージとしてリポジトリ内で管理しています。

## エントリポイントと構成

| エントリポイント / パス | 役割 |
| --- | --- |
| `.`（`src/index.ts`） | 標準エントリポイント。`ZooApp`（OAuth トークン自動更新・REST API 呼び出し・イベント重複排除）、`ZooError`、イベント型（`src/events.ts`）、Components V2 の型・ビルダー（`src/components.ts`）を提供 |
| `./e2ee`（`src/e2ee.ts`） | 暗号化チャンネルに参加する Bot 向けの E2EE 端末実装。`crates/zoo-crypto-wasm` を読み込み、Olm / Megolm の鍵交換と送受信の暗号化・復号を処理 |
| `src/testing/fakeZoo.ts` | テスト用のインメモリ Zoo サーバーと人端末のモック実装（E2EE Bot の単体テスト向け） |

## 関連ドキュメントと実装例

- App・Bot 基盤の仕様・認証・イベント配信: [App・Bot基盤](../docs/apps.md)
- E2EE Bot 端末の設計: [E2EE](../docs/e2ee.md)
- 最小構成の実装例: [examples/echo-bot/](../examples/echo-bot/)
- 暗号化チャンネル対応の実装例: [暗号化チャンネルの echo Bot](../examples/e2ee-echo-bot/README.md)
- 実運用 Bot の例: [GitHub 通知 Bot](../apps/github-bot/README.md)
- 型検査・テストコマンド（`make sdk-check`・`make sdk-test`）: [ローカル開発手順](../docs/local-development.md)
