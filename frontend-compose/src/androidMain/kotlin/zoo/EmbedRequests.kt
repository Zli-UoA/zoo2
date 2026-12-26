package zoo

import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import java.io.IOException
import java.net.InetAddress
import java.net.Proxy
import java.net.UnknownHostException
import java.util.Base64
import okhttp3.Call
import okhttp3.Dns
import okhttp3.EventListener
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response

private val publicDns = object : Dns {
    override fun lookup(hostname: String): List<InetAddress> {
        val addresses = Dns.SYSTEM.lookup(hostname)
        if (addresses.isEmpty() || !addresses.all(::isPublicPreviewAddress)) throw UnknownHostException()
        return addresses
    }
}

// Resolve addresses as part of the actual connection, never through a system proxy.
private val transport = OkHttpClient.Builder().proxy(Proxy.NO_PROXY).dns(publicDns).build()

// Synchronous execute() leaves the dispatcher once headers arrive. Keep tracking
// through body consumption, including streams handed off to WebView.
class EmbedRequests internal constructor(base: OkHttpClient) : AutoCloseable {
    constructor() : this(transport)

    private val active = mutableSetOf<Call>()
    private var closed = false
    internal val client = base.newBuilder().followRedirects(false).eventListener(object : EventListener() {
        override fun callStart(call: Call) {
            if (!synchronized(active) { !closed && active.add(call) }) call.cancel()
        }

        override fun callEnd(call: Call) { synchronized(active) { active.remove(call) } }
        override fun callFailed(call: Call, ioe: IOException) = callEnd(call)
    }).build()

    override fun close() {
        val pending = synchronized(active) {
            closed = true
            active.toList().also { active.clear() }
        }
        pending.forEach(Call::cancel)
    }
}

private val nicoPostHosts = setOf("stella.nicovideo.jp", "nvapi.nicovideo.jp", "public.nvcomment.nicovideo.jp")
private val forwardedHeaders = setOf(
    "accept", "accept-language", "user-agent", "referer", "origin", "range",
    "access-control-request-method", "access-control-request-headers",
    "x-frontend-id", "x-frontend-version", "x-client-os-type", "x-niconico-language", "x-request-with",
)

internal fun EmbedPolicy.fetch(
    requests: EmbedRequests, raw: String, method: String, headers: Map<String, String>,
): Response? {
    val host = externalHost(raw) ?: return null
    val builder = Request.Builder().url(raw)
    for ((name, value) in headers) {
        if (name.lowercase() in forwardedHeaders) builder.header(name, value)
    }
    val body = when (method) {
        "GET", "HEAD", "OPTIONS" -> null
        "POST" -> {
            // WebResourceRequest omits POST bodies. Only relay bounded player requests.
            if (host !in nicoPostHosts ||
                headers.none { it.key.equals("Origin", true) && it.value == "https://embed.nicovideo.jp" }
            ) return null
            val type = headers.entries.firstOrNull { it.key.equals("Content-Type", true) }?.value ?: return null
            val encoded = type.substringAfter("; zoo-body=", "")
            if (encoded.length !in 1..65536 ||
                type.substringBefore(';') !in setOf("application/json", "text/plain")
            ) return null
            builder.header("Content-Type", type.substringBefore("; zoo-body="))
            Base64.getDecoder().decode(encoded).toRequestBody()
        }
        else -> return null
    }
    var next = builder.method(method, body).build()
    repeat(5) {
        if (next.url.host != host || externalHost(next.url.toString()) != host) return null
        val response = requests.client.newCall(next).execute()
        if (!response.isRedirect) return response
        // Never present another origin's response as the original resource. WebView
        // cannot represent a 3xx response or enforce CORS for a hidden redirect.
        response.use {
            if (method != "GET" && method != "HEAD") return null
            val location = it.header("Location") ?: return null
            val target = next.url.resolve(location) ?: return null
            next = next.newBuilder().url(target).build()
        }
    }
    return null
}

// Workers do not run WebView's document-start script. Only the app wrapper
// needs to load a frame, never the relayed player document itself.
const val EMBED_CSP = "worker-src 'none'; frame-src 'none'; child-src 'none'; connect-src https:"

fun EmbedPolicy.interceptEmbedRequest(
    requests: EmbedRequests,
    request: WebResourceRequest,
): WebResourceResponse {
    fun blocked() = WebResourceResponse("text/plain", "UTF-8", 403, "Forbidden", emptyMap(), null)
    return try {
        val response = fetch(requests, request.url.toString(), request.method, request.requestHeaders)
            ?: return blocked()
        val body = response.body
        if (!response.isSuccessful || body == null) {
            response.close()
            return blocked()
        }
        try {
            val headers = response.headers.toMultimap().filterKeys {
                !it.equals("Set-Cookie", true) && !it.equals("Set-Cookie2", true)
            }.mapValues { it.value.joinToString(", ") }.toMutableMap()
            headers.merge("content-security-policy", EMBED_CSP) { a, b -> "$a, $b" }
            val type = body.contentType()
            WebResourceResponse(type?.toString()?.substringBefore(';'), type?.charset()?.name(),
                response.code, response.message.ifBlank { "OK" }, headers, body.byteStream())
        } catch (e: Exception) {
            response.close()
            throw e
        }
    } catch (_: IOException) {
        blocked()
    } catch (_: IllegalArgumentException) {
        blocked()
    }
}
