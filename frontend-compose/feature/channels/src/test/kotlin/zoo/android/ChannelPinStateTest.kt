package zoo.android

import android.app.Activity
import io.ktor.client.HttpClient
import io.ktor.client.engine.mock.MockEngine
import io.ktor.client.engine.mock.MockEngineConfig
import io.ktor.client.engine.mock.respond
import io.ktor.http.HttpHeaders
import io.ktor.http.HttpStatusCode
import io.ktor.http.encodedPath
import io.ktor.http.headersOf
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import zoo.ChannelPinState
import zoo.channelPinCacheKey
import zoo.decodeChannelPinCache
import zoo.Platform
import zoo.Repository
import zoo.Session
import zoo.obj
import zoo.text
import zoo.android.ui.AndroidScreen
import zoo.android.ui.AndroidUiAction
import zoo.android.ui.ChannelSectionKind

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
@OptIn(ExperimentalCoroutinesApi::class)
class ChannelPinStateTest {
    private val channels = listOf("a", "b", "c").map { obj("id" to it, "channel_name" to it) }
    private val members = listOf("a", "b", "c").map { obj("channel_id" to it, "user_id" to "me") }

    private class Harness(
        val state: ChannelController,
        val otherWindow: ChannelController,
        val session: Session,
        val platform: AndroidPlatform,
        val requests: MutableList<String>,
        val close: () -> Unit,
    )

    /** `respond` は「メソッド パス」ごとの応答本文。`null` を返すと 500 にする。 */
    private fun TestScope.harness(respond: suspend (String) -> String?): Harness {
        val requests = mutableListOf<String>()
        val http = HttpClient(MockEngine(MockEngineConfig().apply {
            dispatcher = StandardTestDispatcher(testScheduler)
            addHandler { request ->
                val key = "${request.method.value} ${request.url.encodedPath}"
                if (!request.url.encodedPath.startsWith("/api/channel-pins")) return@addHandler respond("", HttpStatusCode.NotFound)
                requests += key
                val body = respond(key)
                if (body == null) respond("", HttpStatusCode.InternalServerError)
                else if (body == "denied") respond("", HttpStatusCode.Forbidden)
                else respond(body, headers = headersOf(HttpHeaders.ContentType, "application/json"))
            }
        }))
        val activity = Robolectric.buildActivity(Activity::class.java).setup().get()
        val config = zoo.Config("https://zoo.test", "/api/shapes", "me", false)
        val platform = testAndroidPlatform(activity, http, config)
        platform.online(true)
        val transport = object : Platform by platform {
            override suspend fun headers() = emptyMap<String, String>()
        }
        val session = Session(Repository(config, transport, http, backgroundScope, synchronize = false), backgroundScope, platform.env)
        fun window() = ChannelController(session, platform, object : ChannelHost {
            override val navigation = NavigationHistory()
            override val feedScreenRevision = 0
            override var overlay: String? = null
            override var query = ""
            override val previewsOpen = false
            override val workspaceEmojiIndex = emptyMap<String, String>()
            override var saving = false
            override fun markPrivate(channelId: String) = error("No direct messages expected")
            override fun performListAction(action: AndroidUiAction, screen: AndroidScreen, channel: zoo.Row?) =
                error("Unexpected navigation")
            override fun request(block: suspend () -> Unit) = error("Pins manage their own requests")
        })
        return Harness(window(), window(), session, platform, requests) {
            session.close()
            platform.close()
            http.close()
        }
    }

    private fun Harness.pinned(): List<String> =
        state.channelSections(channels, emptyMap(), members).first { it.kind == ChannelSectionKind.Pinned }.channels.map { it.id }

    private fun Harness.toggle(id: String, pin: Boolean) = state.dispatch(
        AndroidUiAction.OpenSetting(if (pin) "pin" else "unpin"), AndroidScreen.Settings(emptyList()),
        channels.first { it.text("id") == id },
    )

    /** 控えの保存は IO スレッドで動くので、テストの時計を進めながら条件がそろうまで待つ。 */
    private suspend fun TestScope.settle(condition: suspend () -> Boolean) {
        repeat(200) {
            runCurrent()
            if (condition()) {
                // 条件がそろったあとの後始末（応答待ちの操作の削除やロックの解放）も進める。
                Thread.sleep(10)
                runCurrent()
                return
            }
            Thread.sleep(10)
        }
        runCurrent()
    }

    private fun pins(version: Int, vararg ids: String, write: Boolean = false): String {
        val rows = ids.mapIndexed { index, id -> """{"channel_id":"$id","position":$index}""" }.joinToString(",")
        val body = """{"version":$version,"pins":[$rows]}"""
        return if (write) """{"data":$body}""" else body
    }

    @Test
    fun windowsShareTheConfirmedListAndPendingChangesAndDiscardDeniedPinsOnDisk() = runTest {
        val post = CompletableDeferred<Unit>()
        var get = pins(1, "a")
        val h = harness { key ->
            if (key.startsWith("GET")) get else { post.await(); pins(2, "a", "b", write = true) }
        }
        val key = channelPinCacheKey("https://zoo.test", "me")
        try {
            h.state.refreshPins()
            assertEquals(listOf("a"), h.otherWindow.pins)
            h.toggle("b", pin = true)
            assertEquals(listOf("a", "b"), h.otherWindow.pins)
            post.complete(Unit)
            settle { h.platform.readCache(key)?.let(::decodeChannelPinCache)?.version == 2L }

            get = """{"pins":[{}],"version":3}"""
            kotlin.test.assertFailsWith<IllegalArgumentException> { h.otherWindow.refreshPins() }
            assertEquals(listOf("a", "b"), h.pinned())
            get = pins(4)
            h.otherWindow.refreshPins()
            assertEquals(emptyList(), h.state.pins)
            assertEquals(ChannelPinState(emptyList(), 4), h.platform.readCache(key)?.let(::decodeChannelPinCache))

            get = pins(5, "c")
            h.state.refreshPins()
            get = "denied"
            h.otherWindow.refreshPins()
            assertEquals(emptyList(), h.state.pins)
            kotlin.test.assertNull(h.platform.readCache(key))
        } finally {
            h.close()
        }
    }

    @Test
    fun overlappingReadsShareTheRequestButDoNotRollBackANewerWrite() = runTest {
        val reply = CompletableDeferred<Unit>()
        val h = harness { key ->
            when (key) {
                "GET /api/channel-pins" -> { reply.await(); pins(1, "a") }
                "POST /api/channel-pins" -> pins(2, "b", write = true)
                else -> error(key)
            }
        }
        try {
            val first = launch { h.state.refreshPins() }
            val second = launch { h.state.refreshPins() }
            runCurrent()
            h.toggle("b", true)
            runCurrent()
            reply.complete(Unit)
            first.join()
            second.join()
            assertEquals(listOf("GET /api/channel-pins", "POST /api/channel-pins"), h.requests)
            assertEquals(listOf("b"), h.pinned())
        } finally {
            h.close()
        }
    }

    @Test
    fun aWriteWithoutPinsRequiresAReadStartedAfterTheWrite() = runTest {
        val firstReply = CompletableDeferred<Unit>()
        var written = false
        val h = harness { key ->
            when (key) {
                "GET /api/channel-pins" -> if (written) pins(2, "b") else { firstReply.await(); pins(1, "a") }
                "POST /api/channel-pins" -> { written = true; "{}" }
                else -> error(key)
            }
        }
        try {
            val first = launch { h.state.refreshPins() }
            runCurrent()
            h.toggle("b", true)
            runCurrent()
            firstReply.complete(Unit)
            first.join()
            assertEquals(listOf("GET /api/channel-pins", "POST /api/channel-pins", "GET /api/channel-pins"), h.requests)
            assertEquals(listOf("b"), h.pinned())
        } finally {
            h.close()
        }
    }

    @Test
    fun cachedPinsShowFirstAndWritesAreShownBeforeTheirSerialResponsesWithoutStaleRollback() = runTest {
        var get = pins(6, "a", "b")
        val postGate = CompletableDeferred<Unit>()
        val deleteGate = CompletableDeferred<Unit>()
        val h = harness { key ->
            when (key) {
                "GET /api/channel-pins" -> get
                "POST /api/channel-pins" -> { postGate.await(); pins(7, "a", "b", "c", write = true) }
                "DELETE /api/channel-pins/b" -> { deleteGate.await(); pins(8, "a", "c", write = true) }
                else -> error("Unexpected request: $key")
            }
        }
        val cacheKey = channelPinCacheKey("https://zoo.test", "me")
        try {
            // 起動直後は、通信を待たずに端末の控えから出す。
            h.platform.writeCache(cacheKey, """{"version":5,"pins":["a"]}""")
            h.state.loadCachedPins()
            assertEquals(listOf("a"), h.pinned())

            h.state.refreshPins()
            assertEquals(listOf("a", "b"), h.pinned())

            // 応答を待たずに反映する。書き込みは 1 件ずつ順に送る。
            h.toggle("c", pin = true)
            h.toggle("b", pin = false)
            assertEquals(listOf("a", "c"), h.pinned())
            runCurrent()
            assertEquals(listOf("GET /api/channel-pins", "POST /api/channel-pins"), h.requests)

            postGate.complete(Unit)
            settle { h.requests.size == 3 }
            assertEquals(listOf("a", "c"), h.pinned())
            deleteGate.complete(Unit)
            settle { h.platform.readCache(cacheKey)?.let(::decodeChannelPinCache)?.version == 8L }
            assertEquals(listOf("a", "c"), h.pinned())
            // 書き込みの応答を採用するので、取り直しの GET は送らない。控えも最新の版になる。
            assertEquals(listOf("GET /api/channel-pins", "POST /api/channel-pins", "DELETE /api/channel-pins/b"), h.requests)
            assertEquals(ChannelPinState(listOf("a", "c"), 8), h.platform.readCache(cacheKey)?.let(::decodeChannelPinCache))

            // 書き込みより前の版の応答が遅れて届いても、巻き戻さない。
            get = pins(6, "a", "b")
            h.state.refreshPins()
            assertEquals(listOf("a", "c"), h.pinned())
        } finally {
            h.close()
        }
    }

    @Test
    fun offlineOrFailedWritesRestoreThePinsAndShowTheNetworkError() = runTest {
        val h = harness { key ->
            when (key) {
                "GET /api/channel-pins" -> pins(1, "a")
                "POST /api/channel-pins" -> null
                else -> error("Unexpected request: $key")
            }
        }
        try {
            h.state.refreshPins()
            h.platform.online(false)
            h.toggle("b", pin = true)
            runCurrent()
            assertEquals(listOf("a"), h.pinned())
            assertEquals(listOf("GET /api/channel-pins"), h.requests)
            assertEquals(h.session.t("common.errors.network"), h.session.toast)

            h.session.toast = null
            h.platform.online(true)
            h.toggle("b", pin = true)
            assertEquals(listOf("a", "b"), h.pinned())
            settle { h.pinned() == listOf("a") }
            assertEquals(listOf("a"), h.pinned())
            assertEquals(h.session.t("common.errors.network"), h.session.toast)
        } finally {
            h.close()
        }
    }
}
