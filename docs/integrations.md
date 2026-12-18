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

状態 API は管理者の認可後、ActivityPub の配送・画像処理と Slack の ZIP・差分同期を統合ごとに1文で照会します。予定時刻に達した先頭から各キュー最大101件を数え、統合ごとの合計が100件を超える場合は「100件超」を返します。Slack ではリースの取得状況や差分同期を前倒しする通知を件数に反映しません。

各キューでヒープ・索引・TOAST を含む現在の物理サイズを調べ、統合が持つ両方のキューがそれぞれ4 MiB以下の場合だけ件数を読みます。判定時点で統合当たり最大8 MiBの対象を許容し、範囲走査の返却と集計入力は各キューで最大101行です。完了直後の索引には可視性の確認を要する項目も残るため、物理予算にはその索引も含めます。予算を超えた場合は照会の各集計を実行せず、`queue: null` を返します。大きくなったキューの件数表示には、所有側の投影を利用できるようにする後続の設計が必要です。

| キュー | 使用する既存索引 |
| --- | --- |
| ActivityPub 配送 | `idx_apub_delivery_pending` |
| ActivityPub 画像メタデータ | `apub_media_blurhash_queue_available` |
| Slack ZIP 処理 | `idx_slack_import_jobs_runnable` |
| Slack 差分同期 | `slack_channel_syncs_due_order` |

認可後のキュー照会は統合ごとに並行して実行します。接続取得・トランザクション開始は150 ms、開始後のアプリ側待機は300 ms、PostgreSQL の集計文は100 msで打ち切ります。最後の上限は排他ロック待ちや、採取中の更新による追加の実行時間にも適用します。片方の取得不能は `queue: null` とし、他方の値と HTTP 200 を維持します。認可したリクエスト当たりの追加照会は最大2文です。照会ごとにタイムアウトの設定とトランザクション終了を行います。

### 探索量の検証

CI Backend の core レッグは使い捨て DB で小規模の実行計画と、排他ロックを保持した場合の API 応答を検証します。手元では宣言スキーマを読み込んだ空のローカル DB `zoo_integration_queue_budget` を用意し、`INTEGRATION_QUEUE_TEST_DATABASE_URL` にその接続先を指定して `python3 backend/sql/test-integration-queue-budget.py` を実行します。`INTEGRATION_QUEUE_SCALE=1` で30万・100万件を使います。`INTEGRATION_QUEUE_PLAN_DIR` を指定すると custom / generic の初回と再実行の計画を保存します。隔離した生成用接続では fixture の外部キー検査を止めます。

PostgreSQL 16.15 の arm64 コンテナで、各キュー3,000件の履歴または将来分に期限到来を足しました。100件ちょうどと101件で API の上限フラグを確認しました。予算内の完了直後の空振りは返却0行、初回の Heap Fetches は各索引51、再実行では0でした。全表走査・ソートは0です。期限到来を各150件にした fixture から `LIMIT 101` を外すと、出力は101のまま各150行を走査し、計画検査が失敗しました。

30万件・100万件ずつ投入した後、配送・ZIP を完了扱いにし、画像を削除し、差分同期の時刻を先送りしました。どちらの規模でも書き込み直後に集計を飛ばし、4キューの走査・Heap Fetches は0、論理ブロックは各統合で初回29以下・再実行0でした。100万件の同じ DB で旧 SQL を実行すると、結果が0でも配送は100万回の Heap Fetches を行いました。これらの試験では VACUUM を挟んでいません。
