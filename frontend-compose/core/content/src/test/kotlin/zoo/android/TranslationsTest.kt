package zoo.android

import kotlin.test.*
import kotlinx.serialization.json.*

class TranslationsTest {
    private val dictionary = Json.parseToJsonElement("""{"threads":{"replyCount_one":"{{count}} reply","replyCount_other":"{{count}} replies"},"plain":"Hello {{name}}"}""").jsonObject

    @Test fun resolvesPluralKeysAndInterpolatesArguments() {
        assertEquals("1 reply", translateDictionary(dictionary, "en", "threads.replyCount", mapOf("count" to "1")))
        assertEquals("0 replies", translateDictionary(dictionary, "en", "threads.replyCount", mapOf("count" to "0")))
        assertEquals("2 replies", translateDictionary(dictionary, "en", "threads.replyCount", mapOf("count" to "2")))
        assertEquals("1 replies", translateDictionary(dictionary, "ja", "threads.replyCount", mapOf("count" to "1")))
        assertEquals("Hello Zoo", translateDictionary(dictionary, "ja", "plain", mapOf("name" to "Zoo")))
        assertEquals("missing", translateDictionary(dictionary, "ja", "missing", emptyMap()))
    }

    @Test fun prefersTheSavedLanguageThenTheFirstSupportedDeviceLanguage() {
        assertEquals("yue", resolveAppLocale("yue", listOf("en-US")))
        assertEquals("en", resolveAppLocale(null, listOf("en-US", "ja-JP")))
        assertEquals("zh-Hant", resolveAppLocale("invalid", listOf("fr", "zh-TW", "en")))
        assertEquals("ko-KR", resolveAppLocale(null, listOf("de-DE", "ko-KR")))
        assertEquals(DefaultAppLocale, resolveAppLocale(null, emptyList()))
        assertEquals("ja", resolveAppLocale(null, listOf("fr")))
    }
}
