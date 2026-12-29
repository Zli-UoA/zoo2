package zoo

import io.ktor.client.HttpClient
import io.ktor.client.engine.mock.MockEngine
import kotlin.test.*
import kotlinx.coroutines.*
import kotlinx.coroutines.flow.collect
import kotlinx.coroutines.test.*

@OptIn(ExperimentalCoroutinesApi::class)
class PreviewLoaderTest {
    private class PublicPlatform(val fetch: suspend () -> String) : Platform {
        override suspend fun headers() = emptyMap<String, String>()
        private val saved = mutableMapOf<String, String>()
        override suspend fun readCache(key: String): String? = saved[key]
        override suspend fun writeCache(key: String, value: String) { saved[key] = value }
        override suspend fun removeCache(key: String) { saved.remove(key) }
        override fun uuid() = "preview"
        override fun now() = "2026-11-15T00:00:00Z"
        override fun navigate(path: String) {}
        override fun action(name: String) {}
        override fun translate(key: String, args: Map<String, String>) = key
        override fun time(timestamp: String) = timestamp
        override fun day(timestamp: String) = timestamp
        override suspend fun invoke(name: String, payload: String): String {
            assertEquals("publicGet", name)
            return fetch()
        }
    }

    @Test fun theFirstEndpointResponseCannotSetTheServiceOnANewConnection() = runTest {
        val slow = CompletableDeferred<Unit>()
        var calls = 0
        val platform = PublicPlatform {
            val attempt = ++calls
            if (attempt == 1) withContext(NonCancellable) { slow.await() }
            obj("contentType" to "text/plain", "body" to "https://service$attempt.example/url").toString()
        }
        val http = HttpClient(MockEngine { error("Unexpected API request") })
        val app = Session(Repository(Config("https://zoo.test", "/shapes", "alice", false,
            assetsBaseUrl = "https://zoo.test"), platform, http, backgroundScope, synchronize = false),
            backgroundScope, Environment())
        val endpoint = app.previews.summalyEndpoint
        val first = backgroundScope.launch { endpoint.collect() }
        val second = backgroundScope.launch { endpoint.collect() }
        try {
            runCurrent()
            assertEquals(1, calls)
            app.update(app.env, reconnect = true)
            runCurrent()
            assertEquals("https://service2.example/url", endpoint.value)
            slow.complete(Unit)
            runCurrent()
            assertEquals("https://service2.example/url", endpoint.value)
            assertEquals(2, calls)
        } finally {
            slow.complete(Unit)
            first.cancel()
            second.cancel()
            app.close()
            http.close()
        }
    }

    @Test fun visiblePreviewBudgetExcludesSavedCardsAndAdmitsNewLinksOnScroll() = runTest {
        var requests = 0
        val platform = PublicPlatform {
            requests++
            obj("body" to obj("title" to "Preview $requests").toString()).toString()
        }
        val http = HttpClient(MockEngine { error("Unexpected API request") })
        val app = Session(Repository(Config("https://zoo.test", "/shapes", "alice", false),
            platform, http, backgroundScope, synchronize = false), backgroundScope, Environment())
        val service = "https://summaly.test/url"
        val urls = (1..22).map { "https://target.test/$it" }
        try {
            app.previews.load(service, urls.first())
            app.previews.loadVisible(service, kotlinx.coroutines.flow.flowOf(urls), limit = 20)
            assertEquals(21, requests)
            assertNull(app.previews.cached(urls.last()))
            app.previews.loadVisible(service, kotlinx.coroutines.flow.flowOf(listOf(urls[10], urls.last())), limit = 20)
            assertEquals(22, requests)
            assertNotNull(app.previews.cached(urls.last()))
        } finally { app.close(); http.close() }
    }

    @Test fun movingTheViewportKeepsVisibleRequestsAndCancelsDepartedOnes() = runTest {
        val firstResponse = CompletableDeferred<Unit>()
        var requests = 0
        var cancelled = 0
        val platform = PublicPlatform {
            try {
                when (++requests) {
                    1 -> firstResponse.await()
                    2 -> awaitCancellation()
                }
                obj("body" to obj("title" to "Preview").toString()).toString()
            } catch (failure: CancellationException) {
                cancelled++
                throw failure
            }
        }
        val http = HttpClient(MockEngine { error("Unexpected API request") })
        val app = Session(Repository(Config("https://zoo.test", "/shapes", "alice", false),
            platform, http, backgroundScope, synchronize = false), backgroundScope, Environment())
        val first = "https://target.test/first"
        val second = "https://target.test/second"
        val third = "https://target.test/third"
        val visible = kotlinx.coroutines.flow.MutableStateFlow(listOf(first))
        val observing = backgroundScope.launch { app.previews.loadVisible("https://summaly.test/url", visible, limit = 20) }
        try {
            runCurrent()
            assertEquals(1, requests)
            visible.value = listOf(first, second)
            runCurrent()
            assertEquals(1, requests)
            assertEquals(0, cancelled)
            firstResponse.complete(Unit)
            runCurrent()
            assertNotNull(app.previews.cached(first))
            assertEquals(2, requests)
            visible.value = listOf(first, third)
            runCurrent()
            assertEquals(1, cancelled)
            assertEquals(3, requests)
            assertNull(app.previews.cached(second))
            assertNotNull(app.previews.cached(third))
        } finally {
            observing.cancelAndJoin()
            app.close()
            http.close()
        }
    }

    @Test fun sharesRequestsAcrossCardsAndKeepsTheSurvivingConsumer() = runTest {
        val gate = CompletableDeferred<Unit>()
        var requests = 0
        val platform = PublicPlatform {
            requests++
            gate.await()
            obj("body" to obj("title" to "Preview", "description" to "shared").toString()).toString()
        }
        val http = HttpClient(MockEngine { error("Previews must use the public platform path") })
        val app = Session(Repository(Config("https://zoo.test", "/shapes", "alice", false),
            platform, http, backgroundScope, synchronize = false), backgroundScope, Environment())
        try {
            val first = async { app.previews.load("https://summaly.test/url", "https://target.test/") }
            val second = async { app.previews.load("https://summaly.test/url", "https://target.test/") }
            runCurrent()
            assertEquals(1, requests)
            first.cancelAndJoin()
            gate.complete(Unit)
            assertEquals("Preview", second.await()?.title)
            assertEquals("Preview", app.previews.load("https://summaly.test/url", "https://target.test/")?.title)
            assertEquals(1, requests)
        } finally { app.close(); http.close() }
    }

    @Test fun limitsConcurrentFetchesAndDropsCancelledWaiters() = runTest {
        val release = CompletableDeferred<Unit>()
        var requests = 0
        val platform = PublicPlatform {
            requests++
            release.await()
            obj("body" to obj("title" to "Preview").toString()).toString()
        }
        val http = HttpClient(MockEngine { error("Unexpected API request") })
        val app = Session(Repository(Config("https://zoo.test", "/shapes", "alice", false),
            platform, http, backgroundScope, synchronize = false), backgroundScope, Environment())
        try {
            val service = "https://summaly.test/url"
            val first = async { app.previews.load(service, "https://target.test/first") }
            val second = async { app.previews.load(service, "https://target.test/second") }
            val gone = async { app.previews.load(service, "https://target.test/gone") }
            val remaining = async { app.previews.load(service, "https://target.test/remaining") }
            runCurrent()
            assertEquals(2, requests)
            gone.cancelAndJoin()
            release.complete(Unit)
            assertEquals(listOf("Preview", "Preview", "Preview"),
                awaitAll(first, second, remaining).map { it?.title })
            assertEquals(3, requests)
        } finally { app.close(); http.close() }
    }

    @Test fun suppressesRetriesForUncachedFailuresUntilTheCooldownExpires() = runTest {
        var requests = 0
        val platform = PublicPlatform {
            requests++
            if (requests <= 3) error("temporary 422")
            obj("body" to obj("title" to "Recovered").toString()).toString()
        }
        val http = HttpClient(MockEngine { error("Unexpected API request") })
        val app = Session(Repository(Config("https://zoo.test", "/shapes", "alice", false),
            platform, http, backgroundScope, synchronize = false), backgroundScope, Environment())
        val previews = PreviewLoader(app, testScheduler.timeSource)
        val service = "https://summaly.test/url"
        val url = "https://target.test/"
        try {
            assertNull(previews.load(service, url))
            assertNull(previews.load(service, url))
            assertEquals(3, requests)
            advanceTimeBy(5 * 60 * 1000L)
            assertEquals("Recovered", previews.load(service, url)?.title)
            assertEquals(4, requests)
        } finally { app.close(); http.close() }
    }

    @Test fun cancelledAndOfflineFetchesDoNotSuppressTheNextVisibleRequest() = runTest {
        var requests = 0
        lateinit var app: Session
        val platform = PublicPlatform {
            when (++requests) {
                1 -> awaitCancellation()
                2 -> {
                    app.update(app.env.copy(online = false))
                    error("offline")
                }
                else -> obj("body" to obj("title" to "Recovered").toString()).toString()
            }
        }
        val http = HttpClient(MockEngine { error("Unexpected API request") })
        app = Session(Repository(Config("https://zoo.test", "/shapes", "alice", false),
            platform, http, backgroundScope, synchronize = false), backgroundScope, Environment())
        val service = "https://summaly.test/url"
        val url = "https://target.test/"
        try {
            val cancelled = launch { app.previews.load(service, url) }
            runCurrent()
            assertEquals(1, requests)
            cancelled.cancelAndJoin()
            assertNull(app.previews.load(service, url))
            assertNull(app.previews.load(service, url))
            assertEquals(2, requests)
            app.update(app.env.copy(online = true))
            assertEquals("Recovered", app.previews.load(service, url)?.title)
            assertEquals(3, requests)
        } finally { app.close(); http.close() }
    }

    @Test fun aReconnectDoesNotJoinThePreviousPreviewOrLetItOverwriteTheCurrentCard() = runTest {
        val slow = CompletableDeferred<Unit>()
        var calls = 0
        val platform = PublicPlatform {
            val attempt = ++calls
            if (attempt == 1) withContext(NonCancellable) { slow.await() }
            obj("body" to obj("title" to "Card $attempt").toString()).toString()
        }
        val http = HttpClient(MockEngine { error("Unexpected API request") })
        val app = Session(Repository(Config("https://zoo.test", "/shapes", "alice", false),
            platform, http, backgroundScope, synchronize = false), backgroundScope, Environment())
        val service = "https://summaly.test/url"
        val url = "https://target.test/"
        try {
            val previous = async { app.previews.load(service, url) }
            runCurrent()
            app.update(app.env, reconnect = true)
            val afterReconnect = async { app.previews.load(service, url) }
            runCurrent()
            assertEquals(2, calls)
            assertEquals("Card 2", afterReconnect.await()?.title)
            slow.complete(Unit)
            previous.await()
            assertEquals("Card 2", app.previews.cached(url)?.title)
            assertEquals("Card 2", PreviewLoader(app).saved(service, url)?.title)
        } finally { slow.complete(Unit); app.close(); http.close() }
    }

    @Test fun deniedAndNonReusablePlayersDoNotLeaveTheLegacyPreviewOnDisk() = runTest {
        var calls = 0
        val platform = PublicPlatform {
            if (++calls == 1) throw ApiException(410)
            obj("body" to obj("title" to "Visible").toString(), "noStore" to true).toString()
        }
        val http = HttpClient(MockEngine { error("Unexpected API request") })
        val app = Session(Repository(Config("https://zoo.test", "/shapes", "alice", false),
            platform, http, backgroundScope, synchronize = false), backgroundScope, Environment())
        val service = "https://summaly.test/url"
        val deleted = "https://target.test/deleted"
        val active = "https://target.test/transient"
        val legacy = obj("title" to "Before", "player" to null).toString()
        platform.writeLinkPreview(deleted, legacy)
        platform.writeLinkPreview(active, legacy)
        try {
            assertNull(app.previews.load(service, deleted))
            val startup = parseSavedPreview(legacy, deleted, app.previews.embedPolicy)
            assertNull(app.previews.cached(deleted, service, startup))
            assertEquals(1, calls)
            assertEquals("Visible", app.previews.load(service, active)?.title)
            assertNull(PreviewLoader(app).saved(service, active))
            assertNull(PreviewLoader(app).saved(service, deleted))
        } finally { app.close(); http.close() }
    }

    @Test fun savedPreviewIsReusedWithoutAnEndpointOrNetwork() = runTest {
        val playerUrl = "https://www.youtube.com/embed/NMIEAhH_fTU"
        var requests = 0
        val platform = PublicPlatform {
            requests++
            obj("body" to obj(
                "title" to "Saved preview",
                "player" to obj("url" to playerUrl, "width" to 1280, "height" to 720),
            ).toString()).toString()
        }
        val http = HttpClient(MockEngine { error("Unexpected API request") })
        val repo = Repository(Config("https://zoo.test", "/shapes", "alice", false),
            platform, http, backgroundScope, synchronize = false)
        val app = Session(repo, backgroundScope, Environment())
        val url = "https://target.test/article"
        try {
            assertEquals("Saved preview", app.previews.load("https://summaly.test/url", url)?.title)
            advanceTimeBy(30L * 24 * 60 * 60 * 1000)
            assertEquals("Saved preview", app.previews.load("https://summaly.test/url", url)?.title)
            val restored = PreviewLoader(app).load("", url)
            assertEquals("Saved preview", restored?.title)
            assertEquals(PreviewPlayer(playerUrl, 1280, 720), restored?.player)
            assertEquals(1, requests)
        } finally { app.close(); http.close() }
    }

    @Test fun sameOriginReusesTheNormalizedCardButServiceChangesDoNotExposeIt() = runTest {
        var requests = 0
        val platform = PublicPlatform {
            obj("body" to obj("title" to "Card ${++requests}").toString()).toString()
        }
        val http = HttpClient(MockEngine { error("Unexpected API request") })
        val app = Session(Repository(Config("https://zoo.test", "/shapes", "alice", false),
            platform, http, backgroundScope, synchronize = false), backgroundScope, Environment())
        val url = "https://target.test"
        val first = "https://summaly.test/url"
        val other = "https://different.test/url"
        try {
            assertEquals("Card 1", app.previews.load(first, url)?.title)
            assertEquals("Card 1", app.previews.cached(url, first)?.title)
            assertEquals("Card 1", app.previews.load(first, "$url/")?.title)
            assertNull(app.previews.cached("$url/edited", first))
            assertNull(app.previews.cached(url, other))
            val restarted = PreviewLoader(app)
            assertNull(restarted.saved(other, url))
            assertEquals("Card 1", restarted.saved(first, url)?.title)
            assertEquals(1, requests)
            assertEquals("Card 2", restarted.load(other, url)?.title)
            assertNull(restarted.cached(url, first))
            assertEquals(2, requests)
        } finally { app.close(); http.close() }
    }

    @Test fun refreshesLegacyPlayerMetadataWithoutHidingTheOldCard() = runTest {
        val gate = CompletableDeferred<Unit>()
        val player = "https://www.youtube.com/embed/NMIEAhH_fTU"
        val url = "https://www.youtube.com/watch?v=NMIEAhH_fTU"
        val service = "https://summaly.test/url"
        var requests = 0
        val platform = PublicPlatform {
            requests++
            gate.await()
            obj("body" to obj("player" to obj("url" to player)).toString()).toString()
        }
        platform.writeLinkPreview(url, obj("title" to "Old card", "player" to null).toString())
        val http = HttpClient(MockEngine { error("Unexpected API request") })
        val app = Session(Repository(Config("https://zoo.test", "/shapes", "alice", false),
            platform, http, backgroundScope, synchronize = false), backgroundScope, Environment())
        try {
            assertNull(app.previews.restore(service, "https://example.org/uncached"))
            assertEquals(0, requests)
            val first = async { app.previews.restore(service, url) }
            val second = async { app.previews.load(service, url) }
            runCurrent()
            assertEquals(1, requests)
            assertEquals("Old card", app.previews.cached(url)?.title)
            gate.complete(Unit)
            assertEquals(player, first.await()?.player?.url)
            assertEquals("Old card", second.await()?.title)
            assertEquals(player, PreviewLoader(app).load(service, url)?.player?.url)
            assertEquals(1, requests)
        } finally { app.close(); http.close() }
    }

    private val policy = EmbedPolicy("https://zoo.example.org")

    @Test fun acceptsExternalPlayersAndKeepsDedicatedProviderApis() {
        val nico = "https://embed.nicovideo.jp/watch/sm9?autoplay=1"
        for (link in listOf("https://www.nicovideo.jp/watch/sm9", "https://nico.ms/sm9")) {
            val preview = parsePreview(
                obj("player" to obj("url" to nico, "width" to 640, "height" to 360)), link, policy,
            )
            assertEquals(PreviewPlayer(nico, 640, 360), preview.player)
        }
        assertEquals(PreviewPlayerProvider.Generic, policy.player("https://media.example.org/p/42")?.provider)
        assertEquals(PreviewPlayerProvider.YouTube, policy.player("https://www.youtube.com/embed/NMIEAhH_fTU")?.provider)
        assertEquals(PreviewPlayerProvider.Vimeo, policy.player("https://player.vimeo.com/video/42")?.provider)
    }

    @Test fun unsafePlayersLeaveTheCardIntact() {
        for (raw in listOf(
            "http://media.example.org", "javascript:alert(1)", "file:///tmp/video", "content://example.org",
            "data:text/html,test", "intent://example.org", "https://localhost", "https://sub.localhost",
            "https://storage.local", "https://storage.internal", "https://192.168.1.1", "https://8.8.8.8",
            "https://[::1]", "https://127.1", "https://0x7f.0x1", "https://2130706433",
            "https://ZOO.example.org:443/video", "https://zoo.example.org./", "https://%7aoo.example.org",
            "https://zoo.example.org@media.example.org", "https://zoo.example.org\\@media.example.org",
        )) {
            val saved = obj("title" to "Card", "player" to obj("url" to raw)).toString()
            val card = assertNotNull(parseSavedPreview(saved, "https://example.org/", policy))
            assertEquals("Card", card.title)
            assertNull(card.player, raw)
        }
    }

    @Test fun metadataWithoutContentDoesNotCreateOrPersistAPreview() = runTest {
        var requests = 0
        val clock = kotlin.time.TestTimeSource()
        val platform = PublicPlatform {
            requests++
            obj("body" to obj("sitename" to "Target").toString()).toString()
        }
        val http = HttpClient(MockEngine { error("Unexpected API request") })
        val app = Session(Repository(Config("https://zoo.test", "/shapes", "alice", false),
            platform, http, backgroundScope, synchronize = false), backgroundScope, Environment())
        val url = "https://target.test/"
        try {
            val loader = PreviewLoader(app, clock)
            val service = "https://summaly.test/url"
            assertNull(loader.load(service, url))
            assertNull(loader.load(service, url))
            assertEquals(1, requests)
            clock += kotlin.time.Duration.parse("5m")
            assertNull(loader.load(service, url))
            assertEquals(2, requests)
            assertNull(loader.cached(url))
            assertNull(platform.readLinkPreview(url))
        } finally { app.close(); http.close() }
    }
}
