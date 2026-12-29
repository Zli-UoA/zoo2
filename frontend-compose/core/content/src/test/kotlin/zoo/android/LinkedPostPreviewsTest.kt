package zoo.android

import androidx.compose.runtime.snapshots.Snapshot
import kotlinx.coroutines.test.runTest
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.runCurrent
import org.junit.Assert.*
import org.junit.Test
import zoo.*
import zoo.android.ui.PostPreview
import zoo.android.ui.TimelineMediaKind

class LinkedPostPreviewsTest {
    private val noName: (TimelineMediaKind) -> String = { error("unused") }

    @OptIn(kotlinx.coroutines.ExperimentalCoroutinesApi::class)
    @Test fun aNewVisitDoesNotAcceptAnOldResponseForTheSamePost() = runTest {
        val delayed = CompletableDeferred<Unit>()
        var calls = 0
        val source = LinkedPostPreviews({ ids ->
            val text = if (++calls == 1) { delayed.await(); "old" } else "current"
            ids.map { obj("id" to it, "content" to text) }
        }, "https://zoo.example", noName)
        val observer = backgroundScope.launch { source.observe { {} } }
        source.watch("post")
        advanceTimeBy(61)
        source.release("post")
        source.watch("post")
        Snapshot.sendApplyNotifications()
        delayed.complete(Unit)
        runCurrent()
        assertEquals(PostPreview.Loading, source.read("post"))
        advanceTimeBy(61)
        assertEquals("current", (source.read("post") as PostPreview.Loaded).body)
        observer.cancelAndJoin()
    }

    @Test fun deletionDropsBothAnActiveRequestAndAnIdleCopyWithoutClearingOtherRows() = runTest {
        val started = CompletableDeferred<Unit>()
        val finish = CompletableDeferred<Unit>()
        var calls = 0
        val source = LinkedPostPreviews({ ids ->
            if (++calls == 2) {
                started.complete(Unit)
                finish.await()
            }
            ids.map { obj("id" to it, "content" to it, "visibility" to "public") }
        }, "https://zoo.example", noName)
        val ids = setOf("active", "idle", "keep")
        ids.forEach(source::watch)
        source.refresh(ids, false)
        source.release("idle")
        val reading = launch { source.refresh(ids - "idle", true) }
        started.await()
        source.discard(ActivityPubAccess.Removal.Post("active"))
        source.discard(ActivityPubAccess.Removal.Post("idle"))
        finish.complete(Unit)
        reading.join()
        source.watch("idle")
        assertEquals(PostPreview.Unavailable, source.read("active"))
        assertEquals(PostPreview.Loading, source.read("idle"))
        assertEquals("keep", (source.read("keep") as PostPreview.Loaded).body)
    }

    @Test fun goneResponseDropsTheDisplayedPostIncludingAfterARevisit() = runTest {
        var gone = false
        val source = LinkedPostPreviews({ ids ->
            if (gone) throw ApiException(410)
            ids.map { obj("id" to it, "content" to "公開時", "visibility" to "public") }
        }, "https://zoo.example", noName)
        source.watch("post")
        source.refresh(setOf("post"), false)
        assertTrue(source.read("post") is PostPreview.Loaded)
        gone = true
        source.invalidate()
        source.refresh(setOf("post"), true)
        assertEquals(PostPreview.Unavailable, source.read("post"))
        source.release("post")
        source.watch("post")
        assertFalse(source.read("post") is PostPreview.Loaded)
    }

    @OptIn(kotlinx.coroutines.ExperimentalCoroutinesApi::class)
    @Test fun aNewLinkLoadsWhileAnotherLinkWaitsToRetry() = runTest {
        val requests = mutableListOf<List<String>>()
        val source = LinkedPostPreviews({ ids ->
            requests += ids
            if (requests.size == 1) throw ApiException(503)
            ids.map { obj("id" to it, "content" to it) }
        }, "https://zoo.example", noName)
        source.watch("first")
        val observer = backgroundScope.launch { source.observe { {} } }
        advanceTimeBy(61)
        source.watch("new")
        Snapshot.sendApplyNotifications()
        advanceTimeBy(61)
        assertEquals("new", (source.read("new") as PostPreview.Loaded).body)
        assertEquals(PostPreview.Loading, source.read("first"))
        assertEquals(listOf(listOf("first"), listOf("new")), requests)
        advanceTimeBy(1_000)
        assertEquals("first", (source.read("first") as PostPreview.Loaded).body)
        assertEquals(listOf(listOf("first"), listOf("new"), listOf("first")), requests)
        observer.cancelAndJoin()
    }

    @Test fun onlyRecentPublicResultsSurviveScrolling() = runTest {
        var now = 100L
        var reads = 0
        val source = LinkedPostPreviews({ ids ->
            reads++
            ids.map { id -> obj("id" to id, "content" to id, "visibility" to if (id == "private") "followers" else "public") }
        }, "https://zoo.test", noName, 1, { now })
        suspend fun show(id: String) { source.watch(id); source.refresh(setOf(id), false); source.release(id) }
        show("one"); show("one")
        assertEquals(1, reads)
        show("private"); show("private")
        assertEquals(3, reads)
        show("two"); show("one")
        assertEquals(5, reads)
        now += 30_001
        show("one")
        assertEquals(6, reads)
        source.suspendDisplay()
        show("one")
        assertEquals(7, reads)
    }

    @OptIn(kotlinx.coroutines.ExperimentalCoroutinesApi::class)
    @Test fun keepsThePreviewDuringRevalidationAndDropsTheBodyWhenTheReaderLosesAccess() = runTest {
        var allowed = true
        val slowFailure = CompletableDeferred<Unit>()
        val requests = mutableListOf<List<String>>()
        val source = LinkedPostPreviews({ ids ->
            requests += ids
            when {
                requests.size == 2 -> {
                    slowFailure.await()
                    throw ApiException(503)
                }
                allowed -> listOf(obj("post" to obj("id" to "one", "display_name" to "なぎ", "content" to "開場は10時です。")))
                else -> emptyList()
            }
        }, "https://zoo.example", noName)
        source.watch("one")
        source.watch("one")
        source.watch("missing")
        source.refresh(setOf("one", "missing"), false)
        assertEquals("開場は10時です。", (source.read("one") as PostPreview.Loaded).body)
        assertEquals(PostPreview.Unavailable, source.read("missing"))
        source.release("one")
        source.refresh(setOf("one"), false)
        assertEquals(1, requests.size)

        source.invalidate()
        val refresh = launch { source.refresh(setOf("one"), true) }
        runCurrent()
        assertEquals("開場は10時です。", (source.read("one") as PostPreview.Loaded).body)
        allowed = false
        slowFailure.complete(Unit)
        runCurrent()
        assertEquals("開場は10時です。", (source.read("one") as PostPreview.Loaded).body)
        refresh.join()
        assertEquals(PostPreview.Unavailable, source.read("one"))
        assertEquals(listOf(listOf("one", "missing"), listOf("one"), listOf("one")), requests)
    }

    @OptIn(kotlinx.coroutines.ExperimentalCoroutinesApi::class)
    @Test fun theFirstNotificationRechecksPreviewsAndReturningRowsUseFreshData() = runTest {
        var text = "旧本文"
        var notify: (() -> Unit)? = null
        val requests = mutableListOf<List<String>>()
        val source = LinkedPostPreviews({ ids ->
            requests += ids
            ids.map { obj("id" to it, "content" to text, "visibility" to "public") }
        }, "https://zoo.example", noName)
        fun start() = backgroundScope.launch { source.observe { listener ->
            notify = listener
            val unsubscribe: () -> Unit = { notify = null }
            unsubscribe
        } }
        fun settle() {
            Snapshot.sendApplyNotifications()
            advanceTimeBy(61)
            runCurrent()
        }
        source.watch("opened")
        source.watch("offscreen")
        var observer = start()
        settle()
        source.release("offscreen")
        settle()
        observer.cancelAndJoin()

        observer = start()
        settle()
        text = "オフライン中に編集した本文"
        source.watch("offscreen")
        settle()
        assertEquals(text, (source.read("offscreen") as PostPreview.Loaded).body)

        text = "購読成立前に編集した本文"
        checkNotNull(notify).invoke()
        settle()
        assertEquals(text, (source.read("opened") as PostPreview.Loaded).body)
        assertEquals(text, (source.read("offscreen") as PostPreview.Loaded).body)
        assertEquals(listOf(listOf("opened", "offscreen"), listOf("opened"), listOf("offscreen"),
            listOf("opened", "offscreen")), requests)
        observer.cancelAndJoin()
    }
}
