package zoo.android

import io.ktor.client.network.sockets.ConnectTimeoutException
import io.ktor.client.plugins.HttpRequestTimeoutException
import java.io.IOException
import java.net.ConnectException
import java.net.NoRouteToHostException
import java.net.SocketException
import java.net.SocketTimeoutException
import java.net.UnknownHostException
import java.security.cert.CertificateException
import javax.net.ssl.SSLException
import javax.net.ssl.SSLHandshakeException
import javax.net.ssl.SSLPeerUnverifiedException
import zoo.crypto.ReauthException

internal enum class LoginStage(val label: String) {
    Network("ネットワークの確認"),
    Configuration("接続先設定の確認"),
    SavedSession("保存済みセッションの読み込み"),
    Discovery("認証先の設定取得"),
    OpenBrowser("ブラウザーの起動"),
    BrowserCallback("ブラウザーからの復帰"),
    Exchange("認証結果の交換と検証"),
    Restore("保存済み認証の更新"),
    ZooApi("Zoo APIへの接続"),
    Session("アプリのセッション初期化"),
}

internal enum class LoginNetworkIssue(val label: String) {
    Dns("DNS"),
    Certificate("TLS"),
    Timeout("TIMEOUT"),
    Connection("CONNECTION"),
    Io("IO"),
}

internal fun loginNetworkIssue(failure: Throwable): LoginNetworkIssue? {
    var fallback: LoginNetworkIssue? = null
    for (cause in generateSequence(failure) { it.cause }.take(8)) {
        when (cause) {
            is UnknownHostException -> return LoginNetworkIssue.Dns
            is SSLException -> return LoginNetworkIssue.Certificate
            is ConnectTimeoutException, is HttpRequestTimeoutException, is SocketTimeoutException ->
                return LoginNetworkIssue.Timeout
            is ConnectException, is NoRouteToHostException -> return LoginNetworkIssue.Connection
            is IOException -> fallback = LoginNetworkIssue.Io
        }
    }
    return fallback
}

private val httpStatus = Regex("""\(HTTP ([1-5][0-9]{2})\)""")

/** Keep diagnostics shareable by limiting them to the Zoo endpoint and known error details. */
internal fun loginDiagnosticLog(stages: List<LoginStage>, failure: Throwable): String {
    val network = loginNetworkIssue(failure)
    val category = when {
        failure is LoginFailure && failure.message == wifiSignInMessage -> "WIFI_SIGN_IN_REQUIRED"
        failure is ReauthException -> failure.reason.name
        network != null -> network.label
        failure is LoginFailure -> "LOGIN_FAILURE"
        failure is IllegalArgumentException -> "INVALID_RESPONSE_OR_SETTINGS"
        else -> "UNEXPECTED"
    }
    val status = when (failure) {
        is ZooLoginApiFailure -> failure.status?.toString()
        is LoginFailure, is ReauthException -> httpStatus.find(failure.message.orEmpty())?.groupValues?.get(1)
        else -> null
    }
    val codes = if (status == null) category else "$category · HTTP $status"
    return buildString {
        stages.forEachIndexed { index, stage ->
            appendLine("${index + 1}. ${stage.label} — ${if (index == stages.lastIndex) "失敗" else "完了"}")
        }
        append("エラー分類: $codes")
        if (failure is ZooLoginApiFailure) {
            append("\nリクエスト: GET ${failure.endpoint}")
            if (failure.status == null) append("\nHTTP 応答を受信できませんでした。")
            if (failure.cause != null) {
                if (failure.status != null) append("\nHTTP 応答の読み取りに失敗しました。")
                val exceptions = generateSequence(failure.cause) { it.cause }.take(8)
                    .mapNotNull(::knownNetworkExceptionName).distinct().joinToString(" → ")
                if (exceptions.isNotEmpty()) append("\n通信例外: $exceptions")
            } else if (failure.responseProblem != null) {
                append("\n${failure.responseProblem.label}")
            }
        }
    }
}

private fun knownNetworkExceptionName(failure: Throwable): String? =
    when (failure) {
        is UnknownHostException -> "UnknownHostException"
        is SSLHandshakeException -> "SSLHandshakeException"
        is SSLPeerUnverifiedException -> "SSLPeerUnverifiedException"
        is SSLException -> "SSLException"
        is CertificateException -> "CertificateException"
        is ConnectTimeoutException -> "ConnectTimeoutException"
        is HttpRequestTimeoutException -> "HttpRequestTimeoutException"
        is SocketTimeoutException -> "SocketTimeoutException"
        is NoRouteToHostException -> "NoRouteToHostException"
        is ConnectException -> "ConnectException"
        is SocketException -> "SocketException"
        is IOException -> "IOException"
        else -> null
    }
