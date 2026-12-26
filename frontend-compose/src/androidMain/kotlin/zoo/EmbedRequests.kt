package zoo

import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import java.io.IOException
import java.net.InetAddress
import java.net.UnknownHostException
import okhttp3.Call
import okhttp3.EventListener
import okhttp3.Dns
import okhttp3.OkHttpClient
import okhttp3.Request

private val publicDns = object : Dns {
    override fun lookup(hostname: String): List<InetAddress> {
        val addresses = Dns.SYSTEM.lookup(hostname)
        if (addresses.isEmpty() || !addresses.all(::isPublicPreviewAddress)) throw UnknownHostException()
        return addresses
    }
}

// WebView does not intercept subsequent HTTP redirects. Fetch the untrusted iframe
// document with checked DNS, no redirect following, no cookie jar or Zoo credentials.
private val documents = OkHttpClient.Builder().dns(publicDns).followRedirects(false).build()

// Synchronous execute() leaves the dispatcher once headers arrive. Keep tracking
// through body consumption, including streams handed off to WebView.
class EmbedRequests internal constructor(base: OkHttpClient) : AutoCloseable {
    constructor() : this(documents)

    private val active = mutableSetOf<Call>()
    private var closed = false
    internal val client = base.newBuilder().eventListener(object : EventListener() {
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

fun EmbedPolicy.interceptEmbedRequest(
    requests: EmbedRequests,
    request: WebResourceRequest,
    playerDocument: Boolean,
): WebResourceResponse? {
    fun blocked() = WebResourceResponse("text/plain", "UTF-8", 403, "Forbidden", emptyMap(), null)
    val raw = request.url.toString()
    val host = externalHost(raw) ?: return blocked()
    return try {
        if (!playerDocument) {
            publicDns.lookup(host)
            return null
        }
        if (request.method != "GET") return blocked()
        val builder = Request.Builder().url(raw)
        for ((name, value) in request.requestHeaders) {
            if (name.equals("User-Agent", true) || name.equals("Referer", true)) builder.header(name, value)
        }
        val response = requests.client.newCall(builder.build()).execute()
        val body = response.body
        if (!response.isSuccessful || body == null) {
            response.close()
            return blocked()
        }
        val headers = response.headers.toMultimap().filterKeys { !it.equals("Set-Cookie", true) }
            .mapValues { it.value.joinToString(", ") }
        val type = body.contentType()
        WebResourceResponse(type?.toString()?.substringBefore(';'), type?.charset()?.name(),
            response.code, response.message.ifBlank { "OK" }, headers, body.byteStream())
    } catch (_: IOException) {
        blocked()
    } catch (_: IllegalArgumentException) {
        blocked()
    }
}
