package zoo.android

import io.ktor.client.HttpClient
import io.ktor.client.plugins.HttpTimeout
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.Proxy
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlinx.coroutines.runBlocking
import okhttp3.Call
import okhttp3.Dns
import okhttp3.EventListener
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.tls.HandshakeCertificates
import okhttp3.tls.HeldCertificate
import zoo.text

class OidcDiscoveryTest {
    @Test
    fun discoveryUsesIpv4AfterIpv6RefusesTheConnection() = runBlocking {
        val address = InetAddress.getByName("127.0.0.1")
        val unavailable = InetAddress.getByName("::1")
        val certificate = HeldCertificate.Builder()
            .commonName("localhost").addSubjectAlternativeName("localhost").build()
        val serverTls = HandshakeCertificates.Builder().heldCertificate(certificate).build()
        val clientTls = HandshakeCertificates.Builder().addTrustedCertificate(certificate.certificate).build()
        MockWebServer().use { server ->
            server.useHttps(serverTls.sslSocketFactory(), false)
            server.start(address, 0)
            val issuer = "https://localhost:${server.port}"
            server.enqueue(MockResponse().setBody("""{"issuer":"$issuer"}"""))

            val attempts = java.util.concurrent.CopyOnWriteArrayList<InetAddress>()
            val engine = SessionHttpEngine {
                proxy(Proxy.NO_PROXY)
                dns(object : Dns {
                    override fun lookup(hostname: String) = listOf(unavailable, address)
                })
                eventListener(object : EventListener() {
                    override fun connectStart(call: Call, inetSocketAddress: InetSocketAddress, proxy: Proxy) {
                        attempts.add(inetSocketAddress.address)
                    }
                })
                sslSocketFactory(clientTls.sslSocketFactory(), clientTls.trustManager)
            }
            try {
                HttpClient(engine) { install(HttpTimeout) }.use { http ->
                    assertEquals(issuer, readOidcDiscovery(http, issuer).text("issuer"))
                }
                assertEquals(listOf(unavailable, address), attempts)
                assertEquals(1, server.requestCount)
                assertEquals("/.well-known/openid-configuration", server.takeRequest().path)
            } finally {
                engine.close()
            }
        }
    }
}
