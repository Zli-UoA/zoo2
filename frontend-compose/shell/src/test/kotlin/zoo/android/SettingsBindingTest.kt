package zoo.android

import android.graphics.Bitmap
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.runtime.SideEffect
import androidx.compose.runtime.mutableStateOf
import android.view.View
import androidx.core.view.drawToBitmap
import androidx.compose.ui.test.*
import java.io.File
import androidx.compose.ui.test.junit4.v2.createEmptyComposeRule
import io.ktor.client.HttpClient
import io.ktor.client.engine.mock.*
import io.ktor.http.*
import java.util.concurrent.CopyOnWriteArrayList
import kotlin.test.*
import kotlinx.coroutines.*
import org.junit.Rule
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode
import zoo.Platform
import zoo.KeywordChange
import zoo.NotificationKeyword
import zoo.Repository
import zoo.Session
import zoo.android.phone.AndroidPhoneHost
import zoo.android.ui.*

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class SettingsBindingTest {
    @get:Rule val ui = createEmptyComposeRule()
    private val activity = Robolectric.buildActivity(ComponentActivity::class.java)
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
    private val requests = CopyOnWriteArrayList<String>()
    private val release = CompletableDeferred<Unit>()
    private val cancelled = CompletableDeferred<Unit>()
    private val http = HttpClient(MockEngine { request ->
        if (request.url.encodedPath in setOf("/api/sip/lines", "/api/shapes/call_invites")) return@MockEngine respondError(HttpStatusCode.NotFound)
        requests.add(request.method.value + " " + request.url.encodedPath)
        val body = when (request.url.encodedPath) {
            "/api/activitypub/profile" -> {
                if (requests.size == 1) try { release.await() } finally { cancelled.complete(Unit) }
                """{"display_name":"Haru","summary":"Bio"}"""
            }
            "/api/users/me/preferences" -> """{"search_engine":"duckduckgo"}"""
            else -> error("Unexpected request")
        }
        respond(body, headers = headersOf(HttpHeaders.ContentType, "application/json"))
    })
    private lateinit var platform: AndroidPlatform
    private lateinit var phone: AndroidPhoneHost
    private lateinit var session: Session
    private val navigation = NavigationHistory("/settings")
    private lateinit var state: ConnectedScreenState
    private lateinit var binding: SettingsBinding
    private var requestedNotifications = 0

    private fun open(
        overlay: String,
        renderDark: (() -> Boolean)? = null,
        keywords: suspend (KeywordChange?) -> List<NotificationKeyword> = { error("Unexpected keyword request") },
    ) {
        val config = zoo.Config("https://settings.test", "/api/shapes", "me", false)
        platform = testAndroidPlatform(activity.setup().get(), http, config)
        platform.online(true)
        val transport = object : Platform by platform {
            override suspend fun headers() = emptyMap<String, String>()
            override suspend fun notificationKeywords(change: KeywordChange?) = keywords(change)
        }
        session = Session(Repository(config, transport, http, scope, synchronize = false), scope, platform.env)
        phone = AndroidPhoneHost(activity.get(), session, http) {}
        state = ConnectedScreenState(session, platform, phone.controller, navigation = navigation)
        state.overlay = overlay
        activity.get().setContent {
            val current = rememberSettingsBinding(session, state, platform, navigation.environment(platform.env),
                "/settings", 0, null, { state.overlay = settingsParent(state.overlay) }, { requestedNotifications++ })!!
            SideEffect { binding = current }
            if (renderDark != null) SessionTranslation(session) {
                AndroidScreens(current.screen, renderDark(), true, language = "ja",
                    dispatch = { current.dispatch(it, current.screen) }) { _, _ -> }
            }
        }
        ui.waitForIdle()
    }

    private fun dispatch(action: AndroidUiAction) {
        ui.runOnIdle { binding.dispatch(action, binding.screen) }
        ui.waitForIdle()
    }

    @AfterTest fun close() {
        release.complete(Unit)
        activity.pause().stop().destroy()
        state.close()
        phone.close()
        session.close()
        platform.close()
        scope.cancel()
        http.close()
    }

    @Test fun hiddenVisitCancelsReadsAndOldCallbacksCannotSubmitToReopenedProfile() {
        navigation.visible = false
        open("public-profile")
        assertTrue(requests.isEmpty())
        ui.runOnIdle { navigation.visible = true }
        ui.waitUntil(5000) { ui.waitForIdle(); requests.size == 1 }
        val previous = binding
        ui.runOnIdle { navigation.visible = false }
        ui.waitUntil(5000) { ui.waitForIdle(); cancelled.isCompleted }
        ui.runOnIdle { state.overlay = "account" }
        ui.waitForIdle()
        ui.runOnIdle { navigation.visible = true }
        dispatch(AndroidUiAction.OpenSetting("public-profile"))
        ui.waitUntil(5000) { ui.waitForIdle(); (binding.screen as? AndroidScreen.EditChannel)?.canSubmit == true }
        ui.runOnIdle {
            previous.dispatch(AndroidUiAction.ChannelNameChanged("old"), previous.screen)
            previous.dispatch(AndroidUiAction.SubmitChannel, previous.screen)
        }
        ui.waitForIdle()
        assertEquals("Haru", (binding.screen as AndroidScreen.EditChannel).name)
        // アカウントの一覧は本人の在席の設定（GET /api/users/me/profile）を読み直すことがあるので、公開プロフィールの取得だけを見る。
        assertEquals(listOf("GET /api/activitypub/profile", "GET /api/activitypub/profile"),
            requests.filter { "/api/activitypub/" in it })
    }

    @Test fun keywordFailureKeepsTheVisibleListButDenialRemovesItImmediately() {
        var call = 0
        val word = NotificationKeyword("勉強会", true)
        open("notification-keywords") {
            when (++call) {
                1 -> listOf(word)
                2 -> throw zoo.ApiException(503)
                else -> throw zoo.ApiException(403)
            }
        }
        fun editor() = (binding.screen as AndroidScreen.SettingsDetail).keywords!!
        ui.waitUntil(5_000) { ui.waitForIdle(); editor().enabled }
        dispatch(AndroidUiAction.EditKeywords(KeywordAction.Reload))
        ui.waitUntil(5_000) { ui.waitForIdle(); editor().failed }
        assertEquals(listOf(word), editor().entries)
        dispatch(AndroidUiAction.EditKeywords(KeywordAction.Reload))
        ui.waitUntil(5_000) { ui.waitForIdle(); call == 3 && !editor().busy }
        assertNull(editor().entries)
        assertFalse(editor().enabled)
    }

    @Test fun keywordActionsBelongToTheCurrentVisitAndRefreshAfterOtherDevicesChangeSettings() {
        val calls = mutableListOf<KeywordChange?>()
        val word = NotificationKeyword("勉強会", true)
        val changed = word.copy(inAppOnly = false)
        var remote = emptyList<NotificationKeyword>()
        open("notifications") { change ->
            calls += change
            if (change is KeywordChange.Add) release.await()
            remote = when (change) {
                null -> remote
                is KeywordChange.Add -> listOf(change.value)
                is KeywordChange.SetDelivery -> listOf(change.value)
                is KeywordChange.Remove -> emptyList()
            }
            remote
        }
        assertTrue(calls.isEmpty())
        val enter = AndroidUiAction.OpenSetting("notification-keywords")
        dispatch(enter)
        fun editor() = (binding.screen as AndroidScreen.SettingsDetail).keywords!!
        fun edit(action: KeywordAction) = dispatch(AndroidUiAction.EditKeywords(action))
        ui.waitUntil(5000) { ui.waitForIdle(); editor().enabled }
        edit(KeywordAction.Draft(word.copy(word = " 勉強会 ")))
        assertTrue(editor().canAdd)
        val old = binding
        edit(KeywordAction.Save(KeywordChange.Add(word)))
        assertTrue(editor().busy)
        edit(KeywordAction.Save(KeywordChange.Add(word)))
        dispatch(AndroidUiAction.Back)
        assertEquals("notifications", state.overlay)
        dispatch(enter)
        ui.runOnIdle { release.complete(Unit) }
        ui.waitUntil(5000) { ui.waitForIdle(); editor().entries == listOf(word) }
        ui.runOnIdle { old.dispatch(AndroidUiAction.EditKeywords(KeywordAction.Save(KeywordChange.Remove(word.word))), old.screen) }
        edit(KeywordAction.Save(KeywordChange.SetDelivery(changed)))
        ui.waitUntil(5000) { ui.waitForIdle(); editor().entries == listOf(changed) }
        edit(KeywordAction.Save(KeywordChange.Remove(word.word)))
        ui.waitUntil(5000) { ui.waitForIdle(); editor().entries?.isEmpty() == true }
        assertEquals(listOf(null, KeywordChange.Add(word), null, KeywordChange.SetDelivery(changed),
            KeywordChange.Remove(word.word)), calls)
        ui.runOnIdle { navigation.visible = false }
        ui.waitForIdle()
        remote = listOf(changed)
        ui.runOnIdle { navigation.visible = true }
        ui.waitUntil(5000) { ui.waitForIdle(); editor().entries == remote }
        assertEquals(6, calls.size)
    }

    @Test
    @Config(qualifiers = "ja-rJP-w400dp-h920dp-xhdpi")
    @GraphicsMode(GraphicsMode.Mode.NATIVE)
    fun keywordScreenUsesTheAccountEntriesAndDispatchesTheSelectedRemoval() {
        val dark = mutableStateOf(false)
        val entries = mutableListOf(NotificationKeyword("勉強会", false), NotificationKeyword("リリース", true))
        val calls = mutableListOf<KeywordChange?>()
        open("notifications", { dark.value }) { change ->
            calls += change
            if (change is KeywordChange.Remove) entries.removeAll { it.word == change.word }
            entries.toList()
        }
        ui.onNodeWithText("キーワード通知").performScrollTo().performClick()
        ui.waitUntil(5000) { ui.waitForIdle(); (binding.screen as? AndroidScreen.SettingsDetail)?.keywords?.enabled == true }
        ui.onNodeWithText("勉強会").assertIsDisplayed()
        val directory = File(System.getProperty("zoo.uiScreenshotDir") ?: "build/reports/ui").apply { mkdirs() }
        for (theme in listOf("light", "dark")) {
            ui.runOnIdle { dark.value = theme == "dark" }
            val bitmap = ui.runOnIdle { activity.get().findViewById<View>(android.R.id.content).drawToBitmap() }
            directory.resolve("settings-keywords-connected-$theme.png").outputStream().use {
                check(bitmap.compress(Bitmap.CompressFormat.PNG, 100, it))
            }
        }
        ui.onNode(hasSetTextAction()).performTextInput("Zoo2Dev")
        ui.onNodeWithContentDescription("端末通知").assertIsOn().performClick().assertIsOff()
        ui.onNode(hasSetTextAction()).assertTextEquals("Zoo2Dev")
        ui.onNodeWithContentDescription("勉強会 · 端末通知").assertIsOn()
        ui.onNodeWithContentDescription("リリース · 端末通知").assertIsOff()
        ui.onNodeWithContentDescription("リリース · 削除").performScrollTo().performClick()
        ui.waitUntil(5000) { ui.waitForIdle(); calls.size == 2 }
        ui.onNodeWithText("リリース").assertDoesNotExist()
        assertEquals(listOf<KeywordChange?>(null, KeywordChange.Remove("リリース")), calls)
    }

    @Test fun foregroundDuringSaveReadsTheLatestAccountListOnceAfterSaving() {
        val saved = NotificationKeyword("Zoo", false)
        val remote = NotificationKeyword("別端末", true)
        val calls = mutableListOf<KeywordChange?>()
        open("notification-keywords") { change ->
            calls += change
            when {
                change != null -> { release.await(); listOf(saved) }
                calls.size == 1 -> emptyList()
                else -> listOf(remote)
            }
        }
        fun editor() = (binding.screen as AndroidScreen.SettingsDetail).keywords!!
        ui.waitUntil(5000) { ui.waitForIdle(); editor().enabled }
        dispatch(AndroidUiAction.EditKeywords(KeywordAction.Draft(saved)))
        dispatch(AndroidUiAction.EditKeywords(KeywordAction.Save(KeywordChange.Add(saved))))
        repeat(2) {
            ui.runOnIdle { navigation.visible = false }
            ui.waitForIdle()
            ui.runOnIdle { navigation.visible = true }
            ui.waitForIdle()
        }
        assertEquals(2, calls.size)
        ui.runOnIdle { release.complete(Unit) }
        ui.waitUntil(5000) { ui.waitForIdle(); editor().enabled }
        assertEquals(listOf(remote), editor().entries)
        assertEquals(listOf<KeywordChange?>(null, KeywordChange.Add(saved), null), calls)
    }

    @Test fun devicePreferencesAndShortcutsFollowTheCurrentPage() {
        open("display")
        dispatch(AndroidUiAction.OpenSetting("language"))
        dispatch(AndroidUiAction.OpenSetting("locale:en"))
        assertEquals("en", platform.savedLocale)
        dispatch(AndroidUiAction.OpenSetting("locale:system"))
        assertNull(platform.savedLocale)
        dispatch(AndroidUiAction.Back)
        dispatch(AndroidUiAction.OpenSetting("navigation-tabs"))
        val tabs = platform.tabs.toggle(TopPage.Home)
        dispatch(AndroidUiAction.SaveTabs(tabs))
        dispatch(AndroidUiAction.Back)
        dispatch(AndroidUiAction.SaveTabs(NavigationTabs()))
        assertEquals(tabs, platform.tabs)
        dispatch(AndroidUiAction.Back)
        dispatch(AndroidUiAction.OpenSetting("notifications"))
        dispatch(AndroidUiAction.OpenSetting("os-notifications"))
        assertEquals(1, requestedNotifications)
        dispatch(AndroidUiAction.Back)
        dispatch(AndroidUiAction.OpenSetting("os-notifications"))
        assertEquals(1, requestedNotifications)
        dispatch(AndroidUiAction.OpenSetting("labs"))
        val translate = !platform.messageTranslationEnabled
        dispatch(AndroidUiAction.Toggle("messageTranslation", translate))
        assertEquals(translate, platform.messageTranslationEnabled)
        dispatch(AndroidUiAction.Back)
        dispatch(AndroidUiAction.OpenSetting("device"))
        dispatch(AndroidUiAction.OpenSetting("navigation-cache"))
        dispatch(AndroidUiAction.OpenSetting("navigation-cache:4"))
        assertEquals(4, platform.navigationCacheLimit)
        dispatch(AndroidUiAction.Back)
        dispatch(AndroidUiAction.OpenSetting("attachment-cache"))
        dispatch(AndroidUiAction.OpenSetting("attachment-cache:128"))
        ui.waitUntil(5000) { ui.waitForIdle(); platform.attachmentCacheSizeMiB == 128 }
        dispatch(AndroidUiAction.Back)
        dispatch(AndroidUiAction.Back)
        dispatch(AndroidUiAction.OpenSetting("open-tab:Home"))
        assertEquals("/home", navigation.environment(platform.env).path)
        assertTrue(requests.isEmpty())
    }

    @Test fun messageTranslationInLabsDefaultsToOffAndIsSavedPerAccount() {
        open("labs")
        val screen = binding.screen as AndroidScreen.SettingsDetail
        val option = screen.groups.flatMap { it.entries }.filterIsInstance<SettingsEntry.Toggle>()
            .single { it.id == "messageTranslation" }
        assertFalse(option.enabled)
        dispatch(AndroidUiAction.Toggle(option.id, true))
        fun savedTranslationEnabled(account: zoo.Config): Boolean {
            val reopened = testAndroidPlatform(activity.get(), http, account)
            return try {
                reopened.messageTranslationEnabled
            } finally {
                reopened.close()
            }
        }
        assertTrue(savedTranslationEnabled(session.config))
        assertFalse(savedTranslationEnabled(session.config.copy(userId = "bob")))
    }

    @Test fun theLastDetectedTimeZoneOutlivesALogoutAndIsKeptPerAccount() {
        open("display")
        platform.writeDetectedTimeZone("Asia/Tokyo")
        // ログアウトはアカウントの保存先（下書きなど）を消す。前回の検出値は残し、ログインし直した端末が初めての
        // 検出として古い値を送らないようにする。
        val config = session.config
        accountInputPreferences(activity.get(), accountCacheDirectory(activity.get(), config.apiBaseUrl, config.userId))
            .edit().clear().commit()
        fun detected(account: zoo.Config): String? {
            val reopened = testAndroidPlatform(activity.get(), http, account)
            return try { reopened.readDetectedTimeZone() } finally { reopened.close() }
        }
        assertEquals("Asia/Tokyo", detected(config))
        assertNull(detected(config.copy(userId = "bob")))
        assertNull(detected(config.copy(apiBaseUrl = "https://other.test")))
    }

    @Test fun onlyVisibleSettingsAreAppliedAndAccountPreferencesUseOneRead() {
        open("display")
        dispatch(AndroidUiAction.OpenSetting("theme:dark"))
        assertEquals("system", platform.env.theme)
        dispatch(AndroidUiAction.OpenSetting("theme"))
        dispatch(AndroidUiAction.OpenSetting("theme:dark"))
        assertEquals("dark", platform.env.theme)
        dispatch(AndroidUiAction.Back)
        dispatch(AndroidUiAction.Toggle("swipe", false))
        assertFalse(platform.env.swipeReply)
        dispatch(AndroidUiAction.OpenSetting("search-engine"))
        ui.waitUntil(5000) { ui.waitForIdle(); session.searchEngine == "duckduckgo" }
        dispatch(AndroidUiAction.OpenSetting("engine:baidu"))
        ui.waitUntil(5000) { ui.waitForIdle(); session.searchEngine == "baidu" }
        dispatch(AndroidUiAction.Back)
        dispatch(AndroidUiAction.OpenSetting("search-engine"))
        assertEquals(listOf("GET /api/users/me/preferences", "PATCH /api/users/me/preferences"), requests.toList())
    }
}
