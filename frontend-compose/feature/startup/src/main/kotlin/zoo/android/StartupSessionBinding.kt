package zoo.android

import android.app.Activity
import android.net.ConnectivityManager
import kotlinx.coroutines.Deferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.awaitCancellation
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.delay
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.flow.filterNotNull
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import zoo.DecodedImageCache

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
    fun savedHome(account: ShareAccount): SavedHomeDisplay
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
        if (!sessions.acceptsStartupCache(cache.attempt)) return false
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
            val channels = progress.channels.await()
            if (channels != null && sessions.acceptsStartupCache(progress)) {
                channels.prepareDisplay()
                val account = channels.folders.account
                if (!sessions.acceptsStartupCache(progress)) return result.await()
                val images = sessions.imagesFor(account)
                // A network retry can reuse the same channel snapshot. Keep its rendered home and scroll.
                val existing = previous?.takeIf { it.channels === channels && validCache(it, null) }?.home
                publish(StartupSnapshot(progress, channels, images, existing))
                if (existing == null) {
                    val home = withContext(Dispatchers.IO) { sessions.savedHome(account) }
                    if (!result.isCancelled || sessions.canRestore)
                        publish(StartupSnapshot(progress, channels, images, home))
                }
            }
            return result.await()
        } finally {
            if (currentCoroutineContext().isActive) {
                initial = null
                waiting = null
            }
        }
    }

    override fun failure(cause: Exception?): StartupFailure {
        failedAt = network.reconnectRevision
        val retry = sessions.canRestore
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
