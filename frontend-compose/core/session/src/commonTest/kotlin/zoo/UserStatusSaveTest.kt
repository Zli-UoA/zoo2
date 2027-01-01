@file:OptIn(kotlinx.coroutines.ExperimentalCoroutinesApi::class)

package zoo

import io.ktor.client.HttpClient
import io.ktor.client.plugins.HttpTimeout
import io.ktor.client.engine.mock.*
import io.ktor.http.*
import kotlin.test.*
import kotlinx.coroutines.*
import kotlinx.coroutines.test.*
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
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

        val first = async { session.saveUserStatus(UserStatus("🍱", "昼休み"), null) }
        runCurrent()
        val second = async { session.saveUserStatus(UserStatus("", "会議中"), null) }
        runCurrent()
        assertEquals(listOf("昼休み"), received)

        firstResponse.complete(Unit)
        assertEquals("昼休み", first.await().status.text)
        assertEquals("会議中", second.await().status.text)
        assertEquals(listOf("昼休み", "会議中"), received)
        assertEquals("会議中", json.parseToJsonElement(stored).jsonObject.text("status_text"))
    }

    private fun session(scope: CoroutineScope, http: HttpClient) = Session(
        Repository(Config("https://zoo.test", "/shapes", "me", false, txidMode = "none"), Browser(), http, scope),
        scope,
        Environment(),
    )

    @Test
    fun aSaveSendsTheBaseRevAndAConflictAdoptsTheCurrentProfile() = runTest {
        val bodies = mutableListOf<JsonObject>()
        val current = """{"status_text":"外出中","status_emoji":"🚃","status_expires_at":null,"profile_rev":5}"""
        val http = HttpClient(MockEngine) {
            engine {
                dispatcher = StandardTestDispatcher(testScheduler)
                addHandler { request ->
                    if (request.url.encodedPath != "/api/users/me/profile") awaitCancellation()
                    bodies += json.parseToJsonElement(request.body.toByteArray().decodeToString()).jsonObject
                    respond("""{"error":"profile_conflict","profile":$current}""", HttpStatusCode.Conflict,
                        headersOf(HttpHeaders.ContentType, "application/json"))
                }
            }
        }
        val session = session(backgroundScope, http)

        val conflict = assertFailsWith<UserStatusConflict> { session.saveUserStatus(UserStatus("", "会議中"), 4) }
        assertEquals(JsonPrimitive(4), bodies.single()["base_rev"])
        // 書き込まれなかった。サーバーの現在値と版を本人の値として受け取り、次の保存はこの版を基準にする。
        assertEquals(OwnUserStatus(UserStatus("🚃", "外出中"), 5), conflict.current)
        runCurrent()
        assertEquals(OwnUserStatusState(OwnUserStatus(UserStatus("🚃", "外出中"), 5), false, synced = true), session.ownUserStatus.value)
    }

    @Test
    fun aLateConflictCarriesTheNewestKnownRevisionInsteadOfTheOlderAnswer() = runTest {
        // 版 3 で解除を送った。サーバーは版 4（未設定）で 409 を作ったが、その応答より先に、別の端末が保存した版 5 の
        // 「外出中」の行を受け取っていた。
        val answer = """{"status_text":"","status_emoji":"","status_expires_at":null,"profile_rev":4}"""
        val http = HttpClient(MockEngine) {
            engine {
                dispatcher = StandardTestDispatcher(testScheduler)
                addHandler { request ->
                    if (request.url.encodedPath != "/api/users/me/profile") awaitCancellation()
                    respond("""{"error":"profile_conflict","profile":$answer}""", HttpStatusCode.Conflict,
                        headersOf(HttpHeaders.ContentType, "application/json"))
                }
            }
        }
        val newer = obj("id" to "me", "status_emoji" to "🚃", "status_text" to "外出中", "status_expires_at" to null, "profile_rev" to "5")
        val session = Session(
            Repository(Config("https://zoo.test", "/shapes", "me", false, txidMode = "none"), Browser(), http, backgroundScope,
                initialUsers = listOf(newer)),
            backgroundScope, Environment(),
        )
        val conflict = assertFailsWith<UserStatusConflict> { session.saveUserStatus(UserStatus.Empty, 3) }
        // 遅れて届いた版 4 ではなく、すでに受け取った版 5 を競合の現在値にする（表示と次の base_rev に使う）。
        assertEquals(OwnUserStatus(UserStatus("🚃", "外出中"), 5), conflict.current)
    }

    @Test
    fun aSaveWithoutAResponseFailsAfterFifteenSeconds() = runTest {
        val http = HttpClient(MockEngine) {
            // 既定の上限（Android の 120 秒）より、保存の上限を優先する。
            install(HttpTimeout) { requestTimeoutMillis = 120_000 }
            engine {
                dispatcher = StandardTestDispatcher(testScheduler)
                addHandler { awaitCancellation() }
            }
        }
        val session = session(backgroundScope, http)
        val save = async { runCatching { session.saveUserStatus(UserStatus("", "会議中"), 1) } }
        runCurrent()
        assertTrue(session.ownUserStatus.value.saving)
        advanceTimeBy(USER_STATUS_SAVE_TIMEOUT_MS - 1)
        assertFalse(save.isCompleted)
        advanceTimeBy(2)
        runCurrent()
        assertTrue(save.isCompleted)
        assertIs<IllegalStateException>(save.await().exceptionOrNull(), "15 秒で待つのをやめる")
        assertFalse(session.ownUserStatus.value.saving)
    }

    @Test
    fun aSlowTokenRefreshDoesNotKeepASaveWaitingPastFifteenSeconds() = runTest {
        // 認証ヘッダーの取得（トークンの更新）は取り消せず、30 秒かかる。
        var sent = 0
        val http = HttpClient(MockEngine) {
            engine {
                dispatcher = StandardTestDispatcher(testScheduler)
                addHandler { request ->
                    if (request.url.encodedPath != "/api/users/me/profile") awaitCancellation()
                    sent++
                    respond(request.body.toByteArray().decodeToString(), headers = headersOf(HttpHeaders.ContentType, "application/json"))
                }
            }
        }
        val slow = object : Platform by Browser() {
            override suspend fun headers(): Map<String, String> {
                withContext(NonCancellable) { delay(30_000) }
                return emptyMap()
            }
        }
        val session = Session(
            Repository(Config("https://zoo.test", "/shapes", "me", false, txidMode = "none"), slow, http, backgroundScope),
            backgroundScope, Environment(),
        )
        val save = async { runCatching { session.saveUserStatus(UserStatus("", "会議中"), 1) } }
        advanceTimeBy(USER_STATUS_SAVE_TIMEOUT_MS + 1)
        runCurrent()
        assertTrue(save.isCompleted, "更新を待たず、15 秒で失敗とする")
        assertTrue(save.await().isFailure)
        assertFalse(session.ownUserStatus.value.saving)
        // 更新が終わった後も、保存は最後まで送る（届いたかは次の保存の base_rev で分かる）。
        advanceTimeBy(20_000)
        runCurrent()
        assertEquals(1, sent)
    }

    @Test
    fun aConflictAfterATimedOutSaveIsReportedAsAConflict() = runTest {
        // 最初の保存はサーバーで確定したが、応答が 15 秒以内に届かなかった。同じ版で保存し直すと 409 になる。
        // 自分の保存か別の端末の保存かは区別できないので、どちらも同じ競合として扱う。
        val bodies = mutableListOf<kotlinx.serialization.json.JsonObject>()
        val http = HttpClient(MockEngine) {
            install(HttpTimeout) { requestTimeoutMillis = 120_000 }
            engine {
                dispatcher = StandardTestDispatcher(testScheduler)
                addHandler { request ->
                    bodies += kotlinx.serialization.json.Json.parseToJsonElement(request.body.toByteArray().decodeToString()).jsonObject
                    if (bodies.size == 1) awaitCancellation()
                    respond("""{"error":"profile_conflict","profile":{"status_text":"会議中","status_emoji":"","status_expires_at":null,"profile_rev":2}}""",
                        HttpStatusCode.Conflict, headersOf(HttpHeaders.ContentType, "application/json"))
                }
            }
        }
        val session = session(backgroundScope, http)
        val first = async { runCatching { session.saveUserStatus(UserStatus("", "会議中"), 1) } }
        advanceTimeBy(USER_STATUS_SAVE_TIMEOUT_MS + 1)
        runCurrent()
        assertIs<IllegalStateException>(first.await().exceptionOrNull())
        val conflict = assertFailsWith<UserStatusConflict> { session.saveUserStatus(UserStatus("", "会議中"), 1) }
        assertEquals(listOf(JsonPrimitive(1), JsonPrimitive(1)), bodies.map { it["base_rev"] })
        assertEquals(OwnUserStatus(UserStatus("", "会議中"), 2), conflict.current)
    }
}
