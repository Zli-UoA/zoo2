package zoo.android

import kotlinx.coroutines.CoroutineScope
import zoo.mvi.StateMachine
import zoo.mvi.Transition

/** A session or a push registration owns each target. Never put RemoteInput text in published state. */
internal data class NoticeId(val owner: String, val id: String)
internal class NoticeRequest(
    val target: NoticeId, val reply: Boolean, val receipts: List<NoticeId> = listOf(target),
)

internal data class NotificationActionState(
    val pending: Map<NoticeId, NoticeRequest> = emptyMap(),
    val posted: Set<NoticeId> = emptySet(),
)

private sealed interface NoticeEvent {
    class Start(val request: NoticeRequest) : NoticeEvent
    class Posted(val id: NoticeId, val request: NoticeRequest?) : NoticeEvent
    class Complete(val request: NoticeRequest, val retain: Boolean) : NoticeEvent
}

private fun noticeTransition(
    state: NotificationActionState, event: NoticeEvent,
): Transition<NotificationActionState, Nothing> = when (event) {
    is NoticeEvent.Start -> {
        val request = event.request
        if (request.target in state.pending || request.receipts.any(state.pending::containsKey)) Transition(state)
        else Transition(state.copy(pending = state.pending + request.receipts.associateWith { request }))
    }
    is NoticeEvent.Posted -> if (event.request != null && state.pending[event.id] !== event.request) Transition(state)
        else Transition(state.copy(posted = state.posted + event.id))
    is NoticeEvent.Complete -> {
        val request = event.request
        if (state.pending[request.target] !== request) Transition(state)
        else Transition(state.copy(pending = state.pending - request.receipts.toSet(),
            posted = if (event.retain) state.posted else state.posted - request.target))
    }
}

/**
 * A reply has two different commits. Once the POST has succeeded the same notification may retry
 * its read receipt, but never send another reply. A late completion only releases its own request.
 */
internal class NotificationActionStore(owner: CoroutineScope, private val retainPosted: Boolean) {
    private val machine = StateMachine(owner, NotificationActionState(), { it }, ::noticeTransition) { _, _ -> }
    val state = machine.state

    suspend fun receive(request: NoticeRequest, perform: suspend () -> Unit) {
        machine.dispatch(NoticeEvent.Start(request))
        if (state.value.pending[request.target] !== request) return
        // The receiver owns cancellation and timeout. Run outside the reducer so even a synchronous
        // POST publishes Posted before a failed read can rebuild the notification.
        try { perform() }
        finally { machine.dispatch(NoticeEvent.Complete(request, retainPosted)) }
    }

    fun posted(id: NoticeId, request: NoticeRequest? = null) = machine.dispatch(NoticeEvent.Posted(id, request))
    fun close() = machine.close()
}
