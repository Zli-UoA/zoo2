package zoo.android

import kotlinx.coroutines.*

internal class RestoreProgress(var identity: PushBinding.Identity) {
    val account = CompletableDeferred<ShareAccount?>()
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
        var value: T? = null
    }

    private var entry: Entry? = null
    private var draining: Job? = null
    val current get() = entry?.value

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
                next.value = value
                if (value == null) entry = null
                value
            } catch (failure: Throwable) {
                if (entry === next) entry = null
                throw failure
            }
        }
        next.result.invokeOnCompletion { failure ->
            if (failure != null) next.progress.account.completeExceptionally(failure)
        }
        next.result.start()
        return next.progress to next.result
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
        old.value?.let(close)
    }
}
