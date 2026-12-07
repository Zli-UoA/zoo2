package zoo.android

import io.ktor.client.engine.HttpClientEngine
import io.ktor.client.engine.HttpClientEngineBase
import io.ktor.client.engine.callContext
import io.ktor.client.engine.okhttp.OkHttp
import io.ktor.client.engine.okhttp.OkHttpConfig
import io.ktor.client.request.HttpRequestData
import io.ktor.client.request.HttpResponseData
import io.ktor.http.HttpMethod
import io.ktor.http.encodedPath
import io.ktor.util.AttributeKey
import io.ktor.utils.io.InternalAPI
import kotlinx.coroutines.Job
import kotlinx.coroutines.ensureActive
import okhttp3.ConnectionPool

internal val ZooLoginRouteFallback = AttributeKey<Unit>("ZooLoginRouteFallback")

/** Selects a fresh connection pool for new calls after returning to the foreground. */
internal class SessionHttpEngine(
    private val configure: OkHttpConfig.() -> Unit,
) : HttpClientEngineBase("zoo-session") {
    private class Engines(
        val ordinary: HttpClientEngine,
        val liveShapes: HttpClientEngine,
        val zooLogin: HttpClientEngine,
    ) {
        fun close() {
            ordinary.close()
            liveShapes.close()
            zooLogin.close()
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
        fun engine(allowRouteFallback: Boolean = false) = OkHttp.create {
            configure()
            config {
                connectionPool(connections)
                // The login user lookup is read-only. Token exchanges use the ordinary engine.
                if (allowRouteFallback) retryOnConnectionFailure(true)
            }
        }
        return Engines(engine(), engine(), engine(allowRouteFallback = true))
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
            val selected = when {
                data.method == HttpMethod.Get && data.attributes.contains(ZooLoginRouteFallback) -> current.zooLogin
                liveShape -> current.liveShapes
                else -> current.ordinary
            }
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
