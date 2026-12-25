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
import kotlinx.coroutines.Job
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

    @Test fun lastSuccessfulRegistryIsCachedAndNeverReplacesANewerResponse() = runTest {
        var requests = 0
        val http = HttpClient(MockEngine(MockEngineConfig().apply {
            dispatcher = StandardTestDispatcher(testScheduler)
            addHandler { request ->
                if (request.url.encodedPath != "/api/workspace/theme-topics") {
                    return@addHandler respond("", HttpStatusCode.NotFound)
                }
                val json = headersOf(HttpHeaders.ContentType, "application/json")
                when (++requests) {
                    1 -> respond("""{"topics":[{"prefix":"dev_","name":"開発部"}]}""", headers = json)
                    2 -> respond("""{"topics":[]}""", headers = json)
                    else -> awaitCancellation()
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
        val stale = listOf(ThemeTopic("old_", "古い控え"))
        val states = List(3) { ConnectedScreenState(session, platform, phone.controller, startupThemeTopics = stale) }
        // 控えの書き込みは IO で進むため、実時間で待って読む。
        suspend fun readCacheUntil(state: ConnectedScreenState, expected: List<ThemeTopic>) {
            var attempts = 0
            while (state.themeTopics != expected && attempts++ < 250) {
                state.loadCachedThemeTopics()
                if (state.themeTopics != expected) Thread.sleep(20)
            }
        }
        val refreshes = mutableListOf<Job>()
        try {
            refreshes += backgroundScope.launch { states[0].observeThemeTopics(MutableStateFlow(0L)) }
            runCurrent()
            assertEquals(listOf(ThemeTopic("dev_", "開発部")), states[0].themeTopics)

            // 取得前は控えを出し、応答を受けたらその一覧（すべて消えた一覧）を使う。
            readCacheUntil(states[1], listOf(ThemeTopic("dev_", "開発部")))
            assertEquals(listOf(ThemeTopic("dev_", "開発部")), states[1].themeTopics)
            refreshes += backgroundScope.launch { states[1].observeThemeTopics(MutableStateFlow(0L)) }
            runCurrent()
            assertEquals(emptyList(), states[1].themeTopics)

            // 空の応答も控え、次の起動で古いフォルダを戻さない（3 回目の取得は応答しない）。
            refreshes += backgroundScope.launch { states[2].observeThemeTopics(MutableStateFlow(0L)) }
            runCurrent()
            readCacheUntil(states[2], emptyList())
            assertEquals(emptyList(), states[2].themeTopics)
            assertEquals(3, requests)
            // 控えが別の一覧に変わったあとも、応答を採用した画面状態は控えで巻き戻さない。
            states[0].loadCachedThemeTopics()
            assertEquals(listOf(ThemeTopic("dev_", "開発部")), states[0].themeTopics)
        } finally {
            refreshes.forEach { it.cancelAndJoin() }
            states.forEach { it.close() }
            http.close()
        }
    }
}
