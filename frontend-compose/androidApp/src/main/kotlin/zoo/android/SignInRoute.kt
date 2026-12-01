package zoo.android

import android.content.ClipData
import android.content.Context
import android.widget.Toast
import android.net.ConnectivityManager
import android.net.NetworkCapabilities
import androidx.activity.compose.BackHandler
import kotlinx.coroutines.Job
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Text
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.ClipEntry
import androidx.compose.ui.platform.LocalClipboard
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import kotlinx.coroutines.launch
import zoo.array
import zoo.rows
import zoo.startupHomeAttachmentRows
import zoo.Row
import zoo.DecodedImageCache
import zoo.SavedHome
import zoo.nested
import zoo.text
import zoo.flag
import zoo.android.ui.*

@Composable
internal fun SignInRoute(
    dark: Boolean,
    language: String,
    restoring: Boolean,
    startupHome: SavedHome?,
    selectedPage: TopPage,
    selectPage: (TopPage) -> Unit,
    channelId: String?,
    openChannel: (String) -> Unit,
    closeChannel: () -> Unit,
    error: String,
    homeScroll: HomeScrollState,
    startupAccount: ShareAccount?,
    restoredImages: DecodedImageCache?,
    retry: (() -> Unit)?,
    restoreDiagnostics: String,
    connect: suspend (LoginConnection, (LoginStage) -> Unit) -> Unit,
) {
    val context = LocalContext.current
    val preferences = remember(context) { context.getSharedPreferences("connection", Context.MODE_PRIVATE) }
    val default = LoginConnection.Default
    var server by rememberSaveable { mutableStateOf(preferences.getString("base", default.base).orEmpty()) }
    var issuer by rememberSaveable { mutableStateOf(preferences.getString("issuer", default.issuer).orEmpty()) }
    var resource by rememberSaveable { mutableStateOf(preferences.getString("resource", default.resource).orEmpty()) }
    var client by rememberSaveable {
        val storedClient = preferences.getString("client", "").orEmpty()
        val usesDefaultConnection = server.trim().trimEnd('/') == default.base &&
            issuer.trim().trimEnd('/') == default.issuer && resource.trim() == default.resource
        mutableStateOf(storedClient.ifBlank { default.client.takeIf { usesDefaultConnection }.orEmpty() })
    }
    var editing by rememberSaveable { mutableStateOf(false) }
    var busy by remember { mutableStateOf(false) }
    var signInError by rememberSaveable { mutableStateOf("") }
    var signInDiagnostics by rememberSaveable { mutableStateOf("") }
    var showDiagnostics by rememberSaveable { mutableStateOf(false) }
    val diagnostics = signInDiagnostics.ifBlank { restoreDiagnostics }
    val clipboard = LocalClipboard.current
    val scope = rememberCoroutineScope()
    var loginJob by remember { mutableStateOf<Job?>(null) }
    BackHandler(editing && !busy) { editing = false }
    val submit = {
        if (!busy && !restoring) {
            val allowPortalAttempt = signInError == wifiSignInMessage
            busy = true
            loginJob = scope.launch {
                signInError = ""
                signInDiagnostics = ""
                val stages = mutableListOf(LoginStage.Network)
                try {
                    if (wifiNeedsSignIn(context) && !allowPortalAttempt) {
                        throw LoginFailure(wifiSignInMessage)
                    }
                    stages.add(LoginStage.Configuration)
                    val connection = LoginConnection(server.trim().trimEnd('/'), issuer.trim(), client.trim(), resource.trim())
                    connection.validate()
                    preferences.edit().putString("base", connection.base).putString("issuer", connection.issuer)
                        .putString("client", connection.client).putString("resource", connection.resource).apply()
                    connect(connection) { stages.add(it) }
                } catch (failure: CancellationException) {
                    throw failure
                } catch (failure: Exception) {
                    signInDiagnostics = loginDiagnosticLog(stages, failure)
                    signInError = when (failure) {
                        is zoo.crypto.ReauthException, is LoginFailure, is IllegalArgumentException -> failure.message.orEmpty()
                        else -> loginNetworkMessage(failure, wifiNeedsSignIn(context))
                            ?: "ログインできません。接続先とネットワークを確認してください。"
                    }
                } finally {
                    busy = false
                    loginJob = null
                }
            }
        }
    }
    val images = remember(context, startupAccount) {
        startupAccount?.let { (base, userId) ->
            val account = accountCacheDirectory(context, base, userId)
            val maxBytes = readImageCacheSize(context, account.name) * BytesPerMiB
            if (maxBytes == 0L) null else AndroidImageCache(
                accountImageDirectory(context, base, userId), maxBytes, legacyDirectory = account.resolve("images"),
            )
        }
    }
    DisposableEffect(images) { onDispose { images?.close() } }
    val loadCachedImage = remember(images, startupAccount, restoredImages) {
        val load: suspend (TimelineMedia) -> androidx.compose.ui.graphics.ImageBitmap? = { media ->
            if (images == null || startupAccount == null) null
            else cachedHomeImage(startupAccount.server, images, media, restoredImages)
        }
        load
    }
    val dictionary = remember(context, language) {
        runCatching { readAndroidDictionary(context, language) }.getOrDefault(zoo.obj())
    }
    val channelCache = remember(context, startupAccount) {
        startupAccount?.let { AndroidChannelCache(context, it) }
    }
    val cachedChannels by key(channelCache) {
        produceState<CachedChannelList?>(null) {
            value = withContext(Dispatchers.IO) { channelCache?.channels() }
        }
    }
    val cachedNotifications by key(channelCache, language) {
        produceState(emptyList<InboxItem>(), dictionary) {
            value = withContext(Dispatchers.IO) {
                channelCache?.notifications(language) { key, args ->
                    translateDictionary(dictionary, language, key, args)
                }.orEmpty()
            }
        }
    }
    val loginRequired = !restoring && retry == null
    StartupNavigation(
        page = selectedPage.takeUnless { loginRequired || (editing && !busy) || channelId != null },
        // ログイン画面と接続先の設定ではレールを出さない。キャッシュの会話を開いている間は、レールで親のタブを選択中にする。
        section = selectedPage.takeUnless { loginRequired || (editing && !busy) },
        allowRail = !loginRequired && !(editing && !busy),
        dark = dark, language = language,
        onSelect = selectPage,
        label = { key, args -> translateDictionary(dictionary, language, key, args.toMap()) },
    ) { colors ->
        val sessionActions: (@Composable () -> Unit)? = if (restoring) null else {
            {
                Column(Modifier.fillMaxWidth().padding(horizontal = 16.dp),
                    horizontalAlignment = androidx.compose.ui.Alignment.CenterHorizontally) {
                    if (busy) {
                        TextAction("キャンセル", colors, icon = UiIcon.Close, style = TextActionStyle.Plain) { loginJob?.cancel() }
                    } else {
                        (signInError.ifBlank { error }).takeIf(String::isNotEmpty)?.let {
                            Text(it, color = colors.foreground)
                        }
                        retry?.let { retryRestore ->
                            TextAction("再試行", colors, icon = UiIcon.Refresh) {
                                signInError = ""
                                signInDiagnostics = ""
                                showDiagnostics = false
                                retryRestore()
                            }
                        }
                        TextAction(
                            if (client.isBlank()) "接続先を設定" else if (signInError == wifiSignInMessage) "それでも試す" else "ログイン",
                            colors, icon = if (client.isBlank()) UiIcon.Settings else UiIcon.SignIn,
                            style = if (retry == null) TextActionStyle.Primary else TextActionStyle.Plain,
                        ) { if (client.isBlank()) editing = true else submit() }
                        if (client.isNotBlank()) {
                            TextAction("接続先の設定", colors, icon = UiIcon.Settings, style = TextActionStyle.Plain) { editing = true }
                        }
                        if (diagnostics.isNotBlank()) {
                            TextAction("診断ログを見る", colors, icon = UiIcon.Document, style = TextActionStyle.Plain) { showDiagnostics = true }
                        }
                    }
                }
            }
        }
        if (editing && !busy) {
            PageHeader("接続先の設定", colors, onBack = { editing = false })
            Column(Modifier.fillMaxSize().imePadding().verticalScroll(rememberScrollState()).padding(16.dp),
                verticalArrangement = Arrangement.spacedBy(12.dp)) {
                LabeledField("Zoo サーバー URL", server, colors) { server = it }
                LabeledField("OIDC issuer", issuer, colors) { issuer = it }
                LabeledField("Android 用 public client ID", client, colors) { client = it }
                LabeledField("Resource / audience", resource, colors) { resource = it }
                (signInError.ifBlank { error }).takeIf(String::isNotEmpty)?.let { Text(it, color = colors.foreground) }
                if (diagnostics.isNotBlank()) TextAction("診断ログを見る", colors, icon = UiIcon.Document,
                    style = TextActionStyle.Plain) { showDiagnostics = true }
                TextAction(if (signInError == wifiSignInMessage) "それでも試す" else "ログイン", colors, icon = UiIcon.SignIn, enabled = client.isNotBlank() && !restoring, click = submit)
            }
        } else if (loginRequired) {
            LoginRequiredPage(colors) { sessionActions?.invoke() }
        } else {
            if (selectedPage == TopPage.Channels) {
                key(startupAccount) {
                    CachedChannels(
                        startupAccount, channelCache, cachedChannels, channelId, openChannel, closeChannel,
                        language = language, colors = colors, loadImage = loadCachedImage,
                        sessionActions = sessionActions,
                    )
                }
            } else if (selectedPage == TopPage.Notifications) {
                NotificationPage(
                    cachedNotifications, foreground = false, colors, nextCursor = null,
                    loadAvatar = { url -> loadCachedImage(TimelineMedia(url, "", TimelineMediaKind.Image, url = url)) },
                    loadReactions = { emptyList() }, onViewed = {}, onOpen = {}, loadMore = {},
                    loadFailed = false, retry = {}, respond = { _, _, _ -> }, sessionActions = sessionActions,
                )
            } else if (selectedPage != TopPage.Home) {
                Column(Modifier.fillMaxWidth().verticalScroll(rememberScrollState())) {
                    if (!restoring || selectedPage == TopPage.Settings) sessionActions?.invoke()
                    else Text(androidLabel("auth.restoringPage", "ログイン後に表示されます"), Modifier.padding(16.dp), color = colors.secondary)
                }
            } else {
                val posts = remember(startupHome, startupAccount, cachedChannels, language) {
                    val account = startupAccount
                    if (account == null) emptyList() else {
                        val mapper = TimelineEntryMapper(
                            account.server, account.userId,
                            { androidFormatTimestamp(it, "HH:mm", language) },
                            { androidFormatTimestamp(it, "yyyy/MM/dd", language) },
                        )
                        startupHome?.posts.orEmpty().map { row ->
                            val entry = mapper.entry(row, cachedChannels?.users.orEmpty())
                            val normal = entry.media.associateBy(TimelineMedia::key)
                            val restored = startupPostMedia(account.server, row).filter {
                                it.key in normal || it.key.startsWith("saved-media:")
                            }
                            val restoredKeys = restored.map(TimelineMedia::key).toSet()
                            entry.copy(media = restored + entry.media.filterNot { it.key in restoredKeys })
                        }.distinctBy(TimelineItem::entryKey)
                    }
                }
                val startupTimeline = startupHome?.timeline
                val accountKey = startupAccount?.let { (base, userId) -> accountCacheDirectory(context, base, userId).name }
                val scroll = remember(homeScroll, accountKey, startupTimeline) {
                    if (accountKey == null || startupTimeline == null) null else homeScroll.open(accountKey, startupTimeline)
                }
                CompositionLocalProvider(
                    LocalTimelineImage provides loadCachedImage,
                ) {
                    HomePage(
                        AndroidScreen.Home(posts, startupHome?.timeline),
                        colors,
                        dispatch = {},
                        readOnly = true,
                        scroll = scroll ?: rememberLazyListState(),
                        headerState = if (accountKey != null && startupTimeline != null) {
                            homeScroll.header(accountKey, startupTimeline)
                        } else null,
                        sessionActions = sessionActions,
                    )
                }
            }
        }

        if (showDiagnostics && diagnostics.isNotBlank()) {
            AlertDialog(
                onDismissRequest = { showDiagnostics = false },
                title = { Text("ログインの診断ログ") },
                text = {
                    SelectionContainer {
                        Text(diagnostics, Modifier.heightIn(max = 280.dp).verticalScroll(rememberScrollState()))
                    }
                },
                confirmButton = {
                    DialogAction("コピー", UiIcon.Copy) {
                        scope.launch {
                            clipboard.setClipEntry(ClipEntry(ClipData.newPlainText("Zoo", diagnostics)))
                            if (android.os.Build.VERSION.SDK_INT < 33) {
                                Toast.makeText(context, "診断ログをコピーしました", Toast.LENGTH_SHORT).show()
                            }
                        }
                    }
                },
                dismissButton = { DialogAction("閉じる", UiIcon.Close) { showDiagnostics = false } },
            )
        }
    }
}

@Composable
private fun ColumnScope.CachedChannels(
    account: ShareAccount?,
    cache: AndroidChannelCache?,
    saved: CachedChannelList?,
    channelId: String?,
    openChannel: (String) -> Unit,
    closeChannel: () -> Unit,
    language: String,
    colors: AndroidColors,
    loadImage: suspend (TimelineMedia) -> androidx.compose.ui.graphics.ImageBitmap?,
    sessionActions: (@Composable () -> Unit)?,
) {
    val sections = remember(saved, account, language) {
        if (account == null) emptyList() else saved?.sections(account.userId, language).orEmpty()
    }
    if (channelId == null) {
        ChannelPage(AndroidScreen.Channels(sections), colors, { action ->
            if (action is AndroidUiAction.OpenChannel) {
                openChannel(action.id)
            }
        }, readOnly = true, sessionActions = sessionActions)
    } else {
        val selectedChannel = sections.asSequence().flatMap { it.channels.asSequence() }.firstOrNull { it.id == channelId }
        val row = selectedChannel?.let { selected -> saved?.channels?.firstOrNull { it.text("id") == selected.id } }
        val users = saved?.users.orEmpty()
        val translate = LocalAndroidTranslation.current
        val initial = remember(channelId, selectedChannel) {
            AndroidScreen.Conversation(channelId, selectedChannel?.title.orEmpty(), "", emptyList(), InputState())
        }
        val conversation by key(channelId, language) {
            produceState(initial, cache, row, users) {
                if (cache != null && row != null) value = withContext(Dispatchers.IO) {
                    cache.conversation(row, selectedChannel.title, users, language) { translate(it, emptyArray()) }
                }
            }
        }
        CompositionLocalProvider(LocalTimelineImage provides loadImage) {
            ConversationPage(conversation, colors, {}, back = closeChannel, readOnly = true)
        }
    }
}

internal fun startupPostMedia(base: String, entry: Row): List<TimelineMedia> {
    val post = entry.nested("post").ifEmpty { entry }
    val attachments = startupHomeAttachmentRows(entry)
    val remaining = attachments.mapNotNull(::timelineAttachmentMedia).toMutableList()
    // Home publishes the original images and their channel attachments in upload order.
    // Match their shared metadata before associating a description with an attachment.
    val images = post.array("media").rows().mapIndexed { position, row ->
        val original = timelinePostMedia(base, row) ?: TimelineMedia(
            "saved-media:$position", row.text("name").ifBlank { "画像" }, TimelineMediaKind.Image,
            sensitive = row.flag("is_sensitive"), description = row.text("description").ifBlank { null },
        )
        val attachmentId = row.text("url").takeIf { it.startsWith("/api/home/images/") }?.substringAfterLast('/')
        val direct = remaining.indexOfFirst { attachmentId != null && it.attachmentId == attachmentId }
        val index = if (direct >= 0) direct else remaining.indexOfFirst {
            it.name == original.name && it.kind == original.kind &&
                it.imageAspectRatio == original.imageAspectRatio && it.blurhash == original.blurhash
        }
        if (index < 0) original else remaining.removeAt(index).copy(
            description = original.description,
            url = original.url,
            previewUrl = original.previewUrl,
            thumbnailUrl = original.thumbnailUrl,
        )
    }
    return distinctTimelineMedia(images + remaining)
}

private fun wifiNeedsSignIn(context: Context): Boolean {
    val manager = context.getSystemService(ConnectivityManager::class.java) ?: return false
    val network = manager.activeNetwork ?: return false
    return manager.getNetworkCapabilities(network)
        ?.hasCapability(NetworkCapabilities.NET_CAPABILITY_CAPTIVE_PORTAL) == true
}
