package zoo

import java.io.IOException
import java.util.concurrent.TimeUnit
import kotlin.test.*
import kotlinx.coroutines.*
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.SocketPolicy

class EmbedRequestsTest {
    @Test fun closeCancelsPendingCallsWithoutAffectingRetry() = runBlocking {
        MockWebServer().use { server ->
            server.enqueue(MockResponse().setSocketPolicy(SocketPolicy.NO_RESPONSE))
            server.enqueue(MockResponse().setBody("retry"))
            val request = Request.Builder().url(server.url("/video")).build()
            val base = OkHttpClient.Builder().readTimeout(30, TimeUnit.SECONDS).build()
            val first = EmbedRequests(base)
            val pending = async(Dispatchers.IO) {
                assertFailsWith<IOException> { first.client.newCall(request).execute().close() }
                Unit
            }
            assertNotNull(server.takeRequest(5, TimeUnit.SECONDS))
            first.close()
            withTimeout(5_000) { pending.await() }
            assertFailsWith<IOException> { first.client.newCall(request).execute().close() }
            EmbedRequests(base).use { retry ->
                retry.client.newCall(request).execute().use { assertEquals("retry", it.body?.string()) }
            }
            assertEquals(2, server.requestCount)
        }
    }
}
