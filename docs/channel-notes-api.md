# チャンネルノート API

チャンネル内で共有するノートを管理する。すべてのレスポンスに `Cache-Control: no-store` を付ける。

| メソッド | パス | 内容 |
| --- | --- | --- |
| GET | `/api/channels/{channel_id}/notes` | 有効なノートを表示順で 1 ページ分取得（`limit`・`after`） |
| POST | `/api/channels/{channel_id}/notes` | `title`、`content` を指定して作成 |
| GET | `/api/channels/{channel_id}/notes/{note_id}` | ノートを取得 |
| PATCH | `/api/channels/{channel_id}/notes/{note_id}` | `title`、`content`、`version` を指定して更新 |
| DELETE | `/api/channels/{channel_id}/notes/{note_id}` | JSON の `version` と `"permanent": true` を指定して削除（物理削除。元に戻せない） |
| PATCH | `/api/channels/{channel_id}/notes/order` | `expected_note_ids` と新しい `note_ids` を指定して並べ替え |

公開チャンネルの閲覧は通常のユーザーに許可し、ゲストと非公開チャンネル・DM は参加者に限定する。作成・変更・削除・並べ替えは参加者のみ可能。アーカイブ済みチャンネルは閲覧のみ可能。

削除したノートは保持しない。`DELETE` は対象の 1 行を主キーで DB から物理削除し、削除済みの一覧・取得・復元の API はない。要求には物理削除への同意として `"permanent": true` が必要で、ない場合は削除せずに `400 Bad Request` を返す。旧版の画面は「24 時間以内なら復元できる」と案内したまま `version` だけを送るため、その要求で共有ノートを消さないようにしている。

`channel_notes.deleted_at` 列と、削除から 24 時間を過ぎた行を消す cleanup ワーカーは、旧版の API が論理削除で残した行を片付けるためだけに残している。cleanup ワーカーは 60 秒ごとに、対象を最大 100 行のバッチで物理削除する。旧版の行は API から読めず、24 時間後に消える。列・索引・ワーカーは、この版が本番に出て旧版の行がなくなってから、別の PR で削除する（マイグレーションを後方互換に保つため）。

API のノート作成・更新・削除・並べ替えは、順序や対象行を読む前にチャンネル単位の transaction advisory lock (`pg_advisory_xact_lock(hashtextextended('channel-notes:' || channel_id, 0))`) を取得して直列化する。本文を直接 SQL で変更する場合は、同じトランザクションで対象ノートの `version` も進めること。ロックだけでは、変更前に同じ版を取得したクライアントの更新を拒否できない。異なるチャンネルの API 書き込みは独立して進む。直接 SQL でノートを書き込む場合は、同じトランザクションで、最初の関連読み取りより前（読み取りをしない場合は書き込み前）に対象チャンネルの同じ lock を取得する。さらに、平文ガードの trigger (`e2ee_reject_plaintext_channel_notes`) とノート API の認可が最初に取る `channels` の `FOR SHARE` と同じロック順序に従い、`channel_notes` への直接 UPDATE・DELETE の前に同じチャンネル行を `SELECT ... FOR SHARE` で共有ロックしてから書くこと。trigger は `channel_notes` の行を更新する前に `channels` を `FOR SHARE` するため、この順序を外れると trigger・API・直接 SQL の間でデッドロックし得る。複数チャンネルのノートを移動・更新する SQL は、デッドロックを避けるため channel ID の昇順で各 lock を取ってから読み書きする。これは協調する書き込み経路間の契約であり、DB が任意 SQL のロック取得や認可・version 検証・順序の意味を透過的に保証するものではない。運用上の直接 SQL や保守ジョブもこの契約に従うこと。チャンネル削除の FK cascade はチャンネル行の排他ロックが API の共有ロックと競合するため、API 書き込み完了後に実行される。E2EE の DB guard は別の trigger で維持する。DB は active note の `position` 一意性も制約していないため、任意の値を指定する SQL や trigger を無効化する管理操作は重複位置を作り得る。

ノートは平文で保存されるため、暗号化チャンネルでは利用できない。有効なノートが残るチャンネルは暗号化への切替を拒否する。旧版が論理削除で残した行も、削除から 24 時間以内は切替を拒否する（DB の trigger `e2ee_reject_channel_encryption_with_notes` と同じ条件）。タイトルは空白を除いて 1〜200 文字、本文は最大 100,000 文字。有効なノートは 1 チャンネルあたり 500 件までとし、上限に達している状態で作成すると `409 Conflict` を返す。一覧・並べ替えの処理量は最大 500 件を上限とする。直接 SQL でノートを書き込む場合も、同じ上限を適用する。ノートロック契約に従う直接 SQL は任意の `position` を書けるが、有効ノートの最大 `position` が `i32::MAX` に達した状態で作成する場合は、API は有効ノート全体を `(position, id)` 順の連番 `0, 1, 2, ...` に詰め直してから挿入する。詰め直しは相対順序を変えないため、既存の表示順は保たれる。

項目 API は一覧と同じ形式の `note_id` をそのまま受け付ける。作成 API は UUID を保存するが、ノートロック契約に従う直接 SQL は任意の text id を書き得るため、取得・更新・削除も保存済みの id を拒否しない。チャンネル ID は UUID である。

更新と削除には取得時の `version` が必要で、対象がまだ有効で `version` が一致しない場合は `409 Conflict` を返す。別の参加者が対象を削除済みの場合（削除前の `version` を送ったときを含む）は `404 Not Found` を返す。この 2 つを区別することで、クライアントは競合の再試行と削除の反映済みを切り分けられる。並べ替えも現在の順序が `expected_note_ids` と一致しない場合は `409 Conflict` を返す。現在順序は一覧と同じ SQL の `ORDER BY position, id`（DB の照合順序）で求めるため、クライアントは一覧レスポンスの並びをそのまま `expected_note_ids` に使える。

有効ノートの一覧は本文を返さない (メタデータのみ: `id, channel_id, title, position, version, created_user_id, created_at, updated_at, order_token`)。本文は `GET /api/channels/{channel_id}/notes/{note_id}` で別途取得する。一覧は `(position, id)` の昇順で 1 ページの件数を SQL で制限する。クエリーパラメーター `limit`（1〜200、既定 50）と `after`（前ページ最後の項目の `order_token`・`position`・`id` を空白区切りにした値）で続きのページを取得でき、全ノートに同じ表示順でアクセスできる。

各項目の `order_token` はチャンネルの有効ノート全体の `(position, id)` に対するハッシュ (`md5`) で、同一チャンネル・同一ページ内では全項目が同じ値を持つ。ノートの追加・削除・並べ替えのいずれでも変化するため、ページ継続の際にサーバーが前ページ取得時の並び・構成と同じであることを検証する素材になる。`after` のトークンが現在のものと一致すれば `(position, id) > (<position>, <id>)` で続きを返し、一致しなければ（ページングの途中で並びや構成が変われば）`409 Conflict` を返す。この場合、位置カーソルだけでは新しい並びの続きを安全に特定できないため、最初のページから再読み込みすること。メンバーシップ・可視性の条件は全ページで維持される。

`after` の `id` 部分（3 番目の要素）は、区切りの空白が存在する限り空文字 (`""`) を許す。ノートロック契約に従う直接 SQL は任意の text id を書けるため、空の id がページ境界に来ても `"<order_token> <position> "` のカーソルで継続できる。区切りそのものの欠落、空のトークン・position、数値でない position は `400 Bad Request` になる。

## Zeee からの自動同期

Zoo の「新規ノート」は Zeee の利用やアカウント連携を必要としない。公開・非公開チャンネルとも、従来どおり Zoo だけでノートを作成・編集できる。

Zeee からの取り込みは Web 版（PWA を含む）の公開チャンネルで利用できる。共有先のチャンネルの「ノート」から「Zeee から取り込む」を開く。初回は Zoo と同じ AuthZ アカウントで Zeee にログインしておく。「AuthZ で連携」を押し、AuthZ で許可する。元のチャンネルに戻って「Zeee から取り込む」を開くと、本人が閲覧できるページが並ぶ。他の人が作成したページも検索して選べる。新しいページは候補に加わり、「同期を開始」を押したページだけがチャンネルに共有される。

共有すると、チャンネルを閲覧できる全員がタイトルと本文を読める。Zeee の Markdown をそのまま保存し、Zoo では既存の MFM で表示する。Zeee 固有の内部リンクなどは表示が異なる。同期中の編集は Zeee で行う。Zoo の「同期を解除」は表示中の版を通常のノートとして残す。Zoo での削除・解除は Zeee に書き戻さない。

| 操作 | API | 挙動 |
| --- | --- | --- |
| アカウント連携 | `POST /api/channels/{channel_id}/zeee-oauth` | 認可先の `authorize_url` を返す。PKCE と 10 分間有効な使い捨ての state を使う。 |
| 認可結果の受け取り | `GET /api/zeee/oauth/callback` | Zoo の API がコードを交換し、AuthZ の UserInfo で本人を確認して元のチャンネルに戻す。 |
| アカウント連携の解除 | `DELETE /api/zeee/oauth` | 本人の保存済みトークンを削除し、AuthZ に更新用トークンの失効を依頼する。失効エンドポイントが HTTP 200 を返した場合だけ失効確認済みとする。失効を確認できない場合も Zoo の連携は解除し、`revocation_confirmed: false` を返す。 |
| 候補の取得 | `GET /api/channels/{channel_id}/zeee-notes?query=…&cursor=…` | 更新順または Zeee 検索順。最大 25 件の ID、タイトル、作成者、チャンネル内の同期有無と次のカーソルを返す。本文は含めない。 |
| 同期の開始 | `POST /api/channels/{channel_id}/zeee-notes` | `page_id` を指定。ノートと紐付けを同じトランザクションで作る。同じチャンネルで有効なノートに同期中なら 409。論理削除済みのノートは同期中と表示しない。再取り込みに成功すると新しいノートに紐付けを移し、旧ノートを復元しても同期は再開しない。 |
| 同期の解除 | `DELETE /api/channels/{channel_id}/notes/{note_id}/zeee` | JSON の `version` が一致したときだけ解除し、版を進める。競合は 409。 |

保存済みのトークンで Zeee が 401 または 403 を返した場合、Zoo は `ZEEE_ACCOUNT_REQUIRED` に `connected: true` を付ける。再連携と既存の連携解除を選べる。

不正な検索カーソルは 400 を返す。AuthZ のレート制限やサーバー障害は 502 を返す。

Zeee ではログインした全員が全ページを閲覧・編集できるため、[非公開チャンネルへの対応](https://github.com/Zli-UoA/zoo2/issues/1263) は Zeee で共有範囲を限定できるようになるまで保留する。公開から非公開に変わると、同期処理は新しい本文を取得・反映しない。最後に保存した本文は参加者が閲覧でき、書き込み権限があれば同期を解除できる。再公開すると、紐付けが残っているノートは権限の再確認後に同期を再開する。

認可開始・候補一覧・取り込みは書き込める公開チャンネルの参加者に限る。Zoo は認証済み利用者の `user_identities` から発行者と subject を決定する。Zoo は外部通信の前後で権限と連携状態を確認する。Zeee に渡すのは専用のアクセストークンだけ。Zeee は署名、発行者、宛先、有効期限、クライアント ID、スコープを検証し、`iss` と `sub` に一致する利用者を探す。

「アカウント連携を解除」すると、本人が設定した全チャンネルの同期が止まる。取得済みのノートと紐付けは残る。AuthZ 側だけで許可を取り消した場合は、発行済みのアクセストークンが期限まで有効な場合がある。更新用トークンが期限切れになった場合や、更新中に通信が途切れて結果が分からない場合は、Zoo から再連携する。

同期元は Zeee が D1 に反映した最新版。バックエンドは画面を閉じても原則 1 分ごとに確認する。期限が来た紐付けを 8 件ずつ確保し、最大 4 並列で読み、対象が少なければ 5 秒後に再確認する。混雑時は反映が遅れる。詳細画面は表示中の同期ノートだけを 60 秒ごととタブ復帰時に取得する。同期中の詳細には `zeee.page_id` と `zeee.failed` がある。通信障害、元ページの削除、長さ超過、権限喪失、アカウント連携解除では最後の内容を残して再試行する。Zoo 側でアカウントを再連携すると残っている紐付けの同期が再開する。旧クライアントや旧 API で Zoo の版が進んだ場合は自動で上書きしない。

### 配備

1. AuthZ に連携専用の公開クライアントを登録する。リダイレクト URI は `https://zli.chat/api/zeee/oauth/callback`、resource は `https://zeee.zli.works/api/zoo`。AuthZ の「APIへのアクセス」でこの resource を選択し、専用クライアントへのアクセス許可を保存する。PKCE（S256）、`authorization_code` と `refresh_token`、スコープ `openid profile offline_access` を許可する。アクセストークンは RS256 署名の `at+jwt` を使う。クライアントシークレットは不要。
2. Zeee の GitHub Environment `production` の変数 `ZOO_OAUTH_CLIENT_ID` に発行されたクライアント ID を設定し、Zeee を配備する。
3. Zoo の DB 移行を適用する。途中で既存テーブルの索引作成が失敗した場合は `idx_user_identities_user_issuer` の有効性を確認し、無効な索引だけを削除して移行を再開する。
4. zoo2-infra では API の ConfigMap に同じ ID を `ZEEE_OAUTH_CLIENT_ID` として設定する。SOPS 管理の Secret `zoo2-zeee` に専用のランダムな 32 バイトを標準 Base64 で符号化して保存し、API に `ZEEE_TOKEN_ENCRYPTION_KEY` として渡す。全レプリカで同じ鍵を使う。鍵は Zeee に渡さない。鍵を失うと再連携が必要になる。
5. 外向きプロキシで `zeee.zli.works:443` と `account.zli.works:443` への通信を確認する。両サービスの issuer を `https://account.zli.works/api/auth` に揃え、Zoo の API と Web を更新する。

Preview では無効。開発認証との併用や片方だけの設定は起動時に拒否する。停止する場合は両方の環境変数を外し、DB と暗号鍵を保持する。通常のノートとノート単位の同期解除は引き続き利用できる。連携 API は 503 を返し、ワーカーは停止する。
