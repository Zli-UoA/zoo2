package zoo.android

import io.ktor.client.HttpClient
import io.ktor.client.plugins.HttpTimeout
import io.ktor.client.plugins.timeout
import io.ktor.client.request.get
import io.ktor.client.statement.bodyAsText
import io.ktor.http.HttpProtocolVersion
import io.ktor.http.parameters
import java.io.IOException
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.Proxy
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertNull
import kotlin.test.assertNotNull
import kotlin.test.assertFalse
import kotlin.test.assertTrue
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import kotlinx.coroutines.withContext
import okhttp3.Call
import okhttp3.EventListener
import okhttp3.Protocol
import okhttp3.mockwebserver.Dispatcher
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.RecordedRequest
import okhttp3.mockwebserver.SocketPolicy
import zoo.text
import zoo.KeywordChange
import zoo.NotificationKeyword
import zoo.NotificationKeywordRpc
import jp.zli.zoo.rpc.keywords.v1.GetNotificationKeywordsResponse
import jp.zli.zoo.rpc.keywords.v1.UpdateNotificationKeywordRequest
import jp.zli.zoo.rpc.keywords.v1.UpdateNotificationKeywordResponse
import jp.zli.zoo.rpc.keywords.v1.NotificationKeyword as RpcKeyword

class SessionHttpEngineTest {
    @Test
    fun bootstrapUsesBinaryConnectWithSessionCredentials() = runBlocking {
        MockWebServer().use { server ->
            val user = jp.zli.zoo.rpc.session.v1.SessionUser.newBuilder().setId("alice")
            val bytes = jp.zli.zoo.rpc.session.v1.GetBootstrapResponse.newBuilder().setSelf(user)
                .build().toByteArray()
            server.enqueue(MockResponse()
                .addHeader("Content-Type", "application/proto")
                .setBody(okio.Buffer().write(bytes)))
            val engine = SessionHttpEngine {}
            try {
                val response = engine.getBootstrap(
                    server.url("/").toString(),
                    mapOf("Authorization" to "Bearer test-token"),
                )
                assertEquals("alice", response.success { it.message.self.id })
                val request = assertNotNull(server.takeRequest(5, TimeUnit.SECONDS))
                assertEquals("POST", request.method)
                assertEquals("/api/rpc/zoo.session.v1.SessionService/GetBootstrap", request.path)
                assertEquals("Bearer test-token", request.getHeader("Authorization"))
                assertEquals("application/proto", request.getHeader("Content-Type"))
            } finally {
                engine.close()
            }
        }
    }

    @Test
    fun keywordPermissionFailureIsDifferentFromANetworkFailure() = runBlocking {
        MockWebServer().use { server ->
            server.enqueue(MockResponse().setResponseCode(403).addHeader("Content-Type", "application/json")
                .setBody("""{"code":"permission_denied","message":"forbidden"}"""))
            val engine = SessionHttpEngine()
            try {
                val denied = assertFailsWith<zoo.ApiException> {
                    engine.notificationKeywords(server.url("/").toString(), emptyMap(), null)
                }
                assertEquals(403, denied.status)
            } finally { engine.close() }
        }
    }

    @Test
    fun keywordEditsUseTheCurrentPoolAndSendOnlyTheChangedWord() = runBlocking {
        MockWebServer().use { server ->
            val engine = SessionHttpEngine()
            HttpClient(engine).use { http ->
                val rpc: NotificationKeywordRpc = engine
                val base = server.url("/").toString()
                val auth = mapOf("Authorization" to "Bearer test-token")
                val word = NotificationKeyword("勉強会", true)
                val wire = RpcKeyword.newBuilder().setKeyword(word.word).setInAppOnly(true).build()
                fun respond(bytes: ByteArray) = server.enqueue(MockResponse()
                    .addHeader("Content-Type", "application/proto").setBody(okio.Buffer().write(bytes)))
                fun request(method: String): RecordedRequest {
                    val sent = assertNotNull(server.takeRequest(5, TimeUnit.SECONDS))
                    assertEquals("/api/rpc/zoo.keywords.v1.KeywordService/$method", sent.path)
                    assertEquals("Bearer test-token", sent.getHeader("Authorization"))
                    assertEquals("application/proto", sent.getHeader("Content-Type"))
                    return sent
                }
                suspend fun update(change: KeywordChange, saved: RpcKeyword?): UpdateNotificationKeywordRequest {
                    val response = UpdateNotificationKeywordResponse.newBuilder()
                    saved?.let { response.addKeywords(it) }
                    respond(response.build().toByteArray())
                    val result = rpc.notificationKeywords(base, auth, change)
                    assertEquals(saved?.let { listOf(NotificationKeyword(it.keyword, it.inAppOnly)) }.orEmpty(), result)
                    return UpdateNotificationKeywordRequest.parseFrom(request("UpdateNotificationKeyword").body.readByteArray())
                }
                try {
                    respond(GetNotificationKeywordsResponse.getDefaultInstance().toByteArray())
                    assertTrue(http.engine === engine)
                    assertTrue(rpc.notificationKeywords(base, auth, null).isEmpty())
                    request("GetNotificationKeywords")
                    assertEquals(wire, update(KeywordChange.Add(word), wire).add)
                    engine.reconnect()
                    val changed = wire.toBuilder().setInAppOnly(false).build()
                    assertEquals(changed, update(KeywordChange.SetDelivery(word.copy(inAppOnly = false)), changed).setDelivery)
                    assertEquals(word.word, update(KeywordChange.Remove(word.word), null).remove)
                    assertEquals(4, server.requestCount)
                } finally {
                    engine.close()
                }
            }
        }
    }

    private fun withLoginServer(test: suspend (MockWebServer, HttpClient, String) -> Unit) = runBlocking {
        MockWebServer().use { server ->
            val engine = SessionHttpEngine()
            try {
                HttpClient(engine) { install(HttpTimeout) }.use { http ->
                    test(server, http, server.url("/").toString().trimEnd('/'))
                }
            } finally {
                engine.close()
            }
        }
    }

    @Test
    fun loginReadsRetryOnceAfterRequestTimeout() = withLoginServer { server, http, base ->
        server.enqueue(MockResponse().setResponseCode(408))
        server.enqueue(MockResponse().setBody("""{"issuer":"$base"}"""))
        server.enqueue(MockResponse().setResponseCode(408))
        server.enqueue(MockResponse().setBody("""{"id":"alice"}"""))

        assertEquals(base, readOidcDiscovery(http, base).text("issuer"))
        val user = fetchZooLoginUser(http, base, mapOf("Authorization" to "Bearer test")) {
            error("unexpected logout")
        }
        assertEquals("alice", user.text("id"))
        assertEquals(4, server.requestCount)
        repeat(2) { assertEquals("/.well-known/openid-configuration", server.takeRequest().path) }
        repeat(2) {
            val request = server.takeRequest()
            assertEquals("/api/users/me", request.path)
            assertEquals("Bearer test", request.getHeader("Authorization"))
        }
    }

    @Test
    fun loginReadStopsAfterSecondTimeoutAndRespectsRetryAfter() = withLoginServer { server, http, base ->
        repeat(2) { server.enqueue(MockResponse().setResponseCode(408)) }
        server.enqueue(MockResponse().setResponseCode(408).addHeader("Retry-After", "60"))
        server.enqueue(MockResponse().setBody("""{"id":"unexpected retry"}"""))

        for (expectedCount in listOf(2, 3)) {
            val failure = assertFailsWith<ZooLoginApiFailure> {
                fetchZooLoginUser(http, base, emptyMap()) { error("unexpected logout") }
            }
            assertEquals(408, failure.status)
            assertEquals(expectedCount, server.requestCount)
        }
    }

    @Test
    fun ordinaryReadsAndTokenPostsDoNotRetryRequestTimeout() = withLoginServer { server, http, base ->
        repeat(4) { server.enqueue(MockResponse().setResponseCode(408)) }
        assertEquals(408, http.get("$base/api/users/me").status.value)
        val response = http.submitTokenForm("$base/token", parameters {
            append("grant_type", "refresh_token")
        })
        assertEquals(408, response.status.value)
        assertEquals(2, server.requestCount)
    }

    @Test
    fun loginUserLookupFallsBackToAnotherAddress() = runBlocking {
        val ipv4 = InetAddress.getByName("127.0.0.1")
        MockWebServer().use { server ->
            server.start(ipv4, 0)
            server.enqueue(MockResponse().setBody("""{"id":"zoo-user"}"""))
            val engine = SessionHttpEngine {
                proxy(Proxy.NO_PROXY)
                dns(object : okhttp3.Dns {
                    override fun lookup(hostname: String) = listOf(InetAddress.getByName("::1"), ipv4)
                })
            }
            try {
                HttpClient(engine).use { http ->
                    val user = fetchZooLoginUser(http, "http://zoo.example:${server.port}", emptyMap()) {
                        error("unexpected logout")
                    }
                    assertEquals("zoo-user", user.text("id"))
                    assertEquals(1, server.requestCount)
                    assertEquals("/api/users/me", server.takeRequest().path)
                }
            } finally {
                engine.close()
            }
        }
    }

    @Test
    fun tokenPostUsesIpv4WhileIpv6IsStillConnecting() = runBlocking {
        val ipv6 = InetAddress.getByName("::1")
        val ipv4 = InetAddress.getByName("127.0.0.1")
        val ipv6Started = CountDownLatch(1)
        val release = CountDownLatch(1)
        MockWebServer().use { server ->
            server.start(ipv4, 0)
            server.enqueue(MockResponse().setBody("ok"))
            val engine = SessionHttpEngine {
                proxy(Proxy.NO_PROXY)
                dns(object : okhttp3.Dns {
                    override fun lookup(hostname: String) = listOf(ipv6, ipv4)
                })
                eventListener(object : EventListener() {
                    override fun connectStart(call: Call, inetSocketAddress: InetSocketAddress, proxy: Proxy) {
                        if (inetSocketAddress.address == ipv6) {
                            ipv6Started.countDown()
                            release.await(10, TimeUnit.SECONDS)
                        }
                    }
                })
            }
            try {
                HttpClient(engine).use { http ->
                    val response = withTimeout(5_000) {
                        http.submitTokenForm("http://id.example:${server.port}/token", parameters {
                            append("grant_type", "authorization_code")
                        })
                    }
                    assertEquals("ok", response.bodyAsText())
                    assertEquals(0L, ipv6Started.count)
                    assertEquals(1, server.requestCount)
                    assertEquals("POST", server.takeRequest().method)
                }
            } finally {
                release.countDown()
                engine.close()
            }
        }
    }

    @Test
    fun authorizationCodeIsNotReplayedWhenServerRequestsImmediateRetry() = runBlocking {
        MockWebServer().use { server ->
            server.enqueue(MockResponse().setResponseCode(503).addHeader("Retry-After", "0"))
            server.enqueue(MockResponse().setBody("unexpected replay"))
            val engine = SessionHttpEngine()
            try {
                HttpClient(engine).use { http ->
                    val response = http.submitTokenForm(server.url("/custom/token").toString(), parameters {
                        append("grant_type", "authorization_code")
                        append("code", "once")
                    })
                    assertEquals(1, server.requestCount)
                    assertEquals(503, response.status.value)
                    val request = server.takeRequest()
                    assertEquals("grant_type=authorization_code&code=once", request.body.readUtf8())
                    assertNull(request.getHeader("X-Zoo-Token-Form"))
                }
            } finally {
                engine.close()
            }
        }
    }

    @Test
    fun refreshIsNotReplayedAfterDisconnectFollowingRequest() = runBlocking {
        MockWebServer().use { server ->
            server.enqueue(MockResponse().setSocketPolicy(SocketPolicy.DISCONNECT_AFTER_REQUEST))
            server.enqueue(MockResponse().setBody("unexpected replay"))
            val engine = SessionHttpEngine()
            try {
                HttpClient(engine).use { http ->
                    assertFailsWith<IOException> {
                        http.submitTokenForm(server.url("/token").toString(), parameters {
                            append("grant_type", "refresh_token")
                            append("refresh_token", "once")
                        })
                    }
                    assertEquals(1, server.requestCount)
                    assertEquals("grant_type=refresh_token&refresh_token=once", server.takeRequest().body.readUtf8())
                }
            } finally {
                engine.close()
            }
        }
    }

    @Test
    fun firstPageCanStartWhileFiveLiveRequestsWaitForHeaders() = runBlocking {
        MockWebServer().use { server ->
            server.dispatcher = object : Dispatcher() {
                override fun dispatch(request: RecordedRequest): MockResponse =
                    if (request.requestUrl?.queryParameter("live") == "true") {
                        MockResponse().setSocketPolicy(SocketPolicy.NO_RESPONSE)
                    } else {
                        MockResponse().setBody("page")
                    }
            }
            val engine = SessionHttpEngine {}
            val http = HttpClient(engine) {
                install(HttpTimeout) {
                    requestTimeoutMillis = 120_000
                    socketTimeoutMillis = 90_000
                }
            }
            try {
                val live = List(5) { i -> async { http.get(server.url("/api/shapes/table-$i?live=true").toString()) } }
                repeat(5) {
                    assertNotNull(withContext(Dispatchers.IO) { server.takeRequest(5, TimeUnit.SECONDS) })
                }
                withTimeout(4_000) {
                    assertEquals("page", http.get(server.url("/api/shapes/messages?offset=now").toString()).bodyAsText())
                }
                val body = withTimeout(4_000) {
                    http.get(server.url("/api/shapes/messages?subset__limit=50").toString()) {
                        timeout {
                            requestTimeoutMillis = Long.MAX_VALUE
                            socketTimeoutMillis = 30_000
                        }
                    }.bodyAsText()
                }
                assertEquals("page", body)
                live.forEach { it.cancel() }
            } finally {
                http.close()
                engine.close()
            }
        }
    }

    @Test
    fun reconnectUsesANewHttp2ConnectionWhileAnOldRequestFinishes() = runBlocking {
        // Robolectric can leave Conscrypt 2.5.2 installed, which ignores JDK ALPN
        // settings. Use HTTP/2 directly on loopback to isolate connection reuse.
        val http2 = listOf(Protocol.H2_PRIOR_KNOWLEDGE)
        val release = CountDownLatch(1)
        MockWebServer().use { server ->
            server.protocols = http2
            server.dispatcher = object : Dispatcher() {
                override fun dispatch(request: RecordedRequest): MockResponse {
                    if (request.path == "/in-flight" && !release.await(10, TimeUnit.SECONDS)) {
                        return MockResponse().setResponseCode(500)
                    }
                    return MockResponse().setBody(request.path.orEmpty())
                }
            }
            val engine = SessionHttpEngine {
                protocols(http2)
            }
            val http = HttpClient(engine)
            try {
                val livePath = "/api/shapes/messages?live=true"
                val live = http.get(server.url(livePath).toString())
                assertEquals(HttpProtocolVersion.HTTP_2_0, live.version)
                assertEquals(livePath, live.bodyAsText())
                val liveRequest = assertNotNull(withContext(Dispatchers.IO) { server.takeRequest(5, TimeUnit.SECONDS) })
                assertEquals(0, liveRequest.sequenceNumber)
                val inFlight = async { http.get(server.url("/in-flight").toString()) }
                val first = withContext(Dispatchers.IO) { server.takeRequest(5, TimeUnit.SECONDS) }
                assertEquals(1, assertNotNull(first).sequenceNumber)

                engine.reconnect()
                val resumed = http.get(server.url("/resumed").toString())
                assertEquals(HttpProtocolVersion.HTTP_2_0, resumed.version)
                assertEquals("/resumed", resumed.bodyAsText())
                val next = assertNotNull(withContext(Dispatchers.IO) { server.takeRequest(5, TimeUnit.SECONDS) })
                assertEquals(0, next.sequenceNumber)
                assertFalse(inFlight.isCompleted)

                release.countDown()
                assertEquals("/in-flight", inFlight.await().bodyAsText())
            } finally {
                release.countDown()
                http.close()
                engine.close()
            }
        }
    }
}
