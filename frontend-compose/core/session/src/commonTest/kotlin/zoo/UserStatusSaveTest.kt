@file:OptIn(kotlinx.coroutines.ExperimentalCoroutinesApi::class)

package zoo

import io.ktor.client.HttpClient
import io.ktor.client.engine.mock.*
import io.ktor.http.*
import kotlin.test.*
import kotlinx.coroutines.*
import kotlinx.coroutines.test.*
import kotlinx.serialization.json.jsonObject

class UserStatusSaveTest {
    private class Browser : Platform {
        override suspend fun headers() = emptyMap<String, String>()
        override suspend fun readCache(key: String): String? = null
        override suspend fun writeCache(key: String, value: String) {}
        override fun uuid() = "status-test"
        override fun now() = "2026-12-27T03:00:00Z"
        override fun navigate(path: String) {}
        override fun action(name: String) {}
        override fun translate(key: String, args: Map<String, String>) = key
        override fun time(timestamp: String) = timestamp
        override fun day(timestamp: String) = timestamp
    }

    @Test
    fun aSecondSaveIsSentOnlyAfterTheFirstResponseSoItIsNotOverwritten() = runTest {
        // サーバーは届いた順に書き込む。先の PATCH の応答を止めている間に、次の保存を始める。
        val firstResponse = CompletableDeferred<Unit>()
        var stored = ""
        val received = mutableListOf<String>()
        val http = HttpClient(MockEngine) {
            engine {
                dispatcher = StandardTestDispatcher(testScheduler)
                addHandler { request ->
                    if (request.url.encodedPath != "/api/users/me/profile") awaitCancellation()
                    val body = request.body.toByteArray().decodeToString()
                    received += json.parseToJsonElement(body).jsonObject.text("status_text")
                    if (received.size == 1) firstResponse.await()
                    stored = body
                    respond(body, headers = headersOf(HttpHeaders.ContentType, "application/json"))
                }
            }
        }
        val session = Session(
            Repository(Config("https://zoo.test", "/shapes", "me", false, txidMode = "none"), Browser(), http, backgroundScope),
            backgroundScope,
            Environment(),
        )

        val first = async { session.saveUserStatus(UserStatus("🍱", "昼休み")) }
        runCurrent()
        val second = async { session.saveUserStatus(UserStatus("", "会議中")) }
        runCurrent()
        assertEquals(listOf("昼休み"), received)

        firstResponse.complete(Unit)
        assertEquals("昼休み", first.await().text)
        assertEquals("会議中", second.await().text)
        assertEquals(listOf("昼休み", "会議中"), received)
        assertEquals("会議中", json.parseToJsonElement(stored).jsonObject.text("status_text"))
    }
}
