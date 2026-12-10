# Zoo2 MCP サーバー

MCP クライアントから、Zoo App の Bot が参加しているチャンネルを読み、宛先を指定して投稿や返信を送れます。本番の接続先は `https://api.zli.chat/mcp` です。ローカルでは標準入出力（stdio）で接続できます。

## 本番のクライアント設定

Streamable HTTP と、各リクエストへの `Authorization: Bearer <App アクセストークン>` の設定に対応したクライアントが必要です。クライアントのシークレット機能で、既存の Bot 用 App アクセストークンを渡してください。SSE で返る旧プロトコルの POST 応答と、現行プロトコルの JSON 応答に対応しています。接続先を登録すると OAuth サインインを始めるクライアントは、このエンドポイントには接続できません。既存の Zoo App OAuth には、MCP 用の認可サーバー検出とリソース指定に必要な機能がありません。

次は VS Code の `mcp.json` 例です。VS Code が入力を求めたときにトークンを入力します。HTTP の検証には公式 MCP SDK のクライアントを使用しました。[VS Code の MCP 設定](https://code.visualstudio.com/docs/agent-customization/mcp-servers)

```json
{
  "inputs": [
    {"type": "promptString", "id": "zoo-app-token", "description": "Zoo App access token", "password": true}
  ],
  "servers": {
    "zoo2": {
      "type": "http",
      "url": "https://api.zli.chat/mcp",
      "headers": {"Authorization": "Bearer ${input:zoo-app-token}"}
    }
  }
}
```

サーバーは各 POST で Bot の資格情報を既存の Zoo App API に照会し、同じトークンでツールを実行します。トークンやセッションをリクエスト間で共有する仕組みはありません。Origin ヘッダーは省略するか `https://api.zli.chat` を指定します。HTTP の本文は最大128 KiB、Zoo API への通信待ちは認証とツールを合わせて15秒です。SSE は各 POST の応答に使い、GET で開く独立した SSE ストリームは対象外です。

アクセストークンは発行から1時間有効です。期限が切れたら、クライアントに渡すトークンを更新して接続し直してください。[Zoo App の権限・認証](../../docs/apps.md#権限認証)

本番の MCP 経由で投稿・返信すると、Zoo のチャンネルやスレッドに「{アプリ名}から投稿されました」と表示されます。Zoo が認証した App の表示名を投稿時に保存するため、後から App の名前を変えても過去の注記は変わりません。通常の Zoo クライアント、App API、ローカルの stdio 経由の投稿にはこの注記が付きません。

## ローカルでの起動

Node.js 24 以降を使い、リポジトリのルートで依存をインストールします。

```sh
npm ci --prefix apps/mcp --ignore-scripts
```

起動時に両方の環境変数を渡してください。

| 環境変数 | 値 |
| --- | --- |
| `ZOO_URL` | Zoo の HTTPS オリジン。ローカル開発では `localhost`、`127.0.0.1`、`[::1]` の HTTP オリジンも使えます |
| `ZOO_ACCESS_TOKEN` | インストール済み Bot の App アクセストークン（`zoo_at_` で始まる値）。クライアントのシークレット設定や環境変数の注入機能から渡してください |

環境変数が入ったシェルで直接起動するには `node apps/mcp/src/main.ts` を実行します。MCP クライアントでは、`node` とこのファイルの絶対パスを指定してください。次は `mcpServers` 形式を使うクライアントの設定例です。実際のトークンは、クライアントが提供するシークレットの参照方式に合わせて渡してください。

```json
{
  "mcpServers": {
    "zoo2": {
      "command": "node",
      "args": ["/absolute/path/to/zoo2/apps/mcp/src/main.ts"],
      "env": {
        "ZOO_URL": "https://zoo.example",
        "ZOO_ACCESS_TOKEN": "<secret reference for the Zoo App access token>"
      }
    }
  }
}
```

クライアントの実行環境で `node` が見つからない場合は、`command` に Node.js の絶対パスを指定してください。トークンの有効期間は発行から1時間です。期限が切れたら、注入するアクセストークンを差し替えてサーバーを起動し直してください。このサーバーが受け付けるのは Bot のアクセストークンです。[Zoo App の権限・認証](../../docs/apps.md#権限認証)

## ツールとスコープ

| ツール | 入力 | 必要な App スコープ |
| --- | --- | --- |
| `zoo_list_channels` | `limit` と `after` は省略可 | `channels:read` |
| `zoo_get_messages` | `channel_id`。 `limit` と `before` は省略可 | `messages:read` |
| `zoo_post_message` | `channel_id`、`id`、`content` | `messages:write` |
| `zoo_reply_to_message` | `channel_id`、`id`、`parent_id`、`content` | `messages:write` |

閲覧だけなら `channels:read` と `messages:read` を付けます。投稿と返信には `messages:write` が必要です。チャンネルへの参加と、返信先のチャンネル・スレッドの権限は既存の App API が確認します。投稿や返信のツールを呼ぶ前に、利用者が指定した宛先と本文を確かめてください。

## 返却形式と上限

ツールの成功結果は MCP のテキストコンテンツに入った JSON です。チャンネル一覧とメッセージ一覧は `entries` と `next_cursor` を返します。1ページは既定20件、最大50件です。次のページを読むときは `next_cursor` をチャンネル一覧の `after`、または同じチャンネルのメッセージ一覧の `before` にそのまま渡します。最後のページの `next_cursor` は `null` です。

チャンネル一覧には、Bot が参加済みの非公開チャンネル、DM、アーカイブ済みチャンネルも含まれます。返る項目は `id`、`channel_name`、`is_dm`、`is_private`、`archived` で、並び順は ID の昇順です。

メッセージ一覧は削除済みの行を除き、作成日時と ID の降順で `id`、`channel_id`、`user_id`、`created_at`、`parent_id`、`content`、`content_truncated` を返します。本文が UTF-16 で2,048コード単位を超える場合は先頭だけを返し、`content_truncated` が `true` になります。

投稿と返信の `id` には、呼び出し側で生成した新しい UUID を小文字・ハイフン付きで指定します。本文の上限は UTF-16 で8,192コード単位です。成功時には Zoo が保存した `id`、`channel_id`、`parent_id` が返ります。通常の投稿の `parent_id` は `null` です。返信への返信では、Zoo のスレッド正規化により元のスレッド投稿の ID が返ることがあります。通信エラーなどで結果が分からない場合は、同じ ID・宛先・本文で再試行してください。

App API は同じ内容の再送に対して既存の投稿を返し、異なる内容に同じ ID を指定すると 409 を返します。

読み取りには App API の Electric Shape を使います。各ページで `offset=now` と `log=changes_only` で位置を取り、要求件数に1件を足した件数までを読み、次ページの有無を判定します。メッセージの2ページ目以降は、カーソルと同じ作成日時の残りを ID 順で読み、必要なときだけ古い日時の行を読み足します。どちらも同じ Shape の位置を渡し、ページ全体の件数上限を共有します。各取得は独立しており、複数の取得をまたぐ同一スナップショットや自動更新は提供しません。投稿・返信は SDK の `postMessage` で `POST /api/apps/v1/messages` を呼びます。本番 HTTP の書き込み先は、読み取りの API とは別のクラスタ内 Service `backend-mcp:9465` に固定しています。バックエンドは `MCP_INTERNAL_PORT` を設定した環境でだけ専用ポートを開き、本番の NetworkPolicy は MCP の Pod からの TCP 接続を許可します。専用ポートでも Bot トークンを検証し、既存のスコープと参加条件を適用します。HTTP は各 POST、stdio は最初のツール呼び出しで `GET /api/apps/v1/auth` を使って Bot のトークンか確認します。ツール呼び出しの通信待ちは15秒、Zoo から受け取る各応答は2 MiBが上限です。App API の上限はインストール単位で毎分120リクエストです。

暗号化チャンネルは対象外です。App API のチャンネル Shape は暗号化チャンネルを除き、メッセージ Shape もその本文へのアクセスを拒否します。この MCP サーバーは E2EE 端末の登録や暗号化・復号を行わないため、暗号化チャンネルへの投稿・返信もできません。

## ローカルでの検証

```sh
npm --prefix apps/mcp run check
npm --prefix apps/mcp test
make sdk-test
```

stdio と HTTP のテストでは、旧プロトコルの `initialize`、現行プロトコルの `server/discover`、`tools/list`、4ツールの呼び出しを検証します。Zoo API と投稿先にはループバック上のモックを使います。

HTTP の検証には、別トークン同士の分離、失効後の拒否、Origin・ホスト・パスの制限、POST の SSE 応答、認証のタイムアウトを含みます。

## 配布イメージの更新

MCP 本体や同梱する App SDK の変更を配布するときは、`package.json` と `package-lock.json` のバージョンを上げます。main の `CI MCP` は未公開のバージョンを `ghcr.io/zli-uoa/zoo2-mcp:v<version>` に公開します。公開後に zoo2-infra の Deployment で参照するタグを更新します。

[MCP TypeScript SDK の stdio](https://ts.sdk.modelcontextprotocol.io/v2/serving/stdio) · [MCP HTTP の認証仕様](https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization) · [Electric HTTP API](https://electric.ax/openapi.html)
