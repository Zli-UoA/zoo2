# GHCR イメージ

## パッケージと公開タグ

| 用途 | パッケージ | タグ |
|---|---|---|
| 本番 | `ghcr.io/zli-uoa/zoo2-<component>` | `<SHA>`、`latest`、`1.0.<実行番号>` |
| 本番の公開計画 | `ghcr.io/zli-uoa/zoo2-<component>` | `plan-1.0.<実行番号>-<対象一覧>`。zoobot を除く昇格対象すべて |
| 本番の昇格先 | `ghcr.io/zli-uoa/zoo2-<component>` | `commit-1.0.<実行番号>-<昇格先SHA>`。ビルド元と異なる SHA への再利用時 |
| 本番の認証設定 | `ghcr.io/zli-uoa/zoo2-frontend` | `oidc-<ビルド元SHA>-<SHA256>`。本番 frontend の新規ビルド時 |
| Preview のベースライン | `ghcr.io/zli-uoa/zoo2-preview-<component>` | `<SHA>`。frontend は開発用認証でビルドした `preview-<SHA>` |
| PR の Preview | `ghcr.io/zli-uoa/zoo2-preview-<component>` | `pr-<番号>-<head SHA>` |

コンポーネントは frontend、backend、migrate、sfu-bridge、zoobot です。イメージは `linux/amd64` 用です。

main の公開では、コンポーネントごとに前回発行したリリースタグのコミットから差分を調べます。未昇格の SHA や `latest` は差分の起点にしません。backend と migrate のどちらかに変更があれば両方に同じリリース番号を付け、migrate を最後に公開します。対象外のパッケージにはタグを付けません。

昇格対象ごとに、最新の正式版と直近15件までの未昇格ビルドを本番パッケージから探します。ビルド元が main の祖先で、対象の入力に差分がなく、対応する Preview ベースラインも残っていれば、本番 digest を直接昇格します。frontend は公開 OIDC 変数6件のハッシュを `oidc-<ビルド元SHA>-<SHA256>` タグで照合します。Preview frontend は開発用認証の別イメージです。他の Preview は本番と同じ digest を確認します。初回、差分が不明な場合、候補がない場合は従来のビルド経路を使います。同一 SHA の既存タグは上書きしません。既存 frontend の利用時と昇格直前に、ビルド元 SHA と現在の OIDC 設定のタグが同じ digest にあることを確認します。再試行で設定が変わった場合や照合できない場合は公開を止めます。設定を確認し、新しいコミットで公開してください。API の権限エラーでは公開を止めます。

再利用した digest の40桁のタグ、OCI revision、画面のビルド表示はビルド元のままです。昇格先が異なる場合は `commit-1.0.<実行番号>-<昇格先SHA>` を追加します。Flux 通知と次回の差分計算には昇格先を使い、PR と清掃ではビルド元の Preview を参照します。

本体の各イメージには、リリースタグを公開する前に `plan-1.0.<実行番号>-<対象一覧>` を付けます。例えば frontend と DB 関連の変更なら `plan-1.0.123-frontend_backend_migrate` です。対象は frontend、backend、migrate、sfu-bridge の順に並べ、独自の DB を持つ zoobot は除きます。公開途中で失敗したときは、同じ実行の失敗ジョブを再試行します。同じ SHA で新たに `workflow_dispatch` を起動して本体の未公開分を公開する場合は、その SHA で先に公開した本体イメージにも新しい実行番号のタグを付けます。これにより Flux がまだ古い digest を使っている間は配備成功を保留できます。[配備結果の記録](flux-status.md)でこのタグを使います。

Flux は本番パッケージごとに最新のリリースタグを引き、digest で配備します。migrate と backend のタグがそろってから migration を実行し、その成功後に backend、dispatcher、slack-worker を更新します。frontend、sfu-bridge、zoobot のタグは、それぞれの変更時に進みます。[zoo2-infra の配備手順](https://github.com/Zli-UoA/zoo2-infra/blob/main/docs/zoo2-app.md)

PR では同一リポジトリの `preview` ラベル付きの Ready PR だけを対象にし、Dependabot は除外します。変更があったコンポーネントをビルドし、変更がないものには公開済みの Preview ベースラインから PR タグを付けます。すべてのビルドが成功してからタグを付け、migrate を最後にします。別名の元には不変の SHA タグを使います。fork の PR は公開対象外です。[Preview の使い方](preview-environments.md)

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

### GHCR の権限

1. GitHub Settings → Environments で `production-images` を作成し、Deployment branches and tags を Selected branches and tags に設定します。許可するブランチは `main` のみです。自動配備のため Required reviewers は設定しません。
2. 同 Environment に `GHCR_PRODUCTION_USER`（変数）と `GHCR_PRODUCTION_TOKEN`（Secret）を設定します。5つの本番パッケージへの Write 権限を持つ専用アカウントと、`write:packages` の classic PAT を使います。両方が未設定の間は、main の公開に `github.actor` と `GITHUB_TOKEN` を使います。片方だけ設定されている場合は公開を止めます。
3. 本番の5パッケージでリポジトリからの権限継承を無効にし、Manage Actions access の `Zli-UoA/zoo2` を Read にします。Preview の5パッケージでは同リポジトリに Admin を付けます。Preview のビルドと公開には `GITHUB_TOKEN` の Write、古い Preview の削除には Admin が必要です。[GHCR のパッケージ権限](https://docs.github.com/en/packages/learn-github-packages/configuring-a-packages-access-control-and-visibility)
4. 本番も自動掃除する場合は、同 Environment に Admin 権限の専用アカウントを `GHCR_PRODUCTION_CLEANUP_USER`（変数）、`read:packages` と `delete:packages` の classic PAT を `GHCR_PRODUCTION_CLEANUP_TOKEN`（Secret）として登録します。未設定の場合は本番の掃除だけをスキップします。公開用の資格情報に削除権限は要りません。

## Phase 0 の切り替え

切り替え中はほかの main マージ、Preview ラベルの追加、ラベル付き PR への push を保留します。実行中の旧 `Publish images` が終わってから上記の権限設定を反映します。既存の本番タグと Preview タグは切り替えが終わるまで保持してください。専用の資格情報がまだない場合は、従来の GHCR 書き込み権限を維持したまま zoo2 を先にマージできます。main が `GITHUB_TOKEN` で初回公開できたことを確認し、専用の変数と Secret をそろえて設定してから、本番パッケージの権限継承を外して Actions access を Read にします。本番への書き込み権限の分離は、この権限変更によって有効になります。

ラベル付き PR の現在の head について、旧パッケージにある PR タグを新パッケージへ事前にコピーします。GHCR へログイン済みの管理者が、同じタグ名で `docker buildx imagetools create --prefer-index=false -t ghcr.io/zli-uoa/zoo2-preview-<component>:<tag> ghcr.io/zli-uoa/zoo2-<component>:<tag>` を実行します。既に新パッケージにタグがある場合はコピーを省きます。各 PR で frontend、backend、migrate のタグがそろっていることを確認します。sfu-bridge と zoobot にも同じタグをコピーします。

`zoo2-preview-ghcr` の資格情報で新パッケージを pull でき、`zoo2-ghcr-read` で本番5パッケージのタグを取得できることを確認します。資格情報を更新する場合は zoo2-infra の Git 管理に移し、sops で暗号化します。

推奨順序は、zoo2 を先にマージし、main の `Publish images` で全パッケージの初回公開を確認してから zoo2-infra をマージする順です。事前コピー済みなら逆順も可能です。旧 CI が公開した各コンポーネントの最新 `0.0.N` が同じリリースを指すことを確かめてから zoo2-infra を先にマージすると、Flux はその digest を使い、zoo2 の初回公開後に `1.0.N` へ移ります。どちらの順序でも、本番と既存 Preview の pull と Ready を確認してから保留を解除します。

切り替え後、frontend のみを変更したときは frontend の本番 digest だけが進みます。初回の切り替えでは、タグ参照から digest 参照に変わるため、既存の Pod が一度入れ替わります。zoobot は Recreate で入れ替わります。

## 保持ルールと運用

本番のリリースタグ付きイメージは、稼働中の Pod や切り戻しが digest を参照するため保持します。本番ではリリース済みのバージョンを世代数に含めず、未リリースの main ビルドを15世代保持します。Preview のベースラインも15世代を保持します。公開済みの本番リリースに対応する Preview ベースラインと、main の head のイメージも保持します。

[infra #262](https://github.com/Zli-UoA/zoo2-infra/pull/262) と [#263](https://github.com/Zli-UoA/zoo2-infra/pull/263) で個別に固定する backend は正式版タグがないため、`.github/scripts/image-cleanup.mjs` の `productionPins` で digest を指定します。15世代を超えても OCI index と参照先を再帰的に保持し、参照先が読めない場合はそのパッケージの削除を開始しません。Slack と Dispatcher の両方で固定を解除し、切り戻しや復旧にも不要と確認した後に限り、別 PR で一覧から外してください。解除後は dry run で削除候補を確認します。

`Clean up images` が実行されるのは次の 3 つの場合です。

- PR が閉じられたとき
- 毎日 18:23 UTC（03:23 JST）
- 手動で実行したとき

手動実行の既定値は `dry_run: true` です。`false` にする前に Actions のサマリを確認してください。PR が閉じられたときと定期実行では、削除候補を自動で削除します。

- 開いている PR については、コンポーネントごとに新しい順に 2 バージョンを保持します。PR の現在の head SHA に一致するイメージは、古いコミットに force-push で戻した場合でも必ず保持します。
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
| 本番の公開（`Publish images`） | `ghcr-images-<ref>`（main では `ghcr-images-refs/heads/main`） |
| Preview の公開（`Publish images`） | `ghcr-images-pr-<番号>` |
| Preview のラベル操作と公開依頼（`Preview label`） | `preview-label-<番号>` |
| クリーンアップ（`Clean up images`） | `ghcr-cleanup` |

各グループ内では `queue: max`（待機は最大100件）で直列に実行します。新しい依頼が来ても実行中の公開を取り消さず、push が逆順で届いても新しい実行が待機から消えないようにします。main の本番公開では checkout 前に最新 HEAD と照合し、古い実行はそこで終了します。手動起動で本番を対象にする場合は main を選び、Preview の入力2件を空にしてください。

Preview の公開は main 上の `workflow_dispatch` で起動するため、PR の Checks には表示されません。[Actions の Publish images](https://github.com/Zli-UoA/zoo2/actions/workflows/cd-images.yaml) で対象の PR 番号と head SHA に対応する実行を確認してください。

計画時に main が進んでいれば何も作りません。ビルド中に進んだ場合は昇格前に止め、SHA タグを次回の候補に残します。昇格開始後は最後まで公開します。失敗したら失敗ジョブを再試行してください。main が進んだ場合や、新しい正式版が既にある場合は古い実行を昇格させません。必要なら現在の main で手動起動してください。途中まで公開した計画の対象も次の計画に含めます。

定期クリーンアップは、`Publish images` の実行中に候補の削除を次回へ回します。PR が閉じられたときは、その PR だけに付いたタグを削除し、タグなしの候補は次回へ回します。削除の直前にはタグや PR の状態を確認し直します。

### ビルドキャッシュ

- Buildx は、コンポーネントごとに分けた GitHub Actions のレイヤーキャッシュを使います。
- backend はこれに加えて、`actions/cache` と `buildkit-cache-dance` で Cargo の registry・git・target のキャッシュマウントを復元します。
- このキャッシュのキーは `Cargo.lock` と backend の Dockerfile のハッシュなので、依存関係の組み合わせごとに 1 回だけ保存されます。キーが完全一致しなければ、直前の依存関係のキャッシュを restore-keys で復元してからビルドします。完全一致した場合は抽出も保存もせず、リポジトリのキャッシュ上限 10 GB に収まるようにしています。
- リリースビルドの実行ファイルは、target のキャッシュマウントから取り出したあとで Distroless ステージにコピーします。
- ローカルの target ディレクトリと環境変数ファイルは、backend のビルドコンテキストから除外しています。

## 検証と受け入れ

公開計画、Preview ラベル、保持ルール、Flux 通知のテストを次のコマンドで実行します。

```sh
node --test .github/scripts/images.test.mjs .github/scripts/preview-label.test.mjs .github/scripts/flux-status.test.mjs
actionlint -ignore "unexpected key \"queue\" for \"concurrency\" section"
```

切り替え後は frontend のみの変更で本番の frontend だけが更新され、PR のタグは5つとも Preview パッケージから取得できることを確認します。クリーンアップは最初に dry run で実行し、稼働中のイメージと OCI index の参照先が残ることを確認します。

参考資料は [GitHub のパッケージ削除](https://docs.github.com/en/packages/learn-github-packages/deleting-and-restoring-a-package)、[Docker の GitHub Actions キャッシュ](https://docs.docker.com/build/ci/github-actions/cache/)、[GitHub Actions の concurrency のキュー](https://docs.github.com/en/actions/how-tos/write-workflows/choose-when-workflows-run/control-workflow-concurrency)です。
