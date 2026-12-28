package zoo

import kotlinx.coroutines.*
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.flow.*
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock

/** One active request and one trailing invalidation, without restarting slow requests. */
class CoalescedRefresh(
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
    private class Request<V>(val task: Deferred<V>, var finishWithoutReaders: Boolean, var readers: Int = 1)

    private val scope = CoroutineScope(owner.coroutineContext + SupervisorJob(owner.coroutineContext[Job]))
    private val mutex = Mutex()
    private val pending = mutableMapOf<K, Request<V>>()

    fun close() = scope.cancel()

    /** 復帰前の認可を引き継げない場合に、同じキーの処理の終了だけを待てる。 */
    internal suspend fun running(key: K): Job? = mutex.withLock { pending[key]?.task?.takeUnless { it.isCompleted } }

    private suspend fun acquire(key: K, finishWithoutReaders: Boolean, load: suspend () -> V): Request<V> {
        while (true) {
            val stopping = mutex.withLock {
                scope.coroutineContext.ensureActive()
                val active = pending[key]?.takeUnless { it.task.isCompleted }
                    ?: Request(scope.async(start = CoroutineStart.LAZY) { load() }, finishWithoutReaders).also {
                        pending[key] = it
                        return it
                    }
                if (active.readers > 0 || active.finishWithoutReaders) {
                    if (finishWithoutReaders) active.finishWithoutReaders = true
                    active.readers++
                    return active
                }
                active.task
            }
            // 最後の購読を取り消した直後の再訪。同じキーだけ、前の通信が解放されるまで待つ。
            stopping.join()
        }
    }

    /** [finishWithoutReaders] は、表示を閉じても端末データの失効まで済ませる必要がある確認に限る。 */
    suspend fun read(key: K, finishWithoutReaders: Boolean = false, load: suspend () -> V): V {
        val request = acquire(key, finishWithoutReaders, load)
        try {
            return request.task.await()
        } finally {
            withContext(NonCancellable) {
                mutex.withLock {
                    if (--request.readers == 0) {
                        if (!request.finishWithoutReaders) request.task.cancel()
                        if (request.task.isCompleted) {
                            if (pending[key] === request) pending.remove(key)
                        } else scope.launch {
                            request.task.join()
                            mutex.withLock { if (pending[key] === request) pending.remove(key) }
                        }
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
