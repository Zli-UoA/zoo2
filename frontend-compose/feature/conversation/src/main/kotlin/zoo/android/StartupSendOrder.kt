package zoo.android

import kotlinx.coroutines.CompletableDeferred

/** Normal sends use their destination lock while waiting for older startup sends to finish. */
internal class StartupSendOrder(sends: List<StartupAction.Send>) {
    private class Pending(var count: Int, val finished: CompletableDeferred<Unit> = CompletableDeferred())
    private val pending = sends.groupingBy { it.channelId }.eachCount().mapValues { Pending(it.value) }

    suspend fun await(channelId: String) {
        pending[channelId]?.finished?.await()
    }

    fun complete(channelId: String) {
        val channel = checkNotNull(pending[channelId])
        channel.count--
        if (channel.count == 0) channel.finished.complete(Unit)
    }
}
