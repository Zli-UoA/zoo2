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
    check(app.canAdminister)
    require(size > 0 && name.endsWith(".zip", ignoreCase = true))
    val created = app.api.request(slackImports, "POST", obj("file_name" to name, "file_size" to size)).jsonObject
    check(app.canAdminister)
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

internal data class Mapping(val name: String? = null, val target: String? = null, val archive: Boolean = false)

internal fun AdminWrite.Start.body(): Row {
    val visible = targets.all.mapTo(mutableSetOf()) { it.id }
    val privateIds = targets.privateChannels.mapTo(mutableSetOf()) { it.id }
    require(job.canMap && mappings.isNotEmpty() && mappings.keys.all(job.channels.map { it.id }.toSet()::contains))
    return obj("mappings" to JsonArray(job.channels.map { source ->
        val mapping = mappings[source.id] ?: Mapping()
        val id = source.id
        when {
            mapping.name != null -> {
                require(source.canCreate && mapping.name.isNotBlank() && mapping.target == null)
                obj("slack_channel_id" to id, "action" to "create", "name" to mapping.name,
                    "is_private" to source.isPrivate, "archive" to mapping.archive)
            }
            mapping.target != null -> {
                require(source.deleted == null && !source.hidden)
                require(when {
                    source.fixed != null -> source.fixed.id == mapping.target
                    source.isPrivate -> mapping.target in privateIds
                    else -> mapping.target in visible
                })
                obj("slack_channel_id" to id, "action" to "existing", "channel_id" to mapping.target)
            }
            else -> obj("slack_channel_id" to id, "action" to "skip")
        }
    }))
}
