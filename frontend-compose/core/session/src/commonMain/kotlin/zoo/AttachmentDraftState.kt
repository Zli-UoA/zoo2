@file:OptIn(kotlin.io.encoding.ExperimentalEncodingApi::class)

package zoo

import androidx.compose.runtime.*
import androidx.compose.ui.graphics.ImageBitmap
import io.ktor.http.*
import kotlin.io.encoding.Base64
import kotlin.math.round
import kotlinx.coroutines.*
import kotlinx.coroutines.flow.collect
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.serialization.json.*

const val MAX_ATTACHMENTS = 10
const val MAX_ATTACHMENT_BYTES = 50L * 1024 * 1024
val imageTypes = listOf("image/png", "image/jpeg", "image/webp", "image/gif")

private fun clampCodePoints(value: String, max: Int): String {
    var index = 0
    var count = 0
    while (index < value.length && count++ < max) {
        val ch = value[index++]
        if (ch.isHighSurrogate() && index < value.length && value[index].isLowSurrogate()) index++
    }
    return value.take(index)
}

private val attachmentExtensions =
    mapOf(
        "png" to "image/png",
        "jpg" to "image/jpeg",
        "jpeg" to "image/jpeg",
        "webp" to "image/webp",
        "gif" to "image/gif",
        "avif" to "image/avif",
        "eml" to "message/rfc822",
        "msg" to "application/vnd.ms-outlook",
        "odt" to "application/vnd.oasis.opendocument.text",
        "ods" to "application/vnd.oasis.opendocument.spreadsheet",
        "odp" to "application/vnd.oasis.opendocument.presentation",
        "yaml" to "text/yaml",
        "yml" to "text/yaml",
        "ics" to "text/calendar",
        "vcf" to "text/vcard",
        "pdf" to "application/pdf",
        "txt" to "text/plain",
        "md" to "text/markdown",
        "csv" to "text/csv",
        "json" to "application/json",
        "xml" to "application/xml",
        "zip" to "application/zip",
        "gz" to "application/gzip",
        "tar" to "application/x-tar",
        "7z" to "application/x-7z-compressed",
        "rar" to "application/vnd.rar",
        "doc" to "application/msword",
        "docx" to "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        "xls" to "application/vnd.ms-excel",
        "xlsx" to "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        "ppt" to "application/vnd.ms-powerpoint",
        "pptx" to "application/vnd.openxmlformats-officedocument.presentationml.presentation",
        "mp3" to "audio/mpeg",
        "m4a" to "audio/mp4",
        "wav" to "audio/wav",
        "ogg" to "audio/ogg",
        "flac" to "audio/flac",
        "mp4" to "video/mp4",
        "webm" to "video/webm",
        "mov" to "video/quicktime",
    )
private val forbiddenAttachmentExtensions =
    setOf("exe", "com", "scr", "msi", "dll", "so", "dylib", "bat", "cmd", "sh")
private val forbiddenAttachmentTypes =
    setOf(
        "application/x-msdownload",
        "application/x-executable",
        "application/x-dosexec",
        "application/x-msdos-program",
        "application/x-sharedlib",
        "application/x-batch",
        "application/x-sh",
    )

fun attachmentType(name: String, declared: String): String? {
    // サーバーの `is_disallowed_extension` と同じく、末尾のドットと空白を除いてから拡張子を見る
    // （`malware.exe. ` を実行形式として扱う）。
    val extension = name.trimEnd { it == '.' || it.isWhitespace() }.substringAfterLast('.').lowercase()
    if (extension in forbiddenAttachmentExtensions) return null
    val mime = declared.substringBefore(';').trim().lowercase()
    if (
        mime in setOf("application/octet-stream", "binary/octet-stream") ||
            !Regex("^[a-z0-9!#$&^_.+-]+/[a-z0-9!#$&^_.+-]+$").matches(mime)
    )
        return attachmentExtensions[extension] ?: "application/octet-stream"
    return mime.takeUnless { it in forbiddenAttachmentTypes }
}

fun attachmentRejection(file: Row, count: Int): String? =
    when {
        count >= MAX_ATTACHMENTS -> "tooMany"
        (file.text("size").toLongOrNull() ?: 0) <= 0 -> "empty"
        (file.text("size").toLongOrNull() ?: 0) > MAX_ATTACHMENT_BYTES -> "tooLarge"
        attachmentType(file.text("name"), file.text("type")) == null -> "unsupported"
        else -> null
    }

fun attachmentName(name: String, type: String, fallback: String): String {
    val mime = type.substringBefore(';').trim().lowercase()
    val extension =
        attachmentExtensions.entries.firstOrNull { it.value == mime }?.key
            ?: mime.substringAfter('/', "").replace(Regex("[^a-z0-9]+"), "").take(12).ifEmpty {
                "bin"
            }
    val cleaned =
        clampCodePoints(
            name.map { if (it.code < 32 || it.code == 127) '_' else it }.joinToString("").trim(),
            255,
        )
    if (cleaned.isEmpty()) return "attachment-$fallback.$extension"
    if (Regex("\\.[^./\\\\]+$").containsMatchIn(cleaned)) return cleaned
    return "${clampCodePoints(cleaned, 254 - extension.length)}.$extension"
}

fun attachmentSize(value: String): String {
    var size = value.toDoubleOrNull()?.takeIf { it.isFinite() && it >= 0 } ?: return "—"
    val units = listOf("B", "KB", "MB", "GB")
    var unit = 0
    while (size >= 1024 && unit < units.lastIndex) {
        size /= 1024
        unit++
    }
    val number =
        if (unit == 0) size.toLong().toString()
        else (round(size * 10) / 10).toString().removeSuffix(".0")
    return "$number ${units[unit]}"
}

fun attachmentExpiry(url: String, now: Long): Long {
    val params = publicUrl(url)?.parameters ?: return now + 240000
    val seconds =
        params["X-Amz-Expires"]?.toDoubleOrNull()?.takeIf { it.isFinite() && it > 0 }
            ?: return now + 240000
    val issued =
        params["X-Amz-Date"]
            ?.replace(
                Regex("^(\\d{4})(\\d{2})(\\d{2})T(\\d{2})(\\d{2})(\\d{2})Z$"),
                "$1-$2-$3T$4:$5:$6Z",
            )
            ?.let(::timestampMillis) ?: now
    return issued + (seconds * 1000).toLong()
}

fun attachmentPayload(value: JsonElement): Row =
    value.jsonObject.let { (it["data"] as? JsonObject) ?: it }

data class AttachmentImageLinks(val original: String, val thumbnail: String?)

class AttachmentLinks(private val app: Session) {
    companion object {
        /** タイムラインの画像の閲覧権限を確かめ直すまでの時間。 */
        const val RECONFIRM_AFTER_MILLIS = 60_000L
    }

    val errors = mutableStateMapOf<String, Boolean>()
    private class Cached(
        val links: AttachmentImageLinks, val expires: Long, val connection: Int, var confirmedAt: Long?,
    )
    private val cache = mutableMapOf<String, Cached>()
    private data class Access(val id: String, val connection: Int)
    private val requests = SharedReadRequests<Access, AttachmentImageLinks>(app.scope)
    private val disk = Mutex()
    private val denied = mutableStateMapOf<String, Boolean>()
    private val accessVersions = mutableStateMapOf<String, Long>()

    private val revocations = mutableSetOf<suspend (String) -> Unit>()

    /** 各ウィンドウが持つ復号済みの内容も、別の画面で受けた拒否で破棄する。 */
    fun onRevoked(evict: suspend (String) -> Unit): () -> Unit {
        revocations.add(evict)
        return { revocations.remove(evict) }
    }

    fun isDenied(id: String): Boolean = denied[id] == true

    fun accessVersion(id: String): Long = accessVersions[id] ?: 0L

    fun cachedUrl(id: String): String? = cachedLinks(id)?.original

    fun cachedLinks(id: String): AttachmentImageLinks? =
        cachedLinks(id, timestampMillis(app.platform.now()) ?: 0L)

    private fun cachedLinks(id: String, now: Long): AttachmentImageLinks? =
        cache[id]?.takeIf { it.connection == app.networkRevision && it.expires - now > 5_000 }?.links

    /**
     * [RECONFIRM_AFTER_MILLIS] 以内に `/url` で閲覧権限を確かめ、まだ使えるリンクを持っているか。
     * タイムラインの画像は、スクロールで再マウントするたびに確かめ直さず、この間はリンクを使い回す（#945）。
     * 拒否（[isDenied]）・アカウント切替（[Session] ごとに作り直す）では成り立たない。
     */
    fun recentlyConfirmed(id: String): Boolean {
        val now = timestampMillis(app.platform.now()) ?: return false
        val at = cache[id]?.confirmedAt ?: return false
        return !isDenied(id) && now - at in 0 until RECONFIRM_AFTER_MILLIS && cachedLinks(id, now) != null
    }

    suspend fun get(id: String, force: Boolean = false): String = requestLinks(id, force, keepChecking = false).original

    /** 復帰前に始まった確認の結果では再生しない。先行する通信を待ち、復帰後の確認だけを共有する。 */
    suspend fun getAfterResume(id: String): String {
        val before = Access(id, app.networkRevision)
        requests.running(before)?.join()
        check(before.connection == app.networkRevision)
        return get(id, force = true)
    }

    /** 保存済みの画像は最後の表示が閉じても、既に始めた確認で拒否されたら取り除く。 */
    suspend fun getLinks(id: String, force: Boolean = false): AttachmentImageLinks =
        requestLinks(id, force, keepChecking = true)

    private suspend fun requestLinks(id: String, force: Boolean, keepChecking: Boolean): AttachmentImageLinks {
        val access = Access(id, app.networkRevision)
        val now = timestampMillis(app.platform.now()) ?: 0L
        if (!force && requests.running(access) == null) cachedLinks(id, now)?.let { return it }
        val result = requests.read(access, finishWithoutReaders = keepChecking) {
            check(access.connection == app.networkRevision)
            errors.remove(id)
            try {
                val body = app.readDisplay("/api/attachments/${id.encodeURLParameter()}/url")
                val (links, expires) = app.prepareDisplay {
                    val payload = attachmentPayload(body)
                    val url = payload.text("download_url")
                    require(publicUrl(url) != null)
                    val thumbnail = payload.text("thumbnail_url").takeIf { publicUrl(it) != null }
                    AttachmentImageLinks(url, thumbnail) to attachmentExpiry(url, now)
                }
                disk.withLock {
                    check(access.connection == app.networkRevision)
                    app.platform.allowAttachmentImages(id)
                }
                currentCoroutineContext().ensureActive()
                check(access.connection == app.networkRevision)
                if (cache.size >= 200 && id !in cache) cache.remove(cache.keys.first())
                // 応答を受けた時刻から数える。接続を切り替えたら署名 URL も取り直す。
                cache[id] = Cached(links, expires, access.connection, timestampMillis(app.platform.now()) ?: now)
                denied.remove(id)
                links
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (failure: Exception) {
                currentCoroutineContext().ensureActive()
                if (access.connection != app.networkRevision) throw failure
                // 一時障害でも次回は再確認する。閲覧が失効したときだけ保存済みの画像を破棄する。
                cache[id]?.confirmedAt = null
                if (errors.size >= 200) errors.remove(errors.keys.first())
                errors[id] = true
                if (failure.deniesDisplayAccess) {
                    if (denied.size >= 512 && id !in denied) denied.remove(denied.keys.first())
                    denied[id] = true
                    accessVersions[id] = accessVersion(id) + 1
                    cache.remove(id)
                    withContext(NonCancellable) {
                        disk.withLock {
                            revocations.toList().forEach { it(id) }
                            app.platform.removeAttachmentImages(id)
                        }
                    }
                }
                throw failure
            }
        }
        check(access.connection == app.networkRevision && !isDenied(id))
        return result
    }

    internal fun close() {
        requests.close()
        revocations.clear()
        cache.clear()
    }

    fun download(file: Row, force: Boolean = false, save: suspend (url: String, name: String) -> Unit) {
        app.run {
            try {
                save(get(file.text("id"), force = force), file.text("file_name"))
            } catch (e: CancellationException) {
                throw e
            } catch (_: Exception) {
                app.toast = app.t("attachments.downloadError")
            }
        }
    }
}

class AttachmentDraft(val file: Row, val name: String, val type: String) {
    var description by mutableStateOf("")
    var sensitive by mutableStateOf(false)
    var uploaded by mutableStateOf<Row?>(null)
    var bitmap by mutableStateOf<ImageBitmap?>(null)
    var failed by mutableStateOf(false)
        internal set
    var previewJob: Job? = null
}

class AttachmentDrafts(
    private val app: Session,
    val channel: String,
    parentScope: CoroutineScope,
    private val upload: (suspend (Row) -> Row)? = null,
) {
    private val job = SupervisorJob(parentScope.coroutineContext[Job])
    private val scope = CoroutineScope(parentScope.coroutineContext + job)
    val owner = app.platform.uuid()
    val items = mutableStateListOf<AttachmentDraft>()
    private val owned = mutableMapOf<String, AttachmentDraft>()
    private var submissions = 0
    private var closeRequested = false
    var error by mutableStateOf<String?>(null)
    var enabled = false
    var acceptFiles = true
    var acceptedTypes: List<String>? = null
    var onDiscard: ((Row) -> Unit)? = null
    var maximumBytes = MAX_ATTACHMENT_BYTES
    private var bounds: Row = JsonObject(emptyMap())

    fun updateBounds(left: Float, top: Float, width: Float, height: Float) {
        val next = obj("left" to left, "top" to top, "width" to width, "height" to height)
        if (bounds != next) {
            bounds = next
            bind()
        }
    }

    fun bind() =
        app.platform.fileTarget(
            owner,
            buildJsonObject {
                    put("enabled", enabled && acceptFiles)
                    put("bounds", bounds)
                }
                .toString(),
            ::add,
        )

    private fun rejection(file: Row, count: Int): String? =
        attachmentRejection(file, count)
            ?: if (acceptedTypes?.let { attachmentType(file.text("name"), file.text("type")) !in it } == true) "unsupported"
            else if ((file.text("size").toLongOrNull() ?: 0) > maximumBytes) "tooLarge" else null

    private fun rejectionLabel(reason: String) = app.t("attachments.$reason",
        "max" to if (reason == "tooMany") MAX_ATTACHMENTS.toString() else (maximumBytes / (1024 * 1024)).toString())

    /** Validate the complete incoming share before changing the destination draft. */
    fun addShare(raw: String): String? {
        val files = json.parseToJsonElement(raw).jsonObject.array("files").rows()
        val errors = files.mapIndexedNotNull { index, file ->
            val reason = rejection(file, items.size + index) ?: return@mapIndexedNotNull null
            "${file.text("name")}: ${rejectionLabel(reason)}"
        }
        if (errors.isNotEmpty()) {
            files.forEach { app.platform.action("fileRelease:${it.text("id")}") }
            return errors.joinToString("\n")
        }
        add(raw)
        return null
    }

    fun add(raw: String): Boolean {
        val data = json.parseToJsonElement(raw).jsonObject
        val candidates = (data["files"] as? JsonArray)?.map { it.jsonObject }.orEmpty()
        val seen = mutableSetOf<String>()
        var batchError: String? = null
        var handled = data.text("origin") != "paste" && candidates.isNotEmpty()
        candidates.forEach { file ->
            val key = "${file.text("name")}:${file.text("size")}:${file.text("type")}"
            val mime = attachmentType(file.text("name"), file.text("type"))
            if (
                !enabled ||
                    !acceptFiles ||
                    data.text("origin") == "paste" && (mime == null || !seen.add(key))
            ) {
                app.platform.action("fileRelease:${file.text("id")}")
                return@forEach
            }
            handled = true
            val rejected = rejection(file, items.size)
            if (rejected != null) {
                if (batchError == null) batchError = rejectionLabel(rejected)
                app.platform.action("fileRelease:${file.text("id")}")
                return@forEach
            }
            val draft =
                AttachmentDraft(
                    file,
                    attachmentName(
                        file.text("name"),
                        mime!!,
                        "${timestampMillis(app.platform.now())}-${app.platform.uuid().take(6)}",
                    ),
                    mime,
                )
            items += draft
            owned[file.text("id")] = draft
            if (mime in imageTypes)
                draft.previewJob =
                    scope.launch {
                        try {
                            val bytes =
                                Base64.decode(app.platform.invoke("fileRead", file.text("id")))
                            app.platform.imageFrames(bytes).collect { draft.bitmap = it }
                        } catch (e: CancellationException) {
                            throw e
                        } catch (_: Exception) {}
                    }
            startUpload(draft)
        }
        if (handled) error = batchError
        return handled
    }

    fun retry(id: String) {
        val draft = items.firstOrNull { it.file.text("id") == id && it.failed } ?: return
        draft.failed = false
        startUpload(draft)
    }

    private fun startUpload(draft: AttachmentDraft) {
        val file = draft.file
        val mime = draft.type
        scope.launch {
            try {
                if (upload != null) {
                    val result = upload(file)
                    if (draft in items) draft.uploaded = result else onDiscard?.invoke(result)
                } else {
                    app.requirePlaintextChannel(channel)
                    val presign =
                        attachmentPayload(
                            app.api.request(
                                "/api/attachments/presign",
                                "POST",
                                buildJsonObject {
                                    put("channel_id", channel)
                                    put("file_name", draft.name)
                                    put("file_size", file.text("size").toLong())
                                    put("content_type", mime)
                                },
                            )
                        )
                    if (draft !in items) return@launch
                    require(presign.text("attachment_id").isNotEmpty())
                    app.platform.invoke(
                        "filePut",
                        obj(
                                "id" to file.text("id"),
                                "url" to presign.text("upload_url"),
                                "type" to mime,
                            )
                            .toString(),
                    )
                    if (draft in items)
                        draft.uploaded = obj("id" to presign.text("attachment_id"))
                }
            } catch (e: CancellationException) {
                throw e
            } catch (_: Exception) {
                if (draft in items) {
                    draft.failed = true
                    error = app.t("attachments.uploadError")
                }
            }
        }
    }

    private var picking = false

    fun pick(photos: Boolean = false) {
        if (picking || !enabled) return
        picking = true
        scope.launch {
            try {
                add(app.platform.invoke(
                    "pickFiles",
                    buildJsonObject {
                        put("owner", owner)
                        put("accept", acceptedTypes?.joinToString(",").orEmpty())
                        put("multiple", true)
                        put("photos", photos)
                    }.toString(),
                ))
            } catch (cancel: CancellationException) {
                throw cancel
            } catch (_: Exception) {
                error = app.t("attachments.uploadError")
            } finally {
                picking = false
            }
        }
    }

    fun remove(item: AttachmentDraft) {
        item.uploaded?.let { onDiscard?.invoke(it) }
        items.remove(item)
        release(listOf(item))
    }

    fun release(values: List<AttachmentDraft>) {
        values.forEach {
            it.previewJob?.cancel()
            it.bitmap = null
            owned.remove(it.file.text("id"))
            app.platform.action("fileRelease:${it.file.text("id")}")
        }
    }

    /** Keep uploaded files owned until an in-flight post finishes, even if its editor is removed. */
    fun retainForSubmission(): () -> Unit {
        check(!closeRequested)
        submissions++
        var released = false
        return {
            if (!released) {
                released = true
                submissions--
                if (closeRequested && submissions == 0) discardOwned()
            }
        }
    }

    fun close() {
        if (closeRequested) return
        closeRequested = true
        job.cancel()
        app.platform.forgetFileTarget(owner)
        if (submissions == 0) discardOwned()
    }

    private fun discardOwned() {
        owned.values.toList().forEach { it.uploaded?.let { uploaded -> onDiscard?.invoke(uploaded) } }
        release(owned.values.toList())
        items.clear()
    }

    fun canSend(value: String) =
        enabled && items.none { it.uploaded == null } && (value.isNotBlank() || items.isNotEmpty())
}
