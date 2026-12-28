package zoo.android

import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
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
import zoo.Platform
import zoo.Repository
import zoo.SavedHome
import zoo.Session
import zoo.android.phone.AndroidPhoneHost
import zoo.android.ui.ShareDestinationListState
import zoo.obj

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35], qualifiers = "ja-rJP-w411dp-h891dp-xhdpi")
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@OptIn(ExperimentalCoroutinesApi::class)
class ActivityPubHomeGestureTest {
    @get:Rule val ui = createEmptyComposeRule()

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
        try {
            ui.runOnIdle { platform.online(true); session.update(platform.env) }
            activity.setContent {
                ConnectedScreens(session, platform, phone.controller, registry, {}, {}, savedHomeDisplay = saved,
                    homeScroll = scroll, shareList = share, navigation = navigation)
            }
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
