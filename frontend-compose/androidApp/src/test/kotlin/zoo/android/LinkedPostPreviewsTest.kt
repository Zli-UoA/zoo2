package zoo.android

import kotlinx.coroutines.test.runTest
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.runCurrent
import org.junit.Assert.*
import org.junit.Test
import zoo.*
import zoo.android.ui.PostPreview
import zoo.android.ui.TimelineMediaKind

class LinkedPostPreviewsTest {
    private val noName: (TimelineMediaKind) -> String = { error("unused") }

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
        slowFailure.complete(Unit)
        refresh.join()
        assertEquals("開場は10時です。", (source.read("one") as PostPreview.Loaded).body)

        allowed = false
        source.invalidate()
        source.refresh(setOf("one"), true)
        assertEquals(PostPreview.Unavailable, source.read("one"))
        assertEquals(listOf(listOf("one", "missing"), listOf("one"), listOf("one")), requests)
    }
}
