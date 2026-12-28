package zoo.android

import androidx.compose.runtime.*
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LocalLifecycleOwner
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.awaitCancellation
import kotlinx.coroutines.coroutineScope
import zoo.*
import zoo.android.ui.*

private fun cachedHomeMedia(entry: TimelineItem): List<TimelineMedia> = buildList {
    fun icon(url: String?) {
        if (url != null) add(TimelineMedia(url, "", TimelineMediaKind.Image, url = url))
    }
    icon(entry.avatar)
    icon(entry.reposterAvatar)
    addAll(entry.media.filter { it.kind == TimelineMediaKind.Image })
    addAll(entry.emoji.filterKeys(entry.body::contains).values)
    entry.postHeader?.let { addAll(it.authorEmojis.filterKeys(entry.author::contains).values) }
    entry.linkCard?.image?.let(::add)
    entry.reactions.forEach { icon(it.image) }
    entry.quote?.let { quote ->
        icon(quote.avatar)
        addAll(quote.media.filter { it.kind == TimelineMediaKind.Image })
        addAll(quote.emoji.filterKeys(quote.body::contains).values)
        addAll(quote.authorEmojis.filterKeys(quote.author::contains).values)
    }
}

class HomeStartup(
    val onVisiblePosts: (List<TimelineItem>) -> Unit,
    val onCachedMediaDrawn: (() -> Unit)?,
)

private sealed interface HomeRead {
    data class Selection(val online: Boolean) : HomeRead
    data class Previews(val timeline: String, val service: String) : HomeRead
    data class RestoreMedia(val timeline: String, val rows: FeedRef) : HomeRead
    data object Live : HomeRead
}

private data class HomeVisibility(
    val visit: String, val revision: Int, val timeline: String, val open: Boolean, val feedOpen: Boolean,
    val online: Boolean, val selectionReady: Boolean, val canRefresh: Boolean,
    val restore: FeedRef?, val previewService: String,
) {
    fun requests() = buildSet {
        if (feedOpen && online && (!open || selectionReady)) add(HomeRead.Live)
        if (!open) return@buildSet
        if (canRefresh) add(HomeRead.Selection(online))
        if (restore != null) add(HomeRead.RestoreMedia(timeline, restore))
        if (previewService.isNotBlank()) add(HomeRead.Previews(timeline, previewService))
    }
}

private sealed interface HomeIntent {
    class Viewport(val rows: List<TimelineItem>) : HomeIntent
    data object Drawn : HomeIntent
}

/** 復元した先頭の画像が描かれるまで通信でホームを置き換えない。購読は画面単位で解除する。 */
@Composable
fun rememberHomeStartup(
    state: FeedWindow, session: Session, platform: ScreenPlatform, savedHome: SavedHome?,
    restoredHomeImages: DecodedImageCache?, homeOpen: Boolean, uncovered: Boolean,
    visible: Boolean, online: Boolean, previewService: String,
): HomeStartup {
    val owner = LocalLifecycleOwner.current
    val lifecycle by owner.lifecycle.currentStateFlow.collectChannelState()
    val foreground = visible && lifecycle.isAtLeast(Lifecycle.State.STARTED) && uncovered
    val open = homeOpen && foreground
    val profile = state.feed.profileTimeline
    val profileOpen = foreground && state.overlay == "profile"
    DisposableEffect(state, profile, open, profileOpen, online) {
        state.feed.home.setActive(open)
        profile?.setActive(profileOpen && online)
        onDispose {
            state.feed.home.setActive(false)
            profile?.setActive(false)
        }
    }
    var selectionReady by remember(state) { mutableStateOf(false) }
    var firstCachedRows by remember(state) { mutableStateOf<List<TimelineItem>>(emptyList(), referentialEqualityPolicy()) }
    val timeline = state.feed.home.timeline
    var visibleUrls by remember(state, open, timeline) { mutableStateOf<List<String>>(emptyList()) }
    var cachedImagesReady by remember(state) {
        mutableStateOf(restoredHomeImages == null || savedHome?.posts.isNullOrEmpty())
    }
    var cachedImagesDrawn by remember(state) { mutableStateOf(cachedImagesReady) }
    val view = HomeVisibility(state.navigation.visitId, state.feedScreenRevision, timeline, open,
        foreground && (homeOpen || state.overlay == "profile" || state.overlay == "post"), online,
        selectionReady, cachedImagesDrawn || state.feed.home.posts.isEmpty(),
        if (!cachedImagesReady && firstCachedRows.isNotEmpty()) FeedRef(firstCachedRows) else null, previewService)
    val store = rememberScreenStore<HomeVisibility, Pair<HomeVisibility, HomeIntent>, HomeRead>(
        state to owner, view, HomeVisibility::requests, { request ->
            when (request) {
                is HomeRead.Selection -> {
                    state.feed.home.restoreSelection()
                    selectionReady = true
                    if (request.online) state.feed.resumeHome()
                }
                is HomeRead.Previews -> session.previews.loadVisible(request.service, snapshotFlow { visibleUrls }, limit = 20)
                is HomeRead.RestoreMedia -> {
                    if (restoredHomeImages != null) restoreHomeMedia(firstCachedRows, session, platform, restoredHomeImages)
                    cachedImagesReady = true
                }
                HomeRead.Live -> {
                    val release = session.homeLive.subscribeWithReason(state.feed::homeInvalidated)
                    try { awaitCancellation() } finally { release() }
                }
            }
        },
    ) { current, (target, intent) ->
        if (current.open && current.visit == target.visit && current.revision == target.revision &&
            state.navigation.visitId == target.visit && state.feedScreenRevision == target.revision &&
            state.feed.home.timeline == target.timeline) {
            when (intent) {
                is HomeIntent.Viewport -> {
                    if (!cachedImagesReady && firstCachedRows.isEmpty() && intent.rows.isNotEmpty()) firstCachedRows = intent.rows
                    visibleUrls = intent.rows.mapNotNull { it.link?.let(::publicUrlString) }.distinct().sorted()
                }
                HomeIntent.Drawn -> cachedImagesDrawn = true
            }
        }
    }
    val notifyDrawn = cachedImagesReady && !cachedImagesDrawn && open
    return remember(store, view.visit, view.revision, timeline, notifyDrawn) {
        HomeStartup({ rows -> store.dispatch(view to HomeIntent.Viewport(rows)) },
            if (notifyDrawn) ({ store.dispatch(view to HomeIntent.Drawn) }) else null)
    }
}

private suspend fun restoreHomeMedia(
    firstCachedRows: List<TimelineItem>, session: Session, platform: ScreenPlatform, images: DecodedImageCache,
) {
    coroutineScope {
        val previewImages = firstCachedRows.mapNotNull(TimelineItem::link).distinct().map { url ->
            async { session.previews.load("", url)?.image?.let { TimelineMedia(it, "", TimelineMediaKind.Image, url = it) } }
        }.awaitAll().filterNotNull()
        (firstCachedRows.flatMap(::cachedHomeMedia) + previewImages).distinct().map { media ->
            async {
                val id = media.attachmentId
                if (id == null) platform.restoreHomeImage(media, images)
                else if (session.attachmentLinks.isDenied(id)) null
                else try {
                    session.cachedAttachmentBitmap("$id:thumbnail")
                        ?: session.cachedAttachmentBitmap("$id:original")
                } catch (cancelled: CancellationException) {
                    throw cancelled
                } catch (_: Exception) {
                    null
                }
            }
        }.awaitAll()
    }
}
