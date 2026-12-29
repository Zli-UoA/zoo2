package zoo.android

import io.ktor.client.HttpClient
import io.ktor.client.engine.mock.MockEngine
import io.ktor.client.engine.mock.respond
import io.ktor.client.engine.okhttp.OkHttp
import io.ktor.http.HttpStatusCode
import java.io.IOException
import java.net.ConnectException
import kotlin.test.Test
import kotlin.test.assertContains
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertTrue
import kotlinx.coroutines.test.runTest
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.SocketPolicy

class ZooLoginUserTest {
    @Test
    fun wrappedConnectionFailureShowsDestinationAndExceptionTypes() = runTest {
        val http = HttpClient(MockEngine {
            throw IOException("private diagnostic", ConnectException("private host details"))
        })
        try {
            val failure = assertFailsWith<LoginFailure> {
                fetchZooLoginUser(http, "https://zoo.example", emptyMap()) { error("unexpected logout") }
            }
            val message = loginDiagnosticLog(listOf(LoginStage.Restore, LoginStage.ZooApi), failure)
            assertContains(message, "GET https://zoo.example/api/users/me")
            assertContains(message, "HTTP 応答を受信できませんでした")
            assertContains(message, "エラー分類: CONNECTION")
            assertContains(message, "IOException → ConnectException")
            assertFalse(message.contains("private"))
        } finally {
            http.close()
        }
    }

    @Test
    fun interruptedResponseBodyRetainsHttpStatusAndIoClassification() = runTest {
        MockWebServer().use { server ->
            server.enqueue(
                MockResponse().setBody("""{"id":"private response"}""")
                    .setSocketPolicy(SocketPolicy.DISCONNECT_DURING_RESPONSE_BODY),
            )
            val http = HttpClient(OkHttp)
            try {
                val failure = assertFailsWith<ZooLoginApiFailure> {
                    fetchZooLoginUser(http, server.url("/").toString(), emptyMap()) { error("unexpected logout") }
                }
                val message = loginDiagnosticLog(listOf(LoginStage.ZooApi), failure)
                assertContains(message, "エラー分類: IO · HTTP 200")
                assertContains(message, "HTTP 応答の読み取りに失敗しました")
                assertFalse(message.contains("HTTP 応答を受信できませんでした"))
                assertFalse(message.contains("private response"))
            } finally {
                http.close()
            }
        }
    }

    @Test
    fun onlyAConfirmedAuthenticationFailureClearsTheLoginAndWithdrawsTheStartupDisplay() = runTest {
        for (status in listOf(HttpStatusCode.Unauthorized, HttpStatusCode.Forbidden, HttpStatusCode.ServiceUnavailable)) {
            val http = HttpClient(MockEngine { respond("private response", status) })
            try {
                var cleared = false
                val failure = assertFailsWith<ZooLoginApiFailure> {
                    fetchZooLoginUser(http, "https://zoo.example", emptyMap()) { cleared = true }
                }
                assertEquals(status != HttpStatusCode.ServiceUnavailable, cleared)
                assertEquals(cleared, failure.requiresLogin)
                val message = loginDiagnosticLog(listOf(LoginStage.Restore, LoginStage.ZooApi), failure)
                assertContains(message, "HTTP ${status.value}")
                assertFalse(message.contains("private response"))
            } finally {
                http.close()
            }
        }
    }

    @Test
    fun invalidSuccessResponseShowsHttpStatusWithoutResponseBody() = runTest {
        val http = HttpClient(MockEngine { respond("<html>private response</html>") })
        try {
            val failure = assertFailsWith<LoginFailure> {
                fetchZooLoginUser(http, "https://zoo.example", emptyMap()) { error("unexpected logout") }
            }
            assertContains(loginDiagnosticLog(listOf(LoginStage.Restore, LoginStage.ZooApi), failure), "HTTP 200")
            assertContains(loginDiagnosticLog(listOf(LoginStage.Restore, LoginStage.ZooApi), failure), "JSON")
            assertFalse(loginDiagnosticLog(listOf(LoginStage.Restore, LoginStage.ZooApi), failure).contains("private response"))
        } finally {
            http.close()
        }
    }
}
