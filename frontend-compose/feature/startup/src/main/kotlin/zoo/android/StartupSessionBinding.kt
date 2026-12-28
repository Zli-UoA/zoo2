package zoo.android

import android.app.Activity
import android.net.ConnectivityManager
import kotlinx.coroutines.Deferred
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Job
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitCancellation
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.delay
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.flow.filterNotNull
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.selects.select
import zoo.DecodedImageCache
import zoo.DisplayRead

class StartupSnapshot(
    val attempt: RestoreProgress,
    val channels: StartupDisplaySource,
    val images: DecodedImageCache?,
    val home: SavedHomeDisplay? = null,
) {
    val account = channels.folders.account
}

data class SessionEnd(val expired: Boolean = false, val failure: LoginFailure? = null)

interface StartupConnection {
    val session: zoo.Session
    val ended: Deferred<SessionEnd>
    fun openInBrowser(uri: android.net.Uri)
    fun openSystemIntent(intent: android.content.Intent, navigate: (String) -> Unit, showCall: () -> Unit)
}

interface StartupHost<R : StartupConnection> {
    val active: kotlinx.coroutines.flow.StateFlow<R?>
    val canRestore: Boolean
    fun acceptsStartupCache(attempt: RestoreProgress): Boolean
    fun imagesFor(account: ShareAccount?): DecodedImageCache?
    suspend fun savedHome(attempt: RestoreProgress, account: ShareAccount): SavedHomeDisplay
    fun watchRetry(listener: (android.net.Network?) -> Unit): () -> Unit
    suspend fun restore(): Pair<RestoreProgress, Deferred<R?>>
}

typealias WindowSession<R> = StartupSession<StartupSnapshot, R>

class StartupSessionBinding<R : StartupConnection>(
    private val activity: Activity,
    private val sessions: StartupHost<R>,
    private val network: NetworkLifecycleObserver,
    private var initial: Deferred<Pair<RestoreProgress, Deferred<R?>>>?,
    private val onChange: (WindowSession<R>, WindowSession<R>) -> Unit,
) : StartupSessions<StartupSnapshot, R> {
    private val connectivity = activity.getSystemService(ConnectivityManager::class.java)
    private var waiting: Pair<RestoreProgress, Deferred<R?>>? = null
    private var attempt: RestoreProgress? = null
    private var failedAt = network.reconnectRevision

    override fun validSession(running: R) =
        !running.ended.isCompleted && sessions.active.value === running

    override fun validCache(cache: StartupSnapshot, running: R?): Boolean {
        if (!cache.attempt.owns(cache.account) || !sessions.acceptsStartupCache(cache.attempt)) return false
        val actual = running ?: sessions.active.value ?: return true
        val config = actual.session.config
        return !actual.ended.isCompleted && cache.account == ShareAccount(config.apiBaseUrl, config.userId)
    }

    override suspend fun restore(
        previous: StartupSnapshot?, publish: (StartupSnapshot) -> Unit,
    ): R? {
        attempt = null
        try {
            // Hiding the Activity only detaches the waiter. A single-use token may still be rotating.
            val (progress, result) = waiting ?: (initial?.await() ?: sessions.restore()).also {
                initial = null
                waiting = it
            }
            attempt = progress
            // 別窓ですでに接続済みなら、最初のログイン当時の一覧から表示を始めない。
            if (sessions.active.value != null && result.isCompleted) return result.await()
            return DisplayRead.awaitCurrent(
                saved = { readSnapshot(progress, previous, publish) },
                latest = {
                    select {
                        progress.revoked.onAwait { throw it }
                        result.onAwait { it }
                    }
                },
                current = { attempt === progress },
                denied = { it is LoginFailure && it.requiresLogin || !sessions.acceptsStartupCache(progress) },
            ) { snapshot ->
                if (validCache(snapshot, null)) publish(snapshot)
            }
        } finally {
            if (currentCoroutineContext().isActive) {
                initial = null
                waiting = null
            }
        }
    }

    private suspend fun readSnapshot(
        progress: RestoreProgress, previous: StartupSnapshot?, publish: (StartupSnapshot) -> Unit,
    ): StartupSnapshot? {
        // アカウントを確かめたら、一覧の読み出しや索引を待たずにホームも開く。
        val account = select<ShareAccount?> {
            progress.savedAccount.onAwait { it }
            progress.channels.onAwait { it?.folders?.account }
        } ?: return null
        fun allowed() = attempt === progress && progress.owns(account) && sessions.acceptsStartupCache(progress)
        if (!allowed()) return null
        return coroutineScope {
            val existing = previous?.takeIf { it.account == account && validCache(it, null) }
            val home = async {
                if (existing?.home != null && progress.channels.await() === existing.channels) return@async existing.home
                try {
                    // 読み出しを共有しても、各窓が実際に描いた行とその破棄は共有しない。
                    sessions.savedHome(progress, account).copy()
                } catch (cancelled: CancellationException) {
                    throw cancelled
                } catch (_: Exception) {
                    null
                }
            }
            val channels = progress.channels.await()
            if (channels == null || channels.folders.account != account || !allowed()) {
                home.cancel()
                return@coroutineScope null
            }
            channels.prepareDisplay()
            ensureActive()
            if (!allowed()) {
                home.cancel()
                return@coroutineScope null
            }
            val images = sessions.imagesFor(account)
            // 別の宛先の読み出し中でも一覧への操作を受け付ける。再試行時には表示中の本文を保つ。
            if (existing == null || existing.channels !== channels || existing.home == null) publish(StartupSnapshot(progress, channels, images))
            home.await()?.let { StartupSnapshot(progress, channels, images, it) }
        }
    }

    override fun failure(cause: Exception?): StartupFailure {
        failedAt = network.reconnectRevision
        val retry = !(cause is LoginFailure && cause.requiresLogin) && sessions.canRestore
        if (cause == null) return StartupFailure(retry, retry && attempt?.offline == true)
        val text = activity.loginText()
        val error = if (cause is LoginFailure) cause.display(text)
            else loginNetworkText(cause, captivePortal = false, text) ?: text.t("android.login.autoLoginFailed")
        val diagnostics = loginDiagnosticLog(attempt?.stages ?: listOf(LoginStage.SavedSession), cause)
        val failed = connectivity.activeInternetNetwork()
        val issue = loginNetworkIssue(cause)
        val reconnect = failed == null || (issue != null && issue != LoginNetworkIssue.Certificate)
        return StartupFailure(retry, retry && reconnect, failed?.networkHandle, error, diagnostics)
    }

    override suspend fun waitForRetry(
        failure: StartupFailure, delayedRetryUsed: Boolean, retry: (Boolean) -> Unit,
    ): Unit = coroutineScope {
        // A different window can sign in while this one is waiting for a retry or a login.
        launch {
            sessions.active.filterNotNull().first()
            retry(false)
        }
        if (!failure.onReconnect) return@coroutineScope
        var failed = failure.network
        var scheduled: Job? = null
        fun resume(allowSame: Boolean, delayed: Boolean = false) {
            if (!isActive) return
            val active = connectivity.activeInternetNetwork()?.networkHandle
            if (active == null) {
                failed = null
                return
            }
            if (allowSame || active != failed) retry(delayed && active == failed)
        }
        val unbind = network.bind(failedAt) { visible, returning, _ ->
            scheduled?.cancel()
            if (visible) {
                resume(returning)
                if (failed != null && !delayedRetryUsed) scheduled = launch {
                    // DNS may lag the route change. Try once more on the same network.
                    delay(2_000)
                    resume(allowSame = true, delayed = true)
                }
            }
        }
        val stop = sessions.watchRetry { unblocked ->
            resume(unblocked != null && unblocked == connectivity.activeInternetNetwork())
        }
        try { awaitCancellation() } finally {
            scheduled?.cancel()
            unbind()
            stop()
        }
    }

    override suspend fun ended(running: R): String {
        val end = running.ended.await()
        currentCoroutineContext().ensureActive()
        return if (end.expired) activity.appText("android.login.sessionExpired")
            else end.failure?.display(activity.loginText()).orEmpty()
    }

    override fun changed(previous: WindowSession<R>, next: WindowSession<R>) = onChange(previous, next)
}
