package zoo.android

import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.runtime.SideEffect
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.junit4.v2.createEmptyComposeRule
import androidx.compose.ui.test.onNodeWithText
import io.ktor.client.HttpClient
import io.ktor.client.engine.mock.MockEngine
import io.ktor.client.engine.mock.MockEngineConfig
import io.ktor.client.engine.mock.respond
import io.ktor.http.HttpHeaders
import io.ktor.http.encodedPath
import io.ktor.http.headersOf
import java.util.concurrent.atomic.AtomicInteger
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.awaitCancellation
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import org.junit.Rule
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import zoo.*
import zoo.android.phone.AndroidPhoneHost
import zoo.android.ui.*

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35], qualifiers = "ja-rJP-w411dp-h891dp-xhdpi")
@OptIn(kotlinx.coroutines.ExperimentalCoroutinesApi::class)
class ProfileLiveUpdateTest {
    @get:Rule val ui = createEmptyComposeRule()

    @Test fun authorDetailsAndPostsRefreshOnTheFirstVisit() = runTest {
        val actor = "https://social.example/users/author"
        val first = CompletableDeferred<Unit>()
        val updated = CompletableDeferred<Unit>()
        val nextPage = CompletableDeferred<Unit>()
        var accounts = 0
        var pages = 0
        val savedAccounts = AtomicInteger()
        val http = HttpClient(MockEngine(MockEngineConfig().apply {
            dispatcher = StandardTestDispatcher(testScheduler)
            addHandler { request ->
                val body = when (request.url.encodedPath) {
                    "/api/activitypub/accounts" -> {
                        assertEquals(actor, request.url.parameters["actor"])
                        if (++accounts == 1) {
                            first.await()
                            """{"id":"$actor","display_name":"初回の名前","remote":true}"""
                        } else {
                            updated.await()
                            """{"id":"$actor","display_name":"更新後の名前","summary":"新しい自己紹介","remote":true,"following":true}"""
                        }
                    }
                    "/api/home" -> if (++pages == 1) "[]" else {
                        nextPage.await()
                        """[{"post":{"id":"p","content":"届いた投稿"}}]"""
                    }
                    else -> awaitCancellation()
                }
                respond(body, headers = headersOf(HttpHeaders.ContentType, "application/json"))
            }
        }))
        val controller = Robolectric.buildActivity(ComponentActivity::class.java).setup()
        val activity = controller.get()
        val config = zoo.Config("https://zoo.test", "/api/shapes", "me", false)
        val platform = testAndroidPlatform(activity, http, config)
        platform.saveNavigationCacheLimit(0)
        val display = DisplayCache(activity, ShareAccount(config.apiBaseUrl, config.userId))
        val generation = display.activityPubGeneration()
        display.writeActivityPub(ActivityPubDisplay.profile(actor),
            """{"id":"$actor","display_name":"保存済みの名前","remote":true}""", generation)
        display.writeActivityPub(ActivityPubDisplay.profilePosts(actor),
            """{"actor":"$actor","posts":[{"id":"saved","content":"保存済みの投稿"}]}""", generation)
        platform.online(false)
        val transport = object : Platform by platform {
            override suspend fun headers() = emptyMap<String, String>()
            override suspend fun activityPubDisplayGeneration() = display.activityPubGeneration()
            override suspend fun readCache(key: String) = display.read(key)
            override suspend fun writeActivityPubDisplay(
                key: String, value: String, generation: Long, unavailable: Set<String>,
            ): Boolean {
                display.writeActivityPub(key, value, generation, unavailable)
                if (key == ActivityPubDisplay.profilePosts(actor)) savedAccounts.incrementAndGet()
                return true
            }
        }
        val session = Session(Repository(config, transport, http, backgroundScope, synchronize = false), backgroundScope, platform.env)
        session.setNavigationCacheLimit(0)
        val phone = AndroidPhoneHost(activity, session, http) {}
        val state = ConnectedScreenState(session, platform, phone.controller)
        // アカウントの 30 秒の集約は、HTTP の開始時ではなく表示用 JSON の保存後に始まる。
        fun awaitAccountSave(expected: Int) {
            ui.waitUntil(5000) {
                runCurrent()
                savedAccounts.get() >= expected
            }
            ui.waitForIdle()
            assertEquals(expected, savedAccounts.get())
        }
        try {
            state.dispatch(AndroidUiAction.OpenProfile(obj("id" to actor, "display_name" to "投稿者")),
                AndroidScreen.Home(emptyList()), null, emptyList(), null, null) {}
            var rendered: AndroidScreen.Profile? = null
            val frames = mutableListOf<Pair<String, List<String>>>()
            activity.setContent {
                val feed = rememberFeedBinding(session, state, platform, platform.env, "/home", emptyMap(), TopPage.Home,
                    null, { FeedOptions() }, HomeStartup({}, null), active = true, covered = false, openZap = {})
                val screen = checkNotNull(feed.screen) as AndroidScreen.Profile
                SideEffect {
                    rendered = screen
                    val frame = screen.name to screen.posts.map { it.id }
                    if (frames.lastOrNull() != frame) frames += frame
                }
                AndroidScreens(screen, false, true, dispatch = {}, language = "ja") { _, _ -> }
            }
            // 旧形式の別々の窓からも同じ投稿者の名前と投稿を一緒に復元する。
            ui.waitUntil(5000) { rendered?.posts?.singleOrNull()?.id == "saved" }
            ui.onNodeWithText("保存済みの名前").assertIsDisplayed()
            ui.onNodeWithText("保存済みの投稿").assertIsDisplayed()
            assertEquals(0, accounts)
            assertEquals(0, pages)
            ui.runOnIdle {
                platform.online(true)
                session.update(platform.env)
            }
            ui.waitForIdle()
            runCurrent()
            // 初回の応答を待つ間に複数の更新が届いても、読み込みをやり直さない。
            ui.runOnIdle { repeat(3) { state.feed.homeInvalidated(HomeLive.Refresh.Change) } }
            ui.waitForIdle()
            runCurrent()
            assertEquals(1, accounts)
            assertEquals(1, pages)
            ui.onNodeWithText("保存済みの名前").assertIsDisplayed()
            ui.onNodeWithText("保存済みの投稿").assertIsDisplayed()
            first.complete(Unit)
            runCurrent()
            awaitAccountSave(1)
            ui.waitUntil(5_000) { rendered?.name == "初回の名前" }
            ui.onNodeWithText("初回の名前").assertIsDisplayed()
            ui.onNodeWithText("保存済みの投稿").assertDoesNotExist()
            ui.onNodeWithText("フォロー").assertIsDisplayed()

            updated.complete(Unit)
            // 投稿一覧の再取得を集約する期間を進める。
            advanceTimeBy(5_000)
            runCurrent()
            ui.waitUntil(5_000) { runCurrent(); accounts == 2 && pages == 2 }
            ui.onNodeWithText("初回の名前").assertIsDisplayed()
            ui.onNodeWithText("更新後の名前").assertDoesNotExist()
            nextPage.complete(Unit)
            awaitAccountSave(2)
            ui.waitUntil(5000) {
                runCurrent()
                rendered?.posts?.singleOrNull()?.id == "p"
            }
            ui.onNodeWithText("届いた投稿").assertIsDisplayed()
            ui.onNodeWithText("更新後の名前").assertIsDisplayed()
            ui.onNodeWithText("新しい自己紹介").assertIsDisplayed()
            ui.onNodeWithText("フォローを解除").assertIsDisplayed()
            assertEquals(2, accounts)
            assertEquals(2, pages)
            assertEquals(listOf("保存済みの名前" to listOf("saved"), "初回の名前" to emptyList(), "更新後の名前" to listOf("p")),
                frames.dropWhile { it.first != "保存済みの名前" })
            val stored = json.parseToJsonElement(checkNotNull(display.read(ActivityPubDisplay.profilePosts(actor)))).objectOrEmpty()
            assertEquals("更新後の名前", stored.nested("account").text("display_name"))
            assertFalse(stored.nested("account").present("following"))
            assertEquals("p", stored.array("posts").rows().single().nested("post").text("id"))

            fun changeEnvironment(change: () -> Unit) {
                ui.runOnIdle {
                    change()
                    session.update(platform.env)
                }
                ui.waitForIdle()
                runCurrent()
                ui.waitForIdle()
            }

            for (foreground in listOf(true, false)) {
                fun active(value: Boolean) {
                    changeEnvironment { if (foreground) platform.visible(value) else platform.online(value) }
                }
                val before = accounts
                active(false)
                active(true)
                awaitAccountSave(before + 1)
                assertEquals(before + 1, accounts)
                ui.mainClock.advanceTimeBy(1_000)
                changeEnvironment { state.feed.homeInvalidated(HomeLive.Refresh.Resume) }
                ui.mainClock.advanceTimeBy(30_000)
                runCurrent()
                assertEquals(before + 1, accounts)
            }

            val resumed = accounts
            changeEnvironment { state.feed.homeInvalidated(HomeLive.Refresh.Change) }
            awaitAccountSave(resumed + 1)
            assertEquals(resumed + 1, accounts)
            changeEnvironment { repeat(3) { state.feed.homeInvalidated(HomeLive.Refresh.Change) } }
            ui.mainClock.advanceTimeBy(29_000)
            runCurrent()
            assertEquals(resumed + 1, accounts)
            ui.mainClock.advanceTimeBy(1_100)
            runCurrent()
            awaitAccountSave(resumed + 2)
            assertEquals(resumed + 2, accounts)

            // 30 秒の集約中に次の通知を予約し、Compose が非表示を観測しないまま停止する。
            changeEnvironment { state.feed.homeInvalidated(HomeLive.Refresh.Change) }
            val beforeStop = accounts
            controller.pause().stop()
            session.update(platform.env.copy(visible = false))
            ui.mainClock.advanceTimeBy(31_000)
            advanceTimeBy(31_000)
            runCurrent()
            assertEquals(beforeStop, accounts)
            val stoppedPages = pages

            session.update(platform.env)
            controller.restart().start().resume().visible()
            ui.waitForIdle()
            runCurrent()
            ui.waitForIdle()
            awaitAccountSave(beforeStop + 1)
            assertEquals(beforeStop + 1, accounts)
            assertEquals(stoppedPages + 1, pages)
            changeEnvironment { state.feed.homeInvalidated(HomeLive.Refresh.Resume) }
            ui.mainClock.advanceTimeBy(31_000)
            advanceTimeBy(31_000)
            runCurrent()
            assertEquals(beforeStop + 1, accounts)
            assertEquals(stoppedPages + 1, pages)
        } finally {
            controller.pause().stop().destroy()
            state.close()
            phone.close()
            session.close()
            http.close()
        }
    }
}
