package zoo

import io.ktor.client.HttpClient
import io.ktor.client.engine.mock.*
import io.ktor.http.*
import io.ktor.http.content.TextContent
import kotlin.test.*
import kotlinx.coroutines.*
import kotlinx.coroutines.test.*
import kotlinx.serialization.json.*

@OptIn(ExperimentalCoroutinesApi::class)
class BubbleControllerTest {
    @Test
    fun bubbleRetriesLatestContentSerializesWritesAndClearsOnExit() = runTest {
        val platform = SessionTestPlatform()
        val writes = mutableListOf<Row>()
        val http =
            HttpClient(MockEngine) {
                engine {
                    dispatcher = StandardTestDispatcher(testScheduler)
                    addHandler { request ->
                        if (request.url.encodedPath != "/api/bubble") awaitCancellation()
                        if (request.method == HttpMethod.Get) respond("[]")
                        else {
                            writes +=
                                json
                                    .parseToJsonElement((request.body as TextContent).text)
                                    .jsonObject
                            if (writes.size == 1) respond("{}", HttpStatusCode.ServiceUnavailable)
                            else respond("{\"ok\":true,\"server_time\":1767344400000}")
                        }
                    }
                }
            }
        val repo =
            Repository(
                Config("https://zoo.test", "/shapes", "alice", false, txidMode = "none"),
                platform,
                http,
                backgroundScope,
            )
        val app = Session(repo, backgroundScope, Environment())
        val controller = BubbleController(app)
        controller.restoreDraft("first draft")
        val job = backgroundScope.launch { controller.run() }
        runCurrent()
        assertEquals("first draft", controller.input.value)
        assertEquals(listOf(""), writes.map { it.text("content") })
        assertFalse(controller.sharing.value)
        controller.edit("latest draft")
        advanceTimeBy(1400)
        runCurrent()
        assertEquals("latest draft", writes.last().text("content"))
        assertTrue(controller.sharing.value)
        job.cancelAndJoin()
        assertEquals("", writes.last().text("content"))
        assertEquals(writes.indices.map { it + 1 }, writes.map { it.text("seq").toInt() })
        assertTrue(platform.exits.last().flag("clear"))
        assertFalse(controller.sharing.value)
        app.close()
    }

    @Test
    fun failedFinalBubbleClearKeepsTheKeepaliveSnapshot() = runTest {
        val platform = SessionTestPlatform()
        var writes = 0
        val http =
            HttpClient(MockEngine) {
                engine {
                    dispatcher = StandardTestDispatcher(testScheduler)
                    addHandler { request ->
                        if (
                            request.url.encodedPath != "/api/bubble" ||
                                request.method == HttpMethod.Get
                        )
                            awaitCancellation()
                        writes++
                        if (writes == 1) respond("{\"ok\":true}")
                        else respond("{}", HttpStatusCode.ServiceUnavailable)
                    }
                }
            }
        val repo =
            Repository(
                Config("https://zoo.test", "/shapes", "alice", false, txidMode = "none"),
                platform,
                http,
                backgroundScope,
            )
        val app = Session(repo, backgroundScope, Environment())
        val controller = BubbleController(app)
        controller.edit("shared")
        val job = backgroundScope.launch { controller.run() }
        runCurrent()
        assertTrue(controller.sharing.value)
        job.cancelAndJoin()
        assertEquals(2, writes)
        assertFalse(platform.exits.last().flag("clear"))
        assertEquals("", platform.exits.last().nested("body").text("content"))
        app.close()
    }
}
