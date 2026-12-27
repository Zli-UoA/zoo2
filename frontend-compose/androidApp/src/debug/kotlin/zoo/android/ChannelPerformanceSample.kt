package zoo.android

import android.content.Context
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.os.Build
import android.os.Trace
import android.util.Log
import androidx.activity.ComponentActivity
import androidx.activity.SystemBarStyle
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.produceState
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.graphics.asImageBitmap
import io.ktor.client.HttpClient
import io.ktor.client.engine.okhttp.OkHttp
import okhttp3.Protocol
import okhttp3.Response
import okhttp3.ResponseBody.Companion.toResponseBody
import zoo.Session
import zoo.Repository
import zoo.SavedHome
import zoo.android.phone.AndroidPhoneHost
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.awaitCancellation
import androidx.lifecycle.lifecycleScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.JsonArray
import zoo.Config
import zoo.ConversationViewport
import zoo.PreviewData
import zoo.Row
import zoo.android.ui.*
import zoo.obj
import zoo.shapeCacheKey
import zoo.text

/** An isolated, local-only dataset for comparing the same navigation on two builds. */
internal fun ComponentActivity.showChannelPerformanceSample(
    seed: Boolean,
    rich: Boolean,
    delayMillis: Long,
    prepared: Boolean,
    connected: Boolean,
    homePosts: Int,
) {
    val account = ShareAccount("https://channel-performance.invalid", "viewer")
    val fixture = ChannelPerformanceData(this, account)
    if (seed) {
        lifecycleScope.launch {
            withContext(Dispatchers.IO) { fixture.seed() }
            Log.i(ChannelPerformanceLog, "seeded")
            finish()
        }
        return
    }

    val clear = android.graphics.Color.TRANSPARENT
    enableEdgeToEdge(statusBarStyle = SystemBarStyle.light(clear, clear), navigationBarStyle = SystemBarStyle.light(clear, clear))
    if (connected) {
        showConnectedChannelPerformanceSample(fixture, account, homePosts)
        return
    }
    setContent {
        val nav = remember { NavigationHistory("/") }
        var conversation by remember { mutableStateOf<AndroidScreen.Conversation?>(null) }
        var thread by remember { mutableStateOf<AndroidScreen.Thread?>(null) }
        val channelId = nav.channelId
        val threadId = nav.thread
        val route = nav.current.path
        val preparedWindows by produceState<PreparedWindows?>(null, prepared) {
            if (prepared) {
                value = withContext(Dispatchers.IO) {
                    PreparedWindows(fixture.conversation(rich), fixture.thread(LastExhibitMessage, rich))
                }
                markChannelSample("sample-ready")
            }
        }
        val savedPreviews = remember(rich) {
            if (rich) mapOf(ExhibitLink to PreviewData("展示案内", "展示室の地図", "", "", "展示室"))
            else emptyMap()
        }
        val imageLoader: suspend (TimelineMedia) -> androidx.compose.ui.graphics.ImageBitmap? = remember(rich) {
            { media ->
                if (!rich || media.url != ExhibitImage) null else withContext(Dispatchers.IO) {
                    delay(120)
                    BitmapFactory.decodeByteArray(exhibitImageBytes, 0, exhibitImageBytes.size).asImageBitmap()
                }
            }
        }
        LaunchedEffect(channelId, preparedWindows) {
            if (channelId == null) conversation = null
            else if (prepared && preparedWindows == null) return@LaunchedEffect
            else conversation = withContext(Dispatchers.IO) {
                delay(delayMillis)
                measureChannelSample("channel-window") { preparedWindows?.conversation ?: fixture.conversation(rich) }
            }.let { page ->
                var reported = false
                page.copy(onViewport = {
                    if (!reported) {
                        reported = true
                        markChannelSample("channel-positioned")
                        if (it.followTail) markChannelSample("channel-tail")
                        markSampleFrame("channel-frame")
                    }
                    page.onViewport?.invoke(it)
                })
            }
        }
        LaunchedEffect(threadId, preparedWindows) {
            if (threadId == null) thread = null
            else if (prepared && preparedWindows == null) return@LaunchedEffect
            else thread = withContext(Dispatchers.IO) {
                delay(delayMillis)
                measureChannelSample("thread-window") {
                    preparedWindows?.thread?.takeIf { threadId == LastExhibitMessage } ?: fixture.thread(threadId, rich)
                }
            }.let { page ->
                var reported = false
                page.copy(onViewport = {
                    if (!reported) {
                        reported = true
                        markChannelSample("thread-positioned")
                        markSampleFrame("thread-frame")
                    }
                    page.onViewport?.invoke(it)
                })
            }
        }
        val screen = when {
            route == "/settings/detail" -> fixture.settingsDetail
            route == "/settings" -> fixture.settings
            threadId != null -> thread ?: AndroidScreen.OpeningConversation("thread:$threadId", fixture.name, true)
            channelId != null -> conversation ?: AndroidScreen.OpeningConversation("channel:$channelId", fixture.name, true)
            else -> fixture.list
        }
        fun back() {
            markChannelSample("back:$route:${threadId != null}")
            if (threadId != null) nav.thread = null
            else nav.back()
        }
        val gesture = ScreenBackHandler(nav, null, false, interceptBack = false, reducedMotion = false, back = ::back)
        CompositionLocalProvider(LocalSavedLinkPreviews provides savedPreviews, LocalTimelineImage provides imageLoader) {
            AndroidScreens(screen, dark = false, foreground = true, language = "ja", backGesture = gesture,
                backPreview = {
                    when {
                        threadId != null -> conversation
                        channelId != null -> fixture.list
                        route == "/settings/detail" -> fixture.settings
                        else -> null
                    }
                },
                dispatch = { action ->
                    when (action) {
                        is AndroidUiAction.OpenChannel -> {
                            markChannelSample("open-channel")
                            nav.navigate("/channels/${action.id}")
                        }
                        is AndroidUiAction.OpenThread -> {
                            markChannelSample("open-thread")
                            nav.thread = action.id
                        }
                        is AndroidUiAction.Navigate -> {
                            nav.reset(if (action.page == TopPage.Settings) "/settings" else "/")
                        }
                        is AndroidUiAction.OpenSetting -> {
                            markChannelSample("open-settings")
                            nav.navigate("/settings/detail")
                        }
                        AndroidUiAction.Back -> back()
                        else -> Unit
                    }
                }) { _, _ -> }
        }
    }
}

/** Runs the production connected host with an isolated account and transport. */
private fun ComponentActivity.showConnectedChannelPerformanceSample(
    fixture: ChannelPerformanceData,
    account: ShareAccount,
    homePosts: Int,
) {
    val http = HttpClient(OkHttp) {
        engine {
            config {
                addInterceptor { chain ->
                    Response.Builder()
                        .request(chain.request())
                        .protocol(Protocol.HTTP_1_1)
                        .code(503)
                        .message("Sample endpoint unavailable")
                        .body("".toResponseBody())
                        .build()
                }
            }
        }
    }
    val config = Config(account.server, "/api/shapes", account.userId, false)
    val screens = SessionScreens<ActivityActions>()
    val actions = ActivityActions(this, { emptyList() }, {}, { true }, { _, _, _ -> }, {}, {})
    screens.attach(actions, calls = true)
    screens.update(actions, visible = true, resumed = true)
    val platform = AndroidPlatform(applicationContext, http, DeviceAuth(http), config.apiBaseUrl, config.userId, {}, screens)
    platform.online(true)
    val repository = Repository(config, platform, http, lifecycleScope, synchronize = false,
        initialChannels = listOf(fixture.channel),
        initialMembers = listOf(obj("id" to "exhibit-member", "channel_id" to fixture.channel.text("id"), "user_id" to account.userId)))
    val session = Session(repository, lifecycleScope, platform.env)
    val phone = AndroidPhoneHost(this, session, http) {}
    val topics = ThemeTopicRegistry(lifecycleScope, session.api, platform.folders, MutableStateFlow(0L))
    val navigation = NavigationHistory("/")
    val home = HomeScrollState()
    val share = ShareDestinationListState()
    val savedHome = SavedHomeDisplay("home", SavedHome("home", (1..homePosts).map { index ->
        obj("id" to "post-$index", "content" to "展示 $index。**搬入**と [案内](https://exhibits.invalid/floor-plan)。",
            "visibility" to "public", "user_id" to account.userId, "user_name" to "展示委員")
    }), emptyMap())
    lifecycleScope.launch {
        try {
            awaitCancellation()
        } finally {
            phone.close()
            session.close()
            http.close()
        }
    }
    setContent {
        SessionTranslation(session) {
            ConnectedScreens(session, platform, phone.controller, topics, {}, {}, savedHomeDisplay = savedHome,
                homeScroll = home, shareList = share, navigation = navigation)
        }
    }
}

private data class PreparedWindows(val conversation: AndroidScreen.Conversation, val thread: AndroidScreen.Thread)
private const val LastExhibitMessage = "message-80"
private const val ChannelPerformanceLog = "ZooChannelPerf"
private const val ExhibitLink = "https://channel-performance.invalid/floor-plan"
private const val ExhibitImage = "https://channel-performance.invalid/floor-plan.png"
private val exhibitImageBytes by lazy {
    val image = Bitmap.createBitmap(400, 225, Bitmap.Config.ARGB_8888)
    try {
        image.eraseColor(android.graphics.Color.rgb(232, 186, 97))
        java.io.ByteArrayOutputStream().use { output ->
            image.compress(Bitmap.CompressFormat.PNG, 100, output)
            output.toByteArray()
        }
    } finally {
        image.recycle()
    }
}
internal fun markChannelSample(name: String) = Log.i(ChannelPerformanceLog, "$name ${System.nanoTime()}")

private fun ComponentActivity.markSampleFrame(name: String) {
    if (Build.VERSION.SDK_INT >= 29) {
        window.decorView.viewTreeObserver.registerFrameCommitCallback { markChannelSample(name) }
    }
}

private inline fun <T> measureChannelSample(name: String, read: () -> T): T {
    val started = System.nanoTime()
    Trace.beginSection(name)
    try {
        return read()
    } finally {
        Trace.endSection()
        Log.i(ChannelPerformanceLog, "$name $started ${System.nanoTime()}")
    }
}

private class ChannelPerformanceData(private val context: Context, private val account: ShareAccount) {
    val name = "試作展示室"
    private val id = "sample-exhibits"
    val channel = obj("id" to id, "channel_name" to name, "description" to "展示用の試作品と進捗",
        "is_dm" to false, "is_private" to false, "encrypted" to false)
    private val cache by lazy { AndroidChannelCache(context, account) }
    private val translate by lazy { context.localeText("ja") }
    val list = AndroidScreen.Channels(listOf(ChannelSection("参加中", listOf(ChannelItem(id, name)))))
    val settings = AndroidScreen.Settings(listOf(SettingsGroup("表示", listOf(
        SettingsEntry.Destination("sample-display", "表示と操作", categoryIcon = UiIcon.Settings),
    ))))
    val settingsDetail = AndroidScreen.SettingsDetail("表示と操作", listOf(SettingsGroup("画面", listOf(
        SettingsEntry.Toggle("sample-motion", "動きを抑える", false),
        SettingsEntry.Toggle("sample-theme", "ダークテーマ", false),
    ))), settingsId = "sample-display")

    fun conversation(rich: Boolean) = cache.conversation(channel, name, emptyMap(), "ja", translate = translate)
        .let { if (rich) it.copy(entries = withMedia(it.entries)) else it }

    fun thread(root: String, rich: Boolean) = checkNotNull(cache.thread(channel, root, name, emptyMap(), "ja", translate = translate))
        .let { if (rich) it.copy(replies = withMedia(it.replies)) else it }

    private fun withMedia(entries: List<TimelineItem>): List<TimelineItem> = entries.mapIndexed { index, entry ->
        when (index) {
            entries.lastIndex - 2 -> entry.copy(media = listOf(
                TimelineMedia("sample-image", "会場の地図", TimelineMediaKind.Image,
                    url = ExhibitImage, imageAspectRatio = 16f / 9f),
            ))
            entries.lastIndex - 1 -> entry.copy(link = ExhibitLink)
            else -> entry
        }
    }

    fun seed() {
        val store = DisplayCache(context, account)
        val config = Config(account.server, "/api/shapes", account.userId, false)
        store.write(shapeCacheKey(config, "channels"), JsonArray(listOf(channel)).toString())
        val epoch = checkNotNull(store.db.transaction { generation(id) })
        val messages = (1..80).map { index -> message("message-$index", index) }
        // Each visible parent can open the same-sized saved replies window.
        val tail = ConversationViewport(null, 0, true)
        check(store.writeConversation(id, ConversationSlot.Main, epoch, JsonArray(messages).toString(), tail))
        for (root in messages.takeLast(20)) {
            val rootId = root.text("id")
            val replies = (1..24).map { index -> message("$rootId-reply-$index", index, rootId) }
            check(store.writeConversation(id, ConversationSlot.Replies(rootId), epoch,
                JsonArray(listOf(root) + replies).toString(), null))
        }
    }

    private fun message(messageId: String, index: Int, parent: String? = null): Row {
        val author = if (index % 2 == 0) "あおい" else "はる"
        return obj(
            "id" to messageId, "channel_id" to id, "parent_id" to parent,
            "user_id" to author, "user_name" to author,
            "created_at" to "2026-04-10T10:${(index / 2).toString().padStart(2, '0')}:${index % 2}0Z",
            "content" to if (parent == null) "展示メモ $index。案内カードと照明の位置を確認しました。"
                else "返信 $index。次の展示の準備に反映します。",
        )
    }
}
