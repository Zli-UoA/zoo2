package zoo

import io.ktor.client.HttpClient
import io.ktor.client.engine.mock.MockEngine
import kotlin.test.*
import kotlinx.coroutines.*
import kotlinx.coroutines.test.*

@OptIn(ExperimentalCoroutinesApi::class)
class PreviewLoaderTest {
    private class PublicPlatform(val fetch: suspend () -> String) : Platform {
        override suspend fun headers() = emptyMap<String, String>()
        private val saved = mutableMapOf<String, String>()
        override suspend fun readCache(key: String): String? = saved[key]
        override suspend fun writeCache(key: String, value: String) { saved[key] = value }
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

    @Test fun retriesTemporaryFailuresWithoutCachingTheFailedResult() = runTest {
        var requests = 0
        val platform = PublicPlatform {
            requests++
            if (requests <= 3) error("temporary 422")
            obj("body" to obj("title" to "Recovered").toString()).toString()
        }
        val http = HttpClient(MockEngine { error("Unexpected API request") })
        val app = Session(Repository(Config("https://zoo.test", "/shapes", "alice", false),
            platform, http, backgroundScope, synchronize = false), backgroundScope, Environment())
        try {
            assertNull(app.previews.load("https://summaly.test/url", "https://target.test/"))
            assertEquals(3, requests)
            assertEquals("Recovered", app.previews.load("https://summaly.test/url", "https://target.test/")?.title)
            assertEquals(4, requests)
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
            assertEquals("Saved preview", app.previews.load("https://different.test/url", url)?.title)
            val restored = PreviewLoader(app).load("", url)
            assertEquals("Saved preview", restored?.title)
            assertEquals(PreviewPlayer(playerUrl, 1280, 720), restored?.player)
            assertEquals(1, requests)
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
        platform.writeLinkPreview(url, obj("title" to "Old card").toString())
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

    @Test fun ignoresUnsupportedPlayerMetadata() {
        val preview = parsePreview(
            obj("player" to obj("url" to "https://www.youtube.com.example.org/embed/NMIEAhH_fTU")),
            "https://example.org/",
        )
        assertNull(preview.player)
        assertFalse(preview.hasContentFor(checkNotNull(publicUrl("https://example.org/"))))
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
