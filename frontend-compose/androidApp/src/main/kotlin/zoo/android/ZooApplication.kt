package zoo.android

import android.app.Application
import android.net.ConnectivityManager
import androidx.compose.runtime.snapshotFlow
import io.ktor.client.*
import io.ktor.client.plugins.*
import kotlinx.coroutines.*
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.update
import zoo.*
import zoo.android.phone.AndroidPhoneHost

class ZooApplication : Application() {
    // A process started solely for Firebase messages must never restore the login.
    internal val sessions by lazy { AndroidSessions(this) }
}

internal class AndroidSessions(private val app: Application) : StartupHost<RunningSession> {
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
    private val loginStore = AndroidLoginStore(app)
    private val binding = PushBinding(app)
    private val connectivity = app.getSystemService(ConnectivityManager::class.java)
    private val screens = SessionScreens<ActivityActions>(::release)
    private val sessions = SharedSession<RunningSession>(scope, binding::identity) {
        it.close()
    }
    private var startupChannels: StartupChannels? = null
    private var cacheAccount: ShareAccount? = null
    private var images: DecodedImageCache? = null
    private var logoutJob: Job? = null
    private val retryListeners = mutableSetOf<(android.net.Network?) -> Unit>()
    private val networkCallback = DefaultNetworkCallback { unblocked ->
        scope.launch {
            sessions.current?.updateNetworkStatus(unblockedNetwork = unblocked)
            retryListeners.toList().forEach { it(unblocked) }
        }
    }

    override val active get() = sessions.active
    val generation get() = sessions.generation
    // During a cold action the single-use refresh token is temporarily absent from disk.
    private val actionLock = Mutex()
    override val canRestore get() = actionLock.isLocked || sessions.current != null || loginStore.hasSession

    override fun acceptsStartupCache(attempt: RestoreProgress): Boolean =
        logoutJob == null && binding.identity() == attempt.identity

    suspend fun pushAction(intent: android.content.Intent) {
        receivePushAction(app, intent, loginStore, actionLock, existing = {
            check(logoutJob == null)
            sessions.existing()?.let { PushActionSession(it.session, it.http, it.auth) }
        })
    }

    override fun watchRetry(listener: (android.net.Network?) -> Unit): () -> Unit {
        retryListeners.add(listener)
        return { retryListeners.remove(listener) }
    }

    private val power = app.getSystemService(android.os.PowerManager::class.java)
    /** 画面のオン・オフ。オフの間は在席の heartbeat を止める（docs/user-status.md）。 */
    private val screenState = object : android.content.BroadcastReceiver() {
        override fun onReceive(context: android.content.Context, intent: android.content.Intent) {
            sessions.current?.interactive(intent.action != android.content.Intent.ACTION_SCREEN_OFF)
        }
    }

    fun attach(screen: ActivityActions, calls: Boolean) {
        if (screens.empty) {
            connectivity.registerDefaultNetworkCallback(networkCallback)
            androidx.core.content.ContextCompat.registerReceiver(app, screenState, android.content.IntentFilter().apply {
                addAction(android.content.Intent.ACTION_SCREEN_ON)
                addAction(android.content.Intent.ACTION_SCREEN_OFF)
            }, androidx.core.content.ContextCompat.RECEIVER_NOT_EXPORTED)
            sessions.current?.interactive(power.isInteractive)
        }
        screens.attach(screen, calls)
    }

    /** zoo の画面での本人の操作（タップ・キー・スクロール）。在席の最終操作を更新する。 */
    fun userInteraction() {
        sessions.current?.session?.presence?.recordActivity()
    }

    fun update(screen: ActivityActions, visible: Boolean, returning: Boolean, resumed: Boolean) {
        val hadCallScreen = screens.callScreen != null
        screens.update(screen, visible, resumed)
        if (resumed) retryPinnedCleanup(app)
        sessions.current?.let {
            it.platform.visible(screens.visible)
            if (hadCallScreen && screens.callScreen == null) it.phone.controller.stopCameraInBackground()
            it.updateNetworkStatus(returning && screens.onlyVisible(screen))
            if (resumed) it.push.refresh()
        }
    }

    fun detach(screen: ActivityActions) {
        update(screen, visible = false, returning = false, resumed = false)
        screens.detach(screen)
        screen.reauth = null
        screen.passkey = null
    }

    private fun release() {
        connectivity.unregisterNetworkCallback(networkCallback)
        runCatching { app.unregisterReceiver(screenState) }
        startupChannels = null
        if (logoutJob == null) sessions.clear()
        imagesFor(null)
    }

    override fun savedHome(account: ShareAccount) = readSavedHomeDisplay(app, account)

    override fun imagesFor(account: ShareAccount?): DecodedImageCache? {
        if (account != cacheAccount) {
            images?.close()
            images = account?.let { DecodedImageCache(scope) }
            cacheAccount = account
        }
        return images
    }

    private suspend fun channelsFor(account: ShareAccount?, prepared: StartupChannels? = null): StartupChannels? {
        if (startupChannels?.folders?.account != account) {
            val previous = startupChannels
            startupChannels = null
            if (previous != null) withContext(NonCancellable + Dispatchers.IO) { previous.folders.expire() }
            startupChannels = prepared ?: account?.let { withContext(Dispatchers.IO) { StartupChannels(app, it, zoo.crypto.AndroidCachedMessages) } }
        }
        return startupChannels
    }

    override suspend fun restore(): Pair<RestoreProgress, Deferred<RunningSession?>> {
        logoutJob?.join()
        actionLock.withLock { /* Wait for an action to persist its rotated token. */ }
        return sessions.acquire { attempt ->
            val firstStartup = startupChannels == null
            val (saved, account, preparedChannels) = withContext(Dispatchers.IO) {
                val login = loginStore.load()
                val owner = login?.userId?.takeIf { it.isNotBlank() }?.let { ShareAccount(login.connection.base, it) }
                // On a cold start, read both snapshots without queuing between them on the UI thread.
                val prepared = owner?.takeIf { firstStartup }?.let { StartupChannels(app, it, zoo.crypto.AndroidCachedMessages) }
                Triple(login, owner, prepared)
            }
            val bitmaps = imagesFor(account)
            attempt.channels.complete(channelsFor(account, preparedChannels))
            when {
                saved == null -> { binding.forgetAll(); null }
                connectivity.activeInternetNetwork() == null -> { attempt.offline = true; null }
                else -> try {
                    openSession(attempt, saved.connection, saved, { attempt.stages.add(it) }, bitmaps)
                } catch (failure: Exception) {
                    // A rejected refresh or account mismatch can remove the saved login before publication.
                    if (failure !is CancellationException && !loginStore.hasSession) channelsFor(null)
                    throw failure
                }
            }
        }
    }

    suspend fun login(
        expectedGeneration: Long,
        connection: LoginConnection,
        stage: (LoginStage) -> Unit,
        authorize: suspend (HttpClient) -> BrowserAuthorization,
    ): RunningSession {
        logoutJob?.join()
        actionLock.withLock { /* Do not replace credentials while rotating. */ }
        val result = sessions.login(expectedGeneration, reset = {
            loginStore.clear()
            binding.forgetAll()
            imagesFor(null)
        }) { attempt ->
            channelsFor(null)
            openSession(attempt, connection, null, stage, null, authorize)
        }
        try {
            return checkNotNull(result.await())
        } finally {
            // Browser authorization belongs to the initiating Activity.
            if (!result.isCompleted) result.cancel()
        }
    }

    private fun expired(auth: DeviceAuth) {
        scope.launch {
            val running = sessions.current
            if (running == null && !loginStore.hasSession) binding.forgetAll(expired = true)
            if (running == null || running.auth !== auth || logoutJob != null) return@launch
            startupChannels = null
            running.notifications.close()
            running.platform.folders.stopWrites()
            running.push.forget(expired = true)
            logoutJob = scope.launch(start = CoroutineStart.LAZY) {
                try {
                    withContext(Dispatchers.IO) { running.platform.folders.expire() }
                } finally {
                    logoutJob = null
                }
            }
            logoutJob?.start()
            running.ended.complete(SessionEnd(expired = true))
            sessions.clear()
            imagesFor(null)
        }
    }

    private fun logout(auth: DeviceAuth) {
        val running = sessions.current ?: return
        if (running.auth !== auth || logoutJob != null) return
        logoutJob = scope.launch(start = CoroutineStart.LAZY) {
            var error: LoginFailure? = null
            try {
                running.logout()
            } catch (failure: LoginFailure) {
                error = failure
            } finally {
                startupChannels = null
                running.ended.complete(SessionEnd(failure = error))
                sessions.clear()
                imagesFor(null)
                logoutJob = null
            }
        }
        logoutJob?.start()
    }

    private suspend fun openSession(
        attempt: RestoreProgress,
        connection: LoginConnection,
        saved: SavedLogin?,
        stage: (LoginStage) -> Unit,
        restoredImages: DecodedImageCache?,
        authorize: (suspend (HttpClient) -> BrowserAuthorization)? = null,
    ): RunningSession {
        connection.validate()
        val owner = withContext(Dispatchers.IO) { loginStore.beginSession(saved) }
        val transport = SessionHttpEngine()
        val http = HttpClient(transport) {
            followRedirects = false
            sessionTimeouts()
        }
        // Bind future rotations to the account confirmed by Zoo. During restoration
        // the previous binding is checked again before handing off a share.
        var userId = saved?.userId.orEmpty()
        val auth = DeviceAuth(
            http,
            persistRefresh = { refresh ->
                if (refresh == null) loginStore.clear(owner)
                else loginStore.save(SavedLogin(connection, refresh, userId), owner)
            },
            consumeRefresh = { loginStore.consume(owner) },
            onExpired = ::expired,
        )
        try {
            if (saved == null) {
                auth.acceptBrowserLogin(connection, requireNotNull(authorize)(http))
            } else {
                auth.restore(connection.issuer, connection.client, connection.resource, saved.refreshToken, stage)
            }
            stage(LoginStage.ZooApi)
            val authHeaders = auth.headers()
            val me = fetchZooLoginUser(http, connection.base, authHeaders, auth::forget)
            val actualUserId = me.text("id")
            if (userId.isNotBlank() && userId != actualUserId) {
                withContext(Dispatchers.IO) { auth.forget() }
                throw LoginFailure("保存したアカウントと一致しません。ログインし直してください。", requiresLogin = true) {
                    it.t("android.login.accountMismatch")
                }
            }
            if (userId.isBlank()) {
                userId = actualUserId
                withContext(Dispatchers.IO) { loginStore.bindAccount(userId, owner) }
            }
            currentCoroutineContext().ensureActive()
            if (binding.identity() != attempt.identity) throw CancellationException("Login binding changed")
            stage(LoginStage.Session)
            val initial = checkNotNull(channelsFor(ShareAccount(connection.base, actualUserId)))
            attempt.channels.complete(initial)
            val lifetime = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
            val platform = AndroidPlatform(
                app, http, auth, connection.base, userId, { logout(auth) }, screens,
                keywordRpc = transport, folders = initial.folders, startupPins = initial.saved.pins,
                dataDispatcher = Dispatchers.Default.limitedParallelism(2),
            )
            platform.visible(screens.visible)
            platform.interactive(power.isInteractive)
            val config = Config(
                connection.base, "/api/shapes", me.text("id"), me.flag("is_admin"),
                assetsBaseUrl = connection.base,
            )
            val session = Session(initial.repository(config, platform, http, lifetime), lifetime, platform.env,
                restoredImages, initialReadPositions = initial.saved.readPositions,
                initialJoinedThreads = initial.saved.joinedThreads)
            session.setNavigationCacheLimit(platform.navigationCacheLimit)
            lifetime.launch {
                if (!platform.enforceAttachmentCacheSize()) session.toast = session.t("offline.deleteFailed")
            }
            // ログインしたら、E2EE の端末を登録する（#359）。失敗は表示せず、裏で試し直す。
            val shapeReconnects = MutableStateFlow(0L)
            val e2eeApi = zoo.crypto.ZooE2eeApi(ZooApi(config, platform, http))
            val e2ee = zoo.crypto.E2eeDeviceManager(
                api = e2eeApi,
                server = connection.base,
                userId = me.text("id"),
                displayName = e2eeDisplayName(),
                files = zoo.crypto.CryptoStoreFiles.android(app, connection.base, me.text("id")),
                pending = zoo.crypto.PendingDeviceDeletions.android(app),
                toDevice = { deviceId -> zoo.crypto.toDeviceShape(config, platform, http, deviceId, shapeReconnects) },
                scope = lifetime,
                onError = { failure ->
                    android.util.Log.w("ZooE2ee", "E2EE の端末の処理に失敗しました: ${failure::class.simpleName}: ${failure.message}")
                },
                // 初回設定と解錠（#360）。解錠済みの端末は、起動時の確認と鍵バックアップへの送信も行う。
                setupApi = e2eeApi,
                // 他のユーザーの検証（#368）。to-device で届いた検証のメッセージを受け取る。
                sasApi = e2eeApi,
            )
            platform.e2ee = e2ee
            platform.issuer = connection.issuer
            platform.messageEncryption = zoo.crypto.AndroidMessageEncryption(e2ee, session.api, lifetime)
            val logoutApi = ZooApi(config, object : Platform by platform {
                override suspend fun headers() = auth.headersWithoutRefresh()
            }, http)
            val phone = AndroidPhoneHost(app, session, http) { checkNotNull(screens.callScreen).preparePhone() }
            phone.prepareCamera = { checkNotNull(screens.callScreen).prepareCamera() }
            val push = AndroidPushRegistration(app, session, logoutApi, phone.telecomAvailable)
            // Registration creates a binding on first login. Only this operation may adopt a new one.
            attempt.identity = binding.identity()
            return RunningSession(
                session, platform, lifetime, http, transport, connectivity, connection,
                shapeReconnects, auth, e2ee, AndroidNotifications(app, session), push, phone,
            ).also {
                try {
                    session.start()
                    e2ee.start()
                    currentCoroutineContext().ensureActive()
                } catch (failure: Throwable) {
                    it.close()
                    throw failure
                }
            }
        } catch (failure: Throwable) {
            auth.close()
            http.close()
            transport.close()
            throw failure
        }
    }

}

internal class RunningSession(
    override val session: Session,
    val platform: AndroidPlatform,
    private val scope: CoroutineScope,
    val http: HttpClient,
    private val transport: SessionHttpEngine,
    private val connectivity: ConnectivityManager,
    val connection: LoginConnection,
    private val shapeReconnects: MutableStateFlow<Long>,
    val auth: DeviceAuth,
    private val e2ee: zoo.crypto.E2eeDeviceManager,
    val notifications: AndroidNotifications,
    val push: AndroidPushRegistration,
    val phone: AndroidPhoneHost,
) : StartupConnection {
    val registry = ThemeTopicRegistry(scope, session.api, platform.folders, shapeReconnects)
    override val ended = CompletableDeferred<SessionEnd>()

    override fun openInBrowser(uri: android.net.Uri) = platform.openInBrowser(uri)

    override fun openSystemIntent(intent: android.content.Intent, navigate: (String) -> Unit, showCall: () -> Unit) {
        if (!phone.open(intent, navigate, showCall) && !push.open(intent, notifications::dismissTag, navigate)) {
            notifications.open(intent, navigate)
        }
    }

    private var network = connectivity.activeInternetNetwork()

    init {
        scope.launch {
            recheckDefaultNetworkWhileOffline(snapshotFlow { platform.env.visible && !platform.env.online }) {
                updateNetworkStatus()
            }
        }
        updateNetworkStatus()
    }

    /**
     * 画面のオン・オフを Session にすぐ渡す。背面では Compose のフレームが止まり、画面の側からは反映されないため、
     * ここで `Session.update` まで行う（画面オフで在席の送信を止める）。
     */
    fun interactive(value: Boolean) {
        platform.interactive(value)
        session.update(platform.env)
    }

    fun updateNetworkStatus(returning: Boolean = false, unblockedNetwork: android.net.Network? = null) {
        val nextNetwork = connectivity.activeInternetNetwork()
        val networkChanged = nextNetwork != null && network != nextNetwork
        val reconnect = returning || networkChanged || (unblockedNetwork != null && unblockedNetwork == nextNetwork)
        val wasOnline = platform.env.online
        network = nextNetwork
        if (reconnect) transport.reconnect()
        platform.online(nextNetwork != null)
        session.update(platform.env, reconnect = reconnect)
        if (nextNetwork != null && (reconnect || !wasOnline)) {
            shapeReconnects.update { it + 1 }
            phone.refreshInvites()
        }
    }

    suspend fun logout() {
        notifications.close()
        try { push.logout() } finally {
            try { platform.clearMediaCache() } finally { auth.forget() }
        }
    }

    fun close() {
        val preserveNotifications = !ended.isCompleted
        ended.complete(SessionEnd())
        phone.close()
        e2ee.stop()
        push.close()
        notifications.close(preserveNotifications = preserveNotifications)
        auth.close()
        session.close()
        scope.cancel()
        platform.close()
        http.close()
        transport.close()
    }
}

/** 端末名（`display_name`）。本人の端末一覧（#362）にだけ出る。例：`Zoo Android（Pixel 8）`。 */
private fun e2eeDisplayName(): String =
    "Zoo Android（${android.os.Build.MODEL.orEmpty().ifBlank { "Android" }.take(100)}）"
