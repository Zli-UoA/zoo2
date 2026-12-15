# GHCR イメージ

Issue #73 の範囲は、アプリケーションイメージの公開までです。k3s へのデプロイと Preview 用 namespace の管理は、後続のデプロイ関連 Issue で扱います。既存の Compose 構成も引き続き使えます。

## イメージの仕様

イメージ名は `ghcr.io/zli-uoa/zoo2-<component>`、プラットフォームは `linux/amd64` に統一しています。コンポーネントは frontend・backend・migrate・sfu-bridge・zoobot（[ワークスペース標準 App](../apps/zoobot/README.md)）で、一覧は `.github/scripts/image-plan.mjs` の `components` です。sfu-bridge と zoobot のタグは backend / migrate と同じです。

| イベント | frontend | backend / migrate |
| --- | --- | --- |
| main への push | 本番 OIDC 設定: `<40 文字の SHA>`、`latest`、`0.0.<実行番号>`<br>開発用認証: `preview-<SHA>` と `preview` | `<SHA>`、`latest`、`0.0.<実行番号>` |
| 同一リポジトリの PR の opened / synchronized / reopened、`preview` ラベルの labeled | `pr-<番号>-<head SHA>`<br>変更があれば開発用認証でビルドし、なければ `preview-<main の SHA>` に別名を付ける | `pr-<番号>-<head SHA>`<br>変更があればビルドし、なければ `<main の SHA>` に別名を付ける |
| フォークからの PR | 公開しない | 公開しない |

PR では、3 つのコンポーネントすべてに同じ `pr-<番号>-<head SHA>` が付きます。site1 の Preview（[手順](preview-environments.md)）は PR 番号と head SHA だけからタグを組み立てるためです。変更のないコンポーネントは再ビルドせず、`docker buildx imagetools create` で別名を付けます。別名の元は、plan の時点で `zoo2-backend:latest` が指す main コミットの不変タグです。可変タグの `latest` / `preview` は元にしないので、昇格と前後しても 3 つのコンポーネントは同じ main コミットにそろいます。別名は同じ digest に付くため、GHCR では main のバージョンにタグが増えるだけです。

plan ジョブの出力は次の 7 つです。参照するタグと別名の元は Actions のサマリに記録されます。

- `enabled`: 公開するかどうか。フォークからの PR、閉じた PR、古くなった PR では `false` になり、ほかの出力は設定されない
- `has_images`: ビルドするコンポーネントがあるかどうか。ドキュメントだけの PR などでは `false` になり、build ジョブは実行されない
- `sha`
- `tags`（コンポーネント名からタグへの JSON オブジェクト）
- `matrix`（ビルド matrix）
- `aliases`（別名を付けるコンポーネントと元のタグの JSON 配列。main では空）
- `pr`（PR 番号。main では空）

PR のビルドはタグを付けず、digest だけで push します。`pr-*` タグは publish ジョブが、build がすべて成功した（またはビルド対象がない）場合だけ付けます。ビルドしたコンポーネントは build から受け取った digest に、変更のないものは main の不変タグに付けます。順番は frontend、backend、migrate で、migrate を最後にします。Preview は migrate のタグができた時点でマイグレーションを実行するため、一部のビルドが失敗したまま DB のスキーマだけが進むことを防ぎます。publish ジョブは実行前に PR が open で head が同じ SHA かを確認し、すでにあるタグは上書きしません。タグが付かなかった digest は、タグなしのバージョンとして日次のクリーンアップで回収されます。

この仕組みより前に作られた PR には、変更のないコンポーネントの `pr-*` タグがありません。`preview` ラベルを付けると（labeled）同じ計画で実行し直し、足りないタグだけを付けます。ほかのラベルでは実行しません。

どのコンポーネントをビルドするかは、base からの累積差分で判定します。リネームされたファイルは元のパスも判定に含めます。

| 変更されたファイル | ビルド対象 |
| --- | --- |
| ソースファイル、コンポーネントの Dockerfile・ignore ファイル | そのコンポーネント |
| nginx 設定 | frontend |
| データベース定義 | migrate |
| イメージ用の共通スクリプト・アクション、公開ワークフロー、ルートの Docker ignore | 全コンポーネント |

差分が GitHub の上限である 3,000 ファイルに達した場合も、全コンポーネントをビルドします。

変更のないコンポーネントは main のイメージに別名を付けるので、使い始める前に main のイメージをすべて一度ビルドし、`latest` を昇格させておいてください。

`<SHA>`、`preview-<SHA>`、`pr-<番号>-<head SHA>` は不変のタグで、一度公開したら上書きしません。

- 同じコミットで再実行や手動実行をした場合、そのタグがすでにあるコンポーネントはビルドせず、公開済みのイメージをそのまま使います。
- `VITE_OIDC_*` の Repository Variables やベースイメージの更新を反映したいときは、新しいコミットを作ってビルドしてください。

`latest` と `preview` は書き換わるエイリアスです。デプロイ用のコントローラは、リリースを記録するときに digest に解決してください。昇格の流れは次のとおりです。

- 全コンポーネントのビルドが成功したあと、単一の promote ジョブが main の head を 1 回だけ確認し、エイリアスを順番に更新します。
- 途中で失敗した場合は、更新済みのエイリアスを元の digest に戻します。
- レジストリのタグはパッケージをまたいで一度に動かせないため、昇格中は一時的にエイリアスが別々のコミットを指すことがあります。

組み合わせの一貫性が必要なコントローラは、どれか 1 つのエイリアスから `org.opencontainers.image.revision` を読み、全コンポーネントをその `<SHA>` タグでデプロイしてください。

zoo2-infra の本番の自動更新（[zoo2-infra の説明](https://github.com/Zli-UoA/zoo2-infra/blob/main/docs/zoo2-app.md)）向けに、昇格の最後に 3 つのコンポーネントすべてへ同じリリースタグ `0.0.<実行番号>`（`github.run_number`）を付けます。

- リリースタグは `latest` と `preview` の更新がすべて終わってから、frontend、backend、migrate の順に付けます。zoo2-infra は migrate のリリースタグを semver で見て、最新のタグを 3 つすべてに使います。migrate を最後にするので、migrate にタグが見えた時点で、ほかの 2 つにも同じタグが付いています。
- 3 つすべてをビルドした実行だけがリリースタグを付けます。main への push では常に 3 つともビルドします。
- 実行番号は実行ごとに増え、同じ実行を再実行しても変わりません。古い main の実行は昇格しないので、新しいタグが古いコミットを指すことはありません。`workflow_dispatch` で main を実行し直すと、同じコミットに新しい番号のタグが付き、zoo2-infra はそのコミットを配備し直します。
- 昇格が途中で失敗すると、frontend や backend にだけリリースタグが残ることがあります。migrate には付かないので、そのタグは配備されません。

古い main の実行は、現在のエイリアスを上書きしません。古くなった PR や閉じた PR の実行は、イメージを公開しません。PR を閉じた時点で実行中だったビルドが push したイメージは、日次のクリーンアップで回収されます。

## リポジトリの設定

既存の Kanidm クライアント用に、次の値を secrets ではなく **Repository Variables** に設定してください。値は frontend のビルド成果物に含まれて公開されます。本番の値を勝手に決めて入れないでください。

| 変数 | 要件 |
| --- | --- |
| `VITE_OIDC_ISSUER` | 必須。既存の Kanidm の issuer |
| `VITE_OIDC_CLIENT_ID` | 必須。既存のクライアント ID |
| `VITE_OIDC_REDIRECT_URI` | 任意。省略時はオリジンに `/auth/callback` を付けた URL |
| `VITE_OIDC_SCOPE` | 任意。省略時は `openid profile email` |
| `VITE_OIDC_POST_LOGOUT_REDIRECT_URI` | 任意。省略時はアプリケーションの既定値 |

- issuer かクライアント ID が空か空白だけのときは、本番 frontend の公開を失敗させます。
- Preview 用 frontend のビルドでは、5 つの値をすべて明示的に空にします。
  - これは既知の制約です。本番モードでビルドするため `VITE_DEV_USER_ID` も効かず、`config.devUserId` は null になります。API にはトークンも `X-Dev-User` も送られません。
  - その結果、`pr-*` と `preview-*` の frontend イメージでは、参加・退出、自分のメッセージの編集・削除、メンバー管理など、現在ユーザーに依存する操作を確認できません。
  - 現在ユーザーの解決（#49）と、Preview 環境の認証方式（後続のデプロイ Issue）が入るまでは、表示の確認用として扱ってください。
- `VITE_API_BASE_URL` は空にして、同一オリジンの `/api` にルーティングします。
- `ZOO_BUILD_SHA` には公開計画のコミットSHAを渡します。Viteのビルド後にHTMLへ記録し、「Zooについて」では先頭12桁を表示します。未指定時は「不明」と表示します。
- frontendを変更しないPRのPreviewで昇格済みmainのイメージを再利用する場合は、そのイメージのビルド元コミットが表示されます。
- 本番デプロイの前には、既存の認証まわりの準備要件も満たしてください。

公開とクリーンアップには、`packages: write` 権限を付けたリポジトリの `GITHUB_TOKEN` を使います。イメージには 2 つのラベルを付けます。

- `org.opencontainers.image.source`: リポジトリ
- `org.opencontainers.image.revision`: コミット

既存のパッケージは、パッケージ設定で次の 3 点を確認してください。

- ソースリポジトリがリンクされている
- このリポジトリの Actions からのアクセスが許可されている
- 削除のために、このリポジトリに **Admin** 権限が付与されている

イメージを公開できるかは Organization のポリシーにも左右されます。パッケージが存在しない場合はスキップし、権限エラーの場合は実行を失敗させます。

パッケージの公開範囲と k3s の pull 用認証情報は、別途設定してください。イメージを公開しても、private パッケージが誰でも pull できるようになるわけではありません。

## 保持ルールと運用

`Clean up images` が実行されるのは次の 3 つの場合です。

- PR が閉じられたとき
- 毎日 18:23 UTC（03:23 JST）
- 手動で実行したとき

手動実行の既定値は `dry_run: true` です。`false` にする前に Actions のサマリを確認してください。PR が閉じられたときと定期実行では、削除候補を自動で削除します。

- 開いている PR については、コンポーネントごとに新しい順に 2 バージョンを保持します。PR の現在の head SHA に一致するイメージは、古いコミットに force-push で戻した場合でも必ず保持します。
- 本番用の SHA バージョンと、共有の Preview 用 SHA バージョンは、コンポーネントごとに作成日時の新しい順に 15 ずつ保持します。リリースタグ `0.0.<実行番号>` は `<SHA>` と同じバージョンに付くので、その `<SHA>` と一緒に保持・削除します。main の現在の head SHA のイメージ（`<SHA>` と `preview-<SHA>`）は、すでに公開済みの古いコミットに main を戻した場合でも必ず保持します。
- 閉じた PR のイメージは、すべての世代を削除します。close イベントではその PR だけを対象にし、取りこぼした close イベントは日次の実行で拾います。
  - ただし、変更のないコンポーネントに付けた別名の `pr-<番号>-<SHA>` は main のバージョンに付いているため、PR を閉じても残ります。GHCR はタグ単体を削除できないので、main のバージョンが保持世代を外れたときに一緒に削除されます。
- 次のバージョンは保持します。1 つのバージョンが複数のタグを持つ場合、すべてのタグが削除対象のときだけ削除します。
  - `latest` か `preview` を持つもの
  - 想定外のタグを持つもの
  - 保持対象のタグを 1 つでも持つもの
- タグなしのバージョンは、作成から 24 時間経ったら削除します。
  - 保持する OCI index から再帰的に参照されているプラットフォームと attestation のマニフェストは残します。
  - レジストリに存在しないマニフェスト（404）は、何も参照していないものとして扱います。
  - それ以外の理由でマニフェストを確認できなかった場合は、削除してよいとは判断せず、クリーンアップを中止します。
- 開いている PR の一覧は、パッケージごとに 1 回取得します。
  - 削除の直前に、そのバージョンのタグを確認し直します。PR タグを持つ場合はその PR の状態を、main のタグを持つ場合は main の現在の head も確認し直します。
  - タグが変わっていたバージョンや PR が reopen されたバージョンは、参照先のマニフェストごと残し、クリーンアップを続けます。
  - すでに削除済み（404）の場合は問題ありません。それ以外の API エラーでは実行を失敗させますが、失敗するまでに削除した分は Actions のサマリに記録されます。

### 同時実行の制御

| 対象 | concurrency group |
| --- | --- |
| イメージのビルド | ブランチまたは PR ごとの `ghcr-images-<ref>`。同じブランチや PR の中で直列に実行する |
| クリーンアップ | 専用の `ghcr-cleanup` |

どちらも `queue: max` を指定しているので、待機中の実行が置き換えられることはありません。GitHub が待機させられる実行は最大 100 件です。

新しい index が既存のタグなしマニフェストを参照する可能性があるため、`Publish images` の実行が queued か in_progress の間は、タグなしバージョンの削除を次回に回します。タグ付きバージョンは 1 件ずつ確認し直すので、そのまま削除を進めます。

この確認はアトミックなロックではありませんが、次の理由で十分です。

- BuildKit はビルドのたびに、タイムスタンプ入りの新しい image config と provenance を作ります。
- 昇格で参照するのは、その実行でタグを付けたマニフェストだけです。

そのため、新しい index が 24 時間以上前のタグなしマニフェストを参照することはありません。`Publish images` 以外からこれらのパッケージにイメージを公開しないでください。

### ビルドキャッシュ

- Buildx は、コンポーネントごとに分けた GitHub Actions のレイヤーキャッシュを使います。
- backend はこれに加えて、`actions/cache` と `buildkit-cache-dance` で Cargo の registry・git・target のキャッシュマウントを復元します。
- このキャッシュのキーは `Cargo.lock` と backend の Dockerfile のハッシュなので、依存関係の組み合わせごとに 1 回だけ保存されます。キーが完全一致しなければ、直前の依存関係のキャッシュを restore-keys で復元してからビルドします。完全一致した場合は抽出も保存もせず、リポジトリのキャッシュ上限 10 GB に収まるようにしています。
- リリースビルドの実行ファイルは、target のキャッシュマウントから取り出したあとで Distroless ステージにコピーします。
- ローカルの target ディレクトリと環境変数ファイルは、backend のビルドコンテキストから除外しています。

## 検証と受け入れ

2026-10-20 にローカルで次のことを確認しました。

- ポリシーと API のテストはすべて通過しました（2026-10-22 時点で21件）。
- 次の 4 つのビルドが成功しました。
  - backend
  - migrate
  - Preview 用 frontend
  - 仮の OIDC ビルド引数を渡した frontend
- backend の実行ファイルは約 14 MiB で、`file` の結果は `stripped` でした。
- backend は Distroless 上で起動し、データベース接続の初期化まで進みました。このスモークテストではデータベースを用意していません。
- `git diff --check` は通過しました。
- actionlint は、対応していない `concurrency.queue` キーだけを除外して通過しました。このキーは GitHub の公式ドキュメントで確認済みです。

次の項目はまだ確認できていません。

- GHCR への実際の push と削除
- Actions でのキャッシュの復元
- 本番の Kanidm の値
- k3s での受け入れ

計画段階で確認したときは Repository Variables は空でした。本番の値やパッケージの設定は変更していません。

ポリシーのテストは次のコマンドで実行します。

```sh
node .github/scripts/images.test.mjs
```

テストで確認している内容は次のとおりです。両方のワークフローとも、処理の前にこのテストを実行します。

- コンポーネントの選択と、head SHA でのタグ付け
- 変更のないコンポーネントの別名の元（`latest` が指す main コミット）と、別名を付けた main のバージョンを PR の close で削除しないこと
- フォーク・古い PR・閉じた PR のスキップ
- リネームを含む差分と、上限で打ち切られた差分
- 保持数の境界、複数タグを持つバージョンの保護、タグなしバージョンの経過時間
- マニフェストの参照の保護
- API エラーの扱い

コンテナの出力を確認するときは、リポジトリのルートで 3 つの Dockerfile をビルドしてください。本番用 frontend のビルドを受け入れ確認するときは、実際に設定した OIDC のビルド引数を渡してください。引数を空にしたビルドで確認できるのは Preview 用の出力だけです。

マージしてリポジトリを設定したあと、GitHub 上で次のことを別途確認してください。

1. main への push で、すべての不変タグと現在のエイリアスが公開されること。本番 OIDC 用と Preview 開発認証用の各ビルドも確認する。
2. 同一リポジトリの PR で 1 つのコンポーネントだけを変更したとき、そのイメージだけがビルドされ、3 つとも `pr-<番号>-<head SHA>` で取得できること。変更のないコンポーネントの digest が main の `<SHA>`（frontend は `preview-<SHA>`）と一致すること。フォークからの PR では公開されないこと。
3. backend を繰り返しビルドしたとき、Docker のレイヤーと Rust のキャッシュマウントの両方が復元されることを Actions のログで確認する。
4. クリーンアップを dry run で実行し、選ばれたバージョンと保護された参照を確認する。そのあと、削除してよい PR のイメージで実際の削除を試す。
5. テスト用の PR を閉じて、そのイメージが消えることを確認する。日次のクリーンアップで、設定した世代数と参照先のマニフェストが残ることも確認する。

ローカルのテストとビルドでは、次の点は確かめられません。上の確認を GitHub 上で行う必要があります。

- GHCR の権限
- 実際の push と削除
- Actions ランナー間でのキャッシュの復元
- k3s での pull とデプロイの受け入れ

参考: [GitHub のパッケージ削除](https://docs.github.com/en/packages/learn-github-packages/deleting-and-restoring-a-package)、[Docker の GitHub Actions キャッシュ](https://docs.docker.com/build/ci/github-actions/cache/)、[GitHub Actions の concurrency のキュー](https://docs.github.com/en/actions/how-tos/write-workflows/choose-when-workflows-run/control-workflow-concurrency)

本番の共通リリースタグと migrate の digest は、[Flux の通知](flux-status.md)でもコミットと配備履歴の特定に使います。
