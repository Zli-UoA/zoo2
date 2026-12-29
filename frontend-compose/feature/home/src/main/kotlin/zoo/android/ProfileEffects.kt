package zoo.android

import androidx.compose.runtime.Composable
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.repeatOnLifecycle
import zoo.Environment
import zoo.text

@Composable
internal fun ProfileEffects(state: FeedWindow, env: Environment) {
    val profile = state.overlay == "profile"
    if (!profile && state.overlay != "post") return
    val owner = LocalLifecycleOwner.current
    val feed = Feed(state.feedScreenRevision, if (profile) state.feed.profile.text("id") else state.feed.openedPostId.orEmpty(),
        profile, env.visible, env.online, state.feed.connection, state.feed.postRevision,
        if (profile) state.feed.profileReloadRequest else state.feed.postReloadRequest, state.feed.profileAccountRetry)
    rememberScreenStore<Feed, Nothing, FeedRead>(owner to state, feed, Feed::subscriptions, { read ->
        when (read) {
            is FeedRead.Profile -> owner.repeatOnLifecycle(Lifecycle.State.STARTED) { state.feed.observeProfile(read.online) }
            is FeedRead.Timeline -> owner.repeatOnLifecycle(Lifecycle.State.STARTED) {
                if (read.online) state.feed.observeActivePost() else state.feed.restoreFeedDisplay()
            }
        }
    }) { _, _ -> }
}

internal data class Feed(
    val visit: Int,
    val id: String,
    val profile: Boolean,
    val visible: Boolean,
    val online: Boolean,
    val connection: Int,
    val contentRevision: Int,
    val retryContent: Int,
    val retryAccount: Int = 0,
) {
    fun subscriptions(): Set<FeedRead> = buildSet {
        if (!visible) return@buildSet
        if (profile) add(FeedRead.Profile(visit, id, online, retryContent, retryAccount, connection))
        else add(FeedRead.Timeline(visit, id, online, contentRevision, retryContent, connection))
    }
}

internal sealed interface FeedRead {
    data class Profile(
        val visit: Int, val id: String, val online: Boolean, val retry: Int, val retryAccount: Int, val connection: Int,
    ) : FeedRead
    data class Timeline(
        val visit: Int, val id: String, val online: Boolean, val revision: Int, val retry: Int, val connection: Int,
    ) : FeedRead
}
