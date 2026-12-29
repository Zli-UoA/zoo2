package zoo

import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateMapOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import io.ktor.http.encodeURLParameter
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.jsonObject

/** 参加者はメモリだけに置く。確認前の表示値を、参加・退出・再開の許可には使わない。 */
class ThreadDetails internal constructor(private val session: Session) {
    private data class Destination(val channel: String, val thread: String) {
        val path get() = "/api/threads/${thread.encodeURLParameter()}"
    }
    private class Slot(var revision: Long) {
        val changes = Mutex()
        var shown by mutableStateOf<Row?>(null)
        var confirmedAt: Int? = null
        var applied = 0L
    }

    private val slots = mutableStateMapOf<Destination, Slot>()
    private var serial = 0L
    private val recent = ArrayDeque<Destination>()

    fun get(channel: String?, thread: String?, verified: Boolean = false): Row? {
        if (channel == null || thread == null || channel in session.repo.channelsWithoutAccess.value) return null
        val slot = slots[Destination(channel, thread)] ?: return null
        if (verified && slot.confirmedAt != session.networkRevision) return null
        return slot.shown
    }

    internal fun removeChannels(ids: Set<String>) {
        val discarded = slots.keys.filter { it.channel in ids }
        discarded.forEach { slots.remove(it) }
        recent.removeAll(discarded.toSet())
    }

    private suspend fun revoke(key: Destination) {
        slots.remove(key)
        recent.remove(key)
        session.joinedThreads.removeThread(key.thread)
    }

    private fun entry(key: Destination): Slot {
        recent.remove(key)
        recent.addLast(key)
        // 端末に残す参加スレッドの件数と同じ範囲で再訪用の詳細を覚える。
        while (recent.size > JOINED_THREADS_PROJECTION_LIMIT) slots.remove(recent.removeFirst())
        return slots.getOrPut(key) { Slot(++serial) }
    }

    private suspend fun parse(key: Destination, body: JsonElement) = session.prepareDisplay {
        val data = body.jsonObject.getValue("data").jsonObject
        require(data.text("id") == key.thread && data.text("channel_id") == key.channel)
        if (data.flag("root_deleted")) throw ApiException(410)
        data
    }

    suspend fun refresh(channel: String, id: String, visible: () -> Boolean) {
        val key = Destination(channel, id)
        if (!visible() || channel in session.repo.channelsWithoutAccess.value) return
        val slot = entry(key)
        val revision = slot.changes.withLock { slot.revision }
        val connection = session.networkRevision
        val request = ++serial
        fun current() = visible() && slots[key] === slot && slot.revision == revision && slot.applied < request &&
            connection == session.networkRevision && channel !in session.repo.channelsWithoutAccess.value
        DisplayRead {
            val row = parse(key, session.readDisplay(key.path, revision))
            require(row["participants"] is JsonArray)
            row
        }.collect(::current, onDenied = { revoke(key) }) { row, _ ->
            slot.applied = request
            slot.shown = row
            slot.confirmedAt = connection
        }
    }

    suspend fun change(channel: String, id: String, operation: String, visible: () -> Boolean) {
        val key = Destination(channel, id)
        val slot = entry(key)
        val missing = slot.changes.withLock {
            if (slots[key] !== slot || channel in session.repo.channelsWithoutAccess.value) return
            slot.revision = ++serial
            slot.confirmedAt = null
            val connection = session.networkRevision
            val row = try {
                parse(key, session.api.request("${key.path}/$operation", "POST"))
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (failure: ApiException) {
                currentCoroutineContext().ensureActive()
                // 操作の権限と閲覧権限は別。操作だけが拒否されたときに既存の購読まで消さない。
                if (failure.status in setOf(404, 410) && slots[key] === slot && connection == session.networkRevision) revoke(key)
                throw failure
            }
            currentCoroutineContext().ensureActive()
            if (slots[key] !== slot || channel in session.repo.channelsWithoutAccess.value) return
            if (operation == "leave") session.joinedThreads.removeThread(id)
            if (connection != session.networkRevision || row["participants"] !is JsonArray) true
            else {
                slot.shown = row
                slot.confirmedAt = connection
                false
            }
        }
        // 変更が確定してもサーバー側の参加者取得だけが失敗することがある。欠落を空に変換しない。
        if (missing && visible()) {
            try { refresh(channel, id, visible) }
            catch (cancelled: CancellationException) { throw cancelled }
            catch (_: Exception) { /* 次の表示で再確認する。 */ }
        }
    }
}
