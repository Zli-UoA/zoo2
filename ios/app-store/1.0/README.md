# Zoo2 1.0 の一般公開準備

対象は日本のApp Store。2026年12月3日に、App Store Connectの「Zoo2」と、Zooリポジトリの `main` にある `6574b8524` を照合した。バンドルIDは `works.zli.zoo`、対応OSはiOS・iPadOS・watchOS 26.0以降。[提出準備中のバージョン](https://appstoreconnect.apple.com/apps/6836791230/distribution/ios/version/inflight)・[検証したコミット](https://github.com/Zli-UoA/zoo2/commit/6574b852430184cc8fa4806b3c972e9b974e204a)

## 掲載素材

App Store Connectに日本語のサブタイトル、概要、キーワード、画像5枚を下書き保存した。概要・キーワードと端末別の画像枚数はページを開き直して照合した。審査メモはローカルの原稿。公開用の問い合わせ先、ポリシー、アカウント削除手順は運営側で確定する。[掲載情報](掲載情報.md)・[サポートとプライバシーの下書き](サポートとプライバシー.md)

| スクリーンショット | 寸法 |
| --- | --- |
| [iPhoneの会話](screenshots/iphone-medium-01-conversation.jpg)、[チャンネル一覧](screenshots/iphone-medium-02-channels.jpg) | 1206 × 2622 |
| [大型iPhoneの会話](screenshots/iphone-large-01-conversation.jpg) | 1320 × 2868 |
| [13インチiPadの一覧と会話](screenshots/ipad-13-01.jpg) | 2064 × 2752 |
| [Apple Watchの通知](screenshots/watch-01.jpg) | 416 × 496 |

iPhoneとiPadはアプリのテスト用ワークスペースで撮影した。Watchは同じコミットの通知画面に撮影用の架空の通知を渡した。いずれもシミュレーターの実寸で、透明部分のないJPEG。[Appleのスクリーンショット仕様](https://developer.apple.com/jp/help/app-store-connect/reference/app-information/screenshot-specifications)

## 審査までに残る作業

| 項目 | 現状と次の作業 |
| --- | --- |
| プライバシーと問い合わせ | 運営者名・受付先・公開URLは未定。実際の保持期間、削除方法、委託先を下書きに反映し、ログイン不要で公開する。プライバシーポリシーにアプリ内からも到達できるようにする。[ガイドライン5.1.1](https://developer.apple.com/app-store/review/guidelines/#data-collection-and-storage) |
| 投稿と利用者の安全 | 公開候補のiOS画面では、不適切な投稿を通報する操作と相手をブロックする操作を確認できなかった。投稿をフィルタリングする方法、通報の受付と対応体制、ユーザーをブロックする方法、公開連絡先を実際のサービスで確認し、不足分を実装する。[ガイドライン1.2](https://developer.apple.com/app-store/review/guidelines/#user-generated-content) |
| アカウント削除 | アプリは既存のZliアカウントで認証するが、初回ログインでZooのユーザーを作る。設定で確認できたのはログアウト。Zooのデータと共通アカウントのどちらを削除するか明確にし、利用者がアプリ内から削除を開始できる手順を検証する。[初回ログインの実装方針](../../../docs/default-channels.md)・[Appleのアカウント削除要件](https://developer.apple.com/support/offering-account-deletion-in-your-app/) |
| 審査用ログイン | 審査担当者自身の端末でログインできる専用アカウントと、投稿・返信・通話を試せるデータを用意する。運営者のパスキーを要求しない手順を、初期状態の実機で検証する。スクリーンショット用の起動引数はDebug限定。[ガイドライン2.1](https://developer.apple.com/app-store/review/guidelines/#app-completeness) |
| プライバシー申告 | Apple側はデータ収集の質問票に未回答。アプリのマニフェストはメッセージ、写真・動画、その他のユーザーコンテンツ、デバイスIDをアカウントに関連付けると宣言している。ユーザーID・表示名、認証に使う情報、接続ログ、通話、委託先による収集も実態に照らして回答する。通話のリアルタイム転送と保存は個別に確認する。[Appleのデータ分類](https://developer.apple.com/app-store/app-privacy-details/) |
| ストア設定 | 日本語がプライマリ言語。初回確認時は主カテゴリ・年齢制限指定・価格・配信地域が未設定。チャットとユーザー投稿があることを踏まえて年齢制限の質問に回答する。配信地域は暗号申告の前提に合わせて日本を設定する。配信方法は「公開」、審査通過後は自動リリースが選択されていた。審査提出前に価格・著作権者・公開タイミングを確定する。[価格と配信状況](https://appstoreconnect.apple.com/apps/6836791230/distribution/pricing)・[既存の暗号申告](../../../docs/e2ee.md) |
| 実機確認 | 公開用の認証経路、APNsの通常通知と着信、2台での音声通話、iPhoneとWatch間の通知を提出候補で確認する。Watch通知からの着信応答には既知の不具合があり、掲載文で案内するWatch機能は通知の確認に限った。[Watchの着信応答の既知の不具合](https://github.com/Zli-UoA/zoo2/issues/674) |

## 公開用ビルド

既存の `release-ios` はXcode Cloudから内部グループ「zli」へ配布する設定。2026年12月3日の1.0のビルド選択画面では、表示された25〜34がすべて選択不可だった。提出用にはXcode Organizerの「Distribute App」で「App Store Connect」を選ぶか、Xcode Cloudのアーカイブを「TestFlight and App Store」向けに設定する。アップロード時は同じバージョンで使用済みのビルド番号を再確認する。[Appleの内部配布ビルドの説明](https://developer.apple.com/help/app-store-connect/test-a-beta-version/add-internal-testers/)

12月3日に候補コミットから固定版Rustで暗号ライブラリを再生成し、Xcode 27.2で1.0（35）のReleaseアーカイブを作成した。本体、通知拡張、通話表示拡張、Watchアプリのバージョンと開発署名を検証した。ビルド35はローカルの候補で、Apple側で番号を予約した状態ではない。審査対応後のビルドを配布用に署名してアップロードし、Appleの処理が終わって1.0の選択画面で指定できることを確認する。

同じソースと再生成した暗号ライブラリで、iPadOS 27.0シミュレーターの単体テストと、2列表示で会話・スレッドを切り替えるUIテストを実行した。Xcodeの集計は828件成功、失敗・スキップともに0件。ローカルのアーカイブとテスト結果は `ios/.build/app-store-1.0/` に保存した。
