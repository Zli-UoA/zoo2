package zoo.android

import android.content.Intent
import android.net.Uri
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.enableEdgeToEdge
import androidx.activity.compose.setContent
import androidx.activity.compose.BackHandler
import androidx.activity.result.contract.ActivityResultContracts
import androidx.browser.auth.AuthTabIntent
import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.material3.*
import androidx.compose.material3.Text
import androidx.compose.runtime.*
import androidx.lifecycle.Lifecycle
import io.ktor.client.*
import io.ktor.client.plugins.*
import io.ktor.client.request.*
import io.ktor.client.statement.*
import io.ktor.http.*
import kotlinx.coroutines.*
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.serialization.json.*
import zoo.*
import zoo.android.phone.AndroidPhoneHost
import zoo.android.phone.PhonePermissionRequest
import zoo.android.phone.PhonePictureInPictureActivity
import zoo.android.ui.ChannelSection
import zoo.android.ui.ShareDestinationListState
import zoo.android.ui.DialogAction
import zoo.android.ui.LocalAndroidTranslation
import zoo.android.ui.UiIcon
import zoo.android.update.UpdatePreferences
import zoo.android.update.UpdateScheduler

/** 鍵バックアップに送れていない鍵があるときの、ログアウトの確認（#359）。 */
private class UnbackedKeysPrompt(val count: Int, val answer: CompletableDeferred<Boolean>)

class MainActivity : ComponentActivity() {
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
    private var shared by mutableStateOf<IncomingShare?>(null)
    private var notificationIntent by mutableStateOf<Intent?>(null)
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

    private val recentPhotos by lazy { RecentPhotos(this) }
    private var photoPermissionResult: CompletableDeferred<Unit>? = null
    private val photoPermissions = registerForActivityResult(ActivityResultContracts.RequestMultiplePermissions()) {
        photoPermissionResult?.complete(Unit)
        photoPermissionResult = null
    }

    private suspend fun requestRecentPhotos() {
        if (photoPermissionResult != null || recentPhotos.permissions().isEmpty()) return
        val result = CompletableDeferred<Unit>()
        photoPermissionResult = result
        try {
            photoPermissions.launch(recentPhotos.permissions())
            result.await()
        } finally {
            if (photoPermissionResult === result) photoPermissionResult = null
        }
    }

    private var saveResult: CompletableDeferred<Uri?>? = null
    private val savePicker = registerForActivityResult(ActivityResultContracts.StartActivityForResult()) {
        saveResult?.complete(it.data?.data.takeIf { _ -> it.resultCode == RESULT_OK })
        saveResult = null
    }
    private suspend fun saveFile(bytes: ByteArray, name: String, type: String) {
        check(saveResult == null)
        val answer = CompletableDeferred<Uri?>()
        saveResult = answer
        val destination = try {
            savePicker.launch(Intent(Intent.ACTION_CREATE_DOCUMENT).addCategory(Intent.CATEGORY_OPENABLE)
                .setType(type.ifBlank { "application/octet-stream" }).putExtra(Intent.EXTRA_TITLE, name))
            answer.await()
        } finally { if (saveResult === answer) saveResult = null }
        if (destination != null) withContext(Dispatchers.IO) {
            checkNotNull(contentResolver.openOutputStream(destination, "wt")).use { it.write(bytes) }
        }
    }

    private var fileResult: CompletableDeferred<List<Uri>>? = null
    private val picker =
        registerForActivityResult(ActivityResultContracts.OpenMultipleDocuments()) {
            fileResult?.complete(it)
            fileResult = null
        }

    private val photoPicker =
        registerForActivityResult(ActivityResultContracts.PickMultipleVisualMedia(10)) {
            fileResult?.complete(it)
            fileResult = null
        }

    private suspend fun chooseFiles(photos: Boolean): List<Uri> {
        check(fileResult == null) { "ファイル選択中です" }
        val result = CompletableDeferred<List<Uri>>()
        fileResult = result
        return try {
            if (photos) photoPicker.launch(
                androidx.activity.result.PickVisualMediaRequest(ActivityResultContracts.PickVisualMedia.ImageOnly),
            ) else picker.launch(arrayOf("*/*"))
            result.await()
        } finally {
            if (fileResult === result) fileResult = null
        }
    }

    /** 今のログインの E2EE の再認証（#360）。App Links で戻ったリダイレクトを渡す。 */
    @Volatile
    private var reauth: AndroidReauth? = null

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
        receiveLaunchIntent(intent)
        // 前回のプロセスが PDF の表示中に終わったときの一時ファイル（復号した内容を含みうる）を消す。
        DocumentPreviewFiles.directory(cacheDir)
        val translator = AppTranslator(this)
        // ログイン前の画面や設定画面でも、表示言語の辞書で翻訳する。ログイン後は Session の翻訳に置き換える。
        setContent {
            CompositionLocalProvider(LocalAndroidTranslation provides { key, args -> translator.t(key, *args) }) { AndroidApp() }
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

    private fun finishShare() {
        shared = null
        if (intent.action == Intent.ACTION_SEND || intent.action == Intent.ACTION_SEND_MULTIPLE) {
            setIntent(Intent(Intent.ACTION_MAIN))
        }
    }

    private fun receiveLaunchIntent(intent: Intent) {
        if (intent.action == Intent.ACTION_SEND || intent.action == Intent.ACTION_SEND_MULTIPLE) {
            shared = incomingShare(intent)
            if (shared == null) android.widget.Toast.makeText(this, appText("android.share.openFailed"), android.widget.Toast.LENGTH_SHORT).show()
        } else notificationIntent = intent
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        // 初回ログインと再認証で同じ App Link を使い、待機中の state と合うものだけを受け取る。
        if (intent.action == ReauthCallbackActivity.ACTION_REAUTH_CALLBACK) {
            intent.dataString?.let { reauth?.deliver(it) }
        } else receiveLaunchIntent(intent)
    }

    @Composable
    private fun AndroidApp() {
        var active by remember { mutableStateOf<RunningSession?>(null) }
        val navigation = rememberSaveable(saver = NavigationHistory.Saver) { NavigationHistory() }
        BackHandler(active == null && navigation.canGoBack) { navigation.back() }
        var loggingOut by remember { mutableStateOf(false) }
        val systemDark = isSystemInDarkTheme()
        val prefs = remember { getSharedPreferences("preferences", MODE_PRIVATE) }
        val dark = androidDark(androidTheme(prefs), systemDark)
        val language = androidLanguage(prefs, deviceLanguageTags(this))
        val loginStore = remember { AndroidLoginStore(this) }
        val scope = rememberCoroutineScope()
        var restoring by remember { mutableStateOf(true) }
        var restoreAttempt by remember { mutableIntStateOf(0) }
        var canRestore by remember { mutableStateOf(false) }
        var restoreError by remember { mutableStateOf("") }
        var restoreDiagnostics by remember { mutableStateOf("") }
        var startupHome by remember { mutableStateOf<SavedHome?>(null) }
        var startupAccount by remember { mutableStateOf<ShareAccount?>(null) }
        var restoredImages by remember { mutableStateOf<DecodedImageCache?>(null) }
        val imageCache = restoredImages
        DisposableEffect(imageCache) { onDispose { imageCache?.close() } }
        val homeScroll = rememberSaveable(saver = HomeScrollState.Saver) { HomeScrollState() }
        var pendingDestination by remember { mutableStateOf<PendingShareDestination?>(null) }
        val incoming = shared
        val current = active
        val shareReceivedWithoutSession = remember(incoming) { incoming != null && current == null }
        val cachedAccount = startupAccount.takeIf { restoring || current != null }
        val shareAccount = current?.let { ShareAccount(it.session.config.apiBaseUrl, it.session.config.userId) }
            ?: cachedAccount
        val shareList = remember(incoming, shareAccount) { ShareDestinationListState() }
        val cachedDestinations = if (shareReceivedWithoutSession && cachedAccount != null && cachedAccount == shareAccount) {
            val sections by produceState(emptyList<ChannelSection>(), cachedAccount, language) {
                value = withContext(Dispatchers.IO) { cachedShareDestinations(cachedAccount, language) }
            }
            sections
        } else emptyList()
        val lightIconsBackground = !(current?.platform?.env?.dark ?: dark)
        SideEffect {
            val controller = androidx.core.view.WindowCompat.getInsetsController(window, window.decorView)
            controller.isAppearanceLightStatusBars = lightIconsBackground
            controller.isAppearanceLightNavigationBars = lightIconsBackground
        }
        var callPresentation by remember(current) { mutableIntStateOf(0) }
        var notificationNavigation by remember(current) { mutableIntStateOf(0) }
        LaunchedEffect(current) {
            if (current != null && android.os.Build.VERSION.SDK_INT >= 33 &&
                !current.notifications.allowed() &&
                !getSharedPreferences("notification-permission", MODE_PRIVATE).getBoolean("requested", false)) {
                enableNotifications()
            }
        }
        // 着信の通知で「応答」したときは、通話がつながってから会話へ移る。そのときも通知から移ったものとして扱う。
        LaunchedEffect(current) {
            val navigations = current?.phone?.notificationNavigations ?: return@LaunchedEffect
            var seen = navigations.value
            navigations.collect { if (it != seen) { seen = it; notificationNavigation++ } }
        }
        LaunchedEffect(current, notificationIntent) {
            if (current != null) {
                notificationIntent?.let { intent ->
                    val before = current.platform.navigations
                    if (!current.phone.open(intent) { callPresentation++ } &&
                        !current.push.open(intent, current.notifications::dismissTag)
                    ) {
                        current.notifications.open(intent)
                    }
                    // 通知から別の画面へ移ったら、開いていた PDF を閉じる（ふつうの復帰では閉じない）。
                    if (current.platform.navigations != before) notificationNavigation++
                }
                notificationIntent = null
            }
        }
        DisposableEffect(Unit) { onDispose { active?.close() } }

        suspend fun connect(connection: LoginConnection, saved: SavedLogin?, stage: (LoginStage) -> Unit) = coroutineScope {
            val account = startupAccount
            val bitmaps = restoredImages
            val readHome = launch {
                if (account == null || startupHome != null) return@launch
                val cached = withContext(Dispatchers.IO) {
                    runCatching { readSavedHomeForAccount(this@MainActivity, account) }.getOrNull()
                }
                if (startupAccount == account) startupHome = cached
            }
            val running = try {
                openSession(
                    connection, loginStore, systemDark, saved, navigation, stage, bitmaps,
                    onExpired = { expiredAuth ->
                        scope.launch {
                            val running = active
                            if (running == null && !loginStore.hasSession) PushBinding(this@MainActivity).forgetAll()
                            if (running != null && running.auth === expiredAuth) {
                                startupHome = null
                                startupAccount = null
                                restoredImages = null
                                navigation.reset(topPage(navigation.current.path).path())
                                homeScroll.clear()
                                active = null
                                canRestore = false
                                restoreError = this@MainActivity.appText("android.login.sessionExpired")
                                running.notifications.close()
                                running.push.forget()
                                running.close(preserveNotifications = false)
                            }
                        }
                    },
                    logout = {
                        if (!loggingOut) {
                            loggingOut = true
                            scope.launch {
                                val running = active
                                try {
                                    running?.logout()
                                    restoreError = ""
                                } catch (failure: LoginFailure) {
                                    restoreError = failure.display(this@MainActivity.loginText())
                                } finally {
                                    startupHome = null
                                    startupAccount = null
                                    restoredImages = null
                                    navigation.reset(topPage(navigation.current.path).path())
                                    homeScroll.clear()
                                    active = null
                                    canRestore = false
                                    loggingOut = false
                                }
                            }
                        }
                    },
                )
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (failure: Exception) {
                readHome.join()
                throw failure
            }
            try {
                readHome.join()
                running.platform.applyCurrentNavigation()
                active = running
            } catch (failure: Throwable) {
                running.close()
                throw failure
            }
        }

        LaunchedEffect(restoreAttempt) {
            restoring = true
            restoreError = ""
            restoreDiagnostics = ""
            val stages = mutableListOf(LoginStage.SavedSession)
            try {
                val saved = withContext(Dispatchers.IO) { loginStore.load() }
                val account = saved?.let { login -> login.userId.takeIf(String::isNotBlank)?.let { ShareAccount(login.connection.base, it) } }
                if (startupAccount != account) {
                    restoredImages = account?.let { DecodedImageCache(scope) }
                    startupHome = null
                    if (startupAccount != null) navigation.reset(topPage(navigation.current.path).path())
                }
                startupAccount = account
                if (saved == null) PushBinding(this@MainActivity).forgetAll()
                else connect(saved.connection, saved) { stages.add(it) }
            } catch (failure: CancellationException) {
                throw failure
            } catch (failure: Exception) {
                val text = this@MainActivity.loginText()
                restoreError = if (failure is LoginFailure) failure.display(text)
                else loginNetworkText(failure, captivePortal = false, text)
                    ?: text.t("android.login.autoLoginFailed")
                restoreDiagnostics = loginDiagnosticLog(stages, failure)
            } finally {
                canRestore = loginStore.hasSession
                if (!canRestore) {
                    startupHome = null
                    startupAccount = null
                    restoredImages = null
                    navigation.reset(topPage(navigation.current.path).path())
                    homeScroll.clear()
                }
                if (active == null) pendingDestination = null
                restoring = false
            }
        }
        if (current == null) {
            if (restoring && incoming != null) {
                key(incoming) {
                    // ログインの復元中は Session がないので、表示言語の辞書を直接渡す。
                    CompositionLocalProvider(LocalAndroidTranslation provides { key, args -> this@MainActivity.appText(key, *args) }) {
                        IncomingShareSheet(incoming, cachedDestinations, dark,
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
                        ) { channelId ->
                            if (cachedAccount != null && shared === incoming && pendingDestination?.share !== incoming) {
                                pendingDestination = PendingShareDestination(incoming, cachedAccount, channelId)
                            }
                        }
                    }
                }
            }
            SignInRoute(
                dark, language, restoring, startupHome,
                selectedPage = topPage(navigation.current.path),
                selectPage = { navigation.navigate(it.path()) },
                channelId = navigation.current.path.takeIf { it.startsWith("/channels/") }
                    ?.substringBefore('?')?.substringAfter("/channels/")?.decodeURLPart(),
                openChannel = { navigation.navigate("/channels/${it.encodeURLParameter()}") },
                closeChannel = { navigation.back() },
                error = restoreError,
                homeScroll = homeScroll,
                startupAccount = startupAccount,
                restoredImages = restoredImages,
                retry = if (canRestore && !restoring) ({
                    if (!restoring) {
                        restoring = true
                        restoreAttempt++
                    }
                }) else null,
                restoreDiagnostics = restoreDiagnostics,
                connect = { connection, stage ->
                    if (restoring || active != null) throw CancellationException()
                    restoreDiagnostics = ""
                    startupHome = null
                    startupAccount = null
                    restoredImages = null
                    navigation.reset(topPage(navigation.current.path).path())
                    homeScroll.clear()
                    pendingDestination = null
                    canRestore = false
                    loginStore.clear()
                    PushBinding(this@MainActivity).forgetAll()
                    connect(connection, null, stage)
                },
            )
        } else CompositionLocalProvider(LocalAndroidTranslation provides { key, args -> current.session.t(key, *args) }) {
            val platform = current.platform
            LaunchedEffect(platform.env, systemDark) {
                platform.systemDark(systemDark)
                current.session.update(platform.env)
            }
            DisposableEffect(current) {
                var disposed = false
                val connectivity = getSystemService(android.net.ConnectivityManager::class.java)
                var network = connectivity.activeInternetNetwork()
                fun updateNetworkStatus(returning: Boolean = false, unblockedNetwork: android.net.Network? = null) {
                    val nextNetwork = connectivity.activeInternetNetwork()
                    val networkChanged = nextNetwork != null && network != nextNetwork
                    val reconnect = returning || networkChanged || (unblockedNetwork != null && unblockedNetwork == nextNetwork)
                    val wasOnline = platform.env.online
                    network = nextNetwork
                    if (reconnect) current.transport.reconnect()
                    platform.online(nextNetwork != null)
                    current.session.update(platform.env, reconnect = reconnect)
                    if (nextNetwork != null && (reconnect || !wasOnline)) {
                        current.shapeReconnects.update { it + 1 }
                        current.phone.refreshInvites()
                    }
                }
                val unbindLifecycle = networkLifecycle.bind(current.networkRevisionAtStart) { visible, returning, resumed ->
                    platform.visible(visible)
                    updateNetworkStatus(returning)
                    if (resumed) {
                        notificationSettingsVersion++
                        current.push.refresh()
                    }
                }
                val callback = DefaultNetworkCallback { unblockedNetwork ->
                    runOnUiThread {
                        if (!disposed) updateNetworkStatus(unblockedNetwork = unblockedNetwork)
                    }
                }
                connectivity.registerDefaultNetworkCallback(callback)
                val offlineNetworkCheck = scope.launch {
                    recheckDefaultNetworkWhileOffline(snapshotFlow { platform.env.visible && !platform.env.online }) {
                        updateNetworkStatus()
                    }
                }
                onDispose {
                    disposed = true
                    offlineNetworkCheck.cancel()
                    unbindLifecycle()
                    connectivity.unregisterNetworkCallback(callback)
                }
            }
            ConnectedScreens(current.session, platform, current.phone.controller,
                settingsVersion = notificationSettingsVersion,
                startupHome = startupHome,
                homeScroll = homeScroll,
                incoming = incoming,
                shareList = shareList,
                shareReceivedWithoutSession = shareReceivedWithoutSession,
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
                notificationNavigation = notificationNavigation,
                openIncomingSettings = if (android.os.Build.VERSION.SDK_INT >= 34) ::openIncomingSettings else null,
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
                AlertDialog(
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

    private suspend fun openSession(
        connection: LoginConnection,
        loginStore: AndroidLoginStore,
        systemDark: Boolean,
        saved: SavedLogin?,
        navigation: NavigationHistory,
        stage: (LoginStage) -> Unit,
        restoredImages: DecodedImageCache?,
        onExpired: (DeviceAuth) -> Unit,
        logout: () -> Unit,
    ): RunningSession {
        connection.validate()
        val owner = withContext(Dispatchers.IO) { loginStore.beginSession(saved) }
        val oidcRoutes = OidcNetworkRoutes()
        val transport = SessionHttpEngine {
            // Refresh tokens are single-use: never replay a request inside OkHttp.
            config {
                retryOnConnectionFailure(false)
                dns(oidcRoutes)
                followRedirects(false)
                followSslRedirects(false)
            }
        }
        val http = HttpClient(transport) {
            followRedirects = false
            install(HttpTimeout) {
                requestTimeoutMillis = 120_000
                socketTimeoutMillis = 90_000
            }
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
            onExpired = onExpired,
            readDiscovery = oidcRoutes::discover,
        )
        val reauthenticator = AndroidReauth(this, http, connection, ::launchAuthTab, oidcRoutes::discover)
        reauth = reauthenticator
        try {
            if (saved == null) {
                auth.acceptBrowserLogin(connection, reauthenticator.signIn(stage))
            } else {
                auth.restore(connection.issuer, connection.client, connection.resource, saved.refreshToken, stage)
            }
            stage(LoginStage.ZooApi)
            val authHeaders = auth.headers()
            val response = http.get(endpoint(connection.base, "/api/users/me")) {
                headers { authHeaders.forEach { (key, value) -> append(key, value) } }
            }
            if (response.status.value !in 200..299) {
                if (response.status.value in setOf(401, 403)) auth.forget()
                val status = response.status.value
                throw LoginFailure("Zoo に接続できません (HTTP $status)") { it.t("android.login.zooApiFailed", "status" to "$status") }
            }
            val me = json.parseToJsonElement(response.bodyAsText()).jsonObject
            val actualUserId = me.text("id")
            require(actualUserId.isNotBlank())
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
            stage(LoginStage.Session)
            val lifetime = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
            val platform = AndroidPlatform(
                this, http, auth, connection.base, me.text("id"), logout, ::chooseFiles, recentPhotos, ::requestRecentPhotos, ::confirmUnbackedKeys, ::saveFile, navigation,
            )
            platform.systemDark(systemDark)
            platform.visible(lifecycle.currentState.isAtLeast(Lifecycle.State.STARTED))
            val config = Config(
                connection.base, "/api/shapes", me.text("id"), me.flag("is_admin"),
                assetsBaseUrl = connection.base,
            )
            val networkRevisionAtStart = networkLifecycle.reconnectRevision
            val session = Session(Repository(config, platform, http, lifetime), lifetime, platform.env,
                restoredImages)
            session.setNavigationCacheLimit(platform.navigationCacheLimit)
            lifetime.launch {
                if (!platform.enforceAttachmentCacheSize()) session.toast = session.t("offline.deleteFailed")
            }
            platform.onNavigation = { session.update(it) }
            // ログインしたら、E2EE の端末を登録する（#359）。失敗は表示せず、裏で試し直す。
            val shapeReconnects = MutableStateFlow(0L)
            val e2eeApi = zoo.crypto.ZooE2eeApi(ZooApi(config, platform, http))
            val e2ee = zoo.crypto.E2eeDeviceManager(
                api = e2eeApi,
                server = connection.base,
                userId = me.text("id"),
                displayName = e2eeDisplayName(),
                files = zoo.crypto.CryptoStoreFiles.android(this, connection.base, me.text("id")),
                pending = zoo.crypto.PendingDeviceDeletions.android(this),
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
            platform.reauthenticate = reauthenticator::reauthenticate
            platform.issuer = connection.issuer
            runCatching { io.ktor.http.Url(connection.issuer) }.getOrNull()
                ?.takeIf { it.protocol == io.ktor.http.URLProtocol.HTTPS && it.host.isNotBlank() }
                ?.let { platform.passkey = zoo.crypto.UnlockMethod.Passkey(AndroidPasskeys(this), it.host) }
            platform.messageEncryption = zoo.crypto.AndroidMessageEncryption(e2ee, session.api, lifetime)
            val logoutApi = ZooApi(config, object : Platform by platform {
                override suspend fun headers() = auth.headersWithoutRefresh()
            }, http)
            val phone = AndroidPhoneHost(applicationContext, session, http, ::preparePhone)
            val push = AndroidPushRegistration(this, session, logoutApi, phone.telecomAvailable)
            return RunningSession(session, platform, lifetime, http, transport, networkRevisionAtStart, shapeReconnects, auth, e2ee, AndroidNotifications(this, session), push, phone).also {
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
            if (reauth === reauthenticator) reauth = null
            auth.close()
            http.close()
            transport.close()
            throw failure
        }
    }

}

private class RunningSession(
    val session: Session,
    val platform: AndroidPlatform,
    val scope: CoroutineScope,
    private val http: HttpClient,
    val transport: SessionHttpEngine,
    val networkRevisionAtStart: Long,
    val shapeReconnects: MutableStateFlow<Long>,
    val auth: DeviceAuth,
    private val e2ee: zoo.crypto.E2eeDeviceManager,
    val notifications: AndroidNotifications,
    val push: AndroidPushRegistration,
    val phone: AndroidPhoneHost,
) {
    suspend fun logout() {
        notifications.close()
        try { push.logout() } finally {
            try {
                platform.clearImageCache()
                auth.forget()
            } finally {
                close(preserveNotifications = false)
            }
        }
    }

    fun close(preserveNotifications: Boolean = true) {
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
