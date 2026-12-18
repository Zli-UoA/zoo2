## 変更内容

## 変更の理由

機能の改善や既存の仕組みの変更では、なぜ変更するのか、その方法を選んだ理由を書く。理由がなければ、リンク先の issue や docs を示す。バグ修正や docs のみの変更では「該当なし」でよい。

## 検証

## 実装と docs の一致

- [ ] 変更した実装と、関連する docs・コメント・`AGENTS.md`・スキーマ定義（`infra/db/schema.sql`、`docs/db-erd.md`）が一致している

## 該当する場合に確認する

- [ ] クライアント: 管理者向け以外の機能を全クライアントに反映した。反映しないものは理由か issue を書いた
- [ ] TUI（`tui/`）: 反映と `make tui-check` を行った。配布物が変わる場合は `tui/Cargo.toml` の版を上げた
- [ ] DB: マイグレーションは後方互換で、`schema.sql` と `docs/db-erd.md` を更新した
- [ ] SQL: `docs/query-design.md` に従い、探索上限と実行計画の測定結果を書いた
- [ ] Secret: 平文を置いていない。新しい環境変数は名前・必須かどうか・未設定時の挙動を書いた

## CSP を変更する場合

- [ ] Service Worker のキャッシュ無効化（CSP のバージョン変更）を確認した
- [ ] document / Worker / Service Worker / WASM / iframe への影響を確認した
