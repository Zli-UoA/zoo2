package zoo.android

import androidx.compose.runtime.*
import zoo.*
import zoo.android.ui.*

data class HomeReplyOptions(val visibility: String, val federate: Boolean, val channelId: String? = null)

fun homeReplyOptions(saved: Row, parent: Row, activityPubAvailable: Boolean?): HomeReplyOptions? {
    val parentVisibility = parent.text("visibility").takeIf(String::isNotBlank) ?: return null
    val visibility = if (parentVisibility == "local") "local" else {
        zoo.homeReplyVisibility(saved.text("visibility"), parentVisibility, parent.text("channel_id").isNotBlank())
    }
    val wantsFederation = visibility != "local" && parent.flag("apub") && saved.flag("apub")
    if (wantsFederation && activityPubAvailable == null) return null
    return HomeReplyOptions(visibility, wantsFederation && activityPubAvailable == true,
        parent.text("channel_id").ifBlank { null })
}

internal fun Row.allowsHomePost(userId: String, isAdmin: Boolean) =
    !flag("is_private") && !isDmChannel() && !present("archive_at") && !present("deleted_at") &&
        allowsPosting(userId, isAdmin)

fun homePostChannels(
    channels: List<Row>, memberships: List<Row>, userId: String, isAdmin: Boolean,
): List<SelectionItem> {
    if (userId.isBlank()) return emptyList()
    val joined = memberships.filter { it.text("user_id") == userId && !it.present("deleted_at") }.mapTo(mutableSetOf()) { it.text("channel_id") }
    return channels.asSequence()
        .filter { it.text("id") in joined && it.allowsHomePost(userId, isAdmin) }
        .map { SelectionItem(it.text("id"), it.text("channel_name")) }
        .sortedBy { it.title }
        .toList()
}
