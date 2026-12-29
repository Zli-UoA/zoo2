package zoo.android

import io.ktor.client.HttpClient
import io.ktor.client.request.HttpRequestBuilder
import io.ktor.client.request.prepareGet
import io.ktor.client.statement.HttpResponse
import io.ktor.http.HttpHeaders
import io.ktor.http.HttpStatusCode
import zoo.Row

/** Only discovery and the signed-in user lookup may retry a timed-out login read. */
internal suspend fun HttpClient.loginGet(
    url: String,
    configure: HttpRequestBuilder.() -> Unit,
    read: suspend (HttpResponse) -> Row,
): Row {
    val request = prepareGet(url, configure)
    // Finish the first response before issuing a single retry with the same headers.
    return request.execute { response ->
        val retryAfter = response.headers[HttpHeaders.RetryAfter]
        if (response.status == HttpStatusCode.RequestTimeout && (retryAfter == null || retryAfter == "0")) {
            null
        } else {
            read(response)
        }
    } ?: request.execute(read)
}
