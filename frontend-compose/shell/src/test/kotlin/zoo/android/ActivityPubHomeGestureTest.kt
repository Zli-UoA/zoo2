package zoo.android

import android.content.Intent
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateListOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.saveable.SaverScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.test.*
import androidx.compose.ui.test.junit4.v2.createEmptyComposeRule
import io.ktor.client.HttpClient
import io.ktor.client.engine.mock.MockEngine
import io.ktor.client.engine.mock.respond
import io.ktor.http.encodedPath
import kotlin.test.assertEquals
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.awaitCancellation
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.JsonArray
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode
import zoo.GlobalSearchType
import zoo.Platform
import zoo.Repository
import zoo.SavedHome
import zoo.Session
import zoo.android.phone.AndroidPhoneHost
import zoo.android.ui.AndroidUiAction
import zoo.android.ui.InputState
import zoo.android.ui.ShareDestinationListState
import zoo.android.ui.TopPage
import zoo.obj

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35], qualifiers = "ja-rJP-w411dp-h891dp-xhdpi")
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@OptIn(ExperimentalCoroutinesApi::class)
class ActivityPubHomeGestureTest {
    @get:Rule val ui = createEmptyComposeRule()

    @Test
    fun savedHomeChoiceIsTheFirstConnectedScreen() = runTest {
        val controller = Robolectric.buildActivity(ComponentActivity::class.java).setup()
        val activity = controller.get()
        val http = HttpClient(MockEngine { awaitCancellation() })
        val config = zoo.Config("https://feeds.zoo.test", "/api/shapes", "me", false)
        val platform = testAndroidPlatform(activity, http, config)
        val session = Session(Repository(config, platform, http, backgroundScope, synchronize = false), backgroundScope, platform.env)
        val phone = AndroidPhoneHost(activity, session, http) {}
        val registry = ThemeTopicRegistry(backgroundScope, session.api, platform.folders, MutableStateFlow(0L))
        val navigation = NavigationHistory("/home")
        val pending = mutableStateListOf<StartupAction>()
        val scroll = HomeScrollState()
        val share = ShareDestinationListState()
        var connected by mutableStateOf(false)
        try {
            activity.setContent {
                if (connected) ConnectedScreens(session, platform, phone.controller, registry, {}, {},
                    startupActions = pending, homeScroll = scroll, shareList = share, navigation = navigation)
            }
            for ((choice, title) in listOf(AndroidUiAction.OpenPost("43") to "投稿", AndroidUiAction.ComposePost to "新しい投稿")) {
                ui.mainClock.autoAdvance = false
                ui.runOnIdle {
                    pending.add(StartupAction.Screen(navigation.revision, choice))
                    connected = true
                    androidx.compose.runtime.snapshots.Snapshot.sendApplyNotifications()
                }
                ui.mainClock.advanceTimeByFrame()
                ui.onNodeWithTag("home-timeline").assertDoesNotExist()
                ui.onNodeWithText(title).assertIsDisplayed()
                ui.mainClock.autoAdvance = true
                ui.runOnIdle { assertEquals(emptyList(), pending.toList()) }
                ui.onNodeWithContentDescription("戻る").performClick()
                ui.onNodeWithTag("home-timeline").assertIsDisplayed()
                ui.runOnIdle { connected = false }
                ui.waitForIdle()
            }
        } finally {
            ui.mainClock.autoAdvance = true
            controller.pause().stop().destroy()
            phone.close()
            session.close()
            http.close()
        }
    }

    @Test
    fun acceptedNotificationOpensBeforeSavedHomeCanReplayTheComposer() = runTest {
        val controller = Robolectric.buildActivity(ComponentActivity::class.java).setup()
        val activity = controller.get()
        val http = HttpClient(MockEngine { awaitCancellation() })
        val config = zoo.Config("https://feeds.zoo.test", "/api/shapes", "me", false)
        val platform = testAndroidPlatform(activity, http, config)
        val session = Session(Repository(config, platform, http, backgroundScope, synchronize = false), backgroundScope, platform.env)
        val phone = AndroidPhoneHost(activity, session, http) {}
        val registry = ThemeTopicRegistry(backgroundScope, session.api, platform.folders, MutableStateFlow(0L))
        val navigation = NavigationHistory("/home")
        val entries = ActivityEntryStore(backgroundScope, ViewIntentHistory())
        val request = LaunchRequest(Intent("zoo.notification.OPEN"), StartupPhase.Waiting)
        val selected = StartupAction.Screen(navigation.revision, AndroidUiAction.ComposePost)
        val pending = mutableStateListOf<StartupAction>(selected)
        val scroll = HomeScrollState()
        val share = ShareDestinationListState()
        try {
            entries.receive(request, navigation.startupLocation, null)
            activity.setContent {
                val entry by entries.state.collectAsState()
                ConnectedScreens(session, platform, phone.controller, registry, {}, {},
                    startupActions = pending, startupEntry = entry,
                    homeScroll = scroll, shareList = share, navigation = navigation)
            }
            ui.runOnIdle {
                assertEquals(selected, pending.singleOrNull())
                navigation.openNotification("/channels/room?message=42")
                entries.dispatch(ActivityEntryIntent.Resolve(request))
            }
            ui.runOnIdle { assertEquals(emptyList(), pending.toList()) }
            ui.onNodeWithText("新しい投稿").assertDoesNotExist()
        } finally {
            controller.pause().stop().destroy()
            entries.close()
            phone.close()
            session.close()
            http.close()
        }
    }

    @Test
    fun recreatedHomeKeepsTheSameVisiblePostsAcrossInsertionAndDeletion() {
        val controller = Robolectric.buildActivity(ComponentActivity::class.java).setup()
        val startup = StartupChannels(controller.get(), ShareAccount("https://feeds.zoo.test", "me"), zoo.crypto.AndroidCachedMessages)
        fun feed(ids: List<Int>) = SavedHomeDisplay("home", SavedHome("home", ids.map { id ->
            obj("id" to "post-$id", "user_name" to "はる", "user_id" to "haru", "content" to "投稿 $id", "visibility" to "public")
        }), emptyMap())
        var saved by mutableStateOf(feed((1..35).toList()))
        var scroll by mutableStateOf(HomeScrollState())
        fun position(id: Int) = ui.onNodeWithText("投稿 $id").assertIsDisplayed().getUnclippedBoundsInRoot().top
        fun recreate(ids: List<Int>) {
            ui.runOnIdle {
                val parcel = with(HomeScrollState.Saver) { SaverScope { true }.save(scroll) }
                scroll = checkNotNull(HomeScrollState.Saver.restore(checkNotNull(parcel)))
                saved = feed(ids)
            }
            ui.waitUntil(5_000) { ui.onAllNodesWithText("投稿 14").fetchSemanticsNodes().isNotEmpty() }
        }
        try {
            controller.get().setContent {
                androidx.compose.runtime.key(scroll) {
                    SignInRoute(false, "ja", true, saved, TopPage.Home, {}, null, {}, InputState(), emptyList(),
                        "", GlobalSearchType.entries.first(), emptyMap(), {}, "", scroll, startup, null, {}, "", { _, _ -> })
                }
            }
            ui.waitUntil(5_000) { ui.onAllNodesWithText("投稿 1").fetchSemanticsNodes().isNotEmpty() }
            ui.onNode(hasScrollToIndexAction() and hasAnyAncestor(hasTestTag("home-timeline"))).performScrollToIndex(12)
            val top = position(13)
            val next = position(14)
            recreate((-1..35).toList())
            assertEquals(top, position(13))
            recreate((-3..35).filterNot { it == 13 })
            assertEquals(next, position(14))
        } finally {
            controller.pause().stop().destroy()
        }
    }

    @Test
    fun homeSwipesAndTabsRestoreTheFeedAndItsPositionAfterComposing() = runTest {
        val labels = mapOf("home" to "ホーム", "local" to "ローカル", "social" to "ソーシャル")
        fun posts(feed: String) = (1..35).map { n ->
            obj("id" to "$feed-$n", "user_id" to "haru", "user_name" to "はる",
                "content" to "${labels.getValue(feed)}の投稿 $n", "visibility" to "public")
        }
        val http = HttpClient(MockEngine) {
            engine {
                dispatcher = StandardTestDispatcher(testScheduler)
                addHandler { request ->
                    if (request.url.encodedPath != "/api/home") awaitCancellation()
                    respond(JsonArray(posts(checkNotNull(request.url.parameters["timeline"]))).toString())
                }
            }
        }
        val controller = Robolectric.buildActivity(ComponentActivity::class.java).setup()
        val activity = controller.get()
        activity.getSharedPreferences("preferences", 0).edit().putString("locale", "ja").commit()
        val config = zoo.Config("https://feeds.zoo.test", "/api/shapes", "me", false)
        val platform = testAndroidPlatform(activity, http, config)
        val transport = object : Platform by platform {
            override suspend fun headers() = emptyMap<String, String>()
        }
        val session = Session(Repository(config, transport, http, backgroundScope), backgroundScope, platform.env)
        val phone = AndroidPhoneHost(activity, session, http) {}
        val registry = ThemeTopicRegistry(backgroundScope, session.api, platform.folders, MutableStateFlow(0L))
        val navigation = NavigationHistory("/home")
        val scroll = HomeScrollState()
        val share = ShareDestinationListState()
        val saved = SavedHomeDisplay("home", SavedHome("home", posts("home")), emptyMap())
        val startup = StartupChannels(activity, ShareAccount(config.apiBaseUrl, config.userId), zoo.crypto.AndroidCachedMessages)
        var connected by mutableStateOf(false)
        try {
            ui.runOnIdle { platform.online(true); session.update(platform.env) }
            activity.setContent {
                if (connected) {
                    ConnectedScreens(session, platform, phone.controller, registry, {}, {}, savedHomeDisplay = saved,
                        homeScroll = scroll, shareList = share, navigation = navigation)
                } else {
                    SignInRoute(false, "ja", true, saved, TopPage.Home, {}, null, {}, InputState(), emptyList(),
                        "", GlobalSearchType.entries.first(), emptyMap(), {}, "", scroll, startup, null, {}, "", { _, _ -> })
                }
            }
            val first = ui.onNodeWithText("ホームの投稿 1")
            ui.waitUntil(5_000) { ui.onAllNodesWithText("ホームの投稿 1").fetchSemanticsNodes().isNotEmpty() }
            first.assertIsDisplayed()
            ui.mainClock.autoAdvance = false
            ui.runOnIdle {
                connected = true
                androidx.compose.runtime.snapshots.Snapshot.sendApplyNotifications()
            }
            ui.mainClock.advanceTimeByFrame()
            first.assertIsDisplayed()
            ui.mainClock.autoAdvance = true
            val timeline = ui.onNodeWithTag("home-timeline")
            fun feed(label: String) = ui.onNode(hasText(label) and
                SemanticsMatcher.keyIsDefined(androidx.compose.ui.semantics.SemanticsProperties.Selected))
            // 表示する行はメインスレッドの外で準備する。タブの選択だけでは一覧の完成を判定できない。
            fun awaitPost(text: String) {
                ui.waitUntil(timeoutMillis = 10_000) {
                    runCurrent()
                    ui.onAllNodesWithText(text).fetchSemanticsNodes().isNotEmpty()
                }
                ui.onNodeWithText(text).assertIsDisplayed()
            }
            val home = feed("ホーム")
            val local = feed("ローカル")
            val social = feed("ソーシャル")
            home.assertIsSelected()
            timeline.performTouchInput { swipeRight(startX = width * .25f, endX = width * .79f) }
            home.assertIsSelected()
            timeline.performTouchInput { swipeLeft(startX = width - 2f, endX = width * .22f) }
            home.assertIsSelected()
            timeline.performTouchInput {
                down(Offset(width * .8f, height * .52f))
                moveTo(Offset(width * .3f, height * .52f))
                cancel()
            }
            timeline.performTouchInput {
                down(Offset(width * .8f, height * .52f))
                moveTo(Offset(width * .3f, height * .52f))
                moveTo(Offset(width * .78f, height * .52f))
                up()
            }
            home.assertIsSelected()

            awaitPost("ホームの投稿 1")
            val list = ui.onNode(hasScrollToIndexAction() and hasAnyAncestor(hasTestTag("home-timeline")))
            list.performScrollToIndex(12)
            val item = ui.onNodeWithText("ホームの投稿 13")
            item.assertIsDisplayed()
            val originalTop = item.getUnclippedBoundsInRoot().top
            timeline.performTouchInput { swipeLeft(startX = width * .8f, endX = width * .2f) }
            local.assertIsSelected()
            awaitPost("ローカルの投稿 1")

            social.performClick()
            social.assertIsSelected()
            timeline.performTouchInput { swipeLeft(startX = width * .8f, endX = width * .2f) }
            social.assertIsSelected()
            timeline.performTouchInput { swipeRight(startX = width * .2f, endX = width * .8f) }
            local.assertIsSelected()
            home.performClick()
            awaitPost("ホームの投稿 13")
            assertEquals(originalTop, item.getUnclippedBoundsInRoot().top)

            ui.onNodeWithContentDescription("新しい投稿").performClick()
            ui.onNode(hasSetTextAction()).performTextInput("展示の下書き")
            ui.onNodeWithContentDescription("戻る").performClick()
            home.assertIsSelected()
            awaitPost("ホームの投稿 13")
            assertEquals(originalTop, item.getUnclippedBoundsInRoot().top)
            ui.onNodeWithContentDescription("新しい投稿").performClick()
            ui.onNode(hasSetTextAction()).assertTextContains("展示の下書き")
        } finally {
            controller.pause().stop().destroy()
            phone.close()
            session.close()
            http.close()
        }
    }
}
