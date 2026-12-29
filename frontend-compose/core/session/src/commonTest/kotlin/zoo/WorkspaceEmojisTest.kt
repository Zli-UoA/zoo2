@file:OptIn(kotlinx.coroutines.ExperimentalCoroutinesApi::class)
package zoo

import io.ktor.client.HttpClient
import io.ktor.client.engine.mock.*
import io.ktor.http.*
import kotlin.test.*
import kotlinx.coroutines.*
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.test.*

class WorkspaceEmojisTest {
    private class Browser(val cache: MutableMap<String, String> = mutableMapOf()) : Platform {
        override suspend fun headers() = emptyMap<String, String>()

        override suspend fun readCache(key: String): String? = cache[key]

        override suspend fun writeCache(key: String, value: String) { cache[key] = value }

        override suspend fun removeCache(key: String) { cache.remove(key) }

        override fun uuid() = "apub-test"

        override fun now() = "2026-11-01T10:00:00Z"

        override fun navigate(path: String) {}

        override fun action(name: String) {}

        override fun translate(key: String, args: Map<String, String>) = key

        override fun time(timestamp: String) = timestamp

        override fun day(timestamp: String) = timestamp
    }

    private fun TestScope.app(
        profiles: String = "{\"accounts\":[]}",
        browser: Browser = Browser(),
        handler: MockRequestHandler,
    ): Session {
        val http =
            HttpClient(MockEngine) {
                engine {
                    dispatcher = StandardTestDispatcher(testScheduler)
                    addHandler { request ->
                        if (request.url.encodedPath == "/api/emoji-accounts")
                            respond(profiles, headers = headersOf(HttpHeaders.ContentType, "application/json"))
                        else handler.invoke(this, request)
                    }
                }
            }
        return Session(
            Repository(
                Config("https://zoo.test", "/shapes", "alice", false, txidMode = "none"),
                browser,
                http,
                backgroundScope,
            ),
            backgroundScope,
            Environment(),
        )
    }

    @Test
    fun accountProfilesComeFromTheDedicatedDirectory() = runTest {
        val session = app(profiles = """{"accounts":[{"username":"alice","display_name":"AuthZ name","avatar_url":null}]}""") { request ->
            error("Account profiles must not request the custom catalog: ${request.url}")
        }
        session.accountProfileUpdates.first()
        assertEquals("AuthZ name", session.accountProfiles.single().text("display_name"))
        assertSame(session.accountProfiles.single(), session.mentionProfiles["alice"])
        assertTrue(session.workspaceEmojis.isEmpty())
    }

    @Test
    fun concurrentConsumersShareTheCatalogAndExplicitRefreshBypassesTheInterval() = runTest {
        var requests = 0
        val session = app { request ->
            if (request.url.encodedPath != "/api/emojis") awaitCancellation()
            requests++
            respond("[{\"name\":\"cat\"}]", headers = headersOf(HttpHeaders.ContentType, "application/json"))
        }
        coroutineScope { repeat(20) { launch { session.loadWorkspaceEmojis() } } }
        assertEquals(1, requests)
        assertEquals("cat", session.workspaceEmojis.single().text("name"))
        session.loadWorkspaceEmojis(force = true)
        assertEquals(2, requests)
    }
    @Test
    fun refreshingAfterRegistrationAndDeletionShowsChangesImmediately() = runTest {
        var name = "cat"
        var requests = 0
        val session = app { request ->
            if (!request.url.encodedPath.startsWith("/api/emojis")) awaitCancellation()
            when (request.method) {
                HttpMethod.Post -> { name = "dog"; respond("{}") }
                HttpMethod.Delete -> { name = ""; respond("{}") }
                else -> {
                    requests++
                    respond(if (name.isEmpty()) "[]" else "[{\"name\":\"$name\"}]",
                        headers = headersOf(HttpHeaders.ContentType, "application/json"))
                }
            }
        }
        session.loadWorkspaceEmojis()
        session.api.request("/api/emojis", "POST")
        session.loadWorkspaceEmojis(force = true)
        assertEquals("dog", session.workspaceEmojis.single().text("name"))
        session.api.request("/api/emojis/dog", "DELETE")
        session.loadWorkspaceEmojis(force = true)
        assertTrue(session.workspaceEmojis.isEmpty())
        assertEquals(3, requests)
    }

    @Test
    fun emptyCatalogIsFreshOnlyUntilTheSessionCacheExpires() = runTest {
        val session = app { request ->
            if (request.url.encodedPath != "/api/emojis") awaitCancellation()
            respond("[]", headers = headersOf(HttpHeaders.ContentType, "application/json"))
        }
        assertFalse(session.workspaceEmojiCatalogIsFresh())
        session.loadWorkspaceEmojis()
        assertTrue(session.workspaceEmojiCatalogIsFresh())
        assertFalse(session.workspaceEmojiCatalogIsFresh(
            kotlin.time.Clock.System.now().toEpochMilliseconds() + 24 * 60 * 60 * 1000L,
        ))
    }

    @Test
    fun explicitRetryDoesNotWaitAfterAnError() = runTest {
        var requests = 0
        val session = app { request ->
            if (request.url.encodedPath != "/api/emojis") awaitCancellation()
            requests++
            if (requests == 1) respond("{}", HttpStatusCode.ServiceUnavailable)
            else respond("[]", headers = headersOf(HttpHeaders.ContentType, "application/json"))
        }
        assertFailsWith<Exception> { session.loadWorkspaceEmojis() }
        assertTrue(session.workspaceEmojiError)
        session.loadWorkspaceEmojis(force = true)
        assertFalse(session.workspaceEmojiError)
        assertEquals(2, requests)
    }


    @Test
    fun offlineCatalogNeverSendsAGetAndAForbiddenResponsePurgesTheDisplayAndEtag() = runTest {
        val browser = Browser()
        var calls = 0
        val handler: MockRequestHandler = { request ->
            if (request.url.encodedPath != "/api/emojis") awaitCancellation()
            if (++calls == 1) respond("""[{"name":"cat","url":"https://example.org/cat","other":"private","aliases":["neko"]}]""", headers = headersOf(HttpHeaders.ETag, "v1"))
            else respond("{}", HttpStatusCode.Forbidden)
        }
        app(browser = browser, handler = handler).loadWorkspaceEmojis()
        val second = app(browser = browser, handler = handler)
        second.update(second.env.copy(online = false))
        second.loadWorkspaceEmojis(force = true)
        assertEquals(1, calls)
        assertEquals("cat", second.workspaceEmojis.single().text("name"))
        assertEquals("https://example.org/cat", second.workspaceEmojiIndex[":neko:"])
        assertFalse(second.workspaceEmojis.single().present("other"))
        second.update(second.env.copy(online = true))
        assertFailsWith<ApiException> { second.loadWorkspaceEmojis(force = true) }
        assertTrue(second.workspaceEmojis.isEmpty())
        assertTrue(browser.cache.keys.none { it.startsWith("emoji-catalog:") })
    }

    @Test
    fun savedCatalogIsShownAtOnceAndRevalidatedWithTheEtag() = runTest {
        val browser = Browser()
        var conditional = emptyList<String?>()
        val handler: MockRequestHandler = { request ->
            if (request.url.encodedPath != "/api/emojis") awaitCancellation()
            conditional = conditional + request.headers[HttpHeaders.IfNoneMatch]
            if (request.headers[HttpHeaders.IfNoneMatch] == "\"v1\"") respond("", HttpStatusCode.NotModified, headersOf(HttpHeaders.ETag, "\"v1\""))
            else respond(
                "[{\"name\":\"cat\"}]",
                headers = headersOf(HttpHeaders.ContentType to listOf("application/json"), HttpHeaders.ETag to listOf("\"v1\"")),
            )
        }
        app(browser = browser, handler = handler).loadWorkspaceEmojis()
        assertEquals(listOf<String?>(null), conditional)
        // 再起動: 保存済みの一覧が期限内なら、取得せずに表示する。
        val restarted = app(browser = browser, handler = handler)
        restarted.loadWorkspaceEmojis()
        assertEquals("cat", restarted.workspaceEmojis.single().text("name"))
        assertEquals(1, conditional.size)
        // 手動の再読み込みはETagで再検証し、304なら一覧を保つ。
        restarted.loadWorkspaceEmojis(force = true)
        assertEquals("\"v1\"", conditional.last())
        assertEquals("cat", restarted.workspaceEmojis.single().text("name"))
    }

    @Test
    fun unknownNamesRevalidateOncePerEtagWithinTheMinimumInterval() = runTest {
        var requests = 0
        val session = app { request ->
            if (request.url.encodedPath != "/api/emojis") awaitCancellation()
            requests++
            respond(
                "[{\"name\":\"cat\"}]",
                headers = headersOf(HttpHeaders.ContentType to listOf("application/json"), HttpHeaders.ETag to listOf("\"v1\"")),
            )
        }
        // 通信は実スレッドで進むため、実時間で待つ。
        suspend fun settle(expected: Int) = withContext(Dispatchers.Default) {
            withTimeout(5_000) { while (requests < expected) delay(10) }
            delay(100)
        }
        session.noteUnknownEmojis(listOf("dog"))
        settle(0)
        assertEquals(0, requests) // 一覧が未取得なら何もしない
        session.loadWorkspaceEmojis()
        session.noteUnknownEmojis(listOf("cat"))
        settle(1)
        assertEquals(1, requests) // 既知の名前では再検証しない
        session.noteUnknownEmojis(listOf("dog"))
        settle(2)
        assertEquals(2, requests)
        session.noteUnknownEmojis(listOf("dog", "bird"))
        settle(2)
        assertEquals(2, requests) // 最短間隔の内
    }
}
