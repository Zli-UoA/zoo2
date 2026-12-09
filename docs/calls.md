# 音声通話と呼び出し

チャンネルの通話は、少人数のあいだは WebRTC対応クライアント同士の P2P（WebRTC のメッシュ、最大 6 人）です。SFU が有効（`CALL_SFUS_JSON` を設定）で、在室の人数が `CALL_SFU_THRESHOLD`（既定 4）を超え、在室の全員が SFU に対応していると申告している（`GET /call/stream?sfu=1`）ときだけ、SFU（LiveKit と Cloudflare Realtime）に切り替わり、定員も `CALL_SFU_MAX_PARTICIPANTS`（既定 50）に増えます（[通話の SFU](calls-sfu.md)）。SFU が無効なとき、または対応していないクライアント（iOS など）が在室しているときは、人数が増えても定員 6 人の mesh のままです。SFU の部屋には iOS は入れないので、SFU の部屋への呼び出しでは、iOS に APNs の VoIP 通知（着信）を送りません。ただし、フォアグラウンドの iOS は呼び出しを Electric の shape から読んで着信を出すので、SFU の部屋への呼び出しでも着信が出ます。応答すると、入室のときに `409 CALL_SFU_UNSUPPORTED` になります（既知の制約。[通話の SFU](calls-sfu.md)）。シグナリングは SSE（`GET /api/channels/{id}/call/stream`）で、参加者は `call_presence` に置きます。このページは、通話の中で相手を呼び出す「招待」と、呼ばれた側の着信通知をまとめます。実装は `backend/src/routes/calls.rs` と `backend/src/call_invites.rs` です。

## 呼び出しの流れ

- **DM**: 空の部屋に最初の人が入ると（自分以外に誰もいなければ。切断に気づく前の自分の古いセッションは数えない）、DM の相手（有効な人間のユーザー）を自動で呼ぶ。
- **チャンネル**: 通話に入っている人が、`POST /api/channels/{id}/call/invites`（`{ "user_ids": [...] }`）でメンバーを選んで呼ぶ。DM では使えない（400）。
  - 呼べるのは、そのチャンネルを見られる人だけ（非公開チャンネルと guest はメンバーのみ）。見られない人と存在しない人は、区別のつかない 404 にする。
  - すでに通話にいる人と、呼び出し中の人は、新しく呼ばない（`invites` に入らない）。通話の定員（mesh は `MAX_CALL_PARTICIPANTS`、SFU の部屋は `CALL_SFU_MAX_PARTICIPANTS`）を超える呼び出しはしない。空きの数（定員 - 在室 - 呼び出し中）までしか作らず、1 回の要求で多く指定しても、空きを超えた分は作られない。同時の要求や入室と競合しても超えないよう、空きの確認から作成までを、通話への参加と同じチャンネル行のロックの下で行う。グループ DM の自動呼び出しも、同じ空きまでしか呼ばない。通話への参加の判定も、呼び出し中の人と、応答してから 60 秒以内でまだ入室していない人（どちらも自分以外）の席を空けておく（在室 + 予約 < 定員）。Web は応答の API のあとで入室するので、マイクの許可を待つ間も席を失わない。入室済みの人は、在室に数えるので、予約には数えない。入室したら `call_invites.joined_at` に時刻を残して、予約を使い終えたことにする（そのあと 60 秒以内に退出しても、予約は戻らない）。応答済みで未入室の人は、保持の間、呼び直さない。招待されていない人が先に入って、呼ばれた人が「満室」で入れなくなることを防ぐため。
- 呼ばれた人は応答するか拒否する。呼んだ人は取り消せる。
  - `POST /api/call-invites/{id}/accept`、`/decline`: 呼ばれた本人だけ。
  - `POST /api/call-invites/{id}/cancel`: 呼んだ本人だけ。
  - 他人の招待は存在を見せず 404。すでに終わった招待は 409。期限を過ぎた招待への応答も 409。
  - `accept` は招待を `accepted` にして `channel_id` を返す。通話への参加は、続けて `GET /call/stream` で行う。

## 招待の状態

`call_invites.status` は次のとおり。

| 状態 | きっかけ |
| --- | --- |
| `pending` | 呼び出し中。作成から 30 秒（`expires_at`）が期限 |
| `accepted` | 呼ばれた人が応答した。または、どれかの端末で通話に入った |
| `declined` | 呼ばれた人が拒否した |
| `cancelled` | 呼んだ人が取り消した。または、部屋が空になった（呼んだ人が全員抜けた） |
| `missed` | 期限までに応答がなかった |

同じ人を同じチャンネルで同時に呼べるのは 1 件だけ（`(channel_id, invitee_id) WHERE status = 'pending'` の部分一意インデックス）。

定期処理（`call_invites::sweep`。3 秒ごと。複数のレプリカが走っても `FOR UPDATE SKIP LOCKED` で二重に処理しない）が、期限を過ぎた `pending` を `missed` にして、同じ文で不在着信の通知を作る（通知を作ったものにだけ push も送る）。呼び出しと入室が同時に起きて、入室済みの人に `pending` が残ったときも、ここで `accepted` にする。空の部屋の `pending` の取り消しも、ここで拾う（通話を抜けたとき、`leave` や SSE の切断でも即時に行う）。

## 不在着信

`notification_events` に `source = 'channel'`、`notification_type = 'missed_call'` の行を作り、未読にする。

- `actor_id` は呼んだ人、`channel_id` は通話のチャンネル。**`message_id` は NULL**（メッセージがないため）。CHECK 制約は、`missed_call` のときだけ `message_id` を省略できる。`message_deleted` は `false`（Electric の通知 Shape から消えないように、`set_notification_message_deleted` が `message_id` なしの行を `false` にする）。
- 通知の ID は招待の ID から決まる値（`md5('missed_call:' || id)` の UUID 形式）なので、定期処理をやり直しても重複しない。
- 旧 `notifications` テーブル（ローリングデプロイ用の互換）には書かない。`message_id` が NULL の行は、`sync_notification_events` が旧テーブルへ写さない。
- 通知の API の `message_id` は `null` になりうる。既読化・一覧・コンテキスト取得は、メッセージなしで動く。
- 古いクライアント（`message_id` を必須とする TUI・デスクトップ版の旧版）は、この行を不正な行として読み飛ばす（`Store::invalid_rows`）。

## 届け先

| 届け先 | 方法 |
| --- | --- |
| Web のタブ | Electric の Shape `GET /api/shapes/call_invites`（呼ばれた人と呼んだ人の `pending` だけ。where はサーバーで固定）。ダイアログと呼び出し音を出す |
| Web Push | `notificationType: "call_invite"`。`TTL: 30`、`Urgency: high`。`tag` は `zoo-call-{招待の ID}` |
| デスクトップ版 | Rust 側が Shape を購読してトーストを出す（下の「デスクトップ版の動き」） |

- 招待が終わったら（応答・拒否・取り消し・不在）、同じ `tag` の `call_invite_end` を Web Push で送り、端末に出ている着信の通知を閉じさせる。
- 応答不可（DND）のユーザーには、着信の Web Push も、その取り消し（`call_invite_end`）も送らない。不在着信の通知（`notification_events` の行）は DND でも残る（Web Push の送信だけ、他の通知と同じく DND に従う）。
- 着信の Web Push は、購読を順に送るので、各送信の直前に、招待の残り時間（送り始めから 30 秒まで）を TTL にし、残りがなければ送らない。
- `call_invite_end` の TTL は 60 秒。Service Worker は、同じ `tag` の通知を閉じる。
- Shape の where: `(invitee_id = $me OR inviter_id = $me) AND status = 'pending'` に加え、いま見られるチャンネルに限る。クライアントの where は使わない。

## STUN と TURN

P2P の通話は、端末どうしが直接つながる必要があります。直接つながるかどうかは網によって決まるため、ICE サーバーを 2 種類使います。

- **STUN**：端末に「外から見た自分の IP とポート」を教えるだけで、音声は通しません。既定は Cloudflare の STUN（`stun:stun.cloudflare.com:3478`。無料）です。
- **TURN**：直接つながらないとき、音声を中継します。対称 NAT（キャリアの CGNAT など）や、UDP を止める網（会社や学校の Wi-Fi など）でも、TCP や TLS の 443 番でつながります。直接つながる人は、今までどおり直接つながります（WebRTC が自動で選びます）。

TURN には Cloudflare Realtime TURN を使います（k8s にグローバル IP がないため、coturn は立てません）。

| 環境変数 | 必須 | 内容 | 本番の置き場所（zoo2-infra） |
| --- | --- | --- | --- |
| `WEBRTC_ICE_SERVERS_JSON` | 任意 | ICE サーバーの一覧（JSON）。未設定なら Cloudflare の STUN だけ | backend の env |
| `CF_TURN_KEY_ID` | 任意 | Cloudflare の TURN キーの ID | Secret `zoo2-cf-turn` のキー `CF_TURN_KEY_ID` |
| `CF_TURN_API_TOKEN` | 任意 | TURN キーの API トークン | Secret `zoo2-cf-turn` のキー `CF_TURN_API_TOKEN` |

- `CF_TURN_KEY_ID` と `CF_TURN_API_TOKEN` が 2 つとも未設定（空文字を含む）なら、TURN は無効です。片方だけ設定されていると、起動時にエラーにします。Compose（`infra/compose.stack.yaml`）でも、同じ名前の変数を backend に渡します。

### 配る一覧

- **mesh の入室（`room_state` の `ice_servers`）**：`WEBRTC_ICE_SERVERS_JSON` の一覧をそのまま残し、TURN が有効で認証情報があれば、Cloudflare の STUN と TURN を後ろに足します。設定にすでにある URL は重ねません。TURN が無効なときや、認証情報がないときは、設定の一覧だけです。
- **`GET /api/channels/{id}/call`**：`WEBRTC_ICE_SERVERS_JSON` の一覧をそのまま返し、Cloudflare で発行した認証情報は足しません（入室していなくても読めるため）。設定の一覧に認証付きの TURN（SIP 用など）を入れていれば、その `username` と `credential` は、通話の状態を読める人なら入室前でも受け取れます。
- **SIP**：`WEBRTC_ICE_SERVERS_JSON` の一覧（既定の `SIP_MEDIA_MODE=relay` で要る、設定済みの TURN を含む）だけを使い、Cloudflare で発行した認証情報は足しません（docs/sip.md）。

### 認証情報の作り方

- backend は、Cloudflare の `generate-ice-servers` で期限 24 時間の認証情報を作り、プロセスのメモリーに置いて使い回します（入室のたびに Cloudflare を呼ばないため）。
- 残りが 12 時間未満のものは配りません。期限が切れると、使っている中継は切れるためです（Cloudflare の仕様）。作り直しは、起動時と入室時にだけ始まります（定時のタイマーはありません）。配れる 12 時間の半分（作ってから 6 時間）を過ぎたあとの入室では、手持ちを配りながら裏で作り直します。入室がない間は作り直さないので、配れる手持ち（残り 12 時間以上）がなくなったあとの最初の入室は、下の「時間がかかるとき」と同じく作り直しを待ちます（その間に backend が再起動して、起動時の作り直しが済んでいれば待ちません）。
- 作り直しは、別のタスクで同時に 1 つだけ進めます。同時に入室した人は、その結果を共有します。
- **時間がかかるとき**：配れる手持ちがないときは、入室の処理は作り直しの終わりを 1.5 秒まで待ちます。間に合わなければ、TURN なしで入室を続けます。作り直しは取り消されずに裏で続き、終われば次の入室から TURN を配ります。
- **失敗したとき**（Cloudflare がエラーを返す、応答が壊れているなど）：警告のログを出し、その後 30 秒は作り直しを試しません。配れる手持ち（残り 12 時間以上）があれば、それを配り続けます。なければ、設定の ICE 一覧だけで入室を続けます。
- 応答のうち、ブラウザが塞ぐポート 53 の URL と、`username` と `credential` がそろっていない TURN の URL は除きます。TURN が 1 つも残らなければ、失敗として扱います。
- 発行の結果は、メトリクス `zoo_call_turn_credentials_total{result="ok|error"}` に出ます（発行 1 回につき 1 回）。入室した人が発行を待ちきれず TURN なしで進んだ回数は、`zoo_call_turn_wait_timeouts_total` に出ます（1 回の発行を何人も待つので、別に数えます）。

### 費用

中継した分の転送量（Cloudflare から端末へ）に $0.05/GB かかります。月 1,000 GB までは無料です。STUN は無料です。認証情報は在室した人なら取り出せるので、Cloudflare の請求のアラートを設定しておきます。

## クライアントごとの範囲

- Web（React）: 着信ダイアログ・呼び出し音・招待の UI・Web Push の応答/拒否ボタン（下の「Web の動き」）。バックエンドの PR で、通知一覧の「不在着信」のカードと、Service Worker の `call_invite_end`（出ている通知を閉じる）を先に入れてある。
- デスクトップ版（Tauri）: トースト。Linux と Windows は応答/拒否のボタン付き（下の「デスクトップ版の動き」）。
- TUI: 通話の機能がないので、呼び出しも扱わない。`message_id` が NULL の行（不在着信）を読み飛ばさず扱えるよう、`client-types` の型だけ合わせた。
- Compose（Android）: DMとチャンネルのヘッダーから通話に参加する（カメラの送受信は下の「ビデオと画面共有」）。チャンネル通話中はメンバーの招待・取り消しができる。ログイン後にセッション全体で招待Shapeを1本購読し、Android Telecomに着信を通知する。応答後に既存のaccept APIと通話SSEへ参加する。DM発信中の呼び出し音はZooが再生し、招待の終了または接続・切断で停止する。再生は最長30秒。音声はWebRTC。SIP通話との同時通話は受け付けない。バックグラウンド待ち受けの条件は [Android版](android.md#sipdm通話とandroid-telecom) を参照。不在着信は従来どおりAndroidの通知一覧・未読数から除く。

## Web の動き

- **購読**: `callInvites`（`frontend/src/lib/electric/collections.ts`）が `/api/shapes/call_invites` を購読する（永続化しない）。`useCallInvites` が、自分が呼ばれている招待（`incoming`）と、自分が呼んでいる招待（`outgoing`）に分ける。サーバーが `missed` にするまでの数秒も、期限を過ぎた招待は一覧から外す。期限は、端末の時計がずれていても働くよう、行を初めて受け取った時刻 + 招待の長さ（`created_at` と `expires_at` の差）で決める。
- **着信**: `IncomingCallDialog`（`routes/_shell.tsx` の `CallProvider` の下）が、`incoming` の先頭を `IncomingCallCard` で出し、着信音（`call-sounds.ts` の `startRingtone`。高低 2 音を 2 回、大きめに、1.2 秒ごとに鳴らす。効果音の設定に従う。ページを操作する前は、ブラウザーの自動再生の制限で鳴らないことがある）を繰り返す。
- **発信側の呼び出し音**: 自分が呼んでいる招待（`outgoing`）が、いまの通話のチャンネルに 1 件でもある間、`CallBar` が `startRingback` で静かな 2 音を 0.9 秒鳴らして 2 秒あける。着信音とは別の音で、効果音の設定に従う。相手が応答・拒否するか、招待が期限切れで shape から消えると止まる。
  - 応答: `POST /api/call-invites/{id}/accept` のあとに `joinCall(channelId)`（`joinCall` は通話が終わるまで戻らないので待たない。待つと、通話中に届く次の着信を操作できない）。別の通話中なら、`joinCall` が先に抜ける。終わっていた招待（409・404）には入らず、「この着信はすでに終了しました」をトーストで出す。それ以外の失敗は、カードに「応答できませんでした」を出す。
  - 拒否: `POST /api/call-invites/{id}/decline`。
- **招待する側**（`CallBar`）: チャンネルの通話では「メンバーを招待」で、通話に入っておらず呼び出し中でもない、チャンネルのメンバー（bot と無効化したユーザーを除く）を選んで呼ぶ（`CallInvitePicker`。空き = 定員 - 在室 - 呼び出し中 まで）。DM では出さない。呼び出し中の相手は「〇〇さんを呼び出し中…」と出し、取り消せる。
- **Web Push**（`public/sw.js`）:
  - `call_invite` は `requireInteraction` つきで、「応答」「拒否」のボタンを付ける。
  - 「応答」: URL だけでは応答しない（リンクを開かせるだけで通話に入れてしまうため）。Service Worker が Cache（`zoo-call-accept`）に「応答を押した」印（招待の ID と時刻）を残し、画面（`IncomingCallDialog`）が、印を一度だけ読んで消せたときだけ、応答して通話に入る。印は 60 秒で無効。
    - 開いているタブがあれば、移動（再読み込み）せずに前へ出し、`postMessage`（`{ type: "zoo-call-invite", action: "accept", inviteId }`）で依頼する。複数のタブのうち、印を先に消せた 1 つだけが応答する。
    - タブがなければ `/channels/{id}?call_invite={招待の ID}` を開く。画面は、URL の `call_invite` を外してから、印があれば応答する。印がなければ（外部のリンクなどで開かれた場合）何もしない。
  - 「拒否」: Service Worker は API のトークンを持たないので、画面に頼む。開いているタブがあれば `postMessage`（`action: "decline"`）で依頼する。タブがなければ、「拒否を押した」印（Cache）を残してチャンネルを開き、画面が印を一度だけ読んで拒否する（URL だけでは拒否しない）。
  - `call_invite_end` は、同じ `tag` の通知を閉じる（通知がなければ、同じ `tag` で出してすぐ閉じる）。
- **応答不可（DND）**: 着信の Web Push は DND の人に送らないが、開いているタブの着信ダイアログと着信音は、DND の状態を見ずに出す（画面を見ている人に隠さない）。DND でも鳴らしたくない場合は、DND の状態をフロントエンドで読む変更が別に要る。
- **不在着信**: 通知一覧の `NotificationCard` に「〇〇さんからの不在着信」を出し、チャンネルへのリンクを付ける（`message_id` は NULL）。

## デスクトップ版の動き

Tauri 版（`desktop-tauri/`）は、ウィンドウが前面にないときだけ、OS のトーストで着信を知らせる。前面にあるときは、画面（Web）の着信ダイアログに任せる。

- **購読**: 通話の招待の Shape（`ShapeId::CallInvites`）だけは、どちらの画面（Leptos・React）でも、Rust 側が購読する（WebView 側の購読とは別。行は通常 0〜数行）。この購読だけが失敗しても（古い backend など）、画面にはエラーを出さない。
- **出す条件**: 自分あての `pending` で、通知の設定がオン、DND でなく（DND の間は出さず、あとから出すこともしない）、ウィンドウが前面にない（表示されていて、フォーカスがある）とき。Leptos の画面には着信のダイアログがないので、前面でも出し、前面に来ても閉じない。DND を初めて取れたときに、それまでに届いていた招待を判定し直す。同じ招待のトーストは 1 回だけ。初回の同期や `reset` で届いた行は、期限（`expires_at`）が過ぎていれば出さない。同期が済んだあとの差分で届いた行は、端末の時計がずれていても出す。
- **題名**: users の Shape を持たない React の画面では、呼んだ人の名前を、通話の参加者（`GET /api/channels/{id}/call`）から API で引く。引けなければ、ユーザー ID は出さず、「着信」の決まった文言にする。
- **閉じる**: Shape から招待が消えたら（応答・拒否・取り消し・不在）、出ているトーストを閉じる。ウィンドウが前面に来たときと、ログアウトでも閉じる。Shape から消えなかったときの保険として、受け取った時刻 + 招待の長さ + 3 秒でも閉じる。
- **Linux**: 「応答」「拒否」のボタン付きで、閉じるまで出し続ける（`Urgency::Critical`、`Timeout::Never`。GNOME は通常の通知を数秒で一覧にしまうため）。本文のクリックは、ウィンドウを前に出すだけで、応答はしない。
  - 「拒否」: Rust 側の API クライアントで `POST /api/call-invites/{id}/decline`。
  - 「応答」: Rust 側が「応答の印」（招待の ID と時刻。60 秒で無効。ログイン中の同じセッションで、自分あての呼び出し中の招待だけ。ウィンドウの前面化でトーストが先に閉じられていても残す）を残し、、ウィンドウを前に出して、`zoo://call-accept` を送る。このイベントは「印を取りに来て」の合図にすぎない。React（`DesktopBridge`）は、`zoo_take_call_accept` で印を一度だけ取れたときだけ、`IncomingCallDialog` に応答を頼む（API の accept と `joinCall`）。イベントの購読が有効になってから、残った印を取る（先に取ると、購読が有効になるまでの間に押された「応答」を取りこぼす）。Web Push の「応答」の印（Cache）と同じ考え方で、イベントや URL だけでは応答しない。`zoo://open` は招待を扱わない。
  - Leptos の画面には通話の UI がなく、マイクの許可もないので、「応答」のボタンは出さず、「拒否」だけにする。
- **Windows**: WinRT トースト（`ToastNotificationManager`、`scenario="reminder"`）で着信トーストを出し、招待が終わるかウィンドウが前面に来たら通知履歴から閉じる。`remote` では「応答」「拒否」のボタンを出し、`leptos` では「拒否」だけを出す（ウィンドウが前面にあっても閉じない）。「応答」「拒否」と本文クリックの動作は Linux と同じ。
- **mac**: トーストを出し、招待が終わったら閉じる。クリックは受け取れない（他の通知と同じ）ので、ボタンはなく、応答は画面（ダイアログ）で行う。
- **古い版との組み合わせ**: 古い Web と新しいアプリ: 合図は無視されるが、ウィンドウが前に出て、ダイアログで応答できる。新しい Web と古いアプリ: `zoo_take_call_accept` がなく、何もしない。`PROTOCOL_VERSION` は上げない。

## ビデオと画面共有

カメラと画面共有は、mesh（P2P、最大 6 人）の部屋だけで送る。SFU の部屋は音声だけ（[通話の SFU](calls-sfu.md#部屋の-mode)）。入室時のカメラはオフ。

### 範囲

| クライアント | 映像 |
| --- | --- |
| Web（React）・デスクトップ版（Tauri） | カメラと画面共有の送受信 |
| Android | カメラの送受信と、相手の画面共有の受信（下の「Android」）。画面共有の送信は未対応 |
| iOS | 未対応。`video=1` を付けないので、相手は映像の m-line を足さず、音声だけでつながる |
| TUI | 通話の機能がない |

### 対応の申告とネゴシエーション

- 実行時の検査（`probeMeshVideo`。`setCodecPreferences`・`setParameters`・VP8 の送受信に加え、`deflate-raw` で実際に圧縮・展開できること）が通ったクライアントだけが、`GET /call/stream?video=1` で申告する。`call_presence.video_capable` に入る。
- オファー側（session_id の小さい側）は、相手が `video_capable` のときだけ、音声に加えて camera・screen の 2 本の video transceiver（`sendrecv`、VP8＋rtx）を足す（`lib/call/rtc-video.ts`）。アンサー側は、オファーのシグナルに入った `mids`（`{camera, screen}`）で transceiver を対応付ける。
- オン・オフは `replaceTrack` だけで行い、再ネゴシエーションしない。ピアを作り直すとき（途中参加など）は、いまのカメラ・画面のトラックを付け直す。
- 映像対応の相手との offer・answer は、SDP を `deflate-raw`＋base64 で縮めて `{type, z, mids}` で送る（音声＋映像 2 本で、SDP 約 4.4 KB がシグナル約 1.5 KB）。シグナルの上限（6500 バイト）を超えるとき、または 400 が返ったときは、音声だけのオファーで作り直す。バックエンドはシグナルの中身を見ない。
- 映像の状態は `POST /call/state` の `is_video_on`・`is_screen_sharing`（省略したら今の値を保つ）で送る。表示は、相手の状態がオンで、映像のトラックが届いているときだけ。送信が失敗したら、次の heartbeat（10 秒）で 1 件だけ送り直す（送信中には積まない）。成功するか退出するまで続ける。
- 損失の率は、ストリームごとの最新の受信報告（`remote-inbound-rtp`）の `fractionLost`（その報告の区間の損失）を、前回から新しい報告が届いたストリームについて平均したもの（ポーリングの間に同じストリームの報告が 2 件届いても、読めるのは最新の 1 件）。新しい報告かどうかは、`reportsReceived`（暫定仕様）、なければ報告が届いた時刻（`timestamp`）が進んだかで見分け、同じ報告を 2 回読まない（`roundTripTimeMeasurements` は RTT を測れなかった報告を数えないので使わない）。ストリームの最初の報告は基準にするだけで、新しい報告が届いていなければ損失は読まず、段階の上げ下げの連続の数もそのまま保つ（良いとも数えない。報告の間隔がポーリングより長くても、続く損失で下げられるように）（手元の `packetsSent` と、報告が届いたときだけ進む `packetsLost` を比べると、1 区間の損失が 2 回のポーリングに分かれるため）。`fractionLost` を出さないブラウザーでは、損失は判定しない（手元の送信数と報告の損失数の差分は、遅れた報告で多く見積もるため）。RTT と帯域で判定する。
- RTT は受信報告の値を使い、受信報告がないときだけ候補ペアの値を使う（候補ペアは、STUN の応答の数 `responsesReceived` が進んだときだけ新しい測定と見る。数がなければ、値が前回から変わったときだけ新しい測定と見る。同じ値が続く間は、同じ測定を重ねて数えないよう、読まない）。前回のポーリングから新しく測られた RTT（`roundTripTimeMeasurements`、なければ `reportsReceived`、なければ `timestamp` が進んだ報告）だけを読む。止めた映像の送信（`active = false`）の報告は最後の値のまま残るので、古い値で悪化と判定し続けて、音声の保護や段階を戻せなくなることを防ぐ。新しい測定がなければ、RTT は判定しない。損失も読めない回（`fractionLost` を出さないブラウザー）でそうなったら、何も観測していないので、段階と音声の保護の連続の数を保つ（ただし帯域の不足など、悪いと判定した回は、良い判定の連続を切る。損失・RTT の新しい観測がなく帯域だけで悪いと判定した回は、とても悪い判定の連続は保つ。続く損失で保護に入れるように）（良いとは数えない。RTT の測定がポーリングより遅くても、続く悪化で下げられるように）。
- エンコーダーが帯域で制限されていると報告した（`qualityLimitationReason = "bandwidth"`、Chrome 系・Safari）ときは、それだけで悪いと判定する。
- それとは別に、帯域の推定（`availableOutgoingBitrate`、Chrome 系）が実際に送った量（`outbound-rtp` の `bytesSent` の区間の差）の 8 割を下回ったときも悪いと判定する。ただし、エンコーダーが制限を受けていない（`qualityLimitationReason = "none"`）ときは、推定だけでは悪いと判定しない。エンコードの上限とは比べない（動きの少ない画面共有は上限よりずっと少なく送り、推定もそれに合わせて低いままになるため）。
- アンサー側が映像付きのオファーを扱えないとき（圧縮した SDP を展開できない、アンサーが上限を超える、アンサーの送信が 400 になる）は、`{type: "video_declined"}` を返す。オファー側は、その相手とは以後、音声だけでオファーし直す。オファー側が圧縮したアンサーを展開できないときも、同じように音声だけでオファーし直す。
- 映像に対応しているかは、入室時に検査の結果を待って決め、その通話の申告（`video=1`）と送受信で同じ値を使う。
- 映像のオン・オフは、押した時点でどの通話（世代とセッション）への、どちらの操作かを決めてから、1 本のキューで処理する。退出したあとの操作は捨てる。停止はキューを待たずに送信トラックを止め、サーバーへの通知の応答も待たない。
- 通話中（カメラの起動中を含む）にカメラを切り替えたときは、起動と同じキューで処理し、選んだカメラが取れた時点で選択を確定する。取得を待つ間にカメラをオフにしたら（オフ・オンと続けて押したときも）、切り替え先の映像は送らず、選択だけを確定して、後のオンの処理に送信を任せる。接続中のピアが差し替えを拒んだら、新しいカメラを載せた送信側をすべて（差し替えの間に参加したピアも）元のカメラに戻し、選択も変えない。差し替えを待つ間に退出していたら、元のカメラは戻さずに止める。巻き戻しでは先に送るカメラを元に戻してから各ピアを戻すので、巻き戻しの間に参加したピアにも元のカメラが付く（付けている途中で送るカメラが変わったら、付け直す）。巻き戻しを待つ間に退出したら、元のカメラは退出の処理が止める。ほかのタブで選んだカメラも、同じ切り替えの処理を通す。取れなければ、今のカメラのまま知らせる。保存したカメラが見つからずに既定のカメラで始めたときは、そのことを知らせる。

### 画面共有

- `getDisplayMedia({ video: true, audio: false, selfBrowserSurface: "exclude" })`、`contentHint = "detail"`。選択の画面はクリックの処理の中で開く（キューを待つと、操作による許可が切れて開けない）。選んだ画面の採用はキューで行う。採用を待つ間（前の処理がキューにある間）に停止・退出・SFU への切り替えがあれば、キューを待たずにすぐ止める（まだ選択中なら、選ばれた時点で止める）。採用を待つ間にブラウザー側で共有を止めていたら、採用しない。ブラウザー側で共有を止めたら（`ended`）、状態もオフに戻す。
- `getDisplayMedia` がない環境では、ボタンを無効にして理由を出す。

### 通信状況に応じた調整（`lib/call/media-quality.ts`）

- mesh の通話中（映像を送っていなくても）、各ピアの `remote-inbound-rtp` を **区間の差分** で読み、損失率と RTT を求める。RTT は、接続後の最小値からの増加で見る（TURN や遠距離で常に悪いと判定しないため）。
- 段階は `high`・`medium`・`low`・`paused` の 4 つ。

  | 判定 | 条件 |
  | --- | --- |
  | 悪い | 損失 3% 以上、または RTT の増加 150 ms 以上 |
  | とても悪い | 損失 10% 以上、または RTT の増加 400 ms 以上 |
  | 良い | 損失 1.5% 未満、かつ RTT の増加 75 ms 未満 |

  - 悪い判定が 2 回続いたら 1 段下げる。「悪い」では `low` まで、「とても悪い」では `paused` まで下げる。
  - 良い判定が 5 回（約 10 秒）続いたら 1 段上げる。上げた直後（3 回以内）に下げたら、次に上げるまでの回数を倍にする（上限 40 回）。
- 段階ごとに、ピアごとの sender の `maxBitrate`・`maxFramerate`・`scaleResolutionDownBy`・`active` を `setParameters` で変える。

  | 段階 | カメラ | 画面共有 |
  | --- | --- | --- |
  | high | 等倍・15fps・400 kbps | 等倍・15fps・1.5 Mbps |
  | medium | 1/2・12fps・200 kbps | 1/1.5・5fps・800 kbps |
  | low | 1/4・8fps・100 kbps | 1/1.5・2fps・400 kbps |
  | paused | 送らない（`active = false`） | 1/2・1fps・200 kbps（止めない） |

- 相手が 3 人以上なら、どのピアも `medium` までにする（エンコードは相手の数だけ動くため）。CPU が原因の制限（`qualityLimitationReason = "cpu"`、Chrome 系）が出たら、30 秒の間、全ピアを `medium`（相手が 3 人以上なら `low`）までにする。
- `degradationPreference` は画面共有で `maintain-resolution`、カメラで `balanced`（Chrome 系だけで効く）。音声のビットレートは、下の「音声の保護」の間だけ変える。
- 自分の映像の段階を下げているときは、自分のタイルに出す。表示するのは、人数と CPU の上限、音声の保護を含めて、送信側に実際に設定できた段階（`setParameters` が拒まれたら、前に設定できた段階のまま）。カメラと画面で別々に記録し、それぞれのタイルにその種類の段階を出す（片方の設定だけが拒まれても、もう片方の表示を誤らない）。相手ごとに段階が違うときは、いちばん低い段階を出す（音声の保護が一部の相手だけなら、そのことを出す。下の「音声の保護」）。`medium`・`low` は原因（回線・人数・CPU）を断定せず、画質を下げていることだけを出す。`paused`（回線だけが原因）は、カメラでは回線が不安定な相手への送信を止めたこと（ほかの相手には送っていることがある）、画面共有ではごく低いコマ数で続けていることを出す。段階の変化は、テレメトリーに既存の `poor_quality`・`recovered` で送る（新しい状態を足すと、古いバックエンドがバッチごと拒むため）。

#### 音声の保護

回線が悪くても、少なくとも声は届くようにする。

- **優先度**: mesh の音声の送信側は、`priority`・`networkPriority` を `high` にする（`rtc-audio.ts` の `applyAudioEncoding`。`addTrack` の直後と、つながったとき）。送信側の設定は相手ごとに直列にかけ（同じ sender の `setParameters` が重なると、ブラウザーが後の呼び出しを拒否するため）、失敗したら次のポーリングでかけ直す。映像は既定の `low` のまま。Chrome 系では、同じ接続の帯域の割り当てで音声の重みが大きくなり、`networkPriority` は対応する環境で DSCP の印に使われる（実回線での効果は未計測）。Firefox は `priority` を持たず、無視される。SFU は、Cloudflare では `addTransceiver` の `sendEncodings` で同じく `high` にする。LiveKit は SDK が音声を既定で `high` にする。
- **映像を止める**: 同じ読み取りで「とても悪い」（損失 10% 以上、または RTT の増加 400 ms 以上）が 3 回続いたら（約 6 秒）、その相手へのカメラと画面共有を止め（段階 `audio`、`active = false`）、音声だけを送る。段階を下げる（2 回）より 1 回多く待ち、短い悪化では映像を下げるだけにする。「悪い」（帯域の制限を含む）では止めない。新しい受信報告が届かないポーリングは、連続の数を保つ（段階と同じ）。
  - 相手ごとに判定する。回線の良い相手には映像を送り続ける。送っているトラックは止めない（下のとおり、自分のタイルの表示だけを変える）。
  - 戻す: 「良い」が 5 回続いたら（約 10 秒）映像を戻す。「普通」では戻さない。保護の間は、映像を止めたので回線が良く見えるだけなので、段階は `paused` から上げない。戻すと `paused` から段階を上げ直す。戻してから 15 回（約 30 秒）以内にまた保護したら、次に戻すまでの回数を倍にする（上限 40 回）。良い判定が 40 回続いたら元の回数に戻す。
  - 保護の間は、Opus の上限を `setParameters` の `maxBitrate` で 16,384 bps にする（Android の「音声ビットレート」と同じ値）。声は保つが、損失が多いと Opus は FEC のために帯域を狭めることがあり、音質は下がりうる（実回線での音質は未計測）。戻したら上限を外し、ブラウザーの既定（Chrome 系で約 32 kbps）にする。SDP は書き換えない。
  - カメラと画面のそれぞれのタイルは、その映像をどの相手にも送っていないとき、手元のプレビューの代わりに、ぼかしたアバターの背景の上にアバターを出す（相手に届いていない映像を映さない）。理由（「回線が不安定なため、音声を優先して映像を止めています」）は、アバターへのホバーかキーボードのフォーカスで、ツールチップで出す。切り替わったことは、タイルに常に置いたライブリージョン（`role="status"`）の文言を変えて、スクリーンリーダーにも知らせる（現れたときの内容を読み上げないソフトがあるため）。一部の相手だけ止めていて、ほかの相手にはその種類の映像が届いているとき（`paused` のカメラは届いていない）は、プレビューはそのまま出し、「回線が不安定な相手には、音声を優先して映像を止めています」をタイルに出す。音声だけの通話では、映像がないので出さない。テレメトリーは従来どおり、自分が映像を送っている間の、映像の相手の段階の変化だけを既存の `poor_quality`・`recovered` で送る（音声だけの通話では送らない）。
- **Opus の既定**: in-band FEC（`useinbandfec=1`）は、どのブラウザーも既定でオファー・アンサーに入れるので、手を加えない（Chromium で確かめるブラウザーテストがある: `rtc-audio.browser.test.ts`。Chromium は `minptime=10;useinbandfec=1`。Firefox・Safari も既定で `useinbandfec=1` を出す）。`usedtx`・`maxaveragebitrate` は既定では入らない。
  - DTX は、mesh では有効にしない。API がなく SDP の書き換えが要り（mesh のシグナルの上限にも関わる）、無音の間の帯域を減らすだけで、損失への強さは上がらないため。SFU では、Cloudflare は SDP で、LiveKit は SDK で有効にしている（[通話の SFU](calls-sfu.md)）。
  - RED（音声の冗長送信）も mesh では使わない。損失には強くなるが音声の帯域がほぼ倍になり、混雑による損失では逆効果になるため。LiveKit では SDK の既定で使う。
- **共有している部分**: `rtc-audio.ts` のうち、SIP 電話（`lib/sip/driver.ts`）と Android のエンジン（`android-phone/engine.ts`）が使うのはマイクの取得（`acquireCallMicrophone`）だけで、変えていない。`applyAudioEncoding` は Web の mesh だけが使う。Android の mesh（`audio-media.ts`）は、従来どおり自分の判定で上限をかけ、上限の値だけを共通にした。

#### ポーリング

- **必要な理由**: 送信側の統計は、ブラウザーが通知してくれないので、読みに行くしかない。音声だけの通話でも、音声の保護（Opus の上限）を判定するために読む。
- **頻度**: 2 秒ごと。前の取得が終わる前には、次を始めない。
- **動く条件**: mesh の部屋で、通話がつながっていて、接続済みのピアがある間（映像を送っていなくても）。
- **止まる条件**: SFU に切り替わったとき、退出・切断したとき。タブが非表示でも送信は続くので、非表示では止めない。
- 読むのは手元の `getStats` だけで、サーバーへのリクエストは増えない。ピアは mesh の上限（6 人）までなので、1 回あたり最大 5 本。

### SFU との関係

- 誰かが映像を送っている間は、SFU に切り替えない。6 人まで mesh のまま入れる。7 人目は満員になる。映像が止まったあとの入室で、条件を満たせば SFU に切り替わる。
- 切り替えと同じトランザクションで、その部屋の `is_video_on`・`is_screen_sharing` を false にする。`update_state` は部屋の行を `FOR SHARE` で読み、SFU の部屋では false に丸める。SFU が無効な設定では、入室と同じく、部屋の行に以前の `mode = 'sfu'` が残っていても mesh と見て丸めない。
- クライアントは `mode_changed` で `sfu` を受けたら、自分の映像を止める。SFU の部屋では、ボタンを無効にして理由を出す。

### 転送量と TURN

- 映像は、ピアごとにエンコードして送る。6 人の部屋で全員がカメラ（high）を送ると、1 人の上りは最大 5 × 400 kbps = 2 Mbps。画面共有は 1 本 1.5 Mbps。
- TURN を中継した場合は、上の「費用」のとおり転送量に課金される。カメラ 400 kbps を 1 時間中継すると、片方向で約 180 MB。

### カメラの取得

- `acquireCamera`（`frontend/src/lib/call/rtc-video.ts`）は、`CAMERA_CONSTRAINTS` を詳しい順に試す（640×360・15fps（上限 30fps）→ 解像度だけ → 制約なし）。WebKit（Safari・macOS のデスクトップ版）は、カメラによって制約を `OverconstrainedError`（"Invalid constraint"）で拒み、許可を尋ねる前に失敗するため。緩めて試すのは `OverconstrainedError` のときだけで、許可の拒否などはそのまま知らせる。送信のフレームレートとビットレートは、送信側の設定（`maxFramerate`・`maxBitrate`）で抑える。
- 選んだカメラ（`deviceId`）は、緩めた制約でも指定し続ける。保存したカメラがなければ、既定のカメラで開いて知らせる。

### Android

Android の通話エンジン（`frontend/src/android-phone/`、WebView で動く）は、Web と同じ `rtc-video.ts`・`media-quality.ts` を使い、Web と同じシグナルで映像を送受信する。Web・デスクトップ版と混ざった部屋でも、カメラは双方向に、画面共有は Web・デスクトップ版から Android へ届く。

- **申告**: WebView が Chromium 103 以上（`deflate-raw` の `CompressionStream` がある）なら、`GET /call/stream?video=1` で申告し、`rtc.start` にも `video: true` を渡す（`callVideoSupported`。申告と送受信で同じ値）。エンジンは `probeMeshVideo` でも検査し、通らなければ映像の transceiver を採らずに答える（Web の映像のない側と同じ）。検査の結果は `video_available` で Kotlin に返し、カメラのボタンを出すかを決める。
- **ネゴシエーション**: `AudioCallMedia`（`lib/call/audio-media.ts`）が、Web の `call-context.tsx` と同じ形で扱う。オファー側は相手が `video_capable` のときだけ camera・screen の transceiver を足し、圧縮した SDP を `{type, z, mids}` で送る。アンサー側は `mids` で対応付け、圧縮したアンサーを返す。上限を超えるとき・展開できないときは `video_declined` を返す・受けて、音声だけでつなぎ直す。相手が作り直したオファー（音声だけなど）を受けたら、古い接続は閉じて作り直す。映像の受信トラックで、音声の再生先を上書きしない。
- **送信できない場合**: サーバーが 400 を返したときに音声だけで作り直す処理は、Android にはない（シグナルの送信は Kotlin が行い、結果をエンジンに返さないため）。大きさは送る前に上限（6500 バイト）と比べるので、通常は起きない。
- **カメラ**: 通話画面のカメラのボタンで、`CAMERA` の権限を求めてから、エンジンの `video.camera`（`{on, facing}`）を送る。エンジンは WebView の `getUserMedia`（`facingMode`、640×360・15fps）で取り、`replaceTrack` だけで送信を切り替える。WebView にカメラを渡すのは、利用者がカメラを操作している DM・チャンネルの通話の間だけ（`PhoneWebView` の `mayCaptureVideo`）。切り替え（前面・背面）は、多くの端末が 2 台を同時に開けないので、前のカメラを止めてから開く（一瞬映像が途切れる）。成功したあとで `POST /call/state` の `is_video_on` を送る。送信に失敗したら、10 秒ごとに最新の値だけを送り直す。
- **止まる条件**: カメラをオフにした、SFU に切り替わった（エンジンが止めて `camera_ended` を返す）、カメラのトラックが終わった（権限の取り消しなど）、退出した。アプリがバックグラウンドに移ると、Android はカメラを止める（フォアグラウンドサービスの種類に `camera` を足していないため）。トラックが終わるので、状態もオフに戻る。
- **表示**: 映像タイルは、エンジンの WebView の中で描く（`android-phone/video.ts`。相手の状態がオンで、映像のトラックがあるときだけ。画面共有を先に、自分のカメラを最後に並べる）。Kotlin は映像があるあいだ、その WebView を通話画面に埋め込む（`CallVideoSurface`）。低い画面・大きい文字でも終了ボタンが画面に残るよう、終了ボタンはスクロールの外の下端に置き、ほかの操作は画面の高さの半分までにして、超えたら操作だけをスクロールする。WebView は音声も動かしているので、画面を離れても閉じない。小窓（PiP）には映像を出さない。文言は WebView に翻訳がないので、`rtc.start` の `video_labels` で渡す。
- **画質の調整**: Web と同じ段階と表（上の「通信状況に応じた調整」）。音声の保護の段階 `audio` も同じ `LinkQuality` で決め、その相手へのカメラを止める。カメラを送っている間だけ 2 秒ごとに `getStats` を読み、カメラを止める・SFU に移る・退出すると止まる。段階を下げているときは、自分のタイルに出す（音声の保護は「音声を優先して映像を止めています」）。つながっている映像の相手の全員へのカメラを止めている（`paused`・`audio`）ときは、自分のタイルにプレビューを映さず、名前と理由だけを出す（Web はアバターを出す。WebView にはアバターの画像がないため）。送信の設定を拒まれた相手には、段階が変わらなくても次のポーリングでかけ直す。音声のビットレートの上限は、これまでどおり `audio-media.ts` の自分の判定でかける（下の「Android の音声ビットレート」）。
- **画面共有の送信**: Android の WebView には `getDisplayMedia` がなく、`MediaProjection` の映像を WebView の WebRTC に渡す方法もないので、送れない（ボタンを出さない）。対応の方法は [#938](https://github.com/Zli-UoA/zoo2/issues/938) に残す。

### デスクトップ版

- リモートの UI（React）には、`PermissionKind::DisplayCapture` も許可する（`desktop-tauri/src-tauri/src/window.rs`）。wry がこの種類を出すのは WebKitGTK（Linux）だけ。
- macOS（WKWebView）と Windows（WebView2）は、WebView 自身の許可の経路で動く。`getDisplayMedia` がなければ、画面共有のボタンを無効にする（`supportsScreenShare`）。macOS では、OS の「画面収録」の許可も要る。

## マイクの音声処理

通話（DM・チャンネル・SIP）のマイクには、送る前に次の処理をかける。利用者が Web の設定の通話タブと通話バーの「オーディオデバイス」、Android の設定（通話 → 音声処理）と通話中の右上のメニューから切り替える。

| 項目 | 既定 | 内容 |
| --- | --- | --- |
| AI ノイズ除去 | 軽量（RNNoise） | オフ・軽量・高品質から選ぶ。軽量は `@sapphi-red/web-noise-suppressor` の RNNoise、高品質は DeepFilterNet3（下の「高品質（DeepFilterNet3）」）を AudioWorklet でかける。キーボード・空調などの雑音を消す。人の声は通すので、周りの人の話し声は消えない |
| ノイズ抑制（標準） | オフ | `getUserMedia` の `noiseSuppression`。AI ノイズ除去と重ねると声が劣化しやすいので、既定はオフ |
| エコー除去 | オン | `getUserMedia` の `echoCancellation` |
| 自動音量調整 | オン | `getUserMedia` の `autoGainControl` |

- **取得の流れ**: `acquireCallMicrophone`（`frontend/src/lib/call/rtc-audio.ts`）が、標準の 3 つを `getUserMedia` の制約にし、AI ノイズ除去がオンなら `denoise/pipeline.ts` でマイクのトラック → `AudioContext`（48kHz）→ `RnnoiseWorkletNode` → `MediaStreamAudioDestinationNode` のトラックを返す。mesh・LiveKit・Cloudflare・SIP・Android の通話エンジンは、この戻り値を送るので、経路ごとの処理はない。
- **使えないとき**: AudioWorklet がない、`AudioContext` が動かない（自動再生の制限など）、48kHz で作れない、マイクとサンプルレートが合わない、worklet や wasm を読めない・5 秒以内に読み終わらないときは、処理なしのマイクを送って通話を続け、「この環境では AI ノイズ除去を使えない」と表示する。
- **後片付け**: 返したトラックの `stop()` で、元のマイクと `AudioContext` も止める。複製（`clone()`）はこの後片付けを引き継がないので、SFU に送る複製は元のトラックより先に止める（各経路はそうしている。元を先に止めても、複製が無音になるだけで、マイクは解放される）。
- **通話中の変更**: Web の DM・チャンネル通話は、マイクを選び直したときと同じ経路（`switchMicrophone`）で、同じマイクを新しい設定で取り直して差し替える。Web の SIP は `lib/sip/driver.ts` が設定の変更を購読し、取り直して `AudioCallMedia.replaceMicrophone` で差し替える。Android は `PhoneController.updateAudioProcessing` が通話エンジンへ `audio.processing` を送り（応答前・接続待ちも送る）、エンジンが取り直して mesh と SFU の送信を差し替える。差し替えの間、一瞬音が途切れることがある。
- **接続待ちの変更**: マイクの許可待ちなど、取得中に設定が変わることがある。どの経路も取得に使った設定を覚え、取得の完了後に最新の設定と照合して、違えば取り直す。
- **差し替えの失敗**: 送信側が新しいトラックを拒んだら、差し替え済みの送信を古いトラックへ戻し、新しく取得したマイクを止めて、古いマイクのまま通話を続ける（古いマイクは差し替えがすべて成功してから止める）。Web は「マイクを切り替えられませんでした」と出す。Android はエンジンが失敗を返し、設定と通話中のシートに失敗と「もう一度反映する」を出す。マイクの取得中に受けた変更は `audio.processing` が先に成功を返すので、取得後の取り直しに失敗したら、エンジンが `audio_processing_failed` で知らせて同じ表示にする。`audio.processing` の応答が Kotlin の待ち時間（15 秒）を過ぎたときは、エンジンでは取り直しが続いていて結果が分からないので、「変更前の設定で通話しています」ではなく「反映できたか確認できませんでした」と出す（「もう一度反映する」は出す）。後から反映できたら、エンジンが `denoise_status` に今のマイクを取得したときの設定を載せて送り、Kotlin はそれが今の設定と同じなら失敗の表示を消す。差し替え中のミュートは、まだ送っている古いマイクにも反映する。取り消すときは、戻し終えるのを待つ前に送信中のマイクを古い方へ戻す（そのあいだに参加したピアにも古いマイクを送る）。戻し終えるまでは、ミュートを新しいマイクにも反映する。
- **状態の表示**: AI ノイズ除去が効いているか（使えない環境の案内）は、取得したストリームごとに記録し、通話がそのマイクを使うと決めたとき（開始・差し替えの成功）に表示へ反映する。破棄・取り消した取得は表示を変えない。RNNoise の wasm は `WebAssembly.validate` で確かめてから使う。
- **通信状況のマイク名**: 処理後のトラックは Web Audio の出力で名前がないので、元のマイクの名前（`microphoneLabel`）を出す。
- **配信**: Web の worklet と wasm は `assets/` に出すが、PWA の事前取得の一覧（`pwa-assets.json`）からは外す（通話を使わない人に配らない）。使ったときに取得し、Service Worker がキャッシュする。
- **保存先**: Web は `localStorage` の `zoo-call-audio-processing`（端末ごと）。Android は `SharedPreferences` の `call-audio-processing`。Android の通話エンジン（WebView）は保存先を持たないので、Kotlin が `rtc.start` の `audio_processing` と `audio.processing` で毎回渡す。
- **Android の WebView**: worklet と wasm は `engine.js` とは別のファイルとして APK の `assets/phone/denoise/` に入れ、`PhoneWebView` が固定のパス（`/__zoo_phone__/denoise/…`）だけを返す。CSP は `script-src 'self' 'wasm-unsafe-eval'; connect-src 'self'`。`'self'` は外に出ない偽のオリジン（`zoo-phone.invalid`）で、許可していないパスは 403 にする。
- **負荷と遅延**: RNNoise は 10ms ごとの軽いモデルで、PC ではコア 1 つの数 % 程度。音声の遅れは 10〜20ms ほど増える。
- **iOS**: ネイティブの libwebrtc で `AVAudioSession` の `.voiceChat`（端末の通話用の音声処理）を使っており、この切替はまだない。
- **TUI**: 通話の機能がないので対象外。

### 高品質（DeepFilterNet3）

軽量より声が自然に残るが、モデルが大きく、端末の負荷も大きい。アプリには含めず、選んだ人だけが取得する。

- **配信物**: `crates/zoo-deepfilter-wasm/build.sh` が、上流（Rikorose/DeepFilterNet の libDF）の決まった版から必要なファイルだけを取り（`upstream.sha256` で照合）、推論部分（tract）を wasm にする。上流の wasm バインディングは毎フレーム JS の配列を作るので使わず、出力先に書き込む小さなバインディングを自前で持つ。出力は `manifest.json`（版と各ファイルの大きさ・SHA-256）と `<版>/` の下の worklet・wasm（約 12.7MB、配信時の圧縮で約 2.5MB）・モデル（`model.bin`、約 8MB。中身は上流の `DeepFilterNet3_onnx.tar.gz`。拡張子を `.gz` にすると配信側が展開して渡しハッシュが合わなくなる）・ライセンス。版は中身のハッシュで決まる。
- **配信**: `infra/Dockerfile-frontend-deploy` の `deepfilter-wasm` の段で作り、nginx の `/denoise/dfn/` に置く。`<版>/` の下は長くキャッシュさせ、`manifest.json` は毎回確かめさせる。無いファイルは 404（SPA の index.html を返さない）。手元で試すときは `make deepfilter-wasm` で `frontend/public/denoise/dfn/`（Git の管理外）に作る。作っていない環境では読み込めないので、軽量で代わりをする。
- **Web の取得**: `denoise/deepfilter.ts` が `manifest.json` を読み、wasm とモデルを取得して大きさと SHA-256 を照合し、Cache API（`zoo-denoise-deepfilter`）に置く。取得はページで共有し、20 秒データが届かなければ（manifest を含め、応答と本文が届くたびに数え直す）中断して、次に高品質を選んだときに取り直す。worklet を読めなかったとき（配信元が新しい版に入れ替わって古い版の URL が無いなど）も、取得済みの配信物を忘れて、次は manifest から取り直す。次からは取り直さず、古い版は消す。wasm は主スレッドでコンパイルして worklet に渡す。PWA の事前取得には入れない。
- **取得中・使えないとき**: 高品質は、送話用とは別の `AudioContext` で作って処理し、その出力を送話用の `AudioContext` に取り込む。モデルの初期化（約 0.5 秒、遅い端末ではそれ以上）は worklet の音声スレッドを止めるので、送話用の `AudioContext` で作ると、そこで動く軽量も止まって音が途切れるため。取得から worklet の初期化（ready）までが 5 秒以内に終わらなければ、軽量で始めて「準備しています」と出し、高品質ができしだい送話用の `AudioContext` の中でつなぎ替える（送っているトラックは変えないので、`replaceTrack` は起きない。worklet の読み込みにも 10 秒の上限がある）。取得や初期化に失敗したら軽量のまま「読み込めませんでした」と出す。軽量も作れなければ処理なしで送る（高品質がまだ準備中なら、処理なしで送り始めて「使えません」と出し、高品質ができしだい同じトラックのままつなぎ替える）。manifest の配信物は合計 64MiB までとし、超えるものは取得しない（Android と同じ上限）。Android では、取得済みでも初期化が 5 秒を超えると「準備しています」を出す。通話中に高品質が止まり、軽量も作れないときも、マイクをそのまま送って「使えません」と出す。
- **重すぎるとき**: worklet は 480 サンプル（10ms）ずつ処理し、1 秒ごとに処理にかかった時間の割合を測る。70% を超える秒が 3 秒続いたら主スレッドに知らせ、軽量につなぎ替えて「軽量に切り替えました」と出す。そのページの間は高品質を試さない。軽量も作れなければ、高品質を止めて処理なしで送る（worklet は過負荷を一度しか知らせないので、高品質のままだと音切れが続く）。
- **負荷と遅延**: 手元の PC（Ryzen 7 6850H）の Chromium で、1 フレーム（10ms）の処理は平均約 1.5ms（コア 1 つの約 15%）、初期化は約 0.5 秒。遅延は 1 フレーム分のバッファ、DeepFilterNet の先読み、`AudioContext` 間の受け渡しで、軽量より 20〜50ms ほど多い。
- **Android**: APK には含めない。高品質を選ぶと、Kotlin（`DeepFilterDownload`）が同じサーバーの `/denoise/dfn/` から取得し、大きさと SHA-256 を照合してアプリの領域に置く（manifest は 64KiB まで読み、超えたら失敗にする。取得中は進み具合を、失敗したら「もう一度ダウンロードする」を出す。軽量も使えない端末でも、再試行は出す。そのときは「終わるまでは軽量で除去します」とは言わず、進み具合だけを出す）。WebView は外へ出ないまま、`PhoneWebView` が `/__zoo_phone__/denoise/dfn/…` で置いたものだけを返す。置き終えるまでは、Kotlin がエンジンに軽量を渡し、置き終えたら通話中でも `audio.processing` を送り直して高品質にする。置き場所は接続先（API の origin）ごとに分け、接続先を切り替えても、前の接続先が配ったものは使わない。取得済みの版は、同じ接続先からの取り直しに失敗しても使い続ける。軽量への自動の切り替えも、エンジンが `denoise_status` で知らせる。
- **ライセンス**: DeepFilterNet は MIT と Apache-2.0 のデュアルライセンス。ライセンス文は配信物の `<版>/` に置く。

## Android の音声ビットレート

Android の DM メッシュ通話は、WebRTC の既定ビットレートで送信を始めます。3秒ごとに相手の受信統計を確認し、パケット損失が5%以上または往復遅延が450ms以上なら、音声の送信を 16,384 bps に抑えます。損失2%以下かつ往復遅延250ms未満の新しい観測が3回続くと WebRTC の既定値に戻します。

## SIP電話との関係

個人用・サークル共有のPBX内線で発着信する機能は [SIP電話](sip.md) を参照してください。チャンネルのP2P通話とは別の接続で、チャンネル通話を始めるとSIP接続を終了します。SIP電話を既存チャンネル通話へ参加させる音声ブリッジは含みません。
