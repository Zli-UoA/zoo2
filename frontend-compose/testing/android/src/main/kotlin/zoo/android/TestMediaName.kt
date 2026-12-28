package zoo.android

/** テストで使う、名前のない添付の表示名（日本語の辞書と同じ）。 */
val testMediaName: (zoo.android.ui.TimelineMediaKind) -> String =
    { if (it == zoo.android.ui.TimelineMediaKind.Video) "動画" else "画像" }
