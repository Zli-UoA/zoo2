package zoo

import io.ktor.http.encodeURLParameter
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.long
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put

/*
 * 暗号化チャンネルの添付（#364。docs/e2ee.md の「暗号化した添付」）。
 *
 * ファイルはクライアントで AES-256-CTR で暗号化してから S3 に上げ、鍵、IV、ハッシュと本当のファイル名、
 * MIME、画像の大きさは、Megolm で暗号化する本文の `attachments`（zoo-crypto の `AttachmentInfo`）に入れる。
 * サーバーには、決まったファイル名と Content-Type と暗号文の大きさだけを渡す。React（Web）の
 * `frontend/src/lib/e2ee/attachments.ts` と同じ手順。
 */

/** zoo-crypto の `ENCRYPTED_ATTACHMENT_FILE_NAME`。 */
const val ENCRYPTED_ATTACHMENT_FILE_NAME = "encrypted.bin"

/** zoo-crypto の `ENCRYPTED_ATTACHMENT_CONTENT_TYPE`。 */
const val ENCRYPTED_ATTACHMENT_CONTENT_TYPE = "application/octet-stream"

/** 暗号化の結果。`file` は Matrix の `EncryptedFile`（鍵を含むので、ログに出さない）。 */
class EncryptedBytes(val ciphertext: ByteArray, val file: JsonObject)

/** 添付の暗号化と復号（Android では zoo-crypto の UniFFI。`zoo.crypto.UniffiAttachmentCipher`）。 */
interface AttachmentCipher {
    fun encrypt(plaintext: ByteArray): EncryptedBytes

    /** 暗号文のハッシュを確かめてから復号する。合わなければ投げる。 */
    fun decrypt(file: JsonObject, ciphertext: ByteArray): ByteArray
}

/** 暗号化チャンネルの `POST /api/attachments/presign` の本文。決まった値と暗号文の大きさだけを送る。 */
fun encryptedPresignBody(channel: String, ciphertextSize: Int): JsonObject = buildJsonObject {
    put("channel_id", channel)
    put("file_name", ENCRYPTED_ATTACHMENT_FILE_NAME)
    put("file_size", ciphertextSize.toLong())
    put("content_type", ENCRYPTED_ATTACHMENT_CONTENT_TYPE)
}

/** 本文の `attachments` に入れる 1 つの添付（zoo-crypto の `AttachmentInfo` と同じ JSON）。 */
fun encryptedAttachmentInfo(
    attachmentId: String,
    name: String,
    mimetype: String,
    size: Int,
    file: JsonObject,
    width: Int? = null,
    height: Int? = null,
    sensitive: Boolean = false,
): JsonObject = buildJsonObject {
    put("attachment_id", attachmentId)
    put("name", name)
    put("mimetype", mimetype)
    put("size", size.toLong())
    if (width != null && height != null) {
        put("width", width)
        put("height", height)
    }
    if (sensitive) put("sensitive", true)
    put("file", file)
}

/**
 * `plaintext` を暗号化して上げ、本文の `attachments` に入れる値を返す。送信の `attachment_ids` には
 * 返した値の `attachment_id` を入れる。平文はサーバーにも S3 にも渡さない。
 */
suspend fun uploadEncryptedAttachment(
    api: RequestApi,
    cipher: AttachmentCipher,
    channel: String,
    plaintext: ByteArray,
    name: String,
    mimetype: String,
    width: Int? = null,
    height: Int? = null,
    sensitive: Boolean = false,
): JsonObject {
    val encrypted = cipher.encrypt(plaintext)
    val presign =
        attachmentPayload(
            api.request(
                "/api/attachments/presign",
                "POST",
                encryptedPresignBody(channel, encrypted.ciphertext.size),
            )
        )
    val attachmentId = presign.text("attachment_id")
    require(attachmentId.isNotEmpty())
    api.putBytes(presign.text("upload_url"), encrypted.ciphertext, ENCRYPTED_ATTACHMENT_CONTENT_TYPE)
    return encryptedAttachmentInfo(
        attachmentId,
        name,
        mimetype,
        plaintext.size,
        encrypted.file,
        width,
        height,
        sensitive,
    )
}

/**
 * 本文の `attachments` の 1 つ（`info`）を取得して復号する。暗号文のハッシュが本文の値と合わなければ投げる
 * （サーバーや S3 が中身を差し替えても、平文を返さない）。
 */
/**
 * 復号した添付の、セッション内のメモリだけの上限付き LRU（#945。Web の `decryptedAttachmentCache.ts` と同じ考え方）。
 *
 * 平文は端末のストレージに書かない。持ち主（接続中の画面の状態）がログアウト・アカウント切替で捨てられると、
 * いっしょに捨てられる。開くたびに `GET /api/attachments/{id}/url` で閲覧権限を確かめ、拒否（401/403/404/410）
 * されたら、その添付の平文を消す（[fetchEncryptedAttachment]）。
 *
 * キーは添付 ID だけでなく、本文の鍵、IV、ハッシュ、MIME、大きさを含める。同じ `attachment_id` を別の鍵で指す
 * メッセージに、ほかのメッセージの平文を出さないため。
 */
class DecryptedAttachmentCache(
    private val maxBytes: Long = DECRYPTED_ATTACHMENT_CACHE_MAX_BYTES,
    private val maxEntries: Int = DECRYPTED_ATTACHMENT_CACHE_MAX_ENTRIES,
) {
    private val entries = LinkedHashMap<String, ByteArray>()
    private var bytes = 0L
    /** 平文を消すたびに進む番号。取得の開始時に読み、取得中に消された結果を戻さないために使う。 */
    var revision = 0L
        private set
    private var clearedAt = 0L
    /**
     * 取得中の添付ごとの、最後に [remove] した時の [revision]。取得中のものがない添付は記録せず、
     * その添付の最後の取得が終わったら（[end]）捨てる。拒否された添付 ID をセッション中に溜めない。
     */
    private val removedAt = HashMap<String, Long>()
    /** 取得中に拒否された記録の数（テスト用）。 */
    val pendingRemovals: Int get() = removedAt.size
    /** 添付ごとの、取得中の数（[begin] から [end] まで）。 */
    private val inFlight = HashMap<String, Int>()

    /** 取得を始めるときに呼び、[put] に渡す [revision] を返す。終わったら必ず [end] を呼ぶ。 */
    fun begin(attachmentId: String): Long {
        inFlight[attachmentId] = (inFlight[attachmentId] ?: 0) + 1
        return revision
    }

    /** [begin] した取得が終わった（成功・失敗とも）。 */
    fun end(attachmentId: String) {
        val left = (inFlight[attachmentId] ?: 1) - 1
        if (left > 0) {
            inFlight[attachmentId] = left
        } else {
            inFlight.remove(attachmentId)
            removedAt.remove(attachmentId)
        }
    }

    /**
     * [revision] を読んでから今までに、その添付が [remove] されず、全体も [clear] されていなければ、
     * 平文を置く。ほかの添付の [remove] には左右されない。
     */
    fun put(revision: Long, key: String, value: ByteArray) {
        val removed = removedAt[key.substringBefore('\n')] ?: 0L
        if (clearedAt <= revision && removed <= revision) put(key, value)
    }

    val size: Int get() = entries.size

    fun get(key: String): ByteArray? {
        val value = entries.remove(key) ?: return null
        entries[key] = value
        return value
    }

    fun put(key: String, value: ByteArray) {
        if (value.size > maxBytes) return
        entries.remove(key)?.let { bytes -= it.size }
        entries[key] = value
        bytes += value.size
        while (bytes > maxBytes || entries.size > maxEntries) {
            val oldest = entries.keys.first()
            bytes -= entries.remove(oldest)!!.size
        }
    }

    /** 1 つの添付（どの鍵の版も）の平文を消す。 */
    fun remove(attachmentId: String) {
        ++revision
        if (attachmentId in inFlight) removedAt[attachmentId] = revision
        val prefix = "$attachmentId\n"
        entries.keys.filter { it.startsWith(prefix) }.forEach { bytes -= entries.remove(it)!!.size }
    }

    fun clear() {
        clearedAt = ++revision
        removedAt.clear()
        entries.clear()
        bytes = 0
    }
}

/** 平文を置いておく量の上限（既定）。添付 1 件の上限（[MAX_ATTACHMENT_BYTES]）より大きくする。 */
const val DECRYPTED_ATTACHMENT_CACHE_MAX_BYTES = 64L * 1024 * 1024

/** 置いておく件数の上限（既定）。 */
const val DECRYPTED_ATTACHMENT_CACHE_MAX_ENTRIES = 100

fun decryptedAttachmentKey(info: JsonObject): String {
    val file = info["file"] as? JsonObject
    return listOf(
        info.text("attachment_id"),
        (file?.get("key") as? JsonObject)?.text("k").orEmpty(),
        file?.text("iv").orEmpty(),
        (file?.get("hashes") as? JsonObject)?.text("sha256").orEmpty(),
        info.text("mimetype"),
        info["size"]?.jsonPrimitive?.content.orEmpty(),
    ).joinToString("\n")
}

/**
 * 暗号文を取得して復号する。`cache` を渡すと、閲覧権限を `/url` で確かめたうえで、復号済みの平文を使い回す
 * （暗号文の取得と復号をやり直さない）。拒否されたら、その添付の平文を `cache` から消して失敗する。
 */
suspend fun fetchEncryptedAttachment(
    api: RequestApi,
    cipher: AttachmentCipher,
    info: JsonObject,
    cache: DecryptedAttachmentCache? = null,
    maxBytes: Long? = null,
    authorize: suspend (String) -> String = { id ->
        attachmentPayload(api.request("/api/attachments/${id.encodeURLParameter()}/url")).text("download_url")
    },
): ByteArray {
    if (maxBytes != null) require(info.getValue("size").jsonPrimitive.long in 0..maxBytes)
    val id = info.text("attachment_id")
    val revision = cache?.begin(id) ?: 0L
    try {
        return fetchEncryptedAttachment(api, cipher, info, cache, id, revision, maxBytes, authorize)
    } finally {
        cache?.end(id)
    }
}

private suspend fun fetchEncryptedAttachment(
    api: RequestApi,
    cipher: AttachmentCipher,
    info: JsonObject,
    cache: DecryptedAttachmentCache?,
    id: String,
    revision: Long,
    maxBytes: Long?,
    authorize: suspend (String) -> String,
): ByteArray {
    val url =
        try {
            authorize(id)
        } catch (failure: ApiException) {
            if (failure.status in setOf(401, 403, 404, 410)) cache?.remove(id)
            throw failure
        }
    val key = decryptedAttachmentKey(info)
    cache?.get(key)?.let { return it }
    // AES-CTR の暗号文は平文と同じ長さ。復号前にも上限を適用する。
    val ciphertext = if (maxBytes == null) api.getBytes(url) else api.getBytes(url, maxBytes)
    val plaintext = cipher.decrypt(info.getValue("file").jsonObject, ciphertext)
    check(plaintext.size.toLong() == info.getValue("size").jsonPrimitive.long) {
        "attachment size mismatch"
    }
    // 取得中に閲覧を拒否されて消された添付は、キャッシュに戻さない。
    cache?.put(revision, key, plaintext)
    return plaintext
}
