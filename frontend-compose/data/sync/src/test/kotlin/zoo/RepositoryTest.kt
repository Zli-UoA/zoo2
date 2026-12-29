package zoo

import androidx.compose.runtime.snapshots.Snapshot

import electric4k.RuntimeVisibilityAdapter
import electric4k.ShapeStreamOptions
import io.ktor.client.*
import io.ktor.client.engine.mock.*
import io.ktor.client.plugins.HttpTimeout
import io.ktor.client.plugins.HttpTimeoutCapability
import io.ktor.client.plugins.HttpTimeoutConfig
import io.ktor.http.*
import kotlin.test.*
import kotlinx.coroutines.*
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.receiveAsFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.test.*
import kotlinx.serialization.json.*
import kotlin.time.Duration.Companion.seconds
import kotlin.time.TestTimeSource

private class FakePlatform : Platform {
    var token = "first-token"
    val readKeys = mutableListOf<String>()
    val cache = mutableMapOf<String, String>()
    val saved = CompletableDeferred<Unit>()
    /** 設定すると、控えの書き込みはこれが完了するまで終わらない。 */
    var writeGate: CompletableDeferred<Unit>? = null

    override suspend fun headers() = mapOf("Authorization" to "Bearer $token")

    override suspend fun readCache(key: String): String? {
        readKeys += key
        return cache[key]
    }

    override suspend fun writeCache(key: String, value: String) {
        writeGate?.await()
        cache[key] = value
        saved.complete(Unit)
    }

    override suspend fun removeCache(key: String) {
        cache.remove(key)
    }

    override suspend fun revokeChannels(ids: Set<String>) {
        cache.keys.removeAll { key -> ids.any { key.endsWith(":messages:[channel_id=$it]") } }
    }

    override fun uuid() = "new-id"

    override fun now() = "2026-10-30T00:00:00Z"

    override fun navigate(path: String) {}

    override fun translate(key: String, args: Map<String, String>) = key

    override fun action(name: String) {}

    override fun time(timestamp: String) = timestamp

    override fun day(timestamp: String) = timestamp
}

@OptIn(ExperimentalCoroutinesApi::class)
class RepositoryTest {
    @Test
    fun directoryReplacesAllThreeListsOnceAndKeepsTheConfirmedEmptyListAfterRestart() = runTest {
        val arrivals = listOf("channels", "channel_users", "users").associateWith { CompletableDeferred<Unit>() }
        val started = mutableListOf<String>()
        val saved = mapOf("channels" to obj("id" to "c", "channel_name" to "old", "is_private" to false),
            "channel_users" to obj("channel_id" to "c", "user_id" to config.userId),
            "users" to obj("id" to config.userId, "user_name" to "before"))
        val platform = FakePlatform()
        for ((name, row) in saved) platform.cache[shapeCacheKey(config, name)] = "[$row]"
        val http = HttpClient(MockEngine) {
            engine {
                dispatcher = StandardTestDispatcher(testScheduler)
                addHandler { request ->
                    val table = request.url.encodedPath.substringAfterLast('/')
                    if (request.url.parameters["live"] == "true" || table !in arrivals || table in started) awaitCancellation()
                    started += table
                    arrivals.getValue(table).await()
                    val row = when (table) {
                        "channels" -> obj("id" to "c", "channel_name" to "new", "is_private" to false)
                        "users" -> obj("id" to config.userId, "user_name" to "after")
                        else -> null
                    }
                    val insert = row?.let { """{"key":"row","value":$it,"headers":{"operation":"insert"}},""" }.orEmpty()
                    respond("""[$insert{"headers":{"control":"up-to-date"}}]""", headers = protocolHeaders())
                }
            }
        }
        fun WorkspaceDirectory.keys() = listOf(byId.getValue("c").text("channel_name"),
            members.size.toString(), usersById.getValue(config.userId).text("user_name"))
        val deferredRead = CompletableDeferred<Unit>()
        val transport = object : Platform by platform {
            override suspend fun readCache(key: String): String? {
                if (key == shapeCacheKey(config, "users")) deferredRead.await()
                return platform.readCache(key)
            }
        }
        val repo = Repository(config, transport, http, backgroundScope)
        val frames = mutableListOf<List<String>>()
        val watcher = backgroundScope.launch {
            repo.directory.collect { directory ->
                if (directory.ready) frames += directory.keys()
            }
        }
        val old = listOf("old", "1", "before")
        val fresh = listOf("new", "0", "after")
        try {
            runCurrent()
            assertEquals(arrivals.keys, started.toSet())
            arrivals.getValue("users").complete(Unit)
            runCurrent()
            assertTrue(frames.isEmpty())
            deferredRead.complete(Unit)
            runCurrent()
            assertEquals(listOf(old), frames.distinct())
            arrivals.getValue("channels").complete(Unit)
            runCurrent()
            assertEquals(listOf(old), frames.distinct())
            arrivals.getValue("channel_users").complete(Unit)
            runCurrent()
            assertEquals(listOf(old, fresh), frames.distinct())
            assertEquals(3, started.size)
            assertEquals("[]", platform.cache[shapeCacheKey(config, "channel_users")])

            // A new window opened while reconnecting must not see the membership from the first disk read.
            repo.refresh(reconnect = true)
            runCurrent()
            assertNull(repo.members.connectionRows.value)
            assertEquals(fresh, assertNotNull(repo.directorySources.value.saved).keys())
        } finally {
            watcher.cancel()
            repo.close()
        }
        val offline = Repository(config, platform, HttpClient(MockEngine { awaitCancellation() }), backgroundScope)
        try {
            runCurrent()
            assertTrue(offline.directory.value.ready)
            assertEquals(fresh, offline.directory.value.keys())
            assertNull(offline.members.connectionRows.value)
        } finally { offline.close() }
    }

    @Test
    fun coldStartDropsOnlyCachedConversationsWithConfirmedAccessLoss() = runTest {
        val privateRoom = obj("id" to "private", "channel_name" to "private", "is_private" to true)
        val dm = obj("id" to "dm", "channel_name" to "dm:alice:bob", "is_private" to true)
        val stillJoined = obj("id" to "retained", "channel_name" to "retained", "is_private" to true)
        val vanished = obj("id" to "vanished", "channel_name" to "vanished", "is_private" to true)
        fun membership(id: String, user: String = config.userId) = obj(
            "id" to "$id:$user", "channel_id" to id, "user_id" to user,
        )
        fun cacheKey(id: String) = shapeCacheKey(config, "messages", mapOf("channel_id" to id), onDemand = true)
        val platform = FakePlatform()
        val cachedIds = setOf("private", "dm", "vanished", "retained")
        cachedIds.forEach { id ->
            platform.cache[cacheKey(id)] = CachedFeed(listOf(obj(
                "id" to "cached-$id", "channel_id" to id, "content" to "cached body",
            ))).encode()
        }
        val membershipsArrive = CompletableDeferred<Unit>()
        val directoryArrives = CompletableDeferred<Unit>()
        fun snapshotOf(rows: List<Row>): String = (rows.map { row ->
            """{"key":"${row.text("id")}","value":$row,"headers":{"operation":"insert"}}"""
        } + """{"headers":{"control":"up-to-date"}}""").joinToString(",", "[", "]")
        val http = HttpClient(MockEngine) {
            engine {
                dispatcher = StandardTestDispatcher(testScheduler)
                addHandler { request ->
                    if (request.url.parameters["live"] == "true") awaitCancellation()
                    val rows = when (request.url.encodedPath) {
                        "/api/shapes/channels" -> {
                            directoryArrives.await()
                            listOf(privateRoom, dm, stillJoined)
                        }
                        "/api/shapes/channel_users" -> {
                            membershipsArrive.await()
                            listOf(membership("retained"), membership("private", "other-user"))
                        }
                        else -> awaitCancellation()
                    }
                    respond(snapshotOf(rows), headers = protocolHeaders())
                }
            }
        }
        val repository = Repository(config, platform, http, backgroundScope,
            initialChannels = listOf(privateRoom, dm, stillJoined, vanished),
            initialMembers = listOf(membership("private"), membership("dm"), membership("retained")))
        val open = repository.messages("private")
        try {
            runCurrent()
            assertEquals("cached body", open.rows.value.single().text("content"))
            assertTrue(repository.channelsWithoutAccess.value.isEmpty())
            assertTrue(cachedIds.all { cacheKey(it) in platform.cache })

            membershipsArrive.complete(Unit)
            runCurrent()
            assertEquals(setOf("private", "dm"), repository.channelsWithoutAccess.value)
            assertTrue(open.rows.value.isEmpty())
            assertFalse(cacheKey("private") in platform.cache)
            assertFalse(cacheKey("dm") in platform.cache)
            assertTrue(cacheKey("vanished") in platform.cache)

            directoryArrives.complete(Unit)
            runCurrent()
            assertEquals(setOf("private", "dm", "vanished"), repository.channelsWithoutAccess.value)
            assertFalse(cacheKey("vanished") in platform.cache)
            assertTrue(cacheKey("retained") in platform.cache)
        } finally {
            repository.close()
        }
    }

    @Test
    fun privateChannelsWaitForMembershipAndAnInvitationClearsAnEarlierDenial() = runTest {
        val channelsArrive = CompletableDeferred<Unit>()
        val membersArrive = CompletableDeferred<Unit>()
        val ready = """{"headers":{"control":"up-to-date"}}"""
        var membershipsSent = false
        val http = HttpClient(MockEngine) {
            engine {
                dispatcher = StandardTestDispatcher(testScheduler)
                addHandler { request ->
                    val live = request.url.parameters["live"] == "true"
                    when (request.url.encodedPath) {
                        "/api/shapes/messages" -> respond("[]", HttpStatusCode.NotFound)
                        "/api/shapes/channels" -> {
                            if (live) awaitCancellation()
                            channelsArrive.await()
                            val rows = listOf("created", "invited").joinToString(",") { id ->
                                """{"key":"$id","value":{"id":"$id","is_private":true},"headers":{"operation":"insert"}}"""
                            }
                            respond("[$rows,$ready]", headers = protocolHeaders())
                        }
                        "/api/shapes/channel_users" -> {
                            if (!live) respond("[$ready]", headers = protocolHeaders())
                            else {
                                if (membershipsSent) awaitCancellation()
                                membersArrive.await()
                                membershipsSent = true
                                val events = listOf("created", "invited").joinToString("") { id ->
                                    """data: {"key":"$id","value":{"channel_id":"$id","user_id":"${config.userId}"},"headers":{"operation":"insert"}}""" + "\n\n"
                                }
                                respond(events + "data: $ready\n\n", headers = headersOf(
                                    "content-type" to listOf("text/event-stream"),
                                    "electric-offset" to listOf("2_0"),
                                    "electric-handle" to listOf("h"),
                                    "electric-cursor" to listOf("2"),
                                ))
                            }
                        }
                        else -> awaitCancellation()
                    }
                }
            }
        }
        val repository = Repository(config, FakePlatform(), http, backgroundScope)
        try {
            repository.messages("invited")
            runCurrent()
            assertEquals(setOf("invited"), repository.channelsWithoutAccess.value)
            assertEquals(emptyList(), repository.members.connectionRows.value)

            channelsArrive.complete(Unit)
            runCurrent()
            assertEquals(setOf("created", "invited"), repository.channels.connectionRows.value.orEmpty().map { it.text("id") }.toSet())
            assertEquals(setOf("invited"), repository.channelsWithoutAccess.value)

            membersArrive.complete(Unit)
            runCurrent()
            assertTrue(repository.channelsWithoutAccess.value.isEmpty())
        } finally {
            repository.close()
        }
    }

    @Test
    fun deniedMessageShapeDiscardsCachedRowsWhileTheChannelDirectoryIsUnavailable() = runTest {
        val platform = FakePlatform()
        val denied = CompletableDeferred<Unit>()
        var returning = false
        var snapshotReads = 0
        val http = HttpClient(MockEngine) {
            engine {
                dispatcher = StandardTestDispatcher(testScheduler)
                addHandler { request ->
                    if (request.url.encodedPath != "/api/shapes/messages") awaitCancellation()
                    when {
                        request.url.parameters["live"] == "true" -> awaitCancellation()
                        returning -> {
                            denied.await()
                            respond("[]", HttpStatusCode.NotFound)
                        }
                        request.url.parameters["subset__where"] != null -> {
                            snapshotReads++
                            respond(snapshot(listOf(message(1, "private body"))), headers = protocolHeaders())
                        }
                        else -> respond("""[{"headers":{"control":"up-to-date"}}]""", headers = protocolHeaders())
                    }
                }
            }
        }
        val repository = Repository(config, platform, http, backgroundScope)
        val key = shapeCacheKey(config, "messages", mapOf("channel_id" to "private"), onDemand = true)
        val table = repository.messages("private")
        try {
            runCurrent()
            assertEquals("private body", table.rows.value.single().text("content"))
            assertTrue(key in platform.cache)

            returning = true
            repository.refresh(reconnect = true, activeChannelId = "private")
            runCurrent()
            assertTrue(repository.channelsWithoutAccess.value.isEmpty())
            assertEquals("private body", table.rows.value.single().text("content"))

            denied.complete(Unit)
            runCurrent()
            assertEquals(setOf("private"), repository.channelsWithoutAccess.value)
            assertTrue(table.rows.value.isEmpty())
            assertTrue(table.replicatedRows.value.isEmpty())
            assertTrue(repository.cachedMessages("private").isEmpty())
            assertFalse(key in platform.cache)
            assertTrue(repository.linkedMessages.peek("private", "7df8f689-1872-4ddb-bf89-335d025ddf0f").accessRejected)
            assertFalse(repository.canPrefetchChannel("private"))
            assertEquals(1, snapshotReads)
        } finally {
            repository.close()
        }
    }

    @Test
    fun onlyMissingBadgesShareARequestAndRecheckAccessOnResume() = runTest {
        val pendingWrite = CompletableDeferred<Unit>()
        val responseGate = CompletableDeferred<Unit>()
        var requests = 0
        var status = HttpStatusCode.OK
        var contextResponse = """{"message":{"id":"message"},"reactions":[
            {"user_id":"bob","emoji":"🚀"},{"user_id":"alice","emoji":"🎉"}]}"""
        val http = HttpClient(MockEngine) {
            engine {
                dispatcher = StandardTestDispatcher(testScheduler)
                addHandler { request ->
                    if (request.url.encodedPath.endsWith("/context")) {
                        requests++
                        responseGate.await()
                        respond(contextResponse, status)
                    } else {
                        pendingWrite.await()
                        respond("{}")
                    }
                }
            }
        }
        val repo = Repository(Config("https://zoo.test", "/shapes", "me", false),
            FakePlatform(), http, backgroundScope, synchronize = false)
        val app = Session(repo, backgroundScope, Environment())
        try {
            backgroundScope.launch {
                repo.notifications.write(repo.api, "/pending-notification", "POST", row = obj(
                    "id" to "notice", "user_id" to "me", "actor_id" to "alice",
                    "channel_id" to "channel", "message_id" to "message", "notification_type" to "reaction",
                    "created_at" to "2026-11-01T00:00:00Z", "display_data" to obj("message" to null),
                ))
            }
            runCurrent()
            val inbox = app.notificationInbox
            val row = repo.notifications.rows.value.single()
            val synced = JsonObject(row + obj("display_data" to json.parseToJsonElement(
                """{"message":{"id":"message"},"reactions":[{"user_id":"alice","emoji":"🌟"}]}""",
            )))
            val ready = inbox.snapshot(listOf(synced)).single()
            ready.reactionContext?.let(inbox::loadReactions)
            runCurrent()
            assertEquals("🌟", ready.reactions.single().emoji)
            assertEquals(0, requests)

            val item = inbox.snapshot().single()
            assertNull(item.target)
            val context = assertNotNull(item.reactionContext)
            inbox.loadReactions(context)
            runCurrent()
            inbox.loadReactions(context)
            runCurrent()
            assertEquals(1, requests)
            responseGate.complete(Unit)
            runCurrent()
            val loaded = inbox.snapshot().single()
            assertEquals("/channels/channel?message=message", loaded.target)
            assertEquals("🎉", loaded.reactions.single().emoji)
            assertNull(loaded.reactionContext)
            val read = inbox.snapshot(listOf(JsonObject(row + obj("is_read" to true)))).single()
            assertFalse(read.unread)
            assertEquals(loaded.reactions, read.reactions)
            inbox.loadReactions(context)
            runCurrent()
            assertEquals(1, requests)

            fun resume() {
                app.update(app.env.copy(visible = false))
                app.update(app.env.copy(visible = true))
                inbox.loadReactions(assertNotNull(inbox.snapshot().single().reactionContext))
                runCurrent()
                val unavailable = inbox.snapshot().single()
                assertNull(unavailable.target)
                assertTrue(unavailable.reactions.isEmpty())
                assertNull(unavailable.reactionContext)
            }
            contextResponse = """{"message":null,"reactions":[]}"""
            resume()
            contextResponse = """{"message":{"id":"message"},"reactions":[]}"""
            status = HttpStatusCode.Forbidden
            resume()
            assertEquals(3, requests)

            pendingWrite.complete(Unit)
            runCurrent()
            assertTrue(inbox.snapshot().isEmpty(), "A row removed by sync must not remain in the inbox")
            inbox.loadReactions(context)
            runCurrent()
            assertEquals(3, requests)
        } finally { app.close() }
    }

    @Test
    fun reactionBadgesRemainOnlyForTheSameMessageUntilAnEmptyOrDeniedResponse() = runTest {
        val pending = CompletableDeferred<Unit>()
        val refresh = CompletableDeferred<Unit>()
        var calls = 0
        val http = HttpClient(MockEngine) {
            engine {
                dispatcher = StandardTestDispatcher(testScheduler)
                addHandler { request ->
                    if (!request.url.encodedPath.endsWith("/context")) {
                        pending.await()
                        respond("{}")
                    } else when (++calls) {
                        1 -> respond("""{"message":{"id":"m"},"reactions":[{"user_id":"alice","emoji":"🎉"}]}""")
                        2 -> { refresh.await(); respond("{}", HttpStatusCode.ServiceUnavailable) }
                        3 -> respond("""{"message":{"id":"unrelated"},"reactions":[]}""")
                        4 -> respond("""{"message":{"id":"m"},"reactions":[]}""")
                        else -> respond("{}", HttpStatusCode.Gone)
                    }
                }
            }
        }
        val repo = Repository(config, FakePlatform(), http, backgroundScope, synchronize = false)
        val app = Session(repo, backgroundScope, Environment())
        val inbox = app.notificationInbox
        try {
            val row = obj("id" to "notice", "actor_id" to "alice", "channel_id" to "room", "message_id" to "m",
                "notification_type" to "reaction", "created_at" to "2026-11-01T00:00:00Z", "display_data" to obj())
            backgroundScope.launch { repo.notifications.write(repo.api, "/pending-notification", "POST", row = row) }
            runCurrent()
            fun load(resume: Boolean = true) {
                if (resume) app.update(app.env, reconnect = true)
                inbox.loadReactions(assertNotNull(inbox.snapshot().single().reactionContext))
                runCurrent()
            }
            fun emoji() = inbox.snapshot().single().reactions.singleOrNull()?.emoji
            load(resume = false)
            assertEquals("🎉", emoji())
            assertTrue(inbox.snapshot(listOf(JsonObject(row + obj("message_id" to "other")))).single().reactions.isEmpty())
            load()
            assertEquals("🎉", emoji())
            refresh.complete(Unit)
            runCurrent()
            assertEquals("🎉", emoji())
            load()
            assertEquals("🎉", emoji())
            load()
            assertNull(emoji())
            load()
            assertNull(inbox.snapshot().single().target)
            val moved = inbox.snapshot(listOf(JsonObject(row + obj("message_id" to "other")))).single()
            assertEquals("/channels/room?message=other", moved.target)
            assertEquals(5, calls)
        } finally { app.close() }
    }

    @Test
    fun deniedNotificationStaysHiddenUntilRevalidationSucceeds() = runTest {
        val retry = CompletableDeferred<Unit>()
        var requests = 0
        val http = HttpClient(MockEngine) {
            engine {
                dispatcher = StandardTestDispatcher(testScheduler)
                addHandler { request ->
                    if (!request.url.encodedPath.endsWith("/context")) awaitCancellation()
                    when (++requests) {
                        1 -> respond("{}", HttpStatusCode.NotFound)
                        2 -> {
                            retry.await()
                            respond("{}", HttpStatusCode.ServiceUnavailable)
                        }
                        else -> respond("""{"message":{"id":"message"},"reactions":[]}""")
                    }
                }
            }
        }
        val repo = Repository(Config("https://zoo.test", "/shapes", "me", false),
            FakePlatform(), http, backgroundScope, synchronize = false)
        val app = Session(repo, backgroundScope, Environment())
        val inbox = app.notificationInbox
        fun requestPreview() {
            inbox.loadReactions(assertNotNull(inbox.snapshot().single().reactionContext))
            runCurrent()
        }
        fun assertHidden() {
            val item = inbox.snapshot().single()
            assertNull(item.target)
            assertNull(item.snippet)
        }
        try {
            backgroundScope.launch {
                repo.notifications.write(repo.api, "/pending-notification", "POST", row = obj(
                    "id" to "notice", "user_id" to "me", "actor_id" to "alice",
                    "channel_id" to "channel", "message_id" to "message", "notification_type" to "reaction",
                    "created_at" to "2026-11-01T00:00:00Z", "display_data" to obj(), "content" to "preview",
                ))
            }
            runCurrent()
            requestPreview()
            assertHidden()
            app.update(app.env.copy(visible = false))
            app.update(app.env.copy(visible = true))
            assertHidden()
            requestPreview()
            assertEquals(2, requests)
            assertHidden()
            retry.complete(Unit)
            runCurrent()
            assertHidden()

            advanceTimeBy(5.seconds)
            runCurrent()
            requestPreview()
            val restored = inbox.snapshot().single()
            assertEquals("/channels/channel?message=message", restored.target)
            assertEquals("preview", restored.snippet)
        } finally { app.close() }
    }

    private val config = Config("https://zoo.test", "/api/shapes", "alice", false)
    private val options =
        ShapeStreamOptions(
            liveSse = true,
            detectSystemWake = false,
            runtimeVisibility =
                object : RuntimeVisibilityAdapter {
                    override fun isVisible() = true

                    override fun subscribe(callback: (Boolean) -> Unit): () -> Unit = {}
                },
        )

    @Test
    fun retainedChannelCanReopenAfterRevocationWithoutAMembershipChange() = runTest {
        val http = HttpClient(MockEngine { error("unexpected request") })
        val repo = Repository(config, FakePlatform(), http, backgroundScope, synchronize = false)
        val release = repo.retainChannel("room")
        try {
            val before = repo.messages("room")
            repo.confirmChannels(setOf("room"))
            repo.invalidateChannel("room")
            assertTrue("room" in repo.linkedMessages.deniedChannels.value)
            assertEquals(setOf("room"), repo.confirmChannels(setOf("room")))
            assertTrue("room" !in repo.linkedMessages.deniedChannels.value)
            assertTrue(before !== repo.messages("room"))
        } finally {
            release()
            repo.close()
            http.close()
        }
    }

    @Test
    fun publicSessionDoesNotReadPrivateCachesOrStartShapeRequests() = runTest {
        val platform = FakePlatform()
        var requests = 0
        val http = HttpClient(MockEngine { requests++; error("Unexpected private request") })
        val repo = Repository(config, platform, http, backgroundScope, synchronize = false)
        val app = Session(repo, backgroundScope, Environment(path = "/public/users/alice"))
        app.start()
        runCurrent()
        assertEquals(0, requests)
        assertTrue(platform.readKeys.isEmpty())
        app.close()
        runCurrent()
        assertEquals(0, requests)
    }

    @Test
    fun startupReadsActivityPubAvailabilityOncePerSession() = runTest {
        var requests = 0
        val cases = listOf(true to 0L, false to 0L, true to 4_000L)
        for ((expected, responseDelay) in cases) {
            var notificationRequests = 0
            val http = HttpClient(MockEngine) {
                engine {
                    dispatcher = StandardTestDispatcher(testScheduler)
                    addHandler { request ->
                        when (request.url.encodedPath) {
                            "/api/activitypub/status" -> {
                                requests++
                                delay(responseDelay)
                                respond("""{"enabled":$expected}""")
                            }
                            "/api/activitypub/notifications" -> {
                                notificationRequests++
                                respond("""{"items":[]}""")
                            }
                            else -> respond("{}", HttpStatusCode.NotFound)
                        }
                    }
                }
            }
            val lifetime = CoroutineScope(backgroundScope.coroutineContext + SupervisorJob(backgroundScope.coroutineContext[Job]))
            val repo = Repository(config, FakePlatform(), http, lifetime, synchronize = false)
            // 通知の取得前に読み込む表示キャッシュも runCurrent() の対象にする。
            val app = Session(repo, lifetime, Environment(),
                activityPubDisplayDispatcher = StandardTestDispatcher(testScheduler))
            try {
                assertNull(app.activityPubAvailable)
                val startedAt = currentTime
                app.start()
                assertEquals(startedAt, currentTime)
                runCurrent()
                assertEquals(1, notificationRequests)
                if (responseDelay > 0) {
                    assertNull(app.activityPubAvailable)
                    advanceTimeBy(responseDelay)
                    runCurrent()
                }
                assertEquals(expected, app.activityPubAvailable)
                runCurrent()
                app.update(app.env.copy(visible = false))
                runCurrent()
                app.update(app.env.copy(visible = true))
                runCurrent()
            } finally {
                app.close()
                lifetime.cancel()
            }
        }
        assertEquals(cases.size, requests)
    }

    @Test
    fun hiddenHomeSkipsActivityPubRequestsUntilShownAgain() = runTest {
        val requests = mutableListOf<String>()
        val http = HttpClient(MockEngine) {
            engine {
                dispatcher = StandardTestDispatcher(testScheduler)
                addHandler { request ->
                    val path = request.url.encodedPath
                    if (!path.startsWith("/api/activitypub/")) awaitCancellation()
                    requests += path
                    when (path) {
                        "/api/activitypub/status" -> respond("""{"enabled":true}""")
                        else -> respond("""{"items":[]}""")
                    }
                }
            }
        }
        val lifetime = CoroutineScope(backgroundScope.coroutineContext + SupervisorJob(backgroundScope.coroutineContext[Job]))
        val repo = Repository(config, FakePlatform(), http, lifetime, synchronize = false)
        val app = Session(repo, lifetime, Environment(homeVisible = false),
            activityPubDisplayDispatcher = StandardTestDispatcher(testScheduler))
        try {
            app.start()
            runCurrent()
            app.update(app.env.copy(visible = false))
            runCurrent()
            app.update(app.env.copy(visible = true))
            Snapshot.sendApplyNotifications()
            runCurrent()
            assertEquals(emptyList(), requests)
            assertNull(app.activityPubAvailable)

            app.update(app.env.copy(homeVisible = true))
            Snapshot.sendApplyNotifications()
            runCurrent()
            assertEquals(
                setOf("/api/activitypub/status", "/api/activitypub/notifications"),
                requests.toSet(),
            )
            assertEquals(1, requests.count { it == "/api/activitypub/status" })
            assertEquals(true, app.activityPubAvailable)
        } finally {
            app.close()
            lifetime.cancel()
        }
    }

    @Test
    fun channelReadUsesTheServerUnreadFlagAndSkipsOldOrHiddenMessages() = runTest {
        val first = "2026-11-01T01:00:00Z"
        val second = "2026-11-01T02:00:00Z"
        val third = "2026-11-01T03:00:00Z"
        var writes = 0
        val boundaries = mutableListOf<ChannelReadPosition>()
        val http = HttpClient(MockEngine) {
            engine {
                dispatcher = StandardTestDispatcher(testScheduler)
                addHandler { request ->
                    when (request.url.encodedPath) {
                        "/api/channel-read-states" -> {
                            val timestamp = listOf(first, second, third)[writes]
                            respond("""[{"channel_id":"c1","last_read_at":"$timestamp","has_unread":${writes < 2}}]""")
                        }
                        "/api/channels/c1/read-state" -> {
                            assertEquals(HttpMethod.Post, request.method)
                            assertEquals(if (writes == 0) first else second, boundaries.lastOrNull()?.cursor)
                            writes++
                            val timestamp = if (writes == 1) second else third
                            respond("""{"data":{"last_read_at":"$timestamp","has_unread":${writes == 1}}}""")
                        }
                        else -> respond("", HttpStatusCode.NotFound)
                    }
                }
            }
        }
        val repo = Repository(config, FakePlatform(), http, backgroundScope, synchronize = false)
        val app = Session(repo, backgroundScope, Environment(path = "/channels/c1"))
        try {
            app.start()
            runCurrent()
            assertTrue(app.channelReadPositions.getValue("c1").hasUnread)
            val secondTime = checkNotNull(timestampMillis(second))
            val thirdTime = checkNotNull(timestampMillis(third))
            app.markChannelRead("c1", "second", secondTime, onReadStart = { boundaries.add(it) })
            app.markChannelRead("c1", "second", secondTime, onReadStart = { boundaries.add(it) })
            assertEquals(1, writes)
            assertTrue(app.channelReadPositions.getValue("c1").hasUnread)

            app.update(app.env.copy(visible = false))
            app.markChannelRead("c1", "third", thirdTime, onReadStart = { boundaries.add(it) })
            assertEquals(1, writes)
            app.update(app.env.copy(visible = true))
            app.markChannelRead("c1", "third", thirdTime, onReadStart = { boundaries.add(it) })
            assertEquals(2, writes)
            assertEquals(listOf(first, second), boundaries.map { it.cursor })
            assertFalse(app.channelReadPositions.getValue("c1").hasUnread)
        } finally { app.close() }
    }

    @Test
    fun confirmedNewMembershipClearsDepartureWithoutAnIntermediateEmptySnapshot() = runTest {
        fun member(joinedAt: String) = obj("channel_id" to "c", "user_id" to config.userId, "joined_at" to joinedAt)
        val original = member("2026-12-01T00:00:00Z")
        val updated = member("2026-12-02T00:00:00Z")
        val rejoin = CompletableDeferred<Unit>()
        val ready = """{"headers":{"control":"up-to-date"}}"""
        var sent = false
        val http = HttpClient(MockEngine) {
            engine {
                dispatcher = StandardTestDispatcher(testScheduler)
                addHandler { request ->
                    if (request.url.encodedPath != "/api/shapes/channel_users") awaitCancellation()
                    if (request.url.parameters["live"] != "true") {
                        respond("""[{"key":"membership","value":$original,"headers":{"operation":"insert"}},$ready]""",
                            headers = protocolHeaders())
                    } else {
                        if (sent) awaitCancellation()
                        rejoin.await()
                        sent = true
                        val event = """{"key":"membership","value":$updated,"headers":{"operation":"update"}}"""
                        respond("data: $event\n\ndata: $ready\n\n", headers = headersOf(
                            "content-type" to listOf("text/event-stream"),
                            "electric-offset" to listOf("2_0"),
                            "electric-handle" to listOf("h"),
                            "electric-cursor" to listOf("2"),
                        ))
                    }
                }
            }
        }
        val repository = Repository(config, FakePlatform(), http, backgroundScope, initialMembers = listOf(original))
        val changes = mutableListOf<Set<String>>()
        repository.onSidebarChannelsChanged = { changes += it }
        try {
            runCurrent()
            assertEquals(listOf(original), repository.members.connectionRows.value)
            repository.forgetChannelMembership("c", repository.membershipJoinedAt("c"))
            assertTrue(repository.sidebarChannelExcluded("c"))
            rejoin.complete(Unit)
            runCurrent()
            assertEquals(listOf(updated), repository.members.connectionRows.value)
            assertFalse(repository.sidebarChannelExcluded("c"))
            assertEquals(listOf(setOf("c"), emptySet()), changes)
        } finally {
            repository.close()
        }
    }

    @Test
    fun threadDetailsShareOneReadAndKeepParticipantsUntilAPostCanSupplyTheCompleteList() = runTest {
        val received = CompletableDeferred<Unit>()
        var gets = 0
        var status = HttpStatusCode.OK
        var data = """{"id":"t","channel_id":"c","membership":"joined","participants":[{"id":"one"}]}"""
        val http = HttpClient(MockEngine) {
            engine {
                dispatcher = StandardTestDispatcher(testScheduler)
                addHandler { request ->
                    assertTrue(request.url.encodedPath.startsWith("/api/threads/t"))
                    if (request.method == HttpMethod.Post)
                        return@addHandler respond("""{"data":{"id":"t","channel_id":"c","membership":"left"}}""")
                    gets++
                    received.await()
                    respond("""{"data":$data}""", status, headersOf(HttpHeaders.CacheControl, "no-store"))
                }
            }
        }
        val platform = FakePlatform()
        val app = Session(Repository(config, platform, http, backgroundScope, synchronize = false),
            backgroundScope, Environment())
        val details = app.threadDetails
        try {
            val first = launch { details.refresh("c", "t") { true } }
            val other = launch { details.refresh("c", "t") { true } }
            runCurrent()
            assertEquals(1, gets)
            received.complete(Unit)
            joinAll(first, other)
            assertEquals("joined", details.get("c", "t", verified = true)?.text("membership"))
            assertNull(details.get("other", "t"))

            status = HttpStatusCode.ServiceUnavailable
            details.change("c", "t", "leave") { true }
            assertEquals(2, gets)
            assertNull(details.get("c", "t", verified = true))
            assertEquals("one", details.get("c", "t")?.array("participants")?.rows()?.single()?.text("id"))

            status = HttpStatusCode.OK
            data = """{"id":"t","channel_id":"c","membership":"left","participants":[]}"""
            details.refresh("c", "t") { true }
            assertTrue(details.get("c", "t")!!.array("participants").isEmpty())
            assertEquals("left", details.get("c", "t", verified = true)?.text("membership"))
            status = HttpStatusCode.Forbidden
            details.refresh("c", "t") { true }
            assertNull(details.get("c", "t"))
            assertTrue(platform.cache.values.none { "participants" in it })
        } finally {
            app.close()
        }
    }

    @Test
    fun sidebarReadsStartWhileBothSavedWindowsAreSlowAndRevocationWinsOverLateDisk() = runTest {
        val disk = CompletableDeferred<Unit>()
        val memory = FakePlatform()
        val position = channelReadPositionsCacheKey(config)
        memory.cache[position] = encodeChannelReadPositions(mapOf("old" to ChannelReadPosition(1, true)))
        memory.cache[joinedThreadsCacheKey] = encodeJoinedThreads(listOf(JoinedThread("old", "c", "", 3)))
        val platform = object : Platform by memory {
            override suspend fun readCache(key: String): String? {
                val old = memory.readCache(key)
                if (old != null) disk.await()
                return old
            }
        }
        val calls = mutableListOf<String>()
        val http = HttpClient(MockEngine) {
            engine {
                dispatcher = StandardTestDispatcher(testScheduler)
                addHandler { request ->
                    val path = request.url.encodedPath
                    when (path) {
                        "/api/channel-read-states", "/api/threads" -> {
                            calls += path
                            respond("{}", HttpStatusCode.Forbidden)
                        }
                        else -> respond("", HttpStatusCode.NotFound)
                    }
                }
            }
        }
        val repo = Repository(config, platform, http, backgroundScope, synchronize = false)
        val app = Session(repo, backgroundScope, Environment())
        val release = app.retainJoinedThreads()
        try {
            app.start()
            runCurrent()
            assertEquals(listOf("/api/channel-read-states", "/api/threads"), calls.sorted())
            assertNull(memory.cache[position])
            assertNull(memory.cache[joinedThreadsCacheKey])
            disk.complete(Unit)
            runCurrent()
            assertFalse(app.hasVerifiedReadPositions || app.channelReadPositionsAvailable)
            assertFalse(app.joinedThreads.loaded)
            assertTrue(app.joinedThreads.threads.isEmpty() && app.channelReadPositions.isEmpty())
        } finally {
            disk.complete(Unit)
            release()
            app.close()
        }
    }

    @Test
    fun offlineSidebarWithoutAStartupBundleReadsBothProjectionsWithoutTrustingTheirPermissions() = runTest {
        val platform = FakePlatform()
        val unread = mapOf("c" to ChannelReadPosition(4, true))
        platform.cache[channelReadPositionsCacheKey(config)] = encodeChannelReadPositions(unread)
        platform.cache[joinedThreadsCacheKey] = encodeJoinedThreads(listOf(JoinedThread("t", "c", "private", 1)))
        val http = HttpClient(MockEngine) {
            engine {
                dispatcher = StandardTestDispatcher(testScheduler)
                addHandler { request ->
                    assertFalse(request.url.encodedPath in listOf("/api/channel-read-states", "/api/threads"))
                    respond("", HttpStatusCode.NotFound)
                }
            }
        }
        val app = Session(Repository(config, platform, http, backgroundScope, synchronize = false),
            backgroundScope, Environment(online = false))
        val release = app.retainJoinedThreads()
        try {
            app.start()
            runCurrent()
            assertTrue(app.channelReadPositionsAvailable)
            assertFalse(app.hasVerifiedReadPositions)
            assertEquals(unread, app.channelReadPositions)
            assertEquals(listOf(JoinedThread("t", "c", "", 1)), app.joinedThreads.threads)
            assertTrue(app.joinedThreads.loaded)
        } finally {
            release()
            app.close()
        }
    }

    @Test
    fun sidebarUsesSavedPositionsAndSharesTheThreadRefreshBetweenWindows() = runTest {
        val readResponse = CompletableDeferred<Unit>()
        val threadResponse = CompletableDeferred<Unit>()
        var readRequests = 0
        var threadRequests = 0
        val http = HttpClient(MockEngine) {
            engine {
                dispatcher = StandardTestDispatcher(testScheduler)
                addHandler { request ->
                    when (request.url.encodedPath) {
                        "/api/channel-read-states" -> {
                            readRequests++
                            readResponse.await()
                            respond("[]", headers = headersOf(HttpHeaders.CacheControl, "no-store"))
                        }
                        "/api/threads" -> {
                            threadRequests++
                            threadResponse.await()
                            respond("""{"items":[{"id":"new","channel_id":"c","reply_count":2,"content":"live"}]}""",
                                headers = headersOf(HttpHeaders.CacheControl, "private, no-store"))
                        }
                        else -> respond("", HttpStatusCode.NotFound)
                    }
                }
            }
        }
        val platform = FakePlatform()
        val repo = Repository(config, platform, http, backgroundScope, synchronize = false)
        val app = Session(repo, backgroundScope, Environment(path = "/", online = false),
            initialReadPositions = mapOf("c" to ChannelReadPosition(1L, true)),
            initialJoinedThreads = listOf(JoinedThread("old", "c", "", 1)))
        val releaseFirst = app.retainJoinedThreads()
        val releaseSecond = app.retainJoinedThreads()
        try {
            app.start()
            runCurrent()
            assertEquals(0, readRequests)
            assertEquals(0, threadRequests)
            app.update(app.env.copy(online = true))
            Snapshot.sendApplyNotifications()
            runCurrent()
            assertEquals(1, readRequests)
            assertEquals(1, threadRequests)
            assertTrue(app.channelReadPositionsAvailable)
            assertFalse(app.hasVerifiedReadPositions)
            assertTrue(app.channelReadPositions.getValue("c").hasUnread)
            assertEquals("old", app.joinedThreads.threads.single().id)

            releaseFirst()
            readResponse.complete(Unit)
            threadResponse.complete(Unit)
            runCurrent()
            assertTrue(app.hasVerifiedReadPositions)
            assertTrue(app.channelReadPositions.isEmpty())
            assertEquals("new", app.joinedThreads.threads.single().id)
            assertEquals("{}", platform.cache[channelReadPositionsCacheKey(config)])
            assertEquals(JoinedThread("new", "c", "", 2),
                decodeJoinedThreads(platform.cache.getValue(joinedThreadsCacheKey)).single())
            assertEquals(1, threadRequests)

            app.update(app.env, reconnect = true)
            Snapshot.sendApplyNotifications()
            runCurrent()
            assertEquals(2, threadRequests)
            assertEquals(2, readRequests)
        } finally {
            releaseSecond()
            app.close()
        }
    }

    @Test
    fun timedOutReadPositionsStopBlockingTheConversationAfterForegroundRecovery() = runTest {
        var reads = 0
        val http = HttpClient(MockEngine) {
            engine {
                dispatcher = StandardTestDispatcher(testScheduler)
                addHandler { request ->
                    if (request.url.encodedPath != "/api/channel-read-states") {
                        respond("", HttpStatusCode.NotFound)
                    } else {
                        if (++reads <= 2) awaitCancellation()
                        respond("""[{"channel_id":"c1","has_unread":false}]""")
                    }
                }
            }
        }
        val repo = Repository(config, FakePlatform(), http, backgroundScope, synchronize = false)
        val foreground = Environment(path = "/channels/c1", visible = true, online = true)
        val app = Session(repo, backgroundScope, foreground)
        try {
            app.start()
            runCurrent()
            assertEquals(1, reads)
            assertFalse(app.channelReadPositionsChecked)

            app.update(foreground.copy(visible = false))
            Snapshot.sendApplyNotifications()
            advanceTimeBy(20_000)
            assertEquals(1, reads)
            assertFalse(app.channelReadPositionsChecked)

            app.update(foreground)
            Snapshot.sendApplyNotifications()
            runCurrent()
            assertEquals(2, reads)
            advanceTimeBy(10_000)
            runCurrent()
            assertTrue(app.channelReadPositionsChecked)
            assertTrue(app.channelReadPositions.isEmpty())

            advanceTimeBy(10_000)
            runCurrent()
            assertEquals(3, reads)
            assertTrue("c1" in app.channelReadPositions)
        } finally {
            app.close()
        }
    }

    @Test
    fun prefetchStartsAfterReadConfirmationWithoutWaitingForTheReadPositionWrite() = runTest {
        val responseArrives = CompletableDeferred<Unit>()
        val platform = FakePlatform()
        val writeCompletes = CompletableDeferred<Unit>()
        platform.writeGate = writeCompletes
        val target = "predicted"
        val coldOpen = "foreground"
        val requested = mutableListOf<String>()
        val http = HttpClient(MockEngine) {
            engine {
                dispatcher = StandardTestDispatcher(testScheduler)
                addHandler { request ->
                    when (request.url.encodedPath) {
                        "/api/channel-read-states" -> {
                            responseArrives.await()
                            respond("""[{"channel_id":"$target","has_unread":true},{"channel_id":"$coldOpen","has_unread":true}]""")
                        }
                        "/api/shapes/messages" -> {
                            if (request.url.parameters["subset__where"] == null) awaitCancellation()
                            requested += request.url.parameters["channel_id"]!!
                            respond(snapshot(listOf(message(1))), headers = protocolHeaders())
                        }
                        else -> respond("", HttpStatusCode.NotFound)
                    }
                }
            }
        }
        val repo = Repository(config, platform, http, backgroundScope)
        val session = Session(repo, backgroundScope, Environment(path = "/channels/$coldOpen"))
        val members = androidx.compose.runtime.mutableStateOf(emptySet<String>())
        val foregroundReady = androidx.compose.runtime.mutableStateOf(false)
        val prefetch = launch {
            session.prefetchConversations({ members.value }) {
                foregroundReady.value && session.channelReadPositionsChecked
            }
        }
        fun settle() {
            runCurrent()
            Snapshot.sendApplyNotifications()
            runCurrent()
        }
        try {
            session.start()
            settle()
            assertTrue(requested.isEmpty())

            responseArrives.complete(Unit)
            settle()
            assertTrue(session.hasVerifiedReadPositions)
            assertTrue(requested.isEmpty())

            members.value = setOf(target, coldOpen)
            settle()
            assertTrue(requested.isEmpty(), "表示中の会話の準備ができるまで待つ")
            foregroundReady.value = true
            settle()
            assertEquals(listOf(target), requested)
            val window = shapeCacheKey(repo.config, "messages", mapOf("channel_id" to target), onDemand = true)
            assertNull(platform.cache[window], "保存完了は読み取り完了とは別に扱う")
            assertNull(platform.cache[channelReadPositionsCacheKey(repo.config)])

            writeCompletes.complete(Unit)
            settle()
            assertNotNull(platform.cache[window])
            assertNotNull(platform.cache[channelReadPositionsCacheKey(repo.config)])
        } finally {
            prefetch.cancelAndJoin()
            session.close()
        }
    }

    @Test
    fun cachedUnreadDoesNotStartPrefetchAfterAFailedCheckAndDisablingCacheStopsTheRequest() = runTest {
        var reads = 0
        var pages = 0
        val stopped = CompletableDeferred<Unit>()
        val http = HttpClient(MockEngine) {
            engine {
                dispatcher = StandardTestDispatcher(testScheduler)
                addHandler { request ->
                    when (request.url.encodedPath) {
                        "/api/channel-read-states" -> if (++reads == 1) respond("", HttpStatusCode.ServiceUnavailable)
                            else respond("""[{"channel_id":"room","has_unread":true}]""")
                        "/api/shapes/messages" -> {
                            if (request.url.parameters["subset__where"] == null) awaitCancellation()
                            pages++
                            try { awaitCancellation() } finally { stopped.complete(Unit) }
                        }
                        else -> awaitCancellation()
                    }
                }
            }
        }
        val session = Session(Repository(config, FakePlatform(), http, backgroundScope), backgroundScope,
            Environment(path = "/"), initialReadPositions = mapOf("room" to ChannelReadPosition(Long.MIN_VALUE, true)))
        val prefetch = launch { session.prefetchConversations({ setOf("room") }) { session.channelReadPositionsChecked } }
        fun settle() {
            runCurrent()
            Snapshot.sendApplyNotifications()
            runCurrent()
        }
        try {
            session.start()
            settle()
            assertTrue(session.channelReadPositionsChecked)
            assertTrue(session.channelReadPositions.getValue("room").hasUnread)
            assertEquals(0, pages, "既読確認の失敗時は一覧の未読表示だけに控えを使う")
            advanceTimeBy(10_000)
            settle()
            assertEquals(1, pages)
            session.setNavigationCacheLimit(0)
            settle()
            assertTrue(stopped.isCompleted, "設定をオフにしたら先読み中のページを閉じる")
            session.setNavigationCacheLimit(8)
            settle()
            assertEquals(2, pages, "設定を戻したら次のポーリングを待たずに再開する")
        } finally {
            prefetch.cancelAndJoin()
            session.close()
        }
    }

    @Test
    fun successfulReadPollRechecksPrefetchFreshnessEvenWhenUnreadStateIsUnchanged() = runTest {
        val members = (1..40).map { "channel-$it" }.toSet()
        val expected = (1..30).map { "channel-$it" }.toSet()
        val readStates = members.joinToString(prefix = "[", postfix = "]") { """{"channel_id":"$it","has_unread":true}""" }
        var readPolls = 0
        val firstPages = mutableListOf<String>()
        val http = HttpClient(MockEngine) {
            engine {
                dispatcher = StandardTestDispatcher(testScheduler)
                addHandler { request ->
                    when (request.url.encodedPath) {
                        "/api/channel-read-states" -> {
                            readPolls++
                            respond(readStates)
                        }
                        "/api/shapes/messages" -> {
                            if (request.url.parameters["subset__where"] == null) awaitCancellation()
                            firstPages += request.url.parameters["channel_id"]!!
                            respond(snapshot(listOf(message(1))), headers = protocolHeaders())
                        }
                        else -> respond("", HttpStatusCode.NotFound)
                    }
                }
            }
        }
        val clock = TestTimeSource()
        val repo = Repository(config, FakePlatform(), http, backgroundScope)
        repo.clock = clock
        val app = Session(repo, backgroundScope, Environment(path = "/channels/active"))
        val prefetch = launch { app.prefetchConversations({ members }) { app.channelReadPositionsChecked } }
        try {
            app.start()
            runCurrent()
            Snapshot.sendApplyNotifications()
            runCurrent()
            assertEquals(1, readPolls)
            assertEquals(expected, firstPages.toSet())
            assertEquals(expected.size, firstPages.size)

            repeat(5) {
                clock += 10.seconds
                advanceTimeBy(10_000)
                runCurrent()
                Snapshot.sendApplyNotifications()
                runCurrent()
                assertEquals(expected.size, firstPages.size)
            }
            assertEquals(6, readPolls)

            clock += 10.seconds
            advanceTimeBy(10_000)
            runCurrent()
            Snapshot.sendApplyNotifications()
            runCurrent()
            assertEquals(7, readPolls)
            assertEquals(expected.associateWith { 2 }, firstPages.groupingBy { it }.eachCount())
        } finally {
            prefetch.cancelAndJoin()
            app.close()
        }
    }

    @Test
    fun returningToForegroundRefreshesAnExistingShapeEvenWhenStillOnline() =
        assertShapeReconnect("https://foreground.zoo.test") { app, foreground ->
            app.update(foreground.copy(visible = false))
            runCurrent()
            app.update(foreground)
        }

    @Test
    fun replacingTheDefaultNetworkRefreshesShapesEvenWhenStillOnline() =
        assertShapeReconnect("https://network-change.zoo.test") { app, foreground ->
            app.update(foreground, reconnect = true)
        }

    @Test
    fun replacingTheDefaultNetworkReconnectsTheSharedHomeSocket() = runTest {
        val http = HttpClient(MockEngine { error("No Shape or REST request expected") })
        val repo = Repository(config, FakePlatform(), http, backgroundScope, synchronize = false)
        val foreground = Environment(online = true, visible = true)
        val app = Session(repo, backgroundScope, foreground)
        val events = mutableListOf<String>()
        val home = HomeLive(app) { _, _, _, _ ->
            val dispose = { events += "disconnect" }
            events += "connect"
            dispose
        }
        try {
            home.subscribe {}
            home.subscribe {}
            runCurrent()
            assertEquals(listOf("connect"), events)

            app.update(foreground, reconnect = true)
            Snapshot.sendApplyNotifications()
            runCurrent()
            assertEquals(listOf("connect", "disconnect", "connect"), events)

            app.update(foreground)
            Snapshot.sendApplyNotifications()
            runCurrent()
            assertEquals(listOf("connect", "disconnect", "connect"), events)
        } finally {
            home.close()
            app.close()
        }
    }

    @Test
    fun homeResumeDoesNotMaskChangesInTheSameBatch() = runTest {
        val http = HttpClient(MockEngine { error("No REST request expected") })
        val repo = Repository(config, FakePlatform(), http, backgroundScope, synchronize = false)
        val app = Session(repo, backgroundScope, Environment())
        lateinit var refresh: () -> Unit
        val home = HomeLive(app) { _, _, message, _ ->
            refresh = message
            message() // 購読直後の refresh
            return@HomeLive {}
        }
        val reasons = mutableListOf<HomeLive.Refresh>()
        try {
            home.subscribeWithReason { reasons += it }
            advanceTimeBy(1_001)
            assertEquals(listOf(HomeLive.Refresh.Resume), reasons)
            for (changed in listOf(false, true)) {
                app.update(app.env.copy(visible = false))
                runCurrent()
                app.update(app.env.copy(visible = true))
                runCurrent()
                if (changed) refresh()
                advanceTimeBy(1_001)
            }
            assertEquals(listOf(HomeLive.Refresh.Resume, HomeLive.Refresh.Resume, HomeLive.Refresh.Change), reasons)
        } finally {
            home.close()
            app.close()
            http.close()
        }
    }

    @Test
    fun hiddenHomeKeepsTheHomeSocketClosedUntilShownAgain() = runTest {
        val http = HttpClient(MockEngine { error("No Shape or REST request expected") })
        val repo = Repository(config, FakePlatform(), http, backgroundScope, synchronize = false)
        val app = Session(repo, backgroundScope, Environment(online = true, visible = true, homeVisible = false))
        val events = mutableListOf<String>()
        val home = HomeLive(app) { _, _, _, _ ->
            val dispose = { events += "disconnect" }
            events += "connect"
            dispose
        }
        try {
            home.subscribe {}
            runCurrent()
            assertEquals(emptyList(), events)

            app.update(app.env.copy(homeVisible = true))
            Snapshot.sendApplyNotifications()
            runCurrent()
            assertEquals(listOf("connect"), events)

            app.update(app.env.copy(homeVisible = false))
            Snapshot.sendApplyNotifications()
            runCurrent()
            assertEquals(listOf("connect", "disconnect"), events)

            app.update(app.env.copy(homeVisible = true))
            Snapshot.sendApplyNotifications()
            runCurrent()
            assertEquals(listOf("connect", "disconnect", "connect"), events)
        } finally {
            home.close()
            app.close()
        }
    }

    private fun assertShapeReconnect(
        base: String,
        reconnect: TestScope.(Session, Environment) -> Unit,
    ) = runTest {
        val requests = Channel<Url>(Channel.UNLIMITED)
        val platform = FakePlatform()
        val http = HttpClient(MockEngine) {
            engine {
                dispatcher = StandardTestDispatcher(testScheduler)
                addHandler { request ->
                    if (request.url.encodedPath != "/api/shapes/channels") awaitCancellation()
                    requests.send(request.url)
                    if (request.url.parameters["offset"] != "-1") awaitCancellation()
                    respond(
                        """[{"headers":{"control":"up-to-date"}}]""",
                        headers = headersOf(
                            "electric-handle" to listOf("test-handle"),
                            "electric-offset" to listOf("1_0"),
                            "electric-cursor" to listOf("1"),
                            "electric-schema" to listOf("{}"),
                            "content-type" to listOf("application/json"),
                        ),
                    )
                }
            }
        }
        val repo = Repository(config.copy(apiBaseUrl = base), platform, http, backgroundScope)
        val foreground = Environment(online = true, visible = true)
        val app = Session(repo, backgroundScope, foreground)
        try {
            assertEquals("-1", requests.receive().parameters["offset"])
            assertEquals("true", requests.receive().parameters["live"])

            app.update(foreground)
            runCurrent()
            assertTrue(requests.tryReceive().isFailure)

            reconnect(app, foreground)
            val resumed = requests.receive().parameters
            assertEquals("test-handle", resumed["handle"])
            assertEquals("1_0", resumed["offset"])
            assertNotEquals("true", resumed["live"])

            app.update(foreground)
            runCurrent()
            assertTrue(requests.tryReceive().isFailure)
        } finally {
            app.close()
        }
    }

    @Test
    fun reconnectHidesMembershipsFromBeforeTheDisconnectUntilTheStreamCatchesUp() = runTest {
        val catchUp = CompletableDeferred<Unit>()
        fun headers(offset: String) = headersOf(
            "electric-handle" to listOf("members"),
            "electric-offset" to listOf(offset),
            "electric-cursor" to listOf("1"),
            "electric-schema" to listOf("{}"),
            "content-type" to listOf("application/json"),
        )
        val membership = """{"key":"m1","value":{"user_id":"alice","channel_id":"private"},"headers":{"operation":"%s"}}"""
        val http = HttpClient(MockEngine) {
            engine {
                dispatcher = StandardTestDispatcher(testScheduler)
                addHandler { request ->
                    if (request.url.encodedPath != "/api/shapes/channel_users") awaitCancellation()
                    val parameters = request.url.parameters
                    when {
                        parameters["live"] == "true" || parameters["live_sse"] == "true" -> awaitCancellation()
                        parameters["offset"] == "-1" -> respond(
                            """[${membership.format("insert")},{"headers":{"control":"up-to-date"}}]""", headers = headers("1_0"))
                        else -> {
                            // 切断中に外された。再接続の取り直しが届くまで待たせる。
                            catchUp.await()
                            respond("""[${membership.format("delete")},{"headers":{"control":"up-to-date"}}]""", headers = headers("2_0"))
                        }
                    }
                }
            }
        }
        val platform = object : Platform by FakePlatform() {
            override val dataDispatcher = StandardTestDispatcher(testScheduler)
        }
        val table = ElectricTable("channel_users", config, platform, http, backgroundScope, streamOptions = options)
        try {
            val synced = table.connectionRows.first { it != null }
            assertEquals(listOf("private"), synced?.map { it.text("channel_id") })

            table.refresh(reconnect = true)
            // 切断前の参加情報は、今の接続で追いつくまで出さない（画面の行は残る）。
            assertNull(table.connectionRows.value)
            runCurrent()
            assertNull(table.connectionRows.value)
            assertEquals(listOf("private"), table.rows.value.map { it.text("channel_id") })

            catchUp.complete(Unit)
            assertEquals(emptyList(), table.connectionRows.first { it != null })
        } finally {
            table.close()
            http.close()
        }
    }

    /**
     * 再接続の前に受け取った応答の行が、再接続を始めたあとに遅れて受け入れられても、今の接続の応答とみなさない。
     * 今の接続で追いついた応答（`lastSyncedAt` が進む）を受け取り、その位置までの行を受け入れてから確定する。
     */
    @Test
    fun aDelayedDeliveryFromBeforeTheReconnectDoesNotConfirmIt() {
        val old = electric4k.StreamStatus(started = true, connected = true, isUpToDate = true, offset = "5_0", lastSyncedAt = 100)
        // 前の応答の行を遅れて受け入れた（位置は前の応答のまま）。
        assertFalse(reconnectAnswered(old, syncedBefore = 100, acceptedOffset = "5_0"))
        // 今の接続の応答で追いついたが、その位置の行をまだ受け入れていない。
        val fresh = old.copy(offset = "7_0", lastSyncedAt = 101)
        assertFalse(reconnectAnswered(fresh, syncedBefore = 100, acceptedOffset = "5_0"))
        assertTrue(reconnectAnswered(fresh, syncedBefore = 100, acceptedOffset = "7_0"))
        // 変更なし（204）で追いついた。
        assertTrue(reconnectAnswered(old.copy(lastSyncedAt = 101), syncedBefore = 100, acceptedOffset = "5_0"))
        assertFalse(reconnectAnswered(fresh.copy(isUpToDate = false), syncedBefore = 100, acceptedOffset = "7_0"))
        assertFalse(reconnectAnswered(fresh.copy(paused = true), syncedBefore = 100, acceptedOffset = "7_0"))
        // 同じミリ秒に届いた応答でも、lastSyncedAt は前の値から進む。
        val clock = strictlyIncreasing { 100 }
        assertEquals(listOf(100L, 101L, 102L), List(3) { clock() })
    }

    /**
     * 再接続の最初の応答が、期限切れの handle を返すキャッシュの応答（stale-retry。受け取られない）でも、切断前の行を
     * 今の接続の行として出さない。`forceDisconnectAndRefresh()` が戻っただけでは確定せず、今の接続の応答を受け入れてから出す。
     */
    @Test
    fun aStaleCachedResponseAfterReconnectDoesNotPublishMembershipsFromBeforeTheDisconnect() = runTest {
        val catchUp = CompletableDeferred<Unit>()
        val refetched = CompletableDeferred<Unit>()
        var invalidated = false
        var staleServed = false
        fun headers(handle: String, offset: String, cursor: String = "1") = headersOf(
            "electric-handle" to listOf(handle),
            "electric-offset" to listOf(offset),
            "electric-cursor" to listOf(cursor),
            "electric-schema" to listOf("{}"),
            "content-type" to listOf("application/json"),
        )
        val membership = """{"key":"m1","value":{"user_id":"alice","channel_id":"private"},"headers":{"operation":"%s"}}"""
        val http = HttpClient(MockEngine) {
            engine {
                dispatcher = StandardTestDispatcher(testScheduler)
                addHandler { request ->
                    if (request.url.encodedPath != "/api/stale-shapes/channel_users") awaitCancellation()
                    val parameters = request.url.parameters
                    val live = parameters["live"] == "true" || parameters["live_sse"] == "true"
                    when {
                        // 最初の Shape。live に進んだら取り直しを求め、"members" を期限切れにする。
                        !invalidated && live -> {
                            invalidated = true
                            respond("[]", HttpStatusCode.Conflict, headersOf("electric-handle", "members-2"))
                        }
                        !invalidated -> respond(
                            """[${membership.format("insert")},{"headers":{"control":"up-to-date"}}]""", headers = headers("members", "1_0"))
                        live -> {
                            // 取り直した Shape が追いついて live に進んだ。
                            refetched.complete(Unit)
                            awaitCancellation()
                        }
                        parameters["offset"] == "-1" && !staleServed -> respond(
                            """[${membership.format("insert")},{"headers":{"control":"up-to-date"}}]""", headers = headers("members-2", "1_0"))
                        !staleServed -> {
                            // 再接続の最初の応答: CDN などに残った、期限切れの handle の応答。
                            staleServed = true
                            respond("""[{"headers":{"control":"up-to-date"}}]""", headers = headers("members", "1_0"))
                        }
                        else -> {
                            // 切断中に外された。今の接続の応答が届くまで待たせる。
                            catchUp.await()
                            respond("""[${membership.format("delete")},{"headers":{"control":"up-to-date"}}]""", headers = headers("members-2", "2_0", cursor = "2"))
                        }
                    }
                }
            }
        }
        val staleConfig = Config("https://zoo.test", "/api/stale-shapes", "alice", false)
        val table = ElectricTable("channel_users", staleConfig, FakePlatform(), http, backgroundScope, streamOptions = options)
        try {
            refetched.await()
            runCurrent()
            assertEquals(listOf("private"), table.connectionRows.value?.map { it.text("channel_id") })

            table.refresh(reconnect = true)
            assertNull(table.connectionRows.value)
            runCurrent()
            assertTrue(staleServed)
            // 受け取られなかった応答では、切断前の参加情報を出さない。
            assertNull(table.connectionRows.value)

            catchUp.complete(Unit)
            assertEquals(emptyList(), table.connectionRows.first { it != null })
        } finally {
            table.close()
            http.close()
        }
    }

    @Test
    fun mustRefetchKeepsOnlyTheChannelListUntilAnEmptySnapshotCatchesUp() = runTest {
        for (name in listOf("channels", "channel_users")) checkChannelListRefetch(name)
    }

    private suspend fun TestScope.checkChannelListRefetch(name: String) {
        val catchUp = CompletableDeferred<Unit>()
        val invalidate = CompletableDeferred<Unit>()
        var invalidated = false
        fun headers(handle: String, offset: String) = headersOf(
            "electric-handle" to listOf(handle),
            "electric-offset" to listOf(offset),
            "electric-cursor" to listOf("1"),
            "electric-schema" to listOf("{}"),
            "content-type" to listOf("application/json"),
        )
        val value = if (name == "channels") """{"id":"private","channel_name":"dev_api"}"""
            else """{"user_id":"alice","channel_id":"private"}"""
        val insert = """{"key":"m1","value":$value,"headers":{"operation":"insert"}}"""
        val http = HttpClient(MockEngine) {
            engine {
                dispatcher = StandardTestDispatcher(testScheduler)
                addHandler { request ->
                    if (request.url.encodedPath != "/api/shapes/$name") awaitCancellation()
                    val parameters = request.url.parameters
                    val live = parameters["live"] == "true" || parameters["live_sse"] == "true"
                    when {
                        // 最初の Shape。live に進んだら、サーバーが取り直し（409 = must-refetch）を求める。
                        parameters["handle"] != "refetch-$name-2" && live -> {
                            if (invalidated) awaitCancellation()
                            invalidate.await()
                            invalidated = true
                            respond("[]", HttpStatusCode.Conflict, headersOf("electric-handle", "refetch-$name-2"))
                        }
                        parameters["handle"] != "refetch-$name-2" -> respond(
                            """[$insert,{"headers":{"control":"up-to-date"}}]""", headers = headers("refetch-$name", "1_0"))
                        live -> awaitCancellation()
                        else -> {
                            // 取り直した Shape では外れている。届くまで待たせる。
                            catchUp.await()
                            respond("""[{"headers":{"control":"up-to-date"}}]""", headers = headers("refetch-$name-2", "2_0"))
                        }
                    }
                }
            }
        }
        val table = ElectricTable(name, config, FakePlatform(), http, backgroundScope, streamOptions = options)
        try {
            val synced = table.connectionRows.first { it != null }
            assertEquals(listOf(json.parseToJsonElement(value).jsonObject), synced)

            // 取り直しの間は、直前の Shape の参加情報を今のものとして出さない。
            invalidate.complete(Unit)
            table.connectionRows.first { it == null }
            runCurrent()
            assertTrue(invalidated)
            assertNull(table.connectionRows.value)
            assertTrue(table.rows.value.isEmpty())
            assertEquals(synced, table.displayRows.value)

            catchUp.complete(Unit)
            assertEquals(emptyList(), table.connectionRows.first { it != null })
            runCurrent()
            assertTrue(table.displayRows.value.isEmpty())
        } finally {
            table.close()
            http.close()
        }
    }

    @Test
    fun foregroundRecoveryRestartsAStalledInitialShapeRequest() = runTest {
        val requests = Channel<Url>(Channel.UNLIMITED)
        val http = HttpClient(MockEngine) {
            engine {
                dispatcher = StandardTestDispatcher(testScheduler)
                addHandler { request ->
                    requests.send(request.url)
                    awaitCancellation()
                }
            }
        }
        val table = ElectricTable("channels", config, FakePlatform(), http, backgroundScope, streamOptions = options)
        try {
            runCurrent()
            val initial = requests.tryReceive().getOrThrow()
            assertEquals("-1", initial.parameters["offset"])
            assertTrue(table.loading.value)

            table.refresh(reconnect = true)
            runCurrent()
            assertEquals(initial, requests.tryReceive().getOrThrow())
            assertTrue(requests.tryReceive().isFailure)
        } finally {
            table.close()
            http.close()
        }
    }

    @Test
    fun restResolvesAuthenticationForEachRequestAndDoesNotSendSecretsInTheUrl() = runTest {
        val platform = FakePlatform()
        val tokens = mutableListOf<String?>()
        val http =
            HttpClient(
                MockEngine { request ->
                    tokens += request.headers[HttpHeaders.Authorization]
                    assertFalse(request.url.toString().contains("token"))
                    assertEquals(ContentType.Application.Json, request.body.contentType)
                    respond("{\"data\":{},\"txid\":null}", HttpStatusCode.OK)
                }
            )
        try {
            val api = ZooApi(config, platform, http)
            api.request("/api/messages", "POST", buildJsonObject { put("content", "hello") })
            platform.token = "renewed-token"
            api.request("/api/messages", "POST", buildJsonObject { put("content", "again") })
            assertEquals<List<String?>>(
                listOf("Bearer first-token", "Bearer renewed-token"),
                tokens,
            )
        } finally {
            http.close()
        }
    }

    @Test
    fun browserFetchErrorIsRecoverableByFeatureEffects() = runTest {
        val failure = Error("Fail to fetch")
        val http = HttpClient(MockEngine { throw failure })
        try {
            val error =
                assertFailsWith<IllegalStateException> {
                    ZooApi(config, FakePlatform(), http).request("/api/channels/c1/read-state")
                }
            // JVM coroutine stacktrace recovery may copy the Error and keep the
            // original as its cause. The transport failure must remain in the chain.
            assertTrue(generateSequence(error.cause) { it.cause }.any { it === failure })
        } finally {
            http.close()
        }
    }

    @Test
    fun initialShapeIsMaterializedAndAFailedWriteRollsBackOnlyItsOwnOptimisticRow() = runTest {
        val platform = FakePlatform()
        var initialRequests = 0
        val http =
            HttpClient(
                MockEngine { request ->
                    when {
                        request.method == HttpMethod.Post -> respond("{}", HttpStatusCode.Forbidden)
                        request.url.parameters["offset"] == "-1" -> {
                            initialRequests++
                            assertNull(request.url.parameters["table"])
                            assertNull(request.url.parameters["where"])
                            assertEquals("channel-a", request.url.parameters["channel_id"])
                            respond(
                                """[{"key":"row-a","value":{"id":"m1","content":"server"},"headers":{"operation":"insert"}},{"headers":{"control":"up-to-date"}}]""",
                                headers =
                                    headersOf(
                                        "electric-handle" to listOf("test-handle"),
                                        "electric-offset" to listOf("1_0"),
                                        "electric-cursor" to listOf("1"),
                                        "electric-schema" to
                                            listOf(
                                                """{"id":{"type":"text"},"content":{"type":"text"}}"""
                                            ),
                                        "content-type" to listOf("application/json"),
                                    ),
                            )
                        }
                        else -> awaitCancellation()
                    }
                }
            )
        val table =
            ElectricTable(
                "messages",
                config,
                platform,
                http,
                backgroundScope,
                mapOf("channel_id" to "channel-a"),
                options,
            )
        try {
            table.rows.first { it.isNotEmpty() }
            assertEquals(1, initialRequests)
            assertEquals("server", table.rows.value.single().text("content"))
            val optimistic = buildJsonObject {
                put("id", "m2")
                put("content", "draft")
            }
            assertFailsWith<ApiException> {
                table.write(
                    ZooApi(config, platform, http),
                    "/api/messages",
                    "POST",
                    optimistic,
                    optimistic,
                )
            }
            runCurrent()
            assertEquals(listOf("m1"), table.rows.value.map { it.text("id") })
            assertTrue(platform.readKeys.single().contains(":alice:messages:"))
            platform.saved.await()
            assertTrue(platform.cache.values.any { it.contains("server") })
        } finally {
            table.close()
            http.close()
        }
    }

    @Test
    fun emptyInitialSnapshotIsPersistedWithoutAStateFlowChange() = runTest {
        val platform = FakePlatform()
        val http =
            HttpClient(
                MockEngine { request ->
                    if (request.url.parameters["offset"] != "-1") awaitCancellation()
                    respond(
                        """[{"headers":{"control":"up-to-date"}}]""",
                        headers =
                            headersOf(
                                "electric-handle" to listOf("empty-handle"),
                                "electric-offset" to listOf("0_0"),
                                "electric-cursor" to listOf("1"),
                                "electric-schema" to listOf("{}"),
                                "content-type" to listOf("application/json"),
                            ),
                    )
                }
            )
        val table =
            ElectricTable(
                "messages",
                config,
                platform,
                http,
                backgroundScope,
                mapOf("channel_id" to "channel-a"),
                options,
            )
        try {
            table.loading.first { !it }
            runCurrent()
            assertEquals(listOf("[]"), platform.cache.values.toList())
            assertEquals(emptyList(), table.synchronizedRows.value)
        } finally {
            table.close()
            http.close()
        }
    }

    @Test
    fun anEmptyShapeThatBeatsTheDiskIsNeverReplacedByTheOldRows() = runTest {
        val release = CompletableDeferred<Unit>()
        val started = CompletableDeferred<Unit>()
        val platform = object : Platform by FakePlatform() {
            override suspend fun readCache(key: String): String {
                started.complete(Unit)
                release.await()
                return """[{"id":"old"}]"""
            }
        }
        val http = HttpClient(MockEngine(MockEngineConfig().apply {
            dispatcher = StandardTestDispatcher(testScheduler)
            addHandler { request ->
                if (request.url.parameters["offset"] != "-1") awaitCancellation()
                respond("""[{"headers":{"control":"up-to-date"}}]""", headers = protocolHeaders())
            }
        }))
        val table = ElectricTable("notifications", config, platform, http, backgroundScope, streamOptions = options)
        try {
            started.await()
            val snapshots = table.displaySources
            runCurrent()
            assertEquals(emptyList(), snapshots.value.current)
            release.complete(Unit)
            runCurrent()
            assertTrue(table.displayRows.value.isEmpty())
            assertEquals(emptyList(), snapshots.value.select(null)?.value)
            assertEquals(emptyList(), snapshots.value.current)
        } finally { release.complete(Unit); table.close(); http.close() }
    }

    @Test
    fun cachedRowsDoNotPublishASuccessfulNetworkSnapshot() = runTest {
        val cached = obj("id" to "old", "content" to "cached")
        val platform = object : Platform by FakePlatform() {
            override suspend fun readCache(key: String) = JsonArray(listOf(cached)).toString()
        }
        val release = CompletableDeferred<Unit>()
        val http = HttpClient(MockEngine { request ->
            if (request.url.parameters["offset"] != "-1") awaitCancellation()
            release.await()
            respond(
                """[{"headers":{"control":"up-to-date"}}]""",
                headers = headersOf(
                    "electric-handle" to listOf("empty-handle"),
                    "electric-offset" to listOf("0_0"),
                    "electric-cursor" to listOf("1"),
                    "electric-schema" to listOf("{}"),
                    "content-type" to listOf("application/json"),
                ),
            )
        })
        val table = ElectricTable("messages", config, platform, http, backgroundScope,
            mapOf("channel_id" to "channel-a"), options)
        try {
            table.loading.first { !it }
            runCurrent()
            assertEquals(listOf(cached), table.replicatedRows.value)
            assertNull(table.synchronizedRows.value)
            release.complete(Unit)
            assertEquals(emptyList(), table.synchronizedRows.first { it != null })
        } finally { table.close(); http.close() }
    }

    @Test
    fun reloadAfterShapeFailureRestartsSyncAndCoalescesRepeatedTaps() = runTest {
        val retryStarted = CompletableDeferred<Unit>()
        val releaseRetry = CompletableDeferred<Unit>()
        var initialRequests = 0
        val http = HttpClient(MockEngine { request ->
            if (request.url.parameters["offset"] != "-1") awaitCancellation()
            if (++initialRequests == 1) {
                respond("denied", HttpStatusCode.Forbidden)
            } else {
                retryStarted.complete(Unit)
                releaseRetry.await()
                respond(
                    """[{"key":"channel","value":{"id":"c1"},"headers":{"operation":"insert"}},{"headers":{"control":"up-to-date"}}]""",
                    headers = headersOf(
                        "electric-handle" to listOf("reloaded-handle"),
                        "electric-offset" to listOf("1_0"),
                        "electric-cursor" to listOf("1"),
                        "electric-schema" to listOf("""{"id":{"type":"text"}}"""),
                        "content-type" to listOf("application/json"),
                    ),
                )
            }
        })
        val table = ElectricTable("channels", config, FakePlatform(), http, backgroundScope,
            streamOptions = options)
        try {
            table.error.first { it != null }
            assertFalse(table.loading.value)
            assertNull(table.synchronizedRows.value)

            table.refresh()
            retryStarted.await()
            table.refresh()
            runCurrent()
            releaseRetry.complete(Unit)

            val rows = table.synchronizedRows.first { it != null }
            assertEquals(listOf("c1"), rows?.map { it.text("id") })
            assertNull(table.error.value)
            assertFalse(table.loading.value)
            assertEquals(2, initialRequests)
        } finally {
            table.close()
            http.close()
        }
    }

    @Test
    fun liveFailureRetainsRowsAndFailedReloadCanBeRetried() = runTest {
        val failLive = CompletableDeferred<Unit>()
        val retryStarted = CompletableDeferred<Unit>()
        val failRetry = CompletableDeferred<Unit>()
        var initialRequests = 0
        val http = HttpClient(MockEngine { request ->
            if (request.url.parameters["offset"] != "-1") {
                if (initialRequests != 1) awaitCancellation()
                failLive.await()
                respond("live denied", HttpStatusCode.Forbidden)
            } else {
                val attempt = ++initialRequests
                if (attempt == 2) {
                    retryStarted.complete(Unit)
                    failRetry.await()
                    respond("reload denied", HttpStatusCode.Unauthorized)
                } else {
                    val id = if (attempt == 1) "old" else "new"
                    respond(
                        """[{"key":"channel","value":{"id":"$id"},"headers":{"operation":"insert"}},{"headers":{"control":"up-to-date"}}]""",
                        headers = headersOf(
                            "electric-handle" to listOf("handle-$attempt"),
                            "electric-offset" to listOf("1_0"),
                            "electric-cursor" to listOf("1"),
                            "electric-schema" to listOf("""{"id":{"type":"text"}}"""),
                            "content-type" to listOf("application/json"),
                        ),
                    )
                }
            }
        })
        val table = ElectricTable("channels", config, FakePlatform(), http, backgroundScope,
            streamOptions = options)
        try {
            val original = assertNotNull(table.synchronizedRows.first { it != null })
            assertEquals(listOf("old"), original.map { it.text("id") })
            failLive.complete(Unit)
            table.error.first { it != null }
            assertFalse(table.loading.value)
            assertEquals(original, table.replicatedRows.value)
            assertSame(original, table.synchronizedRows.value)
            assertTrue(table.displaySources.first { it.denied }.denied)
            assertTrue(table.displayRows.first { it.isEmpty() }.isEmpty())
            assertNull(table.connectionRows.value)

            table.refresh()
            retryStarted.await()
            assertTrue(table.loading.value)
            assertNull(table.error.value)
            failRetry.complete(Unit)
            table.error.first { it != null }
            assertFalse(table.loading.value)
            assertEquals(original, table.replicatedRows.value)
            assertSame(original, table.synchronizedRows.value)

            table.refresh()
            val recovered = assertNotNull(table.synchronizedRows.first { it != original })
            assertEquals(listOf("new"), recovered.map { it.text("id") })
            assertEquals(recovered, table.displaySources.first { !it.denied && it.current != null }.current)
            assertEquals(recovered, table.replicatedRows.value)
            assertFalse(table.loading.value)
            assertNull(table.error.value)
            assertEquals(3, initialRequests)
        } finally {
            table.close()
            http.close()
        }
    }

    @Test
    fun cancellationStopsTheTableAndReleasesItsLiveRequest() = runTest {
        val platform = FakePlatform()
        val started = CompletableDeferred<Unit>()
        val cancelled = CompletableDeferred<Unit>()
        val http =
            HttpClient(
                MockEngine {
                    started.complete(Unit)
                    try {
                        awaitCancellation()
                    } finally {
                        cancelled.complete(Unit)
                    }
                }
            )
        val table =
            ElectricTable(
                "channels",
                config,
                platform,
                http,
                backgroundScope,
                streamOptions = options,
            )
        started.await()
        table.close()
        cancelled.await()
        assertTrue(cancelled.isCompleted)
        http.close()
    }

    // ---- on-demand（Android の messages）----

    private val onDemandSchema =
        """{"id":{"type":"text"},"content":{"type":"text"},"created_at":{"type":"text"},"parent_id":{"type":"text"},"user_id":{"type":"text"}}"""

    private fun protocolHeaders(handle: String = "h", offset: String = "1_0", cursor: String = "1") =
        headersOf(
            "electric-handle" to listOf(handle),
            "electric-offset" to listOf(offset),
            "electric-cursor" to listOf(cursor),
            "electric-schema" to listOf(onDemandSchema),
            "content-type" to listOf("application/json"),
        )

    private fun message(index: Int, content: String = "c$index", author: String = "bob") =
        """{"key":"m$index","value":{"id":"m${index.toString().padStart(3, '0')}","content":"$content","created_at":"2026-11-01T${(index / 3600).toString().padStart(2, '0')}:${(index / 60 % 60).toString().padStart(2, '0')}:${(index % 60).toString().padStart(2, '0')}Z","parent_id":null,"user_id":"$author"},"headers":{"operation":"insert"}}"""

    private fun snapshot(messages: List<String>) =
        """{"metadata":{"xmin":"1","xmax":"1","xip_list":[],"snapshot_mark":1,"database_lsn":"1"},"data":[${messages.joinToString(",")}]}"""

    @Test
    fun onDemandMessagesReadOnePageThroughSubsetAndNeverTheWholeShape() = runTest {
        val platform = FakePlatform()
        val subsets = mutableListOf<Map<String, String>>()
        var wholeShapeRequests = 0
        val http =
            HttpClient(
                MockEngine { request ->
                    val p = request.url.parameters
                    when {
                        p["subset__where"] != null -> {
                            subsets += p.entries().associate { it.key to it.value.first() }
                            respond(snapshot((1..3).map(::message)), headers = protocolHeaders())
                        }
                        p["offset"] == "-1" -> {
                            wholeShapeRequests++
                            respond("[]", headers = protocolHeaders())
                        }
                        p["offset"] == "now" ->
                            respond("""[{"headers":{"control":"up-to-date"}}]""", headers = protocolHeaders())
                        else -> awaitCancellation()
                    }
                }
            )
        val table =
            ElectricTable("messages", config, platform, http, backgroundScope,
                mapOf("channel_id" to "channel-a"), options, onDemand = true)
        try {
            table.rows.first { it.isNotEmpty() }
            assertEquals(0, wholeShapeRequests)
            assertEquals(3, table.rows.value.size)
            val first = subsets.first()
            assertEquals("50", first["subset__limit"])
            assertEquals("created_at DESC, id DESC", first["subset__order_by"])
            assertEquals("parent_id IS NULL AND deleted_at IS NULL", first["subset__where"])
            assertEquals("changes_only", first["log"])
            val state = table.pageStates.first { it[PageScope.Main]?.loaded == true }.getValue(PageScope.Main)
            assertFalse(state.hasOlder)
            assertFalse(table.loading.value)
        } finally {
            table.close()
            http.close()
        }
    }

    @Test
    fun unreadWindowUsesBoundedSnapshotsWithoutChangingTheLatestTimeline() = runTest {
        val snapshots = MutableStateFlow<List<Map<String, String>>>(emptyList())
        var boundaryAvailable = true
        val secondSnapshotRequested = CompletableDeferred<Unit>()
        val changesDelivered = CompletableDeferred<Unit>()
        val http = HttpClient(MockEngine { request ->
            val params = request.url.parameters
            when {
                params["boundary"] == "1" -> respond(
                    if (boundaryAvailable)
                        """{"last_read_at":"2026-11-01T00:01:40.123456Z","unread_boundary":{"id":"m101","created_at":"2026-11-01T00:01:41Z"}}"""
                    else """{"last_read_at":"2026-11-01T00:01:40.123456Z","unread_boundary":null}""",
                )
                params["subset__where"] != null -> {
                    val subset = params.entries().associate { it.key to it.value.first() }
                    snapshots.update { it + subset }
                    val indices = when {
                        params["subset__where"]!!.contains("created_at >") -> {
                            secondSnapshotRequested.complete(Unit)
                            changesDelivered.await()
                            listOf(101, 102)
                        }
                        params["subset__where"]!!.contains("created_at <") -> listOf(100, 99)
                        else -> listOf(500)
                    }
                    val payload = snapshot(indices.map(::message))
                        .replace("\"xmin\":\"1\"", "\"xmin\":\"50\"")
                        .replace("\"xmax\":\"1\"", "\"xmax\":\"90\"")
                        .replace("\"xip_list\":[]", "\"xip_list\":[\"60\"]")
                        .replace("\"database_lsn\":\"1\"", "\"database_lsn\":\"100\"")
                    respond(payload, headers = protocolHeaders())
                }
                params["offset"] == "now" ->
                    respond("""[{"headers":{"control":"up-to-date"}}]""", headers = protocolHeaders())
                params["offset"] == "1_0" -> {
                    secondSnapshotRequested.await()
                    respond("""[
                        {"key":"m99","headers":{"operation":"delete","lsn":"60","txids":[60]}},
                        {"key":"m100","value":{"content":"older edit"},"headers":{"operation":"update","lsn":"45","txids":[45]}},
                        {"headers":{"control":"up-to-date"}}
                    ]""", headers = protocolHeaders(offset = "2_0", cursor = "2"))
                }
                else -> {
                    if (params["offset"] == "2_0") changesDelivered.complete(Unit)
                    awaitCancellation()
                }
            }
        })
        val table = ElectricTable("messages", config, FakePlatform(), http, backgroundScope,
            mapOf("channel_id" to "channel-a"), options.copy(liveSse = false), onDemand = true)
        try {
            val latestRows = table.rows.first { it.isNotEmpty() }
            val latestPage = table.pageStates.first { it[PageScope.Main]?.loaded == true }
            val window = assertIs<MessageHistoryWindow>(table.unreadWindow("2026-11-01T00:01:40.123456Z", "self"))
            assertEquals("m101", window.targetId)
            assertEquals("c100", window.rows.first().text("content"))
            assertEquals(listOf("m100", "m101", "m102"), window.rows.map { it.text("id") })
            // 境界の前後は並行取得するため、到着順ではなく検索条件ごとに並び順を確認する。
            val pages = snapshots.value.drop(1)
            assertEquals(listOf("25", "25"), pages.map { it["subset__limit"] })
            val older = pages.single { "created_at <" in it.getValue("subset__where") }
            val newer = pages.single { "created_at >" in it.getValue("subset__where") }
            assertEquals("created_at DESC, id DESC", older["subset__order_by"])
            assertEquals("created_at ASC, id ASC", newer["subset__order_by"])
            val delayed = json.parseToJsonElement("""[
                {"key":"m100","value":{"content":"stale"},"headers":{"operation":"update","txids":[45]}}
            ]""").jsonArray
            assertEquals("c100", window.applyChanges(delayed).rows.first().text("content"))
            val changes = json.parseToJsonElement("""[
                {"key":"m101","headers":{"operation":"delete"}},
                {"key":"m102","value":{"content":"edited"},"headers":{"operation":"update"}},
                {"key":"m500","value":{"content":"unrelated"},"headers":{"operation":"update"}}
            ]""").jsonArray
            val updated = window.applyChanges(changes)
            assertEquals("m102", updated.targetId)
            assertEquals(listOf("m100", "m102"), updated.rows.map { it.text("id") })
            assertEquals("edited", updated.rows.last().text("content"))
            assertEquals(latestRows, table.rows.value)
            assertEquals(latestPage, table.pageStates.value)
            val fromDeletedAnchor = assertIs<MessageHistoryWindow>(table.unreadWindow(
                "2026-11-01T00:01:40.123456Z", "self",
                viewport = obj("id" to "m103", "created_at" to "2026-11-01T00:01:43Z"), savedBoundary = "m101",
            ))
            assertEquals("m101", fromDeletedAnchor.targetId)
            assertEquals(listOf("m101", "m102"), fromDeletedAnchor.rows.takeLast(2).map { it.text("id") })
            assertEquals(7, snapshots.value.size)
            boundaryAvailable = false
            assertEquals(
                UnreadWindowResult.Unavailable,
                table.unreadWindow("2026-11-01T00:01:40.123456Z", "self"),
            )
            assertEquals(7, snapshots.value.size)
        } finally {
            table.close()
            http.close()
        }
    }

    @Test
    fun repliesFollowingTheTailKeepTheNewestFifty() {
        val root = obj("id" to "root")
        val replies = (1..60).map { index ->
            obj("id" to "r$index", "parent_id" to "root", "created_at" to index.toString().padStart(2, '0'))
        }
        val raw = assertNotNull(encodeDisplayReplies(listOf(root) + replies, "root",
            PageState(loaded = true, oldest = "01" to "r1"), null, followTail = true))
        val (rows, coverage) = decodeCachedMessagePage(raw)
        assertEquals(listOf("root") + (60 downTo 11).map { "r$it" }, rows.map { it.text("id") })
        assertTrue(coverage?.hasOlder == true)
    }

    @Test
    fun focusedHistoryPagesBothWaysWithAnIndependentCursor() = runTest {
        val requests = Channel<Map<String, String>>(Channel.UNLIMITED)
        val timestamp = "2026-11-01T00:01:40Z"
        val http = HttpClient(MockEngine { request ->
            val params = request.url.parameters
            val where = params["subset__where"]
            when {
                where != null && where.startsWith("parent_id =") -> {
                    requests.trySend(params.entries().associate { it.key to it.value.first() })
                    val cursor = json.parseToJsonElement(params["subset__params"]!!).jsonObject
                        .text("3").removePrefix("m").toInt()
                    val indices = (23..126).filter { index ->
                        when {
                            "id >= " in where -> index >= cursor
                            "id > " in where -> index > cursor
                            else -> index < cursor
                        }
                    }.let { if (params["subset__order_by"] == "created_at ASC, id ASC") it else it.asReversed() }
                        .take(params["subset__limit"]!!.toInt())
                    // Every reply has the same timestamp so only the ID distinguishes the page boundaries.
                    val rows = indices.map { index ->
                        val record = json.parseToJsonElement(message(index)).jsonObject
                        val value = JsonObject(record.getValue("value").jsonObject +
                            ("created_at" to JsonPrimitive(timestamp)) + ("parent_id" to JsonPrimitive("root")))
                        JsonObject(record + ("value" to value)).toString()
                    }
                    respond(snapshot(rows), headers = protocolHeaders())
                }
                where != null -> respond(snapshot(listOf(message(500))), headers = protocolHeaders())
                params["offset"] == "now" -> respond(
                    """[{"headers":{"control":"up-to-date"}}]""", headers = protocolHeaders(),
                )
                else -> awaitCancellation()
            }
        })
        val table = ElectricTable("messages", config, FakePlatform(), http, backgroundScope,
            mapOf("channel_id" to "channel-a"), options.copy(liveSse = false), onDemand = true)
        try {
            val latest = table.rows.first { it.isNotEmpty() }
            val target = obj("id" to "m100", "created_at" to timestamp, "parent_id" to "root")
            val bubble = SyncedTable.HistoryReader()
            val detach = table.attachHistory(bubble)
            assertNotNull(table.openMessageHistory(target))
            val other = obj("id" to "m080", "created_at" to timestamp, "parent_id" to "root")
            val window = assertNotNull(table.openMessageHistory(other, bubble))
            assertEquals("m080", window.targetId)
            assertTrue(window.hasOlder && window.hasNewer)

            val reopened = assertNotNull(table.openMessageHistory(target))
            table.loadMessageHistoryPage(reopened, newer = false)
            table.loadMessageHistoryPage(reopened, newer = false) // The old cursor was served, though more rows remain.
            val withOlderPage = assertNotNull(table.messageHistory.value)
            assertTrue(withOlderPage.hasOlder)
            table.loadMessageHistoryPage(withOlderPage, newer = false)
            table.loadMessageHistoryPage(reopened, newer = true)
            val expanded = assertNotNull(table.messageHistory.value)
            assertEquals((23..126).map { "m" + it.toString().padStart(3, '0') }, expanded.rows.map { it.text("id") })
            assertSame(window, bubble.window.value)
            detach()
            val focus = assertNotNull(decodeDisplayHistory(expanded.encodeDisplayHistory()))
            assertEquals(50, focus.rows.size)
            assertTrue(focus.rows.any { it.text("id") == "m100" })
            val retained = assertNotNull(decodeDisplayHistory(expanded.encodeDisplayHistory("m075")))
            assertEquals((50..99).map { "m" + it.toString().padStart(3, '0') }, retained.rows.map { it.text("id") })
            assertEquals(timestamp to "m050", retained.olderCursor)
            assertEquals(timestamp to "m099", retained.newerCursor)
            assertEquals("m100", retained.targetId)
            assertEquals(PageScope.Replies("root"), retained.scope)
            assertFalse(expanded.hasOlder || expanded.hasNewer)
            assertEquals(latest, table.rows.value)

            requests.close()
            val captured = buildList { for (request in requests) add(request) }
            assertEquals(listOf("25", "25", "25", "25", "25", "25", "50", "50", "50"), captured.map { it["subset__limit"] })
            assertEquals(listOf("m100", "m100", "m080", "m080", "m100", "m100", "m075", "m025", "m124"), captured.map {
                json.parseToJsonElement(it.getValue("subset__params")).jsonObject.text("3")
            })
            captured.take(6).chunked(2).forEach { pair ->
                val clauses = pair.map { it.getValue("subset__where") }
                assertEquals(1, clauses.count { "id < " in it })
                assertEquals(1, clauses.count { "id >= " in it })
            }
            assertTrue("id > " in captured.last().getValue("subset__where"))
            var confirmedMissing = false
            val deleted = obj("id" to "m999", "created_at" to timestamp, "parent_id" to "root")
            assertNull(table.openMessageHistory(deleted, onMissingAnchor = { confirmedMissing = true }))
            assertTrue(confirmedMissing)
            assertEquals(expanded, table.messageHistory.value)

        } finally {
            table.close()
            http.close()
        }
    }

    @Test
    fun foregroundRecoveryRetriesThePendingFirstMessagePage() = runTest {
        val subsets = Channel<Url>(Channel.UNLIMITED)
        val cancelled = CompletableDeferred<Unit>()
        var attempts = 0
        val http = HttpClient(MockEngine) {
            engine {
                dispatcher = StandardTestDispatcher(testScheduler)
                addHandler { request ->
                    val parameters = request.url.parameters
                    when {
                        parameters["subset__where"] != null -> {
                            subsets.send(request.url)
                            if (++attempts == 1) {
                                try {
                                    awaitCancellation()
                                } finally {
                                    cancelled.complete(Unit)
                                }
                            }
                            assertTrue(cancelled.isCompleted)
                            respond(snapshot(listOf(message(1))), headers = protocolHeaders())
                        }
                        parameters["offset"] == "now" ->
                            respond("""[{"headers":{"control":"up-to-date"}}]""", headers = protocolHeaders())
                        else -> awaitCancellation()
                    }
                }
            }
        }
        val table = ElectricTable("messages", config, FakePlatform(), http, backgroundScope,
            mapOf("channel_id" to "resume-first-page"), options, onDemand = true)
        try {
            val pending = subsets.receive()
            assertTrue(table.pageStates.value.getValue(PageScope.Main).loading)

            table.refresh(reconnect = true)

            assertEquals(pending, subsets.receive())
            val rows = table.rows.first { it.isNotEmpty() }
            table.pageStates.first { it[PageScope.Main]?.loaded == true }
            assertEquals(listOf("m001"), rows.map { it.text("id") })
            assertEquals(2, attempts)
        } finally {
            table.close()
            http.close()
        }
    }

    @Test
    fun onDemandOlderPageContinuesFromTheOldestRowAndStopsWhenItIsNotFull() = runTest {
        val platform = FakePlatform()
        val releaseOlder = CompletableDeferred<Unit>()
        val subsets = mutableListOf<Map<String, String>>()
        val http =
            HttpClient(
                MockEngine { request ->
                    val p = request.url.parameters
                    when {
                        p["subset__where"] != null -> {
                            subsets += p.entries().associate { it.key to it.value.first() }
                            // サーバーの並び（created_at DESC, id DESC）で返す。最古の行は最後の m100。
                            val rows = if (subsets.size == 1) (100 until 150).reversed().map(::message) else {
                                releaseOlder.await()
                                listOf(message(1))
                            }
                            respond(snapshot(rows), headers = protocolHeaders())
                        }
                        p["offset"] == "now" ->
                            respond("""[{"headers":{"control":"up-to-date"}}]""", headers = protocolHeaders())
                        else -> awaitCancellation()
                    }
                }
            )
        val table =
            ElectricTable("messages", config, platform, http, backgroundScope,
                mapOf("channel_id" to "channel-a"), options, onDemand = true)
        try {
            val first = table.pageStates.first { it[PageScope.Main]?.loaded == true }.getValue(PageScope.Main)
            assertTrue(first.hasOlder)
            // 最古の行は、先頭の行（m149）ではなく、最後の行 m100。
            assertEquals("2026-11-01T00:01:40Z" to "m100", first.oldest)
            val displayed = table.messageBatch.value
            val older = async { table.loadOlder(PageScope.Main) }
            val loading = table.messageBatch.first { it.pages[PageScope.Main]?.loading == true }
            assertEquals(displayed.revision, loading.revision)
            releaseOlder.complete(Unit)
            assertTrue(older.await())
            assertTrue(table.messageBatch.value.revision > displayed.revision)
            val second = subsets[1]
            assertTrue(second.getValue("subset__where").contains("created_at < \$1 OR (created_at = \$1 AND id < \$2)"))
            val bound = Json.parseToJsonElement(second.getValue("subset__params")).jsonObject
            assertEquals("2026-11-01T00:01:40Z", bound.getValue("1").jsonPrimitive.content)
            assertEquals("m100", bound.getValue("2").jsonPrimitive.content)
            val after = table.pageStates.value.getValue(PageScope.Main)
            assertFalse(after.hasOlder)
            // 取り終わった範囲は、もう取りに行かない。
            assertFalse(table.loadOlder(PageScope.Main))
            assertEquals(2, subsets.size)
        } finally {
            table.close()
            http.close()
        }
    }

    @Test
    fun onDemandKeepsCachedRowsUntilTheFirstPageAndNeverPersistsAnEmptyInitialSnapshot() = runTest {
        val cached = obj("id" to "old", "content" to "cached", "created_at" to "2026-01-01T00:00:00Z")
        val written = mutableMapOf<String, String>()
        val platform =
            object : Platform by FakePlatform() {
                override val messageDispatcher = StandardTestDispatcher(testScheduler)
                override suspend fun readCache(key: String) =
                    if (":v3:" in key) JsonArray(listOf(cached)).toString() else null

                override suspend fun writeCache(key: String, value: String) {
                    written[key] = value
                }
            }
        val release = CompletableDeferred<Unit>()
        val http =
            HttpClient(
                MockEngine { request ->
                    val p = request.url.parameters
                    when {
                        p["subset__where"] != null -> {
                            release.await()
                            respond(snapshot(listOf(message(1))), headers = protocolHeaders())
                        }
                        p["offset"] == "now" ->
                            respond("""[{"headers":{"control":"up-to-date"}}]""", headers = protocolHeaders())
                        else -> awaitCancellation()
                    }
                }
            )
        val table =
            ElectricTable("messages", config, platform, http, backgroundScope,
                mapOf("channel_id" to "channel-a"), options, onDemand = true)
        try {
            table.loading.first { !it }
            runCurrent()
            // 最初のページが届く前: 控えの行を残し、空の `[]` を書かない。
            assertEquals(listOf(cached), table.replicatedRows.value)
            assertTrue(written.isEmpty())
            val before = table.messageBatch.value
            assertEquals(listOf(cached), before.rows)
            assertFalse(before.pages[PageScope.Main]?.loaded == true)
            release.complete(Unit)
            val page = table.messageBatch.first { it.pages[PageScope.Main]?.loaded == true }
            assertTrue(page.revision > before.revision)
            assertEquals(listOf("m001"), page.rows.map { it.text("id") })
            assertEquals(page.confirmed, page.rows)
            assertEquals("m001", page.pages.getValue(PageScope.Main).oldest?.second)
            assertNull(page.cachedMainPage)
        } finally {
            table.close()
            http.close()
        }
    }

    @Test
    fun onDemandKeepsOnlyTheNewestPageInTheOfflineCache() {
        val rows =
            (1..120).map {
                obj("id" to "m${it.toString().padStart(3, '0')}",
                    "created_at" to "2026-11-01T00:${(it / 60).toString().padStart(2, '0')}:${(it % 60).toString().padStart(2, '0')}Z")
            } + obj("id" to "reply", "parent_id" to "m001", "created_at" to "2026-12-01T00:00:00Z") +
                obj("id" to "gone", "deleted_at" to "2026-12-01T00:00:00Z", "created_at" to "2026-12-02T00:00:00Z")
        val kept = feedCacheRows(rows)
        assertEquals(MESSAGE_PAGE_SIZE, kept.size)
        assertEquals("m120", kept.first().text("id"))
        assertTrue(kept.none { it.text("id") == "reply" || it.text("id") == "gone" })
    }

    @Test
    fun messageCachePreservesConfirmedCoverageAndReadsLegacyArrays() {
        val rows = (1..60).map { id ->
            obj("id" to id.toString(), "created_at" to "2026-11-01T00:00:${(id - 1).toString().padStart(2, '0')}Z")
        }
        fun cursor(row: Row) = row.text("created_at") to row.text("id")
        val complete = cacheFeed(rows.take(10), PageState(loaded = true, oldest = cursor(rows.first())))
        val restored = CachedFeed.decode(json.parseToJsonElement(complete.encode()))
        assertEquals(complete, restored)
        assertFalse(restored.page!!.hasOlder)
        assertNull(CachedFeed.decode(JsonArray(complete.rows)).page)

        val trimmed = cacheFeed(rows, PageState(loaded = true, oldest = cursor(rows.first())))
        assertEquals(50, trimmed.rows.size)
        val trimmedPage = assertNotNull(trimmed.page)
        assertEquals(cursor(rows[10]), trimmedPage.oldest)
        assertTrue(trimmedPage.hasOlder)

        val sparse = cacheFeed(listOf(rows.first()) + rows.takeLast(10),
            PageState(loaded = true, hasOlder = true, oldest = cursor(rows[50])))
        assertEquals(cursor(rows[50]), sparse.page!!.oldest)
    }

    @Test
    fun newestFirstOrdersRowsOfTheSameTimeById() {
        val a = obj("id" to "a", "created_at" to "t")
        val b = obj("id" to "b", "created_at" to "t")
        assertEquals(listOf(b, a), listOf(a, b).sortedWith(::compareNewestFirst))
    }

    @Test
    fun onDemandRetriesTheFirstPageUntilItSucceeds() = runTest {
        val platform = FakePlatform()
        var attempts = 0
        val http =
            HttpClient(
                MockEngine { request ->
                    val p = request.url.parameters
                    when {
                        p["subset__where"] != null -> {
                            attempts++
                            if (attempts == 1) respond("{}", HttpStatusCode.BadRequest)
                            else respond(snapshot(listOf(message(1))), headers = protocolHeaders())
                        }
                        p["offset"] == "now" ->
                            respond("""[{"headers":{"control":"up-to-date"}}]""", headers = protocolHeaders())
                        else -> awaitCancellation()
                    }
                }
            )
        val table =
            ElectricTable("messages", config, platform, http, backgroundScope,
                mapOf("channel_id" to "channel-a"), options, onDemand = true)
        try {
            table.rows.first { it.isNotEmpty() }
            assertEquals(2, attempts)
            assertEquals(listOf("m001"), table.rows.value.map { it.text("id") })
            assertTrue(table.pageStates.value.getValue(PageScope.Main).loaded)
        } finally {
            table.close()
            http.close()
        }
    }

    @Test
    fun firstPageUsesAnIdleTimeoutAndRetriesWithoutAnotherForegroundEvent() = runTest {
        var attempts = 0
        val http = HttpClient(MockEngine) {
            install(HttpTimeout)
            engine {
                dispatcher = StandardTestDispatcher(testScheduler)
                addHandler { request ->
                    val parameters = request.url.parameters
                    when {
                        parameters["subset__where"] != null -> {
                            val timeout = assertNotNull(request.getCapabilityOrNull(HttpTimeoutCapability))
                            assertEquals(30_000L, timeout.socketTimeoutMillis)
                            assertEquals(HttpTimeoutConfig.INFINITE_TIMEOUT_MS, timeout.requestTimeoutMillis)
                            if (++attempts == 1) {
                                delay(30_000)
                                respond("{}", HttpStatusCode.BadRequest)
                            } else {
                                respond(snapshot(listOf(message(1))), headers = protocolHeaders())
                            }
                        }
                        parameters["live"] == "true" -> awaitCancellation()
                        else -> respond("""[{"headers":{"control":"up-to-date"}}]""", headers = protocolHeaders())
                    }
                }
            }
        }
        val table = ElectricTable("messages", config, FakePlatform(), http, backgroundScope,
            mapOf("channel_id" to "stalled-first-page"), options, onDemand = true)
        try {
            runCurrent()
            assertEquals(1, attempts)
            advanceTimeBy(30_000)
            runCurrent()
            assertTrue(table.initialPageFailed.value)
            assertEquals(1, attempts)
            advanceTimeBy(1_000)
            runCurrent()
            assertEquals(2, attempts)
            assertFalse(table.initialPageFailed.value)
            assertEquals(listOf("m001"), table.rows.value.map { it.text("id") })
        } finally {
            table.close()
            http.close()
        }
    }

    @Test
    fun invalidationBeforeTheFirstPageDoesNotFetchAnExtraPage() = runTest {
        var subsetCalls = 0
        val http = HttpClient(MockEngine) {
            engine {
                dispatcher = StandardTestDispatcher(testScheduler)
                addHandler { request ->
                    val parameters = request.url.parameters
                    when {
                        parameters["handle"] == null ->
                            respond("[]", HttpStatusCode.Conflict, headersOf("electric-handle", "new"))
                        parameters["subset__where"] != null -> {
                            subsetCalls++
                            respond(snapshot((1..50).reversed().map(::message)), headers = protocolHeaders("new"))
                        }
                        parameters["live"] == "true" -> awaitCancellation()
                        else -> respond("", HttpStatusCode.NoContent, protocolHeaders("new"))
                    }
                }
            }
        }
        val table = ElectricTable("messages", config, FakePlatform(), http, backgroundScope,
            mapOf("channel_id" to "invalidated-before-first-page"), options, onDemand = true)
        try {
            runCurrent()
            assertEquals(1, subsetCalls)
            assertEquals(50, table.rows.value.size)
            assertTrue(table.pageStates.value.getValue(PageScope.Main).hasOlder)
        } finally {
            table.close()
            http.close()
        }
    }

    @Test
    fun reopeningChannelLoadsTheFirstPageWhenSyncCompletionIsOnlyInTheHeader() =
        assertReopeningChannelLoadsFirstPage(HttpStatusCode.OK)

    @Test
    fun reopeningChannelLoadsTheFirstPageWhenAnIntermediateResponseIsFollowedByNoContent() =
        assertReopeningChannelLoadsFirstPage(HttpStatusCode.NoContent)

    private fun assertReopeningChannelLoadsFirstPage(completion: HttpStatusCode) = runTest {
        var subsetCalls = 0
        val http = HttpClient(MockEngine) {
            engine {
                dispatcher = StandardTestDispatcher(testScheduler)
                addHandler { request ->
                    if (request.url.encodedPath != "/api/shapes/messages") awaitCancellation()
                    val parameters = request.url.parameters
                    when {
                        parameters["subset__where"] != null -> {
                            subsetCalls++
                            respond(snapshot(listOf(message(subsetCalls))), headers = protocolHeaders())
                        }
                        parameters["live"] == "true" -> awaitCancellation()
                        subsetCalls == 0 -> respond("""[{"headers":{"control":"up-to-date"}}]""", headers = protocolHeaders())
                        completion == HttpStatusCode.NoContent && parameters["offset"] == "now" ->
                            respond("[]", headers = protocolHeaders(offset = "2_0"))
                        completion == HttpStatusCode.NoContent ->
                            respond("", completion, protocolHeaders(offset = "3_0"))
                        else -> respond("[]", headers = Headers.build {
                            appendAll(protocolHeaders())
                            append("electric-up-to-date", "true")
                        })
                    }
                }
            }
        }
        val repo = Repository(config.copy(apiBaseUrl = "https://reopen-${completion.value}.zoo.test"), FakePlatform(), http, backgroundScope)
        val channel = "reopen"
        try {
            val first = repo.messages(channel)
            val closeFirst = repo.retainChannel(channel)
            val second = repo.messages(channel)
            val closeSecond = repo.retainChannel(channel)
            closeSecond()
            runCurrent()
            assertTrue(first === second)
            assertTrue(first.initialSyncReady.value)
            assertEquals(listOf("m001"), first.rows.value.map { it.text("id") })
            assertEquals(1, subsetCalls)
            closeFirst()

            val reopened = repo.messages(channel)
            assertTrue(reopened !== first)
            runCurrent()
            assertTrue(reopened.initialSyncReady.value)
            assertEquals(2, subsetCalls)
            assertEquals(listOf("m002"), reopened.rows.value.map { it.text("id") })
        } finally {
            repo.close()
        }
    }

    @Test
    fun firstPageIsRequestedWithoutWaitingForTheInitialUpToDateAndLiveChangesContinue() = runTest(timeout = 10.seconds) {
        val allowEdit = CompletableDeferred<Unit>()
        val requests = mutableListOf<String>()
        val http = HttpClient(MockEngine) {
            engine {
                dispatcher = StandardTestDispatcher(testScheduler)
                addHandler { request ->
                    if (request.url.encodedPath != "/api/shapes/messages") awaitCancellation()
                    val params = request.url.parameters
                    when {
                        params["subset__where"] != null -> {
                            requests += "subset:${params["offset"]}"
                            respond(snapshot(listOf(message(1))), headers = protocolHeaders())
                        }
                        // 最初の changes_only の要求には答えない（最新ページは、これを待たずに取る）。
                        params["offset"] == "now" -> {
                            requests += "initial"
                            awaitCancellation()
                        }
                        params["offset"] == "1_0" && params["live"] != "true" -> {
                            allowEdit.await()
                            requests += "follow:${params["handle"]}"
                            respond("""[
                                {"key":"m1","value":{"content":"edited"},"headers":{"operation":"update","txids":[5]}},
                                {"headers":{"control":"up-to-date"}}
                            ]""", headers = protocolHeaders(offset = "2_0", cursor = "2"))
                        }
                        else -> awaitCancellation()
                    }
                }
            }
        }
        val repo = Repository(config, FakePlatform(), http, backgroundScope)
        val table = repo.messages("channel-a")
        val closeFirst = repo.retainChannel("channel-a")
        val closeSecond = repo.retainChannel("channel-a")
        try {
            table.pageStates.first { it[PageScope.Main]?.loaded == true }
            assertEquals(listOf("m001"), table.rows.first { it.isNotEmpty() }.map { it.text("id") })
            // 片方を閉じた後に届く編集も、残った画面で受け取れる。
            closeSecond()
            allowEdit.complete(Unit)
            // スナップショットの応答の handle・offset から live が続き、取得済みの行の編集が届く。
            table.rows.first { rows -> rows.any { it.text("content") == "edited" } }
            assertTrue(table.initialSyncReady.first { it })
            assertEquals("follow:h", requests.last())
            assertEquals(1, requests.count { it.startsWith("subset") })
        } finally {
            closeFirst()
            repo.close()
        }
    }

    @Test
    fun historyRequestsBothSidesOfTheTargetConcurrently() = runTest(timeout = 10.seconds) {
        val newerRequested = CompletableDeferred<Unit>()
        val http = HttpClient(MockEngine) {
            engine {
                dispatcher = StandardTestDispatcher(testScheduler)
                addHandler { request ->
                    if (request.url.encodedPath != "/api/shapes/messages") awaitCancellation()
                    val where = request.url.parameters["subset__where"] ?: awaitCancellation()
                    when {
                        "created_at <" in where -> {
                            // 新しい側の要求が届くまで答えない（直列に取ると、ここで止まる）。
                            newerRequested.await()
                            respond(snapshot(listOf(message(499), message(498))), headers = protocolHeaders())
                        }
                        "created_at >" in where -> {
                            newerRequested.complete(Unit)
                            respond(snapshot(listOf(message(500), message(501))), headers = protocolHeaders())
                        }
                        else -> respond(snapshot(listOf(message(1))), headers = protocolHeaders())
                    }
                }
            }
        }
        val table = ElectricTable("messages", config, FakePlatform(), http, backgroundScope,
            mapOf("channel_id" to "channel-a"), options.copy(liveSse = false), onDemand = true)
        try {
            table.pageStates.first { it[PageScope.Main]?.loaded == true }
            val target = json.parseToJsonElement(message(500)).jsonObject.getValue("value").jsonObject
            val window = assertNotNull(table.openMessageHistory(target))
            assertEquals(listOf("m498", "m499", "m500", "m501"), window.rows.map { it.text("id") })
        } finally {
            table.close()
            http.close()
        }
    }

    @Test
    fun prefetchReleasesAfterSavingEvenWhenThePageDoesNotFitInMemory() = runTest(timeout = 10.seconds) {
        val platform = FakePlatform()
        val requests = mutableListOf<String>()
        val http = HttpClient(MockEngine) {
            engine {
                dispatcher = StandardTestDispatcher(testScheduler)
                addHandler { request ->
                    if (request.url.parameters["subset__where"] != null) {
                        val channel = request.url.parameters["channel_id"]!!
                        requests += channel
                        val rows = when (channel) {
                            "large" -> listOf(message(1, content = "x".repeat(2 * 1024 * 1024)))
                            "own" -> listOf(message(1, author = "alice"))
                            else -> listOf(message(1))
                        }
                        respond(snapshot(rows), headers = protocolHeaders())
                    } else awaitCancellation()
                }
            }
        }
        val clock = TestTimeSource()
        val repo = Repository(config.copy(apiBaseUrl = "https://prefetch.zoo.test"), platform, http, backgroundScope)
        repo.clock = clock
        try {
            val gate = CompletableDeferred<Unit>()
            platform.writeGate = gate
            val prefetch = launch { repo.prefetchChannel("c1") { null } }
            runCurrent()
            assertEquals(listOf("c1"), requests)
            assertTrue(prefetch.isActive)
            assertFalse(repo.canPrefetchChannel("c1", Long.MAX_VALUE))
            gate.complete(Unit)
            prefetch.join()

            val newest = assertNotNull(timestampMillis("2026-11-01T00:00:01Z"))
            assertFalse(repo.canPrefetchChannel("c1"), "既読のチャンネルは、メモリの控えがあれば取らない")
            assertTrue(repo.canPrefetchChannel("c1", newest), "控えに未読が 1 件もなければ取り直す")
            assertFalse(repo.canPrefetchChannel("c1", newest - 1), "控えに未読が入っていて新しければ取らない")
            clock += PREFETCH_STALE_AFTER
            assertTrue(repo.canPrefetchChannel("c1", newest - 1), "控えが古ければ、未読のチャンネルは取り直す")

            repo.prefetchChannel("c2", keepInMemory = false) { null }
            repo.prefetchChannel("c2", unreadSince = newest - 1, keepInMemory = false) { null }
            assertEquals(1, requests.count { it == "c2" })
            assertFalse(repo.canPrefetchChannel("c2", newest - 1))
            assertNotNull(platform.cache[shapeCacheKey(repo.config, "messages", mapOf("channel_id" to "c2"), onDemand = true)])

            val beforeLargePage = currentTime
            repo.prefetchChannel("large") { null }
            assertEquals(beforeLargePage, currentTime, "大きいページも書き込み後すぐに購読を閉じる")
            assertTrue(repo.canPrefetchChannel("large", newest), "保存済みの購読は閉じている")
            assertFalse(repo.canPrefetchChannel("large", newest - 1))

            repo.prefetchChannel("own") { null }
            assertTrue(repo.canPrefetchChannel("own", newest - 1), "自分の投稿を未読に含めない")

            platform.writeGate = CompletableDeferred()
            var activeChannel: String? = null
            val opening = launch { repo.prefetchChannel("opening") { activeChannel } }
            val hidden = launch { repo.prefetchChannel("hidden") { activeChannel } }
            runCurrent()
            val openedTable = repo.messages("opening")
            assertTrue(openedTable.pageStates.value[PageScope.Main]?.loaded == true)
            activeChannel = "opening"
            opening.cancelAndJoin()
            hidden.cancelAndJoin()
            assertSame(openedTable, repo.messages("opening"))
            assertEquals(1, requests.count { it == "opening" })
            assertTrue(repo.canPrefetchChannel("hidden"), "保存前に中止したときは先読みし直せる")
        } finally {
            repo.close()
        }
    }

    @Test
    fun notificationKeepsAlternativeAccessUntilTheLastMatchingTagExpires() {
        val rows = NotificationRows()
        fun receive(messages: String) {
            rows.apply(Json.parseToJsonElement("[$messages]").jsonArray)
        }
        // 投稿を見られる経路が二つある。最初の退出だけでは通知は残る。
        receive("""{"key":"notice","value":{"id":"one"},"headers":{"operation":"insert","tags":["public/","/member"],"active_conditions":[true,true]}}""")
        receive("""{"headers":{"event":"move-out","patterns":[{"pos":1,"value":"member"}]}}""")
        assertEquals("one", rows.currentValue["notice"]?.text("id"))
        receive("""{"key":"notice","value":{"is_read":true},"headers":{"operation":"update","removed_tags":["public/"]}}""")
        assertTrue(rows.currentValue.isEmpty())
    }

    @Test
    fun notificationMoveOutRemovesOnlyTheAffectedChannelFromTheInboxAndCache() = runTest {
        val platform = FakePlatform()
        fun notice(id: String, scope: String, quiet: Boolean) =
            """{"key":"$id","value":{"id":"$id","user_id":"alice","channel_id":"$scope","is_read":false,"in_app_only":$quiet},"headers":{"operation":"insert","tags":["1/1/1/$scope"],"active_conditions":[true,true,true,true]}}"""
        fun moveOut(scope: String) = """{"headers":{"event":"move-out","patterns":[{"pos":3,"value":"$scope"}]}}"""
        val synced = """{"headers":{"control":"up-to-date"}}"""
        val delayedRead = """{"key":"regular","value":{"is_read":true},"headers":{"operation":"update"}}"""
        val initial = listOf(
            notice("removed", "old", true), moveOut("old"),
            notice("quiet", "private", true), notice("regular", "private", false),
            notice("other", "public", false), synced,
        ).joinToString(",", "[", "]")
        val http = HttpClient(MockEngine) {
            engine {
                dispatcher = StandardTestDispatcher(testScheduler)
                addHandler { request ->
                    val query = request.url.parameters
                    when {
                        query["handle"] == null -> respond(initial, headers = protocolHeaders())
                        query["handle"] == "reset" && query["live"] != "true" ->
                            respond("", HttpStatusCode.NoContent, protocolHeaders("reset", "4_0", "4"))
                        query["live"] == "true" -> awaitCancellation()
                        query["offset"] == "1_0" -> respond(
                            """[${moveOut("private")},$synced]""",
                            headers = protocolHeaders(offset = "2_0", cursor = "2"),
                        )
                        query["offset"] == "2_0" -> respond(
                            """[$delayedRead,${notice("quiet", "private", true)},$synced]""",
                            headers = protocolHeaders(offset = "3_0", cursor = "3"),
                        )
                        query["offset"] == "3_0" ->
                            respond("[]", HttpStatusCode.Conflict, headersOf("electric-handle", "reset"))
                        else -> awaitCancellation()
                    }
                }
            }
        }
        val server = config.copy(apiBaseUrl = "https://notification-moves.zoo.test")
        val table = ElectricTable("notifications", server, platform, http, backgroundScope, streamOptions = options)
        try {
            fun verify(vararg ids: String) {
                val expected = ids.toList()
                assertEquals(expected, table.rows.value.map { it.text("id") })
                assertEquals(expected, assertNotNull(table.synchronizedRows.value).map { it.text("id") })
                val saved = Json.parseToJsonElement(platform.cache.values.single()).jsonArray
                assertEquals(expected, saved.map { it.jsonObject.text("id") })
            }
            runCurrent()
            verify("quiet", "regular", "other")
            table.refresh(reconnect = true)
            runCurrent()
            verify("other")
            table.refresh(reconnect = true)
            runCurrent()
            verify("other", "quiet")
            assertTrue(table.rows.value.last().flag("in_app_only"))
            table.refresh(reconnect = true)
            runCurrent()
            verify()
        } finally {
            table.close()
            http.close()
        }
    }

    @Test
    fun foregroundRecoveryPublishesPartialNotificationsOnceNoContentConfirmsCatchUp() = runTest {
        val platform = FakePlatform()
        val finish = CompletableDeferred<Unit>()
        val http = HttpClient(MockEngine) {
            engine {
                dispatcher = StandardTestDispatcher(testScheduler)
                addHandler { request ->
                    val query = request.url.parameters
                    when {
                        query["handle"] == null ->
                            respond("""[{"headers":{"control":"up-to-date"}}]""", headers = protocolHeaders(offset = "0_0"))
                        query["live"] == "true" -> awaitCancellation()
                        query["offset"] == "0_0" ->
                            respond("", HttpStatusCode.NoContent, protocolHeaders(offset = "1_0"))
                        query["offset"] == "1_0" -> respond(
                            """[{"key":"quiet","value":{"id":"quiet","in_app_only":true},"headers":{"operation":"insert"}},
                               {"key":"ordinary","value":{"id":"ordinary","in_app_only":false},"headers":{"operation":"insert"}}]""",
                            headers = protocolHeaders(offset = "2_0"),
                        )
                        query["offset"] == "2_0" -> {
                            finish.await()
                            respond("", HttpStatusCode.NoContent, protocolHeaders(offset = "2_0", cursor = "2"))
                        }
                        else -> awaitCancellation()
                    }
                }
            }
        }
        val server = config.copy(apiBaseUrl = "https://notification-catchup.zoo.test")
        val table = ElectricTable("notifications", server, platform, http, backgroundScope, streamOptions = options)
        try {
            runCurrent()
            assertEquals(emptyList(), table.connectionRows.value)
            table.refresh(reconnect = true)
            runCurrent()
            assertEquals(emptyList(), table.connectionRows.value)
            table.refresh(reconnect = true)
            runCurrent()
            assertNull(table.connectionRows.value)
            assertEquals(emptyList(), table.synchronizedRows.value)
            finish.complete(Unit)
            runCurrent()
            val rows = assertNotNull(table.connectionRows.value)
            assertEquals(mapOf("quiet" to true, "ordinary" to false), rows.associate { it.text("id") to it.flag("in_app_only") })
            assertEquals(rows, table.synchronizedRows.value)
            assertEquals(JsonArray(rows), Json.parseToJsonElement(platform.cache.values.single()).jsonArray)
        } finally {
            table.close()
            http.close()
        }
    }

    @Test
    fun foregroundRecoveryKeepsPartialNotificationCatchUpPrivate() = runTest {
        val finishCatchUp = CompletableDeferred<Unit>()
        var waitingForReadUpdate = false
        val http = HttpClient(MockEngine) {
            engine {
                dispatcher = StandardTestDispatcher(testScheduler)
                addHandler { request ->
                    val parameters = request.url.parameters
                    assertEquals("true", parameters["include_in_app_only"])
                    when {
                        parameters["handle"] == null ->
                            respond("""[{"headers":{"control":"up-to-date"}}]""", headers = protocolHeaders())
                        parameters["live"] == "true" -> awaitCancellation()
                        parameters["offset"] == "1_0" -> respond(
                            """[{"key":"notice","value":{"id":"notice","is_read":false,"in_app_only":true},"headers":{"operation":"insert"}}]""",
                            headers = protocolHeaders(offset = "2_0"),
                        )
                        parameters["offset"] == "2_0" -> {
                            waitingForReadUpdate = true
                            finishCatchUp.await()
                            respond(
                                """[{"key":"notice","value":{"is_read":true},"headers":{"operation":"update"}},{"headers":{"control":"up-to-date"}}]""",
                                headers = protocolHeaders(offset = "3_0", cursor = "2"),
                            )
                        }
                        else -> awaitCancellation()
                    }
                }
            }
        }
        val table = ElectricTable("notifications", config, FakePlatform(), http, backgroundScope, streamOptions = options)
        try {
            runCurrent()
            assertEquals(emptyList(), table.synchronizedRows.value)

            table.refresh(reconnect = true)
            runCurrent()
            assertTrue(waitingForReadUpdate)
            assertEquals(emptyList(), table.synchronizedRows.value)

            finishCatchUp.complete(Unit)
            runCurrent()
            val notification = assertNotNull(table.synchronizedRows.value).single()
            assertTrue(notification.flag("is_read"))
            assertTrue(notification.flag("in_app_only"))
        } finally {
            table.close()
            http.close()
        }
    }

    @Test
    fun foregroundRecoveryPublishesSharedRowsWhenElectricSuppressesACachedControlMessage() = runTest {
        var invalidate = false
        val liveUpdate = CompletableDeferred<Unit>()
        var sentUpdate = false
        val http = HttpClient(MockEngine) {
            engine {
                dispatcher = StandardTestDispatcher(testScheduler)
                addHandler { request ->
                    if (request.url.encodedPath != "/api/shapes/channels") awaitCancellation()
                    val parameters = request.url.parameters
                    val handle = parameters["handle"]
                    when {
                        parameters["live"] == "true" -> {
                            if (handle != "new" || sentUpdate) awaitCancellation()
                            liveUpdate.await()
                            sentUpdate = true
                            respond(
                                """
                                data: {"key":"live-channel","value":{"id":"live-channel"},"headers":{"operation":"insert"}}

                                data: {"headers":{"control":"up-to-date"}}

                                """.trimIndent() + "\n",
                                headers = headersOf(
                                    "content-type" to listOf("text/event-stream"),
                                    "electric-handle" to listOf("new"),
                                    "electric-offset" to listOf("3_0"),
                                    "electric-cursor" to listOf("live-cursor"),
                                ),
                            )
                        }
                        invalidate && handle == "old" -> {
                            invalidate = false
                            respond("[]", HttpStatusCode.Conflict, headersOf("electric-handle", "new"))
                        }
                        else -> {
                            val id = if (handle == "new") "new-channel" else "old-channel"
                            respond(
                                """[{"key":"$id","value":{"id":"$id"},"headers":{"operation":"insert"}},{"headers":{"control":"up-to-date"}}]""",
                                headers = protocolHeaders(handle ?: "old", cursor = "same-cursor"),
                            )
                        }
                    }
                }
            }
        }
        val repo = Repository(config.copy(apiBaseUrl = "https://resume-shared.zoo.test"), FakePlatform(), http, backgroundScope)
        val foreground = Environment(online = true, visible = true)
        val app = Session(repo, backgroundScope, foreground)
        try {
            runCurrent()
            assertEquals("old-channel", repo.channels.rows.value.single().text("id"))

            app.update(foreground.copy(visible = false))
            invalidate = true
            app.update(foreground)
            runCurrent()

            assertEquals(listOf("new-channel"), repo.channels.rows.value.map { it.text("id") })
            assertFalse(repo.channels.loading.value)

            liveUpdate.complete(Unit)
            runCurrent()
            assertEquals(setOf("new-channel", "live-channel"), repo.channels.rows.value.map { it.text("id") }.toSet())
        } finally {
            app.close()
        }
    }

    @Test
    fun aMessagePageStaysReadableButIsNotCurrentBeforeTheNewConnectionCatchesUp() = runTest {
        for (updated in listOf(false, true)) {
            val release = CompletableDeferred<Unit>()
            var reconnect = false
            var subsets = 0
            val http = HttpClient(MockEngine) {
                engine {
                    dispatcher = StandardTestDispatcher(testScheduler)
                    addHandler { request ->
                        val parameters = request.url.parameters
                        when {
                            request.url.encodedPath != "/api/shapes/messages" -> awaitCancellation()
                            parameters["subset__where"] != null -> {
                                subsets++
                                respond(snapshot(listOf(message(1))), headers = protocolHeaders())
                            }
                            parameters["live"] == "true" || parameters["live_sse"] == "true" -> awaitCancellation()
                            !reconnect -> respond("""[{"headers":{"control":"up-to-date"}}]""", headers = protocolHeaders())
                            else -> {
                                release.await()
                                if (updated) respond("""[${message(2)},{"headers":{"control":"up-to-date"}}]""",
                                    headers = protocolHeaders(offset = "2_0", cursor = "2"))
                                else respond("", HttpStatusCode.NoContent, protocolHeaders(cursor = "2"))
                            }
                        }
                    }
                }
            }
            val repo = Repository(config, FakePlatform(), http, backgroundScope)
            val table = repo.messages("test")
            try {
                runCurrent()
                val first = table.messageBatch.value
                assertTrue(first.connectionConfirmed)
                assertEquals("m001", first.rows.single().text("id"))
                reconnect = true
                table.refresh(reconnect = true)
                runCurrent()
                val previous = table.messageBatch.value
                assertFalse(previous.connectionConfirmed)
                assertSame(first.rows, previous.rows)
                release.complete(Unit)
                runCurrent()
                val latest = table.messageBatch.value
                assertTrue(latest.connectionConfirmed)
                assertTrue(latest.revision > previous.revision)
                assertEquals(if (updated) setOf("m001", "m002") else setOf("m001"), latest.rows.map { it.text("id") }.toSet())
                assertEquals(1, subsets)
            } finally {
                repo.close()
            }
        }
    }

    @Test
    fun foregroundRecoveryRefetchesWhenElectricSuppressesAReplayedControlMessage() =
        assertForegroundRecoveryAfterInvalidation("resume-replayed-cursor", HttpStatusCode.OK)

    @Test
    fun foregroundRecoveryRefetchesWhenElectricCatchesUpWithNoContent() =
        assertForegroundRecoveryAfterInvalidation("resume-no-content", HttpStatusCode.NoContent)

    private fun assertForegroundRecoveryAfterInvalidation(channelId: String, catchUpStatus: HttpStatusCode) = runTest {
        var invalidate = false
        var subsetCalls = 0
        var activeReplacementLiveCalls = 0
        var maximumReplacementLiveCalls = 0
        val http = HttpClient(MockEngine) {
            engine {
                dispatcher = StandardTestDispatcher(testScheduler)
                addHandler { request ->
                    if (request.url.encodedPath != "/api/shapes/messages") awaitCancellation()
                    val parameters = request.url.parameters
                    assertEquals(channelId, parameters["channel_id"])
                    val handle = parameters["handle"]
                    val live = parameters["live"] == "true"
                    val ready = """[{"headers":{"control":"up-to-date"}}]"""
                    when {
                        parameters["subset__where"] != null -> {
                            subsetCalls++
                            assertEquals("50", parameters["subset__limit"])
                            // 最初のページは初回の up-to-date を待たずに送るので、handle はまだない。
                            assertEquals(if (subsetCalls == 1) null else "new", handle)
                            val index = if (subsetCalls == 1) 1 else 2
                            respond(snapshot(listOf(message(index))), headers = protocolHeaders(handle ?: "old", "${index}_0"))
                        }
                        live -> {
                            if (handle != "new") awaitCancellation()
                            activeReplacementLiveCalls++
                            maximumReplacementLiveCalls = maxOf(maximumReplacementLiveCalls, activeReplacementLiveCalls)
                            try {
                                awaitCancellation()
                            } finally {
                                activeReplacementLiveCalls--
                            }
                        }
                        invalidate && handle == "old" -> {
                            invalidate = false
                            respond("[]", HttpStatusCode.Conflict, headersOf("electric-handle", "new"))
                        }
                        handle == "new" ->
                            respond(if (catchUpStatus == HttpStatusCode.NoContent) "" else ready,
                                catchUpStatus, protocolHeaders("new", "2_0", "same-cursor"))
                        else -> respond(ready, headers = protocolHeaders("old", cursor = "same-cursor"))
                    }
                }
            }
        }
        val repository = Repository(config, FakePlatform(), http, backgroundScope)
        val foreground = Environment(online = true, visible = true)
        val app = Session(repository, backgroundScope, foreground)
        val table = repository.messages(channelId)
        try {
            runCurrent()
            assertEquals(1, subsetCalls)
            assertEquals(listOf("m001"), table.rows.value.map { it.text("id") })

            app.update(foreground.copy(visible = false))
            invalidate = true
            app.update(foreground)
            runCurrent()

            assertEquals(2, subsetCalls, "A caught-up replacement Shape must reload the first page")
            assertEquals(listOf("m002"), table.rows.value.map { it.text("id") })
            assertTrue(table.pageStates.value.getValue(PageScope.Main).loaded)
            assertEquals(1, activeReplacementLiveCalls)
            assertEquals(1, maximumReplacementLiveCalls)
        } finally {
            app.close()
        }
    }

    @Test
    fun completedReplyPagesAreSavedWithoutAViewportObserver() = runTest {
        val writes = Channel<List<Row>>(Channel.UNLIMITED)
        val edit = CompletableDeferred<Unit>()
        val beforeCommit = CompletableDeferred<() -> Boolean>()
        val release = CompletableDeferred<Unit>()
        val resumeCommits = mutableMapOf<String?, () -> Boolean>()
        val platform = object : Platform by FakePlatform() {
            override suspend fun saveResumeDisplay(
                channel: String, parent: String?, raw: String, position: ConversationViewport, generation: Long,
                historyGeneration: Long, isCurrent: () -> Boolean,
            ) {
                val neighbor = if (parent == null) "m1" else "r68"
                assertTrue(decodeCachedMessagePage(raw).first.any { it.text("id") == neighbor })
                resumeCommits[parent] = isCurrent
            }

            override suspend fun saveReplyDisplay(
                channel: String, root: String, raw: String, generation: Long, deleted: Set<String>, confirmed: List<Row>, isCurrent: () -> Boolean,
            ) {
                val rows = decodeCachedMessagePage(raw).first
                if (rows.size == 101 && beforeCommit.complete(isCurrent)) release.await()
                if (isCurrent()) writes.send(rows)
            }
        }
        val root = obj("id" to "root", "channel_id" to "channel-a", "created_at" to "000")
        fun entry(row: Row): String = obj("key" to row.text("id"), "value" to row,
            "headers" to obj("operation" to "insert")).toString()
        fun reply(index: Int): String = entry(obj(
            "id" to "r$index", "channel_id" to "channel-a", "parent_id" to "root",
            "created_at" to index.toString().padStart(3, '0'),
        ))
        fun mainMessage(index: Int): String = entry(obj(
            "id" to "m$index", "channel_id" to "channel-a", "parent_id" to null,
            "created_at" to index.toString().padStart(3, '0'),
        ))
        var pages = 0
        val http = HttpClient(MockEngine { request ->
            val params = request.url.parameters
            val where = params["subset__where"]
            when {
                where?.startsWith("parent_id IS NULL") == true -> {
                    val messages = if ("created_at <" in where) (49 downTo 1).map(::mainMessage) + entry(root)
                    else (100 downTo 51).map(::mainMessage)
                    respond(snapshot(messages), headers = protocolHeaders())
                }
                where?.startsWith("parent_id =") == true -> {
                    val rows = when (++pages) {
                        1 -> (100 downTo 51).map(::reply)
                        2 -> (50 downTo 1).map(::reply)
                        3 -> emptyList()
                        else -> error("Unexpected reply page")
                    }
                    respond(snapshot(rows), headers = protocolHeaders(offset = "${pages + 1}_0"))
                }
                params["offset"] == "4_0" -> awaitCancellation()
                params["offset"] in setOf("-1", "now") ->
                    respond("""[{"headers":{"control":"up-to-date"}}]""", headers = protocolHeaders())
                else -> {
                    edit.await()
                    respond("""[{"key":"r69","value":{"id":"r69","content":"Edited"},"headers":{"operation":"update","lsn":"100","txids":[100]}},
                        {"key":"r68","headers":{"operation":"delete","lsn":"101","txids":[101]}},
                        {"key":"m1","value":{"id":"m1","content":"Edited Main"},"headers":{"operation":"update","lsn":"102","txids":[102]}}]""",
                        headers = protocolHeaders(offset = "4_0", cursor = "edited"))
                }
            }
        })
        val table = ElectricTable("messages", config, platform, http, backgroundScope,
            mapOf("channel_id" to "channel-a"), options.copy(liveSse = false), onDemand = true)
        try {
            table.pageStates.first { it[PageScope.Main]?.loaded == true }
            assertTrue(table.loadOlder(PageScope.Main))
            table.rows.first { rows -> rows.any { it.text("id") == "root" } }
            val scope = PageScope.Replies("root")
            suspend fun savedPage(size: Int) = withContext(Dispatchers.Default) {
                withTimeout(5_000) { writes.receiveAsFlow().first { it.size >= size } }
            }
            assertTrue(table.loadOlder(scope))
            assertEquals(listOf("root") + (100 downTo 51).map { "r$it" }, savedPage(51).map { it.text("id") })
            assertTrue(table.loadOlder(scope))
            val stale = withContext(Dispatchers.Default) { withTimeout(5_000) { beforeCommit.await() } }
            val pageBeforeEdit = table.pageStates.value[scope]
            checkNotNull(pageBeforeEdit)
            table.retainOlderViewport(scope, ConversationViewport("r69", 0, false), pageBeforeEdit)
            val mainPageBeforeEdit = table.pageStates.value.getValue(PageScope.Main)
            table.retainOlderViewport(PageScope.Main, ConversationViewport("root", 0, false), mainPageBeforeEdit)
            val staleResume = resumeCommits.getValue("root")
            val staleMainResume = resumeCommits.getValue(null)
            assertTrue(staleResume())
            assertTrue(staleMainResume())
            edit.complete(Unit)
            try {
                table.rows.first { rows -> rows.any { it.text("content") == "Edited" } }
                assertEquals(pageBeforeEdit, table.pageStates.value[scope])
                assertFalse(stale())
                assertFalse(staleResume())
                assertEquals(mainPageBeforeEdit, table.pageStates.value[PageScope.Main])
                assertFalse(staleMainResume())
            } finally {
                release.complete(Unit)
            }
            val edited = withContext(Dispatchers.Default) {
                withTimeout(5_000) { writes.receiveAsFlow().first { rows -> rows.any { it.text("content") == "Edited" } } }
            }
            assertEquals(listOf("root") + (100 downTo 1).filter { it != 68 }.map { "r$it" }, edited.map { it.text("id") })
            assertEquals("Edited", edited.single { it.text("id") == "r69" }.text("content"))
            assertTrue(table.loadOlder(scope))
            assertEquals(100, savedPage(100).size)
        } finally {
            table.close()
            http.close()
        }
    }

    @Test
    fun anEmptyFirstReplyPageAcceptsSubsequentLiveRepliesButNotAnUnrelatedSubset() = runTest {
        val insert = CompletableDeferred<Unit>()
        var replyRequests = 0
        val emptySaved = CompletableDeferred<String?>()
        val writes = Channel<String>(Channel.UNLIMITED)
        val platform = object : Platform by FakePlatform() {
            override suspend fun confirmEmptyReplies(
                channel: String, root: String, raw: String?, generation: Long, isCurrent: () -> Boolean,
            ) {
                if (isCurrent()) emptySaved.complete(raw)
            }

            override suspend fun saveReplyDisplay(
                channel: String, root: String, raw: String, generation: Long, deleted: Set<String>, confirmed: List<Row>, isCurrent: () -> Boolean,
            ) {
                if (isCurrent()) writes.send(raw)
            }
        }
        val root = """{"key":"root","value":{"id":"root","channel_id":"channel-a","created_at":"000"},"headers":{"operation":"insert"}}"""
        val isolated = """{"key":"other","value":{"id":"other","channel_id":"channel-a","parent_id":"root","created_at":"001"},"headers":{"operation":"insert"}}"""
        val replayed = """{"key":"replayed","value":{"id":"replayed","channel_id":"channel-a","parent_id":"root","created_at":"001"},"headers":{"operation":"insert","lsn":"99","txids":[45]}}"""
        val empty = snapshot(emptyList()).replace("\"xmin\":\"1\"", "\"xmin\":\"50\"")
            .replace("\"xmax\":\"1\"", "\"xmax\":\"90\"")
        val live = """{"key":"live","value":{"id":"live","channel_id":"channel-a","parent_id":"root","created_at":"002"},"headers":{"operation":"insert","lsn":"100","txids":[100]}}"""
        val http = HttpClient(MockEngine { request ->
            val params = request.url.parameters
            val where = params["subset__where"]
            when {
                where?.startsWith("parent_id IS NULL") == true -> respond(snapshot(listOf(root)), headers = protocolHeaders())
                where?.startsWith("parent_id =") == true -> if (++replyRequests == 1) {
                    respond("{}", HttpStatusCode.BadRequest, protocolHeaders(offset = "1_0"))
                } else respond(empty, headers = protocolHeaders(offset = "2_0"))
                where != null -> respond(snapshot(listOf(isolated)), headers = protocolHeaders(offset = "3_0"))
                params["offset"] in setOf("-1", "now") ->
                    respond("""[{"headers":{"control":"up-to-date"}}]""", headers = protocolHeaders())
                params["offset"] == "4_0" -> awaitCancellation()
                else -> {
                    insert.await()
                    respond("[$replayed,$live]", headers = protocolHeaders(offset = "4_0", cursor = "live"))
                }
            }
        })
        val table = ElectricTable("messages", config, platform, http, backgroundScope,
            mapOf("channel_id" to "channel-a"), options.copy(liveSse = false), onDemand = true)
        try {
            table.rows.first { rows -> rows.any { it.text("id") == "root" } }
            assertFalse(table.loadOlder(PageScope.Replies("root")))
            assertFalse(emptySaved.isCompleted)
            assertTrue(table.loadOlder(PageScope.Replies("root")))
            assertEquals(listOf("root"), decodeCachedMessagePage(assertNotNull(emptySaved.await())).first.map { it.text("id") })
            assertTrue(table.loadAround("other"))
            insert.complete(Unit)
            val saved = withContext(Dispatchers.Default) {
                withTimeout(5_000) {
                    writes.receiveAsFlow().first { raw -> decodeCachedMessagePage(raw).first.any { it.text("id") == "live" } }
                        .let { decodeCachedMessagePage(it).first }
                }
            }
            assertEquals(listOf("root", "live"), saved.map { it.text("id") })
        } finally {
            table.close()
            http.close()
        }
    }

    @Test
    fun replyLookupCanPublishATombstoneBeforeTheRefetchedRepliesPage() = runTest {
        val invalidate = CompletableDeferred<Unit>()
        val mainRequested = CompletableDeferred<Unit>()
        val replacementMain = CompletableDeferred<Unit>()
        val deleted = CompletableDeferred<Unit>()
        val reply = message(2).replace("\"parent_id\":null", "\"parent_id\":\"m001\"")
        val tombstone = reply.replace("\"parent_id\":", "\"deleted_at\":\"2026-11-01T00:00:03Z\",\"parent_id\":")
        val ready = """{"headers":{"control":"up-to-date"}}"""
        var handle = "old"
        var offset = 1
        val http = HttpClient(MockEngine) {
            engine {
                dispatcher = StandardTestDispatcher(testScheduler)
                addHandler { request ->
                    val params = request.url.parameters
                    val headers = protocolHeaders(handle, "${++offset}_0", "c$offset")
                    when {
                        params["subset__where"]?.startsWith("parent_id IS NULL") == true -> {
                            if (handle == "new") {
                                mainRequested.complete(Unit)
                                replacementMain.await()
                            }
                            respond(snapshot(listOf(message(1))), headers = headers)
                        }
                        params["subset__where"]?.startsWith("id =") == true -> {
                            deleted.await()
                            respond(snapshot(listOf(tombstone)), headers = headers)
                        }
                        params["subset__where"]?.startsWith("parent_id =") == true -> {
                            if (handle == "new") awaitCancellation()
                            respond(snapshot(listOf(reply)), headers = headers)
                        }
                        params["live"] == "true" || params["live_sse"] == "true" -> {
                            if (handle == "new") awaitCancellation()
                            invalidate.await()
                            handle = "new"
                            respond("[]", HttpStatusCode.Conflict, headersOf("electric-handle", "new"))
                        }
                        else -> respond("[$ready]", headers = headers)
                    }
                }
            }
        }
        val savedReplies = CompletableDeferred<String>()
        val platform = object : Platform by FakePlatform() {
            override suspend fun saveReplyDisplay(
                channel: String, root: String, raw: String, generation: Long, deleted: Set<String>, confirmed: List<Row>, isCurrent: () -> Boolean,
            ) {
                if (isCurrent()) savedReplies.complete(raw)
            }
        }
        val table = ElectricTable("messages", config, platform, http, backgroundScope,
            mapOf("channel_id" to "channel-a"), options, onDemand = true)
        try {
            runCurrent()
            val replies = PageScope.Replies("m001")
            assertTrue(table.loadOlder(replies))
            assertTrue(table.rows.value.any { it.text("id") == "m002" })
            val raw = withContext(Dispatchers.Default) { withTimeout(5_000) { savedReplies.await() } }
            val (stored, _) = decodeCachedMessagePage(raw)
            assertEquals(listOf("m001", "m002"), stored.map { it.text("id") })
            invalidate.complete(Unit)
            withTimeout(1_000) { mainRequested.await() }
            assertFalse(table.pageStates.value[replies]?.loaded == true)
            // Queue the lookup behind Main and ahead of the refetch's Replies request.
            val lookup = async { table.lookupMessage("m002") }
            runCurrent()
            replacementMain.complete(Unit)
            runCurrent()
            assertTrue(table.pageStates.value[PageScope.Main]?.loaded == true)
            deleted.complete(Unit)
            assertTrue(withTimeout(1_000) { lookup.await() }.getOrThrow())
            runCurrent()
            assertTrue(table.rows.value.any { it.text("id") == "m002" && it.present("deleted_at") })
            assertFalse(table.pageStates.value[replies]?.loaded == true)
        } finally {
            table.close()
            http.close()
        }
    }

    @Test
    fun onDemandConsecutiveMustRefetchCancelsTheOldRefetchAndPagingResumes() = runTest {
        val platform = FakePlatform()
        val replacementPage = (10 until 10 + MESSAGE_PAGE_SIZE).reversed().map { message(it) }
        var subsetCalls = 0
        var olderCursor: String? = null
        var offsetCounter = 1
        val requestLog = mutableListOf<String>()
        // 409 のたびに、サーバーは新しい handle を返す。古い handle のままだと、取り直しが「期限切れの handle」として扱われる。
        var handle = "h0"
        var handleCounter = 0
        // live の要求が来たら、この数だけ 409（must-refetch）で返す。待っている間に取り消された要求は数えない。
        val invalidations = kotlinx.coroutines.flow.MutableStateFlow(0)
        val http = HttpClient(MockEngine) {
            engine {
                dispatcher = StandardTestDispatcher(testScheduler)
                addHandler { request ->
                    val p = request.url.parameters
                    requestLog += listOf("offset", "handle", "live", "live_sse", "cursor", "subset__where", "log")
                        .mapNotNull { k -> p[k]?.let { "$k=${it.take(24)}" } }.joinToString(",")
                    when {
                        p["subset__where"] != null -> {
                            subsetCalls++
                            when (subsetCalls) {
                                1 -> respond(snapshot(listOf(message(1))), headers = protocolHeaders(handle))
                                // 1 回目の取り直し: 失敗させて、ジョブを再試行の待機に入れる。
                                2 -> respond("{}", HttpStatusCode.BadRequest)
                                3 -> if (p["handle"] == "h2") respond(snapshot(replacementPage), headers = protocolHeaders(handle))
                                    else respond("{}", HttpStatusCode.BadRequest)
                                else -> {
                                    olderCursor = p["subset__params"]?.let { json.parseToJsonElement(it).jsonObject.text("2") }
                                    respond(snapshot(listOf(message(9))), headers = protocolHeaders(handle))
                                }
                            }
                        }
                        p["live"] == "true" || p["live_sse"] == "true" -> {
                            invalidations.first { it > 0 }
                            invalidations.value = invalidations.value - 1
                            handle = "h${++handleCounter}"
                            respond("[]", HttpStatusCode.Conflict, headersOf("electric-handle" to listOf(handle)))
                        }
                        // 購読（最初の offset=now、snapshot の後の追いつき、must-refetch の後の取り直し）。
                        // 追いつきの要求も、live に進めるよう up-to-date で返す。offset は毎回進める。
                        else ->
                            respond(
                                """[{"headers":{"control":"up-to-date"}}]""",
                                // cursor も毎回変える。同じ cursor を返すと、ライブラリは「再生」と見なして up-to-date を捨てる。
                                headers = protocolHeaders(handle, "${++offsetCounter}_0", "c$offsetCounter"),
                            )
                    }
                }
            }
        }
        val table =
            ElectricTable("messages", config, platform, http, backgroundScope,
                mapOf("channel_id" to "channel-a"), options, onDemand = true)
        try {
            runCurrent()
            assertEquals(listOf("m001"), table.rows.value.map { it.text("id") })
            val initialGeneration = table.pageGeneration.value
            // must-refetch その 1: 取り直しの最初の取得が失敗して、再試行を待つ。
            invalidations.value = 1
            runCurrent()
            assertEquals(2, subsetCalls, requestLog.toString())
            val firstRefetchGeneration = table.pageGeneration.value
            assertTrue(firstRefetchGeneration > initialGeneration)
            // must-refetch その 2: 再試行を待つ古いジョブは取り消され、新しい取り直しが範囲を取り直す。
            invalidations.value = 1
            runCurrent()
            assertEquals(MESSAGE_PAGE_SIZE, table.rows.value.size, requestLog.toString())
            assertTrue(table.pageGeneration.value > firstRefetchGeneration)
            val page = table.pageStates.value.getValue(PageScope.Main)
            assertTrue(page.loaded && page.hasOlder)
            assertEquals("m010", page.oldest?.second)
            // 古い再試行が残っていれば、ここで次のページを取得してしまう。
            advanceTimeBy(1_000)
            runCurrent()
            assertEquals(3, subsetCalls, requestLog.toString())
            assertTrue(withTimeout(1_000) { table.loadOlder(PageScope.Main) })
            assertEquals(4, subsetCalls, requestLog.toString())
            assertEquals("m010", olderCursor)
            assertTrue(table.rows.value.any { it.text("id") == "m009" })
            assertFalse(table.pageStates.value.getValue(PageScope.Main).hasOlder)
        } finally {
            table.close()
            http.close()
        }
    }
}
