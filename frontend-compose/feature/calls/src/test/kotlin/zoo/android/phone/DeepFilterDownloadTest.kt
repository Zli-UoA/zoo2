package zoo.android.phone

import io.ktor.client.HttpClient
import io.ktor.client.engine.mock.MockEngine
import io.ktor.client.engine.mock.MockEngineConfig
import io.ktor.client.engine.mock.respond
import io.ktor.http.HttpStatusCode
import java.io.File
import java.security.MessageDigest
import kotlin.io.path.createTempDirectory
import kotlin.coroutines.CoroutineContext
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.*
import org.junit.Assert.*
import org.junit.Test
import zoo.phone.DeepFilterStatus

class DeepFilterDownloadTest {
    private val version = "0123456789abcdef"
    private val files = mapOf(
        "zoo_deepfilter_wasm_bg.wasm" to byteArrayOf(0, 97, 115, 109, 1, 0, 0, 0),
        "model.bin" to byteArrayOf(1, 2, 3, 4, 5),
        "deepfilter-worklet.js" to "registerProcessor()".toByteArray(),
    )
    private fun sha256(bytes: ByteArray) = MessageDigest.getInstance("SHA-256").digest(bytes).joinToString("") { "%02x".format(it) }
    private fun manifest(served: Map<String, ByteArray> = files) = buildJsonObject {
        put("version", version)
        putJsonArray("files") {
            files.forEach { (name, bytes) ->
                addJsonObject { put("name", name); put("sha256", sha256(bytes)); put("size", served.getValue(name).size) }
            }
        }
    }

    private fun client(served: Map<String, ByteArray>, requests: MutableList<String> = mutableListOf()) = HttpClient(MockEngine { request ->
        val path = request.url.encodedPath
        requests.add(path)
        when {
            path == "/denoise/dfn/manifest.json" -> respond(manifest(served).toString())
            path.startsWith("/denoise/dfn/$version/") -> served[path.substringAfterLast('/')]?.let { respond(it) }
                ?: respond("", HttpStatusCode.NotFound)
            else -> respond("", HttpStatusCode.NotFound)
        }
    })

    @Test fun manifestRejectsPathsAndMissingFiles() {
        val valid = manifest()
        assertEquals(version, parseDeepFilterManifest(valid).version)
        val badVersion = JsonObject(valid + ("version" to JsonPrimitive("../x")))
        assertThrows(Exception::class.java) { parseDeepFilterManifest(badVersion) }
        val badName = JsonObject(valid + ("files" to JsonArray(valid["files"]!!.jsonArray + buildJsonObject {
            put("name", "../evil.js"); put("sha256", "0".repeat(64)); put("size", 1)
        })))
        assertThrows(Exception::class.java) { parseDeepFilterManifest(badName) }
        val missing = JsonObject(valid + ("files" to JsonArray(valid["files"]!!.jsonArray.filter {
            it.jsonObject["name"]!!.jsonPrimitive.content != "model.bin"
        })))
        assertThrows(Exception::class.java) { parseDeepFilterManifest(missing) }
    }

    @Test fun downloadsVerifiesAndServesOnlyTheInstalledVersion() = runTest {
        val dir = createTempDirectory().toFile()
        try {
            val download = DeepFilterDownload(dir, "https://zoo.example", client(files), this)
            assertEquals(DeepFilterStatus.Idle, download.state.status)
            assertNull(download.asset("denoise/dfn/manifest.json"))
            download.ensure()
            download.join()
            assertEquals(DeepFilterStatus.Ready, download.state.status)
            assertEquals(File(File(dir, deepFilterStoreName("https://zoo.example")), "manifest.json"), download.asset("denoise/dfn/manifest.json"))
            assertArrayEquals(files.getValue("model.bin"), download.asset("denoise/dfn/$version/model.bin")!!.readBytes())
            assertNull(download.asset("denoise/dfn/$version/other.js"))
            assertNull(download.asset("denoise/dfn/fedcba9876543210/model.bin"))
            assertNull(download.asset("engine.js"))
            // 置いた版は、次に作ったときにも取得済みとして使う
            val restored = DeepFilterDownload(dir, "https://zoo.example/", client(files), this)
            restored.join()
            assertEquals(DeepFilterStatus.Ready, restored.state.status)
        } finally { dir.deleteRecursively() }
    }

    @OptIn(kotlinx.coroutines.ExperimentalCoroutinesApi::class)
    @Test fun refreshStartsDuringRestoreAndAnOutageKeepsTheInstalledVersion() = runTest {
        val dir = createTempDirectory().toFile()
        val release = CompletableDeferred<Unit>()
        val network = StandardTestDispatcher(testScheduler)
        var requests = 0
        val http = HttpClient(MockEngine(MockEngineConfig().apply {
            dispatcher = network
            addHandler {
                requests++
                release.await()
                respond("", HttpStatusCode.ServiceUnavailable)
            }
        }))
        try {
            val base = "https://zoo.example"
            client(files).use { DeepFilterDownload(dir, base, it, this).apply { ensure(); join() } }
            val reads = mutableListOf<Runnable>()
            var blocked = true
            val io = object : CoroutineDispatcher() {
                override fun dispatch(context: CoroutineContext, block: Runnable) {
                    if (blocked) reads += block else Dispatchers.IO.dispatch(context, block)
                }
            }
            val restored = DeepFilterDownload(dir, base, http, this, io)
            restored.ensure()
            restored.ensure()
            runCurrent()
            val concurrent = requests
            blocked = false
            reads.forEach { it.run() }
            runCurrent()
            val duringRefresh = restored.state.status
            release.complete(Unit)
            restored.join()
            assertEquals(1, concurrent)
            assertEquals(1, requests)
            assertEquals(DeepFilterStatus.Ready, duringRefresh)
            assertEquals(DeepFilterStatus.Ready, restored.state.status)
            assertArrayEquals(files.getValue("model.bin"), restored.asset("denoise/dfn/$version/model.bin")!!.readBytes())
        } finally {
            release.complete(Unit)
            http.close()
            dir.deleteRecursively()
        }
    }

    @Test fun anotherServerDoesNotUseTheInstalledFiles() = runTest {
        val dir = createTempDirectory().toFile()
        try {
            DeepFilterDownload(dir, "https://zoo.example", client(files), this).apply { ensure(); join() }
            // 配信物のない接続先では、別の接続先で取得したものを使わずに失敗にする
            val other = DeepFilterDownload(dir, "https://other.example", HttpClient(MockEngine { respond("", HttpStatusCode.NotFound) }), this)
            assertEquals(DeepFilterStatus.Idle, other.state.status)
            assertNull(other.asset("denoise/dfn/manifest.json"))
            other.ensure()
            other.join()
            assertEquals(DeepFilterStatus.Failed, other.state.status)
            assertNull(other.asset("denoise/dfn/$version/model.bin"))
        } finally { dir.deleteRecursively() }
    }

    @Test fun manifestRejectsSizesWhoseTotalOverflows() {
        val huge = buildJsonObject {
            put("version", version)
            putJsonArray("files") {
                files.keys.forEach { name ->
                    addJsonObject { put("name", name); put("sha256", "0".repeat(64)); put("size", Long.MAX_VALUE / 2 + 1) }
                }
            }
        }
        assertThrows(Exception::class.java) { parseDeepFilterManifest(huge) }
        assertNotEquals(deepFilterStoreName("https://a.example"), deepFilterStoreName("https://b.example"))
        assertEquals(deepFilterStoreName("https://a.example"), deepFilterStoreName("https://A.example:443/"))
    }

    @Test fun corruptedFilesAreNotInstalled() = runTest {
        val dir = createTempDirectory().toFile()
        try {
            val corrupted = files + ("model.bin" to byteArrayOf(9, 9, 9, 9, 9))
            val download = DeepFilterDownload(dir, "https://zoo.example", client(corrupted), this)
            download.ensure()
            download.join()
            assertEquals(DeepFilterStatus.Failed, download.state.status)
            assertNull(download.installed())
            assertEquals(emptyList<File>(), dir.walk().filter { it.isFile }.toList())
        } finally { dir.deleteRecursively() }
    }

    @Test fun oversizedManifestFailsWithoutInstalling() = runTest {
        val dir = createTempDirectory().toFile()
        try {
            // 有効な manifest の末尾に空白を足して、上限を 1 バイト超える（配信物は正しいものを返す）。
            // 上限がなければ取得できてしまうので、上限を外す回帰を検出できる
            val text = manifest().toString()
            val padded = text + " ".repeat(MAX_MANIFEST_BYTES + 1 - text.toByteArray().size)
            assertEquals(MAX_MANIFEST_BYTES + 1, padded.toByteArray().size)
            val engine = MockEngine { request ->
                val path = request.url.encodedPath
                when {
                    path == "/denoise/dfn/manifest.json" -> respond(padded)
                    path.startsWith("/denoise/dfn/$version/") -> files[path.substringAfterLast('/')]?.let { respond(it) }
                        ?: respond("", HttpStatusCode.NotFound)
                    else -> respond("", HttpStatusCode.NotFound)
                }
            }
            val download = DeepFilterDownload(dir, "https://zoo.example", HttpClient(engine), this)
            download.ensure()
            download.join()
            assertEquals(DeepFilterStatus.Failed, download.state.status)
            assertNull(download.installed())
        } finally { dir.deleteRecursively() }
    }
}
