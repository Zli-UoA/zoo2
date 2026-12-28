package zoo.android

import io.ktor.client.*
import io.ktor.client.statement.*
import io.ktor.http.*
import kotlinx.serialization.json.*
import zoo.*

/** 表示言語の翻訳（`AppTranslator.t` など）。 */
class LoginText(private val translate: (String, Array<out Pair<String, String>>) -> String) {
    fun t(key: String, vararg args: Pair<String, String>): String = translate(key, args)
}

fun android.content.Context.loginText(): LoginText {
    val translator = AppTranslator(this)
    return LoginText { key, args -> translator.t(key, *args) }
}

/**
 * Only locally constructed messages are safe to show in the login screen.
 * `message` は日本語のまま（診断ログの分類と HTTP 状態の取り出し、テストに使う）。画面には [display] で表示言語の文言を出す。
 */
open class LoginFailure(
    message: String,
    val requiresLogin: Boolean = false,
    cause: Throwable? = null,
    val display: (LoginText) -> String = { message },
) : IllegalStateException(message, cause)

/** 接続先の設定や応答の形が正しくない（診断ログでは INVALID_RESPONSE_OR_SETTINGS）。表示は [display]。 */
class LoginSettingsInvalid(message: String, val display: (LoginText) -> String) : IllegalArgumentException(message)

const val wifiSignInMessage = "Wi-Fiのログインが必要です。AndroidのWi-Fi設定から接続を完了し、再試行してください。"

/** [loginNetworkMessage] の表示言語版（比較には日本語の [wifiSignInMessage] を使う）。 */
fun loginNetworkText(failure: Throwable, captivePortal: Boolean, text: LoginText): String? {
    if (captivePortal) return text.t("android.login.wifiSignIn")
    return when (loginNetworkIssue(failure)) {
        LoginNetworkIssue.Dns -> text.t("android.login.network.dns")
        LoginNetworkIssue.Certificate -> text.t("android.login.network.certificate")
        LoginNetworkIssue.Timeout -> text.t("android.login.network.timeout")
        LoginNetworkIssue.Connection, LoginNetworkIssue.Io -> text.t("android.login.network.connection")
        null -> null
    }
}

fun loginNetworkMessage(failure: Throwable, captivePortal: Boolean): String? {
    if (captivePortal) return wifiSignInMessage
    return when (loginNetworkIssue(failure)) {
        LoginNetworkIssue.Dns -> "接続先の名前を解決できません。Wi-Fiの接続状態を確認してください。"
        LoginNetworkIssue.Certificate -> "接続先の証明書を確認できません。端末の日時とWi-Fiの接続状態を確認してください。"
        LoginNetworkIssue.Timeout -> "接続先から時間内に応答がありませんでした。ネットワークを切り替えるか、再試行してください。"
        LoginNetworkIssue.Connection, LoginNetworkIssue.Io -> "接続先に接続できません。Wi-Fiの接続状態を確認してください。"
        null -> null
    }
}
