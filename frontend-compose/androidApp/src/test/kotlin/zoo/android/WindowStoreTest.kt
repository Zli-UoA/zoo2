package zoo.android

import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.awaitCancellation
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue
import zoo.mvi.ScreenStore
import zoo.shell.*

@OptIn(ExperimentalCoroutinesApi::class)
class WindowStoreTest {
    private val tab = Destination("visit", "/bubble", null, null, null, 0, null)
    private val shown = Window(tab, visible = true, online = true, denied = false)

    @Test fun bubbleKeepsReadingForParticipantsOnlyAndHidingStopsAllNetworkReads() = runTest {
        val active = mutableSetOf<WindowRead>()
        val started = mutableListOf<WindowRead>()
        val sends = mutableListOf<String>()
        val store = ScreenStore<Window, String, WindowRead>(backgroundScope, shown, Window::subscriptions, { read ->
            started += read
            if (read == WindowRead.PostSettings || read == WindowRead.SavedPins) return@ScreenStore
            active += read
            try { awaitCancellation() } finally { active -= read }
        }) { current, text -> if (current.visible) sends += text }
        store.display(shown)
        runCurrent()
        store.display(shown.copy(target = tab.copy(overlay = "bubble-participants")))
        runCurrent()
        assertTrue(WindowRead.Bubble in active)
        val people = shown.copy(target = tab.copy(overlay = "people"), peopleQuery = "A")
        store.display(people)
        runCurrent()
        store.display(people.copy(peopleQuery = "AB"))
        runCurrent()
        assertEquals(setOf(WindowRead.Pins("/bubble"), WindowRead.People("AB")), active)
        store.display(shown.copy(contentVisible = false))
        runCurrent()
        assertEquals(setOf<WindowRead>(WindowRead.Pins("/bubble")), active)
        assertEquals(1, started.count { it == WindowRead.Bubble })
        store.dispatch("one")
        store.dispatch("two")
        store.display(shown.copy(visible = false))
        runCurrent()
        assertTrue(active.isEmpty())
        store.display(shown)
        runCurrent()
        assertEquals(2, started.count { it == WindowRead.Bubble })
        assertEquals(1, started.count { it == WindowRead.SavedPins })
        store.close()
        store.dispatch("after close")
        runCurrent()
        assertEquals(listOf("one", "two"), sends)
        assertTrue(active.isEmpty())
    }

    @Test fun revokedOrOfflineWindowsDoNotReadThreadDetails() {
        val thread = shown.copy(target = tab.copy(route = "/channels/a", channel = "a", thread = "root"))
        val details = WindowRead.Thread("a", "root")
        assertTrue(details in thread.subscriptions())
        assertFalse(details in thread.copy(denied = true).subscriptions())
        assertFalse(details in thread.copy(online = false).subscriptions())
    }

    @Test fun aProfileRestoresBeforeLiveReadsAndRetryingTheAccountLeavesItsTimelineAlone() {
        val profile = Feed(4, "actor", true, true, true, false, 2, 0)
        assertEquals(setOf<FeedRead>(FeedRead.Restore(4)), profile.subscriptions())
        val ready = profile.copy(restored = true)
        val retry = ready.copy(retryAccount = 1)
        assertEquals(setOf<FeedRead>(FeedRead.Account(4, "actor", 1)), retry.subscriptions() - ready.subscriptions())
        assertEquals(setOf<FeedRead>(FeedRead.Restore(4)), retry.copy(visible = false).subscriptions())
    }
}
