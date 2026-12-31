# アプリ内部の RPC

`POST /api/rpc/zoo.session.v1.SessionService/GetBootstrap` は Connect の Protobuf 形式で、`GET /api/users/me` と同じ OIDC Bearer、利用可能なアカウントの確認、プロフィールと管理者権限の読み取りを使う。開発認証の条件も REST と同じ。Empty request の本文は 0 バイト。プロフィールの時刻は既存クライアントの表現に合わせて文字列で返す。

Step 1 はサーバーの先行配備。全クライアントの起動は引き続き REST を 1 回呼び、各クライアントの `getBootstrap`／`get_bootstrap` から RPC を単独で試せる。ポーリングや Shape の購読は追加しない。Tauri の WebView は Web の実装、ネイティブ側は TUI と同じ client-core を使う。

## 通知キーワード

`POST /api/rpc/zoo.keywords.v1.KeywordService/` 配下の2操作も同じ認証を使う。リクエストにはユーザー ID を含めない。
`GetNotificationKeywords` は本人の登録一覧を返す。`UpdateNotificationKeyword` は1語を追加（`add`）、
削除（`remove`）または届け先だけ変更（`set_delivery`）し、変更後の一覧を返す。
どちらも `Cache-Control: private, no-store` を返し、登録語を Shape や通知のペイロードに含めない。

`in_app_only` が true なら Zoo 内だけで通知する。false のときは既存の設定に従って端末にも届ける。
追加と削除の再送は同じ結果を返す。既存の語を追加しても届け先は変えない。
別の端末で削除した語の届け先を変えようとすると `failed_precondition` を返し、語を再登録しない。
語数と長さの上限は [キーワード通知](notification-keywords.md) に記載した。

## 生成

Node.js 24、JDK 21、Swift 6、Git、curl、unzip が必要。開発シェルは `nix develop .#rpc`。macOS では Xcode の Swift を使う。以下のコマンドをリポジトリのルートで実行する。

```sh
tools="$(mktemp -d)"
./scripts/rpc-tools.sh "$tools"
export PATH="$tools/bin:$PATH"
make rpc-generate
make rpc-check
```

リリースから取得する実行ファイルとアーカイブの SHA-256 は `scripts/rpc-tools.sha256` に固定する。生成ツールを更新するときは、新しいリリースの値と照合する。

スキーマと生成物を同じ変更に含める。RPC の CI は Ubuntu で Swift を含む全言語の生成物を作り直し、差分がないことを確かめる。初回配備後、CI は比較元に対する Buf の `FILE` 互換性も検査する。生成は通常の Cargo、Gradle、Xcode ビルドから独立している。
