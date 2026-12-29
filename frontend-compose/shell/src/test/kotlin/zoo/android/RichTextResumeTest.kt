package zoo.android

import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.hasSetTextAction
import androidx.compose.ui.test.isDisplayed
import androidx.compose.ui.test.junit4.v2.createEmptyComposeRule
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performSemanticsAction
import androidx.compose.ui.test.performTextInput
import androidx.compose.ui.text.TextLayoutResult
import io.ktor.client.HttpClient
import io.ktor.client.engine.mock.MockEngine
import io.ktor.client.engine.mock.respond
import io.ktor.http.HttpStatusCode
import io.ktor.http.encodedPath
import io.ktor.http.headersOf
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.awaitCancellation
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import org.junit.Rule
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import zoo.Platform
import zoo.Repository
import zoo.SavedHome
import zoo.Session
import zoo.android.phone.AndroidPhoneHost
import zoo.android.ui.ShareDestinationListState
import zoo.obj

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35], qualifiers = "ja-rJP-w320dp-h760dp-xhdpi")
@OptIn(kotlinx.coroutines.ExperimentalCoroutinesApi::class)
class RichTextResumeTest {
    @get:Rule val ui = createEmptyComposeRule()

    @Test
    fun anOpenPostKeepsItsRichTextWhileOfflineAndWhileTheDirectoryRevalidates() = runTest {
        val shapes = mapOf(
            "channels" to """{"id":"dev","channel_name":"開発チーム","is_private":true}""",
            "channel_users" to """{"id":"member","channel_id":"dev","user_id":"me"}""",
            "users" to """{"id":"bob","user_name":"bob"}""",
        )
        val replacement = CompletableDeferred<Unit>()
        val membership = CompletableDeferred<Unit>()
        val replacementReads = mutableListOf<String>()
        val profilesResponse = CompletableDeferred<Unit>()
        var invalidate = false
        val http = HttpClient(MockEngine) {
            engine {
                dispatcher = StandardTestDispatcher(testScheduler)
                addHandler { request ->
                    val path = request.url.encodedPath
                    if (path == "/api/emoji-accounts") {
                        if (invalidate) {
                            profilesResponse.await()
                            respond("temporarily unavailable", HttpStatusCode.ServiceUnavailable)
                        } else respond("""{"accounts":[{"username":"alice","display_name":"アリス"}]}""",
                            headers = headersOf("content-type", "application/json"))
                    } else {
                        val name = path.substringAfterLast('/')
                        val row = shapes[name]?.takeIf { path.startsWith("/api/shapes/") } ?: awaitCancellation()
                        val params = request.url.parameters
                        val handle = params["handle"]
                        val ready = """{"headers":{"control":"up-to-date"}}"""
                        when {
                            params["live"] == "true" -> awaitCancellation()
                            invalidate && handle == "old" ->
                                respond("[]", HttpStatusCode.Conflict, headersOf("electric-handle", "new"))
                            else -> {
                                val next = if (invalidate) "new" else "old"
                                if (invalidate) {
                                    replacementReads += name
                                    if (name == "channel_users") membership.await() else replacement.await()
                                }
                                val data = if (invalidate && name != "users") "" else
                                    """{"key":"$name","value":$row,"headers":{"operation":"insert"}},"""
                                val other = when (name) {
                                    "channels" -> """{"key":"other","value":{"id":"other","channel_name":"別の会話","is_private":true,"encrypted":true},"headers":{"operation":"insert"}},"""
                                    "channel_users" -> """{"key":"other-member","value":{"id":"other-member","channel_id":"other","user_id":"me"},"headers":{"operation":"insert"}},"""
                                    else -> ""
                                }
                                respond("[$data$other$ready]", headers = headersOf(
                                    "content-type" to listOf("application/json"),
                                    "electric-handle" to listOf(next),
                                    "electric-offset" to listOf(if (invalidate) "2_0" else "1_0"),
                                    "electric-cursor" to listOf(next),
                                    "electric-schema" to listOf("{}"),
                                ))
                            }
                        }
                    }
                }
            }
        }
        val controller = Robolectric.buildActivity(ComponentActivity::class.java).setup()
        val activity = controller.get()
        val config = zoo.Config("https://resume.zoo.test", "/api/shapes", "me", false)
        val platform = testAndroidPlatform(activity, http, config)
        val transport = object : Platform by platform {
            override suspend fun headers() = emptyMap<String, String>()
        }
        val repository = Repository(config, transport, http, backgroundScope)
        val session = Session(repository, backgroundScope, platform.env)
        val phone = AndroidPhoneHost(activity, session, http) {}
        val registry = ThemeTopicRegistry(backgroundScope, session.api, platform.folders, MutableStateFlow(0L))
        val navigation = NavigationHistory("/home")
        val lifecycle = NetworkLifecycleObserver()
        activity.lifecycle.addObserver(lifecycle)
        val unbind = lifecycle.bind(lifecycle.reconnectRevision) { visible, returning, _ ->
            navigation.visible = visible
            platform.visible(visible)
            session.update(platform.env, reconnect = returning)
        }
        val marker = "詳細はこちら"
        val body = "$marker #開発チーム @alice @bob https://resume.zoo.test/channels/dev https://example.org/a/long-article"
        val saved = SavedHomeDisplay("home", SavedHome("home", listOf(obj("id" to "post", "content" to body,
            "visibility" to "public", "user_id" to "alice", "user_name" to "投稿者"))), emptyMap())
        val homeScroll = HomeScrollState()
        val share = ShareDestinationListState()
        try {
            ui.runOnIdle { platform.online(true); session.update(platform.env) }
            // 復帰前の書式を比較元にする。名簿の取得だけではチャンネルと参加状況の初回同期は終わらない。
            session.loadAccountProfiles()
            for (table in listOf(repository.channels, repository.members, repository.users)) {
                table.synchronizedRows.first { it != null }
            }
            runCurrent()
            activity.setContent {
                ConnectedScreens(session, platform, phone.controller, registry, {}, {}, savedHomeDisplay = saved,
                    homeScroll = homeScroll, shareList = share, navigation = navigation)
            }
            ui.waitUntil(5_000) {
                ui.onNodeWithText(marker, substring = true, useUnmergedTree = true).isDisplayed()
            }
            val initial = bodyLayout(marker)
            val painted = initial.layoutInput.text
            assertTrue(painted.text.contains("アリス"))
            assertFalse(painted.text.contains("https://resume.zoo.test"))
            assertEquals(3, painted.getLinkAnnotations(0, painted.length).size)
            fun assertSameFrame() {
                val current = bodyLayout(marker)
                assertEquals(painted.text, current.layoutInput.text.text)
                assertEquals(painted.spanStyles, current.layoutInput.text.spanStyles)
                assertEquals(linkStyles(initial), linkStyles(current))
                assertEquals(initial.size, current.size)
                assertEquals(lineEnds(initial), lineEnds(current))
            }

            ui.runOnIdle {
                controller.pause().stop()
                platform.online(false)
                session.update(platform.env)
                controller.restart().start().resume().visible()
            }
            runCurrent()
            assertSameFrame()
            assertTrue(replacementReads.isEmpty())

            invalidate = true
            ui.runOnIdle { platform.online(true); session.update(platform.env) }
            val revalidation = backgroundScope.launch { session.loadAccountProfiles(force = true) }
            runCurrent()
            assertEquals(shapes.keys, replacementReads.toSet())
            assertSameFrame()

            // プロフィールの失敗だけ先に届いても、本文のメンションを崩さない。
            profilesResponse.complete(Unit)
            revalidation.join()
            runCurrent()
            assertSameFrame()

            // チャンネル一覧がまだ再同期中でも、先に参加解除が確定したら参照を消す。
            membership.complete(Unit)
            runCurrent()
            val updated = bodyLayout(marker).layoutInput.text
            assertTrue(updated.text.contains("https://resume.zoo.test/channels/dev"))
            assertTrue(updated.text.contains("アリス"))
            assertEquals(2, updated.getLinkAnnotations(0, updated.length).size)
            assertEquals(setOf("dev"), repository.channelsWithoutAccess.value)
            replacement.complete(Unit)
            runCurrent()
            assertEquals(shapes.size, replacementReads.size)

            // 閲覧できない会話へ移動しても、別の暗号化会話で入力中の下書きを失わない。
            ui.runOnIdle { navigation.navigate("/channels/other") }
            ui.onNode(hasSetTextAction()).performTextInput("端末内だけの下書き")
            val draft = ui.onNodeWithText("端末内だけの下書き")
            draft.assertIsDisplayed()
            ui.runOnIdle { navigation.navigate("/channels/dev") }
            // 閲覧できない会話を履歴から除いた後、元の入力欄が再び画面に現れるまで待つ。
            ui.waitUntil(5_000) { ui.runOnIdle { navigation.channelId == "other" } && draft.isDisplayed() }
            draft.assertIsDisplayed()
            ui.runOnIdle { assertEquals("other", navigation.channelId) }
        } finally {
            unbind()
            controller.pause().stop().destroy()
            phone.close()
            session.close()
        }
    }

    private fun bodyLayout(marker: String): TextLayoutResult {
        val layouts = mutableListOf<TextLayoutResult>()
        ui.onNodeWithText(marker, substring = true, useUnmergedTree = true)
            .performSemanticsAction(SemanticsActions.GetTextLayoutResult) { it(layouts) }
        return layouts.single()
    }

    private fun linkStyles(layout: TextLayoutResult) = layout.layoutInput.text.run {
        getLinkAnnotations(0, length).map { Triple(it.start, it.end, it.item.styles) }
    }

    private fun lineEnds(layout: TextLayoutResult) = List(layout.lineCount) { layout.getLineEnd(it) }
}
