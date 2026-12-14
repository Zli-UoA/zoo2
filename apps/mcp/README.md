# Zoo2 MCP サーバー

MCP クライアントから、Zoo にログインした本人が参加しているチャンネルを読み、その人の名前で投稿や返信を送れます。本番の接続先は `https://api.zli.chat/mcp` です。ローカルの標準入出力（stdio）は閲覧専用です。

## HTTP で Zoo に接続する

MCP クライアントに `https://api.zli.chat/mcp` を Streamable HTTP の URL として登録します。クライアントがブラウザーを開いたら Zoo にログインし、使う操作に同意します。アクセストークンを手入力する設定は不要です。

```json
{
  "servers": {
    "zoo2": { "type": "http", "url": "https://api.zli.chat/mcp" }
  }
}
```

HTTP では OAuth Authorization Code と PKCE（S256）を使います。リソースのメタデータから Zoo の認可サーバーを検出でき、標準の OAuth 動的クライアント登録を使える MCP クライアントが対象です。動的登録は現行仕様では互換用の方式です。Client ID Metadata Documents だけに対応するクライアントには接続できません。動的登録は10万件まで保存でき、登録から90日で期限切れになります。 本番の公開前に、zoo2-infra の `kubernetes/apps/zoo2/mcp/workload.yaml` で `POST /mcp/oauth/register` に `zoo-mcp-registration-rate` が適用され、公開ホスト全体で毎秒2件・バースト8件に制限されることを確認します。同じパスの `zoo-mcp-registration-source-rate` は、Cloudflare Tunnel が付ける `CF-Connecting-IP` ごとに2分に1件・バースト5件で受け付けます。公開経路は Cloudflare Tunnel に限定します。期限切れの場合は MCP クライアントの OAuth 登録を削除して接続し直してください。リダイレクト URI は HTTPS または HTTP のループバックを受け付けます。HTTP のループバック IP（127.0.0.1・[::1]）では、認可時に登録値と異なるポートを使えます。コード交換には実際の認可で使った URI が必要です。本番の OAuth エンドポイントは HTTPS です。

OAuth トークンは Zoo の利用者と MCP リソース `https://api.zli.chat/mcp` に紐づきます。アクセストークンは最長15分です。1回の同意で更新できる期間は最長30日、更新回数は最大4096回です。登録で `refresh_token` を許可したクライアントだけが更新できます。更新で古いトークンを失効させ、使い終わった更新トークンが再利用されたときは、その同意で発行したトークンを失効させます。クライアントから OAuth 失効エンドポイントも使えます。既存の Zoo App トークンで HTTP MCP にログインすることはできません。

投稿と返信の投稿者は、Zoo にログインして同意した本人です。OAuth の動的登録でクライアントが `client_name` を送ると、Zoo は同意画面に自己申告名として表示します。提供元の確認は行いません。投稿・返信を許可すると、その名前が「{名前}から投稿されました」と本文の下に表示されます。OAuth 登録時に名前がなかった場合や、空欄・81文字以上・制御文字を含む名前などは「MCP」と表示します。投稿元の名前は投稿ごとに保存します。

すでに接続している場合は、MCP クライアント側で Zoo の保存済み OAuth 登録（クライアント ID）とトークンを削除し、接続し直してください。クライアントが名前付きで再登録した後、Zoo の同意画面で自己申告名を確認し、投稿・返信にチェックを入れて許可すると、以後の投稿に反映されます。トークンの更新や、同じクライアント ID での再同意では登録名は変わりません。

### 投稿・返信を許可する

初回の同意画面で「あなたの名前で投稿・返信する」にチェックを入れ、「許可する」を押すと投稿権限が付きます。閲覧だけ使う場合は、投稿・返信のチェックを外したまま許可してください。画面にはクライアントが要求した権限が表示されます。

読み取り専用で接続済みのクライアントが投稿を呼ぶと、Zoo は `403 insufficient_scope` と `messages:write` を返します。クライアントが再認可を開いたら、Zoo の同意画面で投稿・返信にチェックを入れて許可します。再認可に対応していないクライアントでは、保存済みの OAuth 接続を解除し、接続し直して投稿・返信を許可してください。読み取り専用のトークンは、更新しても閲覧権限のままです。

サービスは各リクエストを検証し、セッションを共有しません。HTTP の本文は最大128 KiB、Zoo API との通信待ちは認証とツールを合わせて15秒です。従来の POST の SSE 応答と現在の JSON 応答に対応しています。GET で開く独立した SSE ストリームは対象外です。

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

読み取りには Zoo の Electric Shape を使います。各ページで `offset=now` と `log=changes_only` で位置を取り、要求件数に1件を足した件数までを読み、次ページの有無を判定します。メッセージの2ページ目以降は、カーソルと同じ作成日時の残りを ID 順で読み、必要なときだけ古い日時の行を読み足します。どちらも同じ Shape の位置を渡し、ページ全体の件数上限を共有します。各取得は独立しており、複数の取得をまたぐ同一スナップショットや自動更新は提供しません。HTTP の認可とツールの送信先はクラスタ内の専用サービス `backend-mcp:9465` です。公開経路から専用リスナーには直接接続できません。認可サーバーの Discovery・登録・トークン交換・失効だけを MCP の入口が中継します。投稿元の表示、スコープの判定、参加・書き込みの条件はバックエンドで確かめます。stdio の読み取りは今までどおり既存の Bot 用 App API を使います。ツールの通信待ちは15秒で、Zoo から受け取る各応答は2 MiBが上限です。

暗号化チャンネルは対象外です。App API のチャンネル Shape は暗号化チャンネルを除き、メッセージ Shape もその本文へのアクセスを拒否します。この MCP サーバーは E2EE 端末の登録や暗号化・復号を行わないため、暗号化チャンネルへの投稿・返信もできません。

## ローカルでの検証

```sh
npm --prefix apps/mcp run check
npm --prefix apps/mcp test
make sdk-test
```

stdio と HTTP のテストでは、旧プロトコルの `initialize`、現行プロトコルの `server/discover` と `tools/list` を検証します。HTTP は4ツール、stdio は2つの閲覧ツールを確認します。Zoo API と投稿先にはループバック上のモックを使います。

HTTP の検証には、別トークン同士の分離、失効後の拒否、Origin・ホスト・パスの制限、POST の SSE 応答、認証のタイムアウトを含みます。

## 配布イメージの更新

MCP 本体や同梱する App SDK の変更を配布するときは、`package.json` と `package-lock.json` のバージョンを上げます。main の `CI MCP` は未公開のバージョンを `ghcr.io/zli-uoa/zoo2-mcp:v<version>` に公開します。公開後に zoo2-infra の Deployment で参照するタグを更新します。

投稿権限の同意方式を切り替えるときは、先に Web の同意画面とバックエンドを更新します。両方の更新を確認してから、zoo2-infra の MCP イメージを `v0.2.1` に切り替えます。古い同意画面から送信した場合、更新後のバックエンドは投稿権限の付与を拒否します。その場合は画面を再読み込みして同意し直してください。

[MCP TypeScript SDK の stdio](https://ts.sdk.modelcontextprotocol.io/v2/serving/stdio) · [MCP HTTP の認証仕様](https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization) · [Electric HTTP API](https://electric.ax/openapi.html)


## OAuth の結合テスト

使い捨てのローカル PostgreSQL と Electric にマイグレーションを適用し、リポジトリのルートで実行します。標準 MCP TypeScript SDK を独立したクライアントとして使い、Zoo の既存 OIDC 検証経路はローカルのモック IdP へ接続します。

```sh
cargo build --manifest-path backend/Cargo.toml --bin zoo_backend
MCP_TEST_DATABASE_URL='postgres://<user>:<password>@127.0.0.1:<port>/<db>' \
MCP_TEST_ELECTRIC_URL='http://127.0.0.1:<port>' \
node --test apps/mcp/test/oauth.e2e.ts
```

[MCP Authorization](https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization) · [MCP クライアント登録](https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization/client-registration)
