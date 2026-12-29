package zoo.android

import android.app.Activity
import android.content.ActivityNotFoundException
import android.net.Uri
import androidx.browser.auth.AuthTabIntent
import androidx.browser.customtabs.CustomTabsClient
import androidx.browser.customtabs.CustomTabsIntent
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleOwner
import io.ktor.client.HttpClient
import io.ktor.client.plugins.timeout
import io.ktor.client.statement.bodyAsText
import io.ktor.http.URLProtocol
import io.ktor.http.Url
import io.ktor.http.parameters
import java.util.concurrent.atomic.AtomicReference
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull
import zoo.crypto.ReauthCallback
import zoo.crypto.ReauthCallbacks
import zoo.crypto.ReauthException
import zoo.crypto.ReauthRequest
import zoo.crypto.validateIdToken
import zoo.json

class BrowserAuthorization(val tokenEndpoint: String, val tokens: JsonObject) {
    override fun toString(): String = "BrowserAuthorization"
}

/** OIDC authorization code flow shared by sign-in and E2EE reauthentication. */
class AndroidReauth(
    private val activity: Activity,
    private val http: HttpClient,
    private val connection: LoginConnection,
    private val launchAuthTab: (AuthTabIntent, Uri, Uri, (AuthTabIntent.AuthResult) -> Unit) -> Boolean,
    private val currentLogin: () -> Boolean,
) : Reauthentication {
    private class Pending(val request: ReauthRequest, val result: CompletableDeferred<ReauthCallback>)

    private val pending = AtomicReference<Pending?>(null)
    private var closed = false

    override fun close() {
        closed = true
        pending.getAndSet(null)?.result?.cancel()
    }

    private fun checkLogin() {
        if (closed || !currentLogin() || activity.isFinishing || activity.isDestroyed) throw CancellationException("Login changed")
    }

    /** App Links で受け取った URI を渡す。待っている再認証の `state` と合えば真。 */
    override fun deliver(uri: String): Boolean {
        if (closed || !currentLogin()) return false
        val current = pending.get() ?: return false
        val callback = ReauthCallbacks.parse(uri, current.request) ?: return false
        return current.result.complete(callback)
    }

    override suspend fun reauthenticate(): String =
        requireNotNull(authorize(forceReauth = true).tokens.text("id_token"))

    suspend fun signIn(stage: (LoginStage) -> Unit): BrowserAuthorization = authorize(forceReauth = false, stage = stage)

    private suspend fun authorize(forceReauth: Boolean, stage: (LoginStage) -> Unit = {}): BrowserAuthorization =
        withContext(Dispatchers.Main.immediate) { authorizeCurrent(forceReauth, stage) }

    private suspend fun authorizeCurrent(forceReauth: Boolean, stage: (LoginStage) -> Unit): BrowserAuthorization {
        checkLogin()
        stage(LoginStage.Discovery)
        val discovery = discover()
        checkLogin()
        // Discovery may finish while the user is in another app. Returning from an already
        // launched Auth Tab, on the other hand, can legitimately precede onStart.
        if (!activity.canLaunchAuthentication()) throw CancellationException("Window hidden")
        val request =
            ReauthRequest.create(
                authorizationEndpoint = discovery.text("authorization_endpoint")
                    ?: throw ReauthException(ReauthException.Reason.DENIED, "この IdP は認可コードフローに対応していません"),
                clientId = connection.client,
                // 接続先ではなく、manifest の App Links と同じビルド時のホストにする（独自の接続先でもアプリに戻る）。
                redirectUri = ReauthRequest.redirectUri("https://${zoo.android.data.auth.BuildConfig.REAUTH_HOST}"),
                resource = connection.resource,
                forceReauth = forceReauth,
            )
        val waiting = Pending(request, CompletableDeferred())
        check(pending.compareAndSet(null, waiting)) { "認証はすでに進行中です" }
        try {
            stage(LoginStage.OpenBrowser)
            try {
                val url = Uri.parse(request.url)
                if (!openAuthTab(url, waiting)) {
                    CustomTabsIntent.Builder().setShareState(CustomTabsIntent.SHARE_STATE_OFF).build()
                        .launchUrl(activity, url)
                }
            } catch (failure: ActivityNotFoundException) {
                throw ReauthException(ReauthException.Reason.BROWSER_UNAVAILABLE, "ブラウザーを開けません")
            }
            stage(LoginStage.BrowserCallback)
            val code =
                when (val callback =
                    withTimeoutOrNull(ReauthRequest.TIMEOUT_MILLIS) { waiting.result.await() }
                        ?: throw ReauthException(ReauthException.Reason.TIMEOUT, "認証が時間内に終わりませんでした")) {
                    is ReauthCallback.Code -> callback.code
                    is ReauthCallback.Error -> throw ReauthException(ReauthException.Reason.DENIED, "認証が取り消されました")
                }
            checkLogin()
            stage(LoginStage.Exchange)
            return exchange(discovery, request, code).also { checkLogin() }
        } finally {
            pending.compareAndSet(waiting, null)
        }
    }

    private fun openAuthTab(url: Uri, waiting: Pending): Boolean {
        val browser = CustomTabsClient.getPackageName(activity, null) ?: return false
        if (!CustomTabsClient.isAuthTabSupported(activity, browser)) return false
        val tab = AuthTabIntent.Builder().build().apply { intent.setPackage(browser) }
        return try {
            launchAuthTab(tab, url, Uri.parse(waiting.request.redirectUri)) { result ->
                if (pending.get() === waiting && currentLogin()) {
                    try {
                        waiting.result.complete(authTabCallback(result.resultCode, result.resultUri?.toString(), waiting.request))
                    } catch (failure: ReauthException) {
                        waiting.result.completeExceptionally(failure)
                    }
                }
            }
        } catch (_: ActivityNotFoundException) {
            false
        }
    }

    private suspend fun discover(): JsonObject {
        val issuer = connection.issuer
        if (Url(issuer).protocol != URLProtocol.HTTPS) {
            throw LoginSettingsInvalid("認証先は HTTPS を指定してください") { it.t("android.login.issuerHttps") }
        }
        val discovery = readOidcDiscovery(http, issuer)
        if (discovery.text("issuer")?.trimEnd('/') != issuer.trimEnd('/')) {
            throw ReauthException(ReauthException.Reason.DENIED, "issuer が一致しません")
        }
        return discovery
    }

    private suspend fun exchange(discovery: JsonObject, request: ReauthRequest, code: String): BrowserAuthorization {
        val endpoint = discovery.text("token_endpoint")
        if (endpoint == null || Url(endpoint).protocol != URLProtocol.HTTPS) {
            throw ReauthException(ReauthException.Reason.DENIED, "トークンエンドポイントがありません")
        }
        val response =
            http.submitTokenForm(
                endpoint,
                parameters {
                    append("grant_type", "authorization_code")
                    append("code", code)
                    append("redirect_uri", request.redirectUri)
                    append("code_verifier", request.verifier)
                    append("client_id", connection.client)
                    if (connection.resource.isNotBlank()) append("resource", connection.resource)
                },
            )
        val result =
            try {
                val raw = response.bodyAsText()
                withContext(Dispatchers.Default) { json.parseToJsonElement(raw) as JsonObject }
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (_: Exception) {
                JsonObject(emptyMap())
            }
        // エラー応答の本文や成功時のトークンはログに出さない。
        val idToken =
            result.text("id_token")?.takeIf { response.status.value in 200..299 }
                ?: throw ReauthException(ReauthException.Reason.DENIED, "ID トークンを受け取れませんでした (HTTP ${response.status.value})")
        validateIdToken(idToken, connection.issuer, connection.client, request.nonce, System.currentTimeMillis() / 1000)
        return BrowserAuthorization(endpoint, result)
    }
}

fun Activity.canLaunchAuthentication(): Boolean =
    !isFinishing && !isDestroyed &&
        (this as? LifecycleOwner)?.lifecycle?.currentState?.isAtLeast(Lifecycle.State.STARTED) != false

internal suspend fun readOidcDiscovery(http: HttpClient, issuer: String): JsonObject =
    http.loginGet("${issuer.trimEnd('/')}/.well-known/openid-configuration", {
        timeout { requestTimeoutMillis = 30_000 }
    }) { response ->
        if (response.status.value !in 200..299) {
            throw ReauthException(ReauthException.Reason.DENIED,
                "認証先の設定を取得できません (HTTP ${response.status.value})")
        }
        response.loginJson(LoginStep.Discovery)
    }

internal fun authTabCallback(code: Int, uri: String?, request: ReauthRequest): ReauthCallback =
    when (code) {
        AuthTabIntent.RESULT_OK -> uri?.let { ReauthCallbacks.parse(it, request) }
            ?: throw ReauthException(ReauthException.Reason.INVALID_CALLBACK, "認証の戻り先を確認できませんでした")
        AuthTabIntent.RESULT_VERIFICATION_FAILED, AuthTabIntent.RESULT_VERIFICATION_TIMED_OUT ->
            throw ReauthException(ReauthException.Reason.CALLBACK_VERIFICATION_FAILED, "認証の戻り先をブラウザーで検証できませんでした")
        else -> throw ReauthException(ReauthException.Reason.CANCELLED, "認証が取り消されました")
    }

private fun JsonObject.text(key: String): String? = (this[key] as? JsonPrimitive)?.contentOrNull
