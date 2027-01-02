# Zoo NSH 0.1.1

Zoo NSH の不具合修正です。

- 狭い画面でチャンネルを開いて戻ったときと、再起動後に、チャンネル一覧のタブ（All / Unread / Threads）の選択を保つようにしました。
- アプリをバックグラウンドから復帰したとき、停止した Electric Shape の要求を中断して現在の位置から再試行し、読み込みが終わるようにしました。
- メッセージを上へスクロールしたとき、古い履歴を同じ `messages` Shape 接続の subset snapshot で 50 件ずつ読み込むようにしました。

# Zoo NSH 0.1.0

Native Shell 製の Zoo クライアント「Zoo NSH」の最初のリリースです。

- Linux デスクトップ、Android（APK サイドロード）、Web、ターミナル（TUI）向けのビルド
- チャンネル、DM、スレッド、検索、通知、E2EE、音声通話・SIP、管理者向け設定、App、Zeee ノート
- 署名付き OTA パッケージと全体アップデート（Linux・Android）による自動更新。Web は Service Worker で更新
