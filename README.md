# zoo2

[![Flux main](https://img.shields.io/endpoint?url=https%3A%2F%2Fgist.githubusercontent.com%2Fkashu-02%2F4def5a543fcb732d3ed5aa9182568925%2Fraw%2Fzoo2-main.json&cacheSeconds=300)](https://github.com/Zli-UoA/zoo2/commits/main)
[![Production commit](https://img.shields.io/endpoint?url=https%3A%2F%2Fgist.githubusercontent.com%2Fkashu-02%2F4def5a543fcb732d3ed5aa9182568925%2Fraw%2Fzoo2-production.json&cacheSeconds=300)](https://github.com/Zli-UoA/zoo2/deployments/production)
[![Last checked UTC](https://img.shields.io/endpoint?url=https%3A%2F%2Fgist.githubusercontent.com%2Fkashu-02%2F4def5a543fcb732d3ed5aa9182568925%2Fraw%2Fzoo2-updated.json&cacheSeconds=300)](https://github.com/Zli-UoA/zoo2/actions/workflows/deployment-badges.yaml)

Compose for Android に廃止予定はなく、開発・検証・配布を継続します。動作が重く実用に耐えないため実験を中止したのは、このプロジェクトの Compose for Web のみです。Web は React で開発を継続します。[Android 版](docs/android.md) を参照してください。

Slack互換Webhookでの通知連携は [Webhook設定](docs/webhooks.md) を参照してください。

PWA のインストールとプッシュ通知の設定・動作は [PWA とプッシュ通知](docs/pwa-and-push.md) を参照してください。

本番の配備結果と履歴は [Flux の通知](docs/flux-status.md) を参照してください。

データベースの構造は [DB の ER 図](docs/db-erd.md) を参照してください。

Slack のエクスポートの取り込みとアカウント連携は [Slack からの取り込みとアカウント連携](docs/slack-import.md) を参照してください。

App・Botの開発、認証、イベント配信、既存Webhookの移行は [App・Bot基盤](docs/apps.md) を参照してください。

投稿URLのカード展開と画像プロクシの設定は [URLカード](docs/link-previews.md) を参照してください。

GitHub のコメント・状態変更を Zoo に通知する外部 Bot は [GitHub 通知 Bot](apps/github-bot/README.md) を参照してください。

MCP クライアントから Zoo を読み書きするには [Zoo2 MCP サーバー](apps/mcp/README.md) を参照してください。

ターミナルから使うチャットクライアントは [zoo2 TUI](tui/README.md) を参照してください。

iPhone・iPad・Apple Watch向けのアプリは [iOS版](ios/README.md) を参照してください。

翻訳辞書の構成と x18n による検査は [翻訳辞書](docs/i18n.md) を参照してください。

Home・チャンネル連携と ActivityPub の対応範囲・設定は [Home / ActivityPub](docs/activitypub.md) を参照してください。

エンドツーエンド暗号化の鍵の設計、脅威モデル、失効と復旧の手順は [E2EE](docs/e2ee.md) を参照してください。

Compose Multiplatform を使う [Android 版](docs/android.md) のビルド・認証設定も参照してください。

## 共通カスタム絵文字サービス

バックエンドの `EMOJI_SERVICE_URL` にZli-UoA/emojiの公開オリジン（末尾スラッシュなし）を設定すると、既存の絵文字API・リアクション・ActivityPubが公開カタログを参照する。React・Composeの設定画面はサービスへのリンクに切り替わり、旧管理APIへの書き込みを拒否する。未設定時は既存機能を維持する。 `infra/compose.stack.yaml` も環境変数を渡す。画像のCSPは `CSP_APP_IMAGE_SRC` に管理サービスと画像配信のHTTPSオリジンを設定する（例: `https://emoji.zli.works https://emoji.zliusercontent.com`）。既存の添付画像用 `CSP_STORAGE_SRC` は維持する。

最終エクスポートの前に `EMOJI_WRITES_PAUSED=true` を全backendへ配備し、ローリング更新の完了と旧Podの終了を確認する。旧絵文字の登録・画像アップロード・削除だけが503となり、本文・リアクション・一覧・既存画像は現在のカタログで利用できる。未設定または`false`で解除し、誤った値では書き込みを再開しない。移行・照合の完了後に`EMOJI_SERVICE_URL`を設定する。設定後はpauseを解除しても旧管理APIへ戻らない。React・Android・desktop・TUIは既存のAPIエラー表示を使うため、この停止のためのクライアント更新は不要。

60秒ごとにETagで再検証し（クライアントへの `/api/emojis` は `ETag` 付きで、クライアントが24時間保持して再検証する。`docs/request-design.md` 参照）、専用の `shared_emojis` 読み取り複製へ反映する。投稿・通知の表示用JOINと絵文字APIは同じ `display_workspace_emojis` ビューを使い、変更を表示再確認キューと `emoji.changed` へ反映する。管理・作成者の正本はサービスだけが持ち、旧登録データは変更しない。取得失敗・再起動後もDB内の最終成功複製を使用し、成功履歴がない場合は旧登録データへフォールバックする。`EMOJI_CACHE_FILE` はHTTPカタログの任意の追加キャッシュとして使える。マイグレーションをバックエンドより先に適用する。

移行時は管理操作を停止し、`scripts/export-custom-emojis.sql` で登録情報とAuthZの対応をJSON出力する。S3の `custom-emojis/` 配下を過去の未参照UUIDも含めてファイルとして取得し、`node scripts/export-emoji-manifest.mjs export/rows.json export/images export/manifest.json` でチェックサム付きmanifestを生成する。外部URLと複数のAuthZ対応は自動移行せず明示的に整理する。emojiリポジトリのimportツールで検証・インポートした後に参照先を切り替える。既存画像パスはサービスへリダイレクトするため、画像UUIDの対応も移行する。DBテーブルは後方互換のため保持し、切り替え後に別途撤去する。

標準の `:smile:` / `:+1:` なども、同じ絵文字サービスのgemoji辞書を利用する。backendの `/api/emoji-shortcodes` が1時間キャッシュ・ETag再検証・取得失敗時の最終成功辞書を提供し、React・Compose・TUIが描画と名前解決へ使う。同名のカスタム絵文字・別名を優先する。サービス未設定、または初回取得が失敗した場合は既存の同梱辞書で描画する。コード内は変換せず、解決できない名前は元のテキストを保持する。

個人用・サークル共有の電話回線と電話機の登録、SIP発着信は [SIP電話](docs/sip.md) を参照してください。
