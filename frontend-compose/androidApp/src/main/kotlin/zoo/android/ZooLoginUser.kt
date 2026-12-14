package zoo.android

import io.ktor.client.HttpClient
import io.ktor.client.request.prepareGet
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

/** [label] は診断ログに残す日本語。画面には [text] で表示言語の文言を出す。 */
internal enum class ZooLoginResponseProblem(val label: String) {
    InvalidJson("ユーザー情報の応答が JSON オブジェクトではありません。"),
    MissingUserId("ユーザー情報の応答に ID がありません。");

    fun text(text: LoginText): String = when (this) {
        InvalidJson -> text.t("android.login.userResponseNotJson")
        MissingUserId -> text.t("android.login.userResponseMissingId")
    }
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
    display = { text ->
        when {
            cause != null -> loginNetworkText(cause, captivePortal = false, text) ?: text.t("android.login.zooApiUnreachable")
            responseProblem != null -> responseProblem.text(text)
            else -> text.t("android.login.zooApiFailed", "status" to "$status")
        }
    },
)

internal suspend fun fetchZooLoginUser(
    http: HttpClient,
    base: String,
    authHeaders: Map<String, String>,
    onUnauthorized: () -> Unit,
): Row {
    // The caller has validated base as an HTTPS origin.
    val url = endpoint(base, "/api/users/me")
    var receivedStatus: Int? = null
    return try {
        http.prepareGet(url) {
            attributes.put(ZooLoginRouteFallback, Unit)
            headers { authHeaders.forEach { (key, value) -> append(key, value) } }
        }.execute { response ->
            val status = response.status.value
            receivedStatus = status
            if (status !in 200..299) throw ZooLoginApiFailure(url, status)

            val raw = response.bodyAsText()
            val user = try {
                json.parseToJsonElement(raw) as? JsonObject
            } catch (_: SerializationException) {
                null
            } ?: throw ZooLoginApiFailure(url, status, ZooLoginResponseProblem.InvalidJson)
            if (user.text("id").isBlank()) {
                throw ZooLoginApiFailure(url, status, ZooLoginResponseProblem.MissingUserId)
            }
            user
        }
    } catch (failure: ZooLoginApiFailure) {
        if (failure.status == 401 || failure.status == 403) onUnauthorized()
        throw failure
    } catch (failure: IOException) {
        throw zooTransportFailure(url, failure, receivedStatus)
    }
}

private fun zooTransportFailure(url: String, failure: IOException, status: Int? = null): ZooLoginApiFailure {
    generateSequence<Throwable>(failure) { it.cause }.take(8)
        .filterIsInstance<CancellationException>().firstOrNull()?.let { throw it }
    return ZooLoginApiFailure(url, status, cause = failure)
}
