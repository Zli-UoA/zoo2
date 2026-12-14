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

    @Test fun interpolatesOnlyPlaceholdersInTheTranslation() {
        val labels = Json.parseToJsonElement(
            """{"attribution":"Posted from {{app}}","legacy":"{app} by {{name}} ({unknown})"}"""
        ).jsonObject
        val args = mapOf("app" to "Foo {app} {{name}}", "name" to "Alice")
        assertEquals("Posted from Foo {app} {{name}}", translateDictionary(labels, "en", "attribution", args))
        assertEquals("Foo {app} {{name}} by Alice ({unknown})", translateDictionary(labels, "en", "legacy", args))
    }

    /** Web の `locale.test.ts` と同じ対応。 */
    @Test fun matchesDeviceLanguageTagsToTheSupportedDictionaries() {
        mapOf(
            "ja-JP" to "ja", "en-GB" to "en", "en" to "en",
            "zh-TW" to "zh-Hant", "zh-HK" to "zh-Hant", "zh-MO" to "zh-Hant", "zh-CN" to "zh-Hans", "zh-SG" to "zh-Hans",
            "zh-Hans-HK" to "zh-Hans", "zh-Hant-CN" to "zh-Hant", "zh-Hant-TW" to "zh-Hant",
            "yue-Hant-HK" to "yue", "yue-HK" to "yue", "zh-yue-HK" to "yue", "zh" to "zh-Hans",
            "ko" to "ko-KR", "ko-KR" to "ko-KR", "ko-KP" to "ko-KP", "ko_KP" to "ko-KP",
            "fr-FR" to null,
        ).forEach { (tag, expected) -> assertEquals(expected, matchAppLocale(tag), tag) }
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

/** テストで使う、名前のない添付の表示名（日本語の辞書と同じ）。 */
internal val testMediaName: (zoo.android.ui.TimelineMediaKind) -> String =
    { if (it == zoo.android.ui.TimelineMediaKind.Video) "動画" else "画像" }
