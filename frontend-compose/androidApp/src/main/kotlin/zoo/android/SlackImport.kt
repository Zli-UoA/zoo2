package zoo.android

import android.content.ContentResolver
import android.net.Uri
import android.provider.OpenableColumns
import io.ktor.client.HttpClient
import io.ktor.client.plugins.timeout
import io.ktor.client.request.*
import io.ktor.http.*
import io.ktor.http.content.OutgoingContent
import io.ktor.utils.io.*
import kotlinx.coroutines.*
import kotlinx.serialization.json.*
import zoo.*
import zoo.Row

/** 署名 URL には Zoo の認証情報を付けず、数 GiB の ZIP も全体をメモリに置かない。 */
internal suspend fun uploadExport(app: Session, resolver: ContentResolver, http: HttpClient, uri: Uri, onCreated: (Row) -> Unit) {
    check(app.canAdminister)
    val (name, size) = withContext(Dispatchers.IO) {
        require(uri.scheme == ContentResolver.SCHEME_CONTENT)
        resolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE), null, null, null)!!.use {
            require(it.moveToFirst())
            it.getString(0) to it.getLong(1)
        }
    }
    require(size > 0 && name.endsWith(".zip", ignoreCase = true))
    val created = app.api.request(slackImports, "POST", obj("file_name" to name, "file_size" to size)).jsonObject
    onCreated(created.nested("import"))
    val url = Url(created.text("upload_url"))
    require(url.protocol == URLProtocol.HTTPS)
    val type = ContentType.parse(created.nested("upload_headers").text("content-type"))
    val response = http.put(url) {
        timeout { requestTimeoutMillis = 60 * 60 * 1000L }
        setBody(object : OutgoingContent.WriteChannelContent() {
            override val contentType = type
            override val contentLength = size
            override suspend fun writeTo(channel: ByteWriteChannel) = withContext(Dispatchers.IO) {
                checkNotNull(resolver.openInputStream(uri)).use { input ->
                    val chunk = ByteArray(64 * 1024)
                    var sent = 0L
                    while (sent < size) {
                        ensureActive()
                        val count = input.read(chunk, 0, minOf(size - sent, chunk.size.toLong()).toInt())
                        check(count > 0)
                        channel.writeFully(chunk, 0, count)
                        sent += count
                    }
                    check(input.read() == -1)
                }
            }
        })
    }
    check(response.status.isSuccess() && app.canAdminister)
    val id = created.nested("import").text("id").encodeURLParameter()
    app.api.request("$slackImports/$id/uploaded", "POST")
}

internal data class Mapping(val name: String? = null, val target: String? = null, val archive: Boolean = false) {
    fun body(source: Row): Row {
        val id = source.text("slack_channel_id")
        return when {
            name != null -> obj("slack_channel_id" to id, "action" to "create", "name" to name,
                "is_private" to source.flag("is_private"), "archive" to archive)
            target != null -> obj("slack_channel_id" to id, "action" to "existing", "channel_id" to target)
            else -> obj("slack_channel_id" to id, "action" to "skip")
        }
    }
}

internal fun Row.canCreateTarget() = !present("deleted_channel") && !flag("existing_hidden") && nested("existing_channel").isEmpty()

internal fun slackTargets(source: Row, channels: List<Row>): List<Row> {
    if (source.present("deleted_channel") || source.flag("existing_hidden")) return emptyList()
    val fixed = source.nested("existing_channel")
    if (fixed.isNotEmpty()) return listOf(obj("id" to fixed.text("id"), "channel_name" to fixed.text("name")))
    return channels.filterNot { it.flag("is_dm") || it.flag("encrypted") || it.present("deleted_at") ||
        (source.flag("is_private") && !it.flag("is_private")) }
}
