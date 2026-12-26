# Labs

新しい機能をいきなり全員に公開せず、設定の「Labs」で個別にオン・オフして試すための仕組み（[#618](https://github.com/Zli-UoA/zoo2/issues/618)）。

## Web とデスクトップの仕組み

- フラグの定義は `frontend/src/lib/labs.ts` の `LAB_FEATURES` にだけ置く。名前と説明は翻訳の `labs.features.<key>.name` と `.description`（7 ロケール）。
- 使う側は `useLabFeature("<key>")` で読む。
- 既定はすべて off（opt-in）。設定の「Labs」タブ（`/settings?tab=labs`）でオンにした端末・アカウントでだけ有効になる。
- 保存は localStorage で、キーは `zoo:labs:v1:<apiBaseUrl>:<userId>`。端末・ブラウザーごとの設定で、端末間では同期しない。localStorage を消すと off に戻る。
- 定義に無い key（卒業・削除済みを含む）は off として扱い、設定にも出さない。保存し直すときに消える。
- サーバー側のゲート（特定ユーザーだけ有効にする、段階的に出す、管理者が強制的に切るなど）は持たない。フラグを付けた機能がサーバーの挙動も変えるときは、その機能の側で考える。

## Android の仕組み

設定の「Labs」で「メッセージ翻訳」を切り替える。既定はオフ。名前と説明には Web と同じ翻訳を使う。設定は接続先とユーザー ID ごとに端末の SharedPreferences に保存し、ほかの端末や Web とは同期しない。

## 運用

[設定画面の配置規則](settings.md)に従い、Web と Android では既定値、外部送信の有無と内容、送信先、利用できない条件をオンにする前に示す。

- 新しい実験的な機能は、Labs のフラグの裏で off から出す。バグ修正・翻訳・既存機能の小さな調整のように影響が小さい変更には付けない。
- フラグを付けるときは、担当、卒業か削除かを判断する条件と時期（次のリリース、安定したらなど）を、その機能の issue に書いておく。
- 全員に開けてよいと判断したら、フラグを削除して常に有効にする。**フラグを残したまま既定を on にしない**（一覧に残り続けるのを防ぐ）。
- 採用しなかったら、フラグとコードを同じ PR で削除する。
- iOS・TUI に実験的な機能を出すときは、その PR で扱いを決める。

## いまのフラグ

| key | 機能 | 卒業・削除の判断 |
| --- | --- | --- |
| `messageTranslation` | メッセージ翻訳（PLaMo 3 Translate。docs/translation.md） | Web・デスクトップ・Android で試してから、iOS・TUI への展開（[#898](https://github.com/Zli-UoA/zoo2/issues/898)）と合わせて決める |
