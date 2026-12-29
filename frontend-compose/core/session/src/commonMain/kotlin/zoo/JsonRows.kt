package zoo

import kotlinx.serialization.json.*

fun JsonElement.rows(): List<Row> =
    when (this) {
        is JsonArray -> mapNotNull { it as? JsonObject }
        is JsonObject ->
            if ("txid" in this)
                get("data")
                    ?.let { (it as? JsonArray)?.mapNotNull { row -> row as? JsonObject } }
                    .orEmpty()
            else emptyList()
        else -> emptyList()
    }

fun obj(vararg values: Pair<String, Any?>) = buildJsonObject {
    values.forEach { (key, value) ->
        put(
            key,
            when (value) {
                null -> JsonNull
                is JsonElement -> value
                is String -> JsonPrimitive(value)
                is Boolean -> JsonPrimitive(value)
                is Number -> JsonPrimitive(value)
                else -> error("Unsupported JSON value for $key")
            },
        )
    }
}

private val emptyObject = JsonObject(emptyMap())
private val emptyArray = JsonArray(emptyList())

fun JsonElement.objectOrEmpty() = this as? JsonObject ?: emptyObject

// 同じ列でも JSON のまま届く場合と、文字列に格納されている場合がある。
// 欠けている列や null を空文字に変換すると、行を読むたびに解析例外が発生する。
private fun Row.embeddedJson(key: String): JsonElement? {
    val value = get(key)
    if (value !is JsonPrimitive || !value.isString) return value
    if (value.content.isBlank()) return null
    return try {
        json.parseToJsonElement(value.content)
    } catch (_: IllegalArgumentException) {
        null
    }
}

fun Row.nested(key: String): JsonObject = embeddedJson(key) as? JsonObject ?: emptyObject

fun Row.array(key: String): JsonArray = embeddedJson(key) as? JsonArray ?: emptyArray
