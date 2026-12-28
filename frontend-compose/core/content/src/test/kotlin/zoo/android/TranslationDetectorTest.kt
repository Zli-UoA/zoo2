package zoo.android

import java.io.File
import kotlin.test.Test
import kotlin.test.assertTrue
import kotlin.test.assertNull
import kotlin.test.assertFalse
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.*
import zoo.text

class TranslationDetectorTest {
    @Test
    fun revisitsReuseBothOutcomesOnlyForTheSameSourceAndTarget() = runTest {
        val detector = TranslationDetector(backgroundScope)
        val source = TranslationDetector.Source("id", "v1", "明日の展示の準備ができました。", "en")
        assertTrue(detector.suggest(source))
        assertTrue(detector.cached(source) == true)
        val japanese = source.copy(target = "ja")
        assertNull(detector.cached(japanese))
        assertFalse(detector.suggest(japanese))
        assertTrue(detector.cached(japanese) == false)
        assertNull(detector.cached(source.copy(text = "Edited")))
        assertNull(detector.cached(source.copy(version = "v2")))
        assertNull(TranslationDetector(backgroundScope).cached(source))
    }

    @Test
    fun suggestionsStayWithinTheSharedWebCorpusLimits() {
        val corpus = Json.parseToJsonElement(File("../../../client-types/fixtures/translation-detect-corpus.json").readText()).jsonArray
        // frontend/src/lib/translationDetect.corpusSuite.ts と同じ上限。各組は全件と8文字以上の件数。
        val limits = mapOf(
            "ja" to listOf(0, 42, 0, 20),
            "en" to listOf(4, 144, 3, 57),
            "zh" to listOf(0, 123, 0, 39),
            "ko" to listOf(0, 141, 0, 45),
        )
        val counts = limits.mapValues { IntArray(4) }
        var correct = 0
        for (item in corpus) {
            val row = item.jsonObject
            val text = row.text("text")
            val expected = row.text("expected").let { if (it == "latin") "en" else it }
            val detected = detectScript(text)
            if (expected == detected) correct++
            val long = detectableText(text).codePoints().filter(Character::isLetter).count() >= 8
            for ((family, totals) in counts) {
                val offer = detected != null && detected != "other" && detected != family
                val foreign = family == "en" && row.text("category") in setOf("fr", "de", "es", "latin-other")
                if (offer == (expected.isNotEmpty() && (family != expected || foreign))) continue
                val index = if (offer) 0 else 1
                totals[index]++
                if (long) totals[index + 2]++
            }
        }
        assertTrue(correct >= 357, "correct=$correct")
        for ((family, totals) in counts) {
            assertTrue(totals.indices.all { totals[it] <= limits.getValue(family)[it] }, "$family: ${totals.toList()}")
        }
    }
}
