package zoo.android

import java.io.File
import kotlin.test.*
import kotlinx.serialization.json.*

/** Android のコードが使う翻訳キーが、7 言語すべての辞書にあること（ないと日本語のまま、またはキーが出る）。 */
class TranslationKeysTest {
    private val root = generateSequence(File("").absoluteFile) { it.parentFile }.first { File(it, "frontend/src/lib/i18n/locales").isDirectory }
    private val locales = File(root, "frontend/src/lib/i18n/locales").listFiles { f -> f.extension == "json" }!!.associate {
        it.nameWithoutExtension to Json.parseToJsonElement(it.readText()).jsonObject
    }
    /** `t("a.b")` などは最初の引数、`phoneLabel(context, "a.b", …)` は 2 番目の引数がキー。 */
    private val call = Regex("""(?:(?:androidLabel|\.t|\bt|appText)\(|phoneLabel\(\s*[\w@.]+\s*,)\s*"([A-Za-z][A-Za-z0-9_]*(?:\.[A-Za-z0-9_]+)+)"""")

    private fun has(dictionary: JsonObject, key: String): Boolean {
        fun lookup(path: String): JsonElement? {
            var value: JsonElement? = dictionary
            path.split('.').forEach { value = (value as? JsonObject)?.get(it) }
            return value
        }
        return lookup(key) is JsonPrimitive || lookup("${key}_other") is JsonPrimitive
    }

    @Test fun keyPatternFindsEveryCallForm() {
        val source = """
            androidLabel("a.one", "x"); session.t("a.two"); t( "a.three" ); context.appText("a.four")
            phoneLabel(context, "a.five", "Answer"); phoneLabel(this@MainActivity, "a.six", "Close")
            phoneLabel(context, "sip.answer", "Answer")
        """
        assertEquals(listOf("a.one", "a.two", "a.three", "a.four", "a.five", "a.six", "sip.answer"),
            call.findAll(source).map { it.groupValues[1] }.toList())
        assertEquals(emptyList(), call.findAll("""format("a.b"); phoneLabel(context, fallback = "a.c")""").map { it.value }.toList())
    }

    @Test fun everyUsedKeyExistsInEveryLanguage() {
        assertEquals(setOf("ja", "en", "ko-KP", "ko-KR", "yue", "zh-Hans", "zh-Hant"), locales.keys)
        val compose = File(root, "frontend-compose")
        val modules = Json.parseToJsonElement(File(compose, "gradle/modules.json").readText()).jsonObject
        val sources = modules.keys.filterNot { it.startsWith("testing:") || it == "ui-preview" }.flatMap { module ->
            val directory = File(compose, module.replace(':', '/'))
            listOf("main", "commonMain", "androidMain").flatMap { source ->
                File(directory, "src/$source/kotlin").walkTopDown().filter { it.extension == "kt" }.toList()
            }
        }
        val used = sources.flatMap { file -> call.findAll(file.readText()).map { it.groupValues[1] to file.name } }.toSet()
        assertTrue(used.size > 100, "keys found: ${used.size}")
        val missing = used.flatMap { (key, file) ->
            locales.filterValues { !has(it, key) }.keys.map { "$key ($file): $it" }
        }.distinct().sorted()
        assertEquals(emptyList(), missing)
    }
}
