package zoo.android

import android.content.Context
import java.util.Locale
import kotlinx.serialization.json.*
import zoo.Row

private val translationPlaceholder = Regex("""\{\{([^{}]+)\}\}|\{([^{}]+)\}""")

internal fun readAndroidDictionary(context: Context, locale: String): Row =
    context.assets.open("locales/$locale.json").bufferedReader().use { zoo.json.parseToJsonElement(it.readText()).jsonObject }

internal fun translateDictionary(dictionary: Row, locale: String, key: String, args: Map<String, String>): String {
    fun lookup(path: String): String? {
        var value: JsonElement? = dictionary
        path.split('.').forEach { value = (value as? JsonObject)?.get(it) }
        return (value as? JsonPrimitive)?.content
    }
    val count = args["count"]?.toDoubleOrNull()
    // English uses one/other; ja, zh, yue and ko use other.
    val plural = if (Locale.forLanguageTag(locale).language == "en" && count == 1.0) "one" else "other"
    val text = (if (count != null) lookup("${key}_$plural") else null) ?: lookup(key) ?: key
    if (args.isEmpty()) return text
    return translationPlaceholder.replace(text) { match ->
        val name = match.groups[1]?.value ?: match.groupValues[2]
        args[name] ?: match.value
    }
}

/** 辞書のある表示言語（`frontend/src/lib/i18n/locale.ts` の `LOCALES` と同じ）。 */
internal val appLocales = listOf("ja", "en", "zh-Hant", "zh-Hans", "yue", "ko-KR", "ko-KP")

/** 設定の言語一覧に出す名前と並び。名前はそれぞれの言語で書く。 */
internal val appLanguageNames = linkedMapOf("ja" to "日本語", "en" to "English", "ko-KR" to "한국어", "ko-KP" to "조선말",
    "zh-Hans" to "简体中文", "zh-Hant" to "繁體中文", "yue" to "粵語")

/** アプリの言語も端末の言語も対応辞書に当たらないときの言語（Web の `DEFAULT_LOCALE` と同じ）。 */
internal const val DefaultAppLocale = "ja"

/**
 * 端末の言語タグ（`zh-Hant-TW`、`ko_KP` など）を対応辞書の言語に当てる。Web の `matchLocale` と同じ規則で、
 * 文字体系の指定を地域より優先し、文字体系も地域もない中国語は簡体字にする。対応しない言語は null。
 */
internal fun matchAppLocale(tag: String): String? {
    val parts = tag.lowercase(Locale.ROOT).replace('_', '-').split('-')
    val language = parts.first()
    val subtags = parts.drop(1)
    return when {
        language == "ja" || language == "en" || language == "yue" -> language
        language == "ko" -> if ("kp" in subtags) "ko-KP" else "ko-KR"
        language != "zh" -> null
        "yue" in subtags -> "yue"
        "hant" in subtags -> "zh-Hant"
        "hans" in subtags -> "zh-Hans"
        subtags.any { it in setOf("tw", "hk", "mo") } -> "zh-Hant"
        else -> "zh-Hans"
    }
}

/** アプリで選んだ言語を優先し、未選択なら端末の言語を優先順に対応辞書へ当てる（Web の `resolveLocale` と同じ）。 */
internal fun resolveAppLocale(saved: String?, deviceLanguages: List<String>): String =
    saved?.takeIf { it in appLocales } ?: deviceLanguages.firstNotNullOfOrNull(::matchAppLocale) ?: DefaultAppLocale

/**
 * 端末の言語設定（優先順）。アプリの `resources` の言語リストは、APK に言語別リソース（`res/values-ja` など）が
 * あるとその言語を先頭に並べ替えられるので使わず、並べ替えを受けていないシステムの言語リストを読む。
 */
@Suppress("UNUSED_PARAMETER")
internal fun deviceLanguageTags(context: Context): List<String> {
    val locales = android.content.res.Resources.getSystem().configuration.locales
    return (0 until locales.size()).map { locales[it].toLanguageTag() }
}

/** 表示言語。ログイン前の画面、ログイン後の Session、通知・Worker のどこでもこれを使う。 */
internal fun appLocale(context: Context): String = resolveAppLocale(
    context.getSharedPreferences("preferences", Context.MODE_PRIVATE).getString("locale", null),
    deviceLanguageTags(context),
)

/**
 * ログイン前の画面、通知、更新の処理など、Session がない所の翻訳。表示言語（[appLocale]。アプリで選んだ言語、
 * 未選択なら端末の言語）の辞書を assets から読む。ログイン後の画面は Session の `t` を使う（同じ辞書と同じ言語）。
 */
internal class AppTranslator(context: android.content.Context) {
    private val context = context.applicationContext
    val locale: String get() = appLocale(context)

    fun t(key: String, vararg args: Pair<String, String>): String {
        val current = locale
        val dictionary = synchronized(dictionaries) {
            dictionaries.getOrPut(current) {
                runCatching {
                    context.assets.open("locales/$current.json").bufferedReader().use { zoo.json.parseToJsonElement(it.readText()) as Row }
                }.getOrElse { JsonObject(emptyMap()) }
            }
        }
        return translateDictionary(dictionary, current, key, args.toMap())
    }

    private companion object {
        val dictionaries = mutableMapOf<String, Row>()
    }
}

/** Context から翻訳する（Composable でない所、Toast・通知・Worker）。 */
internal fun android.content.Context.appText(key: String, vararg args: Pair<String, String>): String =
    AppTranslator(this).t(key, *args)
