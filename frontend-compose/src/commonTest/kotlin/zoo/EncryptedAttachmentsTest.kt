package zoo

import io.ktor.client.HttpClient
import io.ktor.client.engine.mock.*
import io.ktor.http.*
import io.ktor.http.content.OutgoingContent
import io.ktor.http.content.TextContent
import kotlin.test.*
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.*

/** 暗号化した添付（#364）。暗号は XOR の偽物で、送る値と手順だけを確かめる（UniFFI は androidUnitTest）。 */
class EncryptedAttachmentsTest {
    private val plaintext = "ZOO2-E2EE-364-PLAINTEXT".encodeToByteArray()
    private val fileJson = buildJsonObject { put("v", "v2") }

    private object XorCipher : AttachmentCipher {
        override fun encrypt(plaintext: ByteArray) =
            EncryptedBytes(
                ByteArray(plaintext.size) { (plaintext[it].toInt() xor 0x5a).toByte() },
                buildJsonObject { put("v", "v2") },
            )

        override fun decrypt(file: JsonObject, ciphertext: ByteArray): ByteArray {
            assertEquals("v2", file.text("v"))
            return ByteArray(ciphertext.size) { (ciphertext[it].toInt() xor 0x5a).toByte() }
        }
    }

    private class Recorded {
        var presign: JsonObject? = null
        var uploaded: ByteArray? = null
        var uploadType: String? = null
        var uploadAuth: String? = null
        var urlRequests = 0
        var downloads = 0
        var urlStatus = HttpStatusCode.OK
    }

    private fun api(recorded: Recorded, stored: () -> ByteArray = { recorded.uploaded!! }): Pair<ZooApi, HttpClient> {
        val http =
            HttpClient(
                MockEngine { request ->
                    when {
                        request.url.encodedPath == "/api/attachments/presign" -> {
                            recorded.presign =
                                Json.parseToJsonElement((request.body as TextContent).text).jsonObject
                            respond(
                                """{"data":{"attachment_id":"att-1","upload_url":"https://s3.test/put","storage_key":"k"}}""",
                                headers = headersOf(HttpHeaders.ContentType, "application/json"),
                            )
                        }
                        request.url.host == "s3.test" && request.method == HttpMethod.Put -> {
                            val body = request.body as OutgoingContent.ByteArrayContent
                            recorded.uploaded = body.bytes()
                            recorded.uploadType = body.contentType?.toString()
                            recorded.uploadAuth = request.headers["X-Dev-User"]
                            respond("")
                        }
                        request.url.encodedPath == "/api/attachments/att-1/url" -> {
                            recorded.urlRequests++
                            if (recorded.urlStatus != HttpStatusCode.OK) respondError(recorded.urlStatus)
                            else respond(
                                """{"data":{"download_url":"https://s3.test/get"}}""",
                                headers = headersOf(HttpHeaders.ContentType, "application/json"),
                            )
                        }
                        request.url.host == "s3.test" -> {
                            recorded.downloads++
                            respond(stored())
                        }
                        else -> respondError(HttpStatusCode.NotFound)
                    }
                }
            )
        return ZooApi(Config("https://zoo.test", "/shapes", "alice", false), TestPlatform(), http) to http
    }

    private class TestPlatform : Platform {
        override suspend fun headers() = mapOf("X-Dev-User" to "alice")

        override suspend fun readCache(key: String): String? = null

        override suspend fun writeCache(key: String, value: String) {}

        override fun uuid() = "id"

        override fun now() = "2026-11-13T00:00:00Z"

        override fun navigate(path: String) {}

        override fun translate(key: String, args: Map<String, String>) = key

        override fun action(name: String) {}

        override fun time(timestamp: String) = timestamp

        override fun day(timestamp: String) = timestamp.take(10)
    }

    @Test
    fun uploadsOnlyTheCiphertextWithFixedMetadata() = runTest {
        val recorded = Recorded()
        val (api, http) = api(recorded)
        val info =
            uploadEncryptedAttachment(api, XorCipher, "channel-1", plaintext, "secret.txt", "text/plain")

        assertEquals(encryptedPresignBody("channel-1", plaintext.size), recorded.presign)
        assertEquals(ENCRYPTED_ATTACHMENT_FILE_NAME, recorded.presign!!.text("file_name"))
        assertEquals(ENCRYPTED_ATTACHMENT_CONTENT_TYPE, recorded.uploadType)
        // S3 には認証ヘッダーを渡さず、暗号文だけを上げる。
        assertNull(recorded.uploadAuth)
        assertFalse(recorded.uploaded!!.contentEquals(plaintext))
        assertFalse(recorded.uploaded!!.decodeToString().contains("PLAINTEXT"))

        assertEquals(
            encryptedAttachmentInfo("att-1", "secret.txt", "text/plain", plaintext.size, fileJson),
            info,
        )
        assertNull(info["width"])
        assertNull(info["sensitive"])
        http.close()
    }

    @Test
    fun downloadsAndDecryptsWithThePayloadKey() = runTest {
        val recorded = Recorded()
        val (api, http) = api(recorded)
        val info =
            uploadEncryptedAttachment(api, XorCipher, "channel-1", plaintext, "a.png", "image/png", 4, 3, true)
        assertEquals(4, info.getValue("width").jsonPrimitive.int)
        assertEquals(true, info.getValue("sensitive").jsonPrimitive.boolean)

        assertContentEquals(plaintext, fetchEncryptedAttachment(api, XorCipher, info))
        http.close()

        // 大きさが本文と違えば、平文を返さない。
        val (short, shortHttp) = api(recorded) { recorded.uploaded!!.copyOf(3) }
        assertTrue(runCatching { fetchEncryptedAttachment(short, XorCipher, info) }.isFailure)
        shortHttp.close()
    }

    @Test
    fun htmlPreviewBoundsBothDeclaredAndDownloadedBytes() = runTest {
        val recorded = Recorded()
        val (api, http) = api(recorded)
        val html = "<p>添付</p>".encodeToByteArray()
        val info = uploadEncryptedAttachment(api, XorCipher, "channel-1", html, "page.htm", "text/html")
        val limit = html.size.toLong()
        assertFailsWith<IllegalArgumentException> { fetchEncryptedAttachment(api, XorCipher, info, maxBytes = limit - 1) }
        assertEquals(0, recorded.urlRequests)
        assertContentEquals(html, fetchEncryptedAttachment(api, XorCipher, info, maxBytes = limit))
        recorded.uploaded = recorded.uploaded!! + 1
        assertFailsWith<IllegalArgumentException> { fetchEncryptedAttachment(api, XorCipher, info, maxBytes = limit) }
        http.close()
    }

    @Test
    fun reusesDecryptedPlaintextInMemoryButRechecksAccessEveryTime() = runTest {
        val recorded = Recorded()
        val (api, http) = api(recorded)
        val info = uploadEncryptedAttachment(api, XorCipher, "channel-1", plaintext, "a.txt", "text/plain")
        val cache = DecryptedAttachmentCache()

        assertContentEquals(plaintext, fetchEncryptedAttachment(api, XorCipher, info, cache))
        assertContentEquals(plaintext, fetchEncryptedAttachment(api, XorCipher, info, cache))
        // 2 回目も閲覧権限は確かめるが、暗号文の取得と復号はしない。
        assertEquals(2, recorded.urlRequests)
        assertEquals(1, recorded.downloads)

        // 別の鍵で同じ添付 ID を指す本文には、覚えた平文を出さない。
        val otherKey = buildJsonObject {
            info.forEach { (key, value) -> put(key, value) }
            put("file", buildJsonObject { put("v", "v2"); put("iv", "other") })
        }
        assertNotEquals(decryptedAttachmentKey(info), decryptedAttachmentKey(otherKey))

        // 拒否されたら、平文を消して失敗する。
        recorded.urlStatus = HttpStatusCode.NotFound
        assertFailsWith<ApiException> { fetchEncryptedAttachment(api, XorCipher, info, cache) }
        assertEquals(0, cache.size)
        recorded.urlStatus = HttpStatusCode.OK
        assertContentEquals(plaintext, fetchEncryptedAttachment(api, XorCipher, info, cache))
        assertEquals(2, recorded.downloads)
        http.close()
    }

    @Test
    fun decryptedCacheStaysWithinItsLimits() {
        val cache = DecryptedAttachmentCache(maxBytes = 10, maxEntries = 2)
        cache.put("a\n1", ByteArray(4))
        cache.put("b\n1", ByteArray(4))
        assertNotNull(cache.get("a\n1"))
        cache.put("c\n1", ByteArray(4))
        // 上限を超えたら、最近使っていないものから捨てる。
        assertNull(cache.get("b\n1"))
        assertNotNull(cache.get("a\n1"))
        cache.put("big\n1", ByteArray(11))
        assertNull(cache.get("big\n1"))
        cache.remove("a")
        assertNull(cache.get("a\n1"))
        assertEquals(1, cache.size)
    }

    @Test
    fun aFetchThatStartedBeforeARevocationDoesNotRefillTheCache() {
        val cache = DecryptedAttachmentCache()
        val revision = cache.begin("a")
        // 取得中に、同じ添付の閲覧が拒否されて平文が消された。
        cache.remove("a")
        cache.put(revision, "a\n1", ByteArray(1))
        assertNull(cache.get("a\n1"))
        cache.end("a")
        // 取得が終わったら記録を捨てるので、あとの取得は置ける。
        assertEquals(0, cache.pendingRemovals)
        val again = cache.begin("a")
        cache.put(again, "a\n1", ByteArray(1))
        cache.end("a")
        assertNotNull(cache.get("a\n1"))
        // ほかの添付が拒否されても、取得中だった添付の結果は置く。
        val before = cache.begin("c")
        cache.remove("b")
        cache.put(before, "c\n1", ByteArray(1))
        cache.end("c")
        assertNotNull(cache.get("c\n1"))
        // 取得中でない添付の拒否は記録しない（拒否された添付 ID を溜めない）。
        repeat(10) { cache.remove("gone-$it") }
        assertEquals(0, cache.pendingRemovals)
        // 全体を消したら（ログアウトなど）、取得中だったどの添付の結果も置かない。
        val beforeClear = cache.begin("d")
        cache.clear()
        cache.put(beforeClear, "d\n1", ByteArray(1))
        cache.end("d")
        assertNull(cache.get("d\n1"))
    }
}
