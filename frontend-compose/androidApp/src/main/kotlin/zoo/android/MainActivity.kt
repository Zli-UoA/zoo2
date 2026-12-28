package zoo.android

import android.content.Intent
import android.net.Uri
import android.os.Bundle
import androidx.activity.enableEdgeToEdge
import androidx.activity.viewModels
import androidx.activity.compose.setContent
import androidx.activity.compose.BackHandler
import androidx.activity.result.contract.ActivityResultContracts
import androidx.browser.auth.AuthTabIntent
import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.ui.graphics.toArgb
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.material3.*
import androidx.compose.material3.Text
import androidx.compose.runtime.*
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.lifecycleScope
import io.ktor.http.*
import kotlinx.coroutines.*
import kotlinx.coroutines.flow.StateFlow
import zoo.*
import zoo.android.phone.PhonePermissionRequest
import zoo.android.phone.PhonePictureInPictureActivity
import zoo.android.ui.AndroidColors
import zoo.android.ui.AndroidUiAction
import zoo.android.ui.InputState
import zoo.android.ui.TopPage
import zoo.android.ui.ChannelListFilter
import zoo.android.ui.ChannelSection
import zoo.android.ui.ShareDestinationListState
import zoo.android.ui.ZooDialog
import zoo.android.ui.LocalAndroidTranslation
import zoo.android.ui.LocalEmbedPolicy
import zoo.android.ui.rememberEmbedPolicy
import zoo.android.ui.LocalNavigationTabs
import zoo.android.ui.LocalNavigationRailPreference
import zoo.android.ui.LocalUnreadNotificationCount
import zoo.android.ui.ComposerFormatToolbarState
import zoo.android.ui.LocalComposerFormatToolbar
import zoo.android.ui.UiIcon
import zoo.android.update.UpdatePreferences
import zoo.android.update.UpdateScheduler

/** 鍵バックアップに送れていない鍵があるときの、ログアウトの確認（#359）。 */
private class UnbackedKeysPrompt(val count: Int, val answer: CompletableDeferred<Boolean>)

internal class ViewIntentHistory {
    private var shareConsumed = false
    private var consumedViewUrl: String? = null
    private var consumedAction: String? = null

    // Only Activity restoration can replay a consumed link. A new Intent always starts fresh.
    fun receive(intent: Intent, savedState: Bundle? = null): Boolean {
        if (savedState != null) shareConsumed = savedState.getBoolean("shareConsumed")
        consumedViewUrl = savedState?.getString("consumedViewUrl")
        consumedAction = savedState?.getString("consumedAction")
        if (intent.action == Intent.ACTION_SEND || intent.action == Intent.ACTION_SEND_MULTIPLE) {
            if (savedState == null) shareConsumed = false
            return !shareConsumed
        }
        if (intent.action != Intent.ACTION_VIEW) return consumedAction == null || intent.action != consumedAction
        return consumedViewUrl == null || consumedViewUrl != intent.dataString
    }

    fun save(outState: Bundle) {
        outState.putBoolean("shareConsumed", shareConsumed)
        outState.putString("consumedViewUrl", consumedViewUrl)
        outState.putString("consumedAction", consumedAction)
    }

    fun consumeShare() { shareConsumed = true }

    fun consume(intent: Intent) {
        consumedAction = intent.action
        consumedViewUrl = intent.dataString?.takeIf { intent.action == Intent.ACTION_VIEW && it.length <= 4096 }
    }

    fun openGuide(intent: Intent, guide: Uri, open: (Uri) -> Boolean): Boolean {
        if (!open(guide)) return false
        consume(intent)
        return true
    }
}

class MainActivity : ConversationHostActivity() {
    private val networkLifecycle = NetworkLifecycleObserver()
    private val retainedInputs by viewModels<StartupWindowInputs>()
    private var unbackedKeysPrompt by mutableStateOf<UnbackedKeysPrompt?>(null)

    private suspend fun confirmUnbackedKeys(count: Int): Boolean {
        val answer = CompletableDeferred<Boolean>()
        unbackedKeysPrompt = UnbackedKeysPrompt(count, answer)
        return try {
            answer.await()
        } finally {
            unbackedKeysPrompt = null
        }
    }

    private var notificationSettingsVersion by mutableIntStateOf(0)
    internal var shared by mutableStateOf<IncomingShare?>(null)
        private set
    private val viewIntents = ViewIntentHistory()
    private val entries by lazy { ActivityEntryStore(lifecycleScope, viewIntents) }
    private var windowSession: StateFlow<WindowSession>? = null
    private var latestInputs: StartupInputStore? = null

    private val notificationPermission =
        registerForActivityResult(ActivityResultContracts.RequestPermission()) {
            notificationSettingsVersion++
            AndroidPushRegistration.tokenChanged()
        }

    private fun enableNotifications() {
        val prefs = getSharedPreferences("notification-permission", MODE_PRIVATE)
        val requested = prefs.getBoolean("requested", false)
        if (android.os.Build.VERSION.SDK_INT >= 33 &&
            checkSelfPermission(android.Manifest.permission.POST_NOTIFICATIONS) != android.content.pm.PackageManager.PERMISSION_GRANTED &&
            (!requested || shouldShowRequestPermissionRationale(android.Manifest.permission.POST_NOTIFICATIONS))) {
            prefs.edit().putBoolean("requested", true).apply()
            notificationPermission.launch(android.Manifest.permission.POST_NOTIFICATIONS)
        } else {
            startActivity(Intent(android.provider.Settings.ACTION_APP_NOTIFICATION_SETTINGS)
                .putExtra(android.provider.Settings.EXTRA_APP_PACKAGE, packageName))
        }
    }

    private fun openIncomingSettings() {
        try {
            startActivity(Intent(android.provider.Settings.ACTION_MANAGE_APP_USE_FULL_SCREEN_INTENT,
                android.net.Uri.fromParts("package", packageName, null)))
        } catch (_: android.content.ActivityNotFoundException) {
            startActivity(Intent(android.provider.Settings.ACTION_APP_NOTIFICATION_SETTINGS)
                .putExtra(android.provider.Settings.EXTRA_APP_PACKAGE, packageName))
        }
    }

    private val phonePermissionRequest = PhonePermissionRequest()
    private val phonePermission = registerForActivityResult(ActivityResultContracts.RequestPermission()) { granted -> phonePermissionRequest.complete(granted) }
    private suspend fun preparePhone() {
        if (checkSelfPermission(android.Manifest.permission.RECORD_AUDIO) == android.content.pm.PackageManager.PERMISSION_GRANTED) return
        check(lifecycle.currentState.isAtLeast(Lifecycle.State.STARTED))
        phonePermissionRequest.await { phonePermission.launch(android.Manifest.permission.RECORD_AUDIO) }
    }

    private val cameraPermissionRequest = PhonePermissionRequest()
    private val cameraPermission = registerForActivityResult(ActivityResultContracts.RequestPermission()) { granted -> cameraPermissionRequest.complete(granted) }
    /** 通話のカメラ（docs/calls.md「ビデオと画面共有」）。拒否されたら例外にする。 */
    private suspend fun prepareCamera() {
        if (checkSelfPermission(android.Manifest.permission.CAMERA) == android.content.pm.PackageManager.PERMISSION_GRANTED) return
        check(lifecycle.currentState.isAtLeast(Lifecycle.State.STARTED))
        withContext(Dispatchers.Main) { cameraPermissionRequest.await { cameraPermission.launch(android.Manifest.permission.CAMERA) } }
    }

    /** 今のログインの E2EE の再認証（#360）。App Links で戻ったリダイレクトを渡す。 */
    private val screen by lazy {
        ActivityActions(this, ::chooseFiles, ::requestRecentPhotos, ::confirmUnbackedKeys, ::saveFile, ::preparePhone, ::prepareCamera)
    }

    private var authTabResult: ((AuthTabIntent.AuthResult) -> Unit)? = null
    private val authTab = AuthTabIntent.registerActivityResultLauncher(this) { result ->
        val receive = authTabResult
        authTabResult = null
        receive?.invoke(result)
    }

    private fun launchAuthTab(
        tab: AuthTabIntent, url: Uri, redirect: Uri, receive: (AuthTabIntent.AuthResult) -> Unit,
    ): Boolean {
        // A canceled app coroutine can leave a browser activity open. Its result belongs to that launch.
        if (authTabResult != null) return false
        authTabResult = receive
        try {
            tab.launch(authTab, url, requireNotNull(redirect.host), requireNotNull(redirect.path))
        } catch (failure: RuntimeException) {
            authTabResult = null
            throw failure
        }
        return true
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        lifecycle.addObserver(networkLifecycle)
        enableEdgeToEdge()
        if (intent.action != ReauthCallbackActivity.ACTION_REAUTH_CALLBACK &&
            viewIntents.receive(intent, savedInstanceState)) receiveLaunchIntent(intent)
        // 前回のプロセスが PDF の表示中に終わったときの一時ファイル（復号した内容を含みうる）を消す。
        DocumentPreviewFiles.directory(cacheDir)
        videoPreviewFiles.directory(cacheDir)
        val translator = AppTranslator(this)
        // ログイン前の画面や設定画面でも、表示言語の辞書で翻訳する。ログイン後は Session の翻訳に置き換える。
        val preferences = getSharedPreferences("preferences", MODE_PRIVATE)
        val sessions = (application as ZooApplication).sessions
        // 共有は画面の接続後に復元する。保存済みログインのない画面が接続前に復元を始めると、
        // 受け取り時のログイン識別子を先に消してしまう。それ以外は初回描画と並行して復元する。
        val initialRestore = lifecycleScope.async(start = CoroutineStart.LAZY) { sessions.restore() }
        if (shared == null) initialRestore.start()
        setContent {
            // 書式ツールバーの開閉は端末に保存する。既定は閉。
            var formatToolbarOpen by remember { mutableStateOf(preferences.getBoolean(ComposerFormatToolbarPreference, false)) }
            val formatToolbar = remember(formatToolbarOpen) {
                ComposerFormatToolbarState(formatToolbarOpen) {
                    formatToolbarOpen = it
                    preferences.edit().putBoolean(ComposerFormatToolbarPreference, it).apply()
                }
            }
            CompositionLocalProvider(
                LocalAndroidTranslation provides { key, args -> translator.t(key, *args) },
                LocalComposerFormatToolbar provides formatToolbar,
            ) { AndroidApp(initialRestore) }
        }
        // A first draw is queued before any update bookkeeping opens disk-backed stores.
        window.decorView.postOnAnimation {
            window.decorView.post {
                val updates = UpdatePreferences(this)
                updates.confirmInstalledUpdate(works.zli.zoo.BuildConfig.VERSION_CODE.toLong(), works.zli.zoo.BuildConfig.VERSION_NAME)
                if (updates.enabled) UpdateScheduler.configure(this, true)
            }
        }
    }

    internal fun finishShare() {
        viewIntents.consumeShare()
        shared = null
        if (intent.action == Intent.ACTION_SEND || intent.action == Intent.ACTION_SEND_MULTIPLE) {
            setIntent(Intent(Intent.ACTION_MAIN))
        }
    }

    private fun receiveLaunchIntent(intent: Intent) {
        if (intent.action == Intent.ACTION_SEND || intent.action == Intent.ACTION_SEND_MULTIPLE) {
            shared = incomingShare(intent)
            if (shared == null) {
                android.widget.Toast.makeText(this, appText("android.share.openFailed"), android.widget.Toast.LENGTH_SHORT).show()
            } else {
                entries.state.value.request?.takeIf { it.opening != null || it.intent.action == Intent.ACTION_VIEW }?.let {
                    entries.dispatch(ActivityEntryIntent.Resolve(it))
                }
            }
        } else {
            if (shared?.waitingForDirect == true && (intent.action == Intent.ACTION_VIEW ||
                    intent.action == AndroidPushRegistration.OPEN_ACTION || intent.action == "zoo.notification.OPEN")) {
                shared?.cancelDirect()
                finishShare()
            }
            // singleTop で要求を受け直しても、このウィンドウが復元中なら起動時と同じ扱いにする。
            val session = windowSession?.value
            val request = LaunchRequest(intent, session)
            val saved = if (request.opening != null && session?.phase == StartupPhase.Waiting &&
                session.cache != null && entries.state.value.opening(session) == null) screen.navigation.startupLocation else null
            entries.receive(request, saved, latestInputs)
        }
    }

    // 認証が終わるまで保留し、別サーバーのリンクは一度だけ外部ブラウザーに渡す。
    internal fun takeContentLink(server: String?, savedPost: ContentAppLink.Post? = null): ContentAppLink? =
        entries.takeContentLink(server, savedPost)

    override fun onSaveInstanceState(outState: Bundle) {
        super.onSaveInstanceState(outState)
        viewIntents.save(outState)
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        // 初回ログインと再認証で同じ App Link を使い、待機中の state と合うものだけを受け取る。
        if (intent.action == ReauthCallbackActivity.ACTION_REAUTH_CALLBACK) {
            intent.dataString?.let { screen.reauth?.deliver(it) }
        } else {
            viewIntents.receive(intent)
            setIntent(intent)
            receiveLaunchIntent(intent)
        }
    }

    private fun bindAuthentication(sessions: AndroidSessions, running: RunningSession) {
        val connection = running.connection
        val currentLogin = { !running.ended.isCompleted && sessions.active.value === running && !isDestroyed && !isFinishing }
        screen.reauth?.close()
        screen.reauth = AndroidReauth(this, running.http, connection, ::launchAuthTab, currentLogin)
        screen.passkey = runCatching { Url(connection.issuer) }.getOrNull()
            ?.takeIf { it.protocol == URLProtocol.HTTPS && it.host.isNotBlank() }
            ?.let { zoo.crypto.UnlockMethod.Passkey(AndroidPasskeys(this, currentLogin), it.host) }
    }

    @Composable
    private fun AndroidApp(initialRestore: Deferred<Pair<RestoreProgress, Deferred<RunningSession?>>>) {
        // 通常起動時だけ保存したタブを使う。
        val preferences = remember { getSharedPreferences("preferences", MODE_PRIVATE) }
        val navigation = rememberSaveable(saver = NavigationHistory.Saver) {
            NavigationHistory(preferences.navigationTabs().initial().path())
        }
        SideEffect { screen.navigation = navigation }
        val systemDark = isSystemInDarkTheme()
        val prefs = remember { getSharedPreferences("preferences", MODE_PRIVATE) }
        val dark = androidDark(androidTheme(prefs), systemDark)
        val language = androidLanguage(prefs, deviceLanguageTags(this))
        val sessions = (application as ZooApplication).sessions
        val scope = rememberCoroutineScope()
        val homeScroll = rememberSaveable(saver = HomeScrollState.Saver) { HomeScrollState() }
        var pendingDestination by remember { mutableStateOf<PendingShareDestination?>(null) }
        val sessionStore = remember(sessions) {
            val source = StartupSessionBinding(this, sessions, networkLifecycle, initialRestore) { before, next ->
                val cached = next.cache
                val running = next.running
                val account = running?.session?.config?.let { ShareAccount(it.apiBaseUrl, it.userId) } ?: cached?.account
                val clear = (before.cache != null && before.cache.channels !== cached?.channels) ||
                    (before.running != null && running == null) ||
                    (before.phase != next.phase && (next.phase == StartupPhase.SigningIn ||
                        next.phase == StartupPhase.Waiting && !next.failure.retry))
                if (clear) {
                    if (before.running == null && latestInputs?.state?.value?.pending?.any { it is StartupAction.Send } == true) {
                        android.widget.Toast.makeText(this, appText("android.message.pendingNotSent"),
                            android.widget.Toast.LENGTH_LONG).show()
                    }
                    screen.reauth?.close()
                    screen.reauth = null
                    screen.passkey = null
                    cancelFileRequests()
                    retainedInputs.clearPending()
                    navigation.reset(topPage(navigation.current.path).path())
                    homeScroll.clear()
                    pendingDestination = null
                    entries.dispatch(ActivityEntryIntent.Reset(keepRequest = before.running == null))
                }
                if (account != null) navigation.bindAccount(account)
                if (next.phase == StartupPhase.Waiting && (!next.failure.onReconnect ||
                    shared?.offlineText != true || pendingDestination?.channelId == null)) pendingDestination = null
                if (running != null && running !== before.running) {
                    if (topPage(navigation.current.path) == TopPage.Search && cached != null) {
                        latestInputs?.forAccount(cached.account)?.searchRoute?.let(navigation::replace)
                    }
                    bindAuthentication(sessions, running)
                }
            }
            StartupSessionStore(scope, source)
        }
        DisposableEffect(sessionStore) {
            windowSession = sessionStore.state
            onDispose {
                windowSession = null
                sessionStore.close()
            }
        }
        val sessionState by sessionStore.state.collectAsState()
        val current = sessionState.running
        val restoring = sessionState.phase == StartupPhase.Restoring
        val restoreOnReconnect = sessionState.failure.onReconnect
        val canRestore = sessionState.failure.retry
        val retryLogin: (() -> Unit)? = if (canRestore && !restoring) {
            { sessionStore.dispatch(StartupSessionIntent.Retry) }
        } else null
        val detailActions = sessionState.failure.detailActions(retryLogin)
        val restoreError = sessionState.failure.error
        val restoreDiagnostics = sessionState.failure.diagnostics
        val startupChannels = sessionState.cache?.channels
        val startupAccount = sessionState.cache?.account
        val restoredImages = sessionState.cache?.images
        val savedHomeDisplay = sessionState.cache?.home
        val loginGeneration = sessions.generation
        BackHandler(current == null && (navigation.canGoBack || navigation.thread != null)) {
            navigation.backFromStartup()
        }
        val cachedLinkPreviews = remember(startupChannels) { mutableStateMapOf<String, PreviewData?>() }
        val previews = remember(startupChannels) {
            val account = startupAccount
            StartupLinkPreviews(cachedLinkPreviews) { url ->
                withContext(Dispatchers.IO) { readSavedLinkPreview(this@MainActivity, requireNotNull(account), url) }
            }
        }
        val restoreLinkPreview = remember(previews, sessionState.visible, navigation.visitId) {
            val visit = navigation.visitId
            val restore: suspend (String) -> Unit = { url ->
                previews.restore(url) {
                    val latest = sessionStore.state.value
                    val cache = latest.cache
                    latest.visible && latest.running == null && navigation.visitId == visit &&
                        cache != null && cache.channels === startupChannels && sessions.acceptsStartupCache(cache.attempt)
                }
            }
            restore
        }
        val startupPage = topPage(navigation.current.path)
        val startupChannelId = navigation.channelId?.takeIf(String::isNotBlank)
        val inputTarget = StartupInputTarget(navigation.visitId, navigation.revision, startupPage, startupChannelId, navigation.thread)
        val inputStore = remember(startupChannels) {
            val snapshot = startupChannels
            val account = startupAccount
            val initial = sessionState.cache?.let { retainedInputs.forLogin(it.account, it.attempt.identity) } ?: StartupInputs()
            StartupInputStore(scope, account, object : StartupInputActions {
                override suspend fun readDraft(channel: String) = withContext(Dispatchers.IO) {
                    val owner = requireNotNull(account)
                    if (snapshot?.initialIndex?.channels?.containsKey(channel) != true)
                        return@withContext SavedStartupDraft("", null)
                    SavedStartupDraft(readSavedDraft(this@MainActivity, owner, channel),
                        readSavedRecoveredSend(this@MainActivity, owner, channel))
                }

                override fun current(target: StartupInputTarget) =
                    sessionStore.state.value.running == null && sessionStore.state.value.visible &&
                        navigation.visible && navigation.visitId == target.visit &&
                        navigation.thread == target.thread && sessionStore.state.value.cache?.channels === snapshot &&
                        sessionStore.state.value.cache?.let { sessions.acceptsStartupCache(it.attempt) } != false

                override fun canQueue(channel: String) = !sessionStore.state.value.failure.onReconnect &&
                    snapshot?.initialIndex?.channels?.containsKey(channel) == true

                override fun navigate(action: AndroidUiAction) {
                    when (action) {
                        is AndroidUiAction.Navigate -> navigation.navigate(action.page.path())
                        is AndroidUiAction.OpenNotification -> if (account != null && snapshot?.canOpenNotification(action.path) == true) {
                            val phase = sessionStore.state.value.phase
                            entries.receive(LaunchRequest(account, action.path, phase),
                                navigation.startupLocation.takeIf { phase == StartupPhase.Waiting }, latestInputs)
                        }
                        is AndroidUiAction.OpenChannel -> if (snapshot?.initialIndex?.channels?.containsKey(action.id) == true) {
                            navigation.navigate("/channels/${action.id.encodeURLParameter()}")
                        }
                        is AndroidUiAction.OpenChannelThread -> if (snapshot?.initialIndex?.channels?.containsKey(action.channelId) == true) {
                            navigation.openChannelThread(action.channelId, action.threadId)
                        }
                        is AndroidUiAction.OpenThread -> if (navigation.channelId in snapshot?.initialIndex?.channels.orEmpty()) {
                            navigation.thread = action.id
                        }
                        AndroidUiAction.Back -> navigation.backFromStartup()
                        else -> Unit
                    }
                }

                override fun unavailable() {
                    startupUnavailable(sessionStore.state.value.phase == StartupPhase.Restoring)
                }
            }, initial)
        }
        DisposableEffect(inputStore) {
            latestInputs = inputStore
            val cache = sessionState.cache
            if (cache != null) retainedInputs.clearPending()
            onDispose {
                latestInputs = null
                if (isChangingConfigurations && cache != null && sessions.acceptsStartupCache(cache.attempt)) {
                    retainedInputs.retain(cache.account, cache.attempt.identity, inputStore.state.value)
                }
                inputStore.close()
            }
        }
        val inputs by key(inputStore) { inputStore.state.collectAsState() }
        val incoming = shared
        val channelListAccount = current?.session?.config?.let { ShareAccount(it.apiBaseUrl, it.userId) } ?: startupAccount
        val channelListFilterState = key(channelListAccount) {
            rememberSaveable { mutableStateOf(ChannelListFilter.All) }
        }
        val collapsedThreadSections = key(channelListAccount) {
            rememberSaveable { mutableStateOf(arrayListOf<String>()) }
        }
        val offlinePicker = current == null && !restoring && restoreOnReconnect && canRestore &&
            incoming?.offlineText == true
        val cachedAccount = startupAccount.takeIf { restoring || current != null || offlinePicker }
        val shareAccount = current?.let { ShareAccount(it.session.config.apiBaseUrl, it.session.config.userId) }
            ?: cachedAccount
        val sameShareLogin = remember(incoming, current, shareAccount) {
            incoming != null && shareAccount != null && incoming.sameLogin(this@MainActivity, shareAccount)
        }
        val shareList = remember(incoming, shareAccount) { ShareDestinationListState() }
        val showOfflinePicker = offlinePicker && sameShareLogin
        val shareListSource = startupChannels?.saved
        val cachedDestinations = if (incoming != null && cachedAccount != null && cachedAccount == shareAccount &&
            shareListSource != null && (current == null || !sameShareLogin)) {
            key(shareListSource, cachedAccount, language) {
                val sections by produceState(emptyList<ChannelSection>(), sessionState.visible) {
                    if (sessionState.visible && value.isEmpty()) {
                        value = withContext(Dispatchers.IO) { cachedShareDestinations(cachedAccount, language, shareListSource) }
                    }
                }
                sections
            }
        } else emptyList()
        val windowDark = current?.platform?.env?.dark ?: dark
        DisposableEffect(windowDark) {
            window.setBackgroundDrawable(android.graphics.drawable.ColorDrawable(AndroidColors(windowDark).background.toArgb()))
            onDispose {}
        }
        SideEffect {
            val controller = androidx.core.view.WindowCompat.getInsetsController(window, window.decorView)
            controller.isAppearanceLightStatusBars = !windowDark
            controller.isAppearanceLightNavigationBars = !windowDark
        }
        val zap = remember(current) { ZapPresentation() }
        val startupReader = remember(startupChannels, language) {
            startupChannels?.reader(language, AppTranslator(this@MainActivity))
        }
        var startupFrame by remember(startupChannels, language) { mutableStateOf<StartupFrame?>(null) }
        val entry = entries.bind(sessions, sessionStore, navigation, zap, ::openExternalBrowser, startupReader) {
            startupFrame = it
        }
        val opening = entry.opening(sessionState)
        val accepting = current == null && opening == null && navigation.visible && sessionState.visible
        SideEffect {
            inputStore.dispatch(StartupInputIntent.Display(inputTarget.takeIf { accepting }))
        }
        val content = entry.content?.takeIf { it.session === current }
        LaunchedEffect(current, sessionState.visible) {
            if (current != null && sessionState.visible && current === sessions.active.value &&
                !current.ended.isCompleted && android.os.Build.VERSION.SDK_INT >= 33 &&
                !current.notifications.allowed() &&
                !getSharedPreferences("notification-permission", MODE_PRIVATE).getBoolean("requested", false)) {
                enableNotifications()
            }
        }
        DisposableEffect(sessions) {
            sessions.attach(screen, calls = true)
            val unbind = networkLifecycle.bind(networkLifecycle.reconnectRevision) { visible, returning, resumed ->
                navigation.visible = visible
                sessions.update(screen, visible, returning, resumed)
                sessionStore.dispatch(StartupSessionIntent.Visibility(visible))
                if (resumed) notificationSettingsVersion++
            }
            onDispose {
                unbind()
                unbackedKeysPrompt?.answer?.complete(false)
                phonePermissionRequest.complete(false)
                cameraPermissionRequest.complete(false)
                cancelFileRequests()
                screen.reauth?.close()
                sessions.detach(screen)
            }
        }

        val startupTabs = remember(current) { preferences.navigationTabs() }
        val railPreference = rememberSaveable { mutableStateOf<Boolean?>(null) }
        CompositionLocalProvider(
            LocalNavigationTabs provides (current?.platform?.tabs ?: startupTabs),
            LocalNavigationRailPreference provides railPreference,
            LocalEmbedPolicy provides rememberEmbedPolicy(current?.session?.previews?.embedPolicy, startupAccount?.server),
        ) {
        if (opening != null) {
            val preview = entry.preview?.takeIf { it.account == startupAccount && it.destination.visit == navigation.visitId }
            val selectedPost = entry.post?.takeIf { it.first == startupAccount && entry.request?.opening == null }
            OpeningContent(opening, windowDark, language, navigation,
                cancel = { entries.dispatch(ActivityEntryIntent.Cancel(entry.request)) },
                cached = preview ?: startupFrame?.takeIf { it.post(navigation.visitId, selectedPost?.second) != null },
                restoredImages = restoredImages,
                restoring = restoring,
                sessionActions = detailActions,
                selectPage = { page ->
                    if (entries.state.value.request === entry.request && entries.state.value.revision == entry.revision) {
                        entries.dispatch(ActivityEntryIntent.Resolve(entry.request))
                        navigation.navigate(page.path())
                    }
                })
        } else if (current == null) {
            if (showOfflinePicker && cachedAccount != null && cachedDestinations.isNotEmpty()) {
                val selected = pendingDestination?.takeIf { it.share === incoming }
                LaunchedEffect(selected, cachedDestinations, sessionState.visible) {
                    if (!sessionStore.state.value.visible) return@LaunchedEffect
                    val channelId = selected?.channelId ?: return@LaunchedEffect
                    val channels = startupChannels ?: return@LaunchedEffect
                    val channel = channels.rowsById[channelId] ?: return@LaunchedEffect
                    val (append, saved) = withContext(Dispatchers.IO) {
                        channels.cache.prepareOfflineShare(channel, incoming) to
                            readSavedDraft(this@MainActivity, cachedAccount, channelId)
                    }
                    if (pendingDestination !== selected || !sessionStore.state.value.visible) return@LaunchedEffect
                    pendingDestination = null
                    if (shared !== incoming || selected.account != cachedAccount || channels !== sessionStore.state.value.cache?.channels || sessionStore.state.value.running != null ||
                        !incoming.sameLogin(this@MainActivity, cachedAccount) ||
                        cachedDestinations.none { section -> section.channels.any { it.id == channelId } }) return@LaunchedEffect
                    val old = inputStore.state.value.drafts[channelId] ?: InputState(text = saved)
                    val text = append(old.text)
                    inputStore.dispatch(StartupInputIntent.Shared(channelId,
                        old.copy(text = text, selection = androidx.compose.ui.text.TextRange(text.length))))
                    navigation.navigate("/channels/${channelId.encodeURLParameter()}")
                    finishShare()
                }
            }
            if ((restoring || showOfflinePicker) && incoming != null && incoming.target == null) {
                key(incoming) {
                    // ログインの復元中は Session がないので、表示言語の辞書を直接渡す。
                    CompositionLocalProvider(LocalAndroidTranslation provides { key, args -> this@MainActivity.appText(key, *args) }) {
                        IncomingShareSheet(language, incoming, cachedDestinations, dark,
                            busy = pendingDestination?.share === incoming,
                            error = null,
                            cancel = {
                                if (shared === incoming) {
                                    pendingDestination = null
                                    finishShare()
                                }
                            },
                            allowCancelWhileBusy = true,
                            state = shareList,
                            allowSelection = cachedAccount != null,
                            channelsOnly = showOfflinePicker,
                        ) { channelId ->
                            if (cachedAccount != null && shared === incoming && sessionStore.state.value.visible &&
                                pendingDestination?.share !== incoming) {
                                pendingDestination = PendingShareDestination(incoming, cachedAccount, channelId)
                            }
                        }
                    }
                }
            }
            SignInRoute(
                dark, language, restoring, savedHomeDisplay,
                selectedPage = startupPage,
                selectPage = { entries.dispatchFromCache(entry, inputStore, navigation,
                    StartupInputIntent.Action(inputTarget, AndroidUiAction.Navigate(it))) },
                channelId = startupChannelId,
                dispatch = { action ->
                    entries.dispatchFromCache(entry, inputStore, navigation, StartupInputIntent.Action(inputTarget, action))
                },
                draft = when (startupPage) {
                    TopPage.Channels -> (startupChannelId?.let(inputs::draft) ?: InputState())
                        .copy(canSend = !restoreOnReconnect && startupChannelId in startupChannels?.initialIndex?.channels.orEmpty())
                    TopPage.Bubble -> inputs.bubble
                    else -> InputState()
                },
                startupSends = inputs.pending.filterIsInstance<StartupAction.Send>(),
                searchText = inputs.search,
                searchType = inputs.searchType,
                cachedLinkPreviews = cachedLinkPreviews,
                restoreLinkPreview = restoreLinkPreview,
                error = restoreError,
                homeScroll = homeScroll,
                startupChannels = startupChannels,
                visit = navigation.visitId,
                onFrame = { startupFrame = it },
                initialFrame = startupFrame,
                startupPostId = entry.post?.takeIf { it.first == startupAccount }?.second,
                openStartupPost = { id ->
                    val latest = sessionStore.state.value
                    if (startupAccount != null && latest.running == null && latest.visible &&
                        latest.cache != null && latest.cache.channels === startupChannels && sessions.acceptsStartupCache(latest.cache.attempt) &&
                        navigation.visitId == inputTarget.visit && entries.state.value.revision == entry.revision) {
                        if (id != null) inputStore.dispatch(StartupInputIntent.NewDestination(checkingNotification = false))
                        entries.dispatch(ActivityEntryIntent.Post(entry.request, startupAccount, id))
                    }
                },
                channelListFilterState = channelListFilterState, collapsedThreadSections = collapsedThreadSections, threadId = navigation.thread,
                focusedMessage = focusMessageId(navigation.current.path),
                linkedThreadId = zoo.linkedThread(navigation.current.path),
                restoredImages = restoredImages,
                retry = retryLogin,
                detailActions = detailActions,
                restoreDiagnostics = restoreDiagnostics,
                connect = { connection, stage ->
                    if (sessions.active.value != null || sessions.generation != loginGeneration) throw CancellationException()
                    sessionStore.login {
                        sessions.login(loginGeneration, connection, stage) { http ->
                            val browser = AndroidReauth(this@MainActivity, http, connection, ::launchAuthTab) {
                                sessions.generation == loginGeneration && sessions.active.value == null &&
                                    sessionStore.state.value.phase == StartupPhase.SigningIn
                            }
                            screen.reauth = browser
                            try { browser.signIn(stage) } finally {
                                browser.close()
                                if (screen.reauth === browser) screen.reauth = null
                            }
                        }
                    }
                },
            )
        } else CompositionLocalProvider(
            LocalActivityActions provides screen,
            LocalUnreadNotificationCount provides { notificationBadgeCount(current.session) },
            LocalAndroidTranslation provides { key, args -> current.session.t(key, *args) },
        ) {
            val platform = current.platform
            LaunchedEffect(platform.env, systemDark) {
                platform.systemDark(systemDark)
                current.session.update(platform.env)
            }
            val handoff = inputStore.forAccount(ShareAccount(current.session.config.apiBaseUrl, current.session.config.userId))
            // ConnectedScreens removes completed operations from this single queue. Recomposition
            // and the separate input acknowledgement must not recreate it.
            val startupActions = remember(current, inputStore) { handoff?.pending?.toMutableStateList() }
            ConnectedScreens(current.session, platform, current.phone.controller,
                contentLink = content?.link,
                consumeContentLink = { content?.let { entries.dispatch(ActivityEntryIntent.Consumed(it)) } },
                zap = zap,
                channelListFilterState = channelListFilterState, collapsedThreadSections = collapsedThreadSections,
                registry = current.registry,
                settingsVersion = notificationSettingsVersion,
                savedHomeDisplay = savedHomeDisplay,
                restoredHomeImages = restoredImages,
                cachedLinkPreviews = cachedLinkPreviews,
                startupActions = startupActions,
                startupEntry = entry,
                startupFrame = startupFrame,
                startupChannelDrafts = handoff?.drafts.orEmpty(),
                startupRecoveredSends = handoff?.recovered.orEmpty(),
                startupBubbleDraft = handoff?.bubble?.text.orEmpty(),
                shareStartupBubbleDraft = startupPage == TopPage.Bubble && handoff?.bubbleEdit == navigation.revision,
                startupSearchInput = handoff?.search?.takeIf { startupPage == TopPage.Search && it.isNotEmpty() },
                consumeStartupInputs = {
                    startupFrame = null
                    inputStore.dispatch(StartupInputIntent.Consumed)
                },
                homeScroll = homeScroll,
                incoming = incoming,
                shareList = shareList,
                shareReceivedWithoutSession = !sameShareLogin,
                cachedShareDestinations = cachedDestinations,
                pendingDestination = pendingDestination?.takeIf { it.share === incoming },
                consumeDestination = {
                    if (pendingDestination?.share === incoming) pendingDestination = null
                },
                finishShare = {
                    if (shared === incoming) {
                        pendingDestination = null
                        finishShare()
                    }
                },
                enableNotifications = ::enableNotifications,
                background = { moveTaskToBack(true) },
                callPresentation = entry.callPresentation,
                navigation = navigation,
                openIncomingSettings = if (android.os.Build.VERSION.SDK_INT >= 34) ::openIncomingSettings else null,
                callVideoView = { current.phone.videoView },
                openPictureInPicture = if (packageManager.hasSystemFeature(
                    android.content.pm.PackageManager.FEATURE_PICTURE_IN_PICTURE,
                )) { id -> PhonePictureInPictureActivity.open(this, current.phone, id) } else null,
            )
            unbackedKeysPrompt?.let { prompt ->
                val args = "count" to prompt.count.toString()
                val detail = when {
                    prompt.count == REVOCATION_PENDING_PROMPT -> current.session.t("e2ee.logout.revocationDescription")
                    prompt.count < 0 -> current.session.t("e2ee.logout.unknownDescription")
                    prompt.count == 1 -> current.session.t("e2ee.logout.unbackedDescription_one", args)
                    else -> current.session.t("e2ee.logout.unbackedDescription_other", args)
                }
                ZooDialog(
                    AndroidColors(current.platform.env.dark),
                    destructive = true,
                    onDismissRequest = { prompt.answer.complete(false) },
                    title = { Text(current.session.t(if (prompt.count == REVOCATION_PENDING_PROMPT) "e2ee.logout.revocationTitle" else "e2ee.logout.unbackedTitle")) },
                    text = { Text(detail) },
                    confirmButton = {
                        DialogAction(current.session.t("e2ee.logout.confirm"), UiIcon.SignIn) {
                            prompt.answer.complete(true)
                        }
                    },
                    dismissButton = {
                        DialogAction(current.session.t("common.cancel"), UiIcon.Close) {
                            prompt.answer.complete(false)
                        }
                    },
                )
            }
        }
        }
    }

}

private const val ComposerFormatToolbarPreference = "composer-format-toolbar-open"
