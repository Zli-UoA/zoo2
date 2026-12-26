package zoo.android

import kotlinx.coroutines.*
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.asStateFlow

internal class RestoreProgress(var identity: PushBinding.Identity) {
    val channels = CompletableDeferred<StartupChannels?>()
    val stages = mutableListOf(LoginStage.SavedSession)
    var offline = false
}

/**
 * One saved login per process. All operations run on Main, including publication after IO.
 * Join before reading the store: during rotation the single-use token is absent from disk.
 */
internal class SharedSession<T : Any>(
    private val scope: CoroutineScope,
    private val key: () -> PushBinding.Identity,
    private val close: (T) -> Unit,
) {
    private inner class Entry(identity: PushBinding.Identity) {
        val progress = RestoreProgress(identity)
        lateinit var result: Deferred<T?>
    }

    private var entry: Entry? = null
    private var draining: Job? = null
    private val published = MutableStateFlow<T?>(null)
    val active = published.asStateFlow()
    val current get() = active.value
    var generation = 0L
        private set

    /** A sign-in form may predate a login in a different window. Check before touching the store. */
    fun login(expected: Long, reset: () -> Unit, open: suspend (RestoreProgress) -> T): Deferred<T?> {
        if (expected != generation) throw CancellationException("Login superseded")
        if (entry != null) throw LoginFailure("別の画面でログイン中です。その画面でログインを完了してください。") {
            it.t("android.login.store.inProgress")
        }
        reset()
        return acquire(open).second
    }

    fun acquire(open: suspend (RestoreProgress) -> T?): Pair<RestoreProgress, Deferred<T?>> {
        val identity = key()
        entry?.let {
            if (it.progress.identity == identity) return it.progress to it.result
            clear()
        }
        val next = Entry(identity)
        val previous = draining
        entry = next
        next.result = scope.async(start = CoroutineStart.LAZY) {
            try {
                // A cancelled restore may still be committing a single-use token rotation.
                previous?.join()
                val value = open(next.progress)
                if (entry !== next || !isActive || value != null && key() != next.progress.identity) {
                    value?.let(close)
                    throw CancellationException("Session superseded")
                }
                if (value == null) entry = null
                else {
                    generation++
                    published.value = value
                }
                value
            } catch (failure: Throwable) {
                if (entry === next) entry = null
                throw failure
            }
        }
        next.result.invokeOnCompletion { failure ->
            if (failure != null) next.progress.channels.completeExceptionally(failure)
        }
        next.result.start()
        return next.progress to next.result
    }

    /** A notification action can join an Activity's restore, but must never start one. */
    suspend fun existing(): T? {
        draining?.join()
        return entry?.result?.await()
    }

    fun clear() {
        val old = entry ?: return
        entry = null
        if (!old.result.isCompleted) {
            old.result.cancel()
            val previous = draining
            draining = scope.launch {
                previous?.join()
                old.result.join()
            }
        }
        val running = current
        published.value = null
        running?.let(close)
    }
}
