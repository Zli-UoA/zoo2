# Infrastructure

PR ごとの k3s 検証環境は [Preview Environment の手順](../docs/preview-environments.md)を参照してください。旧ステージングの廃止は [#104](https://github.com/Zli-UoA/zoo2/issues/104) に分離し、以下の既存手順は維持します。

フロント・バックエンド・リバースプロキシのコンテナと、PostgreSQL、ElectricSQL、Atlas migrationを管理します。

## 構成

```text
infra/
├── compose.stack.yaml         # フロント・バックエンド・DB・Electric・プロキシの全体構成 (CI とローカルで使う)
├── compose.stack.local.yaml   # 既存のローカル起動コマンド用 override
├── Dockerfile-migrate-deploy # ステージング用 Atlas migration コンテナ
├── frontend-nginx.conf      # フロントの静的配信 (nginx) の設定
├── proxy/                   # Traefik のルーティングと検証
├── Makefile                 # DB操作とmigration操作
└── db/
    ├── compose.yml          # PostgreSQLとElectricSQL
    ├── atlas.hcl            # Atlas設定
    ├── schema.sql           # 期待するデータベーススキーマ
    └── migrations/          # バージョン管理されたmigration
```

| Service | URL / Port | 用途 |
| --- | --- | --- |
| PostgreSQL 16 | `localhost:5432` | アプリケーションDB |
| ElectricSQL 1.8.1 | `http://localhost:3000` | PostgreSQLの変更をShape APIで配信 |

どちらのポートもホストのloopback interfaceだけに公開されます。ElectricSQLはローカル開発用のinsecureモードで動作するため、この構成をそのまま本番環境では使用しないでください。

## 必要なもの

- Docker Engine
- Docker Compose v2
- Nix

リポジトリのルートで開発環境に入ります。

```bash
nix develop
```

## 環境変数

デフォルト値のままなら`.env`なしでも起動できます。設定を変更する場合は、リポジトリのルートに`.env`を作成します。

```bash
cp .env.example .env
```

主な設定値は次のとおりです。

| Variable | Default | Description |
| --- | --- | --- |
| `POSTGRES_USER` | `root` | PostgreSQLユーザー |
| `POSTGRES_PASSWORD` | `password` | PostgreSQLパスワード |
| `POSTGRES_DB` | `zoo` | データベース名 |
| `POSTGRES_PORT` | `5432` | ホスト側のPostgreSQLポート |
| `ELECTRIC_VERSION` | `1.8.1` | ElectricSQL Dockerイメージのバージョン |
| `ELECTRIC_PORT` | `3000` | ホスト側のElectricSQLポート |
| `DATABASE_URL` | PostgreSQLのローカルURL | アプリケーションとAtlasの接続先 |
| `ELECTRIC_URL` | `http://localhost:3000` | ElectricSQLのHTTP API |

## 起動

リポジトリのルートから実行します。

```bash
make db-up
```

PostgreSQLがhealthyになった後でElectricSQLが起動します。状態とログはDocker Composeで確認できます。Docker Composeを直接実行する場合は、先に`.env`を作成してください。

```bash
docker compose --env-file .env -f infra/db/compose.yml ps
docker compose --env-file .env -f infra/db/compose.yml logs -f
```

ElectricSQLのhealth endpointは次のコマンドで確認できます。

```bash
curl http://localhost:3000/v1/health
```

正常時のレスポンス：

```json
{"status":"active"}
```

## Migration

初回起動後、Atlasでmigrationを適用します。

```bash
make migrate
```

適用状況を確認するには次を実行します。

```bash
make migrate-status
```

migrationファイルの構成と`atlas.sum`の整合性を検証するには次を実行します。

```bash
make migrate-validate
```

`make migrate-validate`はチェックサム等の整合性のみを検証し、SQLの再生検証は行いません。SQLの再生と`infra/db/schema.sql`との一致はCI、ローカルでは`make migrate-diff`のdev DB再生で確認できます。

スキーマを変更するときは`infra/db/schema.sql`を編集し、名前を指定してmigrationを生成します。

```bash
make migrate-diff name=add_example
```

生成されたSQLを確認してから適用してください。

```bash
make migrate
```

## 停止と初期化

コンテナを停止・削除します。PostgreSQLのデータボリュームは保持されます。

```bash
make db-down
```

サービスを再起動します。

```bash
make db-restart
```

データベースを完全に初期化する場合は、コンテナとPostgreSQLボリュームを削除します。

```bash
make db-reset
```

`db-reset`はローカルの全データを削除し、復元できません。再作成後は`make db-up`と`make migrate`を実行してください。

## テスト (E2E)

E2E (`backend/tests/`) は PostgreSQL と ElectricSQL を起動し、migration を適用したうえで実行します (Docker と atlas が必要)。

```bash
make test-unit  # ユニットテスト (DB 不要)
make test-e2e   # E2E
make test       # 両方
```

CI (`.github/workflows/ci-backend.yaml`) では `unit-test` ジョブ (DB 不要) と `e2e` ジョブ (上記と同じ手順) に分けて実行します。

## ステージング

DBサービスは `extends` や `!reset` を使わず、`compose.stack.yaml` に展開して定義しています（ホスト側ポート公開なし）。`db/compose.yml` を変更したら、こちらも合わせて更新してください。

リポジトリルートで `--project-directory .` を指定してください。`POSTGRES_PASSWORD` は必須です。

Rust の本番起動には `OIDC_ISSUER` と `OIDC_AUDIENCE`（未設定なら `OIDC_CLIENT_ID`）も必要です。IdP に合わせて環境変数に設定してください。Kanidm では `OIDC_AUDIENCE` を client ID に、AuthZ では resource identifier（`VITE_OIDC_RESOURCE`）に一致させます。`OIDC_JWKS_URL` は任意で、未設定なら Discovery を使います。OIDC 設定を省略すると Rust は起動を拒否します。フロント単体とモックを使ったプロキシテストには不要です。

```bash
POSTGRES_PASSWORD=staging-test-password \
  docker compose --project-directory . -f infra/compose.stack.yaml \
  up -d --build --wait
```

公開入口は Traefik の `proxy` サービスで、コンテナ内の `8080` をホストの `127.0.0.1:18080` にマッピングします。ホスト側は `PROXY_PORT` で変更できます。フロント・Rust・DB・Electric のホストポートは公開しません。`PORT` は Rust のコンテナ内の待受ポートです（既定 `8000`）。既存の `compose.stack.local.yaml` を重ねた起動コマンドも、同じマッピングで引き続き利用できます。

起動時は `postgres` が healthy になったあと、`migrate` コンテナ（`arigaio/atlas`、単一インスタンス前提）が `infra/db/migrations` を自動適用（`atlas migrate apply`）して終了し、その完了を待ってから `electric`、`backend`、`dispatcher`、`slack-worker` が起動します（このコンテナには Docker ソケットを持たせないため、`dev` DB を使う `migrate diff` / `validate` はローカルまたは CI で実行します）。

`dispatcher` が App HTTP 配信と履歴削除、`slack-worker` が Slack の取り込みと差分同期を担当します。どちらも `backend` がビルドしたイメージで起動し、同じ PostgreSQL に直接接続します。個別に更新する場合も 3 サービスを同じ版にそろえてください。API だけを再起動しても停止した配送や取り込みは再開しません。

添付保存先の `S3_ENDPOINT`、`S3_BUCKET`、`S3_ACCESS_KEY_ID`、`S3_SECRET_ACCESS_KEY` は API と Slack ワーカーの両方で必要です。Slack のチーム制限とトークン暗号鍵も両者で共有します。OAuth クライアント設定と OIDC は API だけに渡します。Slack の設定と復旧手順は [Slack 取り込み](../docs/slack-import.md) と [専用ワーカーの復旧](../docs/slack-core.md#復旧) を参照してください。

- **初期状態の DB**: `atlas_schema_revisions` が無い空の DB に対しては、初回の `migrate` 起動で全マイグレーションが順番に適用されます。
- **Atlas を介さず手動作成された既存 DB（baseline）**: もし `atlas_schema_revisions` が無いまま手動でテーブルだけ作成されている場合は、そのままでは初回マイグレーションが既存テーブルと衝突して停止します。一度だけ `--baseline <適用済みバージョン>`（例: `20261015110156`）を付けて `atlas migrate apply` を実行するか、ステージングで不要なデータであればボリュームを初期化してから再起動してください。
- **失敗時の確認・復旧**: マイグレーションが失敗すると、後続の `electric` / `backend` / `dispatcher` / `slack-worker` は起動しません（fail-closed）。まず次のコマンドで Atlas の適用状態と PostgreSQL のエラーを確認します。`migrate` は `restart: "no"` なので、原因解消後はサービスを作り直して明示的に再実行します。

  ```bash
  docker compose --project-directory . -f infra/compose.stack.yaml \
    run --rm migrate migrate status --config file:///db/atlas.hcl --env local
  docker compose --project-directory . -f infra/compose.stack.yaml \
    logs --no-color migrate
  ```

  `20261204000002_channel_notes_expiry_index.sql` の `CREATE INDEX CONCURRENTLY` が失敗した場合、PostgreSQL が `idx_channel_notes_expired` を `indisvalid = false` の無効なインデックスとして残すことがあります。この migration は `-- atlas:txmode none` で文ごとに進むため、Atlas の再実行は失敗した `CREATE INDEX` から始まり、先行する `DROP INDEX` は実行されません。次のすべてを確認してから、対象インデックスだけを削除してください。

  1. `migrate status` とログで停止箇所が `20261204000002` の `CREATE INDEX CONCURRENTLY` であることを確認する。別の Atlas apply が動作中なら先に止まるのを待つ。
  2. 対象DBで次の照会を行い、`public.idx_channel_notes_expired` が存在し、`table_name` が `channel_notes` であることを確認する。ステージング Compose ではDBコンテナ内の `psql` を開きます。別スキーマ、別名、別テーブル、または対象 migration 以外の失敗なら削除しない。`indisvalid` は真偽どちらもあり得る (下記 3 を参照)。

     ```bash
     docker compose --project-directory . -f infra/compose.stack.yaml \
       exec postgres sh -c 'exec psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -v ON_ERROR_STOP=1'
     ```

     ```sql
     SELECT ns.nspname AS schema_name, idx.relname AS index_name,
            tbl.relname AS table_name, pi.indisvalid, pi.indisready
     FROM pg_index AS pi
     JOIN pg_class AS idx ON idx.oid = pi.indexrelid
     JOIN pg_namespace AS ns ON ns.oid = idx.relnamespace
     JOIN pg_class AS tbl ON tbl.oid = pi.indrelid
     WHERE ns.nspname = 'public'
       AND idx.relname = 'idx_channel_notes_expired';
     ```

  3. 行の `indisvalid` で分岐する。いずれの場合も、他の apply が動いていないことと、`atlas migrate status` で `20261204000002` が完全適用済みではないことを先に確認する。この migration は `-- atlas:txmode none` なので、`DROP INDEX` の後に `CREATE INDEX CONCURRENTLY` が失敗すると `atlas_schema_revisions` に部分適用の記録が残り、status は「未記録 (pending)」ではなく部分適用として表示される。status が次に実行する文として対象の `CREATE INDEX CONCURRENTLY` を示すことを、ログの停止箇所と合わせて確かめる。
     - `indisvalid = false` (INVALID): `CREATE INDEX CONCURRENTLY` が中断・キャンセルされた場合。無効なインデックスは再実行の妨げになるため削除する。
     - `indisvalid = true` (有効): `CREATE INDEX` 自体は完了したが、文ごとに進むこの migration で Atlas が記録の前に停止した場合 (コンテナの強制終了など)。この場合、再実行は同名インデックスの作成で失敗するため、有効でも同じく削除する。`atlas migrate status` が `20261204000002` を完全に適用済みと報告するなら、そのインデックスは完了した migration の成果物なので削除しない。

     `CONCURRENTLY` はトランザクション外で実行する必要があるため、削除も `DROP INDEX CONCURRENTLY` を使う。

     ```sql
     DROP INDEX CONCURRENTLY public.idx_channel_notes_expired;
     ```

  4. 再度照会して対象が存在しないことを確認し、migration コンテナを作り直して Atlas を再実行する。適用が完了したら通常の Compose 起動を行う。Atlas の再実行が失敗したまま後続サービスを起動しないように、2 つのコマンドは `&&` でつなぐ。

     ```bash
     docker compose --project-directory . -f infra/compose.stack.yaml \
       up --force-recreate --exit-code-from migrate migrate && \
     docker compose --project-directory . -f infra/compose.stack.yaml up -d --wait
     ```

  `20261204000008_slack_sync_claim_team_index.sql` の
  `CREATE INDEX CONCURRENTLY slack_channel_syncs_team_due_order` が失敗した場合も同じ流れで
  復旧します。この migration は `-- atlas:txmode none` のため、`CREATE` の完了後に Atlas が
  停止したときは有効 (`indisvalid = true`) なインデックスが残り、再実行は同名エラーで失敗します。
  中断・キャンセル時は `indisvalid = false` の INVALID インデックスが残ります。どちらも、
  停止箇所がこの `CREATE INDEX CONCURRENTLY` であることを `migrate status` とログで確認してから、
  次の照会で対象を確認します。

  ```sql
  SELECT ns.nspname AS schema_name, idx.relname AS index_name,
         tbl.relname AS table_name, pi.indisvalid, pi.indisready
  FROM pg_index AS pi
  JOIN pg_class AS idx ON idx.oid = pi.indexrelid
  JOIN pg_namespace AS ns ON ns.oid = idx.relnamespace
  JOIN pg_class AS tbl ON tbl.oid = pi.indrelid
  WHERE ns.nspname = 'public'
    AND idx.relname = 'slack_channel_syncs_team_due_order';
  ```

  `table_name = 'slack_channel_syncs'` の行があり、`atlas migrate status` で
  `20261204000008` が完全適用済みではなく、次に実行する文として対象の
  `CREATE INDEX CONCURRENTLY` が示される場合、`indisvalid` の真偽にかかわらず、
  他の apply が動いていない状態で次を実行してから Atlas を再実行します。
  この migration も `-- atlas:txmode none` なので、先行する文の後に失敗すると
  `atlas_schema_revisions` に部分適用の記録が残り、status は「未記録 (pending)」ではなく
  部分適用として表示されます。`20261204000008` を完全に適用済みと報告する場合は、
  そのインデックスは完了した migration の成果物なので削除しないでください。
  `DROP INDEX CONCURRENTLY` は名前で削除するため、有効なインデックスにも同じ手順が使えます。
  `IF NOT EXISTS` で再試行すると INVALID インデックスが残ったまま成功するため、使わないでください。

  ```sql
  DROP INDEX CONCURRENTLY public.slack_channel_syncs_team_due_order;
  ```

  `20261211100001_display_scope_apub_reaction_index.sql` の `CREATE INDEX CONCURRENTLY`
  （`apub_reaction_actor_post` と `apub_reaction_image_post`）が失敗した場合も同じ流れで復旧します。
  `migrate status` とログで停止した文を確認し、他の apply が動いていない状態で、停止した文のインデックスだけを
  `DROP INDEX CONCURRENTLY public.<名前>;` で削除してから Atlas を再実行します（先に完了した方は削除しません）。
  後続の関数の更新は `CREATE OR REPLACE` なので、どの文の後から再開しても通ります。
  `IF NOT EXISTS` は INVALID インデックスを残したまま成功するため使いません。

  `20261210000001_display_scope_user_messages_index.sql` の `CREATE INDEX CONCURRENTLY`
  （`messages_user_id_id` と `message_reactions_user_message`）が失敗した場合も同じ流れで復旧します。
  この migration は `-- atlas:txmode none` のため、再実行は失敗した `CREATE INDEX` から始まり、
  中断・キャンセル時は `indisvalid = false` の INVALID インデックス、`CREATE` 完了後の停止時は
  有効なインデックスが同名で残り、どちらも同名エラーで止まって後続の関数の更新に進みません。
  `migrate status` とログで、停止箇所がこの2文のどちらかであることを確認し、他の apply が動いていない状態で、
  停止した文のインデックスだけを次で削除してから Atlas を再実行します（先に完了した方は削除しません）。
  `IF NOT EXISTS` は INVALID インデックスを残したまま成功するため使わないでください。
  対象は上と同じ照会（`idx.relname` を対象の名前に変える）で確認します。

  ```sql
  DROP INDEX CONCURRENTLY public.messages_user_id_id;          -- 停止した文が1本目のとき
  DROP INDEX CONCURRENTLY public.message_reactions_user_message; -- 停止した文が2本目のとき
  ```

  `55P03` は `NOWAIT` のテーブルロックが取れなかった一時競合（`lock_not_available`）です。`20261204000003_e2ee_channel_notes.sql` はファイル単位のトランザクションなので失敗時にロックと migration 内の変更はロールバックされます。writer がトランザクションを終えたことを確認し、上記の Compose 再実行で再適用してください。自動再試行は設定していません。

### Slack ゲスト所属トリガーの適用順序

`20261204000001_guest_membership_no_key_update.sql` は、条件付き single ゲスト検査の
`users` ロックを `FOR NO KEY UPDATE` に弱めた `app_guest_membership_rules()` を適用します。
`FOR UPDATE` は `channel_user` 挿入が外部キー検証で取る `users` 行の KEY SHARE とも競合するため、
協調書き込み経路による同じユーザーへの所属挿入まで止め得ました。常時 `users` をロックする版は
`infra/db/deferred-migrations/20261204000010_guest_membership_lock_order.sql`
に置いています。旧バックエンドの `lock_members` は、single 以外のゲストでは `users` を先にロックせず
advisory lock を取る経路があるため、旧インスタンスが動いている間にこの関数を適用すると
「暗号化チャンネルへの所属追加」と「ユーザー無効化」が並行して PostgreSQL のデッドロック
(SQLSTATE 40P01) になり得ます。

段階デプロイ中は、旧版の平文 1 対 1 DM 復帰（`channels` を KEY SHARE でロックしてから所属挿入で `users` をロック）と、新版の暗号化（`lock_members` で先に `users` をロックしてから `channels` をロック）が同じゲスト行を取り合うと、PostgreSQL がどちらかを `40P01` で中止することがあります。特に `single` ゲストの平文 1 対 1 DM を並行して作成・復帰すると、このデッドロックが一時的に発生し得ます。データは壊れません。新バックエンドは 1 対 1 DM のトランザクションで `40P01` を検出すると、そのトランザクションを破棄して 1 回だけ再試行します。一方、旧バックエンドが処理した要求はロールアウトが完了するまで一時的に失敗することがあるため、クライアントの再試行に任せてください。切り替え作業中にこの中止が頻発する場合は、旧版の復帰が終わるまで暗号化の切り替えを一時停止してください。

通常の `migrate-deploy` / `compose.stack` は `infra/db/migrations` だけをコピー・適用するため、
この関数は適用されません。先に新バックエンド（`lock_membership_users` で users を先にロックする）へ
切り替え、旧インスタンスの終了を確認してから、deferred migration を適用してください。

適用には、canonical と共通の `atlas_schema_revisions` を使わず、deferred 専用の
リビジョン表に記録します。共有表に `20261204000010` が記録されると、将来の canonical
migration が同じ版番号を使ったときに適用済みと判定されたり checksum 不一致で止まったりする
ためです。

標準の `compose.stack` では `DATABASE_URL` は `migrate` サービスに設定され、
PostgreSQL のポートはホストに公開されません。また `migrate` イメージには
`infra/db/deferred-migrations` も含まれません。ステージング Compose では、旧インスタンスの
停止を確認した後、DB と同じネットワーク上の使い捨てコンテナで、ホストの deferred
ディレクトリを読み取り専用でマウントして適用します。リポジトリのルートで、既存の
ステージングと同じ Compose プロジェクト・環境変数を使って実行してください。

```bash
docker compose --project-directory . -f infra/compose.stack.yaml run --rm --no-deps \
    -v "$(pwd)/infra/db/deferred-migrations:/deferred-migrations:ro" \
    --entrypoint /bin/sh migrate -ec \
    'exec /usr/local/bin/atlas migrate apply --dir file:///deferred-migrations \
      --url "${DATABASE_URL:?DATABASE_URL is required}" \
      --revisions-schema atlas_schema_revisions_deferred \
      --allow-dirty'
```

この適用後、canonical migrations へ戻す follow-up では、deferred migration を同じ番号のまま
移動せず、統合時点の `infra/db/migrations` の最新版より新しい版番号を持つ**新しい**ファイルと
して同じ `CREATE OR REPLACE FUNCTION` を追加し、`atlas.sum` を再生成します。`20261204000010`
を再利用すると、その後に追加された canonical migration より前の版番号になり、Atlas の既定の
`linear` モードが追加順違反として拒否します。この関数は `CREATE OR REPLACE` で冪等なため、
canonical 側での再適用は安全です。移行が済んだら `atlas_schema_revisions_deferred` スキーマも
削除できます。

follow-up ファイルは、適用済み DB の履歴を壊さないために次の条件をすべて満たすこと。

1. **未適用 DB では 1 回だけ適用、適用済み DB では安全な no-op になること。**
   ファイルの中身は deferred 版と同じ `CREATE OR REPLACE FUNCTION` (同じ関数定義) で、
   版番号だけ canonical の最新版より後に振る。`CREATE OR REPLACE` は既存の定義を同じ内容で
   上書きするため、deferred migration を適用済みの DB では実質的な変更なしに
   canonical 側の適用記録だけが追加され、未適用の DB では関数が 1 回適用される。
   適用記録を進めるために Atlas は 1 文でも実行する必要があるため、コメントだけの空ファイルにはしない。
2. **適用済み DB の `atlas_schema_revisions_deferred` の `20261204000010` 記録を
   削除・無効化しないこと。** follow-up の追加や再ハッシュでこのリビジョン表を触らない。
   全環境で canonical 版の適用が記録されるまで `atlas_schema_revisions_deferred` はそのまま残し、
   収束を確認してからスキーマごと削除する (その時点で再適用の痕跡としては不要になる)。
   削除を先に行うと、canonical 版の適用がまだの環境で deferred 版の適用状態が分からなくなる。
3. **適用済みと未適用の両方の使い捨て DB で検証すること。** (a) deferred migration を
   `--revisions-schema atlas_schema_revisions_deferred --allow-dirty` で適用した DB と
   (b) 何も適用していない空の DB の両方に canonical follow-up を適用し、
   それぞれで `atlas migrate apply` が成功すること、`pg_get_functiondef` の結果が
   `infra/db/schema.sql` と一致すること、`migrate status` が follow-up を適用済みとして
   報告すること、(a) では `atlas_schema_revisions_deferred.atlas_schema_revisions` に
   `20261204000010` が記録されたまま残ることを確認する。

  `55000` は `object_not_in_prerequisite_state` で、同 migration の preflight が暗号化済みチャンネル内の有効または24時間以内に復元可能な平文ノートを検出した場合のデータ状態エラーです。`55P03` と異なり、待機や単純な再実行では解消しません。API の `E2EE_CONVERSION_BLOCKED` と同じ条件を確認し、データを保持したまま、ノートの解決後に Atlas を再実行してください。これらのエラーに対して migration 履歴の手動編集やDBボリューム初期化は行わないでください。

  `55000` を解消する手順は次のとおりです。対象は読み取り専用の照会で特定します。`deleted_at IS NULL` が有効ノート、それ以外は復元期限内の削除済みノートです。

  ```sql
  SELECT c.id AS channel_id, n.id AS note_id, n.version, n.title,
         left(n.content, 200) AS content_head,
         n.deleted_at IS NULL AS active
  FROM channel_notes n JOIN channels c ON c.id = n.channel_id
  WHERE c.encrypted
    AND (n.deleted_at IS NULL
         OR n.deleted_at >= (statement_timestamp() AT TIME ZONE 'UTC') - interval '24 hours')
  ORDER BY c.id, n.deleted_at NULLS FIRST, n.id;
  ```

  1. 上の照会結果を `\copy (… ) TO 'blocked-notes.tsv'` などで退避し、内容を確認・保存します。ノートは平文のため、暗号化済みチャンネルには移せません。
  2. 退避を確認したノートを削除します。可能なら対象チャンネルの参加者が API の `DELETE /api/channels/{channel_id}/notes/{note_id}` を使ってください。直接 SQL で行う場合は、ノートロック契約に従い、同じトランザクションで最初の関連読み取りより前にチャンネルの advisory lock を取り、続けて `channels` を `FOR SHARE` でロックしてから `channel_notes` を更新・削除します。

     ```sql
     BEGIN;
     SELECT '{}'::text FROM pg_advisory_xact_lock(
       hashtextextended('channel-notes:' || '<channel_id>', 0));
     SELECT 1 FROM channels WHERE id = '<channel_id>' FOR SHARE;
     DELETE FROM channel_notes
      WHERE id = '<note_id>' AND channel_id = '<channel_id>'
        AND version = <backed-up-version>;
     COMMIT;
     ```

     `<backed-up-version>` には、手順1の照会で退避したときの `n.version` を指定する。退避後に別のセッションが同じノートを更新していると `DELETE` の対象から外れるため、削除件数が 1 でなければ `ROLLBACK` して手順1から退避し直す。件数を確認せずに `COMMIT` しない。

  3. 同じ照会を再実行して 0 行になることを確認します。有効・復元可能のどちらも残っていても Atlas は同じ `55000` で停止します。
  4. `docker compose ... up --force-recreate --exit-code-from migrate migrate` で Atlas を再実行します。削除済みノートの物理削除は既存の定期処理が行うため、手動での掃除は不要です。

フロントは TanStack Start の SPA モードでビルドした静的ファイル（`dist/client`）を `nginxinc/nginx-unprivileged:1.30.6-alpine` で配信します。同じ nginx の `/nsh/` で Zoo NSH クライアントの Web 版（`nsh/` を `nsh package --target web` でパッケージした静的サイト）も配信します。同じオリジンの `/auth/reauth-callback.html` を NSH のログイン・再認証でも使え、Service Worker の scope は `/nsh/` に閉じます。`/nsh` は相対 URL の `/nsh/` へ 301 で転送し、`/nsh/` と `/nsh/index.html`・`manifest.webmanifest` は `no-cache`、それ以外の content-hash 付きファイルは `immutable` で長期キャッシュし、存在しないファイルは 404 を返します。コンテナ内は非 root ユーザーで `3000` 番ポートを待ち受けます。設定は `infra/frontend-nginx.conf` です。未知のパスは `/index.html` にフォールバックしますが、`/assets/` 配下の存在しないファイルは 404 を返します（デプロイ後に古いタブが削除済みの chunk を読み込んだとき、HTML を返さないため）。`/assets/` のハッシュ付きファイルは `immutable` で長期キャッシュし、`index.html` は `no-cache` で毎回再検証させます。あわせて `X-Content-Type-Options: nosniff`・`Referrer-Policy: strict-origin-when-cross-origin`・`X-Frame-Options: DENY` と `Content-Security-Policy` を付与します。CSP は `infra/frontend-nginx.conf` をテンプレートとして起動時に envsubst し、ビルド成果物の `index.html` に含まれるインライン script の SHA-256（`infra/csp-hashes.mjs` がビルド時に生成）を `script-src` に、`connect-src` には同一オリジンと `CSP_CONNECT_SRC` を設定します（詳細は下記「CSP」）。フロント・プロキシ・マイグレーションのイメージ名は `FRONTEND_IMAGE`・`PROXY_IMAGE`・`MIGRATE_IMAGE` で変更できます。フロントのヘルスチェックは `/` の HTTP 200、プロキシは内部専用の ping エンドポイントを確認します。

### 認証とルーティング

ブラウザ（SPA）は Kanidm から取得した JWT を `Authorization: Bearer <token>` ヘッダに付与して API を呼び出します。Compose のフロントビルドでは `VITE_API_BASE_URL` を空文字に固定し、`/api/*`（Shape を含む）をプロキシから Rust へ直接転送します。それ以外のパスはフロントの静的配信コンテナへ転送します。

`/api/*` の転送ではクライアントの `Authorization` ヘッダをそのまま Rust へ通し、開発用の `X-Dev-User` ヘッダはプロキシで除去します。API の応答は、バックエンドが設定した `Cache-Control` をそのまま転送します。Shape の `electric-*`・`Vary` ヘッダは維持し、レスポンスを即時フラッシュします。プロキシと Rust 間の応答待ち時間（応答ヘッダが返るまで）は 120 秒です。Electric の long-poll 設定を延長する場合は、この設定と外側のプロキシも合わせて見直してください。応答を書き終えるまでの期限（entrypoint の `writeTimeout`）は設けていないので、SSE など長く続くストリームも切れません。

Rust は `ENVIRONMENT=production`・`DEV_AUTH_ENABLED=false` で起動し、受け取った Bearer トークンを JWKS で検証します。また、Shape の初回同期では複数リクエストが重なるため、Traefik にパス一律の `rateLimit` は設けていません。レート制限は前段の Cloudflare 等で扱います。

#### フロントの OIDC PKCE ログイン

SPA は `VITE_OIDC_ISSUER`・`VITE_OIDC_CLIENT_ID`・`VITE_OIDC_REDIRECT_URI`（既定 `${origin}/auth/callback`）・`VITE_OIDC_SCOPE`（既定 `openid profile`）・`VITE_OIDC_RESOURCE`（任意）・`VITE_OIDC_POST_LOGOUT_REDIRECT_URI` をビルド時に埋め込み、Authorization Code + PKCE (S256) でログインします。未設定（空）なら従来どおり dev の `X-Dev-User` で動きます。値は `infra/compose.stack.yaml` の frontend の build args に渡します。AuthZ では `VITE_OIDC_RESOURCE` を resource identifier に設定しないと opaque token が発行されるため、バックエンドの JWT 検証が通りません。`state` / `nonce` / `code_verifier` は `sessionStorage` に一時保存し、コールバックで使い切りにします。資格情報は IndexedDB に保持し、認証設定が一致すれば新しいタブや PWA でも復元します。

`VITE_OIDC_*` は **ビルド時に静的ファイルへ埋め込まれる**ため、変更したら `frontend` イメージを再ビルドしてください（コンテナの再起動だけでは反映されません）。

| Variable | 設定先 | 必須 | 説明 |
| --- | --- | --- | --- |
| `OIDC_ISSUER` | backend | 必須 | Kanidm の issuer。トークンの `iss` と完全一致させる |
| `OIDC_AUDIENCE` | backend | 必須 | 受け付ける `aud`。未設定時は `OIDC_CLIENT_ID` にフォールバック。AuthZ では resource identifier を明示する |
| `OIDC_JWKS_URL` | backend | 任意 | 未設定なら Discovery から解決 |
| `VITE_OIDC_ISSUER` | frontend build | 必須 | `OIDC_ISSUER` と同じ値 |
| `VITE_OIDC_CLIENT_ID` | frontend build | 必須 | IdP の Public client ID（Kanidm / AuthZ） |
| `VITE_OIDC_REDIRECT_URI` | frontend build | 任意 | 既定 `${origin}/auth/callback`。ステージングでは公開 URL を明示 |
| `VITE_OIDC_SCOPE` | frontend build | 任意 | 既定 `openid profile`。Kanidm では `openid profile email` も可 |
| `VITE_OIDC_RESOURCE` | frontend build | 任意 | AuthZ の resource identifier（RFC 8707）。未設定だと AuthZ は opaque token を発行する |
| `VITE_OIDC_POST_LOGOUT_REDIRECT_URI` | frontend build | 任意 | 既定 `${origin}/` |
| `CSP_CONNECT_SRC` | frontend runtime | OIDC 利用時は必須 | IdP のオリジン（`connect-src` に追加） |
| `CSP_STORAGE_SRC` | frontend runtime | 添付機能利用時は必須 | オブジェクトストレージ（Cloudflare R2 等）のオリジン（`connect-src` と `img-src` に追加） |

バックエンド側の `OIDC_ISSUER` / `OIDC_AUDIENCE` と、トークンの `iss` / `aud` / `typ` を一致させてください。AuthZ の `aud` は resource identifier の配列です。

バックエンドは初回ログイン (JIT プロビジョニング) 時に Discovery の `userinfo_endpoint` をアクセストークン付きで呼び出し、`preferred_username` / `name` からユーザー名と表示名を設定します。UserInfo の取得に失敗した場合は `user` にフォールバックしてログインを継続します。既存ユーザーは、表示名が旧フォールバック値 `user` のままで本人が未編集の場合に限り、再ログイン時に一度だけ UserInfo から補正します。

AuthZ の client で `offline_access` を許可し、SPA が同 scope を要求して本人が同意すると、更新トークンで自動更新します。更新は SharedWorker またはページ側で同じ Web Lock を使って直列化し、結果を IndexedDB で共有します。端末内の未使用期限は30日です。

ログアウトでは全タブでセッションを終了します。API の401では共有認証層で更新を試み、送信済みで結果が不明な更新トークンの再送を防ぎます。保存期間、対応ブラウザー、信頼境界は[認証ワーカーの設計](../docs/oidc-refresh.md)を参照してください。Kanidm のセッションを終了するには Kanidm 側でログアウトしてください。

SPA は IdP の Discovery / token エンドポイントをブラウザから直接叩くため、IdP 側で SPA のオリジンに CORS を許可する必要があります（Kanidm は OAuth2 クライアントに設定した redirect origin に応じて CORS を返します）。CSP の `connect-src` には `CSP_CONNECT_SRC` で IdP のオリジンを追加します。

#### CSP

`infra/frontend-nginx.conf` は nginx 公式イメージの envsubst 用テンプレート（`/etc/nginx/templates/default.conf.template`）として配置し、コンテナ起動時に次の値を埋め込みます。

| Variable | 設定元 | 用途 |
| --- | --- | --- |
| `CSP_SCRIPT_SRC` | ビルド時に自動生成 | `index.html` のインライン `<script>` の SHA-256。手動設定しない |
| `CSP_CONNECT_SRC` | frontend の実行時環境変数 | `connect-src` に追加するオリジン（空白区切り）。既定は空で `'self'` のみ |
| `CSP_STORAGE_SRC` | frontend の実行時環境変数 | 添付ファイル用ストレージ（Cloudflare R2 等）のオリジン（空白区切り）。Presigned URL への送受信と画像表示のため `connect-src` と `img-src` の両方に追加される |
| `CSP_APP_IMAGE_SRC` | frontend の実行時環境変数 | App アイコンの HTTPS 配信元オリジン（空白区切り、`img-src` に追加） |
| `CSP_AVATAR_SRC` | frontend の実行時環境変数 | OIDCユーザーアイコンの配信元。既定は `https://avater.zliusercontent.com`。別のIdPではその画像配信元のHTTPSオリジンを指定する |

frontend は起動時に次の値を読み、Android App Links の検証に使う `/.well-known/assetlinks.json` を生成します。
[チャンネル・投稿・スレッドのリンク](../docs/android.md#配布するホストの設定)と、初回ログインや [E2EE の再認証](../docs/e2ee.md#compose-android)のリダイレクトに必要です。CSP には関係しません。

| Variable | 設定元 | 用途 |
| --- | --- | --- |
| `ANDROID_APP_PACKAGE` | frontend の実行時環境変数 | Android アプリのパッケージ名。既定は `works.zli.zoo` |
| `ANDROID_APP_CERT_SHA256` | frontend の実行時環境変数 | 配布する APK の署名証明書の SHA-256 の指紋（`AA:BB:...`。鍵を替える間はカンマ区切りで複数）。空なら `/.well-known/assetlinks.json` は 404。形式が違えばコンテナは起動しない |

`CSP_CONNECT_SRC` には IdP の **issuer と token エンドポイントのオリジン**を指定します（例: `https://idm.example.com`）。Kanidm では通常どちらも同じオリジンです。JWKS は Rust が取得するためブラウザの CSP には不要ですが、リバースプロキシ等で別オリジンに置いている場合でも Rust 側の到達性だけを確認してください。`VITE_API_BASE_URL` を空以外にして API を別オリジンへ向ける構成にした場合は、そのオリジンも `CSP_CONNECT_SRC` に追加してください（Compose のステージング構成では `/api/*` を同一オリジンで Traefik から Rust へ転送するため不要です）。

`img-src` は既定で `'self' data: blob: https://www.gstatic.com` に加え、`CSP_STORAGE_SRC`・`CSP_APP_IMAGE_SRC`・`CSP_AVATAR_SRC`を展開します。`https://www.gstatic.com` は Emoji Kitchen の合成画像（#82）をブラウザから直接取得するためです。添付ファイルの署名付き PUT / GET URL で Cloudflare R2 等の外部ストレージに直接アクセスする場合は、そのオリジン（例: `https://<account>.r2.cloudflarestorage.com`）を `CSP_STORAGE_SRC` に指定してください。カスタムドメインやリバースプロキシ（`S3_PUBLIC_ENDPOINT`）を経由する場合は、R2 のオリジンではなくその公開オリジン（例: `https://attachments.zliusercontent.com`）を指定します。新しい外部画像オリジンを追加する場合は、`/` と `/assets/` の両方の `img-src` と `container` ジョブの検査を更新してください。

`script-src` は `'unsafe-inline'` を使わず、ビルド時のハッシュで許可します。 SQLite Worker の WebAssembly 実行には `'wasm-unsafe-eval'`、ビルド時に埋め込まれる WASM の `data:` URL の読み込みには `connect-src` の `data:` を許可しています。JavaScript の `'unsafe-eval'` は許可しません。ハッシュは `infra/csp-hashes.mjs` が `pnpm build` 後の `index.html` から生成し、`infra/frontend-entrypoint.sh` が起動時に `CSP_SCRIPT_SRC` として渡します。`index.html` やテーマ初期化 script を変更した場合は、必ずイメージを再ビルドしてください。`style-src` の `'unsafe-inline'` は React の style 属性に必要なため残しています。

SQLite Worker の本番 CSP 下での保存と再接続は、`cd frontend && pnpm test:csp:offline` で Firefox と Chromium の両方を検証できます。事前に `pnpm exec playwright install firefox chromium` を実行してください。バックエンドや Docker は不要です。

CSP の確認例（ステージング）:

```bash
curl -fsSI https://<公開ホスト>/ | grep -i content-security-policy
# connect-src に IdP のオリジンが入っていること
```

さらにブラウザの DevTools Console に CSP 違反（`Refused to execute inline script` 等）が出ないこと、ログイン → チャンネル作成 → メッセージ送信 → 別タブ/再読み込みで反映、を確認します。CI の `container` ジョブは既定の CSP と `CSP_CONNECT_SRC` の展開に加え、ビルド済み nginx に対して Playwright（`pnpm test:e2e:csp`）を実行し、CSP 違反が 0 件であることとテーマ初期化 script の実行を検証します。

#### 実 Kanidm 接続時の確認項目

モック IdP での自動テストは `pnpm test:e2e:oidc`（CI: `.github/workflows/ci-frontend-auth-e2e.yaml`）で通りますが、実 Kanidm では次を確認してください。

- Kanidm の OAuth2 クライアントを **Public client + PKCE (S256)** にし、redirect URI を公開 URL の `${origin}/auth/callback` に一致させる（`VITE_OIDC_REDIRECT_URI` を明示する場合はその値）。
- SPA のオリジンからの Discovery / token への CORS を許可する。
- `VITE_OIDC_ISSUER` を token の `iss` と完全一致させる（末尾スラッシュの有無を含む）。`OIDC_AUDIENCE` は Kanidm では `VITE_OIDC_CLIENT_ID`、AuthZ では `VITE_OIDC_RESOURCE` と同じ値にする。
- `VITE_OIDC_SCOPE` は Kanidm では `openid profile email`、AuthZ では `openid profile` を基本とする。Kanidm 側で scope を絞る場合は `preferred_username` / `name` / `email` がトークンに含まれることを確認する。
- `CSP_CONNECT_SRC` に IdP のオリジンを設定する。
- Rust を `ENVIRONMENT=production`・`DEV_AUTH_ENABLED=false` で起動し、`/api/users/me`・Shape・REST が Bearer で通ることを確認する。
- リロード後のサイレント再ログイン、refresh_token のローテーション、401 時の再ログインがループしないことを確認する。

> **メモ:** 現在ユーザー（内部 `users.id`）は SPA が起動時に `GET /api/users/me`（Bearer）で解決し、自分の投稿判定・参加状態・メンバー表示・退出の本人確認に使います（#49）。解決できるまでは参加状態や作成・退出の操作を出さず、解決に失敗した場合は再読み込みまたは画面遷移で再試行します。`VITE_OIDC_*` を有効にする際は、この解決と Shape / REST の Bearer がバックエンドで通ることをステージングで確認してください（#50）。

### Cloudflare Tunnel

cloudflared を `network_mode: host` で動かし、ホストの loopback ポートへ接続します。

- Compose の `proxy` のポートマッピングは `127.0.0.1:18080:8080` です。
- Cloudflare の公開ホスト名には利用するドメインを設定し、Path は空、Service は **HTTP / `127.0.0.1:18080`** にします。`PROXY_PORT` を変更した場合は接続先も合わせます。
- リクエストは Tunnel → `127.0.0.1:18080` → Traefik の順で入ります。`/api` と `/api/*` は priority 100 の `api` ルーターで Rust へ、それ以外はフロントへ流れます。Cloudflare のレート制限は `/api/*` を含む公開ホスト全体に適用し、Tunnel 以外の公開経路を作らないでください。
- この接続先は HTTP なので Origin Server Name は不要です。ルーティングはパスで行い、HTTP Host Header の上書きも不要です。ブラウザからの公開 URL は HTTPS を使います。
- `frontend`・`backend` にドメインやホストポートを追加しないでください。`frontend` は `frontend` ネットワークにだけ参加します（proxy のホストポート公開に使うため、このネットワークは `internal` にしていません）。Rust は内部ネットワークと Kanidm Discovery/JWKS 用の outbound ネットワークだけに参加します。
- ActivityPubの絵文字画像の利用者別レート制限は、`ACTIVITYPUB_CLOUDFLARE_TUNNEL=true` のとき `CF-Connecting-IP` を使います。Composeは隔離されたTunnel専用オリジンとして既定で有効にします。Cloudflare側で訪問者IPヘッダーを削除しないでください。Pseudo IPv4の上書きモードでは `CF-Connecting-IPv6` も保持します。Tunnel以外の公開経路を設ける構成では、この設定を無効にしてください。Rustは設定が有効でも公開IPからの直結リクエストのCFヘッダーを信頼せず、IP情報が不明なTunnel接続をプロキシ共通の枠へまとめません。
- 現在は Traefik・Rust ともに `X-Forwarded-*` ヘッダを認証やルーティングに使わないため、`forwardedHeaders.trustedIPs` は設定していません。将来、監査ログや IP 単位のレート制限などでクライアント IP を参照する必要が出た場合は、`proxy` の command に `--entrypoints.web.forwardedheaders.trustedips` を追加し、`proxy` から見える cloudflared の接続元 IP/CIDR（Docker ブリッジのゲートウェイ IP 等、`0.0.0.0/0` は不可）に限定して設定してください。

デプロイ後はホストで `curl -f http://127.0.0.1:18080/` を実行し、次に Tunnel の公開 URL から画面を確認します。Rust にプロキシ以外の公開経路がないことも確認してください。

フロントだけをビルド・起動確認する場合:

```bash
POSTGRES_PASSWORD=staging-test-password \
  docker compose --project-directory . -f infra/compose.stack.yaml up -d --build --wait frontend
POSTGRES_PASSWORD=staging-test-password \
  docker compose --project-directory . -f infra/compose.stack.yaml exec -T frontend \
  wget -q -O /dev/null http://127.0.0.1:3000/channels/test
```

### プロキシの自動検証

実際の Traefik とモックのフロント・Rust を使い、`Authorization` ヘッダの透過転送、`X-Dev-User` の除去、本文転送、オリジンのキャッシュ制御の透過、Shape のストリーミングを確認します。

```bash
export POSTGRES_PASSWORD=proxy-test PROXY_PORT=18080
docker compose --project-directory . -f infra/compose.stack.yaml build proxy
docker compose --project-directory . -f infra/compose.stack.yaml -f infra/proxy/test/compose.yaml \
  up -d --no-build --no-deps --wait frontend backend proxy
nix develop --command node infra/proxy/test/check.mjs
docker compose --project-directory . -f infra/compose.stack.yaml -f infra/proxy/test/compose.yaml down
```

CSP を変更すると、アプリはネットワークから取得した CSP の SHA-256 を `/sw.js?v=<hash>` の登録 URL に反映します。Service Worker もこの値をキャッシュ名に含め、新版の activate 時に旧キャッシュを削除します。Worker レスポンスの CSP はキャッシュでも保持します。

既存キャッシュからの更新は `cd frontend && pnpm test:csp:offline:warm` で検証します。Firefox・Chromium の同一ブラウザコンテキストで旧 CSP をキャッシュし、CSP だけを更新した後、旧キャッシュの削除、新 CSP の Worker による保存・再接続、オフライン再読み込みを確認します。デプロイ後も新規プロファイルと既存 SW キャッシュを持つプロファイルの両方で、保存エラーとブラウザコンソールの CSP 違反がないことを確認してください。

オンラインの OIDC 起動では `/api/users/me` を最大8秒待ちます。応答がない場合は待機を解除して再試行できるエラー画面を表示します。前ユーザーのキャッシュは開きません。オフライン時は従来どおり、ログアウトで削除されていない前回ユーザーのローカルキャッシュを表示します。

Worker のファイル名が同じまま CSP が変わる場合、SW の Cache API だけでなく、ブラウザの HTTP キャッシュと CDN の immutable レスポンスにも旧 CSP が残ります。SW はアセットの取得 URL に `__zoo_policy=<CSPのハッシュ>` を付けて `cache: reload` で取得し、Cache API には元の URL をキーに保存します。キャッシュ形式 v3 への更新では旧形式のレスポンスを引き継ぎません。SQLite の初期化は、更新対象の SW がこのページを制御し始めてから行います。

`pnpm test:csp:offline:warm` は本番と同じ `Cache-Control: public, max-age=31536000, immutable` を Worker に付与して検証します。旧形式、バージョン付き、CSP が同じままの SW コード更新を Firefox・Chromium の両方で確認します。Worker を `no-store` で配信するだけでは HTTP キャッシュに旧 CSP が残る不具合を検出できないため、この条件を維持してください。

### App基盤

`20261027000000_create_apps.sql` の適用後、バックエンド本体が永続イベント配信ワーカーを起動します。複数バックエンドでもDBのリースで配信を排他します。プロキシはWebSocket upgradeをそのまま中継し、App APIには `private, no-store` を設定します。

ファイルは任意のS3互換バケットに接続します。設定は `APP_S3_ENDPOINT`、`APP_S3_BUCKET`、`APP_S3_REGION`、`APP_S3_ACCESS_KEY_ID`、`APP_S3_SECRET_ACCESS_KEY` です。未設定でもファイル以外のApp機能は使えます。`CSP_APP_IMAGE_SRC` にAppアイコンのHTTPS配信元を空白区切りで指定できます。既定の画像配信元制限は維持します。詳しい構築・検証手順は [App・Bot基盤](../docs/apps.md) を参照してください。

### 添付ファイル・オブジェクトストレージ (Phase 4.3)

メッセージ・スレッドの添付ファイルは S3 互換ストレージ（開発環境: RustFS、ステージング・本番環境: Cloudflare R2）に Presigned URL で直接 PUT / GET します。

- 設定環境変数:
  - `S3_ENDPOINT`: ストレージ API エンドポイント（例: `https://<ACCOUNT_ID>.r2.cloudflarestorage.com`）
  - `S3_BUCKET`: バケット名（例: `zoo-attachments-prod`、ステージングは `zoo-attachments-stg`）
  - `S3_REGION`: リージョン（Cloudflare R2 の場合は `auto`）
  - `S3_ACCESS_KEY_ID` / `S3_SECRET_ACCESS_KEY`: R2 API トークン（S3 クレデンシャル）
  - `S3_FORCE_PATH_STYLE`: パス形式 URL の使用（既定: `true`）
  - `S3_PUBLIC_ENDPOINT`: クライアント（ブラウザ）へ返却する Presigned URL の公開エンドポイント（例: `https://attachments.zliusercontent.com`、任意）
  - `HOME_IMAGE_LEGACY_WRITES_DRAINED` は旧版が開始した画像書き込みがすべて終了してから `true` に設定します。更新時は [Home画像のストレージ要件](../docs/activitypub.md) を参照してください。

#### リバースプロキシ（Cloudflare Worker 等）による公開エンドポイントの要件

`S3_PUBLIC_ENDPOINT` を設定してカスタムドメインからファイルを配信・アップロードする場合、以下の運用前提に従ってください：

1. **`S3_FORCE_PATH_STYLE=true` の維持**:
   ホスト名置換による URL 生成は path-style URL（`https://<host>/<bucket>/<key>`）を前提とします。virtual-hosted style ではバケット名がホスト名に含まれるため、ホスト名の置換だけではパス整合性が取れなくなります（`Config::validate` で path-style が検証されます）。
2. **リクエスト転送時の `Host` ヘッダー書き換え**:
   AWS SigV4 署名の対象には `Host` ヘッダーが含まれます。ブラウザが `https://attachments.zliusercontent.com/...` へ送信したリクエストをプロキシが R2 へ転送する際、必ず `Host` ヘッダーを元の R2 エンドポイント（例: `<ACCOUNT_ID>.r2.cloudflarestorage.com`）に書き換えて転送してください。これを怠ると R2 側で `SignatureDoesNotMatch` エラーになります。
3. **パス接頭辞の除去**:
   `S3_PUBLIC_ENDPOINT` にパス接頭辞（例: `https://attachments.zliusercontent.com/storage`）を設定した場合、プロキシ側で接頭辞を除去して R2 のルートへ転送する必要があります。
4. **フロントエンド CSP への登録**:
   ブラウザが直接 PUT / GET 通信する先が公開ドメインになるため、フロントエンドの環境変数 `CSP_STORAGE_SRC` にその公開オリジン（例: `https://attachments.zliusercontent.com`）を指定してください。

### 共通絵文字サービス

最終エクスポートの前に`EMOJI_WRITES_PAUSED=true`でbackendを再作成し、旧Pod/コンテナの終了を確認する。旧管理APIの登録・画像アップロード・削除だけが503となり、一覧・画像・本文・リアクションは維持する。未設定・空文字・`false`で解除でき、不正値では書き込みを許可しない。共有サービスへ切り替えた後は、この停止を解除しても旧管理APIへは書き込めない。

`compose.stack.yaml` は `EMOJI_SERVICE_URL` と任意の `EMOJI_CACHE_FILE` をbackendへ渡す。`EMOJI_SERVICE_URL=https://emoji.zli.works` で共有サービスへ切り替える。画像の表示にはfrontendの `CSP_APP_IMAGE_SRC=https://emoji.zli.works https://emoji.zliusercontent.com` を設定する。既存添付画像の `CSP_STORAGE_SRC` は変更しない。ディスクキャッシュを使う場合は `EMOJI_CACHE_FILE` の保存先へ書き込み可能な永続ボリュームを別途マウントする。未設定・空のキャッシュパスは無効扱いとする。

### ローカル監視スタック（Prometheus / Loki / Grafana / Tempo）

`infra/compose.observability.yaml` で、Backend 3 バイナリと Frontend テレメトリのメトリクス・構造化ログ・OTLP トレースをローカル検証できます。起動・環境変数・Grafana ダッシュボードの詳細は [可観測性（Observability）ガイド](../docs/observability.md) を参照してください。
