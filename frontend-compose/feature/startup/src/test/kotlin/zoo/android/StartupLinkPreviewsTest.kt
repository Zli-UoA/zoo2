package zoo.android

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.runTest
import kotlinx.coroutines.yield
import zoo.PreviewData

class StartupLinkPreviewsTest {
    @Test fun simultaneousRowsShareOneLookupAndAnExpiredVisitCannotPublishACard() = runTest {
        val cards = mutableMapOf<String, PreviewData?>()
        val results = mutableListOf<CompletableDeferred<PreviewData?>>()
        val previews = StartupLinkPreviews(cards) {
            CompletableDeferred<PreviewData?>().also(results::add).await()
        }
        var visible = true
        repeat(2) { launch { previews.restore("same") { visible } } }
        yield()
        results.single().complete(null)
        yield()
        previews.restore("same") { visible }
        assertTrue("same" in cards)
        assertEquals(1, results.size)
        launch { previews.restore("another") { visible } }
        yield()
        visible = false
        results.last().complete(PreviewData("以前", "", "", "", ""))
        yield()
        assertFalse("another" in cards)
        previews.restore("another") { visible }
        assertEquals(2, results.size)
        visible = true
        launch { previews.restore("another") { visible } }
        yield()
        results.last().complete(PreviewData("現在", "", "", "", ""))
        yield()
        assertEquals("現在", cards["another"]?.title)
        assertEquals(3, results.size)
    }
}
