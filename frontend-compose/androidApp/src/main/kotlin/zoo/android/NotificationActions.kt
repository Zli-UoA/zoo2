package zoo.android

import kotlinx.coroutines.*
import zoo.*
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonPrimitive

/** Session-owned action state; errors only update notifications which are still shown. */
internal class NotificationActions(
    private val shown: Map<String, Row>,
    owner: CoroutineScope,
    private val session: String,
    private val current: () -> Boolean,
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
    private val store = NotificationActionStore(owner, retainPosted = true)
    val state = store.state
    private fun target(id: String) = NoticeId(session, id)
    private fun matches(row: Row): Boolean {
        if (!current()) return false
        val displayed = shown[row.text("id")] ?: return false
        return displayed.text("channel_id") == row.text("channel_id") &&
            displayed.text("message_id") == row.text("message_id")
    }

    fun close() {
        store.close()
        replyIds.clear()
    }

    // A timeout may hide a committed POST. Retry the same body with its ID, but
    // a newly entered body is a separate message, including after another timeout.
    private val replyIds = mutableMapOf<Pair<String, String>, String>()

    fun hasReplied(id: String): Boolean = target(id) in state.value.posted

    fun pushFailed(id: String, sent: Boolean, key: String) {
        if (sent) store.posted(target(id))
        shown[id]?.let { error(it, key) }
    }

    private fun error(row: Row, key: String) {
        if (matches(row)) showError(row, key)
    }

    suspend fun readConversation(id: String, ids: List<String>, onSuccess: () -> Unit) {
        val row = shown[id] ?: return
        if (!current() || id !in ids) return
        val operation = NoticeRequest(target(id), reply = false, ids.map(::target))
        store.receive(operation) {
            try {
                val done = withTimeoutOrNull(9_000) {
                    request("/api/notifications/read", "POST", obj("ids" to JsonArray(ids.map(::JsonPrimitive)))) {
                        check(matches(row))
                    }
                    true
                }
                if (done == true && current()) onSuccess() else error(row, "notifications.readError")
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (_: Exception) {
                error(row, "notifications.readError")
            }
        }
    }

    suspend fun receive(id: String, action: String, reply: String?, timeoutMillis: Long = 9_000) {
        val row = shown[id] ?: return
        if (!current()) return
        val input = notificationInput(action, reply) ?: return
        val operation = NoticeRequest(target(id), input is NotificationInput.Reply)
        store.receive(operation) {
            val completed = withTimeoutOrNull(timeoutMillis) {
                perform(row, operation, input)
                true
            }
            if (completed == null) {
                currentCoroutineContext().ensureActive()
                error(row, if (operation.reply && !hasReplied(id)) "common.writeError" else "notifications.readError")
            }
        }
    }

    private suspend fun perform(row: Row, operation: NoticeRequest, input: NotificationInput) {
        val id = operation.target.id
        if (!matches(row)) return
        var errorKey = "notifications.readError"
        try {
            when (input) {
                NotificationInput.Dismiss -> { dismiss(id); return }
                is NotificationInput.Reply -> {
                    // The OS may deliver an older PendingIntent even after its action was removed.
                    if (hasReplied(id)) { error(row, "notifications.readError"); return }
                    if (!canReply(row)) { error(row, "e2ee.sendUnavailable"); return }
                    val text = input.text
                    errorKey = "common.writeError"
                    val parent = replyParent(row) ?: run { error(row, errorKey); return }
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
                        currentCoroutineContext().ensureActive()
                        if (!matches(row) || !canReply(row) || replyParent(row) != parent || hasReplied(id))
                            throw ReplyUnavailable()
                    }
                    if (!current()) return
                    store.posted(operation.target, operation)
                    replyIds.keys.removeAll { it.first == id }
                    errorKey = "notifications.readError"
                    replySent(messageId)
                }
                NotificationInput.Read -> Unit
            }
            request("/api/notifications/$id/read", "PATCH", obj()) { check(matches(row)) }
            if (matches(row)) dismiss(id)
        } catch (e: CancellationException) { throw e }
        catch (_: ReplyUnavailable) { error(row, "e2ee.sendUnavailable") }
        catch (_: Exception) { error(row, errorKey) }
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
