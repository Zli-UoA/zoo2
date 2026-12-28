package zoo.android

import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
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
        profile, env.visible, env.online, state.feed.feedDisplayReady, state.feed.postRevision,
        if (profile) state.feed.profileReloadRequest else state.feed.postReloadRequest, state.feed.profileAccountRetry)
    rememberScreenStore<Feed, Nothing, FeedRead>(owner to state, feed, Feed::subscriptions, { read ->
        when (read) {
            is FeedRead.Restore -> state.feed.restoreFeedDisplay()
            is FeedRead.Profile -> owner.repeatOnLifecycle(Lifecycle.State.STARTED) { state.feed.observeProfile(read.online) }
            is FeedRead.Timeline -> owner.repeatOnLifecycle(Lifecycle.State.STARTED) { state.feed.observeActivePost() }
        }
    }) { _, _ -> }
}

internal data class Feed(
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
        if (!visible) return@buildSet
        if (profile) add(FeedRead.Profile(visit, id, online, retryContent, retryAccount))
        else {
            add(FeedRead.Restore(visit))
            if (restored && online) add(FeedRead.Timeline(visit, id, contentRevision, retryContent))
        }
    }
}

internal sealed interface FeedRead {
    data class Restore(val visit: Int) : FeedRead
    data class Profile(val visit: Int, val id: String, val online: Boolean, val retry: Int, val retryAccount: Int) : FeedRead
    data class Timeline(
        val visit: Int, val id: String, val revision: Int, val retry: Int,
    ) : FeedRead
}
