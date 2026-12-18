# 統合モジュール

ActivityPub と Slack はバックエンドに組み込む first-party 統合です。公開プロトコルの受け口は API が持ち、外部への配送や取り込みは同じ PostgreSQL の永続キューで処理します。配置と所有権は [Citadel](citadel.md) に従います。

## 統合を登録する

`backend/src/integrations/` に descriptor を置き、`REGISTRY` に追加します。descriptor の ID は API と Web 管理設定で識別子に使うため、登録後も固定します。表示名、モード変数、従来設定からのモード解決、起動時の設定検証、ルーター、組み込みワーカー、設定状態の判定を実装します。ドメインのデータには所有側の公開口を使います。

専用ワーカーを追加する場合は `integrations::worker::run` に最小構成で接続する初期化処理を渡します。監視用 TCP リスナーはループを開始する前に確保します。各ループを `Workers` に登録すると `/healthz` が終了済みのループを検出し、`/metrics` でプロセスの指標を取得できます。処理中のリースを手放せるループには停止通知と待機上限を設定します。リースの解放は各ドメインのワーカーが担当します。

## ワーカーの設定

| 統合 | モード変数 | 未設定時 | 設定と秘密情報 |
| --- | --- | --- | --- |
| ActivityPub | `ZOO_INTEGRATION_ACTIVITYPUB_MODE` | `ZOO_DELIVERY_MODE=dedicated` の場合は専用、その他は組み込み | `ACTIVITYPUB_BASE_URL` は公開オリジン。設定する場合は起動時に検証。API からの委譲には `FEDERATION_WORKER_SOCKET` を使う。 |
| Slack | `ZOO_INTEGRATION_SLACK_MODE` | `ZOO_DELIVERY_MODE=dedicated` または従来の `SLACK_IMPORT_WORKER` の無効値で専用、その他は組み込み | OAuth の `SLACK_CLIENT_ID`、`SLACK_OAUTH_REDIRECT_URL` と、Secret の `SLACK_CLIENT_SECRET`、`SLACK_TOKEN_ENCRYPTION_KEY` は一式で設定。Events には追加で Secret の `SLACK_SIGNING_SECRET` が必要。 |

いずれも `embedded`、`dedicated`、`off` のいずれかを明示できます。空文字は未設定と同じ扱いです。空でない指定は表の従来設定より優先され、値が不正なら起動エラーになります。API と専用ワーカーは、プロセス環境、作業ディレクトリの .env、親ディレクトリの .env の順に値を優先します。専用の実行ファイルはモード変数が未設定でも従来どおり起動し、指定する場合は `dedicated` が必要です。`ZOO_NOTIFY_MODE` と `APP_HTTP_DELIVERY_WORKER` はそれぞれ Push と App の配送に引き続き適用されます。

`off` は対象ワーカーを止めます。公開ルートと既存の投入処理は動作するので、配送・取り込みの待機が増える可能性があります。停止中は専用ワーカーのソケットを API に設定できません。連合の利用条件や Slack OAuth の有効化は、モードとは別に表の設定で決まります。

## 専用プロセスで動かす

事前に同じ版のバイナリと既存マイグレーションを用意し、[ActivityPub](activitypub.md) と [Slack の専用 DB ロール](slack-core.md) に沿って、専用側の DB 接続と資格情報を設定します。Slack は `SLACK_CORE_MODE=restricted` で専用ロール・関数権限を起動時に検証します。API には OAuth と受信署名の Secret を、Slack 専用側には処理に必要なトークン暗号鍵とストレージの設定を渡します。ActivityPub の専用側には連合用の DB 接続と `ACTIVITYPUB_BASE_URL` を渡します。各ソケットを使う場合は API とワーカーで同じパスを指定します。

まず専用側の起動設定と監視を確認し、専用側へ委譲する API を起動します。必要な本番・preview 設定は zoo2-infra の PR から反映します。SIGTERM を受けると Slack 取り込みは最大15秒、連合は最大45秒だけ完了またはリース解放を待ちます。終了猶予はこの上限より長く取ります。期限までに手放せなかったリースは失効後に再取得されます。

## 管理設定の表示

`GET /api/integrations/status` はワークスペース管理者に、各統合の ID、名前、プロトコルの有効状態、設定済みかどうか、API が使うワーカーモードを返します。Slack の設定済みは OAuth の準備を表します。ZIP 取り込みは OAuth 設定なしでも使えます。専用モードのときの実プロセスの生存確認には専用側の `/healthz` を使います。ユーザー単位の ActivityPub 状態は既存の `/api/activitypub/status` から取得します。

Web の管理者向け「統合の状態」は開いた時と可視に戻った時に一覧を1回取得し、取得した一覧からタブを組み立てます。画面を閉じた場合やアカウントが切り替わった場合は進行中の取得を中止します。状況はメモリ内に保持し、応答に資格情報や設定値は含めません。

Cargo feature による ActivityPub の除外については、Home のプロフィール・引用・返信などが連合の型や処理を呼び出しています。これらの契約を維持する実装と検証が必要なため、今回の登録では Cargo feature を追加しません。

## キュー滞留の探索上限

状態 API は管理者の認可後、ActivityPub の配送・画像処理と Slack の ZIP・差分同期をそれぞれ1文で取得します。各キューで時刻が到来した先頭から最大 K = 101 行を読み、2 キューの合計を100件で打ち切ります。101行以上は「100件超」です。時刻が到来しているリース中の項目も含めます。ワーカーが即時に取得できる件数には、宛先・チーム・リースなどの条件も関わります。

各キューの総行数を N とすると、索引で対象範囲を O(log N) で探索し、該当行を最大 K 行読みます。2 キューを合わせても候補・集計入力は 2K 行以下で、JOIN・ソート・再帰はありません。配送と ZIP の部分索引では完了履歴が対象外です。画像処理と差分同期は時刻範囲を索引で限定します。既存索引を使うため書き込み経路は変わりません。

| キュー | 探索する既存索引 |
| --- | --- |
| ActivityPub 配送 | `idx_apub_delivery_pending` |
| ActivityPub 画像メタデータ | `apub_media_blurhash_queue_available` |
| Slack ZIP 処理 | `idx_slack_import_jobs_runnable` |
| Slack 差分同期 | `slack_channel_syncs_due_order` |

DB 権限や接続の問題で取得に失敗した統合は `queue: null` を返すため、確認済みの `due: 0` と区別できます。統合単位でクエリを実行し、一方の失敗が他方の状態を隠さないようにします。公開済みの認可境界と既存の DB 権限を使います。
