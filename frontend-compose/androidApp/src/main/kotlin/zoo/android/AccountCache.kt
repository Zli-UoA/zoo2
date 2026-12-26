package zoo.android

import android.util.AtomicFile
import kotlinx.serialization.json.*
import java.io.File
import java.security.MessageDigest

/** Serialize readers, writers and logout, including work already dispatched to the IO pool. */
internal class AccountCache(private val directory: File, private val maxEntries: Int? = null) {
    private companion object {
        // Bound the number of locks while sharing one across instances for a directory.
        val directoryLocks = Array(64) { Any() }
    }

    private val lock = directoryLocks[(directory.absoluteFile.normalize().hashCode() and Int.MAX_VALUE) % directoryLocks.size]
    private var closed = false

    private fun file(key: String): AtomicFile {
        val name = MessageDigest.getInstance("SHA-256").digest(key.toByteArray())
            .joinToString("") { "%02x".format(it) }
        return AtomicFile(File(directory, name))
    }

    fun read(key: String): String? = synchronized(lock) {
        if (closed) return@synchronized null
        val file = file(key)
        // openRead also recovers an interrupted atomic write.
        try {
            file.openRead().bufferedReader(Charsets.UTF_8).use { it.readText() }
        } catch (_: java.io.FileNotFoundException) {
            null
        }
    }

    fun write(key: String, value: String): Unit = synchronized(lock) {
        if (closed) return@synchronized
        check(directory.isDirectory || directory.mkdirs()) { "Cannot create account cache" }
        val file = file(key)
        val stream = file.startWrite()
        try {
            stream.write(value.toByteArray(Charsets.UTF_8))
            file.finishWrite(stream)
        } catch (failure: Throwable) {
            file.failWrite(stream)
            throw failure
        }
        maxEntries?.let { limit ->
            val entries = directory.listFiles().orEmpty().filter { it.isFile && it.name.length == 64 }
            if (entries.size > limit) {
                entries.sortedByDescending { it.lastModified() }.drop(limit).forEach { AtomicFile(it).delete() }
            }
        }
    }

    // FCM reception and the open session can observe different encrypted channels concurrently.
    fun mergeEncryptionHistory(key: String, ids: JsonArray) = synchronized(lock) {
        val saved = read(key)?.let { zoo.json.parseToJsonElement(it).jsonArray }.orEmpty()
        val merged = (saved + ids).distinct()
        if (merged != saved) write(key, JsonArray(merged).toString())
    }

    fun updatePendingEncryption(key: String, token: String, id: String?) = synchronized(lock) {
        check(!closed)
        write(key, zoo.updatedPendingEncryption(read(key), token, id))
    }

    fun delete(key: String): Unit = synchronized(lock) {
        if (closed) return@synchronized
        file(key).delete()
    }

    fun clear(): Unit = synchronized(lock) {
        closed = true
        directory.deleteRecursively()
    }
}
