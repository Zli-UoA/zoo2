# zoo-app-sdk

Zoo2 の外部 App・Bot を Rust で書くための SDK です。TypeScript の SDK（[`sdk/`](../../sdk/README.md)）と同じ挙動にしています。仕様は [App・Bot基盤](../../docs/apps.md)、API は [apps.openapi.json](../../docs/apps.openapi.json)、イベントは [app-events.schema.json](../../docs/app-events.schema.json) を参照してください。

ルートに Cargo の workspace は無いので、使う側はパス依存で読み込みます。

```toml
[dependencies]
zoo-app-sdk = { path = "../../crates/zoo-app-sdk" }
# 下の例で、返信の冪等キー（UUID）を決まった値で作るのに使う。
uuid = { version = "1", features = ["v5"] }
```

## 使い方

```rust
use uuid::Uuid;
use zoo_app_sdk::{AppEvent, BoxError, CancellationToken, Credentials, PostMessage, ZooApp};

let app = ZooApp::builder("https://zoo.example", Credentials::new(access, refresh))
    // 更新は単回使用。更新のたびに永続ストアへ保存する。失敗しても更新結果は使い続け、次の呼び出しで保存し直す。
    .save_credentials(|credentials| async move { store(credentials).await })
    .build()?;

// 返信の冪等キーに含める、この Bot のインストール ID。
let installation_id = app.auth().await?.installation_id;
let cancel = CancellationToken::new();
let client = app.clone();
app.connect(
    move |event: AppEvent| {
        let client = client.clone();
        let installation_id = installation_id.clone();
        async move {
            // `app.mentioned` の `data` はメンションを含む投稿。スレッドの中なら同じスレッドに、
            // そうでなければその投稿に返信する。
            let parent = event.data_str("parent_id").or(event.data_str("id"));
            if event.event_type == "app.mentioned"
                && let (Some(channel), Some(parent)) = (event.channel_id.clone(), parent)
            {
                // 1 件のイベントに 1 件だけ返信するので、インストール ID とイベント ID から決まる UUID を
                // 冪等キーにする。投稿できた後に応答が失われて再配信されても、同じ投稿が返り、返信は重ならない。
                // イベント ID だけにしないのは、1 つの投稿で複数の Bot がメンションされると、どの Bot にも
                // 同じイベント ID が届き、後から返信した Bot の投稿が冪等キーの衝突で失敗するため。
                let key = format!("zoo-reply:{installation_id}:{}", event.id);
                let reply = PostMessage::new(channel, "こんにちは")
                    .in_thread(parent)
                    .with_id(Uuid::new_v5(&Uuid::NAMESPACE_OID, key.as_bytes()).to_string());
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
- `EventStore` のキーはイベント ID だけです。Zoo は同じイベントを複数のインストールに同じイベント ID で配信するので、1 つの記録を複数のインストールの `ZooApp` で共有すると、先に処理したインストールの記録によって、後のインストールの配信がハンドラーを呼ばずに ACK されます。複数のインストールを扱うときは、インストールごとに別の記録を渡すか、記録のキーにインストール ID を含めてください。
- `message.updated` などの変更前の値は `event.previous_data()` で読みます（現行の Zoo は `data.previous` に入れます。イベント直下の `previous` も見ます）。
- 署名の Secret が空のとき、`verify_signature` は常に `false` を返します（設定の漏れで、だれでも署名を作れる状態を通さないため）。
- 部品は [`zoo-components`](../zoo-components) の型（`Document`・`Component`）をそのまま使います。利用者の入力など信頼できない文字は `plain()` で囲みます。
- 資格情報を複数のプロセスで共有するときは、`builder(..).refresh_with(|stale, exchange| ..)` で更新そのものを置き換えます。401 を受けた資格情報（`stale`）と `TokenExchange`（`POST /api/apps/oauth/token` の交換）を渡すので、DB の行ロックなどの下で「保存先の値が `stale` のままなら交換して保存し、変わっていればそれを使う」処理を書けます（[`apps/zoobot`](../../apps/zoobot/README.md) の `Store::refresh`）。設定すると `save_credentials` は呼びません。保存先の失敗などは `Error::RefreshWith` で返し（Zoo が交換を拒んだときは `exchange` の `Error::Api` をそのまま返します）、そのときは古い資格情報のままにします。失敗は同じ更新を待っていた呼び出しにも共有します（`Error::Api` はそのまま、それ以外は `Error::Refresh` に包みます）。下の「保存の失敗」のやり直しは行いません。交換した後に保存できなかったときの扱いは、`refresh_with` に渡す処理が決めます。
- `builder(..).socket_observer(|event| ..)` で、WebSocket の接続（`SocketEvent::Connected`）・切断（`Disconnected`）・ACK の送信（`Acknowledged`。イベント ID・種類・試行回数・発生時刻）・ACK しなかった配信（`NotAcknowledged`）・処理したが ACK を送る前に接続が切れて捨てた ACK（`AckDropped`。切断後に終わったハンドラーも含む）を受け取れます。`Acknowledged` は ACK のフレームを送り終えた後（送信の間隔の制御で待った後）に知らせます。受信・送信の処理の中で同期的に呼ぶので、メトリクスの更新程度にします。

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
| — | `create_post_grant` / `revoke_post_grant`（投稿許可）、`PostMessage` の `context`（`PostContext`）・`silent` |
| — | `refresh_with`（更新の置き換え）・`TokenExchange`、`socket_observer`（`SocketEvent`） |

挙動の違い:

- **保存の失敗**: どちらも、保存に失敗しても更新後の資格情報をメモリで使い続けます（古いリフレッシュトークンは更新で使い切っているため）。Rust は、更新のきっかけになった呼び出しで `Error::SaveCredentials` を返し、保存できていないことを呼び出し側に伝えます。その呼び出しは更新後の資格情報で送り直していないので、同じ内容でやり直せます。保存は次の API 呼び出しの前にやり直し、失敗したら警告のログを出して呼び出しを続けます。
- **更新の取り消し**: 呼び出し（`Future`）を取り消しても、始まった更新と保存は最後まで行います（更新は単回使用で、途中で捨てると資格情報を失うため）。
- **再接続**: バックオフ（0.5 秒から倍にして最大 30 秒）にジッター（半分〜そのまま）を付けます。バックオフは 30 秒より長く続いた接続が切れたときだけ初めに戻し、接続してすぐ切られる状態が続くときは延ばし続けます。接続の確立（Upgrade の応答）は 10 秒で打ち切って接続し直します。接続中は 30 秒ごとに ping を送り、最後に届いてから 75 秒なにも届かなければ（pong も含む）、その時点で切断とみなして接続し直します。送信が滞っていても、この期限とキャンセルは効きます。
- **送信の間隔**: Zoo は 1 秒に 20 を超えるフレームを受けると接続を閉じるので、ACK と ping を合わせて、どの 1.1 秒も 19 フレームまでにします（窓を 0.1 秒長くし、届くまでの揺れで受信の時刻が詰まっても上限を超えないようにします）。上限までは間を空けずに送り、超える分だけ待たせます。Zoo が 1 秒に最大 16 件を配信し続けても ACK の待ち行列は伸びず、ACK は 3 秒のリースのうちに送れます。
- **更新の失敗の共有**: 同時に 401 を受けた呼び出しは 1 回の更新を待ち、更新が失敗したときも同じ失敗（Zoo の応答なら `Error::Api`、通信の失敗なら `Error::Refresh`）を受け取ります。その更新が終わった後の呼び出しは更新をやり直します。
- **Shape の時間制限**: 単発の読み取りは、既定では API と同じく全体 30 秒で打ち切ります。継続購読（`live=true`・`live_sse=true`）は応答と本文を待ち続けられるよう、全体の時間制限を付けません（接続 10 秒だけ）。`http_client(..)` で渡したクライアントは、Shape の単発の読み取りと継続購読の両方に使います。
- **イベントの `Debug`**: `data` は `trigger_id`・`response_path` などの秘密の値を含みうるので、`Debug` にはキーの名前だけを出します。資格情報・チケット・`ack_token`・`trigger_id` も `Debug` に出しません。

TypeScript にあって、まだ入れていないもの: 静的なアクセストークン（`accessToken`、更新しない）、旧形式の `setBlocks`、external select の `provideOptions`、E2EE の端末（`./e2ee`）。必要になった App の PR で足します。

## イベント名

`src/event_types.rs` は `python3 scripts/sync-app-contracts.py` が `docs/slack-event-coverage.json` から生成します（`sdk/src/events.ts` と同じ一覧）。手で編集しないでください。`docs/app-events.schema.json`・`sdk/src/events.ts` と一致することをテストで確かめます。

## 検証

```sh
make zoo-app-sdk-check   # fmt・clippy（-D warnings）・test
```

テストは backend を起動しません。HTTP はモックの Zoo（wiremock）、WebSocket はテストの中で立てるサーバーに対して、資格情報の更新（401 → 更新 → 再試行、同時 10 件で更新 1 回、更新の失敗の共有、取り消し、保存の失敗とやり直し、`refresh_with` による置き換え）、429 の `Retry-After`、冪等キー、ACK・再接続・重複排除（呼び出し側の取り消し・ハンドラーの panic・動く前に捨てられたタスクを含む）、再接続ごとの新しいチケット、ACK の送信の間隔、`socket_observer` への通知、無通信・Upgrade の無応答での切断の検出と、すぐ切られる接続でのバックオフ（tokio の時間を止めて確かめる）、署名の検証（空の Secret を含む）を確かめます。実際の backend（DB を使う）に対する統合テストは、`backend/tests/apps_test.rs` と同じ起動が要るので、この crate には入れていません。実 backend に対する確認は、最初の利用者の [`apps/zoobot`](../../apps/zoobot/README.md) の統合テスト（`make zoobot-it`）で行います。CI は [CI Zoo App SDK](../../.github/workflows/ci-zoo-app-sdk.yaml) です。
