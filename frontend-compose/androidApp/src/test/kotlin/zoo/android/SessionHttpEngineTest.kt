package zoo.android

import io.ktor.client.HttpClient
import io.ktor.client.plugins.HttpTimeout
import io.ktor.client.plugins.timeout
import io.ktor.client.request.get
import io.ktor.client.request.post
import io.ktor.client.statement.bodyAsText
import io.ktor.http.HttpProtocolVersion
import java.net.ConnectException
import java.net.InetAddress
import java.net.Proxy
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertNotNull
import kotlin.test.assertFalse
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import kotlinx.coroutines.withContext
import okhttp3.mockwebserver.Dispatcher
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.RecordedRequest
import okhttp3.mockwebserver.SocketPolicy
import okhttp3.tls.HandshakeCertificates
import okhttp3.tls.HeldCertificate
import zoo.text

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
    fun loginUserLookupFallsBackToAnotherAddressWhileTokenPostDoesNot() = runBlocking {
        val unavailableAddress = InetAddress.getByAddress(byteArrayOf(127, 0, 0, 2))
        val workingAddress = InetAddress.getByAddress(byteArrayOf(127, 0, 0, 1))
        MockWebServer().use { server ->
            server.start(workingAddress, 0)
            server.enqueue(MockResponse().setBody("""{"id":"zoo-user"}"""))
            val base = "http://zoo.example:${server.port}"
            val engine = SessionHttpEngine {
                proxy(Proxy.NO_PROXY)
                dns(object : okhttp3.Dns {
                    override fun lookup(hostname: String) = listOf(unavailableAddress, workingAddress)
                })
                retryOnConnectionFailure(false)
            }
            val http = HttpClient(engine)
            try {
                assertFailsWith<ConnectException> { http.post("$base/token") }
                assertEquals(0, server.requestCount)

                val user = fetchZooLoginUser(http, base, emptyMap()) { error("unexpected logout") }
                assertEquals("zoo-user", user.text("id"))
                assertEquals("/api/users/me", server.takeRequest(1, TimeUnit.SECONDS)?.path)
                assertEquals(1, server.requestCount)
            } finally {
                http.close()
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
        val certificate = HeldCertificate.Builder()
            .commonName("localhost").addSubjectAlternativeName("localhost").build()
        val serverTls = HandshakeCertificates.Builder().heldCertificate(certificate).build()
        val clientTls = HandshakeCertificates.Builder().addTrustedCertificate(certificate.certificate).build()
        val clientSocketFactory = clientTls.sslSocketFactory()
        val release = CountDownLatch(1)
        MockWebServer().use { server ->
            server.useHttps(serverTls.sslSocketFactory(), false)
            server.dispatcher = object : Dispatcher() {
                override fun dispatch(request: RecordedRequest): MockResponse {
                    if (request.path == "/in-flight" && !release.await(10, TimeUnit.SECONDS)) {
                        return MockResponse().setResponseCode(500)
                    }
                    return MockResponse().setBody(request.path.orEmpty())
                }
            }
            val engine = SessionHttpEngine {
                sslSocketFactory(clientSocketFactory, clientTls.trustManager)
            }
            val http = HttpClient(engine)
            try {
                val livePath = "/api/shapes/messages?live=true"
                assertEquals(livePath, http.get(server.url(livePath).toString()).bodyAsText())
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
