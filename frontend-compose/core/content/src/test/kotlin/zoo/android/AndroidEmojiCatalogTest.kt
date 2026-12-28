package zoo.android

import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import java.io.File
import kotlin.test.Test
import kotlin.test.assertEquals
import zoo.android.ui.rankEmojiChoices

class AndroidEmojiCatalogTest {
    @OptIn(ExperimentalCoroutinesApi::class)
    @Test fun prefetchesEveryImageWithBoundedConcurrencyEvenIfAnImageFails() = runTest {
        val urls = List(20) { "emoji-$it" }
        val started = mutableListOf<String>()
        val release = CompletableDeferred<Unit>()
        val prefetch = launch {
            prefetchEmojiImages(urls) { url ->
                started.add(url)
                release.await()
                if (url == urls.first()) error("Image unavailable")
            }
        }
        runCurrent()
        assertEquals(urls.take(FOREGROUND_IMAGE_PARALLELISM), started)
        release.complete(Unit)
        prefetch.join()
        assertEquals(urls.size, started.size)
        assertEquals(urls.toSet(), started.toSet())
    }

    @Test fun japaneseNameMatchRanksBeforeTagMatch() = runTest {
        val catalog = AndroidEmojiCatalog("ja", "未分類", ::readBundledAsset)
        val candidates = catalog.unicode().filter { it.glyph in setOf("😵", "🥴") }
        assertEquals(listOf("🥴", "😵"), candidates.map { it.glyph })
        assertEquals(listOf("😵", "🥴"), rankEmojiChoices(candidates, "めまい").map { it.glyph })
    }

    private fun readBundledAsset(name: String): String {
        val directory = if ('/' in name) "../../../frontend/public/emojibase-data"
            else "../../../frontend/src/lib/emoji"
        return File(directory, name).readText()
    }
}
