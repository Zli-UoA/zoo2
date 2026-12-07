package zoo

import kotlinx.serialization.json.*
import kotlinx.coroutines.CancellationException

fun homePreferenceKey(app: Session, prefix: String): String? =
    homePreferenceKey(app.config.apiBaseUrl, app.config.userId, prefix)

fun homePreferenceKey(base: String, userId: String, prefix: String): String? =
    userId.takeIf { it.isNotEmpty() }?.let {
        prefix + JsonArray(listOf(JsonPrimitive(base), JsonPrimitive(it))).toString()
    }

const val homeTimelinePreferencePrefix = "zoo-home-timeline:v1:"

fun savedHomeTimeline(value: String): String =
    value.takeIf { it in listOf("home", "local", "social") } ?: "home"

suspend fun readHomePreference(app: Session, key: String?): String {
    if (key == null) return ""
    return try {
        app.platform.invoke("storageRead", key)
    } catch (cancelled: CancellationException) {
        throw cancelled
    } catch (_: Exception) {
        ""
    }
}

suspend fun writeHomePreference(app: Session, key: String?, value: String) {
    if (key == null) return
    try {
        app.platform.invoke("storageWrite", obj("key" to key, "value" to value).toString())
    } catch (cancelled: CancellationException) {
        throw cancelled
    } catch (_: Exception) {
        // Posting remains available when local storage is unavailable.
    }
}

fun parseHomePostSettings(raw: String, defaultApub: Boolean = true): Row {
    val value = runCatching { Json.parseToJsonElement(raw) as? JsonObject }.getOrNull()
    val visibility = value?.text("visibility")?.takeIf { it in listOf("public", "unlisted", "followers") } ?: "unlisted"
    val apub = (value?.get("apub") as? JsonPrimitive)?.takeUnless { it.isString }?.booleanOrNull ?: defaultApub
    val channel = (value?.get("channel_id") as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull
        ?.takeIf { it.isNotEmpty() && it.length <= 200 && visibility != "followers" }
    return obj("visibility" to visibility, "apub" to apub, "channel_id" to channel)
}

fun homeReplyVisibility(current: String, parent: String, channelLinked: Boolean = false): String = when {
    channelLinked && current == "followers" -> if (parent == "unlisted") "unlisted" else "public"
    parent == "followers" -> "followers"
    parent == "unlisted" && current == "public" -> "unlisted"
    else -> current
}
