package zoo.android

import android.app.Activity
import io.ktor.client.HttpClient
import io.ktor.client.engine.mock.MockEngine
import io.ktor.client.engine.mock.MockEngineConfig
import io.ktor.client.engine.mock.respond
import io.ktor.http.HttpHeaders
import io.ktor.http.HttpStatusCode
import io.ktor.http.encodedPath
import io.ktor.http.headersOf
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue
import kotlinx.coroutines.ExperimentalCoroutinesApi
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
import zoo.android.phone.AndroidPhoneHost
import zoo.android.ui.ThemeTopic

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
@OptIn(ExperimentalCoroutinesApi::class)
class ThemeTopicRegistryTest {
    @Test fun connectedRegistryRefreshesOnReconnectAndKeepsLastSuccessfulResponseAfterFailure() = runTest {
        var requests = 0
        var cancelled = false
        val http = HttpClient(MockEngine(MockEngineConfig().apply {
            dispatcher = StandardTestDispatcher(testScheduler)
            addHandler { request ->
                if (request.url.encodedPath != "/api/workspace/theme-topics") {
                    return@addHandler respond("", HttpStatusCode.NotFound)
                }
                val json = headersOf(HttpHeaders.ContentType, "application/json")
                when (++requests) {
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
        val platform = AndroidPlatform(activity, http, DeviceAuth(http), config.apiBaseUrl, "me",
            {}, { emptyList() }, RecentPhotos(activity), {}, { true }, { _, _, _ -> })
        val transport = object : Platform by platform {
            override suspend fun headers() = emptyMap<String, String>()
        }
        val session = Session(Repository(config, transport, http, backgroundScope, synchronize = false), backgroundScope, platform.env)
        val phone = AndroidPhoneHost(activity, session, http) {}
        val state = ConnectedScreenState(session, platform, phone.controller)
        val reconnects = MutableStateFlow(0L)
        val refresh = backgroundScope.launch { state.observeThemeTopics(reconnects) }
        try {
            assertEquals(emptyList(), state.themeTopics)
            runCurrent()
            assertEquals(listOf(ThemeTopic("dev_", "開発部")), state.themeTopics)
            assertEquals(1, requests)
            reconnects.value++
            runCurrent()
            assertEquals(2, requests)
            reconnects.value++
            runCurrent()
            assertTrue(cancelled)
            assertEquals(3, requests)
            assertEquals(listOf(ThemeTopic("dev_", "技術部")), state.themeTopics)
            reconnects.value++
            runCurrent()
            assertEquals(4, requests)
            assertEquals(listOf(ThemeTopic("dev_", "技術部")), state.themeTopics)
        } finally {
            refresh.cancelAndJoin()
            state.close()
            http.close()
        }
    }

    @Test fun lastSuccessfulRegistryIsShownFromTheDeviceCacheBeforeTheNextResponse() = runTest {
        var requests = 0
        val http = HttpClient(MockEngine(MockEngineConfig().apply {
            dispatcher = StandardTestDispatcher(testScheduler)
            addHandler { request ->
                if (request.url.encodedPath != "/api/workspace/theme-topics") {
                    return@addHandler respond("", HttpStatusCode.NotFound)
                }
                if (++requests > 1) awaitCancellation()
                respond("""{"topics":[{"prefix":"dev_","name":"開発部"}]}""",
                    headers = headersOf(HttpHeaders.ContentType, "application/json"))
            }
        }))
        val activity = Robolectric.buildActivity(Activity::class.java).setup().get()
        val config = zoo.Config("https://zoo.test", "/api/shapes", "me", false)
        val platform = AndroidPlatform(activity, http, DeviceAuth(http), config.apiBaseUrl, "me",
            {}, { emptyList() }, RecentPhotos(activity), {}, { true }, { _, _, _ -> })
        val transport = object : Platform by platform {
            override suspend fun headers() = emptyMap<String, String>()
        }
        val session = Session(Repository(config, transport, http, backgroundScope, synchronize = false), backgroundScope, platform.env)
        val phone = AndroidPhoneHost(activity, session, http) {}
        val first = ConnectedScreenState(session, platform, phone.controller)
        val next = ConnectedScreenState(session, platform, phone.controller)
        val refresh = backgroundScope.launch { first.observeThemeTopics(MutableStateFlow(0L)) }
        try {
            runCurrent()
            assertEquals(listOf(ThemeTopic("dev_", "開発部")), first.themeTopics)
            // 次の起動の取得は応答しない。控えの書き込みは IO で進むため、実時間で待って読む。
            val nextRefresh = backgroundScope.launch { next.observeThemeTopics(MutableStateFlow(0L)) }
            runCurrent()
            var attempts = 0
            while (next.themeTopics.isEmpty() && attempts++ < 250) {
                next.loadCachedThemeTopics()
                if (next.themeTopics.isEmpty()) Thread.sleep(20)
            }
            assertEquals(listOf(ThemeTopic("dev_", "開発部")), next.themeTopics)
            assertEquals(2, requests)
            nextRefresh.cancelAndJoin()
        } finally {
            refresh.cancelAndJoin()
            first.close()
            next.close()
            http.close()
        }
    }
}
