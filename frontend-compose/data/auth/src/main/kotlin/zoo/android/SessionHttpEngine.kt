package zoo.android

import io.ktor.client.engine.HttpClientEngine
import io.ktor.client.engine.HttpClientEngineBase
import io.ktor.client.engine.callContext
import io.ktor.client.engine.okhttp.OkHttp
import io.ktor.client.request.HttpRequestData
import io.ktor.client.request.HttpResponseData
import io.ktor.http.encodedPath
import io.ktor.utils.io.InternalAPI
import kotlinx.coroutines.Job
import kotlinx.coroutines.ensureActive
import okhttp3.ConnectionPool
import okhttp3.OkHttpClient
import com.connectrpc.Code
import com.connectrpc.ProtocolClientConfig
import com.connectrpc.ResponseMessage
import com.connectrpc.extensions.GoogleJavaLiteProtobufStrategy
import com.connectrpc.impl.ProtocolClient
import com.connectrpc.okhttp.ConnectOkHttpClient
import jp.zli.zoo.rpc.keywords.v1.GetNotificationKeywordsRequest
import jp.zli.zoo.rpc.keywords.v1.KeywordServiceClient
import jp.zli.zoo.rpc.keywords.v1.NotificationKeyword as RpcKeyword
import jp.zli.zoo.rpc.keywords.v1.UpdateNotificationKeywordRequest
import jp.zli.zoo.rpc.session.v1.GetBootstrapRequest
import jp.zli.zoo.rpc.session.v1.GetBootstrapResponse
import jp.zli.zoo.rpc.session.v1.SessionServiceClient
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withTimeout
import kotlinx.coroutines.withTimeoutOrNull
import zoo.ApiException
import zoo.KeywordChange
import zoo.NotificationKeyword
import zoo.NotificationKeywordRpc
import zoo.endpoint

/** Selects a fresh connection pool for new calls after returning to the foreground. */
class SessionHttpEngine(
    private val configure: OkHttpClient.Builder.() -> Unit = {},
) : HttpClientEngineBase("zoo-session"), NotificationKeywordRpc {
    private class Engines(
        val rpcClient: OkHttpClient,
        val ordinary: HttpClientEngine,
        val liveShapes: HttpClientEngine,
    ) {
        fun close() {
            ordinary.close()
            liveShapes.close()
        }
    }

    private val lock = Any()
    private var current = createEngines()
    private var closed = false

    override val config = current.ordinary.config
    override val supportedCapabilities = current.ordinary.supportedCapabilities

    private fun createEngines(): Engines {
        // Live requests can wait for headers and consume all of OkHttp's per-host
        // slots. Give them their own dispatcher while keeping one connection pool.
        val connections = ConnectionPool()
        fun OkHttpClient.Builder.sessionPolicy() {
            fastFallback(true)
            retryOnConnectionFailure(false)
            followRedirects(false)
            followSslRedirects(false)
        }
        val client = OkHttpClient.Builder()
            .apply(configure)
            .apply { sessionPolicy() }
            .connectionPool(connections)
            .build()
        fun engine() = OkHttp.create {
            preconfigured = client
            // Ktor applies its defaults after cloning the preconfigured client.
            config {
                sessionPolicy()
                addInterceptor(OneShotTokenRequest)
            }
        }
        return Engines(client, engine(), engine())
    }

    /** Uses the active session's connection pool without retrying or following redirects. */
    private fun protocol(base: String): ProtocolClient {
        val client = synchronized(lock) {
            check(!closed) { "Session HTTP engine is closed" }
            current.rpcClient
        }
        return ProtocolClient(
            httpClient = ConnectOkHttpClient(client),
            config = ProtocolClientConfig(
                host = endpoint(base, "/api/rpc"),
                serializationStrategy = GoogleJavaLiteProtobufStrategy(),
                ioCoroutineContext = Dispatchers.IO,
            ),
        )
    }

    suspend fun getBootstrap(base: String, authHeaders: Map<String, String>): ResponseMessage<GetBootstrapResponse> {
        return withTimeout(8_000) {
            SessionServiceClient(protocol(base)).getBootstrap(
                GetBootstrapRequest.getDefaultInstance(),
                authHeaders.mapValues { listOf(it.value) },
            )
        }
    }

    override suspend fun notificationKeywords(base: String, authHeaders: Map<String, String>, change: KeywordChange?): List<NotificationKeyword> {
        fun NotificationKeyword.wire() = RpcKeyword.newBuilder().setKeyword(word).setInAppOnly(inAppOnly)
        fun <T> ResponseMessage<T>.result(): T = when (this) {
            is ResponseMessage.Success -> message
            is ResponseMessage.Failure -> throw when (cause.code) {
                Code.UNAUTHENTICATED -> ApiException(401)
                Code.PERMISSION_DENIED -> ApiException(403)
                else -> cause
            }
        }
        return withTimeoutOrNull(8_000) {
            val service = KeywordServiceClient(protocol(base))
            val headers = authHeaders.mapValues { listOf(it.value) }
            val words = if (change == null) {
                service.getNotificationKeywords(GetNotificationKeywordsRequest.getDefaultInstance(), headers).result().keywordsList
            } else {
                val request = UpdateNotificationKeywordRequest.newBuilder()
                when (change) {
                    is KeywordChange.Add -> request.setAdd(change.value.wire())
                    is KeywordChange.SetDelivery -> request.setSetDelivery(change.value.wire())
                    is KeywordChange.Remove -> request.setRemove(change.word)
                }
                service.updateNotificationKeyword(request.build(), headers).result().keywordsList
            }
            words.map { NotificationKeyword(it.keyword, it.inAppOnly) }
        } ?: throw java.io.IOException("Keyword settings timed out")
    }

    fun reconnect() {
        val retired = synchronized(lock) {
            if (closed) return
            val previous = current
            current = createEngines()
            previous
        }
        // OkHttp cleans up on its own coroutine once calls using the old engine finish.
        retired.close()
    }

    @OptIn(InternalAPI::class)
    override suspend fun execute(data: HttpRequestData): HttpResponseData {
        val call = callContext()
        call.ensureActive()
        val liveShape = data.url.encodedPath.startsWith("/api/shapes/") && data.url.parameters["live"] == "true"
        val (engine, lease) = synchronized(lock) {
            check(!closed) { "Session HTTP engine is closed" }
            val selected = if (liveShape) current.liveShapes else current.ordinary
            selected to Job(selected.coroutineContext[Job])
        }
        // Keep the engine alive through streaming response bodies as well as request headers.
        call[Job]!!.invokeOnCompletion { lease.complete() }
        return engine.execute(data)
    }

    override fun close() {
        val retired = synchronized(lock) {
            if (closed) return
            closed = true
            current
        }
        super.close()
        retired.close()
    }
}
