# Frontend Compose（Android クライアント）

Compose Multiplatform で実装された Zoo2 の Android クライアントと共有 Kotlin 層のディレクトリです。

## Web 版との役割分担

Android 版はこのディレクトリ（`frontend-compose/`）で開発・検証・署名付き配布を継続しており、Compose for Android に廃止予定はありません。一方、Web 版は React（[frontend/README.md](../frontend/README.md)）で開発を継続しています。実験を中止したのは Compose for Web のみであり、Web 専用コード・テストは削除済みです。

## ディレクトリ構成

| パス | 役割 |
| --- | --- |
| `androidApp/` | Activity、サービス、Receiver、機能とデータの接続、APK の生成と署名 |
| `shell/`、`shell/state/` | 画面遷移、画面をまたぐ操作、表示中のウィンドウが必要とする購読の判定 |
| `feature/` | 機能別の画面、Store、状態と操作の接続 |
| `core/domain/`、`core/mvi/` | Android から独立した業務規則と状態管理 |
| `core/session/`、`core/crypto/`、`core/device/` | 共有 Kotlin 層、同期・暗号・端末機能の契約と共通モデル |
| `core/ui/`、`core/content/`、`core/navigation/` | Compose 部品とデザイン、行の表示用変換、履歴と経路 |
| `data/` | 同期、通信、認証、暗号、端末への保存の実装 |
| `platform/` | OS 通知、通話と Telecom、アプリ更新 |
| `electric4k/` | Electric4k のソースアーカイブの取得と組み込み |
| `testing/`、`ui-preview/` | 複数のテストが使う準備コードと、固定データを使った画面撮影 |

各機能の単体テストはそのモジュールに置きます。複数画面を行き来するテストは `shell`、実際のアプリの入口を使うテストは `androidApp` で実行します。
[モジュールと検証範囲](../docs/android-modules.md) に各画面の実装とテストの一覧があります。

## 関連ドキュメント

- ビルド・認証設定・エミュレーター検証・署名付き配布の手順: [Android 版](../docs/android.md)
- Android の画面・Compose 部品・余白のデザイン基準: [Android のデザイン規則](../docs/android-design.md)
- Web 版（React）: [frontend/README.md](../frontend/README.md)
- Compose の開発方針・クライアント追従ルール: [AGENTS.md](../AGENTS.md)
