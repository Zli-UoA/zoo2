# Storybook の PR プレビュー

同じリポジトリ内のレビュー可能な PR に `storybook` ラベルが付くと、
`Storybook Preview` ワークフローが Storybook をビルドして Cloudflare Pages に公開します。
ラベルが付いている間は、push するたびにプレビューを更新します。
fork からの PR、draft PR、Dependabot PR は公開対象外です。
同じリポジトリ内の PR が draft になった場合や Dependabot PR にラベルが付いた場合は、
ワークフローがラベルを外します。

Storybook の表示やビルドに関わる変更があれば、PR の作成時、再オープン時、
レビュー可能にしたとき、または対象の変更を初めて push したときに、ラベルが自動で付きます。
対象は `frontend/` 内の Story、Storybook 設定、アプリのソース、静的ファイル、
ビルド用ファイル、依存関係の設定などです。Android 専用のファイル、テスト、Playwright の設定、
`frontend/README.md`、`frontend/.storybook/coverage.json` は対象外です。
PR の変更ファイルが3,000件以上の場合は、GitHub API の一覧に含まれない変更の見落としを防ぐため、
対象として扱います。

対象ファイルの変更がない PR でも、公開できる状態であれば手動でラベルを付けて公開できます。
手動でラベルを外した後は、push しても自動で付き直しません。PR を再オープンするか
レビュー可能に戻すと、変更内容を再判定します。push 前の差分が300件以上ある場合や
差分を取得できない場合に公開したいときは、手動でラベルを付けてください。

PR のデプロイ欄に表示される `storybook-pr-<PR番号>` のリンク、または
Actions の実行サマリーの `PR preview` から開けます。
`https://pr-<PR番号>.<プロジェクト名>.pages.dev` は PR ごとに固定で、
更新時に最新の成功したデプロイへ切り替わります。`This deployment` は
その実行で公開した内容の固定 URL です。ビルド・デプロイに失敗した場合は、
前回成功時のプレビューが残るため、Actions の結果も確認してください。

ビルドはラベル管理のワークフローが指定した PR の head SHA を checkout し、同じ SHA を
Cloudflare のデプロイ情報に記録します。base と合成した merge commit は使いません。
PR ごとのデプロイは同時に1件だけ実行し、実行中・待機中のデプロイを新しい実行で
キャンセルしません（最大100件まで待機）。公開直前に GitHub API で PR の最新 head と
ビルド対象 SHA を照合します。SHA が一致しない場合や、PR が閉じた、draft になった、
ラベルが外れた場合は公開をスキップします。
照合後に新しい push が来た場合は、進行中の公開が終わってから後続の実行が
照合・公開します。古い実行を後から再実行しても、公開済みの新しい内容を巻き戻しません。

## 初回設定

1. Cloudflare Pages に **Direct Upload** のプロジェクトを作成します。
   例としてプロジェクト名を `zoo2-storybook`、production branch を `main` にします。
   CLI なら `npx wrangler@4 pages project create zoo2-storybook --production-branch=main`
   で作成できます。Git 連携による自動ビルドは設定しません。
2. Cloudflare API Token を作成します。権限は対象アカウントの
   **Account / Cloudflare Pages / Edit** に限定します。この権限は、指定した
   プロジェクトだけでなく対象アカウント内の他の Pages プロジェクトにも及びます。
   他の Pages プロジェクトへの影響を分離するには、専用アカウントを使ってください。
3. GitHub リポジトリの Settings → Secrets and variables → Actions に次を登録します。

| 種別 | 名前 | 値 |
| --- | --- | --- |
| Secret | `CLOUDFLARE_API_TOKEN` | 作成した API Token |
| Secret | `CLOUDFLARE_ACCOUNT_ID` | Pages プロジェクトを置いたアカウント ID |
| Variable | `CLOUDFLARE_PAGES_PROJECT_NAME` | Pages のプロジェクト名（例: `zoo2-storybook`） |

これらは PR ごとの GitHub Environment ではなく、リポジトリに登録します。
未設定ならデプロイジョブが設定名を表示して失敗します。
ワークフローをデフォルトブランチへ反映した後、同じリポジトリで対象ファイルを変更する
レビュー可能な PR を作成するか、既存のレビュー可能な PR に `storybook` ラベルを付け、
公開 URL で Storybook を確認してください。

## 配信と運用

- `pnpm build-storybook` の生成物だけを配信します。Storybook のモック API を
  使用するため、バックエンドや本番ログインの設定は不要です。
- ラベル管理のワークフローは `pull_request_target` で動き、デフォルトブランチのコードだけを
  checkout します。ラベルの付与・解除には `pull-requests: write` を使います。
  対象の PR を確認した後、デフォルトブランチの公開ワークフローを起動します。
- Storybook は GitHub-hosted Ubuntu でビルドし、別の使い捨てランナーでデプロイします。
  Cloudflare の認証情報を持つジョブが PR から受け取るのはビルド済みの静的ファイルだけです。
- ダウンロードした生成物の直下から `_worker.js`（ディレクトリの場合も含む）、
  `_headers`、`_redirects`、`_routes.json` を除去し、PR が指定した Pages Functions
  やヘッダー・ルーティング設定を有効にしません。
- このプレビュー専用の Pages プロジェクトには、production・preview ともに
  Secrets・環境変数や KV / R2 / D1 などのバインディングを設定しないでください。
  公開するブラウザ用 JavaScript は PR の作成者が制御できるため、本番アプリと
  Cookie を共有するドメインも使わないでください。
- Storybook プレビューは `automerge-gate` の集約対象から除外しています。
  プレビューの失敗や待機は自動マージを止めません。既存のフロントエンド CI にある
  Storybook のテスト・ビルドは引き続き集約対象です。
- このワークフローでは `main` の production デプロイは作成しません。
  Pages の production branch を `pr-<PR番号>` に設定しないでください。
- プレビューは公開 URL です。Story や fixture には公開可能なデータを使ってください。
- ラベルを外した場合や PR を閉じた場合も、既存の Pages デプロイと GitHub Environment は残ります。
  不要になったプレビューの削除手順は後述します。

## 再実行時に生成物が見つからない場合

ビルド生成物の保存期間は7日です。`Artifact not found for name: storybook-preview`
で失敗した場合、保存期限が切れているか、生成物が削除されています。
PR の現在の head SHA と一致する最新実行を選び、Actions の **Re-run all jobs**
でビルドから再実行するか、PR に push して
生成物を作り直してください。**Re-run failed jobs** だけでは成功済みの
ビルドが再実行されないため、生成物は復元されません。
古い SHA の実行は、生成物を作り直しても公開直前の照合でスキップされます。
この照合を導入する前のワークフロー実行は再実行しないでください。再実行は当時の
ワークフロー定義を使うため、今回追加した照合や直列化は適用されません。

## PR を閉じた後のプレビュー削除

Pages の画面ではブランチの最新デプロイを削除できない場合があります。
固定 URL の alias を持つ preview は、[Cloudflare の削除 API](https://developers.cloudflare.com/api/resources/pages/subresources/projects/subresources/deployments/methods/delete/)
の `force=true` を指定して削除します。対象 PR が閉じており、進行中・待機中の
デプロイがないことを確認してから、対象プロジェクトのデプロイ一覧で
`pr-<PR番号>` の preview の deployment ID を特定してください。

`DELETE /accounts/{account_id}/pages/projects/{project_name}/deployments/{deployment_id}?force=true`
に Pages Edit 権限の API Token で認証してリクエストします。対象 PR に属する
preview だけを削除し、production や他の PR のデプロイは削除しないでください。
削除後は固定 URL と各デプロイ URL が Storybook を返さないことを確認し、GitHub の
Settings → Environments から対応する `storybook-pr-<PR番号>` も削除します。
この手順は API の仕様に基づきます。実際のプロジェクトでの削除は未検証です。

Storybook は React を対象に公開します。Compose for Web の実験終了に伴い、Kotlin の Storybook 登録は対象外です。Compose for Android に廃止予定はなく、開発・検証・配布を継続します。Android の検証手順は [Android 版](android.md) を参照してください。
