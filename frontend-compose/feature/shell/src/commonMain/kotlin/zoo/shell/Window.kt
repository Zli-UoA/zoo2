package zoo.shell

/** 戻る操作で同じ行を開き直しても、離れる前の操作を新しい訪問へ送らない。 */
data class Destination(
    val visit: String,
    val route: String,
    val overlay: String?,
    val channel: String?,
    val thread: String?,
    val feedRevision: Int,
    val call: String?,
)

data class Window(
    val target: Destination,
    val visible: Boolean,
    val online: Boolean,
    val denied: Boolean,
    val peopleQuery: String = "",
    val publicProfileAttempt: Int = 0,
    val hasPublicProfile: Boolean = false,
    val searchQuery: String? = null,
) {
    fun subscriptions(): Set<WindowRead> = buildSet {
        add(WindowRead.SavedPins)
        add(WindowRead.PostSettings)
        if (!visible) return@buildSet
        if (target.route == "/notifications") add(WindowRead.Notifications(online))
        if (!online) return@buildSet
        add(WindowRead.Pins(target.route))
        if (!denied && target.channel != null && target.thread != null) {
            add(WindowRead.Thread(target.channel, target.thread))
        }
        when (target.overlay) {
            "people" -> add(WindowRead.People(peopleQuery))
            "public-profile" -> if (!hasPublicProfile) add(WindowRead.Profile(target.feedRevision, publicProfileAttempt))
            "search-engine" -> add(WindowRead.SearchPreferences)
        }
        if (target.route == "/bubble") add(WindowRead.Bubble)
        if (target.overlay == null && searchQuery != null) add(WindowRead.Search(searchQuery))
    }
}

sealed interface WindowRead {
    data object SavedPins : WindowRead
    data object PostSettings : WindowRead
    data class Pins(val route: String) : WindowRead
    data class Thread(val channel: String, val thread: String) : WindowRead
    data class People(val term: String) : WindowRead
    data class Profile(val visit: Int, val attempt: Int) : WindowRead
    data object SearchPreferences : WindowRead
    data object Bubble : WindowRead
    data class Notifications(val online: Boolean) : WindowRead
    data class Search(val term: String) : WindowRead
}

data class Feed(
    val visit: Int,
    val id: String,
    val profile: Boolean,
    val visible: Boolean,
    val online: Boolean,
    val restored: Boolean,
    val contentRevision: Int,
    val retryContent: Int,
    val retryAccount: Int = 0,
) {
    fun subscriptions(): Set<FeedRead> = buildSet {
        add(FeedRead.Restore(visit))
        if (!restored || !online || !visible) return@buildSet
        if (profile) add(FeedRead.Account(visit, id, retryAccount))
        add(FeedRead.Timeline(visit, id, profile, contentRevision, retryContent))
    }
}

sealed interface FeedRead {
    data class Restore(val visit: Int) : FeedRead
    data class Account(val visit: Int, val id: String, val retry: Int) : FeedRead
    data class Timeline(
        val visit: Int, val id: String, val profile: Boolean, val revision: Int, val retry: Int,
    ) : FeedRead
}
