package zoo.android

import io.ktor.client.HttpClient
import io.ktor.client.request.forms.submitForm
import io.ktor.client.request.header
import io.ktor.http.Parameters
import okhttp3.Interceptor
import okhttp3.RequestBody
import okhttp3.Response
import okio.BufferedSink

// Ktor 3.1.3 does not propagate request attributes to OkHttp tags. Remove this
// marker in the application interceptor before any network exchange.
private const val TOKEN_FORM = "X-Zoo-Token-Form"

internal suspend fun HttpClient.submitTokenForm(endpoint: String, fields: Parameters) =
    submitForm(endpoint, fields) { header(TOKEN_FORM, "1") }

internal object OneShotTokenRequest : Interceptor {
    override fun intercept(chain: Interceptor.Chain): Response {
        val request = chain.request()
        if (request.method != "POST" || request.header(TOKEN_FORM) == null) return chain.proceed(request)

        // A 503 with Retry-After: 0 can trigger a follow-up even with connection retries off.
        val body = requireNotNull(request.body)
        val oneShot = object : RequestBody() {
            override fun isOneShot() = true
            override fun contentType() = body.contentType()
            override fun contentLength() = body.contentLength()
            override fun writeTo(sink: BufferedSink) = body.writeTo(sink)
        }
        return chain.proceed(request.newBuilder().removeHeader(TOKEN_FORM).post(oneShot).build())
    }
}
