package zoo.android

import java.io.IOException
import zoo.endpoint
import zoo.text

/** [label] は診断ログに残す日本語。画面には [text] で表示言語の文言を出す。 */
enum class ZooLoginResponseProblem(val label: String) {
    InvalidJson("ユーザー情報の応答が JSON オブジェクトではありません。"),
    MissingUserId("ユーザー情報の応答に ID がありません。");

    fun text(text: LoginText): String = when (this) {
        InvalidJson -> text.t("android.login.userResponseNotJson")
        MissingUserId -> text.t("android.login.userResponseMissingId")
    }
}

class ZooLoginApiFailure(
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
    requiresLogin = status == 401 || status == 403,
    cause = cause,
    display = { text ->
        when {
            cause != null -> loginNetworkText(cause, captivePortal = false, text) ?: text.t("android.login.zooApiUnreachable")
            responseProblem != null -> responseProblem.text(text)
            else -> text.t("android.login.zooApiFailed", "status" to "$status")
        }
    },
)
