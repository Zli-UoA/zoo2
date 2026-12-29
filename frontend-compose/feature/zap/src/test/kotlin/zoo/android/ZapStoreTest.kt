package zoo.android

import kotlin.test.*
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.Job
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.async
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import kotlinx.coroutines.withContext
import org.junit.Test

@OptIn(ExperimentalCoroutinesApi::class)
class ZapStoreTest {
    private open class Source : ZapSource {
        val entry = ZapApp("board", "Board", version = "v1")
        override suspend fun catalog(cursor: String?, previous: ZapCatalogPage?) = ZapCatalogPage(listOf(entry), null)
        override suspend fun details(id: String) = entry.copy(version = "v2")
        override suspend fun consent(app: ZapApp): Unit = error("unexpected consent")
        override suspend fun run(app: ZapApp, preview: String?): ZapDocument = error("unexpected run")
    }

    @Test fun aLateCatalogCannotReplaceTheCatalogFromTheNextVisit() = runTest {
        val first = CompletableDeferred<Unit>()
        var reads = 0
        val source = object : Source() {
            override suspend fun catalog(cursor: String?, previous: ZapCatalogPage?): ZapCatalogPage {
                val number = ++reads
                if (number == 1) withContext(NonCancellable) { first.await() }
                return ZapCatalogPage(listOf(entry.copy(name = "Board $number")), null)
            }
        }
        val store = ZapStore(backgroundScope, source, null) {}
        store.dispatch(ZapIntent.Visible(true))
        store.dispatch(ZapIntent.Visible(true))
        runCurrent()
        store.dispatch(ZapIntent.Visible(false))
        runCurrent()
        assertEquals(1, reads)
        store.dispatch(ZapIntent.Visible(true))
        runCurrent()
        first.complete(Unit)
        runCurrent()
        assertEquals(2, reads)
        assertEquals("Board 2", store.state.value.catalog?.items?.single()?.name)
        store.close()
    }

    @Test fun reenteringCatalogKeepsItsWholeRangeUntilTheRefreshSucceedsOrAccessIsDenied() = runTest {
        val waiting = CompletableDeferred<Unit>()
        val calls = mutableListOf<String?>()
        var phase = 0
        val source = object : Source() {
            override suspend fun catalog(cursor: String?, previous: ZapCatalogPage?): ZapCatalogPage {
                calls += cursor
                if (phase == 1 && cursor != null) {
                    waiting.await()
                    throw zoo.ApiException(503)
                }
                if (phase == 2) return ZapCatalogPage(emptyList(), null)
                if (phase == 3) throw zoo.ApiException(403)
                val item = entry.copy(id = cursor ?: "head", name = "v$phase")
                return if (cursor == null) ZapCatalogPage(listOf(item), "next")
                    else ZapCatalogPage(checkNotNull(previous).items + item, null)
            }
        }
        val store = ZapStore(backgroundScope, source, null) {}
        fun resume() {
            store.dispatch(ZapIntent.Visible(false))
            store.dispatch(ZapIntent.Visible(true))
            runCurrent()
        }
        store.dispatch(ZapIntent.Visible(true))
        runCurrent()
        store.dispatch(ZapIntent.More("next"))
        runCurrent()
        val original = assertNotNull(store.state.value.catalog)
        assertEquals(2, original.items.size)
        phase++
        resume()
        assertSame(original, store.state.value.catalog)
        assertEquals(listOf(null, "next", null, "next"), calls)
        waiting.complete(Unit)
        runCurrent()
        assertSame(original, store.state.value.catalog)
        assertTrue(store.state.value.catalogFailed)
        phase++
        resume()
        assertTrue(assertNotNull(store.state.value.catalog).isEmpty)
        phase++
        resume()
        assertNull(store.state.value.catalog)
        assertTrue(store.state.value.catalogFailed)
        store.close()
    }

    @Test fun networkSwitchDiscardsADelayedDenialAndDoesNotFetchOffline() = runTest {
        val release = CompletableDeferred<Unit>()
        var calls = 0
        val source = object : Source() {
            override suspend fun catalog(cursor: String?, previous: ZapCatalogPage?): ZapCatalogPage {
                if (++calls == 2) {
                    withContext(NonCancellable) { release.await() }
                    throw zoo.ApiException(403)
                }
                return ZapCatalogPage(listOf(entry.copy(name = "Board $calls")), null)
            }
        }
        val store = ZapStore(backgroundScope, source, null) {}
        fun switch(connection: Int, online: Boolean = true) {
            store.dispatch(ZapIntent.Visible(true, online, connection))
            runCurrent()
        }
        switch(1)
        switch(2)
        switch(3, false)
        assertEquals(2, calls)
        assertEquals("Board 1", store.state.value.catalog?.items?.single()?.name)
        switch(4)
        release.complete(Unit)
        runCurrent()
        assertEquals(3, calls)
        assertEquals("Board 3", store.state.value.catalog?.items?.single()?.name)
        assertFalse(store.state.value.catalogFailed)
        store.close()
    }

    @Test fun onlyTheDisplayedVersionCanBeApprovedAndConsentIsNotRepeatedOnResume() = runTest {
        val accepted = CompletableDeferred<Unit>()
        val approved = mutableListOf<String>()
        val runs = mutableListOf<String>()
        val source = object : Source() {
            override suspend fun consent(app: ZapApp) {
                approved += app.version
                accepted.await()
            }
            override suspend fun run(app: ZapApp, preview: String?): ZapDocument {
                runs += app.version
                error("run failed")
            }
        }
        val store = ZapStore(backgroundScope, source, null) {}
        store.dispatch(ZapIntent.Visible(true))
        runCurrent()
        store.dispatch(ZapIntent.Open(source.entry))
        runCurrent()
        store.dispatch(ZapIntent.Consent(source.entry))
        assertFalse(store.state.value.consenting)
        val consent = ZapIntent.Consent(assertNotNull(store.state.value.opened))
        store.dispatch(consent)
        store.dispatch(consent)
        runCurrent()
        store.dispatch(ZapIntent.Visible(false))
        accepted.complete(Unit)
        runCurrent()
        assertEquals(listOf("v2"), approved)
        assertTrue(runs.isEmpty())
        store.dispatch(ZapIntent.Visible(true))
        runCurrent()
        assertEquals(listOf("v2"), runs)
        assertTrue(store.state.value.failed)
        assertTrue(assertNotNull(store.state.value.catalog).items.single().consented)
        store.close()
    }

    @Test fun repliesAndShareIdsBelongToThePageThatRequestedThem() = runTest {
        val runtime = ZapRuntimeStore(backgroundScope)
        val old = ZapPrompt("post", "old", listOf("yes"), null)
        val previous = async { runtime.choose(old) }
        runCurrent()
        runtime.dispatch(ZapRuntimeIntent.Ready)
        assertEquals(-1, previous.await())
        val next = ZapPrompt("post", "new", listOf("yes"), null)
        val answer = async { runtime.choose(next) }
        runCurrent()
        runtime.dispatch(ZapRuntimeIntent.Answer(old, 0))
        assertSame(next, runtime.state.value.prompt)
        runtime.dispatch(ZapRuntimeIntent.Answer(next, 0))
        assertEquals(0, answer.await())
        runtime.close()

        val calls = ZapCalls()
        val posting = Job()
        assertTrue(calls.begin("page", 1, true, posting))
        assertFalse(calls.begin("page", 1, true, posting))
        calls.end("page", 1, posting)
        assertFalse(calls.begin("page", 1, true, posting))
        assertTrue(calls.begin("page", 2, true, posting))
        calls.reset()
        assertTrue(posting.isCancelled)
    }
}
