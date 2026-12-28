package zoo.android.ui

import androidx.compose.foundation.layout.*
import androidx.compose.runtime.*

data class InboxActor(val id: String, val name: String, val avatar: String? = null)

data class InboxReactionEmoji(val emoji: String, val image: String? = null)
typealias InboxReactionContext = zoo.NotificationReactionContext

data class InboxItem(
    val id: String,
    val actors: List<InboxActor>,
    val summary: String,
    val detail: String?,
    val time: String,
    val unread: Boolean,
    val target: String? = null,
    val followActor: String? = null, val followActivity: String? = null,
    val kind: String = "", val unreadIds: List<String> = emptyList(), val destination: String? = null,
    val reactions: List<InboxReactionEmoji> = emptyList(),
    val reactionContext: InboxReactionContext? = null,
    val followResponse: FollowResponse? = null,
)

/** フォローリクエストへの応答の状態。表示は翻訳し、判定は値で行う。 */
enum class FollowResponse(val key: String, val fallback: String) {
    Sending("android.profile.followBusy", "処理中"),
    Accepted("android.notifications.followAccepted", "承認済み"),
    Rejected("android.notifications.followRejected", "拒否済み"),
    Retry("android.notifications.followRetry", "再試行できます"),
}

/** 承認・拒否のボタンを出せるか（まだ応答していないか、前回の応答に失敗した）。 */
val FollowResponse?.canRespond: Boolean get() = this == null || this == FollowResponse.Retry
