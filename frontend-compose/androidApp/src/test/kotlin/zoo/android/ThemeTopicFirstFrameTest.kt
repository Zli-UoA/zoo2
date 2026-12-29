package zoo.android

import android.graphics.Bitmap
import android.graphics.Canvas
import android.view.View
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.runtime.*
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.test.assertIsNotSelected
import androidx.compose.ui.test.assertIsSelected
import androidx.compose.ui.test.click
import androidx.compose.ui.test.performTouchInput
import androidx.compose.ui.test.swipeLeft
import androidx.compose.ui.test.junit4.createEmptyComposeRule
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.performClick
import io.ktor.client.HttpClient
import io.ktor.client.engine.mock.MockEngine
import io.ktor.http.encodedPath
import java.io.File
import java.util.concurrent.atomic.AtomicInteger
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlinx.coroutines.*
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.test.StandardTestDispatcher
import org.junit.Rule
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode
import zoo.*
import zoo.android.phone.AndroidPhoneHost
import zoo.android.ui.*

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35], qualifiers = "ja-rJP-w411dp-h891dp-xhdpi")
@GraphicsMode(GraphicsMode.Mode.NATIVE)
class ThemeTopicFirstFrameTest {
    @get:Rule val ui = createEmptyComposeRule()

    @Test fun incomingShareKeepsTheSheetAtTheSameHeightWhenTheLoginArrives() {
        val controller = Robolectric.buildActivity(ComponentActivity::class.java).setup()
        val activity = controller.get()
        val incoming = IncomingShare("展示会場はこちらです。", emptyList())
        val entry = ShareEntry(activity, { incoming }, {}, { _, _ -> "" }, { _, _, _ -> emptyList() })
        val navigation = NavigationHistory()
        var account by mutableStateOf<ShareAccount?>(null)
        val sections = listOf(ChannelSection("参加中", (1..24).map { ChannelItem("c$it", "展示チーム $it") }))
        var selected: String? = null
        try {
            activity.setContent {
                val picker = entry.rememberPicker(null, account, null, "ja", visible = true, restoring = true,
                    restoreOnReconnect = false, canRestore = true)
                if (account == null) {
                    entry.OfflinePicker(picker, null, navigation, "ja", dark = false, restoring = true, visible = true,
                        isVisible = { true }, isCurrent = { false }, draft = { null }, onDraft = { _, _ -> })
                } else {
                    IncomingShareSheet("ja", incoming, sections, false, false, null, {}, state = picker.list) { selected = it }
                }
            }
            val title = ui.onNodeWithText("共有先")
            val top = title.fetchSemanticsNode().positionInWindow.y
            ui.onNodeWithText("ホーム").assertDoesNotExist()
            ui.runOnIdle { account = ShareAccount("https://offline.test", "me") }
            assertEquals(top, title.fetchSemanticsNode().positionInWindow.y, 1f)
            ui.onNodeWithTag("share-search").assertIsDisplayed()
            ui.onNodeWithText("展示チーム 1").assertIsDisplayed().performClick()
            ui.runOnIdle { assertEquals("c1", selected) }
        } finally {
            controller.pause().stop().destroy()
        }
    }

    @Test fun offlineSettingsOpensCachedChannelsWithUnreadFilterAndJoinedThreads() {
        val controller = Robolectric.buildActivity(ComponentActivity::class.java).setup()
        val activity = controller.get()
        val account = ShareAccount("https://offline.test", "me")
        val config = zoo.Config(account.server, "/api/shapes", account.userId, false)
        val cache = AccountCache(accountCacheDirectory(activity, account.server, account.userId))
        cache.write(shapeCacheKey(config, "channels"),
            """[{"id":"c","channel_name":"offline_team"},{"id":"read","channel_name":"offline_read"}]""")
        cache.write(shapeCacheKey(config, "channel_users"),
            """[{"channel_id":"c","user_id":"me"},{"channel_id":"read","user_id":"me"}]""")
        cache.write(channelReadPositionsCacheKey(config), """{"c":{"timestamp":1,"unread":true},"read":{"timestamp":2,"unread":false}}""")
        val display = DisplayCache(activity, account)
        try {
            display.write(joinedThreadsCacheKey,
                encodeJoinedThreads(listOf(JoinedThread("thread", "c", "", 17))))
            val startup = StartupChannels(activity, account, zoo.crypto.AndroidCachedMessages)
            val tabs = NavigationTabs(hidden = (TopPage.entries - TopPage.Settings).toSet())
            var page by mutableStateOf(tabs.initial())
            val scroll = HomeScrollState()
            val navigation = NavigationHistory("/")
            activity.setContent {
                CompositionLocalProvider(LocalNavigationTabs provides tabs) {
                    SignInRoute(false, "ja", false, null, page, { page = it }, navigation.channelId,
                        { action ->
                            when (action) {
                                is AndroidUiAction.OpenChannelThread -> navigation.openChannelThread(action.channelId, action.threadId)
                                AndroidUiAction.Back -> navigation.back()
                                else -> Unit
                            }
                        },
                        InputState(), emptyList(), "", GlobalSearchType.entries.first(), emptyMap(), {},
                        "", scroll, startup, null, {}, "", { _, _ -> }, threadId = navigation.thread)
                }
            }
            ui.onNodeWithText("チャンネル").performClick()
            ui.onNodeWithText("offline_team").assertIsDisplayed()
            ui.onNodeWithText("offline_read").assertIsDisplayed()
            ui.onNodeWithText("17").assertIsDisplayed()
            ui.onNodeWithTag("channel-unread-only").performClick()
            ui.onNodeWithText("offline_read").assertDoesNotExist()
            ui.onNodeWithText("offline_team").assertIsDisplayed()
            ui.onNodeWithText("17").performClick()
            ui.onNodeWithText("オフラインです").assertIsDisplayed()
            ui.onNodeWithText("スレッド").assertIsDisplayed()
            ui.onNodeWithText("# offline_team").assertIsDisplayed()
            ui.onNodeWithTag("channel-unread-only").assertDoesNotExist()
            assertEquals("thread", linkedThread(navigation.current.path))
        } finally {
            try { controller.pause().stop().destroy() }
            finally { display.db.close(erase = false) }
        }
    }

    @Test fun offlineRestoreHandoffAndResumeKeepTheFolderBeforeAnyResponse() {
        val controller = Robolectric.buildActivity(ComponentActivity::class.java)
        controller.get().setTheme(android.R.style.Theme_Material_Light_NoActionBar)
        val activity = controller.setup().get()
        val account = ShareAccount("https://folders.test", "me")
        val config = zoo.Config(account.server, "/api/shapes", account.userId, false)
        val cache = AccountCache(accountCacheDirectory(activity, account.server, account.userId))
        cache.write(shapeCacheKey(config, "channels"), """[{"id":"c","channel_name":"dev_api"}]""")
        cache.write(shapeCacheKey(config, "channel_users"), """[{"id":"m","channel_id":"c","user_id":"me"}]""")
        // 更新前のアプリで閉じたフォルダを引き継ぐ。
        cache.write("zoo-compose:theme-topics:v1:https://folders.test:me", """{"topics":[{"prefix":"dev_","name":"開発部"}]}""")
        activity.getSharedPreferences("preferences", 0).edit()
            .putStringSet(themeTopicFolderPreferenceKey(account.server, account.userId), setOf("dev_")).commit()
        val startup = StartupChannels(activity, account, zoo.crypto.AndroidCachedMessages)
        val requests = AtomicInteger()
        val cancelled = AtomicInteger()
        val http = HttpClient(MockEngine {
            if (it.url.encodedPath != "/api/workspace/theme-topics") awaitCancellation()
            requests.incrementAndGet()
            try { awaitCancellation() } finally { cancelled.incrementAndGet() }
        })
        val platform = AndroidPlatform(activity, http, DeviceAuth(http), account.server, account.userId,
            {}, SessionScreens<ActivityActions>().apply { attach(testActivityActions(activity), calls = true) },
            unexpectedKeywordRpc, folders = startup.folders, startupPins = startup.saved.pins)
        val transport = object : Platform by platform {
            override suspend fun headers() = emptyMap<String, String>()
        }
        // Shape の非同期復元もネットワーク応答も進めず、最初の表示だけを観測する。
        val scope = CoroutineScope(SupervisorJob() + StandardTestDispatcher())
        val session = Session(startup.repository(config, transport, http, scope), scope, platform.env)
        val phone = AndroidPhoneHost(activity, session, http) {}
        val homeScroll = HomeScrollState()
        val registry = ThemeTopicRegistry(CoroutineScope(scope.coroutineContext + Dispatchers.Main.immediate),
            session.api, platform.folders, MutableStateFlow(0L))
        val shareList = ShareDestinationListState()
        var loaded by mutableStateOf<StartupChannels?>(null)
        var restoring by mutableStateOf(true)
        var connected by mutableStateOf(false)
        var renderedConnected = false
        fun frame(open: Boolean) {
            ui.mainClock.advanceTimeByFrame()
            ui.onNodeWithText("開発部").assertIsDisplayed()
            assertEquals(connected, renderedConnected)
            if (open) ui.onNodeWithText("dev_api").assertIsDisplayed()
            else ui.onNodeWithText("dev_api").assertDoesNotExist()
        }
        try {
            ui.mainClock.autoAdvance = false
            activity.setContent {
                SessionTranslation(session) {
                    if (connected) {
                        SideEffect { renderedConnected = true }
                        ConnectedScreens(session, platform, phone.controller, registry, {}, {},
                            navigation = remember { NavigationHistory("/") }, homeScroll = homeScroll, shareList = shareList)
                    } else {
                        SignInRoute(false, "ja", restoring, null, TopPage.Channels, {}, null, {},
                            InputState(), emptyList(), "", GlobalSearchType.entries.first(), emptyMap(), {},
                            "", homeScroll, loaded, null, {}, "", { _, _ -> })
                    }
                }
            }
            // 端末からの復元が遅い間に空の ChannelPage を先に描かない。
            ui.mainClock.advanceTimeBy(100)
            ui.onNodeWithTag("channel-unread-only").assertDoesNotExist()
            ui.runOnIdle {
                loaded = startup
                androidx.compose.runtime.snapshots.Snapshot.sendApplyNotifications()
            }
            frame(false)
            val threads = ui.onNodeWithTag("channel-filter-JoinedThreads")
            threads.assertIsNotEnabled().performTouchInput { click() }.assertIsNotSelected()
            ui.onNodeWithTag("channel-list").performTouchInput { swipeLeft() }
            ui.onNodeWithTag("channel-filter-All").assertIsSelected()
            ui.onNodeWithText("表示できる参加中のスレッドはありません").assertDoesNotExist()
            ui.runOnIdle { restoring = false }
            frame(false)
            assertEquals(0, requests.get())
            ui.onNodeWithText("開発部").performClick()
            frame(true)
            ui.onNodeWithText("自分（メモ）").assertDoesNotExist()
            ui.runOnIdle {
                connected = true
                androidx.compose.runtime.snapshots.Snapshot.sendApplyNotifications()
            }
            frame(true)
            ui.onNodeWithText("自分（メモ）").assertIsDisplayed()
            threads.assertIsNotEnabled()
            ui.onNodeWithTag("channel-filter-All").assertIsSelected()
            ui.waitUntil(5000) { ui.mainClock.advanceTimeByFrame(); requests.get() == 1 }
            ui.mainClock.advanceTimeBy(300)
            ui.runOnIdle {
                val view = activity.findViewById<View>(android.R.id.content)
                val bitmap = Bitmap.createBitmap(view.width, view.height, Bitmap.Config.ARGB_8888)
                try {
                    view.draw(Canvas(bitmap))
                    val output = File("build/reports/ui").apply { mkdirs() }
                    output.resolve("channels-connected-cached-light.png").outputStream().use { check(bitmap.compress(Bitmap.CompressFormat.PNG, 100, it)) }
                } finally {
                    bitmap.recycle()
                }
            }
            ui.onNodeWithText("開発部").performClick()
            frame(false)
            ui.runOnIdle { platform.visible(false) }
            ui.waitUntil(5000) { ui.mainClock.advanceTimeByFrame(); cancelled.get() == 1 }
            ui.runOnIdle { platform.visible(true) }
            frame(false)
            ui.waitUntil(5000) { ui.mainClock.advanceTimeByFrame(); requests.get() == 2 }
            assertFalse(AccountFolders(activity, account).expansion.isOpen("dev_"))
        } finally {
            controller.pause().stop().destroy()
            phone.close()
            scope.cancel()
            http.close()
        }
    }
}
