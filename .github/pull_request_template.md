## 変更内容
<!-- What / Why / Outcome を各1行・簡潔に記述 -->
<!-- Why: 挙動、仕様、設計、運用手順、CI の仕組みを変える PR では、なぜ変更するのか、その方法を選んだ理由を書く。理由を issue や docs に書いている場合は、そのリンクを示す（リンク先に変更理由が書かれていること）。誤字修正、依存の更新、テストや docs だけの機械的な変更は「該当なし」でよい。 -->
- **What**: 
- **Why**: 
- **Outcome**: 

## 実装判断・トレードオフ
<!-- 規約や仕様で決まっていない選択、AIとの対話で天秤にかけて採用した方針・却下した案 -->
- 

## レビュー観点・重点確認箇所
<!-- ドメイン知識が必要な箇所や、重点的に見るべきポイント -->
- 

## 禁止制約 / Breaking Changes
<!-- 絶対に壊してはいけない前提条件や、破壊的変更がある場合のみ記載 -->
- 

## Out of Scope
<!-- このPRでは対応しないこと（後続タスクなど） -->
- 

## Screenshots / 動作確認
<!-- UI変更がある場合はBefore/After、API等の場合は挙動がわかる証跡 -->


---

<details>
<summary>Implementation Details / 検証 / 確認項目</summary>

### Implementation Details
<!-- 実装の細部や、本題と関係ない副次的な変更（リファクタリング等）があれば切り分けて記載 -->
- 

### Test Coverage & Verification

#### 検証

#### 実装と docs の一致

- [ ] 変更した実装と、関連する docs・コメント・`AGENTS.md`・スキーマ定義（`infra/db/schema.sql`、`docs/db-erd.md`）が一致している

#### 該当する場合に確認する

- [ ] クライアント: 管理者向け以外の機能を全クライアントに反映した。実装できないクライアントは理由を本文に書いた。実装できるが今回は見送るクライアントは、理由と対象を書いた issue を作成して本文からリンクした
- [ ] TUI（`tui/`）: 反映と `make tui-check` を行った。反映しない場合や `make tui-check` を省略する場合は、理由を書いた issue を作成して本文からリンクした（TUI の性質上できない機能は理由を本文に書く）。配布物が変わる場合は `tui/Cargo.toml` の版を上げた
- [ ] DB: マイグレーションは後方互換で、`schema.sql` と `docs/db-erd.md` を更新した
- [ ] SQL: `docs/query-design.md` に従い、探索上限と実行計画の測定結果を書いた
- [ ] Secret: 平文を置いていない。新しい環境変数は名前・必須かどうか・未設定時の挙動を書いた
- [ ] CSP: Service Worker のキャッシュ無効化（CSP のバージョン変更）を確認した
- [ ] CSP: document / Worker / Service Worker / WASM / iframe への影響を確認した

- **手動確認手順**: 

### Related Issues / Docs
- 

</details>
