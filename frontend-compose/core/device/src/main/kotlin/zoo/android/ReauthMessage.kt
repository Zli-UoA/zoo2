package zoo.android

import io.ktor.client.plugins.timeout
import zoo.crypto.ReauthException

private val reauthHttpStatus = Regex("""\(HTTP ([1-5][0-9]{2})\)""")

/**
 * [ReauthException] の文言（日本語、診断ログの HTTP 状態の取り出しにも使う）を表示言語にする。
 * ReauthException は共通コードの型なので、この画面で投げる文言ごとに対応させる。知らない文言はそのまま出す。
 */
fun reauthMessage(failure: ReauthException, text: LoginText): String {
    // ID トークンの検証の失敗は、理由の型から選ぶ（Web と同じ `auth.oidcErrors.*`）。
    when (failure.idTokenProblem) {
        ReauthException.IdTokenProblem.MALFORMED -> return text.t("auth.oidcErrors.invalid_id_token")
        ReauthException.IdTokenProblem.ISSUER_MISMATCH -> return text.t("auth.oidcErrors.id_token_issuer_mismatch")
        ReauthException.IdTokenProblem.AUDIENCE_MISMATCH -> return text.t("auth.oidcErrors.id_token_audience_mismatch")
        ReauthException.IdTokenProblem.EXPIRED -> return text.t("auth.oidcErrors.id_token_expired")
        ReauthException.IdTokenProblem.NONCE_MISMATCH -> return text.t("auth.oidcErrors.nonce_mismatch")
        null -> Unit
    }
    val message = failure.message.orEmpty()
    val status = reauthHttpStatus.find(message)?.groupValues?.get(1).orEmpty()
    return when {
        message == "この IdP は認可コードフローに対応していません" -> text.t("android.login.reauth.noAuthorizationEndpoint")
        message == "ブラウザーを開けません" -> text.t("android.login.reauth.browserUnavailable")
        message == "認証が時間内に終わりませんでした" -> text.t("android.login.reauth.timeout")
        message == "認証が取り消されました" -> text.t("android.login.reauth.cancelled")
        message == "issuer が一致しません" -> text.t("android.login.issuerMismatch")
        message == "トークンエンドポイントがありません" -> text.t("android.login.reauth.noTokenEndpoint")
        message == "認証の戻り先を確認できませんでした" -> text.t("android.login.reauth.invalidCallback")
        message == "認証の戻り先をブラウザーで検証できませんでした" -> text.t("android.login.reauth.callbackVerificationFailed")
        message.startsWith("ID トークンを受け取れませんでした") -> text.t("android.login.reauth.noIdToken", "status" to status)
        message.startsWith("認証先の設定を取得できません") -> text.t("android.login.discoveryFailed", "status" to status)
        else -> message
    }
}
