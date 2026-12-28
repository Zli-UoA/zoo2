package zoo

import kotlinx.coroutines.*
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.flow.*
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock

/** One active request and one trailing invalidation, without restarting slow requests. */
internal class CoalescedRefresh(
    scope: CoroutineScope,
    private val interval: Long = 5000,
    private val allowed: () -> Boolean = { true },
    private val load: suspend () -> Unit,
) {
    private val pending = Channel<Unit>(Channel.CONFLATED)
    private val worker = scope.launch {
        for (event in pending) {
            if (!allowed()) continue
            try {
                load()
            } catch (e: CancellationException) {
                throw e
            } catch (_: Exception) {
                // Retry on the next invalidation.
            }
            delay(interval)
        }
    }

    fun request() { pending.trySend(Unit) }
    fun close() { pending.close(); worker.cancel() }
}

/**
 * Shares the work that is still running for the same source, key and revision.
 * The caller owns policy, publication and persistence. Completed values are not retained here.
 */
class SharedReadRequests<K : Any, V>(owner: CoroutineScope) {
    private class Request<V>(val task: Deferred<V>, var readers: Int = 0)

    private val scope = CoroutineScope(owner.coroutineContext + SupervisorJob(owner.coroutineContext[Job]))
    private val mutex = Mutex()
    private val pending = mutableMapOf<K, Request<V>>()

    fun close() = scope.cancel()

    suspend fun read(key: K, load: suspend () -> V): V {
        val request = mutex.withLock {
            scope.coroutineContext.ensureActive()
            val active = pending[key]?.takeUnless { it.task.isCompleted }
                ?: Request(scope.async(start = CoroutineStart.LAZY) { load() }).also { pending[key] = it }
            active.readers++
            active
        }
        try {
            return request.task.await()
        } finally {
            withContext(NonCancellable) {
                mutex.withLock {
                    if (--request.readers == 0) {
                        if (pending[key] === request) pending.remove(key)
                        request.task.cancel()
                    }
                }
            }
        }
    }
}

/** Serial polling: idle work backs off; visibility and explicit changes wake it immediately. */
internal suspend fun pollWhileVisible(
    visibility: Flow<Boolean>,
    changes: Flow<Unit> = emptyFlow(),
    interval: Long,
    maximum: Long = interval,
    onTimeout: () -> Unit = {},
    attemptTimeout: Long = 10_000,
    load: suspend () -> Boolean,
) = coroutineScope {
    val pending = Channel<Unit>(Channel.CONFLATED)
    val watcher = launch { changes.collect { pending.trySend(Unit) } }
    try {
        visibility.distinctUntilChanged().collectLatest { visible ->
            if (visible) {
                // The foreground load already includes changes queued while hidden.
                while (pending.tryReceive().isSuccess) { }
                var wait = interval
                while (isActive) {
                    val active = try {
                        withTimeout(attemptTimeout) { load() }
                    } catch (_: TimeoutCancellationException) {
                        onTimeout()
                        false
                    } catch (e: CancellationException) {
                        throw e
                    } catch (_: Exception) {
                        false
                    }
                    wait = if (active) interval else (wait * 2).coerceAtMost(maximum)
                    if (withTimeoutOrNull(wait) { pending.receive(); true } == true) {
                        wait = interval
                    }
                }
            }
        }
    } finally {
        watcher.cancel()
        pending.close()
    }
}
