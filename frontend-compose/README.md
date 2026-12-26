# Frontend Compose（Android クライアント）

Compose Multiplatform で実装された Zoo2 の Android クライアントと共有 Kotlin 層のディレクトリです。

## Web 版との役割分担

Android 版はこのディレクトリ（`frontend-compose/`）で開発・検証・署名付き配布を継続しており、Compose for Android に廃止予定はありません。一方、Web 版は React（[frontend/README.md](../frontend/README.md)）で開発を継続しています。実験を中止したのは Compose for Web のみであり、Web 専用コード・テストは削除済みです。

## ディレクトリ構成

| パス | 役割 |
| --- | --- |
| `core/ui/` | アプリと撮影テストが共用する Compose の画面・部品・デザイントークン |
| `androidApp/` | Android アプリ本体（画面 UI・ナビゲーション・Activity・FCM・署名・Gradle 設定） |
| `src/commonMain/` | プラットフォーム非依存の共有 Kotlin 層（データモデル・リポジトリ・MFM／数式解析・E2EE 制御・状態管理・翻訳資源） |
| `src/androidMain/` | Android 固有の実装（`AndroidActuals.kt`、`zoo-crypto-ffi` 連携、Android リソース） |
| `electric4k/` | ElectricSQL クライアント（Electric4k）のソースアーカイブ取得・組み込みモジュール |
| `ui-preview/` | Robolectric 上で Android Compose 部品の描画確認とキャプチャ検証を行うモジュール |
| `src/commonTest/`・`src/androidUnitTest/` | 共有 Kotlin 層と Android 固有層の単体テスト |

## 関連ドキュメント

- ビルド・認証設定・エミュレーター検証・署名付き配布の手順: [Android 版](../docs/android.md)
- Android の画面・Compose 部品・余白のデザイン基準: [Android のデザイン規則](../docs/android-design.md)
- Web 版（React）: [frontend/README.md](../frontend/README.md)
- Compose の開発方針・クライアント追従ルール: [AGENTS.md](../AGENTS.md)
