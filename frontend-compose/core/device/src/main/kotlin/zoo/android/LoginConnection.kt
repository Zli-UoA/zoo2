package zoo.android

import io.ktor.http.*
import zoo.*

data class LoginConnection(
    val base: String,
    val issuer: String,
    val client: String,
    val resource: String,
) {
    companion object {
        val Default = LoginConnection(
            base = "https://zli.chat",
            issuer = "https://account.zli.works/api/auth",
            client = "129d96c7c57d46729fe5ee31ff95e7fc",
            resource = "https://zli.chat/api",
        )
    }

    fun validate() {
        val server = Url(base)
        if (!(
            server.protocol == URLProtocol.HTTPS &&
                server.user.isNullOrEmpty() && server.password.isNullOrEmpty() &&
                server.encodedPath in listOf("", "/") &&
                server.parameters.isEmpty() && server.fragment.isEmpty()
        )) throw LoginSettingsInvalid("サーバーには HTTPS の origin URL を指定してください") { it.t("android.login.serverHttps") }
        val provider = Url(issuer)
        if (!(
            provider.protocol == URLProtocol.HTTPS &&
                provider.user.isNullOrEmpty() && provider.password.isNullOrEmpty() &&
                provider.parameters.isEmpty() && provider.fragment.isEmpty()
        )) throw LoginSettingsInvalid("認証先は HTTPS の issuer URL を指定してください") { it.t("android.login.issuerUrlHttps") }
        if (client.isBlank()) throw LoginSettingsInvalid("Public client ID を指定してください") { it.t("android.login.clientRequired") }
    }
}
