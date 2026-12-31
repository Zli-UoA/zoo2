package zoo.android

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.*
import androidx.compose.runtime.*
import zoo.*
import zoo.android.ui.*

/** channelLinkDestination がエンコードした ID を、行と照合する前に一度だけ戻す。 */
fun focusMessageId(path: String): String? {
    val encoded = path.substringAfter("?message=", "").substringBefore('&')
    return runCatching { encoded.decodeURLPart() }.getOrNull()?.takeIf { it.isNotBlank() }
}

fun threadFocusMessage(
    message: String?, thread: String?, linkedThread: String?, parent: String?, showingFocus: Boolean,
): String? = message.takeIf {
    thread != null && (linkedThread == thread || parent == thread || showingFocus)
}

/**
 * スレッドを閉じるとき、履歴の現在位置をチャンネル本体に置き換えるか。返信の通知（`message` の親がスレッド）や、
 * 一覧・リンクから開いたスレッド（`?thread=`）が経路に残っていると、別の画面から戻ったときに閉じたスレッドが開き直す。
 */
fun closingThreadLeavesRoute(path: String, thread: String, focusParent: String?): Boolean =
    focusParent == thread || linkedThread(path) == thread

// 未読への移動は会話内の位置変更なので、スレッドを閉じた後は元の画面へ直接戻る。
fun NavigationHistory.backFromContent(
    focusParent: String?,
    backInHistory: () -> NavigationHistory.Entry? = { back() },
    background: () -> Unit,
) {
    val currentThread = thread
    when {
        currentThread != null -> {
            if (closingThreadLeavesRoute(current.path, currentThread, focusParent)) replace(current.path.substringBefore('?'))
            thread = null
        }
        backInHistory() == null -> background()
    }
}

// 通知やメンバーは設定と会話の両方から開ける。戻る確定時と同じ親画面を使う。
fun channelBackPreview(
    overlay: String?,
    memberReturnOverlay: String?,
    settings: () -> AndroidScreen.ChannelSettings,
    conversation: () -> AndroidScreen.Conversation?,
): AndroidScreen? = when {
    overlay == "members" && memberReturnOverlay == "channel-settings" -> settings()
    overlay == "add-member" && memberReturnOverlay != null -> null
    settingsParent(overlay) == "channel-settings" -> settings()
    else -> conversation()
}

// 履歴を開いたスレッドやその上の設定では、通常の会話と表示範囲が異なる。
fun canPreviewLiveConversation(focusScope: PageScope?, fromUnreadWindow: Boolean): Boolean =
    !fromUnreadWindow && focusScope == null

/** 投稿の詳細を重ねて開いた下の画面のタブ（会話の投稿リンクから開いたらチャンネル、ホームから開いたらホーム）。 */
fun postParentTab(route: String, searching: Boolean, inChannel: Boolean): TopPage = when {
    searching -> TopPage.Search
    route == "/notifications" -> TopPage.Notifications
    route == "/bubble" -> TopPage.Bubble
    route == "/settings" -> TopPage.Settings
    route == "/home" -> TopPage.Home
    inChannel || route == "/" || route.startsWith("/channels") -> TopPage.Channels
    else -> TopPage.Home
}
