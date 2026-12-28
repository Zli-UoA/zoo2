package zoo.android

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.launch
import zoo.mvi.StateMachine
import zoo.mvi.Store
import zoo.mvi.Transition

internal enum class StartupPhase { Restoring, Waiting, SigningIn, Connected }

internal data class StartupFailure(
    val retry: Boolean = false,
    val onReconnect: Boolean = false,
    val network: Long? = null,
    val error: String = "",
    val diagnostics: String = "",
)

internal data class StartupSession<C : Any, R : Any>(
    val phase: StartupPhase = StartupPhase.Restoring,
    val visible: Boolean = false,
    val request: Long = 0,
    val cache: C? = null,
    val running: R? = null,
    val failure: StartupFailure = StartupFailure(),
    val delayedRetryUsed: Boolean = false,
)

internal sealed interface StartupSessionIntent {
    data class Visibility(val visible: Boolean) : StartupSessionIntent
    data object Retry : StartupSessionIntent
}

internal interface StartupSessions<C : Any, R : Any> {
    /** The session owns the exchange. This window owns only its wait and the cache reads. */
    suspend fun restore(previous: C?, publish: (C) -> Unit): R?
    fun failure(cause: Exception?): StartupFailure
    suspend fun waitForRetry(failure: StartupFailure, delayedRetryUsed: Boolean, retry: (Boolean) -> Unit)
    suspend fun ended(running: R): String
    fun validCache(cache: C, running: R?): Boolean
    fun validSession(running: R): Boolean
    fun changed(previous: StartupSession<C, R>, next: StartupSession<C, R>)
}

/** Automatic restoration, manual login and session end are mutually exclusive within one window. */
internal class StartupSessionStore<C : Any, R : Any>(
    owner: CoroutineScope,
    private val sessions: StartupSessions<C, R>,
) : Store<StartupSession<C, R>, StartupSessionIntent> {
    private sealed interface Event<out C, out R> {
        class Visibility(val shown: Boolean, val expired: Boolean) : Event<Nothing, Nothing>
        class Retry(val request: Long, val delayed: Boolean) : Event<Nothing, Nothing>
        data object Login : Event<Nothing, Nothing>
        class Cached<C>(val request: Long, val cache: C) : Event<C, Nothing>
        class Connected<R>(val request: Long, val running: R, val keepCache: Boolean) : Event<Nothing, R>
        class Failed(val request: Long, val failure: StartupFailure, val keepCache: Boolean) : Event<Nothing, Nothing>
        class Ended<R>(val running: R, val message: String) : Event<Nothing, R>
    }

    private class Change<C : Any, R : Any>(val before: StartupSession<C, R>, val after: StartupSession<C, R>)
    private var observation: Job? = null
    private val machine = StateMachine<StartupSession<C, R>, StartupSession<C, R>, Event<C, R>, Change<C, R>>(
        owner, StartupSession(), { it }, ::reduce,
    ) { change, send ->
        val before = change.before
        val next = change.after
        sessions.changed(before, next)
        if (before.request != next.request || before.phase != next.phase) {
            observation?.cancel()
            observation = when {
                next.running != null -> launch { send(Event.Ended(next.running, sessions.ended(next.running))) }
                !next.visible -> null
                next.phase == StartupPhase.Restoring -> launch { restore(next.request) }
                next.phase == StartupPhase.Waiting -> launch {
                    sessions.waitForRetry(next.failure, next.delayedRetryUsed) { delayed ->
                        send(Event.Retry(next.request, delayed))
                    }
                }
                else -> null
            }
        }
    }

    override val state = machine.state
    override fun close() = machine.close()
    override fun dispatch(intent: StartupSessionIntent) {
        val current = state.value
        when (intent) {
            is StartupSessionIntent.Visibility -> {
                val expired = current.cache != null && !sessions.validCache(current.cache, current.running)
                machine.dispatch(Event.Visibility(intent.visible, expired))
            }
            StartupSessionIntent.Retry -> if (current.failure.retry) machine.dispatch(Event.Retry(current.request, false))
        }
    }

    private suspend fun restore(request: Long) {
        try {
            val running = sessions.restore(state.value.cache) { value ->
                if (sessions.validCache(value, null)) machine.dispatch(Event.Cached(request, value))
            }
            currentCoroutineContext().ensureActive()
            if (running != null && sessions.validSession(running)) connect(request, running)
            else failed(request, sessions.failure(null))
        } catch (cancelled: CancellationException) {
            currentCoroutineContext().ensureActive()
            // Another window invalidated the shared restore. A cancelled window itself publishes nothing.
            failed(request, sessions.failure(null))
        } catch (failure: Exception) {
            currentCoroutineContext().ensureActive()
            failed(request, sessions.failure(failure))
        }
    }

    suspend fun login(open: suspend () -> R) {
        val before = state.value
        if (before.phase != StartupPhase.Waiting || !before.visible) throw CancellationException()
        machine.dispatch(Event.Login)
        val accepted = state.value
        if (accepted.phase != StartupPhase.SigningIn || accepted.request != before.request + 1)
            throw CancellationException()
        val request = accepted.request
        try {
            val running = open()
            currentCoroutineContext().ensureActive()
            if (!sessions.validSession(running)) throw CancellationException()
            connect(request, running)
        } finally {
            if (state.value.phase == StartupPhase.SigningIn) failed(request, StartupFailure())
        }
    }

    private fun connect(request: Long, running: R) {
        val keep = state.value.cache?.let { sessions.validCache(it, running) } == true
        machine.dispatch(Event.Connected(request, running, keep))
    }

    private fun failed(request: Long, failure: StartupFailure) {
        val keep = failure.retry && state.value.cache?.let { sessions.validCache(it, null) } == true
        machine.dispatch(Event.Failed(request, failure, keep))
    }

    private fun reduce(
        current: StartupSession<C, R>, event: Event<C, R>,
    ): Transition<StartupSession<C, R>, Change<C, R>> {
        val awaiting = current.phase == StartupPhase.Restoring || current.phase == StartupPhase.SigningIn
        val next = when (event) {
            is Event.Visibility -> {
                if (current.visible == event.shown && !event.expired) return Transition(current)
                // Signing in can itself hide the Activity. Keep the same request for its browser result.
                val observing = current.phase == StartupPhase.Restoring || current.phase == StartupPhase.Waiting
                current.copy(visible = event.shown, request = if (observing) current.request + 1 else current.request,
                    cache = current.cache.takeUnless { event.expired })
            }
            is Event.Retry -> {
                if (current.phase != StartupPhase.Waiting || !current.visible || current.request != event.request)
                    return Transition(current)
                current.copy(phase = StartupPhase.Restoring, request = current.request + 1,
                    failure = StartupFailure(), delayedRetryUsed = event.delayed)
            }
            Event.Login -> current.copy(phase = StartupPhase.SigningIn, request = current.request + 1,
                failure = StartupFailure(), cache = null)
            is Event.Cached -> {
                if (current.phase != StartupPhase.Restoring || !current.visible || event.request != current.request)
                    return Transition(current)
                current.copy(cache = event.cache)
            }
            is Event.Connected -> {
                if (!awaiting || event.request != current.request) return Transition(current)
                current.copy(phase = StartupPhase.Connected, running = event.running, cache = current.cache.takeIf { event.keepCache })
            }
            is Event.Failed -> {
                if (!awaiting || event.request != current.request) return Transition(current)
                current.copy(phase = StartupPhase.Waiting, failure = event.failure, cache = current.cache.takeIf { event.keepCache })
            }
            is Event.Ended -> {
                if (current.running !== event.running) return Transition(current)
                StartupSession(StartupPhase.Waiting, current.visible, current.request + 1,
                    failure = StartupFailure(error = event.message))
            }
        }
        return Transition(next, Change(current, next))
    }
}
