# Zoo NSH のリリースと自動アップデート

最終更新: 2027-01-01。

Zoo の NSH クライアント（`nsh/`、アプリ ID `works.zli.zoo.nsh`）の配布と自動更新の仕組みです。独自の updater は作らず、NSH 標準の `nsh/updater` と `nsh update-manifest` を使います。

## 対象

| 対象 | 配布物 | 更新方法 |
| --- | --- | --- |
| Linux デスクトップ | `Zoo-NSH-<version>-linux-x86_64.tar.gz` | shell 更新と OTA パッケージ |
| Android（サイドロード） | ABI 別の `Zoo-NSH-<version>-android-*.apk` | OTA パッケージ優先、必要時は APK のインストール |
| Web | 静的サイト（既存 Web と同じ nginx の `/nsh/`） | デプロイと Service Worker |
| TUI（`nsh package --target tui`） | `Zoo-NSH-<version>-tui-linux-x86_64.tar.gz` | 手動更新（NSH updater の対象外） |

macOS / Windows / iOS は環境を用意できるまで公開しません。

## バージョンとリリース

- [nsh/nsh.json](../nsh/nsh.json) の `version`（semver）と `build`（正の整数）を上げて main に入れると、`cd-nsh-release.yaml` が `nsh-v<version>` の GitHub Release を作ります。同じタグがすでにある場合は何もしません。
- 公開の前に、`nsh-updater` にある公開済みの `latest.json` の version/build と比べ、version が古い場合や build が下がる・再利用する場合は失敗させます（`reuse_assets` は同じ version/build の再公開だけ許可。初回は比較対象なし）。比較は `version` ジョブだけでなく `release` ジョブでも公開直前に最新の manifest を取得して行うため、古い実行の失敗したジョブだけを再実行しても巻き戻せません。リリースや manifest が存在しないと確認できたときだけ比較を省略し、通信障害などで取得できないときや、取得した manifest がオブジェクトでないときは公開を中止します。
- `build` は shell と OTA パッケージで共通の単調増加カウンターです。下げない・再利用しないでください。
- GitHub の「Latest」は TUI のままにし、NSH のリリースは `--latest=false` で作ります。
- 毎回、同じ version/build で shell 成果物と OTA パッケージ（`.nshpkg`）を作り、1 つの manifest に `platforms` と `package` を両方載せます。
- リリースノートは [nsh/CHANGES.md](../nsh/CHANGES.md)（既定）と [nsh/CHANGES.ja.md](../nsh/CHANGES.ja.md)（日本語）を更新します。
- 手動で検証するときは `workflow_dispatch` の `verify_only` を有効にします。ビルド・署名・manifest 生成だけを行い、Release は公開しません。
- `nsh-v<version>` は作れたが `nsh-updater` への manifest 公開だけが失敗したときは、`workflow_dispatch` の `reuse_assets` を有効にします。既存リリースの成果物をダウンロードし直して manifest だけを再生成・公開し、ビルドは行いません。`verify_only` とは同時に指定できません。

### 成果物の置き場所

- `nsh-v<version>`（版固定リリース）: Linux/TUI の tar.gz、Android の ABI 別 APK、`.nshpkg`、`notes.ja.md`
- `nsh-updater`（固定のプリリリース）: 自動更新が読む `latest.json` と `latest.json.sig`（と notes）
- manifest の archive URL は `nsh-v<version>` を指し、版固定リリースの成果物は後から書き換えません。公開は版固定リリースを先に作り、最後に `nsh-updater` の manifest を差し替えます。

## 鍵

秘密鍵の正本は `zoo2-infra` の sops ファイルです。GitHub Secrets へは `sops decrypt --extract` の出力を `gh secret set --env nsh-release` で登録します。値を画面やファイルに出さないでください。

| 鍵 | zoo2-infra の正本 | GitHub Secrets（Environment `nsh-release`） | アプリ側の公開情報 |
| --- | --- | --- | --- |
| update key | `github/zoo2-nsh/updater-signing-key.sops.yaml` | `NSH_UPDATE_KEY` | `nsh.json` `updater.publicKey`、`nsh/keys/update.pub` |
| OTA release key + cert | `github/zoo2-nsh/ota-release-key.sops.yaml` | `NSH_RELEASE_KEY`、`NSH_RELEASE_CERT` | `nsh/keys/ota-release.pub`（cert の更新用） |
| OTA root key | `github/zoo2-nsh/ota-root-key.sops.yaml` | なし（CI に渡さない） | `nsh.json` `updater.packages.roots`、`nsh/keys/root.pub` |
| Android keystore | `github/zoo2-nsh/android-release-key.sops.yaml` | `NSH_ANDROID_KEYSTORE_BASE64`、`NSH_ANDROID_KEYSTORE_PASSWORD`、`NSH_ANDROID_KEY_ALIAS` | 不要 |

- root の秘密鍵はオフラインのバックアップも保管してください。
- update key と Android keystore を失うと、配った版への更新を出せなくなります。sops の Git 履歴に加えてバックアップを取ってください。
- Android APK は同じ keystore で署名し続けないと、インストール済みアプリを上書き更新できません。現在の APK の証明書 SHA-256 は `13d5b6f2496e66d5d1b89df79ee64e54eee80185a1193197883cf880a14930c6` です。
- release key の証明書は 365 日で切れるので、切れる前に `nsh certify --root root.secret --key release.pub --apps works.zli.zoo.nsh -o release.cert` で更新し、`ota-release-key.sops.yaml` と GitHub Secrets の `NSH_RELEASE_CERT` を更新します。
- update key を替えるときは、新しい公開鍵を入れた shell を旧鍵で署名した manifest で一度配ってから切り替えます。アプリは `nsh.json` に埋め込んだ公開鍵しか信頼しません。

## アプリ側の動き

- [nsh/src/updater.ts](../nsh/src/updater.ts) が `nsh/updater` の確認・ダウンロード・適用をまとめ、設定を NSH Storage の `zoo.nsh.updater`（`{"auto_check": true|false}`）に保存します。
- [nsh/settings/UpdaterSettings.tsx](../nsh/settings/UpdaterSettings.tsx) が設定画面の「更新」に現在の shell version/build、実行中の OTA パッケージ、NSH runtime、自動確認、手動確認、進捗、再起動・終了時インストールを表示します。ロケールは `ja.yml` / `en.yml` です。
- 起動 30 秒後、6 時間ごと、前面復帰時（前回の確認から 15 分以上経過したときだけ）に自動確認します。確認は起動をブロックせず、重複しません。自動確認はログインや接続の状態と切り離して起動直後から始まるため、ログインできない環境でも修正版の OTA パッケージを受け取れます。開発ビルド・Web・TUI では無効です。
- 確認は `checkForPackage` → なければ `checkForUpdate` の順です。OTA パッケージが見つかれば自動でダウンロードして検証し、次回起動で適用します。設定画面から確認付きで「再起動して適用」もできます（通話・SIP 通話中はボタンを無効化）。
- OTA パッケージがないときは shell 更新を確認し、デスクトップは「終了時にインストール」または確認付きの「再起動してインストール」、Android は同じ署名の APK をダウンロードしてシステムのインストーラーを開きます。`canInstall` が false の更新はダウンロードページを開きます。
- 署名・SHA-256・バージョン・アプリ ID の検証は NSH updater が Rust 側で行い、失敗した更新は適用しません。エラーは通信・署名/チェックサム・未対応・Android のインストール権限・キャンセル・その他に分けて表示します。
- OTA パッケージが適用されない場合（Rust の nshm や NSH runtime が足りない等）は NSH updater がそのパッケージを提示しないので、shell 更新へフォールバックします。

## Web と TUI

- Web は `nsh package --target web` の静的サイトを既存 frontend の nginx イメージに同梱し、`/nsh/` で配信します。同じオリジンの `/auth/reauth-callback.html` をそのまま使え、更新は Service Worker が行います（`nsh/updater` は Web では何もしない）。
- TUI は `nsh package --target tui` の tar.gz を版固定リリースに置くだけで、自動更新はありません。

## 障害時

- 不具合のあるバージョンは、修正版の `version` と `build` を上げてすぐにリリースします。版の再利用や build の巻き戻しはしません。
- OTA パッケージは NSH の trial（起動後の 10 秒間）に失敗すると自動で前のコードへ戻ります。ロールバック保護のため、一度受け入れた版より古い build は配れません。
- `nsh-v<version>` のタグと成果物は書き換えず、manifest の差し替えで対応します。manifest の署名が合わない更新はアプリが拒否します。
- manifest の公開だけが失敗した場合は、`workflow_dispatch` の `reuse_assets` で既存の `nsh-v<version>` の成果物から manifest だけを再生成・公開します。再公開は公開済み manifest より古い version/build を拒否し、同じ version/build の `reuse_assets` だけ許可します。公開直前にも最新の manifest を取得して確認し、取得エラー時は公開しません。
