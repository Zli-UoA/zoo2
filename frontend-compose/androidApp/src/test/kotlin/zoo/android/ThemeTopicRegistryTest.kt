package zoo.android

import android.app.Activity
import io.ktor.client.HttpClient
import io.ktor.client.engine.mock.MockEngine
import io.ktor.client.engine.mock.respond
import io.ktor.http.HttpHeaders
import io.ktor.http.HttpStatusCode
import io.ktor.http.encodedPath
import io.ktor.http.headersOf
import kotlin.test.Test
import kotlin.test.assertEquals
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
class ThemeTopicRegistryTest {
    @Test fun connectedRegistryKeepsLastSuccessfulResponseAfterFailure() = runTest {
        var requests = 0
        val http = HttpClient(MockEngine { request ->
            assertEquals("/api/workspace/theme-topics", request.url.encodedPath)
            requests++
            if (requests == 1) respond("""{"topics":[{"prefix":"dev","name":"開発部"}]}""",
                headers = headersOf(HttpHeaders.ContentType, "application/json"))
            else respond("", HttpStatusCode.ServiceUnavailable)
        })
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
        try {
            assertEquals(emptyList(), state.themeTopics)
            state.refreshThemeTopics()
            assertEquals(listOf(ThemeTopic("dev", "開発部")), state.themeTopics)
            state.refreshThemeTopics()
            assertEquals(listOf(ThemeTopic("dev", "開発部")), state.themeTopics)
            assertEquals(2, requests)
        } finally {
            state.close()
            http.close()
        }
    }
}
