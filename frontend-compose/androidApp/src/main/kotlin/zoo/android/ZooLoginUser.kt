package zoo.android

import io.ktor.client.HttpClient
import io.ktor.client.request.get
import io.ktor.client.request.headers
import io.ktor.client.statement.bodyAsText
import java.io.IOException
import kotlinx.coroutines.CancellationException
import kotlinx.serialization.SerializationException
import kotlinx.serialization.json.JsonObject
import zoo.Row
import zoo.endpoint
import zoo.json
import zoo.text

internal enum class ZooLoginResponseProblem(val label: String) {
    InvalidJson("ユーザー情報の応答が JSON オブジェクトではありません。"),
    MissingUserId("ユーザー情報の応答に ID がありません。"),
}

internal class ZooLoginApiFailure(
    val endpoint: String,
    val status: Int? = null,
    val responseProblem: ZooLoginResponseProblem? = null,
    cause: IOException? = null,
) : LoginFailure(
    when {
        cause != null -> loginNetworkMessage(cause, captivePortal = false) ?: "Zoo API と通信できませんでした。"
        responseProblem != null -> responseProblem.label
        else -> "Zoo に接続できません (HTTP $status)"
    },
    cause = cause,
)

internal suspend fun fetchZooLoginUser(
    http: HttpClient,
    base: String,
    authHeaders: Map<String, String>,
    onUnauthorized: () -> Unit,
): Row {
    // The caller has validated base as an HTTPS origin.
    val url = endpoint(base, "/api/users/me")
    val response = try {
        http.get(url) {
            headers { authHeaders.forEach { (key, value) -> append(key, value) } }
        }
    } catch (failure: IOException) {
        throw zooTransportFailure(url, failure)
    }

    val status = response.status.value
    if (status !in 200..299) {
        if (status == 401 || status == 403) onUnauthorized()
        throw ZooLoginApiFailure(url, status)
    }
    val raw = try {
        response.bodyAsText()
    } catch (failure: IOException) {
        throw zooTransportFailure(url, failure, status)
    }
    val user = try {
        json.parseToJsonElement(raw) as? JsonObject
    } catch (_: SerializationException) {
        null
    } ?: throw ZooLoginApiFailure(url, status, ZooLoginResponseProblem.InvalidJson)
    if (user.text("id").isBlank()) {
        throw ZooLoginApiFailure(url, status, ZooLoginResponseProblem.MissingUserId)
    }
    return user
}

private fun zooTransportFailure(url: String, failure: IOException, status: Int? = null): ZooLoginApiFailure {
    generateSequence<Throwable>(failure) { it.cause }.take(8)
        .filterIsInstance<CancellationException>().firstOrNull()?.let { throw it }
    return ZooLoginApiFailure(url, status, cause = failure)
}
