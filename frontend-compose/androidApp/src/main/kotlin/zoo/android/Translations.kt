package zoo.android

import android.content.Context
import java.util.Locale
import kotlinx.serialization.json.*
import zoo.Row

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
    var text = (if (count != null) lookup("${key}_$plural") else null) ?: lookup(key) ?: key
    args.forEach { (name, replacement) ->
        text = text.replace("{{$name}}", replacement).replace("{$name}", replacement)
    }
    return text
}
