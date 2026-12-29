package zoo.android

import zoo.*
import android.app.Activity
import io.ktor.client.HttpClient
import io.ktor.client.engine.mock.MockEngine
import io.ktor.client.engine.mock.MockEngineConfig
import io.ktor.client.engine.mock.respond
import io.ktor.http.HttpHeaders
import io.ktor.http.HttpStatusCode
import io.ktor.http.encodedPath
import io.ktor.http.headersOf
import androidx.compose.runtime.mutableStateOf
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.awaitCancellation
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import zoo.Platform
import zoo.Repository
import zoo.Session
import zoo.android.ui.ThemeTopic

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
@OptIn(ExperimentalCoroutinesApi::class)
class ThemeTopicRegistryTest {
    @Test fun noStoreIsVisibleToCurrentWindowsButNotToTheNextWindow() = runTest {
        val http = HttpClient(MockEngine(MockEngineConfig().apply {
            dispatcher = StandardTestDispatcher(testScheduler)
            addHandler {
                respond("""{"topics":[{"prefix":"dev_","name":"開発部"}]}""",
                    headers = headersOf(HttpHeaders.CacheControl, "no-store"))
            }
        }))
        val activity = Robolectric.buildActivity(Activity::class.java).setup().get()
        val config = zoo.Config("https://private.test", "/api/shapes", "me", false)
        val platform = testAndroidPlatform(activity, http, config)
        val api = zoo.ZooApi(config, object : Platform by platform {
            override suspend fun headers() = emptyMap<String, String>()
        }, http)
        val registry = ThemeTopicRegistry(backgroundScope, api, platform.folders, MutableStateFlow(0L), StandardTestDispatcher(testScheduler))
        val windows = List(3) { mutableStateOf<TopicRegistry?>(null) }
        val observers = windows.take(2).map { backgroundScope.launch { registry.observe(it) } }
        try {
            runCurrent()
            val expected = TopicRegistry(listOf(ThemeTopic("dev_", "開発部")))
            assertEquals(expected, windows[0].value)
            assertEquals(expected, windows[1].value)
            val next = backgroundScope.launch { registry.observe(windows[2]) }
            runCurrent()
            assertEquals(null, platform.folders.registry.value)
            assertEquals(null, windows[2].value)
            next.cancelAndJoin()
        } finally {
            observers.forEach { it.cancelAndJoin() }
            http.close()
        }
    }

    @Test fun twoWindowsShareOneRefreshPerReconnectAndKeepTheLastSuccessAfterFailure() = runTest {
        var requests = 0
        var cancelled = false
        val started = Channel<Int>(Channel.UNLIMITED)
        val http = HttpClient(MockEngine(MockEngineConfig().apply {
            dispatcher = StandardTestDispatcher(testScheduler)
            addHandler { request ->
                if (request.url.encodedPath != "/api/workspace/theme-topics") {
                    return@addHandler respond("", HttpStatusCode.NotFound)
                }
                val json = headersOf(HttpHeaders.ContentType, "application/json")
                started.trySend(++requests)
                when (requests) {
                    1 -> respond("""{"topics":[{"prefix":"dev_","name":"開発部"}]}""", headers = json)
                    2 -> try {
                        awaitCancellation()
                    } finally {
                        cancelled = true
                    }
                    3 -> respond("""{"topics":[{"prefix":"dev_","name":"技術部"}]}""", headers = json)
                    else -> respond("", HttpStatusCode.ServiceUnavailable)
                }
            }
        }))
        val activity = Robolectric.buildActivity(Activity::class.java).setup().get()
        val config = zoo.Config("https://zoo.test", "/api/shapes", "me", false)
        val platform = testAndroidPlatform(activity, http, config)
        val transport = object : Platform by platform {
            override suspend fun headers() = emptyMap<String, String>()
        }
        val session = Session(Repository(config, transport, http, backgroundScope, synchronize = false), backgroundScope, platform.env)
        val reconnects = MutableStateFlow(0L)
        val registry = ThemeTopicRegistry(backgroundScope, session.api, platform.folders, reconnects, StandardTestDispatcher(testScheduler))
        val refresh = backgroundScope.launch { registry.observe(mutableStateOf(null)) }
        val second = backgroundScope.launch { registry.observe(mutableStateOf(null)) }
        try {
            assertEquals(emptyList(), platform.folders.topics)
            runCurrent()
            assertEquals(listOf(ThemeTopic("dev_", "開発部")), platform.folders.topics)
            assertEquals(1, started.receive())
            runCurrent()
            reconnects.value++
            runCurrent()
            assertEquals(2, started.receive())
            second.cancelAndJoin()
            runCurrent()
            assertEquals(2, requests)
            assertFalse(cancelled)
            reconnects.value++
            runCurrent()
            assertEquals(3, started.receive())
            assertTrue(cancelled)
            runCurrent()
            assertEquals(listOf(ThemeTopic("dev_", "技術部")), platform.folders.topics)
            reconnects.value++
            runCurrent()
            assertEquals(4, started.receive())
            assertEquals(4, requests)
            runCurrent()
            assertEquals(listOf(ThemeTopic("dev_", "技術部")), platform.folders.topics)
        } finally {
            refresh.cancelAndJoin()
            session.close()
            http.close()
        }
    }
}
