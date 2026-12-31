@file:OptIn(kotlinx.coroutines.ExperimentalCoroutinesApi::class)

package zoo

import io.ktor.client.HttpClient
import io.ktor.client.engine.mock.*
import io.ktor.http.*
import kotlin.test.*
import kotlinx.coroutines.*
import kotlinx.coroutines.test.*

class ActivityPubNotificationsStateTest {
    @Test
    fun displayRowsKeepThePrefixThatFitsInFourMiBOfUtf8() = runTest {
        val first = obj("content" to "a".repeat(2_097_152))
        val second = obj("content" to ("猫".repeat(699_040) + "b"))
        val trailing = obj("content" to "c")
        val rows = listOf(first, second, trailing)
        val dispatcher = StandardTestDispatcher(testScheduler)

        val fitted = ActivityPubDisplay.rows(rows, 100, dispatcher)
        assertEquals(listOf(first, second), fitted.toList())
        assertEquals(4_194_304, fitted.toString().encodeToByteArray().size)
        assertEquals(listOf(first), ActivityPubDisplay.rows(rows, 1, dispatcher).toList())
        val larger = obj("content" to (second.text("content") + "猫"))
        assertEquals(listOf(first), ActivityPubDisplay.rows(listOf(first, larger, trailing), 100, dispatcher).toList())
    }

    private class Browser : Platform {
        override suspend fun headers() = emptyMap<String, String>()

        override suspend fun readCache(key: String): String? = null

        override suspend fun writeCache(key: String, value: String) {}

        override fun uuid() = "apub-test"

        override fun now() = "2026-11-01T10:00:00Z"

        override fun navigate(path: String) {}

        override fun action(name: String) {}

        override fun translate(key: String, args: Map<String, String>) = key

        override fun time(timestamp: String) = timestamp

        override fun day(timestamp: String) = timestamp
    }

    private fun TestScope.app(platform: Platform = Browser(), handler: MockRequestHandler): Session {
        val http =
            HttpClient(MockEngine) {
                engine {
                    dispatcher = StandardTestDispatcher(testScheduler)
                    addHandler(handler)
                }
            }
        return Session(
            Repository(
                Config("https://zoo.test", "/shapes", "alice", false, txidMode = "none"),
                platform,
                http,
                backgroundScope,
            ),
            backgroundScope,
            Environment(),
            activityPubDisplayDispatcher = StandardTestDispatcher(testScheduler),
        )
    }

    @Test
    fun restorationDropsOnlyNotificationsForAPostDiscardedDuringTheRead() = runTest {
        val readStarted = CompletableDeferred<Unit>()
        val deliver = CompletableDeferred<Unit>()
        val platform = object : Platform by Browser() {
            override suspend fun readCache(key: String): String? {
                if (key != ActivityPubDisplay.notifications) return null
                val beforeRevocation = """{"items":[{"id":"reply","post_id":"reply-post","target_post_id":"deleted"},
                    {"id":"like","post_id":"deleted"},
                    {"id":"read","post_id":"deleted","is_read":true},
                    {"id":"other","post_id":"kept"}],"unread_count":6}"""
                readStarted.complete(Unit)
                deliver.await()
                return beforeRevocation
            }
        }
        val app = app(platform) { awaitCancellation() }
        app.env = app.env.copy(online = false)
        val state = ActivityPubNotificationsState(app, StandardTestDispatcher(testScheduler)) { {} }
        try {
            val restoring = state.refresh()
            readStarted.await()
            state.discardPost("deleted")
            deliver.complete(Unit)
            restoring.join()
            assertEquals(listOf("other"), state.items.map { it.text("id") })
            assertEquals(4, state.unreadCount)
        } finally {
            state.close()
            app.close()
        }
    }

    @Test
    fun currentEmptyHeadWinsOverSlowStorageAndAMalformedSuccessIsNotAnEmptyHead() = runTest {
        for (malformed in listOf(false, true)) {
            val slow = CompletableDeferred<Unit>()
            val platform = object : Platform by Browser() {
                override suspend fun readCache(key: String): String? {
                    if (key != ActivityPubDisplay.notifications) return null
                    slow.await()
                    return """{"items":[{"id":"cached"}],"unread_count":1}"""
                }
            }
            var heads = 0
            val app = app(platform) { request ->
                if (request.url.encodedPath != "/api/activitypub/notifications") awaitCancellation()
                heads++
                respond(if (malformed) "{}" else """{"items":[],"unread_count":0}""")
            }
            val state = ActivityPubNotificationsState(app, StandardTestDispatcher(testScheduler)) { {} }
            try {
                state.refresh()
                runCurrent()
                assertEquals(1, heads)
                slow.complete(Unit)
                runCurrent()
                assertEquals(malformed, state.error)
                assertEquals(if (malformed) listOf("cached") else emptyList(), state.items.map { it.text("id") })
            } finally { slow.complete(Unit); state.close(); app.close() }
        }
    }

    @Test
    fun restoredHeadIsReplacedByOneAuthoritativeResponse() = runTest {
        val ready = CompletableDeferred<Unit>()
        val key = ActivityPubDisplay.notifications
        var saved = """{"items":[{"id":"saved","kind":"like","post_id":"p"}],"unread_count":1}"""
        val platform = object : Platform by Browser() {
            override suspend fun readCache(key: String) = saved.takeIf { key == ActivityPubDisplay.notifications }
            override suspend fun writeActivityPubDisplay(
                key: String, value: String, generation: Long, unavailable: Set<String>,
            ): Boolean {
                assertEquals(ActivityPubDisplay.notifications, key)
                saved = value
                return true
            }
        }
        var requests = 0
        val app = app(platform) { request ->
            if (request.url.encodedPath != "/api/activitypub/notifications") awaitCancellation()
            requests++
            ready.await()
            respond("""{"items":[],"unread_count":0}""", headers = headersOf(HttpHeaders.ContentType, "application/json"))
        }
        val state = ActivityPubNotificationsState(app, StandardTestDispatcher(testScheduler)) { {} }
        try {
            app.env = app.env.copy(online = false)
            state.ensureLoaded()
            runCurrent()
            assertEquals("saved", state.items.single().text("id"))
            assertEquals(1, state.unreadCount)
            assertEquals(0, requests)
            assertNull(state.nextCursor)

            app.env = app.env.copy(online = true)
            state.ensureLoaded()
            state.ensureLoaded()
            runCurrent()
            assertEquals(1, requests)
            assertEquals("saved", state.items.single().text("id"))
            ready.complete(Unit)
            runCurrent()
            assertTrue(state.items.isEmpty())
            assertEquals(0, state.unreadCount)
            assertTrue(platform.readActivityPubDisplay(key).array("items").rows().isEmpty())
        } finally {
            state.close()
            app.close()
        }
    }

    @Test
    fun confirmedReadActionsSurviveAnOfflineRestart() = runTest {
        val key = ActivityPubDisplay.notifications
        var saved = """{"items":[{"id":"one"},{"id":"two"}],"unread_count":2}"""
        val platform = object : Platform by Browser() {
            override suspend fun readCache(key: String) = saved.takeIf { key == ActivityPubDisplay.notifications }
            override suspend fun acknowledgeActivityPubDisplay(ids: Set<String>, allThroughVersion: Long?, knownUnread: Set<String>) {
                val head = json.parseToJsonElement(saved).objectOrEmpty()
                saved = ActivityPubDisplay.acknowledge(head, ids, allThroughVersion != null, knownUnread).toString()
            }

            override suspend fun writeActivityPubDisplay(
                key: String, value: String, generation: Long, unavailable: Set<String>,
            ): Boolean {
                saved = value
                return true
            }
        }
        val dispatcher = StandardTestDispatcher(testScheduler)
        val app = app(platform) {
            if (!it.url.encodedPath.endsWith("/read")) awaitCancellation()
            respond("{}")
        }
        app.env = app.env.copy(online = false)
        val state = ActivityPubNotificationsState(app, dispatcher) { {} }
        state.refresh().join()
        state.markRead(listOf("one"))
        state.acknowledge(setOf("two"))
        state.close()
        val reopened = ActivityPubNotificationsState(app, dispatcher) { {} }
        reopened.refresh().join()
        assertEquals(0, reopened.unreadCount)
        assertTrue(reopened.items.all { it.flag("is_read") })
        assertTrue(platform.readActivityPubDisplay(key, dispatcher).array("items").rows().all { it.flag("is_read") })
        reopened.close()
        app.close()
    }

    @Test
    fun displayJsonWorkUsesTheWorkerDispatcher() = runTest {
        val work = ArrayDeque<Runnable>()
        val dispatcher = object : CoroutineDispatcher() {
            override fun dispatch(context: kotlin.coroutines.CoroutineContext, block: Runnable) {
                work.addLast(block)
            }
        }
        val key = ActivityPubDisplay.notifications
        val platform = object : Platform by Browser() {
            override suspend fun readCache(key: String) = """{"items":[]}"""
            override suspend fun writeActivityPubDisplay(
                key: String, value: String, generation: Long, unavailable: Set<String>,
            ): Boolean = true
        }
        val read = async { platform.readActivityPubDisplay(key, dispatcher) }
        runCurrent()
        assertFalse(read.isCompleted)
        work.removeFirst().run()
        assertTrue(read.await().containsKey("items"))
        val write = launch {
            platform.saveActivityPubDisplay(key, obj("items" to kotlinx.serialization.json.JsonArray(emptyList())), 0, dispatcher = dispatcher)
        }
        runCurrent()
        assertFalse(write.isCompleted)
        work.removeFirst().run()
        write.join()
    }

    @Test
    fun homeAndInboxSharePendingAndInFlightReads() = runTest {
        val paths = mutableListOf<String>()
        val finish = CompletableDeferred<Unit>()
        val app = app { request ->
            if (!request.url.encodedPath.endsWith("/read")) awaitCancellation()
            paths += request.url.encodedPath
            finish.await()
            respond("{}")
        }
        val entry = UnifiedNotificationEntry("activitypub:n", "", item = obj("id" to "n", "is_read" to false))
        app.notificationReads.viewedIds(listOf("n"))
        app.notificationReads.viewed(entry)
        advanceTimeBy(150)
        runCurrent()
        app.notificationReads.viewed(entry)
        finish.complete(Unit)
        advanceTimeBy(300)
        runCurrent()
        assertEquals(listOf("/api/notifications/read"), paths)
        app.close()
    }

    @Test
    fun inboxCountIncludesOlderPagesAndCountsMirroredNoticesOnce() = runTest {
        var requests = 0
        val app = app { request ->
            if (request.url.encodedPath != "/api/activitypub/notifications") awaitCancellation()
            requests++
            respond("""{"items":[{"id":"mirror","actor_id":"local:alice","post_id":"post","kind":"like","is_read":false}],"unread_count":100,"next_cursor":"older"}""")
        }
        try {
            app.activityPubNotifications.ensureLoaded()
            runCurrent()
            val mirror = obj("id" to "a", "notification_type" to "reaction", "actor_id" to "alice", "message_id" to "post")
            val local = obj("id" to "b", "notification_type" to "mention", "message_id" to "other")
            val state = app.activityPubNotifications
            assertEquals(101, state.unifiedUnreadCount(listOf(mirror, local)))
            assertEquals(100, state.unifiedUnreadCount(listOf(mirror, kotlinx.serialization.json.JsonObject(local + obj("is_read" to true)))))
            runCurrent()
            assertEquals(1, requests)
        } finally {
            app.close()
        }
    }

    @Test
    fun paginationDeduplicatesAndWritesUseTheRealEndpointThenRefresh() = runTest {
        var approved = false
        val writes = mutableListOf<String>()
        val app = app { request ->
            if (
                request.url.encodedPath !in
                    setOf("/api/activitypub/notifications", "/api/activitypub/follows/respond")
            )
                awaitCancellation()
            if (request.method == HttpMethod.Post) {
                assertEquals("/api/activitypub/follows/respond", request.url.encodedPath)
                writes += request.body.toByteArray().decodeToString()
                approved = true
                respond("{}")
            } else {
                val older = request.url.parameters["before"]
                val rows =
                    if (older == null) "[{\"id\":\"one\",\"is_read\":$approved}]"
                    else "[{\"id\":\"one\"},{\"id\":\"two\"}]"
                respond(
                    "{\"items\":$rows,\"unread_count\":${if (approved) 0 else 1},\"next_cursor\":${if (older==null) "\"cursor / next\"" else "null"}}"
                )
            }
        }
        val state = ActivityPubNotificationsState(app, StandardTestDispatcher(testScheduler), subscribe = { {} })
        state.ensureLoaded()
        state.ensureLoaded()
        runCurrent()
        assertEquals(1, state.unreadCount)
        state.loadMore()
        runCurrent()
        assertEquals(listOf("one", "two"), state.items.map { it.text("id") })
        assertNull(state.nextCursor)
        val body =
            obj(
                "actor" to "https://peer/users/bob",
                "activity_id" to "activity-one",
                "accept" to true,
            )
        backgroundScope.launch { state.act("/api/activitypub/follows/respond", body) }
        runCurrent()
        assertEquals(listOf(body.toString()), writes)
        assertEquals(0, state.unreadCount)
        assertEquals(listOf("one", "two"), state.items.map { it.text("id") }, "Approval refresh retains already loaded older notifications")
        assertFalse(state.loadingMore)
        app.close()
    }

    @Test
    fun refreshFailureKeepsExistingRowsAndMutationFailureDoesNotPretendSuccess() = runTest {
        var reject = false
        var reads = 0
        val app = app { request ->
            // Repository shape subscriptions are independent traffic, not feed refreshes.
            // Observe only the actual notification endpoints under this contract.
            if (
                request.url.encodedPath !in
                    setOf("/api/activitypub/notifications", "/api/activitypub/notifications/read")
            )
                awaitCancellation()
            if (request.method == HttpMethod.Post) {
                assertEquals("/api/activitypub/notifications/read", request.url.encodedPath)
                assertEquals(
                    obj("id" to "retained").toString(),
                    request.body.toByteArray().decodeToString(),
                )
                respond("{}", HttpStatusCode.InternalServerError)
            } else {
                reads++
                if (reject) respond("{}", HttpStatusCode.InternalServerError)
                else respond("{\"items\":[{\"id\":\"retained\"}],\"unread_count\":3}")
            }
        }
        val state = ActivityPubNotificationsState(app, StandardTestDispatcher(testScheduler), subscribe = { {} })
        state.ensureLoaded()
        runCurrent()
        reject = true
        state.refresh()
        runCurrent()
        assertTrue(state.error)
        assertEquals("retained", state.items.single().text("id"))
        assertEquals(3, state.unreadCount)
        val mutation =
            backgroundScope.async {
                runCatching {
                    state.act("/api/activitypub/notifications/read", obj("id" to "retained"))
                }
            }
        runCurrent()
        val failure = assertIs<ApiException>(mutation.await().exceptionOrNull())
        assertEquals(500, failure.status)
        assertEquals(2, reads, "A rejected write must not trigger a success refresh")
        assertEquals("retained", state.items.single().text("id"))
        assertTrue(state.error)
        assertEquals(3, state.unreadCount)
        app.close()
    }
    @Test
    fun selectedReadAcknowledgesOnlyVisibleIdsAndRollsBackFailures() = runTest {
        var reject = false
        val writes = mutableListOf<String>()
        val app = app { request ->
            if (request.url.encodedPath !in setOf("/api/activitypub/notifications", "/api/activitypub/notifications/read")) awaitCancellation()
            if (request.method == HttpMethod.Post) {
                writes += request.body.toByteArray().decodeToString()
                respond("{}", if (reject) HttpStatusCode.InternalServerError else HttpStatusCode.OK)
            } else respond("""{"items":[{"id":"one","is_read":false},{"id":"two","is_read":false}],"unread_count":2}""")
        }
        val state = ActivityPubNotificationsState(app, StandardTestDispatcher(testScheduler), subscribe = { {} })
        state.ensureLoaded(); runCurrent()
        val first = backgroundScope.async { state.markRead(listOf("one")) }
        runCurrent(); first.await()
        assertTrue(state.items[0].flag("is_read"))
        assertFalse(state.items[1].flag("is_read"))
        assertEquals(1, state.unreadCount)
        assertEquals(listOf("""{"ids":["one"]}"""), writes)
        reject = true
        val failed = backgroundScope.async { runCatching { state.markRead(listOf("two")) } }
        runCurrent(); assertTrue(failed.await().isFailure)
        assertFalse(state.items[1].flag("is_read"))
        assertEquals(1, state.unreadCount)
        app.close()
    }

    @Test
    fun updatesDuringSlowFetchDoNotCancelItAndAreCoalesced() = runTest {
        val finish = CompletableDeferred<Unit>()
        var calls = 0
        var cancelled = false
        val app = app { request ->
            if (request.url.encodedPath != "/api/activitypub/notifications") awaitCancellation()
            calls++
            if (calls == 1) try { finish.await() } catch (e: CancellationException) { cancelled = true; throw e }
            respond("""{"items":[{"id":"fresh","is_read":false}],"unread_count":1}""")
        }
        val state = ActivityPubNotificationsState(app, StandardTestDispatcher(testScheduler), subscribe = { {} })
        state.ensureLoaded(); runCurrent()
        repeat(20) { state.refresh() }
        runCurrent()
        assertEquals(1, calls)
        assertFalse(cancelled)
        finish.complete(Unit); runCurrent()
        assertEquals(2, calls)
        assertEquals(listOf("fresh"), state.items.map { it.text("id") })
        state.close(); app.close()
    }

    @Test
    fun refreshChecksTheHeadAndVisibleHistoryWithoutReplayingEveryOlderPage() = runTest {
        var heads = 0
        var checks = 0
        fun response(items: List<Row>, cursor: String?) = obj(
            "items" to kotlinx.serialization.json.JsonArray(items), "unread_count" to 102, "next_cursor" to cursor,
        ).toString()
        val head = (1..100).map { obj("id" to "head-$it", "created_at" to "2026-11-01T10:00:00Z") }
        val older = listOf(obj("id" to "older-a", "created_at" to "2026-10-31T10:00:00Z"), obj("id" to "older-b", "created_at" to "2026-10-31T09:00:00Z"))
        val app = app { request ->
            when (request.url.encodedPath) {
                "/api/activitypub/notifications/entries" -> {
                    checks++
                    val body = json.parseToJsonElement(request.body.toByteArray().decodeToString()).objectOrEmpty()
                    assertEquals("[\"older-a\",\"older-b\"]", body["entries"].toString())
                    respond(response(listOf(obj("id" to "older-a", "content" to "updated", "created_at" to "2026-10-31T10:00:00Z")), null))
                }
                "/api/activitypub/notifications" -> if (request.url.parameters["before"] == null) { heads++; respond(response(head, "head-tail")) }
                    else respond(response(older, "old-tail"))
                else -> awaitCancellation()
            }
        }
        val state = ActivityPubNotificationsState(app, StandardTestDispatcher(testScheduler), subscribe = { {} })
        try {
            state.ensureLoaded(); runCurrent(); state.loadMore(); runCurrent()
            assertEquals(102, state.items.size)
            val before = heads
            state.viewport(listOf("older-a", "older-b")); runCurrent()
            assertEquals(1, heads - before)
            assertEquals(1, checks)
            assertEquals(101, state.items.size)
            assertEquals("updated", state.items.first { it.text("id") == "older-a" }.text("content"))
            assertEquals("old-tail", state.nextCursor)
        } finally { state.close(); app.close() }
    }

    @Test fun disjointHeadFillsTheGapBeforeResumingTheOldTail() = runTest {
        for (tail in listOf<String?>(null, "old-tail")) {
            var fresh = false
            fun rows(from: Int, to: Int) = kotlinx.serialization.json.JsonArray((from downTo to).map { obj("id" to "id-${it.toString().padStart(6, '0')}", "created_at" to kotlin.time.Instant.fromEpochSeconds(it.toLong()).toString()) })
            val app = app { request ->
                if (request.url.encodedPath != "/api/activitypub/notifications") awaitCancellation()
                val (items, cursor) = when (request.url.parameters["before"]) {
                    "old-head" -> rows(200,101) to tail
                    "new-head" -> rows(350,251) to "bridge"
                    else -> if(fresh) rows(450,351) to "new-head" else rows(300,201) to "old-head"
                }
                respond(obj("items" to items,"next_cursor" to cursor,"unread_count" to 350).toString())
            }
            val state = ActivityPubNotificationsState(app, StandardTestDispatcher(testScheduler), subscribe = { {} })
            try {
                state.ensureLoaded(); runCurrent()
                state.loadMore(); runCurrent()
                fresh = true
                state.refresh(); runCurrent()
                assertEquals("new-head", state.nextCursor)
                state.loadMore(); runCurrent()
                assertEquals((450 downTo 101).map { "id-${it.toString().padStart(6,'0')}" }, state.items.map { it.text("id") })
                assertEquals(tail, state.nextCursor)
            } finally { state.close(); app.close() }
        }
    }
    @Test fun headRefreshKeepsNewUnreadWhileReconcilingReadAcknowledgements() = runTest {
        val gate = CompletableDeferred<Unit>()
        var calls = 0
        val app = app { request ->
            if (request.url.encodedPath != "/api/activitypub/notifications") awaitCancellation()
            if (++calls == 1) respond("""{"items":[{"id":"one"},{"id":"two"}],"unread_count":2}""")
            else {
                gate.await()
                respond("""{"items":[{"id":"new"},{"id":"one"},{"id":"two","is_read":true}],"unread_count":2}""")
            }
        }
        val state = ActivityPubNotificationsState(app, StandardTestDispatcher(testScheduler)) { {} }
        try {
            state.refresh().join()
            val refreshing = state.refresh()
            runCurrent()
            state.acknowledge(setOf("one", "two"))
            gate.complete(Unit)
            refreshing.join()
            assertEquals(1, state.unreadCount)
            assertEquals(listOf("new"), state.items.filterNot { it.flag("is_read") }.map { it.text("id") })
        } finally { state.close(); app.close() }
    }

    @Test fun aCompletedReadSurvivesAnUnrelatedInFlightHeadRefresh() = runTest {
        for (append in listOf(false,true)) {
        var delayed = false
        val gate = CompletableDeferred<Unit>()
        val app = app { request ->
            when(request.url.encodedPath) {
                "/api/activitypub/notifications/read" -> respond("{}")
                "/api/activitypub/notifications" -> {
                    if(delayed && (request.url.parameters["before"]!=null)==append) gate.await()
                    val older=request.url.parameters["before"]!=null
                    respond(obj("items" to kotlinx.serialization.json.JsonArray(listOf(obj("id" to if(older) "older" else "head", "is_read" to false))),"next_cursor" to if(older) "older" else "head","unread_count" to if (delayed && !older) 1 else 2).toString())
                }
                else -> awaitCancellation()
            }
        }
        val state=ActivityPubNotificationsState(app, StandardTestDispatcher(testScheduler),subscribe={ {} })
        try {
            state.ensureLoaded();runCurrent();state.loadMore();runCurrent()
            delayed=true;if(append) state.loadMore() else state.refresh();runCurrent()
            val read=backgroundScope.launch { state.markRead(listOf("older")) };runCurrent();read.join()
            gate.complete(Unit);runCurrent()
            assertTrue(state.items.first { it.text("id")=="older" }.flag("is_read"))
            assertEquals(1,state.unreadCount)
        } finally { state.close();app.close() }
        }
    }

    @Test
    fun hiddenHomeStopsFetchingReadingAndListeningUntilShownAgain() = runTest {
        val requests = mutableListOf<String>()
        val app = app { request ->
            if (!request.url.encodedPath.startsWith("/api/activitypub/")) awaitCancellation()
            requests += "${request.method.value} ${request.url.encodedPath}"
            respond("{\"items\":[{\"id\":\"one\",\"is_read\":false}],\"unread_count\":1}")
        }
        var subscriptions = 0
        var active = 0
        val state = ActivityPubNotificationsState(app, StandardTestDispatcher(testScheduler), subscribe = { subscriptions++; active++; { active-- } })
        try {
            state.ensureLoaded()
            runCurrent()
            assertEquals(1, state.unreadCount)
            assertEquals(1, active)

            // 隠すと、取得済みの通知と件数を出さず、購読も止める。既読の書き込みもしない。
            app.env = app.env.copy(homeVisible = false)
            state.homeVisibilityChanged()
            assertEquals(0, state.unreadCount)
            assertEquals(emptyList(), state.items)
            assertNull(state.nextCursor)
            assertFalse(state.loading)
            assertEquals(0, active)
            state.markRead()
            state.refresh()
            state.ensureLoaded()
            runCurrent()
            assertEquals(listOf("GET /api/activitypub/notifications"), requests)

            // 戻すと取り直し、購読を再開する。
            app.env = app.env.copy(homeVisible = true)
            state.homeVisibilityChanged()
            runCurrent()
            assertEquals(1, state.unreadCount)
            assertEquals(2, requests.size)
            assertEquals(2, subscriptions)
            assertEquals(1, active)
        } finally { state.close(); app.close() }
    }

    @Test
    fun showingHomeAgainStartsOverWithoutMixingTheOldPages() = runTest {
        var page = 0
        val writes = mutableListOf<String>()
        val gate = CompletableDeferred<Unit>()
        val app = app { request ->
            if (!request.url.encodedPath.startsWith("/api/activitypub/")) awaitCancellation()
            if (request.method == HttpMethod.Post) { writes += request.url.encodedPath; respond("{}") }
            else {
                page++
                if (page == 2) gate.await()
                val id = if (page == 1) "old" else "fresh"
                respond("{\"items\":[{\"id\":\"$id\",\"is_read\":false}],\"unread_count\":1,\"next_cursor\":\"$id\"}")
            }
        }
        val state = ActivityPubNotificationsState(app, StandardTestDispatcher(testScheduler), subscribe = { {} })
        try {
            state.ensureLoaded()
            runCurrent()
            assertEquals(listOf("old"), state.items.map { it.text("id") })
            app.env = app.env.copy(homeVisible = false)
            state.homeVisibilityChanged()
            state.act("/api/activitypub/follows/respond", obj())
            state.loadMore()
            state.invalidate()
            runCurrent()
            assertEquals(emptyList(), writes)
            assertEquals(1, page)

            // 戻すと読み込み中から取り直し、続きの位置があっても前の一覧を混ぜない。
            app.env = app.env.copy(homeVisible = true)
            state.homeVisibilityChanged()
            runCurrent()
            assertTrue(state.loading)
            assertEquals(emptyList(), state.items)
            assertEquals(0, state.unreadCount)
            gate.complete(Unit)
            runCurrent()
            assertEquals(listOf("fresh"), state.items.map { it.text("id") })
            assertEquals("fresh", state.nextCursor)
            assertFalse(state.loading)
        } finally { state.close(); app.close() }
    }
}
