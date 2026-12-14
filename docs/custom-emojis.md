# 共通カスタム絵文字サービス

Zli-UoA/emoji と連携してカスタム絵文字および標準ショートコード辞書を配信するための設定、停止・移行手順、キャッシュ・フォールバック仕様をまとめる。

## 連携設定と CSP

バックエンドの `EMOJI_SERVICE_URL` に Zli-UoA/emoji の公開オリジン（末尾スラッシュなし）を設定すると、既存の絵文字 API・リアクション・ActivityPub が公開カタログを参照する。React・Compose の設定画面はサービスへのリンクに切り替わり、旧管理 API への書き込みを拒否する。未設定時は既存機能を維持する。`infra/compose.stack.yaml` も環境変数を渡す。画像の CSP は `CSP_APP_IMAGE_SRC` に管理サービスと画像配信の HTTPS オリジンを設定する（例: `https://emoji.zli.works https://emoji.zliusercontent.com`）。既存の添付画像用 `CSP_STORAGE_SRC` は維持する。

## 書き込み停止と切り替え

最終エクスポートの前に `EMOJI_WRITES_PAUSED=true` を全 backend へ配備し、ローリング更新の完了と旧 Pod の終了を確認する。旧絵文字の登録・画像アップロード・削除だけが 503 となり、本文・リアクション・一覧・既存画像は現在のカタログで利用できる。未設定または `false` で解除し、誤った値では書き込みを再開しない。移行・照合の完了後に `EMOJI_SERVICE_URL` を設定する。設定後は pause を解除しても旧管理 API へ戻らない。React・Android・desktop・TUI は既存の API エラー表示を使うため、この停止のためのクライアント更新は不要。

## 同期・キャッシュ・フォールバック

60 秒ごとに ETag で再検証し（クライアントへの `/api/emojis` は `ETag` 付きで、クライアントが 24 時間保持して再検証する。[request-design.md](request-design.md) 参照）、専用の `shared_emojis` 読み取り複製へ反映する。投稿・通知の表示用 JOIN と絵文字 API は同じ `display_workspace_emojis` ビューを使い、変更を表示再確認キューと `emoji.changed` へ反映する。管理・作成者の正本はサービスだけが持ち、旧登録データは変更しない。取得失敗・再起動後も DB 内の最終成功複製を使用し、成功履歴がない場合は旧登録データへフォールバックする。`EMOJI_CACHE_FILE` は HTTP カタログの任意の追加キャッシュとして使える。マイグレーションをバックエンドより先に適用する。

## 既存データの移行

移行時は管理操作を停止し、`scripts/export-custom-emojis.sql` で登録情報と AuthZ の対応を JSON 出力する。S3 の `custom-emojis/` 配下を過去の未参照 UUID も含めてファイルとして取得し、`node scripts/export-emoji-manifest.mjs export/rows.json export/images export/manifest.json` でチェックサム付き manifest を生成する。外部 URL と複数の AuthZ 対応は自動移行せず明示的に整理する。emoji リポジトリの import ツールで検証・インポートした後に参照先を切り替える。既存画像パスはサービスへリダイレクトするため、画像 UUID の対応も移行する。DB テーブルは後方互換のため保持し、切り替え後に別途撤去する。

## 標準ショートコード辞書（gemoji）

標準の `:smile:` / `:+1:` なども、同じ絵文字サービスの gemoji 辞書を利用する。backend の `/api/emoji-shortcodes` が 1 時間キャッシュ・ETag 再検証・取得失敗時の最終成功辞書を提供し、React・Compose・TUI が描画と名前解決へ使う。同名のカスタム絵文字・別名を優先する。サービス未設定、または初回取得が失敗した場合は既存の同梱辞書で描画する。コード内は変換せず、解決できない名前は元のテキストを保持する。

## 関連ドキュメント

- [AuthZ アカウントの絵文字とメンション](account-emojis.md)（AuthZ アカウント絵文字・Emoji Kitchen の扱いを含む関連絵文字仕様）
- [リクエストと接続の設計](request-design.md)（`/api/emojis` の `ETag` と 24 時間キャッシュ方針）
