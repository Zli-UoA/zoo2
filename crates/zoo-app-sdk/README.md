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
    // 更新は単回使用。更新のたびに永続ストアへ保存する。失敗しても更新結果は使い続け、次の呼び出しで保存し直す。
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
- `dispatch` はハンドラーを tokio のタスクで動かします。返る `Future` を途中で捨てても、ハンドラーは最後まで動きます。ハンドラーが panic すると `Error::Handler` を返し、再送では処理し直します。
- `delivery_id` があるのに配信として読めないフレームは、ACK できないので警告のログを出します（本文や秘密の値は出しません）。
- 再起動をまたぐ重複排除には `EventStore`（`has`・`mark`）を実装し、`builder(..).event_store(..)` で渡します。設定しなければ、プロセス内の直近 1,000 件だけで重複を除きます。
- 部品は [`zoo-components`](../zoo-components) の型（`Document`・`Component`）をそのまま使います。利用者の入力など信頼できない文字は `plain()` で囲みます。
- 資格情報を複数のプロセスで共有するときは、`builder(..).refresh_with(|stale, exchange| ..)` で更新そのものを置き換えます。401 を受けた資格情報（`stale`）と `TokenExchange`（`POST /api/apps/oauth/token` の交換）を渡すので、DB の行ロックなどの下で「保存先の値が `stale` のままなら交換して保存し、変わっていればそれを使う」処理を書けます（[`apps/zoobot`](../../apps/zoobot/README.md) の `Store::refresh`）。設定すると `save_credentials` は呼びません。保存の失敗などは `Error::Refresh` で返し、そのときは古い資格情報のままにします（下の「保存の失敗」のやり直しは行いません。交換した後に保存できなかったときの扱いは、`refresh_with` に渡す処理が決めます）。
- `builder(..).socket_observer(|event| ..)` で、WebSocket の接続（`SocketEvent::Connected`）・切断（`Disconnected`）・ACK の送信（`Acknowledged`。イベント ID・種類・試行回数・発生時刻）・ACK しなかった配信（`NotAcknowledged`）を受け取れます。受信の処理の中で同期的に呼ぶので、メトリクスの更新程度にします。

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
| — | `refresh_with`（更新の置き換え）・`TokenExchange`、`socket_observer`（`SocketEvent`） |

挙動の違い:

- **保存の失敗**: どちらも、保存に失敗しても更新後の資格情報をメモリで使い続けます（古いリフレッシュトークンは更新で使い切っているため）。Rust は、更新のきっかけになった呼び出しで `Error::SaveCredentials` を返し、保存できていないことを呼び出し側に伝えます。その呼び出しは更新後の資格情報で送り直していないので、同じ内容でやり直せます。保存は次の API 呼び出しの前にやり直し、失敗したら警告のログを出して呼び出しを続けます。
- **更新の取り消し**: 呼び出し（`Future`）を取り消しても、始まった更新と保存は最後まで行います（更新は単回使用で、途中で捨てると資格情報を失うため）。
- **再接続**: バックオフ（0.5 秒から倍にして最大 30 秒）にジッター（半分〜そのまま）を付けます。接続中は 30 秒ごとに ping を送り、最後に届いてから 75 秒なにも届かなければ（pong も含む）、その時点で切断とみなして接続し直します。
- **イベントの `Debug`**: `data` は `trigger_id`・`response_path` などの秘密の値を含みうるので、`Debug` にはキーの名前だけを出します。資格情報・チケット・`ack_token`・`trigger_id` も `Debug` に出しません。

TypeScript にあって、まだ入れていないもの: 静的なアクセストークン（`accessToken`、更新しない）、旧形式の `setBlocks`、external select の `provideOptions`、E2EE の端末（`./e2ee`）。必要になった App の PR で足します。

## イベント名

`src/event_types.rs` は `python3 scripts/sync-app-contracts.py` が `docs/slack-event-coverage.json` から生成します（`sdk/src/events.ts` と同じ一覧）。手で編集しないでください。`docs/app-events.schema.json`・`sdk/src/events.ts` と一致することをテストで確かめます。

## 検証

```sh
make zoo-app-sdk-check   # fmt・clippy（-D warnings）・test
```

テストは backend を起動しません。HTTP はモックの Zoo（wiremock）、WebSocket はテストの中で立てるサーバーに対して、資格情報の更新（401 → 更新 → 再試行、同時 10 件で更新 1 回、取り消し、保存の失敗とやり直し）、429 の `Retry-After`、冪等キー、ACK・再接続・重複排除（呼び出し側の取り消し・ハンドラーの panic を含む）、無通信での切断の検出（tokio の時間を止めて確かめる）、署名の検証を確かめます。実際の backend（DB を使う）に対する統合テストは、`backend/tests/apps_test.rs` と同じ起動が要るので、この crate には入れていません。実 backend に対する確認は、最初の利用者の [`apps/zoobot`](../../apps/zoobot/README.md) の統合テスト（`make zoobot-it`）で行います。CI は [CI Zoo App SDK](../../.github/workflows/ci-zoo-app-sdk.yaml) です。
