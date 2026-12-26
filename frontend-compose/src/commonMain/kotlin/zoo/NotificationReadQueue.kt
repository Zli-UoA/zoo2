package zoo

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonPrimitive

internal class NotificationReadQueue(private val app: Session) {
    private val pending = linkedSetOf<String>()
    private var writing: Set<String> = emptySet()
    private var worker: Job? = null

    fun viewed(entry: UnifiedNotificationEntry) {
        for (row in entry.channel.orEmpty() + listOfNotNull(entry.item) + entry.mirrors.map { it.item }) {
            val id = row.text("id")
            if (id.isNotEmpty() && !row.flag("is_read") && id !in writing) pending += id
        }
        schedule()
    }

    fun viewedIds(ids: Collection<String>) {
        pending.addAll(ids.filterNot(writing::contains))
        schedule()
    }

    private fun schedule() {
        if (worker?.isActive == true) return
        worker = app.scope.launch {
            while (pending.isNotEmpty()) {
                delay(100)
                writing = pending.toSet()
                pending.clear()
                try {
                    write(writing)
                } catch (cancelled: CancellationException) {
                    throw cancelled
                } catch (_: Exception) {
                    app.toast = app.t("notifications.readError")
                } finally {
                    writing = emptySet()
                }
            }
        }
    }

    private suspend fun write(serverIds: Set<String>) {
        for (ids in serverIds.chunked(500)) {
            app.api.request("/api/notifications/read", "POST", obj("ids" to JsonArray(ids.map(::JsonPrimitive))))
            app.activityPubNotifications.acknowledge(ids.toSet())
        }
    }

    fun close() {
        worker?.cancel()
        pending.clear()
    }
}
