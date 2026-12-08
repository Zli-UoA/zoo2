# メッセージ翻訳

メッセージ本文を、閲覧している人の言語に訳す機能。受信メッセージの翻訳と、送信前の下書きの翻訳の 2 つがある。

## 全体の構成

- 翻訳エンジンは、PFN の **PLaMo 3 Translate 2B**（GGUF Q4_K_M）。クラスタ内の llama.cpp server で、CPU で動かす。
  - 置き場所は zoo2-infra の `kubernetes/apps/zoo2/components/plamo-translate` で、Service は `plamo-translate:8080`。
  - 本文はクラスタの外に出ない。
- backend は `POST /api/translate` を受けて、翻訳サーバーを呼ぶ。
  - 翻訳の処理は `backend/src/translate.rs`、API は `backend/src/routes/translate.rs`。
- クライアントは Web（React）だけで、Labs の「メッセージ翻訳」をオンにした人にだけ出す。
  - Android・iOS・TUI・デスクトップは、Labs で試してから対応する。

## 設定

| 環境変数 | 必須 | 内容 |
| --- | --- | --- |
| `TRANSLATE_URL` | いいえ | 翻訳サーバー（llama.cpp server）の URL。例: `http://plamo-translate:8080`。未設定なら翻訳 API は 503 を返し、ほかの機能には影響しない。認証情報・クエリ・フラグメントを含む URL は起動時にエラーにする。 |

Secret は使わない。

## API

`POST /api/translate`（要認証）。本文は次のどちらか。

```json
{ "message_id": "…", "target_lang": "en" }
{ "channel_id": "…", "text": "…", "target_lang": "ja", "form": "polite" }
```

- `message_id` を渡すと、そのメッセージの本文を訳す。
- `channel_id` と `text` を渡すと、その下書きを訳す。
- `target_lang` は `ja`・`en`・`zh-hans`・`zh-hant`・`ko` のどれか。
- `form` は `plain`（常体）か `polite`（敬体）で、`target_lang` が `ja` のときだけ効く。

応答は `{ "data": { "translated_text": "…", "target_lang": "en" }, "txid": null }`。

| 状態 | 応答 |
| --- | --- |
| チャンネルを閲覧できない、メッセージが無い・削除済み | 404 |
| 暗号化チャンネル（メッセージも下書きも） | 400 `E2EE_TRANSLATION_UNAVAILABLE` |
| `target_lang` が対応外、`message_id` と `text` の指定が不正 | 400 |
| 本文が 4000 文字を超える | 413 `TRANSLATION_TEXT_TOO_LONG`（`limit` 付き） |
| 同時に訳している数が上限（1 プロセスあたり 1）で、3 秒待っても空かない | 429 |
| `TRANSLATE_URL` が未設定 | 503 |
| 翻訳サーバーが応答しない・エラーを返す | 502 |
| 訳が生成の上限で打ち切られた、URL やコードなどの目印が欠けた・増えた | 502 `TRANSLATION_INCOMPLETE` |

## UI のロケールと訳先

PLaMo 3 Translate には広東語と、朝鮮語の文化語のコードがないため、次のように対応づける。

| UI のロケール | `target_lang` |
| --- | --- |
| ja | `ja` |
| en | `en` |
| zh-Hans | `zh-hans` |
| zh-Hant、yue | `zh-hant`（yue では「繁体字中国語に翻訳」と表示する） |
| ko-KR、ko-KP | `ko` |

## 仕組み

- **プロンプト**: モデルの README が本番で勧める PFML3 形式で組み、llama.cpp の Completions API（`/v1/completions`）に `temperature: 0` で渡す。
- **訳させない部分**: 次の部分は `[[n]]` に置き換えてから訳し、訳文で元に戻す。手元の検証では、2B でも目印がそのまま残った。
  - URL とメンションの範囲は、表示（`client-types/src/mfm.rs` の `leading_url`・`mention`）と同じ規則で決める。URL に続く日本語は訳し、括弧の対応がとれた URL や、`.`・`-` を含むユーザー名は途中で切らない。ラベル付きリンク `[label](url)` はラベルを訳し、宛先は日本語のパスも含めて残す。訳でラベルと宛先の間に空白が入ったら詰め、宛先がラベルの直後に無い訳は `TRANSLATION_INCOMPLETE` にする。太字などの装飾の中身の先頭にあるメンションも残す。
  - 訳文で目印が欠けたり、重なったり、知らない番号が出たりしたら、`TRANSLATION_INCOMPLETE` にする。`finish_reason` が `stop` でない（上限で打ち切られた `length`、終了理由が無い・`null`）ときも同じ。どちらもキャッシュしない。
  - コードブロック
  - インラインコード
  - URL
  - メンション
  - カスタム絵文字
  - 本文にもとからある `[[n]]`
- **指示の差し込み対策**:
  - 本文の `<|` の間にゼロ幅スペースを挟み、PFML3 の特殊トークンとして読まれないようにする。
  - 訳文からはゼロ幅スペースを取り除く。
- **E2EE**: 暗号化チャンネルの本文をサーバーに送らせないため、暗号化チャンネルではメッセージも下書きも訳さない。クライアントも、暗号化チャンネルでは翻訳の操作を出さない。
- **負荷**:
  - CPU で動かすので、backend の 1 プロセスあたり同時 1 件までにする。本番の backend は 2 レプリカなので、全体で 2 件になり、llama.cpp の `--parallel 2` と合う。超えた分は翻訳サーバーの中で待たずに、backend が 429 を返す。backend のレプリカ数か `--parallel` を変えるときは、合わせて見直す。
  - 受信メッセージの訳文は、`(message_id, target_lang, 効く文体)` をキーにメモリへ 2000 件までキャッシュする。原文も一緒に持ち、読み出した本文と同じときだけ使う。編集や、`updated_at` を変えない本文の書き換え（Slack 連携のメンションの書き換えなど）のあとは訳し直す。
  - 訳文は DB に保存しない。
- **SQL**: どちらのリクエストも、閲覧権限と暗号化を主キーの 1 行の SELECT で確かめる。履歴の量に関係なく、探索は一定。

## ライセンス

PLaMo 3 Translate は PLaMo Community License で公開されている。

- 非商用なら無償で使え、登録もいらない。
- 商用で、売上（または収入）が 10 億円以下なら、PFN の登録フォームで用途を届け出れば無償で使える。
- 条件は使う前に、Hugging Face のモデルページにあるライセンス本文で確かめる。
