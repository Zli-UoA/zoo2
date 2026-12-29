# CI の画像を PR に貼る

CI が撮った画像の成果物から、main と違う画像を PR のコメントに貼ります。手元で撮って PR 本文に手で貼る代わりに使います。実装は `.github/workflows/pr-images.yaml` と `.github/scripts/pr-images.mjs`、設定は `.github/pr-images.json` です。

## 対象

| source | 成果物 | 撮影 | 比較元（main の push） |
| --- | --- | --- | --- |
| `android` | `zoo-android-test-reports`（`ui-preview/build/reports/android-ui/` と `androidApp/build/reports/ui/`） | `ci-android.yaml` | `CI Android` |
| `ios` | `zoo-ios-screenshots` | `ci-ios.yaml` の `capture`（シミュレーター。`ios/Scripts/capture-screens.sh`） | `ci-ios.yaml` の main push のうち、最新の適格な撮影成果物（`zoo-ios-screenshots-<試行番号>`） |
| `web` | `zoo-web-screenshots` | `ci-frontend.yaml` の `storybook-test`（ビルドした Storybook の `Pages/*` を Playwright の chromium で撮る。`frontend/scripts/capture-storybook-screens.mjs`） | `ci-frontend.yaml`（`baselineWorkflow`） |

Web の PR の実行は `pr-ci.yaml`（`name: CI`）が `ci-frontend.yaml` を呼ぶので、source の `workflow` は `CI` です。`CI` は main の push では動かないため、比較元は `baselineWorkflow`（`ci-frontend.yaml`）の main への push から探します。Web の画像は固定データの Story だけから撮るので、バックエンドは要りません。従来の画像名は `SCREENS` に残し、登録した Story が見つからないときは失敗します。

## 動き

1. 対象の workflow（`CI Android`、`iOSビルド環境の検証`、`CI`）が PR で終わると、`workflow_run` で `PR images` の `publish` が起動します。
2. その実行の成果物を zip のまま読み、設定の `paths` の下の PNG を取り出します。
3. PR の実行より前に始まった、既定ブランチへの push のうち、有効期限内の撮影成果物を持つ最新の実行を比較元にします。Android と Web は成功した実行を対象にします。iOS は成功または失敗で完了した実行ごとに、最新の試行から順に撮影成果物を探します。失敗したジョブだけを再実行した場合、同じ実行の前の試行で撮影した画像を使えます。再実行で撮影に成功した場合は、新しい画像を優先します。試行番号がない旧形式の成果物は、再実行していない場合に使います。成果物が見つかるまで、実行一覧を最大5ページ（1ページ10件、計50件）探します。PR の実行は main とのマージ結果を撮るためです。SHA-256 が違う画像は画素も比べ、変更・追加・削除・変更なしに分けます。比較元が見つからないときは、すべてを追加として扱います。どちらかで PNG でないか、大きさの上限を超えた画像は「比較対象外」として名前だけを出し、変更・追加・削除には数えません。比較対象外の画像だけがある場合も、コメントで名前を伝えます。撮影の実行が成功していない（テストの失敗など）ときは、撮影が途中で止まった可能性があるため、削除は判定せず、件数を「未判定」と表示します。撮影できた画像に差分がなくても「main との差分はありません」とは書かず、判定したのが撮影できた画像だけであることを示します。
4. 変更と追加の画像を、上限（`maxImages`、40 枚）まで `ci-pr-images` ブランチの `pr/<PR番号>/<source>/<日付>-<実行ID>-<試行>/` に置きます。変更は main の画像（`before/`）も置きます。
5. PR に1つのコメント（`<!-- pr-images -->` の付いた `github-actions[bot]` のコメント）を作り、以後の実行はそのコメントを更新します。コメントは source ごとの区切り（`<!-- pr-images:<key>:start -->` 〜 `end`）を持ち、実行した source の部分だけを置き換えます。
6. PR 本文の末尾にテンプレートどおりの「CI の画像」の欄（`<!-- pr-images-link:start -->` 〜 `end`、`.github/pull_request_template.md` の末尾）があれば、その中をコメントへのリンクに置き換えます。コードフェンス内の例は除外し、欄内がテンプレートの案内文か既存のリンクの場合だけ更新します。印は単独の行にあるものだけを数え、開始と終了が1組に決まらない本文と、欄のない本文（テンプレートを使う前の PR など）は変えません。画像のコメントを貼らなかったとき（main と同じ画像だけのとき）は、リンクも入りません。リンクの更新に失敗しても、貼った画像は有効なままで、警告だけを出します。
7. コメントを書き換えたあとで、同じ PR・同じ source の前の実行の画像を消します。途中で失敗しても、コメントが参照する画像は残ります。

差分も比較対象外の画像もなく、まだコメントがない PR には、何もしません。前に貼った PR で差分がなくなったら、その部分を「差分はありません」に更新します。

単独ビューア専用ファイルや Web 専用翻訳キーだけの変更で Android の撮影を省いた場合、既存の Android 欄に省略を表示し、前の実行の Android 画像を取り除きます。辞書検査だけのレポートは `zoo-android-dictionary-test-reports` に保存します。画像を収録していない main の成果物は比較元から外し、条件を満たす直近の撮影済み実行と比較します。

iOS は PR を更新するたびに Ubuntu で撮影の要否を調べます。PR から iOS の変更がなくなった場合も、その試行の `zoo-ios-captures-skipped-<試行番号>` を使い、既存の iOS 欄に省略を表示して前の画像を取り除きます。

`ci-pr-images` ブランチは、main と共通の履歴を持たない（orphan）ブランチです。画像は `https://github.com/<owner>/<repo>/blob/ci-pr-images/<path>?raw=true` で直接参照します。パスは実行ごとに変わるので、古い画像のキャッシュは表示されません。

## 掃除

`cleanup` は、先に対象の PR のコメントを書き換え、書き換えられた PR の画像だけを消します。コメントの更新に失敗した PR の画像は残し、job を失敗にします。再実行か次の日次の掃除が、残ったパスからやり直します。そのうえで、ブランチを親のない1つのコミットに作り直します（強制更新）。古いコミットから消した画像を参照しなくなるので、ブランチの容量は、今置いている画像の分に収まります。

- 毎日（`schedule`）: 最後に貼ってから `retentionDays`（14 日）を過ぎた画像を消します。保存の起点には publish 開始からジョブの制限時間（10 分）を足した日の翌 0 時（UTC）を使います。14 日が経過すると削除対象になり、その後の掃除で削除します。PR を閉じただけでは消しません（閉じた PR の画像も、14 日は見られます）。実行ごとに期限を判定し、その画像を参照する欄だけを更新します。PR が開いている場合は最新コミットの CI を再実行して再撮影できます。
- 手動（`workflow_dispatch`）: 既定は `dry_run` で、消す対象をログに出すだけです。

`publish` と `cleanup` は同じ concurrency group（`pr-images-branch`、`queue: max`）で直列にし、取り消しません。強制更新の掃除と画像の追加が競合して、画像を失わないようにするためです。

## 安全のための設計

`workflow_run` は、PR からの実行でも書き込みのできるトークンで、既定ブランチの workflow を実行します。そこで次のようにしています。

- 既定ブランチの `.github` だけを `persist-credentials: false` で checkout し、そのスクリプトだけを実行します。PR のコードは checkout も実行もしません。依存のインストールやビルドもしません。
- 成果物は PR のコードが作ったデータとして扱います。zip は自前の読み取り（`readZip`）で、設定の `paths` の下の、英数字・`._-` だけの名前の PNG（先頭のバイトを確認）だけを取り出します。暗号化・ZIP64・未知の圧縮方式は拒否し、1 枚の大きさ（`maxImageBytes`）、合計（`maxTotalImageBytes`）、成果物の大きさ（`maxArtifactBytes`）に上限を置きます。展開は central directory の大きさを上限にして、zip bomb を止めます。
- fork の PR（`head_repository` が別のリポジトリ）と、PR 以外の実行、取り消し・スキップされた実行では、何もしません。Dependabot の実行のように書き込めないトークンでは、403 を警告に出して何もしません。レート制限の 403（`x-ratelimit-remaining: 0`、`retry-after`、メッセージの rate limit）は、権限不足として扱わず、job を失敗にします。再実行が必要なことが分かるようにするためです。
- 実行の head と PR の今の head が違う（あとから push された）とき、PR が閉じているときは貼りません。新しい実行が貼ります。
- 権限は job ごとに最小にします。`publish` は `actions: read`（成果物の読み取り）、`contents: write`（画像のブランチ）、`pull-requests: write`（コメントと、PR 本文のリンクの欄）、`cleanup` は `contents: write` と `pull-requests: write` です。

PR のコードを変えた `pull_request` の job（`test`）は、権限 `contents: read` だけで、スクリプトのテストを実行します。

## 対象を増やす

`.github/pr-images.json` の `sources` に足し、`pr-images.yaml` の `workflow_run.workflows` にも同じ workflow 名を足します（`pr-images.test.mjs` が一致を検査します）。

```json
{
  "key": "ios",
  "label": "iOS",
  "workflow": "<workflow の name>",
  "artifact": "<成果物の名前>",
  "paths": ["<成果物の中の PNG のディレクトリ>/"]
}
```

比較元を作るため、その workflow は既定ブランチへの push でも同じ成果物を出す必要があります。PR の実行が呼び出し側の workflow に属するときは、`baselineWorkflow` に比較元の workflow ファイル名を書きます。`paths` は成果物の zip の中のパスです。PNG だけを `path: dir/*.png` で上げた成果物は、画像が zip の直下に入るので、`paths` は `[""]`（成果物の直下）にします。`actions/upload-artifact` は、指定したパスに共通する親ディレクトリを取り除いて保存します。

## 検証

`node --test .github/scripts/pr-images.test.mjs` で、zip の読み取り、差分、コメントの更新、ブランチの更新と掃除を、偽の GitHub API で確かめます。

## 画面を追加するときの設計

固定データで各画面を単独で開けるようにします。iOS は DEBUG 限定の初期遷移と UI テストの撮影一覧、Web は Storybook の Pages、Android は Gradle が自動で見つける撮影テストを使います。新しい画面を追加したのに撮影側の変更がない場合は PR で警告します。部品との区別や既存テストの範囲はファイル名だけでは判定できないため、警告でマージは止めません。

3 種類とも画像の再圧縮や微細な描画差を無視するため、差がある画素が全体の 0.1% 未満なら同じとみなします。小さなアイコンなど、この面積に満たない変更も表示されないことがあります。特権ジョブに外部依存を増やさず、Node 標準の zlib で撮影に使う形式だけを展開します。

非インターレースの 8 bit RGB または RGBA を扱い、どれか 1 成分でも違う画素を 1 個と数えます。辺は 8192 以下、面積は 800 万画素以下、チャンクは 4096 以下、比較 1 回の展開量は全ペア合計 2 GiB 以下です。寸法や成分数が違う場合、上限超過、未対応形式、デコード失敗は変更扱いです。コメントの上限は従来どおり 40 枚です。

- Web は固定データの `Pages/*` を追加します。未登録のタイトルごとに Default、なければ index の先頭を撮影します。既存タイトルの新画面や別状態は Story に `tags: ["capture"]` を付けてください。画像名は Story ID です。自動選択した Story は描画前に globals.viewport と parameters.viewport.options の寸法を反映します。従来の 12 枚は比較元の寸法を維持します。
- Android は `ui-preview` の `IosParitySamplesTest` などにならい、固定データを表示して描画を待ち、固有の名前で PNG を保存するテストを追加します。アプリの入口を使う画面は `androidApp` の `SignInLocaleCaptureTest`、画面間の操作は `shell` の `SettingsChildRailCaptureTest` が例です。撮影するモジュールは [modules.json](../frontend-compose/gradle/modules.json) で `captures` を有効にします。CI は各モジュールの `build/reports/ui/` の PNG を `androidApp/build/reports/ui/` に集めます。ほかの撮影テストとファイル名が重ならないようにしてください。
- iOS は [撮影手順](../ios/README.md) に従います。例えば #1053 の ZAP は `ProfileView` が `NativeChatClient` のときだけカタログを開くため、プレビュー用に一覧データを注入し、通信を開始せず同じ一覧を開けるようにします。`09-zap-catalog` でその状態を選び、固定アプリ名が現れるまで待ちます。Web の `Pages/Zap` は Catalog が先頭なら自動対象です。Android は `ZapDialog` を固定データで開く撮影テストを追加します。

警告は読み取り専用の PR ジョブで追加行を調べます。View、Screen、Dialog などの命名や撮影コードの有無を手掛かりにするため、同じ PR の別画面の撮影追加で警告が消えることがあります。撮影した画像は各 CI の成果物で確認してください。
