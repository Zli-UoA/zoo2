package zoo

import kotlinx.coroutines.*
import kotlinx.serialization.json.*

enum class DraftTarget(val lang: String, val fallback: String, val form: String? = null) {
    Polite("ja", "日本語", "polite"),
    Plain("ja", "日本語", "plain"),
    English("en", "英語"),
    Simplified("zh-hans", "簡体字中国語"),
    Traditional("zh-hant", "繁体字中国語"),
    Korean("ko", "韓国語"),
}

fun translationTarget(locale: String) = when (locale) {
    "zh-Hans" -> "zh-hans"
    "zh-Hant", "yue" -> "zh-hant"
    "ko-KR", "ko-KP" -> "ko"
    "ja" -> "ja"
    else -> "en"
}

fun translationTooLong(text: String): Boolean {
    if (text.length <= 4000) return false
    var count = 0
    var previousHigh = false
    for (c in text) {
        if (!(previousHigh && c.isLowSurrogate()) && ++count > 4000) return true
        previousHigh = c.isHighSurrogate()
    }
    return false
}

internal fun translationError(error: Exception, draft: Boolean): String {
    if (error !is ApiException) return "common.errors.network"
    return when (error.body?.text("code")) {
        "TRANSLATION_INCOMPLETE" -> if (draft) "translation.errors.incomplete" else "translation.errors.messageIncomplete"
        "TRANSLATION_TEXT_TOO_LONG" -> if (draft) "translation.errors.tooLong" else "translation.errors.messageTooLong"
        "E2EE_TRANSLATION_UNAVAILABLE" -> "translation.errors.encrypted"
        else -> when (error.status) {
            400 -> "common.errors.badRequest"
            401 -> "common.errors.unauthorized"
            403 -> "common.errors.forbidden"
            404 -> "common.errors.notFound"
            409 -> "common.errors.conflict"
            429 -> "translation.errors.busy"
            502 -> "translation.errors.failed"
            503 -> "translation.errors.unavailable"
            in 500..599 -> "common.errors.server"
            else -> "common.errors.unexpected"
        }
    }
}

/** Session ごとにメインスレッドで共有する。下書きはキャッシュにも進行中の一覧にも残さない。 */
class TranslationClient(
    private val api: RequestApi,
    scope: CoroutineScope,
    private val allowed: (String) -> Boolean,
    private val onEncrypted: (String) -> Unit,
    private val report: (String) -> Unit,
    private val connection: () -> Int = { 0 },
    private val access: () -> Any = { Unit },
) {
    private data class Key(
        val channel: String, val id: String, val version: String, val content: String, val target: String, val permission: Any,
    )
    private data class Attempt(val key: Key, val connection: Int)
    private val pending = SharedReadRequests<Attempt, String?>(scope)
    private var lastPermission = access()
    private val cache = linkedMapOf<Key, String>()
    private var closed = false

    fun available(channel: String) = !closed && channel.isNotBlank() && allowed(channel)

    private suspend fun request(
        channel: String, body: Row, draft: Boolean, current: () -> Boolean = { true },
    ): String? {
        try {
            val response = api.request("/api/translate", "POST", body, beforeSend = {
                currentCoroutineContext().ensureActive()
                if (!current() || !available(channel)) throw TranslationDisabled()
            })
            currentCoroutineContext().ensureActive()
            if (!current() || !available(channel)) return null
            val result = response.jsonObject.getValue("data").jsonObject.getValue("translated_text").jsonPrimitive
            if (!result.isString || result.content.isBlank()) {
                report("translation.errors.failed")
                return null
            }
            return result.content
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (_: TranslationDisabled) {
            return null
        } catch (failure: Exception) {
            currentCoroutineContext().ensureActive()
            if (!current()) return null
            val notify = available(channel)
            if (failure.deniesDisplayAccess) cache.keys.removeAll { it.channel == channel }
            if (failure is ApiException && failure.body?.text("code") == "E2EE_TRANSLATION_UNAVAILABLE") {
                onEncrypted(channel)
            }
            if (notify) report(translationError(failure, draft))
            return null
        }
    }

    private class TranslationDisabled : Exception()

    suspend fun draft(channel: String, text: String, target: DraftTarget): String? {
        if (!available(channel) || text.isBlank()) return null
        if (translationTooLong(text)) {
            report("translation.errors.tooLong")
            return null
        }
        val revision = connection()
        val permission = access()
        return request(channel, buildJsonObject {
            put("channel_id", channel)
            put("text", text)
            put("target_lang", target.lang)
            target.form?.let { put("form", it) }
        }, draft = true) { revision == connection() && permission === access() }
    }

    private fun key(row: Row, target: String): Key? {
        val channel = row.text("channel_id")
        val key = Key(channel, row.text("id"), row.text("updated_at"), row.text("content"), target, access())
        if (!available(channel) || key.id.isBlank() || key.content.isBlank() ||
            row.present("ciphertext") || row.present("epoch") || row.present("deleted_at")) return null
        return key
    }

    fun cached(row: Row, target: String): String? = key(row, target)?.let(cache::get)

    /** 原文と訳先が同じときだけ再利用する。翻訳の再送は自動では行わない（docs/translation.md）。 */
    suspend fun message(row: Row, target: String): String? {
        val key = key(row, target) ?: return null
        if (lastPermission !== key.permission) {
            cache.clear()
            lastPermission = key.permission
        }
        cache[key]?.let { return it }
        val attempt = Attempt(key, connection())
        fun current() = attempt.connection == connection() && key.permission === access()
        val result = pending.read(attempt) {
            request(key.channel, obj("message_id" to key.id, "target_lang" to target), draft = false, ::current)
        } ?: return null
        currentCoroutineContext().ensureActive()
        if (!current() || !available(key.channel)) return null
        cache[key] = result
        if (cache.size > 200) cache.remove(cache.keys.first())
        return result
    }

    internal fun close() {
        closed = true
        cache.clear()
        pending.close()
    }
}
