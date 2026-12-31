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
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.toArgb
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.*
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.lifecycleScope
import io.ktor.http.*
import kotlinx.coroutines.*
import zoo.*
import zoo.android.phone.PhonePermissionRequest
import zoo.android.phone.PhonePictureInPictureActivity
import zoo.android.ui.AndroidColors
import zoo.android.ui.AndroidUiAction
import zoo.android.ui.TopPage
import zoo.android.ui.ChannelListFilter
import zoo.android.ui.LocalAndroidTranslation
import zoo.android.ui.LocalEmbedPolicy
import zoo.android.ui.rememberEmbedPolicy
import zoo.android.ui.LocalNavigationTabs
import zoo.android.ui.LocalNavigationRailPreference
import zoo.android.ui.LocalReducedMotion
import zoo.android.ui.windowReducedMotion
import zoo.android.ui.contentArrival
import zoo.android.ui.LocalUnreadNotificationCount
import zoo.android.ui.ComposerFormatToolbarState
import zoo.android.ui.LocalComposerFormatToolbar
import zoo.android.update.UpdatePreferences
import zoo.android.update.UpdateScheduler

/** 元日ならその年。復帰時と、次のローカル0時を越えたときに更新する。 */
@Composable
private fun rememberOmikujiYear(): Int? {
    val owner = LocalLifecycleOwner.current
    var year by remember { mutableStateOf(zoo.Omikuji.currentNewYear()) }
    var schedule by remember { mutableIntStateOf(0) }
    DisposableEffect(owner) {
        val observer = LifecycleEventObserver { _, event ->
            if (event == Lifecycle.Event.ON_RESUME) {
                year = zoo.Omikuji.currentNewYear()
                schedule += 1
            }
        }
        owner.lifecycle.addObserver(observer)
        onDispose { owner.lifecycle.removeObserver(observer) }
    }
    LaunchedEffect(schedule) {
        while (isActive) {
            val now = java.time.ZonedDateTime.now()
            val next = now.toLocalDate().plusDays(1).atStartOfDay(now.zone).plusSeconds(1)
            delay(java.time.Duration.between(now, next).toMillis().coerceAtLeast(1_000))
            year = zoo.Omikuji.currentNewYear()
        }
    }
    return year
}

/** 鍵バックアップに送れていない鍵があるときの、ログアウトの確認（#359）。 */
private class UnbackedKeysPrompt(val count: Int, val answer: CompletableDeferred<Boolean>)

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
    private var windowSession: kotlinx.coroutines.flow.StateFlow<WindowSession<RunningSession>>? = null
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
        val shares = remember {
            ShareEntry(
                this, { shared }, ::finishShare,
                readSavedDraft = { account, id -> readSavedDraft(this, account, id) },
                cachedShareDestinations = { account, locale, saved -> cachedShareDestinations(account, locale, saved) },
            )
        }
        val startupWindow = remember(sessions) {
            StartupWindow(
                this, sessions, navigation, homeScroll, entries, retainedInputs,
                readSavedDraft = { owner, channel ->
                    SavedStartupDraft(readSavedDraft(this, owner, channel), readSavedRecoveredSend(this, owner, channel))
                },
                readSavedPreview = { owner, url -> readSavedLinkPreview(this, owner, url) },
            )
        }
        val sessionStore = startupWindow.rememberSession(
            scope, networkLifecycle, initialRestore,
            onReset = {
                screen.reauth?.close()
                screen.reauth = null
                screen.passkey = null
                cancelFileRequests()
                shares.clear()
            },
            onWaiting = shares::waiting,
            onConnected = { bindAuthentication(sessions, it) },
        )
        DisposableEffect(sessionStore) {
            windowSession = sessionStore.state
            onDispose { windowSession = null }
        }
        val sessionState by sessionStore.state.collectAsState()
        val active by sessions.active.collectAsState()
        val current = sessionState.running
        val restoring = sessionState.phase == StartupPhase.Restoring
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
            entries.backFromStartup(navigation, startupAccount)
        }
        val zap = remember(current) { ZapPresentation() }
        val startupReader = remember(startupChannels, language) {
            startupChannels?.reader(language, AppTranslator(this@MainActivity))
        }
        var startupFrame by remember(startupChannels, language) { mutableStateOf<StartupFrame?>(null) }
        val entry = entries.bind(sessions, sessionStore, navigation, zap,
            works.zli.zoo.BuildConfig.REAUTH_HOST, ::openExternalBrowser, startupReader, displayedFrame = { startupFrame }) {
            startupFrame = it
        }
        val opening = entry.opening(sessionState)
        val startup = startupWindow.rememberInputs(scope, sessionStore, sessionState, entry)
        val inputStore = startup.store
        DisposableEffect(inputStore) {
            latestInputs = inputStore
            onDispose { latestInputs = null }
        }
        val startupPage = startup.target.page
        val channelListAccount = current?.session?.config?.let { ShareAccount(it.apiBaseUrl, it.userId) } ?: startupAccount
        val channelListFilterState = key(channelListAccount) {
            rememberSaveable { mutableStateOf(ChannelListFilter.All) }
        }
        val collapsedThreadSections = key(channelListAccount) {
            rememberSaveable { mutableStateOf(arrayListOf<String>()) }
        }
        val picker = shares.rememberPicker(
            current?.session, startupAccount, startupChannels, language, sessionState.visible, restoring,
            sessionState.failure.onReconnect, canRestore,
        )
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
        val reducedMotion = windowReducedMotion()
        CompositionLocalProvider(
            LocalReducedMotion provides reducedMotion,
            LocalNavigationTabs provides (current?.platform?.tabs ?: startupTabs),
            LocalNavigationRailPreference provides railPreference,
            LocalEmbedPolicy provides rememberEmbedPolicy(current?.session?.previews?.embedPolicy, startupAccount?.server),
        ) {
        // OS の起動画面・認証タブの復帰は OS に任せ、受け取った画面の描画だけをつなぐ。
        val startupDestination = startupPage.takeIf { current == null && opening == null }
        val arrival = Triple(entry.revision, sessionState.phase, (opening != null) to startupDestination)
        Box(Modifier.fillMaxSize().contentArrival(arrival, enabled = !reducedMotion)) {
        if (opening != null) {
            val owner = (current ?: active)?.session
            val preview = entry.preview?.forVisit(owner, navigation.visitId)?.takeIf { it.account == startupAccount }
            val selectedPost = entry.post?.takeIf { it.first == startupAccount && entry.request?.opening == null }
            OpeningContent(opening, windowDark, language, navigation,
                cancel = { entries.dispatch(ActivityEntryIntent.Cancel(entry.request, sessionStore.state.value.cache, navigation.visitId)) },
                cached = preview ?: startupFrame?.forVisit(owner, navigation.visitId)?.takeIf {
                    it.post(navigation.visitId, selectedPost?.second) != null
                },
                restoredImages = restoredImages,
                startupChannels = startupChannels,
                restoring = restoring,
                sessionActions = detailActions,
                cachedLinkPreviews = startup.cachedLinkPreviews,
                restoreLinkPreview = startup.restoreLinkPreview,
                selectPage = { page ->
                    if (entries.state.value.request === entry.request && entries.state.value.revision == entry.revision) {
                        entries.dispatch(ActivityEntryIntent.Resolve(entry.request))
                        navigation.navigate(page.path())
                    }
                })
        } else if (current == null) {
            shares.OfflinePicker(
                picker, startupChannels, navigation, language, dark, restoring, sessionState.visible,
                isVisible = { sessionStore.state.value.visible },
                isCurrent = { channels ->
                    val latest = sessionStore.state.value
                    latest.cache?.channels === channels && latest.running == null
                },
                draft = { inputStore.state.value.drafts[it] },
                onDraft = { id, draft -> inputStore.dispatch(StartupInputIntent.Shared(id, draft)) },
            )
            SignInRoute(
                dark, language, restoring, savedHomeDisplay,
                selectedPage = startupPage,
                selectPage = { startup.dispatch(AndroidUiAction.Navigate(it)) },
                channelId = startup.target.channel,
                dispatch = startup.dispatch,
                draft = startup.draft,
                startupSends = startup.inputs.pending.filterIsInstance<StartupAction.Send>(),
                searchText = startup.inputs.search,
                searchType = startup.inputs.searchType,
                cachedLinkPreviews = startup.cachedLinkPreviews,
                restoreLinkPreview = startup.restoreLinkPreview,
                error = restoreError,
                homeScroll = homeScroll,
                startupChannels = startupChannels,
                visit = navigation.visitId,
                onFrame = { startupFrame = it },
                initialFrame = entry.preview ?: startupFrame,
                startupPostId = entry.post?.takeIf { it.first == startupAccount }?.second,
                startupComposer = startup.inputs.composer(startup.target),
                openStartupPost = startup.openPost,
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
            LocalUnreadNotificationCount provides { notificationBadgeCount(current.session, startupFrame?.inbox(current.session, navigation.visitId)) },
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
                reducedMotion = reducedMotion,
                shortcut = ShareShortcut(::recordConversation),
                contentLink = content?.link,
                consumeContentLink = { content?.let { entries.dispatch(ActivityEntryIntent.Consumed(it)) } },
                zap = zap,
                channelListFilterState = channelListFilterState, collapsedThreadSections = collapsedThreadSections,
                registry = current.registry,
                settingsVersion = notificationSettingsVersion,
                savedHomeDisplay = savedHomeDisplay,
                restoredHomeImages = restoredImages,
                cachedLinkPreviews = startup.cachedLinkPreviews,
                startupActions = startupActions,
                startupEntry = entry,
                startupFrame = startupFrame,
                startupChannels = startupChannels,
                startupPostDraft = handoff?.postDraft,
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
                incoming = picker.incoming,
                shareList = picker.list,
                shareReceivedWithoutSession = !picker.sameLogin,
                cachedShareDestinations = picker.destinations,
                pendingDestination = shares.pending(picker.incoming),
                consumeDestination = { shares.consume(picker.incoming) },
                finishShare = { shares.finish(picker.incoming) },
                enableNotifications = ::enableNotifications,
                background = { moveTaskToBack(true) },
                callPresentation = entry.callPresentation,
                navigation = navigation,
                openIncomingSettings = if (android.os.Build.VERSION.SDK_INT >= 34) ::openIncomingSettings else null,
                callVideoView = { current.phone.videoView },
                openPictureInPicture = if (packageManager.hasSystemFeature(
                    android.content.pm.PackageManager.FEATURE_PICTURE_IN_PICTURE,
                )) { id -> PhonePictureInPictureActivity.open(this@MainActivity, current.phone, id) } else null,
                omikujiYear = rememberOmikujiYear(),
            )
            unbackedKeysPrompt?.let { prompt ->
                UnbackedKeysDialog(current.session, current.platform.env.dark, prompt.count) { prompt.answer.complete(it) }
            }
        }
        }
        }
    }

}

private const val ComposerFormatToolbarPreference = "composer-format-toolbar-open"
