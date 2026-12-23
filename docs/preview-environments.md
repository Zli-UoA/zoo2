# PR Preview Environment

`preview` ラベルを付けた PR ごとに、site1 の `zoo2-pr-<番号>` Namespace に検証環境を作ります。公開 URL は `https://zoo2-pr-<番号>.<domain>` です。旧ステージング構成の廃止は [#104](https://github.com/Zli-UoA/zoo2/issues/104) で扱い、今回の変更では維持します。

## 使い方

1. 同じリポジトリのブランチから、draft ではない PR を作ります。frontend を変更した場合は `Preview label` が `preview` ラベルを自動で付けます。draft の PR は、ready for review にした時点で判定します。
2. [Actions の Publish images](https://github.com/Zli-UoA/zoo2/actions/workflows/cd-images.yaml) で対象の PR 番号と head SHA の公開結果を確認します。手動でラベルを付けた場合も、公開は main 上の `workflow_dispatch` で起動するため、PR の Checks には表示されません。イメージの公開が完了すると、1分ほどで配備が始まります。
3. 準備ができると、PR に URL 付きのコメントと head SHA の commit status が付きます。コメントは作り直さずに更新されます。
4. push すると、新しい head SHA のイメージで更新されます。
5. PR を close するか、`preview` ラベルを外すと環境は削除されます。PR を draft に戻した場合も、ワークフローがラベルを外します。

ラベルが自動で付くのは、frontend に影響する変更（`frontend/`、`infra/Dockerfile-frontend-deploy*`、`infra/frontend-nginx.conf`、`infra/csp-hashes.mjs`、`infra/frontend-entrypoint.sh`）を含む PR だけです。backend・migrate だけ、ビルド用の共有ファイル（`.github/scripts/` など）だけを変更する PR には付けません。Preview が必要なら手でラベルを付けてください。ラベルがなければ runner 選択、ビルド、タグの公開を省きます。変更ファイルが3000件以上の PR は、見落としを避けるため付けます。

ドキュメントなどだけを変更する PR（frontend・backend・migrate のイメージに影響するファイルを含まない PR）には、`Publish images` もイメージのタグを付けません。Preview 環境は作られず、環境数の枠も使いません。手でラベルを付けても、イメージが発行されないので配備されません。この PR に最初の frontend の変更を含む push をした時点で、ラベルが付きます。ただし、push 前の差分が300ファイル以上ある PR では自動で付きません。GitHub の Compare API が300件までしか返さず、push 前に frontend の変更があったかを確かめられないためです（手で外したラベルを付け直さないよう、すでに対象だったものとして扱います）。この場合は手でラベルを付けてください。

自動で付くのは、frontend の変更を含む PR の opened・reopened・ready_for_review のときと、上の「最初の frontend の変更を含む push」のときだけです。ラベルを手で外した PR には、reopen するか draft から戻すまで付け直しません。fork の PR には付けません。Dependabot の PR も対象外です。ラベルを操作するのは既定ブランチの `pull_request_target` だけです。PR のコードを checkout せず、付与後に現在のラベルと head SHA を再取得します。ラベルがあれば `actions: write` で既定ブランチの `Publish images` を明示的に起動し、PR 番号とその SHA を渡します。`GITHUB_TOKEN` によるラベルの再通知には依存しません。PR のファイルは別ジョブの Docker ビルド用ディレクトリだけに展開し、ラベル操作の権限や本番の資格情報を渡しません。Preview は main のキャッシュを書き換えません。公開計画とタグ付けの直前にラベル、PR の状態、head SHA を再確認します。手動付与と更新が重なった場合も PR ごとに直列化し、5つのタグがそろっていれば再公開を省きます。この仕組みより前から open の PR には自動では付かないので、必要なら手で付けてください。

ラベル操作と公開依頼は `preview-label-<番号>`、Preview の公開は `ghcr-images-pr-<番号>` で、PR ごとに別々に待機します。本番公開の `ghcr-images-<ref>` も含め、各グループ内では `queue: max` で直列に実行します。[同時実行の制御](ghcr-images.md#同時実行の制御)

自動付与や起動に失敗した場合は `Preview label` の失敗ジョブを再実行します。付与前に失敗した場合は再度付与を試み、付与済みの場合は最新の head SHA で公開を依頼します。手動解除の履歴がある場合は再付与しません。公開自体が失敗した場合は `Publish images` の失敗ジョブを再実行します。

ラベルを付けられるのは write 権限と Triage 権限を持つメンバーです。ラベルを付けると PR のコードが共有の DB 認証情報とともにクラスタで動くので、どちらの権限も信頼できるメンバーに限ってください。fork の PR にはラベルを付けないでください。fork の PR はイメージを発行しないため配備に失敗し、上限の枠だけを使います。クラスタ側には fork を除外する条件がありません。同じリポジトリにブランチを push できるのは write 権限を持つメンバーだけなので、自動でラベルを付けても、クラスタでコードを動かせる人の範囲は変わりません。

同時に動かせるのは5環境までです。6件目のラベル付き PR ができると、**作成日が最も古いラベル付き PR の環境が削除されます**（DB も消えます）。判定はラベルを付けた順ではなく、PR を作成した順です。以前の構成のように新しい配備を失敗させて既存の環境を残すことはしません。不要になった環境は、早めにラベルを外してください。対象の frontend 変更には自動でラベルが付くので、対象の PR が6件以上になると、作成日の古い PR から Preview が消えていきます。

## 構成

クラスタ内の Flux Operator が GitHub から PR の一覧を取得し、PR ごとの環境を作る pull 型です。GitHub Actions はクラスタに接続せず、kubeconfig などのデプロイ用資格情報を GitHub に置きません。マニフェストと ResourceSet は `Zli-UoA/zoo2-infra` にあります（[infra 側の説明](https://github.com/Zli-UoA/zoo2-infra/blob/main/docs/preview.md)）。

1. `ResourceSetInputProvider` が `preview` ラベル付きの open PR を1分ごとに取得し、PR 番号と head SHA を `ResourceSet` に渡します。
2. `ResourceSet` が Namespace、Secret、Kustomization を生成します。Kustomization は DB → マイグレーション → seed → アプリの順に、前段の Ready を待って適用されます。
3. Namespace 専用の PostgreSQL 16 Pod を起動します。DB は `emptyDir`、`wal_level=logical`、locale は `C` です。
4. Atlas の Job が完了した後に、管理者と一般ユーザー2人を投入します。既存のユーザーは上書きしません。
5. Electric、backend、frontend を各1 replica で起動し、Ready になると PR に通知します。

各コンポーネントは `ghcr.io/zli-uoa/zoo2-preview-<component>:pr-<番号>-<head SHA>` を使います。`Publish images` は変更があるコンポーネントをビルドし、変更がない場合は公開済みの Preview ベースラインに同じ PR タグを付けます。すべてのビルドが成功してからタグを付け、migrate を最後にします。[GHCR イメージ](ghcr-images.md)

push で head SHA が変わると、マイグレーションを実行し、その完了後にアプリを更新します。マイグレーション中も古いアプリは動き続けます。

## 導入時の設定

1. main の `Publish images` を成功させ、`latest` を昇格させます。
2. リポジトリに `preview` ラベルを作成します。
3. infra の手順に従い、flux-system に Secret を作成してから infra の変更をマージします。GitHub のトークンは `Zli-UoA/zoo2` に限定した fine-grained token で、Pull requests と Commit statuses の read/write、Contents の read を付けます。

push 型だった以前の構成から移行する場合は、先に `PREVIEW_ENABLED` を外し、残っている `zoo2-pr-*` Namespace を削除します。その後、次の設定を削除します。

| 設定先 | 名前 |
| --- | --- |
| Repository variable | `PREVIEW_ENABLED`、`PREVIEW_DOMAIN`、`PREVIEW_RUNNER_LABELS` |
| Environment `preview-site1` の variable | `PREVIEW_INFRA_REF`、`PREVIEW_ACCESS_READY` |
| Environment `preview-site1` の secret | `PREVIEW_INFRA_READ_TOKEN`、`PREVIEW_KUBECONFIG`、`PREVIEW_GHCR_DOCKERCONFIGJSON` |

最後に Environment `preview-site1` 自体を削除します。

## 公開経路と認証

Cloudflare の `*.<domain>` を site1 の Tunnel へ向け、Tunnel の転送先を `http://traefik.kube-system.svc.cluster.local:80` にします。必要なら `CNAME * -> <TUNNEL-ID>.cfargotunnel.com` を Proxied で追加します。`*.preview.<domain>` や `pr-*.<domain>` は使いません。

Preview は `DEV_AUTH_ENABLED=true` で動作します。Cloudflare Access でワイルドカードを組織メンバーに限定し、本番ホストだけを別ポリシーで扱います。未認証ブラウザが画面・API に到達できないことを確認してから、`preview` ラベルの運用を始めてください。

画面右下の「Preview ユーザー」で管理者・一般ユーザーを切り替えます。選択はタブ単位の `sessionStorage` に保存し、再読み込みで REST と Shape の `X-Dev-User` をまとめて切り替えます。`VITE_PREVIEW_AUTH=true` のビルドだけに表示し、OIDC が設定されている場合は有効にしません。

Ingress は `/api` と `/api/*` を backend、それ以外を frontend に転送します。`X-Dev-User` を保持し、API の private-response、long-poll transport、SSE の即時フラッシュを維持します。

NetworkPolicy は同じ Namespace 内、Traefik からの frontend/backend 接続、CoreDNS への問い合わせだけを許可します。DB と Electric の認証情報は全 Preview で共通です。そのため、クラスタの NetworkPolicy enforcement を有効にし、Preview から本番 DB や他 Preview へ接続できないことを実機で確認してください。

拠点を追加するときも Preview は1拠点にだけ置きます。ワイルドカード用 Tunnel をその拠点に限定し、Preview のない拠点の Traefik に振り分けられない構成にしてください。

## 回収・復旧

PR の close または `preview` ラベルの除去で、Namespace と配下のリソースが削除されます。以前の構成にあった7日の TTL はありません。GHCR の PR イメージは既存の `cd-image-cleanup.yaml` が close 時と日次で回収します。変更のないコンポーネントのタグは main のイメージと同じバージョンに付くため、PR の回収で main のイメージは消えません。GHCR のバージョン単位でしか削除できないので、その `pr-<番号>-<SHA>` タグも PR の close では消えず、main のバージョンが保持世代（15）を外れたときに一緒に削除されます。

イメージの発行より先にラベルを付けた場合、マイグレーションはイメージが発行されるまで待ちます。`Publish images` が成功すれば、時間が経っていても自動で揃います。

DB データは PR の終了やラベルの除去に加え、PostgreSQL Pod の削除やノード喪失でも失われます。永続化や本番データのコピーには使用しません。DB が空になった場合は、`preview` ラベルを外し、環境が削除されたのを確認してから付け直すと作り直せます（すぐに付け直すと何も変わりません）。PostgreSQL コンテナの再起動ではデータを保持します。

マイグレーションや rollout に失敗した場合は、PR の commit status を確認し、infra の手順で Kustomization の状態と Pod・Job のログを確認します。マイグレーション後の失敗でも、自動で古いスキーマには戻しません。

## 検証

自動テストは、イメージタグの計画と別名の元、別名を付けた main のイメージを回収しないこと（このリポジトリ）、ResourceSet の展開結果、適用順、PR 番号と SHA 以外を埋め込まないこと、DB と認証の分離（infra）を検証します。静的な検証だけでは実機の到達性や同期は確認できません。

有効化後に次を実機で確認してください。

- ラベルを付けた PR で Namespace が作られ、Atlas Job と seed が完了した後に3つの Deployment が Ready になり、PR コメントと commit status が付く。
- 未ログインのブラウザは Cloudflare Access で拒否される。
- Preview URL でユーザーを切り替え、チャンネル作成・メッセージ送信・別タブの Shape 同期・権限の差を確認できる。
- backend だけを変更した PR で、backend と migrate が同じ PR の head SHA からビルドされる。frontend の `pr-<番号>-<SHA>` は、公開済みの Preview ベースラインと同じ digest になる。
- push で head SHA が変わると、マイグレーションの後にアプリが更新される。
- ラベルの除去と PR の close で Namespace が消え、GHCR cleanup の後も main のイメージが残る。
- 6件目のラベル付き PR で、作成日が最も古い PR の環境が削除される。ラベルのない PR は配備されない。マイグレーションが失敗するとアプリは更新されない。

クラスタへの適用、Cloudflare Access・Tunnel の変更、実ブラウザでの操作・書き込み・Shape 同期は、この実装作業では未実施です。
