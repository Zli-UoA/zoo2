package zoo

import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import java.io.IOException
import java.net.InetAddress
import java.net.UnknownHostException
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

fun EmbedPolicy.interceptEmbedRequest(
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
        val response = documents.newCall(builder.build()).execute()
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
