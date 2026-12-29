package zoo

import io.ktor.client.HttpClient
import io.ktor.client.engine.mock.*
import io.ktor.http.*
import kotlin.test.*
import kotlinx.coroutines.*
import kotlinx.coroutines.test.*
import zoo.android.NavigationHistory
import zoo.android.SearchWindow
import zoo.android.ui.TimelineMedia
import zoo.android.ui.TimelineMediaKind
import zoo.android.ui.TimelineMediaSelection

@OptIn(ExperimentalCoroutinesApi::class)
class GlobalSearchControllerTest {
    private class Browser : Platform {
        override suspend fun headers() = emptyMap<String, String>()

        override suspend fun readCache(key: String): String? = null

        override suspend fun writeCache(key: String, value: String) {}

        override fun uuid() = "search-test"

        override fun now() = "2026-11-21T09:00:00Z"

        override fun navigate(path: String) {}

        override fun action(name: String) {}

        override fun translate(key: String, args: Map<String, String>) = key

        override fun time(timestamp: String) = timestamp

        override fun day(timestamp: String) = timestamp
    }

    private fun TestScope.app(handler: MockRequestHandler): Session {
        val http =
            HttpClient(MockEngine) {
                engine {
                    dispatcher = StandardTestDispatcher(testScheduler)
                    addHandler { request ->
                        // Shape subscriptions are unrelated traffic; observe only /api/search.
                        if (request.url.encodedPath != "/api/search") awaitCancellation()
                        handler(request)
                    }
                }
            }
        return Session(
            Repository(
                Config("https://zoo.test", "/shapes", "alice", false, txidMode = "none"),
                Browser(),
                http,
                backgroundScope,
            ),
            backgroundScope,
            Environment(),
        )
    }

    private fun page(ids: List<String>, cursor: String?, until: String?) =
        obj(
                "items" to kotlinx.serialization.json.JsonArray(ids.map { obj("id" to it, "channel_id" to "c") }),
                "next_cursor" to cursor,
                "searched_until" to until,
            )
            .toString()

    @Test
    fun anOldResponseAfterReconnectCannotReplaceOrDenyTheVisiblePage() = runTest {
        for (denied in listOf(false, true)) {
            val obsolete = CompletableDeferred<Unit>()
            val fresh = CompletableDeferred<Unit>()
            var requests = 0
            val session = app {
                when (++requests) {
                    1 -> respond(page(listOf("visible"), null, null))
                    2 -> {
                        obsolete.await()
                        if (denied) respond("{}", HttpStatusCode.Forbidden)
                        else respond(page(listOf("obsolete"), null, null))
                    }
                    else -> { fresh.await(); respond(page(listOf("fresh"), null, null)) }
                }
            }
            val search = GlobalSearchController(session)
            search.search("会議")
            runCurrent()
            search.refresh()
            runCurrent()
            session.update(session.env, reconnect = true)
            obsolete.complete(Unit)
            runCurrent()
            assertEquals(listOf("visible"), search.items.map { it.text("id") })
            assertFalse(search.error)
            fresh.complete(Unit)
            runCurrent()
            assertEquals(listOf("fresh"), search.items.map { it.text("id") })
            assertEquals(3, requests)
            session.close()
        }
    }

    @Test
    fun windowsShareTheRequestButClosingOneDoesNotDiscardTheOtherResult() = runTest {
        val release = CompletableDeferred<Unit>()
        var requests = 0
        val session = app {
            if (++requests == 1) {
                release.await()
                respond(page(listOf("hit"), "next", null))
            } else respond("{}", HttpStatusCode.Forbidden)
        }
        val first = GlobalSearchController(session)
        val second = GlobalSearchController(session)
        first.search("会議")
        second.search("会議")
        runCurrent()
        first.setVisible(false)
        release.complete(Unit)
        runCurrent()
        assertEquals(1, requests)
        assertFalse(first.loaded)
        assertEquals("hit", second.items.single().text("id"))
        second.loadOlder()
        runCurrent()
        assertTrue(second.error)
        assertFalse(second.loaded)
        assertNull(second.nextCursor)
        session.close()
    }

    @Test
    fun hiddenWindowResumesOnlyTheInterruptedCursorAndKeepsItsFirstPage() = runTest {
        val cursors = mutableListOf<String?>()
        val session = app { request ->
            val cursor = request.url.parameters["cursor"]
            cursors += cursor
            when {
                cursor == null -> respond(page(listOf("one"), "next", "2025-12"))
                cursors.size == 2 -> awaitCancellation()
                else -> respond(page(listOf("one", "two"), null, "2024-12"))
            }
        }
        val search = GlobalSearchController(session, initiallyVisible = false)
        search.search("会議")
        runCurrent()
        assertTrue(cursors.isEmpty())
        search.setVisible(true)
        runCurrent()
        search.loadOlder()
        runCurrent()
        search.setVisible(false)
        runCurrent()
        assertEquals(listOf(null, "next"), cursors)
        assertEquals(listOf("one"), search.items.map { it.text("id") })
        search.setVisible(true)
        search.setVisible(true)
        runCurrent()
        assertEquals(listOf(null, "next", "next"), cursors)
        assertEquals(listOf("one", "two"), search.items.map { it.text("id") })
        assertFalse(search.loadingOlder || search.error)
        session.close()
    }

    @Test
    fun deletedMessageAndItsAttachmentsStayOutOfLaterSearchResponses() = runTest {
        val hits = kotlinx.serialization.json.JsonArray(listOf(
            obj("id" to "parent", "kind" to "message", "channel_id" to "c"),
            obj("id" to "attachment", "kind" to "file", "message_id" to "parent", "channel_id" to "c"),
            obj("id" to "other", "kind" to "message", "channel_id" to "c"),
        ))
        val session = app { respond(obj("items" to hits).toString()) }
        val window = SearchWindow(session, NavigationHistory(), backgroundScope)
        val search = window.results
        search.setVisible(true)
        search.search("photo")
        runCurrent()
        val image = TimelineMedia("attachment", "photo.png", TimelineMediaKind.Image)
        val preview = TimelineMediaSelection(listOf(image), 0, ChannelLinkTarget("c", "parent"))
        assertFalse(window.unavailable(preview, LinkedMessageState(LinkedRow.Loading)))
        assertTrue(window.unavailable(preview, LinkedMessageState(accessRejected = true)))
        assertTrue(window.unavailable(preview, LinkedMessageState(hasCiphertext = true)))
        // 権限変更・暗号化を検知したらプレビューだけ閉じる。削除が確定するまで結果はそのまま保つ。
        assertEquals(3, search.items.size)
        assertTrue(window.unavailable(preview, LinkedMessageState(LinkedRow.Missing)))
        assertEquals(listOf("other"), search.items.map { it.text("id") })
        search.refresh()
        runCurrent()
        assertEquals(listOf("other"), search.items.map { it.text("id") })
        session.close()
    }

    @Test
    fun olderPagesUseTheEncodedCursorAndShortPagesKeepTheCursor() = runTest {
        val requests = mutableListOf<Parameters>()
        val cursor = """{"m":24310,"at":null,"id":null}"""
        val app = app { request ->
            requests += request.url.parameters
            when (request.url.parameters["cursor"]) {
                null -> respond(page(listOf("one"), cursor, "2025-12"))
                cursor -> respond(page(emptyList(), "{\"m\":24298}", "2024-12"))
                else -> respond(page(listOf("two"), null, "2024-06"))
            }
        }
        val search = GlobalSearchController(app, backgroundScope)
        search.search("  会議  資料 ", GlobalSearchType.Files)
        assertTrue(search.loading)
        runCurrent()
        assertEquals("会議  資料", requests.single()["q"])
        assertEquals("files", requests.single()["type"])
        assertNull(requests.single()["cursor"])
        assertEquals(listOf("one"), search.items.map { it.text("id") })
        assertEquals(cursor, search.nextCursor)
        assertEquals("2025-12", search.searchedUntil)
        assertFalse(search.loading)

        search.loadOlder()
        search.loadOlder()
        assertTrue(search.loadingOlder)
        runCurrent()
        assertEquals(2, requests.size, "A second tap while loading must not send another request")
        assertEquals(cursor, requests[1]["cursor"])
        // Nothing in the next 12 months, but the server still has older months.
        assertEquals(listOf("one"), search.items.map { it.text("id") })
        assertEquals("{\"m\":24298}", search.nextCursor)
        assertEquals("2024-12", search.searchedUntil)

        search.loadOlder()
        runCurrent()
        assertEquals(listOf("one", "two"), search.items.map { it.text("id") })
        assertNull(search.nextCursor)
        search.loadOlder()
        runCurrent()
        assertEquals(3, requests.size)
        app.close()
    }

    @Test
    fun requestsAreSerialAndStaleResultsAreDropped() = runTest {
        val gates = mutableMapOf<String, CompletableDeferred<Unit>>()
        val started = mutableListOf<String>()
        var active = 0
        var maxActive = 0
        val app = app { request ->
            val q = request.url.parameters["q"]!!
            started += q
            active++
            maxActive = maxOf(maxActive, active)
            try {
                gates.getOrPut(q) { CompletableDeferred() }.await()
            } finally {
                active--
            }
            respond(page(listOf("$q-${request.url.parameters["type"]}"), null, "2026-01"))
        }
        val search = GlobalSearchController(app, backgroundScope)
        search.search("a")
        runCurrent()
        search.search("ab")
        search.search("abc")
        search.search("abc", GlobalSearchType.Files)
        runCurrent()
        assertEquals(listOf("a"), started, "Newer queries wait for the running request")
        gates.getOrPut("a") { CompletableDeferred() }.complete(Unit)
        runCurrent()
        assertEquals(listOf("a", "abc"), started, "Only the latest query is sent next")
        assertTrue(search.items.isEmpty(), "The stale result for 'a' is dropped")
        assertTrue(search.loading)
        gates.getOrPut("abc") { CompletableDeferred() }.complete(Unit)
        runCurrent()
        assertEquals(listOf("abc-files"), search.items.map { it.text("id") })
        assertEquals(1, maxActive)
        search.search(" abc ", GlobalSearchType.Files)
        runCurrent()
        assertEquals(2, started.size, "The same query and kind does not search again")

        search.search("")
        assertFalse(search.loading)
        assertTrue(search.items.isEmpty())
        runCurrent()
        assertEquals(2, started.size, "An empty query is not sent")
        app.close()
    }

    @Test
    fun failuresKeepLoadedRowsAndRetryTheSameRequest() = runTest {
        var reject = false
        val requests = mutableListOf<Parameters>()
        val app = app { request ->
            requests += request.url.parameters
            if (reject) respond("{}", HttpStatusCode.InternalServerError)
            else if (request.url.parameters["cursor"] == null) respond(page(listOf("one"), "next", "2026-01"))
            else respond(page(listOf("two"), null, "2025-01"))
        }
        val search = GlobalSearchController(app, backgroundScope)
        reject = true
        search.search("x")
        runCurrent()
        assertTrue(search.error)
        assertFalse(search.loaded)
        assertFalse(search.loading)
        reject = false
        search.retry()
        assertTrue(search.loading)
        runCurrent()
        assertFalse(search.error)
        assertEquals(listOf("one"), search.items.map { it.text("id") })

        reject = true
        search.loadOlder()
        runCurrent()
        assertTrue(search.error)
        assertFalse(search.loadingOlder)
        assertEquals(listOf("one"), search.items.map { it.text("id") }, "A failed older page keeps loaded rows")
        assertEquals("next", search.nextCursor)
        search.loadOlder()
        runCurrent()
        assertEquals(3, requests.size, "Older pages wait for an explicit retry after a failure")
        reject = false
        search.retry()
        runCurrent()
        assertEquals("next", requests.last()["cursor"])
        assertEquals(listOf("one", "two"), search.items.map { it.text("id") })
        assertNull(search.nextCursor)
        app.close()
    }

    @Test
    fun refreshSearchesTheSameWordsAgainAndStaleResultsAreReloadedOnReopen() = runTest {
        var served = 0
        val second = CompletableDeferred<Unit>()
        val app = app {
            when (++served) {
                2 -> {
                    second.await()
                    respond("{}", HttpStatusCode.ServiceUnavailable)
                }
                3 -> respond(page(emptyList(), null, null))
                else -> respond(page(listOf("r$served"), "more", "2025-12"))
            }
        }
        val search = GlobalSearchController(app, backgroundScope)
        search.search("会議")
        runCurrent()
        assertEquals(listOf("r1"), search.items.map { it.text("id") })
        search.search("会議")
        runCurrent()
        assertEquals(1, served, "The same words alone do not search again")
        search.refresh()
        runCurrent()
        assertTrue(search.loading && search.loaded)
        assertEquals(listOf("r1"), search.items.map { it.text("id") })
        second.complete(Unit)
        runCurrent()
        assertTrue(search.error)
        assertEquals(listOf("r1"), search.items.map { it.text("id") })
        assertEquals("more", search.nextCursor)
        search.retry()
        runCurrent()
        assertTrue(search.loaded)
        assertTrue(search.items.isEmpty())
        assertNull(search.nextCursor)

        val fetched = kotlin.time.Clock.System.now().toEpochMilliseconds()
        search.refreshIfStale(fetched + GlobalSearchController.REUSE_MS - 60_000)
        runCurrent()
        assertEquals(3, served)
        search.refreshIfStale(fetched + GlobalSearchController.REUSE_MS + 60_000)
        runCurrent()
        assertEquals(listOf("r4"), search.items.map { it.text("id") })
        search.search("会議", GlobalSearchType.Files)
        assertFalse(search.loaded)
        assertTrue(search.items.isEmpty())
        app.close()
    }

    @Test
    fun wordsTheServerRejectsAreNotSent() = runTest {
        var served = 0
        val app = app { served++; respond(page(emptyList(), null, null)) }
        val search = GlobalSearchController(app, backgroundScope)
        search.search("a b c d e f")
        runCurrent()
        search.search("x".repeat(MAX_SEARCH_TERM_CHARS + 1))
        runCurrent()
        assertEquals(0, served)
        assertFalse(search.loading)
        assertFalse(search.error)
        app.close()
    }

    @Test
    fun filtersAreSentAsCommaSeparatedIdsAndFlagsAndKeptForOlderPages() = runTest {
        val requests = mutableListOf<Parameters>()
        val app = app { request ->
            requests += request.url.parameters
            respond(page(listOf("one"), if (request.url.parameters["cursor"] == null) "next" else null, "2025-12"))
        }
        val search = GlobalSearchController(app, backgroundScope)
        search.search("会議", GlobalSearchType.Messages,
            GlobalSearchFilters(from = listOf("u1", " u2 ", "u1", ""), channels = listOf("c1"), mine = true, noBots = true))
        runCurrent()
        search.loadOlder()
        runCurrent()
        assertEquals(2, requests.size)
        for (request in requests) {
            assertEquals("u1,u2", request["user_id"])
            assertEquals("c1", request["channel_id"])
            assertEquals("true", request["involving_me"])
            assertEquals("true", request["exclude_bots"])
        }
        assertEquals("next", requests[1]["cursor"])
    }
}
