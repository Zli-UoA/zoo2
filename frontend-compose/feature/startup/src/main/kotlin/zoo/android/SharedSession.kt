package zoo.android

import kotlinx.coroutines.*
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.asStateFlow

class RestoreProgress(var identity: PushIdentity) {
    internal val savedAccount = CompletableDeferred<ShareAccount>()
    val channels = CompletableDeferred<StartupDisplaySource?>()
    val stages = mutableListOf(LoginStage.SavedSession)
    var offline = false
    internal val revoked = CompletableDeferred<LoginFailure>()
    internal var changingBinding = false
        private set

    /** 端末側の登録の確定と Main への戻りの間に、別窓から復元をやり直さない。 */
    suspend fun changeBinding(write: suspend (PushIdentity) -> PushIdentity) {
        check(!changingBinding)
        changingBinding = true
        try {
            identity = write(identity)
        } finally {
            changingBinding = false
        }
    }

    // 初回登録前は配信先がまだない。登録済みなら端末に控えた所有者とも照合する。
    fun owns(account: ShareAccount) = !revoked.isCompleted &&
        (identity == PushIdentity(null, null, null) || identity.server == account.server && identity.user == account.userId)

    /** 保存済みの認証情報を確認した時点で、一覧の読み出しと接続を同時に始める。 */
    suspend fun <C : StartupDisplaySource, R : Any> withChannels(
        read: suspend () -> C?, account: ShareAccount? = null, connect: suspend (Deferred<C?>) -> R?,
    ): R? = coroutineScope {
        if (account != null && owns(account)) savedAccount.complete(account)
        val startup = async {
            val snapshot = read()
            ensureActive()
            channels.complete(snapshot)
            snapshot
        }
        try {
            connect(startup)
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (failure: Exception) {
            // ログインの失効は DB の終了を待たずに全ウィンドウへ届ける。一時障害なら控えを読み切る。
            if (failure is LoginFailure && failure.requiresLogin) {
                revoked.complete(failure)
                startup.cancel()
            } else startup.await()
            throw failure
        }
    }
}

/**
 * One saved login per process. All operations run on Main, including publication after IO.
 * Join before reading the store: during rotation the single-use token is absent from disk.
 */
class SharedSession<T : Any>(
    private val scope: CoroutineScope,
    private val key: () -> PushIdentity,
    private val close: (T) -> Unit,
) {
    private inner class Entry(identity: PushIdentity) {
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
    fun login(expected: Long, reset: suspend () -> Unit, open: suspend (RestoreProgress) -> T): Deferred<T?> {
        if (expected != generation) throw CancellationException("Login superseded")
        if (entry != null) throw LoginFailure("別の画面でログイン中です。その画面でログインを完了してください。") {
            it.t("android.login.store.inProgress")
        }
        return acquire { progress ->
            progress.changeBinding { previous ->
                if (previous != key()) throw CancellationException("Login binding changed")
                reset()
                key()
            }
            open(progress)
        }.second
    }

    fun acquire(open: suspend (RestoreProgress) -> T?): Pair<RestoreProgress, Deferred<T?>> {
        entry?.takeIf { it.progress.changingBinding }?.let { return it.progress to it.result }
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
