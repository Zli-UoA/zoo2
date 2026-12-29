package zoo.android.phone

import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import io.ktor.client.*
import io.ktor.client.request.*
import io.ktor.client.statement.*
import io.ktor.utils.io.readAvailable
import java.io.File
import java.security.MessageDigest
import kotlinx.coroutines.*
import kotlinx.serialization.json.*
import zoo.DisplayRead
import zoo.endpoint
import zoo.json
import zoo.phone.DeepFilterSource
import zoo.phone.DeepFilterState
import zoo.phone.DeepFilterStatus

/** 高品質の AI ノイズ除去の manifest.json（`crates/zoo-deepfilter-wasm/build.sh` が作る）。 */
internal data class DeepFilterManifest(val version: String, val files: List<DeepFilterFile>) {
    fun file(name: String) = files.firstOrNull { it.name == name }
}
internal data class DeepFilterFile(val name: String, val sha256: String, val size: Long)

internal const val DEEPFILTER_PATH = "denoise/dfn/"
private val VERSION = Regex("[0-9a-f]{16}")
private val SHA256 = Regex("[0-9a-f]{64}")
private val FILE_NAME = Regex("[A-Za-z0-9._-]+")
private val REQUIRED = listOf("zoo_deepfilter_wasm_bg.wasm", "model.bin", "deepfilter-worklet.js")
// 配信物は合わせて約 20MB。壊れた manifest で大きなファイルを書き続けないよう上限を置く
private const val MAX_TOTAL_BYTES = 64L * 1024 * 1024
// manifest はファイル 4 つほどの一覧。配信の誤りで大きな応答が返っても、メモリに読み続けない
internal const val MAX_MANIFEST_BYTES = 64 * 1024

/** manifest の本文を、上限まで読む。超えたら失敗にする（呼び出し側が取得の失敗として扱う）。 */
internal suspend fun readManifest(channel: io.ktor.utils.io.ByteReadChannel): String {
    val output = java.io.ByteArrayOutputStream()
    val buffer = ByteArray(8 * 1024)
    while (true) {
        val count = channel.readAvailable(buffer)
        if (count < 0) break
        check(output.size() + count <= MAX_MANIFEST_BYTES) { "manifest is too large" }
        output.write(buffer, 0, count)
    }
    return output.toString(Charsets.UTF_8.name())
}

/** Web の `parseDeepFilterManifest` と同じ検証。版とファイル名はパスに使うので、決まった形だけを受け付ける。 */
internal fun parseDeepFilterManifest(value: JsonElement): DeepFilterManifest {
    val row = value.jsonObject
    val version = row["version"]?.jsonPrimitive?.contentOrNull
    require(version != null && VERSION.matches(version)) { "invalid version" }
    val files = row["files"]!!.jsonArray.map { item ->
        val file = item.jsonObject
        val name = file["name"]?.jsonPrimitive?.contentOrNull
        val sha256 = file["sha256"]?.jsonPrimitive?.contentOrNull
        val size = file["size"]?.jsonPrimitive?.longOrNull
        require(name != null && FILE_NAME.matches(name) && !name.startsWith(".")) { "invalid name" }
        require(sha256 != null && SHA256.matches(sha256)) { "invalid sha256" }
        require(size != null && size > 0) { "invalid size" }
        DeepFilterFile(name, sha256, size)
    }
    // 合計が Long で桁あふれしないよう、足す前に残りの許容量と比べる
    files.fold(0L) { total, file ->
        require(file.size <= MAX_TOTAL_BYTES - total) { "too large" }
        total + file.size
    }
    require(REQUIRED.all { name -> files.any { it.name == name } }) { "missing files" }
    return DeepFilterManifest(version, files)
}

/** 取得元ごとの置き場所の名前。origin（scheme・host・port）のハッシュにして、パスに使えない文字を避ける。 */
internal fun deepFilterStoreName(base: String): String {
    val origin = runCatching {
        val uri = java.net.URI(base.trim())
        val scheme = uri.scheme?.lowercase() ?: return@runCatching null
        val host = uri.host?.lowercase() ?: return@runCatching null
        val port = if (uri.port >= 0) uri.port else if (scheme == "https") 443 else 80
        "$scheme://$host:$port"
    }.getOrNull() ?: base.trim()
    val hash = MessageDigest.getInstance("SHA-256").digest(origin.toByteArray())
    return hash.take(8).joinToString("") { "%02x".format(it) }
}

internal fun deepFilterContentType(name: String) = when {
    name.endsWith(".js") -> "application/javascript"
    name.endsWith(".wasm") -> "application/wasm"
    name.endsWith(".json") -> "application/json"
    else -> "application/octet-stream"
}

/**
 * 高品質の AI ノイズ除去（DeepFilterNet3）の配信物を、Web と同じサーバーの /denoise/dfn/ から取得して
 * アプリの領域（[dir]）に置く。APK には含めない。各ファイルは manifest の大きさと SHA-256 を照合してから置き、
 * 通話エンジン（WebView）には PhoneWebView が [asset] で返す（WebView 自身はネットワークに出ない）。
 *
 * 取得済みの版はそのまま使い、[ensure] のたびに新しい版がないかを確かめる。取り直しに失敗しても、
 * 取得済みの版があればそれを使い続ける。
 *
 * 置き場所は [root] の下で取得元（[base] の origin）ごとに分ける。接続先を切り替えたときに、
 * 前の接続先が配った JavaScript と Wasm を別の接続先の通話で動かさないため。
 */
class DeepFilterDownload(
    root: File,
    private val base: String,
    private val http: HttpClient,
    private val scope: CoroutineScope,
    private val io: CoroutineDispatcher = Dispatchers.IO,
) : DeepFilterSource {
    private val dir = File(root, deepFilterStoreName(base))
    override var state by mutableStateOf(DeepFilterState())
        private set
    private val restore = scope.async { readInstalled() }
    private var job: Job? = null

    override fun ensure() {
        if (job?.isActive == true || base.isBlank()) return
        job = scope.launch { refresh() }
    }

    /** 取得中なら終わるまで待つ（テスト用）。 */
    internal suspend fun join() { restore.join(); job?.join() }

    private suspend fun readInstalled(): DeepFilterManifest? {
        val local = withContext(io) { installed() }
        if (local != null) state = DeepFilterState(DeepFilterStatus.Ready, 1f)
        return local
    }

    private suspend fun fetchManifest() =
        http.prepareGet(endpoint(base, "${DEEPFILTER_PATH}manifest.json")).execute { response ->
            check(response.status.value == 200) { "manifest: ${response.status.value}" }
            withContext(Dispatchers.Default) {
                val raw = readManifest(response.bodyAsChannel())
                parseDeepFilterManifest(json.parseToJsonElement(raw))
            }
        }

    private suspend fun refresh() {
        try {
            val (local, manifest) = DisplayRead.parallel({
                // 初回の照合中でも配布情報を取りに行く。次回は新しく置いた版と比較する。
                val saved = if (restore.isCompleted) readInstalled() else restore.await()
                if (saved == null) state = DeepFilterState(DeepFilterStatus.Downloading, 0f)
                saved
            }, ::fetchManifest)
            if (local?.version != manifest.version) install(manifest, showProgress = local == null)
            state = DeepFilterState(DeepFilterStatus.Ready, 1f)
        } catch (cancel: CancellationException) {
            throw cancel
        } catch (_: Exception) {
            state = if (withContext(io) { installed() != null }) DeepFilterState(DeepFilterStatus.Ready, 1f) else DeepFilterState(DeepFilterStatus.Failed)
        }
    }

    private suspend fun install(manifest: DeepFilterManifest, showProgress: Boolean) {
        val publisher = currentCoroutineContext().minusKey(Job)
        val total = manifest.files.sumOf { it.size }.coerceAtLeast(1)
        var done = 0L
        val staging = File(dir, "${manifest.version}.partial")
        withContext(io) { staging.deleteRecursively(); staging.mkdirs() }
        try {
            for (file in manifest.files) {
                val digest = MessageDigest.getInstance("SHA-256")
                var size = 0L
                val target = File(staging, file.name)
                http.prepareGet(endpoint(base, "$DEEPFILTER_PATH${manifest.version}/${file.name}")).execute { response ->
                    check(response.status.value == 200) { "${file.name}: ${response.status.value}" }
                    val channel = response.bodyAsChannel()
                    withContext(io) {
                        target.outputStream().buffered().use { output ->
                            val buffer = ByteArray(64 * 1024)
                            var reported = 0f
                            while (true) {
                                currentCoroutineContext().ensureActive()
                                val count = channel.readAvailable(buffer)
                                if (count < 0) break
                                size += count
                                check(size <= file.size) { "${file.name} is too large" }
                                digest.update(buffer, 0, count)
                                output.write(buffer, 0, count)
                                val progress = (done + size).toFloat() / total
                                if (showProgress && progress - reported >= 0.01f) {
                                    reported = progress
                                    withContext(publisher) {
                                        state = DeepFilterState(DeepFilterStatus.Downloading, progress)
                                    }
                                }
                            }
                        }
                    }
                }
                check(size == file.size && digest.digest().joinToString("") { "%02x".format(it) } == file.sha256) {
                    "${file.name} does not match"
                }
                done += size
            }
            withContext(io) {
                val installedDir = File(dir, manifest.version)
                installedDir.deleteRecursively()
                check(staging.renameTo(installedDir)) { "rename failed" }
                // manifest は最後に置き換える（置き換えるまでは前の版を返し続ける）
                val next = File(dir, "manifest.json.partial")
                next.writeText(manifestJson(manifest))
                check(next.renameTo(File(dir, "manifest.json"))) { "rename failed" }
                dir.listFiles()?.filter { it.isDirectory && it.name != manifest.version }?.forEach { it.deleteRecursively() }
            }
        } finally {
            withContext(NonCancellable + io) { staging.deleteRecursively() }
        }
    }

    /** 置いてある版。manifest のファイルがすべて揃っていなければ null。 */
    internal fun installed(): DeepFilterManifest? = runCatching {
        val manifest = parseDeepFilterManifest(json.parseToJsonElement(File(dir, "manifest.json").readText()))
        val versionDir = File(dir, manifest.version)
        manifest.takeIf { it.files.all { file -> File(versionDir, file.name).length() == file.size } }
    }.getOrNull()

    /**
     * 通話エンジンが読む `/__zoo_phone__/denoise/dfn/...` のファイル。置いてある版の manifest にあるものだけを返す。
     * `path` は `/__zoo_phone__/` より後ろ（例: `denoise/dfn/manifest.json`）。
     */
    fun asset(path: String): File? {
        val rest = path.removePrefix(DEEPFILTER_PATH).takeIf { it != path } ?: return null
        val manifest = installed() ?: return null
        if (rest == "manifest.json") return File(dir, "manifest.json")
        val (version, name) = rest.split('/').takeIf { it.size == 2 } ?: return null
        if (version != manifest.version || manifest.file(name) == null) return null
        return File(File(dir, version), name)
    }

    private fun manifestJson(manifest: DeepFilterManifest) = buildJsonObject {
        put("version", manifest.version)
        putJsonArray("files") {
            manifest.files.forEach { file ->
                addJsonObject { put("name", file.name); put("sha256", file.sha256); put("size", file.size) }
            }
        }
    }.toString()
}
