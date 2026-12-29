package zoo.android

import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import kotlinx.coroutines.withContext
import org.junit.Test
import kotlin.test.*

@OptIn(ExperimentalCoroutinesApi::class)
class DocumentPreviewStoreTest {
    @Test fun returningKeepsOnlyTheCurrentDocumentAndDiscardsLateDownloadsAndActions() = runTest {
        val slow = CompletableDeferred<String>()
        val released = mutableListOf<String>()
        val actions = mutableListOf<PreviewAction>()
        var loads = 0
        val store = DocumentPreviewStore(backgroundScope, load = {
            if (++loads == 1) withContext(NonCancellable) { slow.await() } else "current"
        }, release = released::add, perform = actions::add)
        store.visible(true)
        runCurrent()
        val old = store.state.value.attempt
        store.visible(false)
        store.visible(true)
        runCurrent()
        slow.complete("old")
        runCurrent()
        assertEquals("current", store.state.value.content)
        assertEquals(listOf("old"), released)
        store.dispatch(PreviewIntent(old, PreviewAction.RenderFailed))
        store.dispatch(PreviewIntent(old, PreviewAction.Share))
        assertFalse(store.state.value.failed)
        assertTrue(actions.isEmpty())
        store.visible(false)
        store.visible(true)
        runCurrent()
        assertEquals(2, loads)
        store.dispatch(PreviewIntent(store.state.value.attempt, PreviewAction.Share))
        assertEquals(listOf(PreviewAction.Share), actions)
        store.close()
        assertEquals(listOf("old", "current"), released)
    }

    @Test fun videoChecksRightsAgainAndDoesNotReplayARevokedFile() = runTest {
        var reads = 0
        val released = mutableListOf<String>()
        val store = DocumentPreviewStore(backgroundScope, revalidate = true, release = released::add,
            load = { if (++reads == 1) "clip" else error("denied") }, perform = {})
        store.visible(true)
        runCurrent()
        assertEquals("clip", store.state.value.content)
        store.visible(false)
        assertNull(store.state.value.content)
        store.visible(true)
        assertNull(store.state.value.content)
        runCurrent()
        assertTrue(store.state.value.failed)
        assertEquals(2, reads)
        store.close()
        assertEquals(listOf("clip"), released)
    }
}
