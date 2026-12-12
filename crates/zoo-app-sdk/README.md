# zoo-app-sdk

Zoo2 の外部 App・Bot を Rust で書くための SDK です。TypeScript の SDK（[`sdk/`](../../sdk/README.md)）と同じ挙動にしています。仕様は [App・Bot基盤](../../docs/apps.md)、API は [apps.openapi.json](../../docs/apps.openapi.json)、イベントは [app-events.schema.json](../../docs/app-events.schema.json) を参照してください。

ルートに Cargo の workspace は無いので、使う側はパス依存で読み込みます。

```toml
[dependencies]
zoo-app-sdk = { path = "../../crates/zoo-app-sdk" }
```

## 使い方

```rust
use zoo_app_sdk::{AppEvent, BoxError, CancellationToken, Credentials, PostMessage, ZooApp};

let app = ZooApp::builder("https://zoo.example", Credentials::new(access, refresh))
    // 更新は単回使用。更新のたびに永続ストアへ保存する。失敗すると更新結果を使わずエラーにする。
    .save_credentials(|credentials| async move { store(credentials).await })
    .build()?;

let cancel = CancellationToken::new();
let client = app.clone();
app.connect(
    move |event: AppEvent| {
        let client = client.clone();
        async move {
            if event.event_type == "app.mentioned" {
                let channel = event.channel_id.clone().unwrap_or_default();
                let mut reply = PostMessage::new(channel, "こんにちは");
                reply.parent_id = event.data_str("message_id").map(str::to_owned);
                client.post_message(reply).await?;
            }
            Ok::<_, BoxError>(())
        }
    },
    cancel.clone(),
)
.await?;
```

- `connect` はハンドラーが成功してから ACK します。失敗した配信は ACK せず、Zoo が再送します。副作用は冪等にしてください。
- 再起動をまたぐ重複排除には `EventStore`（`has`・`mark`）を実装し、`builder(..).event_store(..)` で渡します。設定しなければ、プロセス内の直近 1,000 件だけで重複を除きます。
- 部品は [`zoo-components`](../zoo-components) の型（`Document`・`Component`）をそのまま使います。利用者の入力など信頼できない文字は `plain()` で囲みます。

## TypeScript の SDK との対応

| TypeScript（`@zoo/app-sdk`） | Rust（`zoo_app_sdk`） |
| --- | --- |
| `new ZooApp({ baseUrl, credentials, saveCredentials, eventStore, fetch })` | `ZooApp::builder(base_url, credentials).save_credentials(..).event_store(..).http_client(..).build()` |
| `request(method, path, body)` | `request(Method, path, Option<&Value>)` |
| `postMessage` / `updateMessage` / `deleteMessage` | `post_message` / `update_message` / `delete_message` |
| `setComponents` | `set_components` |
| `publish` | `publish`（`Surface`） |
| `openDm` | `open_dm` |
| `shape` | `shape`（`Shape`） |
| `dispatch` / `connect(handler, signal)` | `dispatch` / `connect(handler, CancellationToken)` |
| `verifySignature` | `verify_signature`（`verify_signature_at` で時刻を指定） |
| `plain()` | `plain()`（`zoo_components::legacy::plain` の再エクスポート） |
| `EVENT_TYPES` | `EVENT_TYPES` |
| `ZooError`（`status`・`body`・`code`） | `Error::Api(ZooError)`（`status`・`message`・`body`・`code()`・`retry_after`） |
| — | `auth`、`add_reaction` / `remove_reaction`、`respond`（`response_path` への応答）、`socket_ticket` |

挙動の違い:

- **保存の失敗**: TypeScript は保存が失敗しても更新後の資格情報をメモリで使い続けます。Rust は更新結果を使わず `Error::SaveCredentials` を返します（保存できない資格情報で動き続けない）。
- **更新の取り消し**: 呼び出し（`Future`）を取り消しても、始まった更新と保存は最後まで行います（更新は単回使用で、途中で捨てると資格情報を失うため）。
- **再接続**: バックオフ（0.5 秒から倍にして最大 30 秒）にジッター（半分〜そのまま）を付けます。接続中は 30 秒ごとに ping を送り、75 秒なにも届かなければ切断とみなして接続し直します。
- **イベントの `Debug`**: `data` は `trigger_id`・`response_path` などの秘密の値を含みうるので、`Debug` にはキーの名前だけを出します。資格情報・チケット・`ack_token`・`trigger_id` も `Debug` に出しません。

TypeScript にあって、まだ入れていないもの: 静的なアクセストークン（`accessToken`、更新しない）、旧形式の `setBlocks`、external select の `provideOptions`、E2EE の端末（`./e2ee`）。必要になった App の PR で足します。

## イベント名

`src/event_types.rs` は `python3 scripts/sync-app-contracts.py` が `docs/slack-event-coverage.json` から生成します（`sdk/src/events.ts` と同じ一覧）。手で編集しないでください。`docs/app-events.schema.json`・`sdk/src/events.ts` と一致することをテストで確かめます。

## 検証

```sh
make zoo-app-sdk-check   # fmt・clippy（-D warnings）・test
```

テストは backend を起動しません。HTTP はモックの Zoo（wiremock）、WebSocket はテストの中で立てるサーバーに対して、資格情報の更新（401 → 更新 → 再試行、同時 10 件で更新 1 回、取り消し、保存の失敗）、429 の `Retry-After`、冪等キー、ACK・再接続・重複排除、署名の検証を確かめます。実際の backend（DB を使う）に対する統合テストは、`backend/tests/apps_test.rs` と同じ起動が要るので、この crate には入れていません。最初の利用者（`apps/zoobot`）の PR で、実 backend に対する確認を行います。CI は [CI Zoo App SDK](../../.github/workflows/ci-zoo-app-sdk.yaml) です。
