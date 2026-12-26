package zoo

import java.io.IOException
import java.util.concurrent.TimeUnit
import kotlin.test.*
import kotlinx.coroutines.*
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Protocol
import okhttp3.Response
import okhttp3.ResponseBody.Companion.toResponseBody
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.SocketPolicy

class EmbedRequestsTest {
    @Test fun redirectChainStopsBeforeAnInternalOrZooDestination() {
        val policy = EmbedPolicy("https://zoo.example.org")
        for (destination in listOf("https://127.0.0.1/", "//zoo.example.org/image", "http://video.example.org/image")) {
            val visited = mutableListOf<String>()
            val base = OkHttpClient.Builder().addInterceptor { chain ->
                val request = chain.request()
                visited.add(request.url.toString())
                val location = if (visited.size == 1) "/second" else destination
                Response.Builder().request(request).protocol(Protocol.HTTP_1_1).code(302).message("Found")
                    .header("Location", location).body("".toResponseBody()).build()
            }.build()
            EmbedRequests(base).use {
                assertNull(policy.fetch(it, "https://video.example.org/image", "GET", emptyMap()))
            }
            assertEquals(listOf("https://video.example.org/image", "https://video.example.org/second"), visited)
        }
    }

    @Test fun onlyForwardsTheNicoPayloadWithoutCredentialsOrInternalParameters() {
        val policy = EmbedPolicy("https://zoo.example.org")
        val api = "https://nvapi.nicovideo.jp/play"
        val headers = mapOf("Origin" to "https://embed.nicovideo.jp", "Content-Type" to "application/json; zoo-body=e30=",
            "Authorization" to "dummy", "Cookie" to "dummy")
        val base = OkHttpClient.Builder().addInterceptor { chain ->
            val request = chain.request()
            assertNull(request.header("Authorization"))
            assertNull(request.header("Cookie"))
            assertEquals("application/json", request.header("Content-Type"))
            val bytes = okio.Buffer()
            checkNotNull(request.body).writeTo(bytes)
            assertEquals("{}", bytes.readUtf8())
            Response.Builder().request(request).protocol(Protocol.HTTP_1_1).code(200).message("OK")
                .body("".toResponseBody()).build()
        }.build()
        EmbedRequests(base).use {
            assertNull(policy.fetch(it, api, "POST", headers - "Origin"))
            assertNull(policy.fetch(it, api, "POST", headers - "Content-Type"))
            assertNull(policy.fetch(it, "https://other.example.org", "POST", headers))
            assertNotNull(policy.fetch(it, api, "POST", headers)).close()
        }
    }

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
