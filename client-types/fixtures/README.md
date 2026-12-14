# クライアント共通の fixture

各クライアント（Web・Android・TUI・デスクトップ）のテストで、同じデータを読むための JSON です。

- `translation-detect-corpus.json`: 受信メッセージの言語判定（「翻訳する」を自動で出すか）の例文集。1 件は `text`・`expected`（`ja`・`latin`・`zh`・`ko`・`other`・`null`）・`category`。使い方と、境界の例を足すときの運用は `docs/translation.md` の「例文集で確かめる」。
