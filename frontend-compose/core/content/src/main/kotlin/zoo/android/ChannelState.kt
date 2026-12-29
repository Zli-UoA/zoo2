package zoo.android

import androidx.compose.foundation.layout.*
import androidx.compose.runtime.*
import kotlinx.coroutines.flow.StateFlow
import zoo.*
import zoo.android.ui.*

// 購読先が替わると collectAsState は次の通知まで以前の値を返す。
// 新しいチャンネルの初回描画から、そのチャンネルの現在値を使う。
@Composable
fun <T> StateFlow<T>.collectChannelState(): State<T> = key(this) { collectAsState() }

/**
 * 表示言語の辞書を、共通部品（ナビゲーションレールのタブ名など）へ渡す。設定の子画面（SIP・暗号化・アプリの更新）は
 * 会話などを包む `CompositionLocalProvider` の外で描くので、これで同じ翻訳を渡す。
 */
@Composable
fun SessionTranslation(session: Session, content: @Composable () -> Unit) {
    CompositionLocalProvider(LocalAndroidTranslation provides { key, args -> session.t(key, *args) }, content = content)
}
