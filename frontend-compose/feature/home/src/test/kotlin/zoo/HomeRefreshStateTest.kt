package zoo

import io.ktor.client.HttpClient
import io.ktor.client.engine.mock.*
import io.ktor.http.HttpStatusCode
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.delay
import kotlinx.coroutines.withTimeout
import kotlinx.coroutines.test.*
import kotlin.test.*
import androidx.compose.runtime.snapshotFlow
import androidx.compose.runtime.snapshots.Snapshot
import kotlinx.coroutines.launch
import kotlinx.coroutines.flow.collect
import kotlinx.serialization.json.JsonArray

@OptIn(kotlinx.coroutines.ExperimentalCoroutinesApi::class)
class HomeRefreshStateTest {
    @Test
    fun anAuthoritativelyEmptyTimelineDoesNotRestoreItsOldPosts() = runTest {
        var homeResponse = """[{"id":"removed"}]"""
        val http = HttpClient(MockEngine) {
            engine {
                dispatcher = StandardTestDispatcher(testScheduler)
                addHandler { request ->
                    respond(if (request.url.parameters["timeline"] == "home") homeResponse else "[]")
                }
            }
        }
        val app = Session(Repository(Config("https://zoo.test", "/shapes", "alice", false),
            TestPlatform(), http, backgroundScope, synchronize = false), backgroundScope, Environment())
        val feed = HomeTimeline(app, backgroundScope)
        try {
            feed.refresh()
            runCurrent()
            feed.select("local")
            runCurrent()

            homeResponse = "[]"
            feed.select("home")
            assertEquals("removed", feed.posts.single().text("id"))
            runCurrent()
            assertTrue(feed.posts.isEmpty())

            feed.select("local")
            runCurrent()
            feed.select("home")
            assertTrue(feed.posts.isEmpty())
        } finally { feed.close(); app.close(); http.close() }
    }

    @Test fun confirmedEmptyClearsOtherWindowsAndTheirNavigationSnapshots() = runTest {
        val head = listOf(obj("id" to "obsolete"))
        val http = HttpClient(MockEngine) {
            engine {
                dispatcher = StandardTestDispatcher(testScheduler)
                addHandler { respond("[]") }
            }
        }
        val app = Session(Repository(Config("https://zoo.test", "/shapes", "alice", false),
            TestPlatform(), http, backgroundScope, synchronize = false), backgroundScope, Environment())
        fun restored() = HomeTimeline(app, backgroundScope, startupHome = SavedHome("home", head))
        val first = restored()
        val second = restored()
        val local = HomeTimeline(app, backgroundScope, startupHome = SavedHome("local", head))
        try {
            second.setActive(false)
            first.refresh(retain = true)
            first.awaitUpdate()
            assertTrue(first.posts.isEmpty())
            assertTrue(second.posts.isEmpty())
            assertEquals(head, local.posts)
            second.close()
            val late = restored()
            try {
                assertNull(late.restore())
                assertTrue(late.posts.isEmpty())
            } finally { late.close() }
        } finally { first.close(); second.close(); local.close(); app.close(); http.close() }
    }

    @Test fun anEditedHeadReachesOpenAndReopenedWindowsBeforeTheDiskWrite() = runTest {
        val old = obj("id" to "post", "content" to "old")
        val edited = obj("id" to "post", "content" to "edited")
        var row = old
        var calls = 0
        val http = HttpClient(MockEngine) {
            engine {
                dispatcher = StandardTestDispatcher(testScheduler)
                addHandler {
                    calls++
                    respond(JsonArray(listOf(row)).toString())
                }
            }
        }
        val writing = CompletableDeferred<Unit>()
        val release = CompletableDeferred<Unit>()
        val platform = object : Platform by TestPlatform() {
            override val dataDispatcher = StandardTestDispatcher(testScheduler)
            override suspend fun writeActivityPubDisplay(
                key: String, value: String, generation: Long, unavailable: Set<String>,
            ): Boolean {
                writing.complete(Unit)
                release.await()
                return true
            }
        }
        val app = Session(Repository(Config("https://zoo.test", "/shapes", "alice", false),
            platform, http, backgroundScope, synchronize = false), backgroundScope, Environment())
        val first = HomeTimeline(app, backgroundScope, deferNewNotes = true)
        val second = HomeTimeline(app, backgroundScope, deferNewNotes = true)
        try {
            first.refresh()
            first.awaitUpdate()
            writing.await()
            assertEquals(listOf(old), second.posts)
            row = edited
            first.refresh(retain = true)
            first.awaitUpdate()
            runCurrent()
            assertEquals(listOf(edited), second.posts)
            val third = HomeTimeline(app, backgroundScope, startupHome = SavedHome("home", listOf(old)))
            try {
                assertEquals(listOf(edited), third.posts)
                second.close(1, 8)
                val last = HomeTimeline(app, backgroundScope)
                try {
                    assertEquals(listOf(edited), last.posts)
                    assertEquals(2, calls)
                } finally { last.close() }
            } finally { third.close() }
        } finally { release.complete(Unit); first.close(); second.close(); app.close(); http.close() }
    }

    @Test fun returningToAMemorySnapshotAppliesTheNewHeadWithoutAnExtraAction() = runTest {
        val old = obj("id" to "old")
        val latest = obj("id" to "latest")
        var response = listOf(old)
        val http = HttpClient(MockEngine) {
            engine {
                dispatcher = StandardTestDispatcher(testScheduler)
                addHandler { request ->
                    respond(if (request.url.parameters["timeline"] == "home") JsonArray(response).toString() else "[]")
                }
            }
        }
        val app = Session(Repository(Config("https://zoo.test", "/shapes", "alice", false),
            TestPlatform(), http, backgroundScope, synchronize = false), backgroundScope, Environment())
        val feed = HomeTimeline(app, backgroundScope, deferNewNotes = true)
        try {
            feed.refresh()
            feed.awaitUpdate()
            feed.select("local")
            feed.awaitUpdate()
            response = listOf(latest, old)
            feed.select("home")
            assertEquals(listOf(old), feed.posts)
            feed.awaitUpdate()
            assertEquals(response, feed.posts)
            assertEquals(0, feed.newNoteCount)
        } finally { feed.close(); app.close(); http.close() }
    }

    @Test
    fun nearEndPagingResumesAfterAnIdenticalRetainedRefresh() = runTest {
        val gate = CompletableDeferred<Unit>()
        var requests = 0
        val head = JsonArray((50 downTo 1).map { obj("id" to "$it", "sort_key" to "$it") }).toString()
        val http = HttpClient(MockEngine) {
            engine {
                dispatcher = StandardTestDispatcher(testScheduler)
                addHandler { request ->
                    requests++
                    if (request.url.parameters["before"] != null) respond("[{\"id\":\"older\",\"sort_key\":\"0\"}]")
                    else {
                        if (requests > 1) gate.await()
                        respond(head)
                    }
                }
            }
        }
        val app = Session(Repository(Config("https://zoo.test", "/shapes", "alice", false),
            TestPlatform(), http, backgroundScope, synchronize = false), backgroundScope, Environment())
        val feed = HomeTimeline(app, backgroundScope)
        try {
            feed.refresh()
            runCurrent()
            feed.refresh(retain = true)
            runCurrent()
            assertTrue(feed.updating)
            assertFalse(feed.refreshing)
            val paging = backgroundScope.launch {
                snapshotFlow { feed.canLoadOlder }.collect { ready -> if (ready) feed.older() }
            }
            runCurrent()
            assertEquals(2, requests)
            gate.complete(Unit)
            runCurrent()
            Snapshot.sendApplyNotifications()
            runCurrent()
            assertFalse(feed.updating)
            assertEquals(3, requests)
            assertEquals("older", feed.posts.last().text("id"))
            paging.cancel()
        } finally { feed.close(); app.close(); http.close() }
    }

    @Test
    fun audienceChangeClearsCachedPostsBeforeTheServerResponds() = runTest {
        val revalidated = CompletableDeferred<Unit>()
        var requests = 0
        val post = obj("id" to "followers-only", "sort_key" to "1")
        val http = HttpClient(MockEngine) {
            engine {
                dispatcher = StandardTestDispatcher(testScheduler)
                addHandler {
                    if (requests++ == 0) respond(JsonArray(listOf(post)).toString())
                    else {
                        revalidated.await()
                        respond("[]")
                    }
                }
            }
        }
        val app = Session(Repository(Config("https://zoo.test", "/shapes", "alice", false),
            TestPlatform(), http, backgroundScope, synchronize = false), backgroundScope, Environment())
        val feed = HomeTimeline(app, backgroundScope)
        try {
            feed.refresh()
            runCurrent()
            assertEquals(listOf(post), feed.posts)
            app.homeTimelines.preparePost(post)

            feed.reloadAfterAudienceChange()
            assertTrue(feed.posts.isEmpty())
            assertNull(app.homeTimelines.takePost("followers-only"))
            runCurrent()
            assertEquals(2, requests)
            assertTrue(feed.posts.isEmpty())

            revalidated.complete(Unit)
            runCurrent()
            assertTrue(feed.posts.isEmpty())
        } finally { feed.close(); app.close(); http.close() }
    }

    @Test
    fun removingAPostRejectsAnOlderTimelineResponse() = runTest {
        val lateResponse = CompletableDeferred<Unit>()
        var requests = 0
        val post = obj("id" to "deleted", "sort_key" to "1")
        val http = HttpClient(MockEngine) {
            engine {
                dispatcher = StandardTestDispatcher(testScheduler)
                addHandler {
                    if (requests++ > 0) lateResponse.await()
                    respond(JsonArray(listOf(post)).toString())
                }
            }
        }
        val app = Session(Repository(Config("https://zoo.test", "/shapes", "alice", false),
            TestPlatform(), http, backgroundScope, synchronize = false), backgroundScope, Environment())
        val feed = HomeTimeline(app, backgroundScope)
        try {
            feed.refresh()
            runCurrent()
            assertEquals(listOf(post), feed.posts)
            feed.refresh(retain = true)
            runCurrent()
            assertEquals(2, requests)

            feed.remove("deleted")
            lateResponse.complete(Unit)
            runCurrent()

            assertTrue(feed.posts.isEmpty())
            assertFalse(feed.updating)
        } finally { feed.close(); app.close(); http.close() }
    }

    @Test fun profilePostsPersistAndRestoreWithTheMemoryCacheOff() = runTest {
        val post = obj("id" to "saved", "content" to "Saved profile post")
        val disk = mutableMapOf<String, String>()
        val platform = object : Platform by TestPlatform() {
            override suspend fun readCache(key: String) = disk[key]
            override suspend fun writeActivityPubDisplay(key: String, value: String, generation: Long,
                unavailable: Set<String>): Boolean {
                disk[key] = value
                return true
            }
        }
        HttpClient(MockEngine(MockEngineConfig().apply {
            dispatcher = StandardTestDispatcher(testScheduler)
            addHandler { respond(JsonArray(listOf(post)).toString()) }
        })).use { http ->
            val config = Config("https://zoo.test", "/shapes", "alice", false)
            fun session() = Session(Repository(config, platform, http, backgroundScope, synchronize = false),
                backgroundScope, Environment()).also { it.setNavigationCacheLimit(0) }
            val app = session()
            val feed = HomeTimeline(app, backgroundScope, actorId = "author")
            try {
                feed.refresh()
                runCurrent()
                feed.awaitUpdate()
                assertEquals(listOf(post), feed.posts)
            } finally {
                feed.close()
                app.close()
            }
            val reopened = session()
            val offline = HomeTimeline(reopened, backgroundScope, actorId = "author")
            try {
                offline.restoreProfileDisplay()
                assertEquals(listOf(post), offline.posts)
            } finally {
                offline.close()
                reopened.close()
            }
        }
    }

    @Test fun aFailedOrMismatchedProfileResponseLeavesTheWholeOfflinePageIntact() = runTest {
        val original = obj("id" to "author", "display_name" to "保存した名前")
        var disk = obj("actor" to "author", "account" to original, "posts" to JsonArray(listOf(obj("id" to "saved"))))
        val platform = object : Platform by TestPlatform() {
            override suspend fun readCache(key: String) =
                if (key == ActivityPubDisplay.profilePosts("author")) disk.toString() else null
            override suspend fun writeActivityPubDisplay(
                key: String, value: String, generation: Long, unavailable: Set<String>,
            ): Boolean {
                disk = json.parseToJsonElement(value).objectOrEmpty()
                return true
            }
        }
        var actor = "author"
        var fail = true
        val http = HttpClient(MockEngine { request ->
            if (request.url.encodedPath == "/api/activitypub/accounts") {
                respond(obj("id" to actor, "display_name" to "今回の名前").toString())
            } else if (fail) respond("", HttpStatusCode.ServiceUnavailable)
            else respond("[]")
        })
        val session = Session(Repository(Config("https://zoo.test", "/shapes", "alice", false),
            platform, http, backgroundScope, synchronize = false), backgroundScope, Environment())
        session.setNavigationCacheLimit(0)
        val feed = HomeTimeline(session, backgroundScope, actorId = "author")
        val other = HomeTimeline(session, backgroundScope, actorId = "author")
        val frames = mutableListOf<Pair<Row, List<String>>>()
        suspend fun visit() = feed.readProfile(true, { true }, { fail("Unexpected denial") }) { account, _ ->
            frames += account to feed.posts.map { it.text("id") }
        }
        try {
            other.readProfile(false, { true }, { fail("Unexpected denial") }) { _, _ -> }
            visit()
            assertTrue(feed.error)
            fail = false
            actor = "other"
            visit()
            assertTrue(feed.error)
            assertEquals(listOf(original to listOf("saved")), frames)
            assertEquals(original, disk.nested("account"))
            assertEquals(original, other.cachedAccount)
            assertEquals("saved", other.posts.single().text("id"))
            actor = "author"
            visit()
            assertFalse(feed.error)
            assertEquals("今回の名前", disk.nested("account").text("display_name"))
            assertTrue(disk.getValue("posts").confirmedRows().isEmpty())
            assertEquals(disk.nested("account") to emptyList<String>(), frames.last())
            assertEquals(disk.nested("account"), other.cachedAccount)
            assertTrue(other.posts.isEmpty())
        } finally { other.close(); feed.close(); session.close(); http.close() }
    }

    @Test
    fun aNewSessionCanReadItsPublicHeadBeforeTheFirstNetworkResponse() = runTest {
        val disk = mutableMapOf<String, String>()
        val platform = object : Platform by TestPlatform() {
            override suspend fun readCache(key: String) = disk[key]
            override suspend fun writeCache(key: String, value: String) { disk[key] = value }
            override suspend fun removeCache(key: String) { disk.remove(key) }
        }
        val cache = HomeTimelineDiskCache(platform)
        val public = obj("id" to "open", "visibility" to "public", "content" to "受付を開始")
        val privatePost = obj("id" to "private", "visibility" to "followers", "content" to "非公開")
        cache.replace("home", listOf(privatePost, public))
        val response = CompletableDeferred<Unit>()
        val http = HttpClient(MockEngine) {
            engine {
                dispatcher = StandardTestDispatcher(testScheduler)
                addHandler { response.await(); respond("[]") }
            }
        }
        val app = Session(Repository(Config("https://zoo.test", "/shapes", "alice", false),
            platform, http, backgroundScope, synchronize = false), backgroundScope, Environment())
        val startup = readSavedHome("home", disk[homeTimelineCacheKey("home")])
        val feed = HomeTimeline(app, backgroundScope, startupHome = startup)
        try {
            assertTrue(cache.read("local").isEmpty())
            assertEquals(listOf(privatePost, public), feed.posts)
            assertTrue(feed.showingSavedHead)
            feed.restoreSelection()
            assertEquals(listOf(privatePost, public), feed.posts)
            feed.refresh(retain = true)
            runCurrent()
            assertEquals(listOf(privatePost, public), feed.posts)
            assertTrue(feed.showingSavedHead)
            response.complete(Unit)
            runCurrent()
            assertTrue(feed.posts.isEmpty())
            assertFalse(feed.showingSavedHead)
            assertTrue(app.homeTimelineDiskCache.read("home").isEmpty())
        } finally { feed.close(); http.close() }
    }

    @Test
    fun anInitialRefreshAppliesTheNewHeadWithoutWaitingForTheNewNotesAction() = runTest {
        val disk = mutableMapOf<String, String>()
        val platform = object : Platform by TestPlatform() {
            override suspend fun readCache(key: String) = disk[key]
            override suspend fun writeCache(key: String, value: String) { disk[key] = value }
        }
        val saved = obj("id" to "saved", "content" to "before")
        val edited = obj("id" to "saved", "content" to "updated")
        val fresh = obj("id" to "fresh", "content" to "new note")
        val http = HttpClient(MockEngine {
            respond(JsonArray(listOf(fresh, edited)).toString())
        })
        val app = Session(Repository(Config("https://zoo.test", "/shapes", "alice", false),
            platform, http, backgroundScope, synchronize = false), backgroundScope, Environment())
        val feed = HomeTimeline(app, backgroundScope, startupHome = SavedHome("home", listOf(saved)),
            deferNewNotes = true)
        try {
            feed.refresh(retain = true)
            feed.awaitUpdate()
            assertEquals(listOf(fresh, edited), feed.posts)
            assertEquals(0, feed.newNoteCount)
            assertEquals(listOf(fresh, edited), app.homeTimelineDiskCache.read("home"))
            app.update(app.env.copy(online = false))
            feed.select("local")
            feed.select("home")
            assertEquals(listOf(fresh, edited), feed.posts)
            assertEquals(0, feed.newNoteCount)
        } finally { feed.close(); app.close(); http.close() }
    }

    @Test fun switchingTimelinesStartsTheReadEvenWhenTheDiskHasNotReturned() = runTest {
        val disk = CompletableDeferred<Unit>()
        val started = CompletableDeferred<Unit>()
        val platform = object : Platform by TestPlatform() {
            override suspend fun readCache(key: String): String? {
                if (key != homeTimelineCacheKey("local")) return null
                disk.await()
                return """{"timeline":"local","posts":[{"id":"saved"}]}"""
            }
        }
        val http = HttpClient(MockEngine(MockEngineConfig().apply {
            dispatcher = StandardTestDispatcher(testScheduler)
            addHandler {
                started.complete(Unit)
                respond("""[{"id":"current"}]""")
            }
        }))
        val session = Session(Repository(Config("https://zoo.test", "/shapes", "alice", false),
            platform, http, backgroundScope, synchronize = false), backgroundScope, Environment())
        val feed = HomeTimeline(session, backgroundScope, startupHome = SavedHome("home", listOf(obj("id" to "other"))))
        try {
            feed.select("local")
            runCurrent()
            assertTrue(started.isCompleted)
            assertEquals(listOf("current"), feed.posts.map { it.text("id") })
            disk.complete(Unit)
            runCurrent()
            assertEquals(listOf("current"), feed.posts.map { it.text("id") })
        } finally { disk.complete(Unit); feed.close(); session.close(); http.close() }
    }

    @Test
    fun theReposterDeterminesWhetherANewEntryIsOwn() = runTest {
        val saved = obj("id" to "saved", "user_id" to "alice")
        val repost = obj("post" to obj("id" to "saved", "user_id" to "alice", "reposter_actor" to "local:bob"),
            "display" to obj("entry_id" to "repost:another"))
        val mine = obj("post" to obj("id" to "other", "user_id" to "bob",
            "reposter_actor" to "https://public.example/api/activitypub/users/alice"),
            "display" to obj("entry_id" to "repost:mine"))
        var head = listOf(saved)
        val statusResponse = CompletableDeferred<Unit>()
        val http = HttpClient(MockEngine) {
            engine {
                dispatcher = StandardTestDispatcher(testScheduler)
                addHandler { request ->
                    when (request.url.encodedPath) {
                        "/api/activitypub/status" -> {
                            statusResponse.await()
                            respond("""{"enabled":true,"actor":"https://public.example/api/activitypub/users/alice"}""")
                        }
                        "/api/home" -> respond(JsonArray(head).toString())
                        else -> respond("{}", HttpStatusCode.NotFound)
                    }
                }
            }
        }
        val app = Session(Repository(Config("https://zoo.test", "/shapes", "alice", false),
            TestPlatform(), http, backgroundScope, synchronize = false), backgroundScope, Environment())
        val feed = HomeTimeline(app, backgroundScope, deferNewNotes = true)
        try {
            feed.refresh()
            feed.awaitUpdate()
            head = listOf(repost, saved)
            feed.refresh(retain = true)
            feed.awaitUpdate()
            assertEquals(listOf(saved), feed.posts)
            assertEquals(1, feed.newNoteCount)

            head = listOf(mine, repost, saved)
            app.start()
            runCurrent()
            feed.refresh(retain = true)
            feed.awaitUpdate()
            assertEquals(listOf(saved), feed.posts)
            assertEquals(2, feed.newNoteCount)

            statusResponse.complete(Unit)
            runCurrent()
            Snapshot.sendApplyNotifications()
            runCurrent()
            assertEquals(head, feed.posts)
            assertEquals(0, feed.newNoteCount)
        } finally { feed.close(); app.close(); http.close() }
    }

    @Test
    fun pendingNotesDoNotKeepRemovedOrPreviouslyAuthorizedPostsVisible() = runTest {
        val cached = (50 downTo 1).map { obj("id" to it.toString()) }
        val removed = cached[1]
        val newer = obj("id" to "51")
        var head = cached
        var failRefresh = false
        val http = HttpClient(MockEngine {
            if (failRefresh) respond("", HttpStatusCode.InternalServerError)
            else respond(JsonArray(head).toString())
        })
        val app = Session(Repository(Config("https://zoo.test", "/shapes", "alice", false),
            TestPlatform(), http, backgroundScope, synchronize = false), backgroundScope, Environment())
        val feed = HomeTimeline(app, backgroundScope, deferNewNotes = true)
        try {
            feed.refresh()
            feed.awaitUpdate()
            head = listOf(newer) + cached.filterNot { it == removed }
            feed.refresh(retain = true)
            feed.awaitUpdate()
            assertEquals(cached.filterNot { it == removed }, feed.posts)
            assertEquals(1, feed.newNoteCount)

            failRefresh = true
            feed.reloadAfterAudienceChange()
            feed.awaitUpdate()
            feed.showNewNotes()
            assertTrue(feed.posts.isEmpty())
            assertEquals(0, feed.newNoteCount)
        } finally { feed.close(); app.close(); http.close() }
    }

    @Test
    fun scrollingToNewNotesConnectsMissingPagesBeforeReplacingTheVisibleWindow() = runTest {
        fun rows(start: Int, end: Int) = (start downTo end).map { obj("id" to it.toString()) }
        val visible = rows(100, 51)
        val head = rows(200, 154)
        val deleted = listOf("gone3", "gone2", "gone1").map { obj("id" to it) }
        val missing = rows(153, 101)
        val cursors = mutableListOf<String>()
        var failFirstPage = true
        var initial = true
        val http = HttpClient(MockEngine) {
            engine {
                dispatcher = StandardTestDispatcher(testScheduler)
                addHandler { request ->
                    if (initial) return@addHandler respond(JsonArray(visible).toString())
                    val cursor = request.url.parameters["before"].orEmpty()
                    cursors += cursor
                    if (cursor == "gone1" && failFirstPage) {
                        failFirstPage = false
                        return@addHandler respond("", HttpStatusCode.ServiceUnavailable)
                    }
                    val page = when (cursor) {
                        "gone1", "gone2", "gone3" -> emptyList()
                        "154" -> rows(153, 104)
                        "104" -> rows(103, 54)
                        else -> head + deleted
                    }
                    respond(JsonArray(page).toString())
                }
            }
        }
        val firstWrite = CompletableDeferred<Unit>()
        val finalWrite = CompletableDeferred<Unit>()
        var version = 0L
        var saved: String? = null
        val platform = object : Platform by TestPlatform() {
            override suspend fun activityPubDisplayGeneration() = version
            override suspend fun writeActivityPubDisplay(
                key: String, value: String, generation: Long, unavailable: Set<String>,
            ): Boolean {
                val rows = checkNotNull(readSavedHome("home", value)).posts
                if (generation == version) {
                    saved = value
                    version++
                    firstWrite.complete(Unit)
                }
                if (rows.size > 100) finalWrite.complete(Unit)
                return true
            }
        }
        val app = Session(Repository(Config("https://zoo.test", "/shapes", "alice", false),
            platform, http, backgroundScope, synchronize = false), backgroundScope, Environment())
        val feed = HomeTimeline(app, backgroundScope, deferNewNotes = true)
        try {
            feed.refresh()
            feed.awaitUpdate()
            firstWrite.await()
            initial = false
            feed.refresh(retain = true)
            feed.awaitUpdate()
            app.homeTimelineDiskCache.read("home")
            feed.scrollToNewNotes()
            runCurrent()
            assertTrue(feed.newNotesError)
            assertEquals(visible, feed.posts)
            feed.scrollToNewNotes()
            runCurrent()
            assertTrue(feed.newNotesError)
            assertEquals(visible, feed.posts)
            assertEquals(listOf("", "gone1", "gone1", "gone2", "gone3"), cursors)
            feed.scrollToNewNotes()
            runCurrent()
            assertFalse(feed.newNotesError)
            assertEquals(head + missing + visible, feed.posts)
            finalWrite.await()
            assertEquals(feed.posts, assertNotNull(readSavedHome("home", saved)).posts)
            assertEquals(0, feed.newNoteCount)
            assertEquals(listOf("", "gone1", "gone1", "gone2", "gone3", "154", "104"), cursors)
        } finally { feed.close(); app.close(); http.close() }
    }

    @Test
    fun earlierPagesDoNotJoinADisjointNewHead() = runTest {
        fun rows(start: Int, end: Int) = (start downTo end).map { obj("id" to it.toString()) }
        val cached = rows(100, 51)
        val newer = rows(200, 151)
        val older = rows(50, 1)
        val middle = rows(150, 101)
        var initial = true
        val http = HttpClient(MockEngine { request ->
            val page = when (request.url.parameters["before"]) {
                "51" -> older
                "151" -> middle
                else -> if (initial) cached else newer
            }
            respond(JsonArray(page).toString())
        })
        val app = Session(Repository(Config("https://zoo.test", "/shapes", "alice", false),
            TestPlatform(), http, backgroundScope, synchronize = false), backgroundScope, Environment())
        val feed = HomeTimeline(app, backgroundScope, deferNewNotes = true)
        try {
            feed.refresh()
            feed.awaitUpdate()
            initial = false
            feed.refresh(retain = true)
            feed.awaitUpdate()
            feed.older()
            withTimeout(5_000) { while (feed.loadingOlder) delay(1) }
            assertEquals(cached + older, feed.posts)
            feed.showNewNotes()
            assertEquals(newer, feed.posts)
            feed.older()
            withTimeout(5_000) { while (feed.loadingOlder) delay(1) }
            assertEquals(newer + middle, feed.posts)
        } finally { feed.close(); app.close(); http.close() }
    }

    @Test
    fun theSameSavedWindowIncludesRepostsAndAttachmentsRegardlessOfAge() {
        val post = obj("post" to obj("id" to "public", "visibility" to "public", "reposted_by" to "Alice"),
            "display" to obj("entry_id" to "repost:public", "attachments" to JsonArray(listOf(obj("id" to "image")))))
        val old = obj("timeline" to "home", "time" to 0, "posts" to JsonArray(listOf(post))).toString()
        assertEquals(listOf(post), assertNotNull(readSavedHome("home", old)).posts)
        assertNull(readSavedHome("local", old))
    }

    @Test
    fun diskCacheKeepsEntirePagedWindowsApart() = runTest {
        val disk = mutableMapOf<String, String>()
        val platform = object : Platform by TestPlatform() {
            override suspend fun readCache(key: String) = disk[key]
            override suspend fun writeCache(key: String, value: String) { disk[key] = value }
            override suspend fun removeCache(key: String) { disk.remove(key) }
        }
        val cache = HomeTimelineDiskCache(platform)
        fun post(id: String) = obj("id" to id, "visibility" to "public",
            "attachments" to JsonArray(listOf(obj("id" to "image-$id"))))
        val home = (1..210).map { post("home-$it") }
        val local = listOf(post("local"))
        cache.replace("home", home.take(50))
        cache.replace("local", local)
        cache.replace("home", home)
        val restored = readSavedHome("home", disk[homeTimelineCacheKey("home")])
        assertEquals(home, assertNotNull(restored).posts)
        assertEquals(local, cache.read("local"))
        cache.replace("home", emptyList())
        assertTrue(cache.read("home").isEmpty())
        assertEquals(local, cache.read("local"))
        cache.clear()
        assertTrue(disk.isEmpty())
    }

    @Test
    fun switchingToAnOfflineTimelineReadsItsOwnDiskWindow() = runTest {
        val local = obj("id" to "local", "visibility" to "public")
        val raw = obj("timeline" to "local", "time" to 0, "posts" to JsonArray(listOf(local))).toString()
        val platform = object : Platform by TestPlatform() {
            override suspend fun readCache(key: String): String? = raw.takeIf { key == homeTimelineCacheKey("local") }
        }
        val http = HttpClient(MockEngine) { engine { addHandler { error("Offline tab must not make a request") } } }
        val app = Session(Repository(Config("https://zoo.test", "/shapes", "alice", false),
            platform, http, backgroundScope, synchronize = false), backgroundScope, Environment(online = false))
        val feed = HomeTimeline(app, this)
        try {
            feed.select("local")
            runCurrent()
            app.homeTimelineDiskCache.read("local")
            runCurrent()
            assertEquals(listOf(local), feed.posts)
            assertTrue(feed.showingSavedHead)
        } finally { feed.close(); app.close(); http.close() }
    }

    private class TestPlatform : Platform {
        override suspend fun headers() = emptyMap<String, String>()
        override suspend fun readCache(key: String): String? = null
        override suspend fun writeCache(key: String, value: String) {}
        override fun uuid() = "refresh-test"
        override fun now() = "2026-11-15T00:00:00Z"
        override fun navigate(path: String) {}
        override fun action(name: String) {}
        override fun translate(key: String, args: Map<String, String>) = key
        override fun time(timestamp: String) = timestamp
        override fun day(timestamp: String) = timestamp
    }

    @Test
    fun manualRefreshShowsProgressAndLiveInvalidationWaitsWithoutAddingParallelRequests() = runTest {
        var gate = CompletableDeferred<Unit>()
        var requests = 0
        var fail = false
        val http = HttpClient(MockEngine) {
            engine {
                dispatcher = StandardTestDispatcher(testScheduler)
                addHandler {
                    requests++
                    gate.await()
                    if (fail) respond("{}", HttpStatusCode.ServiceUnavailable)
                    else respond("[{\"id\":\"one\",\"sort_key\":\"1\"}]")
                }
            }
        }
        val app = Session(
            Repository(Config("https://zoo.test", "/api/shapes", "alice", false), TestPlatform(), http, backgroundScope, synchronize = false),
            backgroundScope,
            Environment(),
        )
        val feed = HomeTimeline(app, backgroundScope)
        try {
            feed.refresh()
            assertTrue(feed.refreshing)
            runCurrent()
            assertEquals(1, requests)
            feed.refresh(retain = true)
            runCurrent()
            assertEquals(1, requests, "Live invalidation must wait for the manual refresh")
            gate.complete(Unit)
            runCurrent()
            assertFalse(feed.refreshing)
            assertFalse(feed.loading)
            assertEquals(2, requests, "One coalesced live refresh follows the completed request")
            assertEquals("one", feed.posts.single().text("id"))

            gate = CompletableDeferred()
            fail = true
            feed.refresh()
            runCurrent()
            assertTrue(feed.refreshing)
            gate.complete(Unit)
            runCurrent()
            assertFalse(feed.refreshing)
            assertTrue(feed.error)
            assertEquals("one", feed.posts.single().text("id"), "A failed refresh retains readable content")
        } finally {
            feed.close()
            app.close()
        }
    }
    @Test
    fun retainedRefreshChecksOnlyTheHeadAndVisibleHistoryAndNavigationRestoresTheWindow() = runTest {
        val calls = mutableListOf<String>()
        var checked = false
        var head = 500
        fun page(from: Int) = JsonArray((from downTo from - 49).map { obj("id" to "$it", "sort_key" to "$it") }).toString()
        val http = HttpClient(MockEngine) {
            engine {
                dispatcher = StandardTestDispatcher(testScheduler)
                addHandler { request ->
                    calls += request.url.toString()
                    if (request.url.encodedPath == "/api/home/entries") {
                        checked = true
                        respond("[{\"id\":\"400\",\"sort_key\":\"400\",\"content\":\"edited\"}]")
                    } else respond(page(request.url.parameters["before"]?.toInt()?.minus(1) ?: head))
                }
            }
        }
        val app = Session(Repository(Config("https://zoo.test", "/shapes", "alice", false), TestPlatform(), http, backgroundScope, synchronize = false), backgroundScope, Environment())
        val feed = HomeTimeline(app, backgroundScope)
        try {
            feed.refresh(); runCurrent()
            repeat(3) { feed.older(); runCurrent() }
            assertEquals(200, feed.posts.size)
            feed.viewport(listOf("400", "399"), top = false)
            val before = calls.size
            feed.refresh(true); runCurrent()
            assertEquals(2, calls.size - before, "History length must not increase refresh requests")
            assertTrue(checked)
            assertEquals(199, feed.posts.size, "An authoritative missing viewport row is removed")
            assertEquals("edited", feed.posts.first { it.text("id") == "400" }.text("content"))
            val checkedBefore = calls.size
            feed.viewport(listOf("400"), top = false)
            feed.refresh(true, includeHead = false); runCurrent()
            assertEquals(1, calls.size - checkedBefore, "Moving within history must not refetch the head")
            assertTrue(calls.last().endsWith("/api/home/entries"))
            feed.setActive(false)
            val otherWindow = HomeTimeline(app, backgroundScope)
            try {
                otherWindow.refresh()
                otherWindow.awaitUpdate()
                runCurrent()
                assertEquals(199, feed.posts.size)
                assertEquals("edited", feed.posts.first { it.text("id") == "400" }.text("content"))
            } finally { otherWindow.close() }
            feed.setActive(true)
            feed.close(101, 17)
            val restored = HomeTimeline(app, backgroundScope)
            assertEquals(101, restored.restore()?.index)
            assertEquals(199, restored.posts.size)
            assertFalse(restored.needsRefresh())
            assertTrue(restored.hasMore)

            // 先頭と過去ページの境界がつながらない場合も、非表示の窓から履歴を消さない。
            restored.setActive(false)
            head = 501
            val other = HomeTimeline(app, backgroundScope)
            try {
                other.refresh()
                other.awaitUpdate()
                runCurrent()
                assertEquals("501", restored.posts.first().text("id"))
                assertEquals("edited", restored.posts.first { it.text("id") == "400" }.text("content"))
                assertTrue(restored.hasMore)
                head = 700
                other.refresh(retain = true)
                other.awaitUpdate()
                runCurrent()
                assertEquals("501", restored.posts.first().text("id"))
                assertTrue(restored.needsRefresh())
            } finally { other.close(); restored.close() }
        } finally { feed.close(); app.close(); http.close() }
    }

    @Test fun invalidHistoryIsNotAnEmptyPageAndDenialClearsEveryWindowOfOnlyThatTimeline() = runTest {
        var status = HttpStatusCode.OK
        val head = (50 downTo 1).map { obj("id" to "$it") }
        val revoked = CompletableDeferred<Set<String>>()
        val storage = CompletableDeferred<Unit>()
        val http = HttpClient(MockEngine) {
            engine {
                dispatcher = StandardTestDispatcher(testScheduler)
                addHandler { request ->
                    if (request.url.parameters["before"] != null) respond("{}", status)
                    else respond(JsonArray(head).toString())
                }
            }
        }
        val platform = object : Platform by TestPlatform() {
            override suspend fun revokeActivityPubDisplay(targets: Set<String>, generation: Long?) {
                revoked.complete(targets)
                storage.await()
            }
        }
        val app = Session(Repository(Config("https://zoo.test", "/shapes", "alice", false),
            platform, http, backgroundScope, synchronize = false), backgroundScope, Environment())
        val first = HomeTimeline(app, backgroundScope)
        val other = HomeTimeline(app, backgroundScope, startupHome = SavedHome("home", head))
        val local = HomeTimeline(app, backgroundScope, startupHome = SavedHome("local", head))
        try {
            first.refresh()
            runCurrent()
            first.older()
            runCurrent()
            assertTrue(first.olderError)
            assertTrue(first.hasMore)
            assertEquals(head, first.posts)
            status = HttpStatusCode.Forbidden
            first.older()
            runCurrent()
            assertTrue(first.posts.isEmpty())
            assertTrue(other.posts.isEmpty())
            assertEquals(head, local.posts)
            assertEquals(setOf(homeTimelineCacheKey("home")), revoked.await())
            assertFalse(first.loadingOlder)
            assertTrue(first.error)
        } finally {
            storage.complete(Unit)
            first.close()
            other.close()
            local.close()
            app.close()
            http.close()
        }
    }

    @Test
    fun anOlderPageFailureStopsAutomaticPagingUntilAnExplicitRetry() = runTest {
        var fail = true
        val http = HttpClient(MockEngine) {
            engine {
                dispatcher = StandardTestDispatcher(testScheduler)
                addHandler { request ->
                    if (request.url.parameters["before"] != null) {
                        if (fail) respond("{}", HttpStatusCode.ServiceUnavailable) else respond("[]")
                    } else respond(JsonArray((50 downTo 1).map { obj("id" to "$it") }).toString())
                }
            }
        }
        val app = Session(Repository(Config("https://zoo.test", "/shapes", "alice", false), TestPlatform(), http, backgroundScope, synchronize = false), backgroundScope, Environment())
        val feed = HomeTimeline(app, backgroundScope)
        try {
            feed.refresh(); runCurrent(); feed.older(); runCurrent()
            assertTrue(feed.olderError)
            assertFalse(feed.canLoadOlder)
            fail = false
            feed.older(); runCurrent()
            assertFalse(feed.olderError)
            assertFalse(feed.hasMore)
        } finally { feed.close(); app.close(); http.close() }
    }

    @Test
    fun profilePagesKeepTheActorAndCursorAcrossRetryAndReopen() = runTest {
        val actor = "https://example.org/users/alice"
        val cursors = mutableListOf<String?>()
        var fail = true
        val http = HttpClient(MockEngine) {
            engine {
                dispatcher = StandardTestDispatcher(testScheduler)
                addHandler { request ->
                    assertEquals("social", request.url.parameters["timeline"])
                    assertEquals(actor, request.url.parameters["author"])
                    val before = request.url.parameters["before"]
                    cursors += before
                    when {
                        before == null -> respond(JsonArray((60 downTo 11).map { obj("id" to "$it") }).toString())
                        fail -> respond("{}", HttpStatusCode.ServiceUnavailable)
                        else -> respond(JsonArray((10 downTo 1).map { obj("id" to "$it") }).toString())
                    }
                }
            }
        }
        val app = Session(Repository(Config("https://zoo.test", "/shapes", "alice", false), TestPlatform(), http, backgroundScope, synchronize = false), backgroundScope, Environment())
        val feed = HomeTimeline(app, backgroundScope, actorId = actor, displayDispatcher = StandardTestDispatcher(testScheduler))
        try {
            feed.refresh(); runCurrent(); feed.older(); runCurrent()
            assertTrue(feed.olderError)
            assertFalse(feed.canLoadOlder)
            fail = false
            feed.older(); runCurrent()
            assertFalse(feed.olderError)
            assertFalse(feed.hasMore)
            assertEquals(listOf(null, "11", "11"), cursors)
            assertEquals((60 downTo 1).map(Int::toString), feed.posts.map(HomeTimeline::key))
            feed.close()
            val reopened = HomeTimeline(app, backgroundScope, actorId = actor, displayDispatcher = StandardTestDispatcher(testScheduler))
            reopened.restoreCachedWindow()
            assertEquals(feed.posts, reopened.posts)
            assertFalse(reopened.canLoadOlder)
            reopened.close()
        } finally { feed.close(); app.close(); http.close() }
    }

    @Test
    fun liveProfileRefreshCoalescesViewportWorkAndAllowsRetryingTheTail() = runTest {
        var olderImported = false
        var headRequests = 0
        var viewportRequests = 0
        var tailProbes = 0
        val http = HttpClient(MockEngine) {
            engine {
                dispatcher = StandardTestDispatcher(testScheduler)
                addHandler { request ->
                    val ids = when {
                        request.url.encodedPath.endsWith("/entries") -> {
                            viewportRequests++
                            listOf(55)
                        }
                        request.url.parameters["before"] == null -> {
                            headRequests++
                            (1..50).toList()
                        }
                        request.url.parameters["limit"] == "1" -> {
                            tailProbes++
                            return@addHandler respond("{}", HttpStatusCode.ServiceUnavailable)
                        }
                        else -> when (request.url.parameters["before"]) {
                            "50" -> (51..60).toList()
                            "60" -> if (olderImported) listOf(61) else emptyList()
                            else -> error("Unexpected cursor")
                        }
                    }
                    respond(JsonArray(ids.map { obj("id" to "$it") }).toString())
                }
            }
        }
        val app = Session(Repository(Config("https://zoo.test", "/shapes", "alice", false), TestPlatform(), http,
            backgroundScope, synchronize = false), backgroundScope, Environment())
        val feed = HomeTimeline(app, backgroundScope, actorId = "https://example.org/users/alice", displayDispatcher = StandardTestDispatcher(testScheduler))
        try {
            feed.requestProfileRefresh(includeHead = true)
            runCurrent()
            feed.older()
            runCurrent()
            assertFalse(feed.hasMore)
            feed.viewport(listOf("55"), top = false)
            feed.requestProfileRefresh(includeHead = false)
            feed.requestProfileRefresh(includeHead = true)
            feed.requestProfileRefresh(includeHead = false)
            olderImported = true
            advanceTimeBy(4999)
            runCurrent()
            assertEquals(1, headRequests)
            assertEquals(0, tailProbes)
            advanceTimeBy(1)
            runCurrent()
            assertEquals(2, headRequests)
            assertEquals(1, viewportRequests)
            assertEquals(1, tailProbes)
            assertTrue(feed.olderError)
            assertFalse(feed.error)
            assertFalse(feed.canLoadOlder)
            assertEquals("60", feed.posts.last().text("id"))
            feed.older()
            runCurrent()
            assertEquals("61", feed.posts.last().text("id"))
            assertFalse(feed.olderError)
            assertFalse(feed.hasMore)
        } finally { feed.close(); app.close(); http.close() }
    }

    @Test
    fun aCompleteRefreshClearsTheErrorForAnOlderPageThatNoLongerExists() = runTest {
        var headSize = 50
        val http = HttpClient(MockEngine) {
            engine {
                dispatcher = StandardTestDispatcher(testScheduler)
                addHandler { request ->
                    if (request.url.parameters["before"] != null) respond("{}", HttpStatusCode.ServiceUnavailable)
                    else respond(JsonArray((headSize downTo 1).map { obj("id" to "$it") }).toString())
                }
            }
        }
        val app = Session(Repository(Config("https://zoo.test", "/shapes", "alice", false), TestPlatform(), http,
            backgroundScope, synchronize = false), backgroundScope, Environment())
        val feed = HomeTimeline(app, backgroundScope)
        try {
            feed.refresh()
            runCurrent()
            feed.older()
            runCurrent()
            assertTrue(feed.olderError)

            headSize = 3
            feed.refresh(retain = true)
            runCurrent()

            assertEquals(3, feed.posts.size)
            assertFalse(feed.hasMore)
            assertFalse(feed.olderError)
        } finally { feed.close(); app.close(); http.close() }
    }

    @Test fun returningToTheTopFetchesAPreviouslyUnappliedHead() = runTest {
        var fresh = false
        fun page(from:Int) = JsonArray((from downTo from-49).map { obj("id" to "$it", "sort_key" to "$it") }).toString()
        val http = HttpClient(MockEngine) { engine { dispatcher=StandardTestDispatcher(testScheduler); addHandler { request ->
            if(request.url.encodedPath=="/api/home/entries") respond(JsonArray(listOf(obj("id" to "200", "sort_key" to "200"))).toString())
            else respond(page(if(fresh) 500 else 200))
        } } }
        val app = Session(Repository(Config("https://zoo.test","/shapes","alice",false),TestPlatform(),http,backgroundScope,synchronize=false),backgroundScope,Environment())
        val feed = HomeTimeline(app,backgroundScope)
        try {
            feed.refresh(); runCurrent()
            feed.viewport(listOf("200"),false)
            fresh=true
            feed.refresh(true,true); runCurrent()
            assertFalse(feed.posts.any { it.text("id")=="500" })
            assertTrue(feed.needsRefresh())
            assertTrue(feed.viewport(listOf("200"),true))
            feed.refresh(true,false); runCurrent()
            assertEquals("500",feed.posts.first().text("id"))
        } finally { feed.close(); app.close(); http.close() }
    }

    @Test
    fun knownPostIsVisibleBeforeTheOnlyThreadRequestCompletes() = runTest {
        val gate = CompletableDeferred<Unit>()
        var requests = 0
        val http = HttpClient(MockEngine) { engine {
            dispatcher = StandardTestDispatcher(testScheduler)
            addHandler { request ->
                assertEquals("/api/home/post/thread", request.url.encodedPath)
                requests++
                gate.await()
                respond("[{\"id\":\"post\",\"content\":\"updated\"},{\"id\":\"reply\",\"parent_id\":\"post\"}]")
            }
        } }
        val app = Session(Repository(Config("https://zoo.test", "/shapes", "alice", false), TestPlatform(), http, backgroundScope, synchronize = false), backgroundScope, Environment())
        app.homeTimelines.save("home\u0000post\u0000", HomeTimelineSnapshot(listOf(obj("id" to "post", "content" to "stale")), false, 3, 20, Long.MAX_VALUE))
        app.homeTimelines.preparePost(obj("id" to "post", "content" to "known"))
        val feed = HomeTimeline(app, backgroundScope, postId = "post")
        try {
            assertEquals("known", feed.posts.single().text("content"))
            assertFalse(feed.loading)
            assertNull(feed.restore(), "The clicked DTO takes priority over an older thread snapshot")
            assertTrue(feed.needsRefresh())
            assertEquals(0, requests)
            feed.refresh(retain = true)
            runCurrent()
            assertEquals("known", feed.posts.single().text("content"))
            assertEquals(1, requests)
            assertFalse(feed.viewport(listOf("post"), true), "Rendering the seed must not queue a second thread request")
            gate.complete(Unit)
            runCurrent()
            assertEquals(listOf("post", "reply"), feed.posts.map { it.text("id") })
            assertEquals("updated", feed.posts.first().text("content"))
            assertEquals(1, requests)
        } finally { feed.close(); app.close(); http.close() }
    }

    @Test
    fun threadFailuresRetainKnownPostsExceptWhenAccessIsDeniedOrThePostIsGone() = runTest {
        for (status in listOf(500, 403, 404)) {
            val http = HttpClient(MockEngine { respond("{}", HttpStatusCode.fromValue(status)) })
            val app = Session(Repository(Config("https://zoo.test", "/shapes", "alice", false), TestPlatform(), http, backgroundScope, synchronize = false), backgroundScope, Environment())
            app.homeTimelines.preparePost(obj("id" to "post", "content" to "known"))
            val feed = HomeTimeline(app, backgroundScope, postId = "post")
            try {
                feed.refresh(retain = true)
                feed.awaitUpdate()
                assertTrue(feed.error)
                assertFalse(feed.loading)
                if (status == 500) assertEquals("known", feed.posts.single().text("content"))
                else assertTrue(feed.posts.isEmpty())
            } finally { feed.close(); app.close(); http.close() }
        }
    }
}
