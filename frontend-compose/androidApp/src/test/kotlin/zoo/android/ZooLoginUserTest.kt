package zoo.android

import io.ktor.client.HttpClient
import io.ktor.client.engine.mock.MockEngine
import io.ktor.client.engine.mock.respond
import io.ktor.http.HttpStatusCode
import java.io.IOException
import java.net.ConnectException
import kotlin.test.Test
import kotlin.test.assertContains
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertTrue
import kotlinx.coroutines.test.runTest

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
    fun unauthorizedResponseShowsHttpStatusAndClearsSavedAuthentication() = runTest {
        val http = HttpClient(MockEngine {
            respond("private response", HttpStatusCode.Unauthorized)
        })
        try {
            var cleared = false
            val failure = assertFailsWith<LoginFailure> {
                fetchZooLoginUser(http, "https://zoo.example", emptyMap()) { cleared = true }
            }
            assertTrue(cleared)
            assertContains(loginDiagnosticLog(listOf(LoginStage.Restore, LoginStage.ZooApi), failure), "HTTP 401")
            assertFalse(loginDiagnosticLog(listOf(LoginStage.Restore, LoginStage.ZooApi), failure).contains("private response"))
        } finally {
            http.close()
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
