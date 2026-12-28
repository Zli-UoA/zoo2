package zoo.android

import android.content.ClipData
import android.content.Context
import android.widget.Toast
import android.net.ConnectivityManager
import android.net.NetworkCapabilities
import androidx.activity.compose.BackHandler
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.compose.runtime.saveable.listSaver
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Text
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.SaveableStateHolder
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.saveable.rememberSaveableStateHolder
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.platform.ClipEntry
import androidx.compose.ui.platform.LocalClipboard
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.awaitCancellation
import kotlinx.coroutines.withContext
import zoo.DecodedImageCache
import zoo.PreviewData
import zoo.android.ui.*

internal fun Context.startupUnavailable(restoring: Boolean) {
    val label = if (restoring) "android.message.retryAfterConnect" else "android.message.retryAfterReconnect"
    Toast.makeText(this, appText(label), Toast.LENGTH_SHORT).show()
}

internal data class StartupImages(
    val load: suspend (TimelineMedia) -> ImageBitmap?,
    val cached: (TimelineMedia) -> ImageBitmap?,
)

@Composable
internal fun rememberStartupImages(
    startupAccount: ShareAccount?, restoredImages: DecodedImageCache?, visible: Boolean,
): StartupImages {
    val context = LocalContext.current
    val images by key(startupAccount, visible) {
        produceState<AndroidImageCache?>(null) {
            val account = startupAccount ?: return@produceState
            if (!visible) return@produceState
            var opened: AndroidImageCache? = null
            try {
                withContext(Dispatchers.IO) {
                    val directory = accountCacheDirectory(context, account.server, account.userId)
                    val maxBytes = readImageCacheSize(context, directory.name) * BytesPerMiB
                    if (maxBytes > 0L) opened = AndroidImageCache(
                        accountImageDirectory(context, account.server, account.userId), maxBytes, legacyDirectory = directory.resolve("images"),
                    )
                }
                value = opened
                awaitCancellation()
            } finally {
                withContext(NonCancellable + Dispatchers.IO) { opened?.close() }
            }
        }
    }
    val loadCachedImage = remember(images, startupAccount, restoredImages) {
        val load: suspend (TimelineMedia) -> ImageBitmap? = { media ->
            if (startupAccount == null) null
            else images?.let { cachedHomeImage(startupAccount.server, it, media, restoredImages) }
        }
        load
    }
    val cachedImage = remember(startupAccount, restoredImages) {
        { media: TimelineMedia -> startupAccount?.let { restoredTimelineImage(it.server, restoredImages, media) } }
    }
    return StartupImages(loadCachedImage, cachedImage)
}

@Composable
private fun SignInControls(content: @Composable ColumnScope.() -> Unit) {
    Column(Modifier.fillMaxWidth().padding(horizontal = 16.dp),
        horizontalAlignment = androidx.compose.ui.Alignment.CenterHorizontally, content = content)
}

@Composable
private fun LoginRetry(colors: AndroidColors, error: String, retry: (() -> Unit)?) {
    if (error.isNotEmpty()) Text(error, color = colors.foreground)
    if (retry != null) {
        TextAction(androidLabel("android.signIn.retryAutoLogin", "自動ログインを再試行"),
            colors, icon = UiIcon.Refresh, click = retry)
    }
}

/** 自動では再試行しないときも、保存した宛先を閉じずにログインをやり直せる。 */
internal fun StartupFailure.detailActions(retryLogin: (() -> Unit)?): (@Composable (AndroidColors) -> Unit)? {
    if (!retry || onReconnect || retryLogin == null) return null
    return { colors -> SignInControls { LoginRetry(colors, error, retryLogin) } }
}

@Composable
internal fun SignInRoute(
    dark: Boolean,
    language: String,
    restoring: Boolean,
    savedHomeDisplay: SavedHomeDisplay?,
    selectedPage: TopPage,
    selectPage: (TopPage) -> Unit,
    channelId: String?,
    dispatch: (AndroidUiAction) -> Unit,
    draft: InputState,
    startupSends: List<StartupAction.Send>,
    searchText: String,
    searchType: zoo.GlobalSearchType,
    cachedLinkPreviews: Map<String, PreviewData?>,
    restoreLinkPreview: suspend (String) -> Unit,
    error: String,
    homeScroll: HomeScrollState,
    startupChannels: StartupChannels?,
    restoredImages: DecodedImageCache?,
    retry: (() -> Unit)?,
    restoreDiagnostics: String,
    connect: suspend (LoginConnection, (LoginStage) -> Unit) -> Unit,
    channelListFilterState: MutableState<ChannelListFilter>? = null,
    collapsedThreadSections: MutableState<ArrayList<String>>? = null,
    threadId: String? = null,
    focusedMessage: String? = null,
    linkedThreadId: String? = null,
    startupPostId: String? = null,
    openStartupPost: (String?) -> Unit = {},
    visit: String = "",
    onFrame: (StartupFrame?) -> Unit = {},
    initialFrame: StartupFrame? = null,
    detailActions: (@Composable (AndroidColors) -> Unit)? = null,
) {
    val startupAccount = startupChannels?.folders?.account
    val cachedChannelPageState = key(startupAccount) { rememberSaveableStateHolder() }
    val context = LocalContext.current
    val login = rememberSignInStore(restoring, restoreDiagnostics, retry, connect)
    val form by login.state.collectAsState()
    val (server, issuer, client, resource) = form.connection
    val editing = form.editing
    val busy = form.busy
    val signInError = form.error
    val signInPortal = form.portal
    val diagnostics = form.diagnostics.ifBlank { restoreDiagnostics }
    val submit: () -> Unit = { login.dispatch(SignInIntent.Submit) }
    BackHandler(editing && !busy) { login.dispatch(SignInIntent.Edit(false)) }
    val lifecycle = LocalLifecycleOwner.current.lifecycle
    val lifecycleState by lifecycle.currentStateFlow.collectAsState()
    val showCache = !editing && (restoring || retry != null)
    val visible = lifecycleState.isAtLeast(Lifecycle.State.STARTED) && showCache
    val (loadCachedImage, cachedImage) = rememberStartupImages(startupAccount, restoredImages, visible)
    val translator = remember(context, language) { AppTranslator(context) }
    val destination = StartupDestination(visit, selectedPage, channelId, threadId, focusedMessage, linkedThreadId, startupPostId)
    val home = remember(savedHomeDisplay) { savedHomeDisplay?.let(::StartupHomeSource) }
    val owner = rememberCoroutineScope()
    val perform by rememberUpdatedState<(AndroidUiAction) -> Unit> { action ->
        if (lifecycle.currentState.isAtLeast(Lifecycle.State.STARTED)) {
            when {
                startupPostId != null && action == AndroidUiAction.Back -> openStartupPost(null)
                action is AndroidUiAction.OpenPost && startupChannels != null && startupPostId == null &&
                    (selectedPage == TopPage.Notifications || selectedPage == TopPage.Home) ->
                    openStartupPost(action.id)
                action is AndroidUiAction.Navigate -> {
                    if (startupPostId != null) openStartupPost(null)
                    selectPage(action.page)
                }
                else -> {
                    if (startupPostId != null && (action is AndroidUiAction.OpenChannel || action is AndroidUiAction.OpenChannelThread)) {
                        openStartupPost(null)
                    }
                    dispatch(action)
                }
            }
        }
    }
    val pages = remember(startupChannels, language) {
        val reader = startupChannels?.reader(language, translator)
        StartupPageStore(owner, StartupPageState(destination, visible, home), reader) { perform(it) }
    }
    DisposableEffect(pages) { onDispose { pages.close() } }
    // A stopped Activity can pause composition before another SideEffect runs. Detach reads immediately.
    DisposableEffect(pages, lifecycle, destination, showCache, home) {
        fun display() = pages.display(destination, showCache && lifecycle.currentState.isAtLeast(Lifecycle.State.STARTED), home)
        val observer = LifecycleEventObserver { _, _ -> display() }
        lifecycle.addObserver(observer)
        display()
        onDispose { lifecycle.removeObserver(observer) }
    }
    val displayed by key(pages) { pages.state.collectAsState() }
    val page = displayed.forDisplay(destination, visible, home)
    val frame = remember(startupAccount, destination, page.detail, page.timeline, home, showCache) {
        if (showCache && startupAccount != null) page.displayedDetail()?.let { StartupFrame(startupAccount, destination, it) }
        else null
    } ?: initialFrame?.takeIf {
        visible && page.detail == null && it.account == startupAccount && it.destination == destination
    }
    SideEffect { onFrame(frame) }
    val cachedNotifications = page.inbox?.notifications ?: CachedNotifications()
    val index = page.inbox?.index ?: startupChannels?.initialIndex?.takeIf { startupChannels.initialLanguage == language }
    val send: (AndroidUiAction) -> Unit = remember(pages, destination) {
        { action -> pages.dispatch(StartupPageAction(destination, action)) }
    }
    val startupTimeline = savedHomeDisplay?.timeline
    val accountKey = remember(startupAccount) {
        startupAccount?.let { (base, userId) -> accountCacheDirectory(context, base, userId).name }
    }
    if (startupPostId != null && startupChannels != null && !editing) {
        val screen = frame?.screen ?: AndroidScreen.PostLoading(online = restoring, failed = false, parent = selectedPage)
        BackHandler { send(AndroidUiAction.Back) }
        CompositionLocalProvider(
            LocalTimelineImage provides loadCachedImage,
            LocalCachedTimelineImage provides cachedImage,
            LocalUnreadNotificationCount provides { cachedNotifications.unreadCount },
        ) {
            AndroidScreens(screen, dark, foreground = false, dispatch = send, language = language,
                sessionActions = detailActions) { _, _ -> }
        }
        return
    }

    val startupHeader = if (accountKey != null && startupTimeline != null) {
        homeScroll.header(accountKey, startupTimeline)
    } else null
    val loginRequired = !restoring && retry == null
    val startupPage = selectedPage.takeUnless { loginRequired || (editing && !busy) || channelId != null }
    StartupNavigation(
        page = startupPage,
        settingsSurface = startupPage == TopPage.Settings,
        // ログイン画面と接続先の設定ではレールを出さない。キャッシュの会話を開いている間は、レールで親のタブを選択中にする。
        section = selectedPage.takeUnless { loginRequired || (editing && !busy) },
        allowRail = !loginRequired && !(editing && !busy),
        dark = dark, language = language,
        homeHeader = startupHeader.takeIf { selectedPage == TopPage.Home && channelId == null && !loginRequired && !editing },
        onSelect = { send(AndroidUiAction.Navigate(it)) },
        unreadNotificationCount = cachedNotifications.unreadCount,
        cachedLinkPreviews = cachedLinkPreviews,
        restoreLinkPreview = restoreLinkPreview,
        label = { key, args -> translator.t(key, *args) },
    ) { colors ->
        val sessionActions: (@Composable () -> Unit)? = if (restoring) null else {
            {
                SignInControls {
                    if (busy) {
                        TextAction(androidLabel("common.cancel", "キャンセル"), colors, icon = UiIcon.Close, style = TextActionStyle.Plain) { login.dispatch(SignInIntent.Cancel) }
                    } else {
                        LoginRetry(colors, signInError.ifBlank { error },
                            if (retry != null) ({ login.dispatch(SignInIntent.Retry) }) else null)
                        TextAction(
                            if (client.isBlank()) androidLabel("android.signIn.setUpConnection", "接続先を設定")
                            else if (signInPortal) androidLabel("android.signIn.tryAnyway", "それでも試す")
                            else androidLabel("auth.login", "ログイン"),
                            colors, icon = if (client.isBlank()) UiIcon.Settings else UiIcon.SignIn,
                            style = if (retry == null) TextActionStyle.Primary else TextActionStyle.Plain,
                        ) { submit() }
                        if (client.isNotBlank()) {
                            TextAction(androidLabel("android.signIn.connectionSettings", "接続先の設定"), colors, icon = UiIcon.Settings, style = TextActionStyle.Plain) { login.dispatch(SignInIntent.Edit(true)) }
                        }
                        if (diagnostics.isNotBlank()) {
                            TextAction(androidLabel("android.signIn.viewDiagnostics", "診断ログを見る"), colors, icon = UiIcon.Document, style = TextActionStyle.Plain) { login.dispatch(SignInIntent.Diagnostics(true)) }
                        }
                    }
                }
            }
        }
        if (editing && !busy) {
            PageHeader(androidLabel("android.signIn.connectionSettings", "接続先の設定"), colors, onBack = { login.dispatch(SignInIntent.Edit(false)) })
            Column(Modifier.fillMaxSize().imePadding().verticalScroll(rememberScrollState()).padding(16.dp),
                verticalArrangement = Arrangement.spacedBy(12.dp)) {
                LabeledField(androidLabel("android.signIn.serverUrl", "Zoo サーバー URL"), server, colors) { login.dispatch(SignInIntent.Change(SignInIntent.Field.Server, it)) }
                LabeledField("OIDC issuer", issuer, colors) { login.dispatch(SignInIntent.Change(SignInIntent.Field.Issuer, it)) }
                LabeledField(androidLabel("android.signIn.clientId", "Android 用 public client ID"), client, colors) { login.dispatch(SignInIntent.Change(SignInIntent.Field.Client, it)) }
                LabeledField("Resource / audience", resource, colors) { login.dispatch(SignInIntent.Change(SignInIntent.Field.Resource, it)) }
                (signInError.ifBlank { error }).takeIf(String::isNotEmpty)?.let { Text(it, color = colors.foreground) }
                if (diagnostics.isNotBlank()) TextAction(androidLabel("android.signIn.viewDiagnostics", "診断ログを見る"), colors, icon = UiIcon.Document,
                    style = TextActionStyle.Plain) { login.dispatch(SignInIntent.Diagnostics(true)) }
                TextAction(if (signInPortal) androidLabel("android.signIn.tryAnyway", "それでも試す") else androidLabel("auth.login", "ログイン"), colors, icon = UiIcon.SignIn, enabled = client.isNotBlank() && !restoring, click = submit)
            }
        } else if (loginRequired) {
            LoginRequiredPage(colors) { sessionActions?.invoke() }
        } else {
            if (selectedPage == TopPage.Channels) {
                // 保存済みアカウントの判定と読み込み中は、空の一覧を挟まずナビゲーションだけを出す。
                if (restoring && startupChannels == null && channelId == null) return@StartupNavigation
                key(startupAccount) {
                    if (channelId == null && startupChannels != null && index != null) {
                        val restored = remember(startupChannels, index, language) {
                            StartupChannelRows(startupChannels, language, index.connectedSections)
                        }
                        SideEffect { startupChannels.folders.startupList = restored }
                    }
                    if (channelId != null) detailActions?.invoke(colors)
                    CachedChannels(
                        startupChannels, index, channelId, send, draft, startupSends,
                        colors = colors, loadImage = loadCachedImage, cachedImage = cachedImage,
                        pageState = cachedChannelPageState, sessionActions = sessionActions,
                        channelListFilterState = channelListFilterState, collapsedThreadSections = collapsedThreadSections,
                        threadId = threadId, focusedMessage = focusedMessage, linkedThreadId = linkedThreadId,
                        restoring = restoring, screen = frame?.screen,
                    )
                }
            } else if (selectedPage == TopPage.Notifications) {
                cachedChannelPageState.SaveableStateProvider("notifications") {
                    NotificationPage(
                        cachedNotifications.items, foreground = false, colors, nextCursor = null,
                        loadAvatar = { url -> loadCachedImage(TimelineMedia(url, "", TimelineMediaKind.Image, url = url)) },
                        loadReactions = {}, onViewed = {}, onOpen = { path ->
                            if (path.startsWith("post:")) send(AndroidUiAction.OpenPost(path.removePrefix("post:")))
                            else send(AndroidUiAction.OpenNotification(path))
                        }, loadMore = {}, loadFailed = false, retry = {}, respond = { _, _, _ -> },
                        sessionActions = sessionActions,
                    )
                }
            } else if (selectedPage == TopPage.Search) {
                val search = SearchScreenState(searchText, "", searchType, awaitingSession = true)
                SearchPage(AndroidScreen.Search(search), colors, send, sessionActions)
            } else if (selectedPage == TopPage.Bubble) {
                BubblePage(AndroidScreen.Bubble(emptyList(), draft.copy(live = true, characterLimit = 1000)), colors, send, sessionActions)
            } else if (selectedPage == TopPage.Settings) {
                val tabs = LocalNavigationTabs.current
                val hidden = tabs.hiddenGroup { translator.t(it) }
                SettingsPage(listOf(hidden).filter { it.entries.isNotEmpty() }, colors,
                    open = { tabs.shortcut(it)?.let { tab -> send(AndroidUiAction.Navigate(tab)) } },
                    toggle = { _, _ -> },
                    sessionActions = sessionActions?.let { actions -> { _, _ -> actions() } })
            } else {
                val posts = page.timeline?.entries.orEmpty()
                if (savedHomeDisplay != null) SideEffect { savedHomeDisplay.displayed = posts }
                val scroll = remember(homeScroll, accountKey, startupTimeline) {
                    if (accountKey == null || startupTimeline == null) null else homeScroll.open(accountKey, startupTimeline)
                }
                CompositionLocalProvider(
                    LocalTimelineImage provides loadCachedImage,
                    LocalCachedTimelineImage provides cachedImage,
                ) {
                    HomePage(
                        AndroidScreen.Home(posts, startupTimeline),
                        colors,
                        dispatch = send,
                        scroll = scroll ?: rememberLazyListState(),
                        headerState = startupHeader,
                        sessionActions = sessionActions,
                    )
                }
            }
        }

        if (form.showDiagnostics && diagnostics.isNotBlank()) {
            ZooDialog(
                colors,
                onDismissRequest = { login.dispatch(SignInIntent.Diagnostics(false)) },
                title = { Text(androidLabel("android.signIn.diagnosticsTitle", "ログインの診断ログ")) },
                text = {
                    SelectionContainer {
                        Text(diagnostics, Modifier.heightIn(max = 280.dp).verticalScroll(rememberScrollState()))
                    }
                },
                confirmButton = {
                    DialogAction(androidLabel("e2ee.copy", "コピー"), UiIcon.Copy) {
                        login.dispatch(SignInIntent.Copy)
                    }
                },
                dismissButton = { DialogAction(androidLabel("common.close", "閉じる"), UiIcon.Close) { login.dispatch(SignInIntent.Diagnostics(false)) } },
            )
        }
    }
}

@Composable
private fun ColumnScope.CachedChannels(
    startup: StartupChannels?,
    index: StartupIndex?,
    channelId: String?,
    dispatch: (AndroidUiAction) -> Unit,
    draft: InputState,
    startupSends: List<StartupAction.Send>,
    colors: AndroidColors,
    loadImage: suspend (TimelineMedia) -> androidx.compose.ui.graphics.ImageBitmap?,
    cachedImage: (TimelineMedia) -> androidx.compose.ui.graphics.ImageBitmap?,
    pageState: SaveableStateHolder,
    sessionActions: (@Composable () -> Unit)?,
    channelListFilterState: MutableState<ChannelListFilter>?,
    collapsedThreadSections: MutableState<ArrayList<String>>?,
    threadId: String?,
    focusedMessage: String?,
    linkedThreadId: String?,
    restoring: Boolean,
    screen: AndroidScreen?,
) {
    val translate = LocalAndroidTranslation.current
    val saved = startup?.saved
    if (channelId == null) {
        val sections = index?.sections.orEmpty()
        CompositionLocalProvider(LocalTimelineImage provides loadImage, LocalCachedTimelineImage provides cachedImage,
            LocalThemeTopicFolderState provides startup?.folders?.expansion) {
            pageState.SaveableStateProvider("cached-channel-list") {
                ChannelPage(AndroidScreen.Channels(sections, themeTopics = startup?.folders?.topics.orEmpty(),
                    unreadReady = saved?.readPositions != null, threadsLoaded = saved?.joinedThreads != null),
                    colors, dispatch, sessionActions = sessionActions,
                    channelListFilterState = channelListFilterState, collapsedThreadSections = collapsedThreadSections)
            }
        }
    } else {
        val selectedChannel = index?.channels?.get(channelId)
        val row = selectedChannel?.let { startup?.rowsById?.get(it.id) }
        val initial = remember(startup, channelId, selectedChannel, translate) {
            AndroidScreen.Conversation(channelId, selectedChannel?.title.orEmpty(), "", emptyList(), InputState(),
                lockedTitle = selectedChannel?.let { it.direct && it.encrypted } == true,
                channelDetails = cachedChannelHeader(row, selectedChannel?.encrypted?.takeIf { saved?.encryptionHistoryKnown == true }) {
                    translate(it, emptyArray())
                })
        }
        CompositionLocalProvider(
            LocalTimelineImage provides loadImage,
            LocalCachedTimelineImage provides cachedImage,
        ) {
            key(channelId, threadId, focusedMessage, linkedThreadId) {
                val author = androidLabel("members.you", "自分")
                val pending = startupSends.filter { it.channelId == channelId }.map { it.timelineItem(author) }
                // A separate placeholder lets the restored timeline use its saved viewport on its first layout.
                when (val restored = screen) {
                    is AndroidScreen.Thread -> ThreadPage(restored, colors, dispatch, settingsAvailable = false)
                    is AndroidScreen.Conversation -> ConversationPage(
                        restored.copy(input = draft, entries = restored.entries + pending, allowUnreadReposition = false),
                        colors, dispatch, back = { dispatch(AndroidUiAction.Back) },
                    )
                    else -> if (threadId == null && focusedMessage == null) {
                        ConversationPage(initial.copy(input = draft, entries = pending, allowUnreadReposition = false),
                            colors, dispatch, back = { dispatch(AndroidUiAction.Back) })
                    } else OpeningConversationPage(
                        AndroidScreen.OpeningConversation(
                            threadId?.let { "thread:$it" } ?: "channel:$channelId",
                            selectedChannel?.title ?: androidLabel("channels.title", "チャンネル"), restoring,
                        ),
                        colors, back = { dispatch(AndroidUiAction.Back) },
                    )
                }
            }
        }
    }
}

private fun wifiNeedsSignIn(context: Context): Boolean {
    val manager = context.getSystemService(ConnectivityManager::class.java) ?: return false
    val network = manager.activeNetwork ?: return false
    return manager.getNetworkCapabilities(network)
        ?.hasCapability(NetworkCapabilities.NET_CAPABILITY_CAPTIVE_PORTAL) == true
}

@Composable
private fun rememberSignInStore(
    restoring: Boolean,
    diagnostics: String,
    retry: (() -> Unit)?,
    connect: suspend (LoginConnection, (LoginStage) -> Unit) -> Unit,
): SignInStore {
    val context = LocalContext.current
    val lifecycle = LocalLifecycleOwner.current.lifecycle
    val clipboard = LocalClipboard.current
    val scope = rememberCoroutineScope()
    val currentConnect by rememberUpdatedState(connect)
    val currentRetry by rememberUpdatedState(retry)
    val currentDiagnostics by rememberUpdatedState(diagnostics)
    val interactive by rememberUpdatedState(!restoring)
    fun create(form: SignInState) = SignInStore(scope, form, object : SignInActions {
        override suspend fun load() = withContext(Dispatchers.IO) {
            val prefs = context.getSharedPreferences("connection", Context.MODE_PRIVATE)
            val default = LoginConnection.Default
            val server = prefs.getString("base", default.base).orEmpty()
            val issuer = prefs.getString("issuer", default.issuer).orEmpty()
            val resource = prefs.getString("resource", default.resource).orEmpty()
            val usesDefault = server.trim().trimEnd('/') == default.base &&
                issuer.trim().trimEnd('/') == default.issuer && resource.trim() == default.resource
            val client = prefs.getString("client", "").orEmpty().ifBlank { default.client.takeIf { usesDefault }.orEmpty() }
            LoginConnection(server, issuer, client, resource)
        }
        override suspend fun login(connection: LoginConnection, allowPortal: Boolean) =
            context.signIn(connection, allowPortal, currentConnect)
        override fun retry() { currentRetry?.invoke() }
        override suspend fun copy(diagnostics: String) {
            clipboard.setClipEntry(ClipEntry(ClipData.newPlainText("Zoo", diagnostics)))
            if (android.os.Build.VERSION.SDK_INT < 33) {
                Toast.makeText(context, context.appText("android.signIn.diagnosticsCopied"), Toast.LENGTH_SHORT).show()
            }
        }
    }, { interactive && lifecycle.currentState.isAtLeast(Lifecycle.State.STARTED) }, { currentDiagnostics })

    val store = rememberSaveable(saver = listSaver<SignInStore, String>(
        save = { store ->
            val saved = store.state.value
            with(saved.connection) {
                listOf(base, issuer, client, resource, saved.editing.toString(), saved.error,
                    saved.portal.toString(), saved.diagnostics, saved.showDiagnostics.toString(), saved.loaded.toString())
            }
        },
        restore = { values ->
            create(SignInState(LoginConnection(values[0], values[1], values[2], values[3]), values[4].toBoolean(),
                values[5], values[6].toBoolean(), values[7], values[8].toBoolean(), loaded = values[9].toBoolean()))
        },
    )) { create(SignInState()) }
    DisposableEffect(store) { onDispose { store.close() } }
    DisposableEffect(store, lifecycle) {
        val observer = LifecycleEventObserver { source, _ ->
            store.dispatch(SignInIntent.Visibility(source.lifecycle.currentState.isAtLeast(Lifecycle.State.STARTED)))
        }
        lifecycle.addObserver(observer)
        onDispose { lifecycle.removeObserver(observer) }
    }
    return store
}

private suspend fun Context.signIn(
    form: LoginConnection, allowPortal: Boolean,
    connect: suspend (LoginConnection, (LoginStage) -> Unit) -> Unit,
): SignInProblem? {
    val stages = mutableListOf(LoginStage.Network)
    return try {
        if (wifiNeedsSignIn(this) && !allowPortal) {
            throw LoginFailure(wifiSignInMessage) { it.t("android.login.wifiSignIn") }
        }
        stages.add(LoginStage.Configuration)
        val connection = LoginConnection(form.base.trim().trimEnd('/'), form.issuer.trim(), form.client.trim(), form.resource.trim())
        connection.validate()
        withContext(Dispatchers.IO) {
            getSharedPreferences("connection", Context.MODE_PRIVATE).edit()
                .putString("base", connection.base).putString("issuer", connection.issuer)
                .putString("client", connection.client).putString("resource", connection.resource).apply()
        }
        connect(connection) { stages.add(it) }
        null
    } catch (cancelled: CancellationException) {
        throw cancelled
    } catch (failure: Exception) {
        val text = loginText()
        val shown = loginErrorText(failure, text)
        val portal = wifiNeedsSignIn(this)
        val diagnostic = loginDiagnosticLog(stages, failure)
        when {
            failure is ZooLoginApiFailure && failure.cause != null && portal ->
                SignInProblem(text.t("android.login.wifiSignIn"), true, diagnostic)
            shown != null -> SignInProblem(shown, failure is LoginFailure && failure.message == wifiSignInMessage, diagnostic)
            else -> SignInProblem(loginNetworkText(failure, portal, text) ?: text.t("android.login.failedGeneric"),
                portal, diagnostic)
        }
    }
}
