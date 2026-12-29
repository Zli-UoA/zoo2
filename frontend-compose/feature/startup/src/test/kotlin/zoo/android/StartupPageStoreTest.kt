package zoo.android

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull
import kotlin.test.assertSame
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.test.runTest
import kotlinx.coroutines.withContext
import kotlinx.coroutines.yield
import zoo.android.ui.AndroidScreen
import zoo.android.ui.AndroidUiAction
import zoo.android.ui.TopPage

class StartupPageStoreTest {
    @Test fun onlyACompletedHomePageInTheSameWindowAndLanguageCanReplaceTheRenderedRows() {
        val home = SavedHomeDisplay("home", null, emptyMap())
        val rendered = listOf(zoo.android.ui.TimelineItem("a", "作者", "保存済み", ""))
        home.present("ja", rendered)
        val source = StartupHomeSource(home)
        val target = StartupDestination("one", TopPage.Home, null, null, null, null, null)
        val page = StartupPageState(target, true, source)
        assertSame(rendered, page.homeRows("ja"))
        assertNull(page.homeRows("en"))
        assertNull(page.forDisplay(target, true, StartupHomeSource(home.copy())).homeRows("ja"))
        assertEquals(emptyList(), page.copy(timeline = StartupTimeline(source, emptyList())).homeRows("ja"))
        home.clear()
        assertNull(page.homeRows("ja"))
    }

    @Test fun leavingAndReturningToTheSamePostDropsLateContentAndActionsButKeepsTheBadge() = runTest {
        val reads = mutableListOf<CompletableDeferred<AndroidScreen>>()
        var inboxReads = 0
        val source = object : StartupReader {
            override suspend fun inbox(): StartupInbox {
                inboxReads++
                return StartupInbox(CachedNotifications(unreadCount = 3), StartupIndex(emptyList()))
            }
            override suspend fun post(target: StartupDestination, home: StartupHomeSource?): AndroidScreen {
                val answer = CompletableDeferred<AndroidScreen>()
                reads += answer
                return withContext(NonCancellable) { answer.await() }
            }
            override suspend fun timeline(home: StartupHomeSource) = error("Hidden timeline")
            override suspend fun conversation(target: StartupDestination, viewport: CoroutineScope) = error("Hidden room")
        }
        val actions = mutableListOf<AndroidUiAction>()
        val first = StartupDestination("1", TopPage.Notifications, null, null, null, null, "post")
        val next = first.copy(visit = "2")
        val store = StartupPageStore(backgroundScope, StartupPageState(first, true, null), source, actions::add)
        store.display(first, true, null)
        yield()
        store.display(first, false, null)
        store.dispatch(StartupPageAction(first, AndroidUiAction.Back))
        store.display(next, true, null)
        yield()
        assertNull(store.state.value.detail)
        val latest = AndroidScreen.PostLoading(false, false, TopPage.Notifications)
        reads.last().complete(latest)
        yield()
        reads.first().complete(AndroidScreen.PostLoading(true, false, TopPage.Home))
        yield()
        store.dispatch(StartupPageAction(first, AndroidUiAction.Back))
        store.dispatch(StartupPageAction(next, AndroidUiAction.Back))
        assertSame(latest, store.state.value.detail?.screen)
        assertEquals(3, store.state.value.inbox?.notifications?.unreadCount)
        assertEquals(1, inboxReads)
        assertEquals(2, reads.size)
        assertEquals(listOf<AndroidUiAction>(AndroidUiAction.Back), actions)
        store.close()
    }
}
