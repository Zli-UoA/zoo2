package zoo.android

import kotlinx.coroutines.*
import zoo.*
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonPrimitive

/** Session-owned action state; errors only update notifications which are still shown. */
internal class NotificationActions(
    private val shown: Map<String, Row>,
    /** 最後の引数は、認証ヘッダーを得たあと HTTP の要求を始める直前に呼ぶ（[ZooApi.request] の `beforeSend`）。 */
    private val request: suspend (String, String, Row, (suspend () -> Unit)?) -> Unit,
    private val uuid: () -> String,
    private val pushRender: (String) -> String? = { null },
    private val replySent: (String) -> Unit = {},
    private val canReply: (Row) -> Boolean,
    /** 端末に保存した暗号化の記録を読んでから、平文で送ってよいチャンネルかを確かめる。読めない・暗号化なら投げる。 */
    private val requirePlaintext: suspend (String) -> Unit,
    private val replyParent: (Row) -> String?,
    private val showError: (Row, String) -> Unit,
    private val dismiss: (String) -> Unit,
) {
    private val busy = mutableSetOf<String>()
    private val replied = mutableSetOf<String>()
    // A timeout may hide a committed POST. Retry the same body with its ID, but
    // a newly entered body is a separate message, including after another timeout.
    private val replyIds = mutableMapOf<Pair<String, String>, String>()

    fun hasReplied(id: String): Boolean = id in replied

    fun pushFailed(id: String, sent: Boolean, key: String) {
        if (sent) replied += id
        error(id, key)
    }

    private fun error(id: String, key: String) {
        shown[id]?.let { showError(it, key) }
    }

    suspend fun readConversation(id: String, ids: List<String>, onSuccess: () -> Unit) {
        if (id !in shown || ids.any { it in busy }) return
        busy.addAll(ids)
        try {
            val done = withTimeoutOrNull(9_000) {
                request("/api/notifications/read", "POST", obj("ids" to JsonArray(ids.map(::JsonPrimitive))), null)
                true
            }
            if (done == true) onSuccess() else error(id, "notifications.readError")
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (_: Exception) {
            error(id, "notifications.readError")
        } finally {
            busy.removeAll(ids.toSet())
        }
    }

    suspend fun receive(id: String, action: String, reply: String?, timeoutMillis: Long = 9_000) {
        val completed = withTimeoutOrNull(timeoutMillis) {
            perform(id, action, reply)
            true
        }
        if (completed == null) {
            currentCoroutineContext().ensureActive()
            error(id, if (action == "reply" && !hasReplied(id)) "common.writeError" else "notifications.readError")
        }
    }

    private suspend fun perform(id: String, action: String, reply: String?) {
        val row = shown[id] ?: return
        if (!busy.add(id)) return
        var errorKey = "notifications.readError"
        try {
            when (action) {
                "dismiss" -> { dismiss(id); return }
                "reply" -> {
                    // The OS may deliver an older PendingIntent even after its action was removed.
                    if (hasReplied(id)) { error(id, "notifications.readError"); return }
                    if (!canReply(row)) { error(id, "e2ee.sendUnavailable"); return }
                    val text = reply?.trim()?.takeIf { it.isNotEmpty() } ?: return
                    errorKey = "common.writeError"
                    val parent = replyParent(row) ?: run { error(id, errorKey); return }
                    // 認証ヘッダーを得たあと送る直前に、保存した暗号化の記録を読み込んでから確かめる。
                    // 暗号化と分かったときも、記録を読めないときも、平文の本文を送らない。
                    val messageId = replyIds.getOrPut(id to text) { pushRender(id)?.let { pushReplyId(it, text) } ?: uuid() }
                    request("/api/messages", "POST", obj(
                        "id" to messageId,
                        "channel_id" to row.text("channel_id"),
                        "parent_id" to parent,
                        "content" to text,
                    )) {
                        try { requirePlaintext(row.text("channel_id")) }
                        catch (e: CancellationException) { throw e }
                        catch (_: Exception) { throw ReplyUnavailable() }
                        if (!canReply(row)) throw ReplyUnavailable()
                    }
                    replied += id
                    errorKey = "notifications.readError"
                    replySent(messageId)
                }
                "read" -> Unit
                else -> return
            }
            request("/api/notifications/$id/read", "PATCH", obj(), null)
            dismiss(id)
        } catch (e: CancellationException) { throw e }
        catch (_: ReplyUnavailable) { error(id, "e2ee.sendUnavailable") }
        catch (_: Exception) { error(id, errorKey) }
        finally { busy.remove(id) }
    }
}

/** 返信の要求の直前に、返信できなくなった（暗号化と分かったなど）ことを示す。要求は送っていない。 */
private class ReplyUnavailable : Exception()

// A single-use token rotation may outlive cancellation. Bound the receiver's wait
// independently, leaving the owner of the rotation responsible for persistence.
internal suspend fun finishNotificationBroadcast(action: Job, finish: () -> Unit) {
    try {
        withTimeoutOrNull(9_000) { action.join() }
    } finally {
        finish()
    }
}
