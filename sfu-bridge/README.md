# sfu-bridge

同一通話に参加している LiveKit（LAN 内の参加者）と Cloudflare Realtime（それ以外の参加者）の間で、Opus RTP をトランスコードせずに双方向中継する Go サービスです。

バックエンドの内部 API（`/internal/sfu-bridge/...`）を long-poll して中継が必要な通話部屋を監視し、部屋ごとに LiveKit ルームへの参加と Cloudflare Realtime セッションの管理を行います。Cloudflare の app secret はバックエンド側だけが保持します。

## ファイル構成

| ファイル | 役割 |
| --- | --- |
| `main.go` | 環境変数の読み込みと検証、シグナル処理、`/healthz` ヘルスチェックサーバーの起動 |
| `supervisor.go` | バックエンドの部屋一覧に追従し、部屋ごとの中継の起動・更新・停止を管理 |
| `room.go` | LiveKit ルームと Cloudflare Realtime セッション間の接続維持および Opus RTP の双方向中継 |
| `backend.go` | バックエンド内部 API（`/internal/sfu-bridge/...`）を呼び出す HTTP クライアント |
| `bridge_test.go` | ブリッジ動作のテスト |

## 環境変数

| 変数名 | 必須 | 既定値 | 役割と制約 |
| --- | --- | --- | --- |
| `BACKEND_INTERNAL_URL` | 必須 | なし | バックエンド内部 API のベース URL。Bearer トークンを送るため、バックスラッシュと userinfo は禁止。`http://` はクラスタ内（`*.svc`・`*.svc.cluster.local`）またはループバック（`localhost`・ループバック IP）のみ許可し、それ以外は `https://` が必須 |
| `SFU_BRIDGE_TOKEN` | 必須 | なし | バックエンド内部 API の Bearer 認証に使う共有トークン（32 文字以上） |
| `HEALTH_ADDR` | 任意 | `:8080` | `/healthz` を提供する HTTP サーバーの待受アドレス |

## 関連ドキュメント

- LiveKit・Cloudflare Realtime の併用とブリッジ設計: [通話の SFU](../docs/calls-sfu.md)
- 通話全体の設計と仕様: [音声通話と呼び出し](../docs/calls.md)
