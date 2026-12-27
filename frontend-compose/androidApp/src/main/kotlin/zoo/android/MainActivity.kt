package zoo.android

import android.content.Intent
import android.net.Uri
import android.net.Network
import android.os.Bundle
import androidx.activity.enableEdgeToEdge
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
import zoo.*
import zoo.android.phone.PhonePermissionRequest
import zoo.android.phone.PhonePictureInPictureActivity
import zoo.android.ui.AndroidColors
import zoo.android.ui.AndroidUiAction
import zoo.android.ui.InputState
import zoo.android.ui.InputTool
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

    // Only Activity restoration can replay a consumed link. A new Intent always starts fresh.
    fun receive(intent: Intent, savedState: Bundle? = null): Boolean {
        if (savedState != null) shareConsumed = savedState.getBoolean("shareConsumed")
        consumedViewUrl = savedState?.getString("consumedViewUrl")
        if (intent.action == Intent.ACTION_SEND || intent.action == Intent.ACTION_SEND_MULTIPLE) {
            if (savedState == null) shareConsumed = false
            return !shareConsumed
        }
        return intent.action != Intent.ACTION_VIEW || consumedViewUrl == null || consumedViewUrl != intent.dataString
    }

    fun save(outState: Bundle) {
        outState.putBoolean("shareConsumed", shareConsumed)
        outState.putString("consumedViewUrl", consumedViewUrl)
    }

    fun consumeShare() { shareConsumed = true }

    fun consume(intent: Intent) {
        consumedViewUrl = intent.dataString
    }

    fun openGuide(intent: Intent, guide: Uri, open: (Uri) -> Boolean): Boolean {
        if (!open(guide)) return false
        consume(intent)
        return true
    }
}

class MainActivity : ConversationHostActivity() {
    private val networkLifecycle = NetworkLifecycleObserver()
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
    private var launchIntent by mutableStateOf<Intent?>(null)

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
        if (viewIntents.receive(intent, savedInstanceState)) receiveLaunchIntent(intent)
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
            if (shared == null) android.widget.Toast.makeText(this, appText("android.share.openFailed"), android.widget.Toast.LENGTH_SHORT).show()
        } else {
            if (shared?.waitingForDirect == true && (intent.action == Intent.ACTION_VIEW ||
                    intent.action == AndroidPushRegistration.OPEN_ACTION || intent.action == "zoo.notification.OPEN")) {
                shared?.cancelDirect()
                finishShare()
            }
            launchIntent = intent
        }
    }

    // 認証が終わるまで保留し、別サーバーのリンクは一度だけ外部ブラウザーに渡す。
    internal fun takeContentLink(server: String?, savedPost: ContentAppLink.Post? = null): ContentAppLink? {
        if (server == null) return null
        val pending = launchIntent ?: return savedPost
        if (pending.action != Intent.ACTION_VIEW) return savedPost
        launchIntent = null
        val url = pending.dataString ?: return savedPost
        if (url.length > 4096) return savedPost
        viewIntents.consume(pending)
        return parseContentAppLink(url, server) ?: savedPost
    }

    override fun onSaveInstanceState(outState: Bundle) {
        super.onSaveInstanceState(outState)
        viewIntents.save(outState)
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        viewIntents.receive(intent)
        setIntent(intent)
        // 初回ログインと再認証で同じ App Link を使い、待機中の state と合うものだけを受け取る。
        if (intent.action == ReauthCallbackActivity.ACTION_REAUTH_CALLBACK) {
            intent.dataString?.let { screen.reauth?.deliver(it) }
        } else receiveLaunchIntent(intent)
    }

    @Composable
    private fun AndroidApp(initialRestore: Deferred<Pair<RestoreProgress, Deferred<RunningSession?>>>) {
        var active by remember { mutableStateOf<RunningSession?>(null) }
        // 通常起動時だけ保存したタブを使う。
        val preferences = remember { getSharedPreferences("preferences", MODE_PRIVATE) }
        val navigation = rememberSaveable(saver = NavigationHistory.Saver) {
            NavigationHistory(preferences.navigationTabs().initial().path())
        }
        SideEffect { screen.navigation = navigation }
        BackHandler(active == null && navigation.canGoBack) { navigation.back() }
        val systemDark = isSystemInDarkTheme()
        val prefs = remember { getSharedPreferences("preferences", MODE_PRIVATE) }
        val dark = androidDark(androidTheme(prefs), systemDark)
        val language = androidLanguage(prefs, deviceLanguageTags(this))
        val sessions = (application as ZooApplication).sessions
        val scope = rememberCoroutineScope()
        var restoring by remember { mutableStateOf(true) }
        var restoreAttempt by remember { mutableIntStateOf(0) }
        var restoreOnReconnect by remember { mutableStateOf(false) }
        var failedRestoreNetwork by remember { mutableStateOf<Network?>(null) }
        var usedRestoreRetry by remember { mutableStateOf(false) }
        var canRestore by remember { mutableStateOf(false) }
        var restoreError by remember { mutableStateOf("") }
        var restoreDiagnostics by remember { mutableStateOf("") }
        var savedHomeDisplay by remember { mutableStateOf<SavedHomeDisplay?>(null) }
        var startupChannels by remember { mutableStateOf<StartupChannels?>(null) }
        val startupAccount by remember { derivedStateOf { startupChannels?.folders?.account } }
        var startupConversation by remember { mutableStateOf<StartupConversationLoad?>(null) }
        val translate = LocalAndroidTranslation.current
        fun prepareStartupConversation(channels: StartupChannels) {
            val channel = navigation.channelId ?: return
            startupConversation?.cancel()
            val path = navigation.current.path
            startupConversation = StartupConversationLoad(navigation.visitId, channels, language, scope,
                channel, navigation.thread, focusMessageId(path), linkedThread(path)) { translate(it, emptyArray()) }
        }
        val startupWindow = startupConversation?.forVisit(navigation.visitId, startupChannels, language)
        SideEffect {
            if (startupConversation?.forVisit(navigation.visitId, startupChannels, language) == null || active != null) {
                startupConversation?.cancel()
                startupConversation = null
            }
        }
        var startupPost by remember { mutableStateOf<Pair<ShareAccount, String>?>(null) }
        LaunchedEffect(startupAccount) {
            if (startupAccount != null && startupPost?.first != startupAccount) startupPost = null
        }
        val startupActions = remember(startupAccount) { mutableStateListOf<StartupAction>() }
        val cachedLinkPreviews = remember(startupAccount) { mutableStateMapOf<String, PreviewData?>() }
        val restoreLinkPreview = remember(startupAccount) {
            val account = startupAccount
            val load: suspend (String) -> Unit = { url ->
                if (account != null && !cachedLinkPreviews.containsKey(url)) {
                    val preview = withContext(Dispatchers.IO) { readSavedLinkPreview(this@MainActivity, account, url) }
                    cachedLinkPreviews[url] = preview
                }
            }
            load
        }
        val startupChannelDrafts = remember(startupAccount) { mutableStateMapOf<String, InputState>() }
        // 起動画面で扱った、入力欄に戻した送信。接続後の画面へ引き継ぐ。
        val startupRecoveredSends = remember(startupAccount) {
            StartupRecoveredSends { channelId -> startupAccount?.let { readSavedRecoveredSend(this@MainActivity, it, channelId) } }
        }
        var startupBubbleDraft by remember(startupAccount) { mutableStateOf(InputState()) }
        var bubbleEditRevision by remember(startupAccount) { mutableStateOf<Long?>(null) }
        fun notifyUnsentStartupMessages() {
            if (startupActions.any { it is StartupAction.Send }) {
                android.widget.Toast.makeText(this@MainActivity, appText("android.message.pendingNotSent"),
                    android.widget.Toast.LENGTH_LONG).show()
            }
        }
        val notifyCurrentUnsentMessages by rememberUpdatedState(::notifyUnsentStartupMessages)
        var startupSearchText by remember(startupAccount) { mutableStateOf("") }
        var startupSearchType by remember(startupAccount) { mutableStateOf(GlobalSearchType.All) }
        val startupSearchRoute by rememberUpdatedState(
            if (startupSearchText.isNotBlank() || startupSearchType != GlobalSearchType.All)
                globalSearchPath(startupSearchText.trim(), startupSearchType)
            else null,
        )
        val startupPage = topPage(navigation.current.path)
        val startupChannelId = navigation.current.path.substringBefore('?').takeIf { it.startsWith("/channels/") }
            ?.substringAfter("/channels/")?.decodeURLPart()?.takeIf(String::isNotBlank)
        // 復元中の入力欄は、同じアカウントで保存した下書きから始める（接続後の会話と同じ本文）。
        fun savedStartupDraft(channelId: String): String =
            startupAccount?.let { readSavedDraft(this@MainActivity, it, channelId) }.orEmpty()
        fun startupDraft(channelId: String): InputState =
            startupChannelDrafts[channelId] ?: InputState(text = savedStartupDraft(channelId))
        fun updateStartupDraft(channelId: String? = startupChannelId, update: (InputState) -> InputState) {
            if (channelId != null) {
                val previous = startupDraft(channelId)
                val draft = update(previous)
                startupRecoveredSends.edited(channelId, previous.text, draft.text)
                // 保存した下書きを空にした・送ったときは、空の編集として残す（接続後に保存値を消す）。
                if (draft.text.isEmpty() && savedStartupDraft(channelId).isEmpty()) startupChannelDrafts.remove(channelId)
                else startupChannelDrafts[channelId] = draft
            } else if (startupPage == TopPage.Bubble) startupBubbleDraft = update(startupBubbleDraft)
        }
        var restoredImages by remember { mutableStateOf<DecodedImageCache?>(null) }
        val homeScroll = rememberSaveable(saver = HomeScrollState.Saver) { HomeScrollState() }
        var pendingDestination by remember { mutableStateOf<PendingShareDestination?>(null) }
        val incoming = shared
        val current = active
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
            val sections by produceState(emptyList<ChannelSection>(), shareListSource, cachedAccount, language) {
                value = withContext(Dispatchers.IO) { cachedShareDestinations(cachedAccount, language, shareListSource) }
            }
            sections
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
        var callPresentation by remember(current) { mutableIntStateOf(0) }
        var contentLink by remember(current) { mutableStateOf<ContentAppLink?>(null) }
        val zap = remember(current) { ZapPresentation() }
        LaunchedEffect(current) {
            if (current != null && android.os.Build.VERSION.SDK_INT >= 33 &&
                !current.notifications.allowed() &&
                !getSharedPreferences("notification-permission", MODE_PRIVATE).getBoolean("requested", false)) {
                enableNotifications()
            }
        }
        LaunchedEffect(current, launchIntent) {
            if (current != null) {
                val account = ShareAccount(current.session.config.apiBaseUrl, current.session.config.userId)
                val savedPost = startupPost?.takeIf { it.first == account }?.second
                startupPost = null
                val restorePost = savedPost?.let {
                    ContentAppLink.Post(it, endpoint(account.server, "/home/posts/${it.encodeURLParameter()}"))
                }
                var handled = false
                launchIntent?.let { intent ->
                    if (intent.action == Intent.ACTION_VIEW) {
                        val workspace = Uri.parse(current.session.config.apiBaseUrl)
                        val launch = intent.data?.let { ZapLaunchLink.parse(it, workspace) }
                        if (launch != null) {
                            viewIntents.consume(intent)
                            contentLink = null
                            handled = true
                            zap.open(launch)
                            return@let
                        }
                        val guide = intent.data?.let {
                            ZapLaunchLink.webGuide(it, works.zli.zoo.BuildConfig.REAUTH_HOST)
                        }
                        if (guide != null) {
                            if (viewIntents.openGuide(intent, guide, ::openExternalBrowser)) {
                                contentLink = null
                                handled = true
                            } else {
                                current.session.toast = current.session.t("android.login.reauth.browserUnavailable")
                            }
                            return@let
                        }
                        return@let
                    }
                    val navigateFromIntent: (String) -> Unit = {
                        contentLink = null
                        handled = true
                        navigation.openNotification(it)
                    }
                    if (!current.phone.open(intent, navigateFromIntent) {
                            contentLink = null
                            handled = true
                            callPresentation++
                        } && !current.push.open(intent, current.notifications::dismissTag, navigateFromIntent)
                    ) {
                        current.notifications.open(intent, navigateFromIntent)
                    }
                }
                if (!handled) takeContentLink(account.server, restorePost)?.let { contentLink = it }
                launchIntent = null
            }
        }
        DisposableEffect(sessions) {
            sessions.attach(screen, calls = true)
            val unbind = networkLifecycle.bind(networkLifecycle.reconnectRevision) { visible, returning, resumed ->
                navigation.visible = visible
                sessions.update(screen, visible, returning, resumed)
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

        LaunchedEffect(current) {
            if (current == null) return@LaunchedEffect
            val end = current.ended.await()
            screen.reauth?.close()
            screen.reauth = null
            screen.passkey = null
            savedHomeDisplay = null
            startupChannels = null
            restoredImages = null
            navigation.reset(topPage(navigation.current.path).path())
            homeScroll.clear()
            active = null
            canRestore = false
            restoreError = if (end.expired) this@MainActivity.appText("android.login.sessionExpired")
                else end.failure?.display(this@MainActivity.loginText()).orEmpty()
        }

        fun connected(running: RunningSession) {
            if (running.ended.isCompleted) return
            val account = ShareAccount(running.session.config.apiBaseUrl, running.session.config.userId)
            navigation.bindAccount(account)
            if (startupAccount != account) {
                savedHomeDisplay = null
                restoredImages = null
            }
            val connection = running.connection
            val currentLogin = { !running.ended.isCompleted && sessions.active.value === running && !isDestroyed && !isFinishing }
            screen.reauth?.close()
            screen.reauth = AndroidReauth(this, running.http, connection, ::launchAuthTab, currentLogin)
            screen.passkey = runCatching { io.ktor.http.Url(connection.issuer) }.getOrNull()
                ?.takeIf { it.protocol == io.ktor.http.URLProtocol.HTTPS && it.host.isNotBlank() }
                ?.let { zoo.crypto.UnlockMethod.Passkey(AndroidPasskeys(this, currentLogin), it.host) }
            active = running
        }

        // A different window can sign in while this one is showing a login form or an offline cache.
        val sharedSession by sessions.active.collectAsState()
        val loginGeneration = sessions.generation
        LaunchedEffect(sharedSession, current, restoring) {
            if (sharedSession != null && current == null && !restoring) {
                restoring = true
                restoreAttempt++ // Join the published session through the usual account/cache checks.
            }
        }

        LaunchedEffect(restoreAttempt) {
            restoring = true
            restoreOnReconnect = false
            restoreError = ""
            restoreDiagnostics = ""
            var stages: List<LoginStage> = listOf(LoginStage.SavedSession)
            val connectivity = getSystemService(android.net.ConnectivityManager::class.java)
            try {
                val (attempt, result) = if (restoreAttempt == 0) initialRestore.await() else sessions.restore()
                stages = attempt.stages
                val channels = attempt.channels.await()
                val account = channels?.folders?.account
                account?.let(navigation::bindAccount)
                if (startupAccount != account) {
                    restoredImages = sessions.imagesFor(account)
                    savedHomeDisplay = null
                    if (startupAccount != null) navigation.reset(topPage(navigation.current.path).path())
                }
                val pending = launchIntent
                if (channels != null && pending?.action == Intent.ACTION_VIEW && sessions.acceptsStartupCache(attempt)) {
                    val target = pending.dataString?.let { cachedChannelLink(it, channels.folders.account, channels.saved) }
                    if (target != null) {
                        navigation.thread = target.threadId
                        navigation.navigate(channelLinkDestination(target, target.threadId,
                            kotlin.time.Clock.System.now().toEpochMilliseconds()))
                        prepareStartupConversation(channels)
                        viewIntents.consume(pending)
                        launchIntent = null
                    }
                }
                startupChannels = channels
                val cachedHome = account?.let {
                    withContext(Dispatchers.IO) { readSavedHomeDisplay(this@MainActivity, it) }
                }
                if (result.isCancelled && !sessions.canRestore) result.await()
                savedHomeDisplay = cachedHome.takeIf { sessions.acceptsStartupCache(attempt) }
                val running = result.await()
                if (running != null) {
                    if (topPage(navigation.current.path) == TopPage.Search) startupSearchRoute?.let(navigation::replace)
                    connected(running)
                } else if (attempt.offline) {
                    failedRestoreNetwork = null
                    restoreOnReconnect = true
                }
            } catch (failure: CancellationException) {
                throw failure
            } catch (failure: Exception) {
                val text = this@MainActivity.loginText()
                restoreError = if (failure is LoginFailure) failure.display(text)
                else loginNetworkText(failure, captivePortal = false, text)
                    ?: text.t("android.login.autoLoginFailed")
                restoreDiagnostics = loginDiagnosticLog(stages, failure)
                failedRestoreNetwork = connectivity.activeInternetNetwork()
                val networkIssue = loginNetworkIssue(failure)
                restoreOnReconnect = failedRestoreNetwork == null ||
                    (networkIssue != null && networkIssue != LoginNetworkIssue.Certificate)
            } finally {
                canRestore = sessions.canRestore
                if (!canRestore) {
                    notifyCurrentUnsentMessages()
                    savedHomeDisplay = null
                    startupChannels = null
                    restoredImages = null
                    navigation.reset(topPage(navigation.current.path).path())
                    homeScroll.clear()
                }
                if (active == null && (!canRestore || !restoreOnReconnect || shared?.offlineText != true ||
                    pendingDestination?.channelId == null)) pendingDestination = null
                restoring = false
            }
        }
        if (restoreOnReconnect && !restoring && canRestore) {
            DisposableEffect(Unit) {
                val connectivity = getSystemService(android.net.ConnectivityManager::class.java)
                var retryJob: Job? = null
                fun resumeRestore(allowSameNetwork: Boolean = false) {
                    if (!restoreOnReconnect || restoring ||
                        !lifecycle.currentState.isAtLeast(Lifecycle.State.STARTED)
                    ) return
                    val network = connectivity.activeInternetNetwork()
                    if (network == null) {
                        failedRestoreNetwork = null
                        return
                    }
                    if (!allowSameNetwork && network == failedRestoreNetwork) return
                    if (network != failedRestoreNetwork) usedRestoreRetry = false
                    restoreOnReconnect = false
                    restoring = true
                    restoreAttempt++
                }
                val unbind = networkLifecycle.bind(networkLifecycle.reconnectRevision) { visible, returning, _ ->
                    retryJob?.cancel()
                    if (visible) {
                        resumeRestore(returning)
                        if (restoreOnReconnect && failedRestoreNetwork != null && !usedRestoreRetry) {
                            retryJob = scope.launch {
                                // A newly available route may need time before DNS works.
                                delay(2_000)
                                usedRestoreRetry = true
                                resumeRestore(allowSameNetwork = true)
                            }
                        }
                    }
                }
                val stopRetry = sessions.watchRetry { unblockedNetwork ->
                    runOnUiThread {
                        resumeRestore(allowSameNetwork = unblockedNetwork != null &&
                            unblockedNetwork == connectivity.activeInternetNetwork())
                    }
                }
                onDispose {
                    retryJob?.cancel()
                    unbind()
                    stopRetry()
                }
            }
        }
        val startupTabs = remember(current) { preferences.navigationTabs() }
        val railPreference = rememberSaveable { mutableStateOf<Boolean?>(null) }
        CompositionLocalProvider(
            LocalNavigationTabs provides (current?.platform?.tabs ?: startupTabs),
            LocalNavigationRailPreference provides railPreference,
            LocalEmbedPolicy provides rememberEmbedPolicy(current?.session?.previews?.embedPolicy, startupAccount?.server),
        ) {
        if (current == null) {
            if (showOfflinePicker && incoming != null && cachedAccount != null && cachedDestinations.isNotEmpty()) {
                val selected = pendingDestination?.takeIf { it.share === incoming }
                LaunchedEffect(selected, cachedDestinations) {
                    val channelId = selected?.channelId ?: return@LaunchedEffect
                    val channels = startupChannels ?: return@LaunchedEffect
                    val channel = channels.saved.channels.firstOrNull { it.text("id") == channelId } ?: return@LaunchedEffect
                    val append = withContext(Dispatchers.IO) { channels.cache.prepareOfflineShare(channel, incoming) }
                    if (pendingDestination !== selected) return@LaunchedEffect
                    pendingDestination = null
                    if (shared !== incoming || selected.account != cachedAccount || channels !== startupChannels ||
                        !incoming.sameLogin(this@MainActivity, cachedAccount) ||
                        cachedDestinations.none { section -> section.channels.any { it.id == channelId } }) return@LaunchedEffect
                    updateStartupDraft(channelId) { old ->
                        val text = append(old.text)
                        old.copy(text = text, selection = androidx.compose.ui.text.TextRange(text.length))
                    }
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
                            if (cachedAccount != null && shared === incoming && pendingDestination?.share !== incoming) {
                                pendingDestination = PendingShareDestination(incoming, cachedAccount, channelId)
                            }
                        }
                    }
                }
            }
            SignInRoute(
                dark, language, restoring, savedHomeDisplay,
                selectedPage = startupPage,
                selectPage = { navigation.navigate(it.path()) },
                channelId = startupChannelId,
                dispatch = { action ->
                    when (action) {
                        is AndroidUiAction.Navigate -> navigation.navigate(action.page.path())
                        is AndroidUiAction.OpenChannel -> {
                            val visit = navigation.visitId
                            navigation.navigate("/channels/${action.id.encodeURLParameter()}")
                            if (visit != navigation.visitId) startupChannels?.let(::prepareStartupConversation)
                        }
                        is AndroidUiAction.OpenChannelThread -> {
                            val visit = navigation.visitId
                            navigation.openChannelThread(action.channelId, action.threadId)
                            if (visit != navigation.visitId) startupChannels?.let(::prepareStartupConversation)
                        }
                        AndroidUiAction.Back -> navigation.back()
                        is AndroidUiAction.TextChanged -> {
                            updateStartupDraft { it.copy(text = action.text) }
                            if (startupPage == TopPage.Bubble) bubbleEditRevision = navigation.revision
                        }
                        is AndroidUiAction.SearchMessages -> startupSearchText = action.text
                        is AndroidUiAction.SelectSearchType -> startupSearchType = action.type
                        AndroidUiAction.SubmitSearch -> Unit
                        is AndroidUiAction.SelectInput -> updateStartupDraft { it.copy(selection = action.range) }
                        AndroidUiAction.UseInputTool(InputTool.Send) -> {
                            if (startupPage == TopPage.Bubble) startupBubbleDraft = InputState()
                            else if (startupAccount != null && startupChannelId != null && !restoreOnReconnect) {
                                val text = startupDraft(startupChannelId).text
                                captureStartupAction(action, navigation.revision, startupChannelId, text, startupRecoveredSends)?.let {
                                    startupActions.add(it)
                                    updateStartupDraft { InputState() }
                                }
                            }
                        }
                        AndroidUiAction.LoadOlderPosts, AndroidUiAction.LoadOlderMessages,
                        is AndroidUiAction.ProfileViewport, is AndroidUiAction.ViewedNotification -> Unit
                        else -> {
                            val queued = startupAccount?.let {
                                captureStartupAction(action, navigation.revision, startupChannelId, "")
                            }
                            if (queued != null) {
                                startupActions.add(queued)
                            } else {
                                android.widget.Toast.makeText(this@MainActivity,
                                    appText(if (restoring) "android.message.retryAfterConnect" else "android.message.retryAfterReconnect"),
                                    android.widget.Toast.LENGTH_SHORT).show()
                            }
                        }
                    }
                },
                draft = when (startupPage) {
                    TopPage.Channels -> (startupChannelId?.let(::startupDraft) ?: InputState())
                        .copy(canSend = !restoreOnReconnect)
                    TopPage.Bubble -> startupBubbleDraft
                    else -> InputState()
                },
                startupSends = startupActions.filterIsInstance<StartupAction.Send>(),
                searchText = startupSearchText,
                searchType = startupSearchType,
                cachedLinkPreviews = cachedLinkPreviews,
                restoreLinkPreview = restoreLinkPreview,
                error = restoreError,
                homeScroll = homeScroll,
                startupChannels = startupChannels,
                startupWindow = startupWindow,
                startupPostId = startupPost?.takeIf { it.first == startupAccount }?.second,
                openStartupPost = { id -> startupPost = startupAccount?.let { account -> id?.let { account to it } } },
                channelListFilterState = channelListFilterState, collapsedThreadSections = collapsedThreadSections, threadId = navigation.thread,
                focusedMessage = focusMessageId(navigation.current.path),
                linkedThreadId = zoo.linkedThread(navigation.current.path),
                restoredImages = restoredImages,
                retry = if (canRestore && !restoring) ({
                    if (!restoring) {
                        usedRestoreRetry = false
                        restoring = true
                        restoreAttempt++
                    }
                }) else null,
                restoreDiagnostics = restoreDiagnostics,
                connect = { connection, stage ->
                    if (restoring || active != null || sharedSession != null) throw CancellationException()
                    restoreOnReconnect = false
                    restoreDiagnostics = ""
                    notifyUnsentStartupMessages()
                    savedHomeDisplay = null
                    startupChannels = null
                    restoredImages = null
                    navigation.reset(topPage(navigation.current.path).path())
                    homeScroll.clear()
                    pendingDestination = null
                    canRestore = false
                    connected(sessions.login(loginGeneration, connection, stage) { http ->
                        val browser = AndroidReauth(this@MainActivity, http, connection, ::launchAuthTab) {
                            sessions.generation == loginGeneration && sessions.active.value == null
                        }
                        screen.reauth = browser
                        try { browser.signIn(stage) } finally { if (screen.reauth === browser) screen.reauth = null }
                    })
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
            ConnectedScreens(current.session, platform, current.phone.controller,
                contentLink = contentLink,
                consumeContentLink = { contentLink = null },
                zap = zap,
                channelListFilterState = channelListFilterState, collapsedThreadSections = collapsedThreadSections,
                registry = current.registry,
                settingsVersion = notificationSettingsVersion,
                savedHomeDisplay = savedHomeDisplay,
                restoredHomeImages = restoredImages,
                cachedLinkPreviews = cachedLinkPreviews,
                startupActions = startupActions.takeIf {
                    startupAccount == ShareAccount(current.session.config.apiBaseUrl, current.session.config.userId)
                },
                startupChannelDrafts = startupChannelDrafts.toMap(),
                startupRecoveredSends = startupRecoveredSends.values.toMap(),
                startupBubbleDraft = startupBubbleDraft.text,
                shareStartupBubbleDraft = startupPage == TopPage.Bubble && bubbleEditRevision == navigation.revision,
                startupSearchInput = startupSearchText.takeIf { startupPage == TopPage.Search && it.isNotEmpty() },
                consumeStartupInputs = {
                    startupChannelDrafts.clear()
                    startupRecoveredSends.values.clear()
                    startupBubbleDraft = InputState()
                    startupSearchText = ""
                    startupSearchType = GlobalSearchType.All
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
                callPresentation = callPresentation,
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
