package zoo.android

import android.content.Context
import android.database.sqlite.SQLiteDatabase
import android.database.sqlite.SQLiteOpenHelper
import java.io.File
import java.util.UUID
import zoo.ConversationViewport

internal const val DISPLAY_BUDGET = 64L * 1024 * 1024

/** One handle per login. Never let an old writer acquire the replacement handle. */
class DisplayDatabase private constructor(
    context: Context,
    internal val file: File,
    private val legacy: File,
    private val budget: Long,
    private val trace: ((String, Array<out Any?>) -> Unit)?,
) {
    companion object {
        private val active = mutableMapOf<File, DisplayDatabase>()

        @Synchronized fun open(
            context: Context, account: ShareAccount, workspace: String = "/api/workspace",
            budget: Long = DISPLAY_BUDGET,
            trace: ((String, Array<out Any?>) -> Unit)? = null,
        ): DisplayDatabase {
            val key = listOf(account.server, workspace, account.userId).joinToString("") { "${it.length}:$it" }
            val path = context.noBackupFilesDir.resolve("display/${AttachmentImageDiskCache.digest(key)}.db")
            return active.getOrPut(path) {
                DisplayDatabase(context.applicationContext, path,
                    accountCacheDirectory(context, account.server, account.userId), budget, trace)
            }
        }
    }

    internal val viewing = java.util.concurrent.ConcurrentHashMap.newKeySet<String>()
    // Accessed within transaction(), which serializes viewers that share an account.
    internal val scopedViewers = mutableMapOf<String, Int>()
    private val login = UUID.randomUUID().toString()
    private val pending = File("$file.purge")
    @Volatile private var closed = false
    private val helper = object : SQLiteOpenHelper(context, file.absolutePath, null, 1) {
        override fun onConfigure(db: SQLiteDatabase) {
            db.setForeignKeyConstraintsEnabled(true)
        }

        override fun onCreate(db: SQLiteDatabase) {
            db.execSQL("CREATE TABLE kv_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)")
            db.execSQL("INSERT INTO kv_meta VALUES ('schema_version',1),('bytes',0),('committed_version',0),('clock',0)")
            db.execSQL("CREATE TABLE invalidation_marks (target TEXT PRIMARY KEY, target_generation INTEGER NOT NULL, blocked INTEGER NOT NULL)")
            db.execSQL("CREATE INDEX blocked_targets ON invalidation_marks(blocked,target)")
            db.execSQL("""CREATE TABLE windows (
                id TEXT PRIMARY KEY, scope TEXT NOT NULL, parent TEXT,
                first_created_at TEXT, first_id TEXT, last_created_at TEXT, last_id TEXT,
                has_older INTEGER, has_newer INTEGER, anchor_id TEXT, anchor_px INTEGER, follow_tail INTEGER,
                committed_version INTEGER NOT NULL, bytes INTEGER NOT NULL, accessed INTEGER NOT NULL, protected INTEGER NOT NULL)""")
            db.execSQL("CREATE INDEX lru ON windows(protected, accessed, id)")
            db.execSQL("""CREATE TABLE entities (
                id TEXT REFERENCES windows(id) ON DELETE CASCADE, part INTEGER, type TEXT NOT NULL,
                body BLOB NOT NULL, bytes INTEGER NOT NULL, updated INTEGER NOT NULL, accessed INTEGER NOT NULL,
                login_generation TEXT NOT NULL, target_generation INTEGER NOT NULL, PRIMARY KEY(id,part))""")
            db.execSQL("""CREATE TABLE window_members (
                window_id TEXT REFERENCES windows(id) ON DELETE CASCADE, position INTEGER,
                entity_id TEXT NOT NULL, PRIMARY KEY(window_id,position))""")
            db.execSQL("CREATE INDEX reverse_members ON window_members(entity_id,window_id)")
            db.execSQL("""CREATE TABLE dependencies (
                window_id TEXT REFERENCES windows(id) ON DELETE CASCADE, target TEXT,
                PRIMARY KEY(window_id,target))""")
            db.execSQL("CREATE INDEX reverse_targets ON dependencies(target,window_id)")
        }

        override fun onUpgrade(db: SQLiteDatabase, oldVersion: Int, newVersion: Int) {
            error("Unsupported display schema $oldVersion")
        }

        override fun onOpen(db: SQLiteDatabase) {
            db.execSQL("INSERT OR REPLACE INTO kv_meta VALUES ('login_generation',?)", arrayOf<Any?>(login))
            // A viewer pin belongs only to the previous process.
            db.execSQL("UPDATE windows SET protected=0 WHERE protected=2")
        }
    }

    private fun purge(): Boolean {
        val legacyRemoved = !legacy.exists() || legacy.deleteRecursively()
        SQLiteDatabase.deleteDatabase(file)
        val dbRemoved = listOf("", "-shm", "-wal", "-journal").none { File("$file$it").exists() }
        return legacyRemoved && dbRemoved && (!pending.exists() || pending.delete())
    }

    internal fun stopWrites() { closed = true }

    fun close(erase: Boolean) = synchronized(Companion) {
        if (active[file] !== this) return@synchronized
        closed = true
        synchronized(this) {
            active.remove(file)
            helper.close()
            if (erase) {
                file.parentFile!!.mkdirs()
                runCatching { pending.createNewFile() }
                purge() // The marker gates all subsequent opens until deletion succeeds.
            }
        }
    }

    @Synchronized internal fun <T> transaction(commitIf: () -> Boolean = { true }, block: Tx.() -> T): T? {
        if (closed) return null
        file.parentFile!!.mkdirs()
        if (pending.exists() && !purge()) return null
        val db = helper.writableDatabase
        val tx = Tx(db)
        db.beginTransaction()
        val result = try {
            if (tx.meta("login_generation") != login) return null
            val result = tx.block()
            if (closed || !tx.trim() || !commitIf()) return null
            db.setTransactionSuccessful()
            result
        } finally {
            db.endTransaction()
        }
        tx.finishCommit()
        return result
    }

    internal inner class Tx(private val db: SQLiteDatabase) {
        private val cleanup = mutableListOf<() -> Unit>()
        private val imports = mutableSetOf<String>()

        fun afterCommit(action: () -> Unit) {
            cleanup += action
        }

        fun finishCommit() {
            cleanup.forEach { runCatching(it) }
        }

        fun importWindow(window: DisplayWindow) {
            put(window)
            imports += window.id
        }
        private fun execute(sql: String, args: Array<out Any?>) {
            trace?.invoke(sql, args)
            db.execSQL(sql, args)
        }

        private fun query(sql: String, args: Array<out String>): android.database.Cursor {
            trace?.invoke(sql, args)
            return db.rawQuery(sql, args)
        }

        private fun scalar(sql: String, vararg args: String): String? =
            query(sql, args).use { if (it.moveToFirst()) it.getString(0) else null }

        fun meta(key: String) = scalar("SELECT value FROM kv_meta WHERE key=?", key)
        fun set(key: String, value: String) =
            execute("INSERT OR REPLACE INTO kv_meta VALUES (?,?)", arrayOf(key, value))

        private fun mark(key: String) = set("m:$key", "1")
        private fun increment(key: String, delta: Long = 1): Long {
            execute("UPDATE kv_meta SET value=value+? WHERE key=?", arrayOf<Any?>(delta, key))
            return meta(key)!!.toLong()
        }

        private fun references(sql: String, arg: String) = buildSet {
            query(sql, arrayOf(arg)).use { while (it.moveToNext()) add(it.getString(0)) }
        }

        fun referringTo(id: String) = references(
            "SELECT window_id FROM window_members WHERE entity_id=?", id)

        // The replies key prefix ends in colon. Semicolon is its exclusive binary successor.
        fun replyWindowContaining(id: String, prefix: String): String? = scalar(
            "SELECT window_id FROM window_members WHERE entity_id=? AND window_id>=? AND window_id<? ORDER BY window_id LIMIT 1",
            id, prefix, prefix.dropLast(1) + ";",
        )

        fun blockedTargets(ids: Collection<String>): Set<String> = buildSet {
            // Stay within the parameter limit on API 26 and avoid enumerating past revocations.
            ids.distinct().chunked(400).forEach { batch ->
                val placeholders = batch.joinToString(",") { "?" }
                val sql = "SELECT target FROM invalidation_marks WHERE blocked=1 AND target IN ($placeholders)"
                query(sql, batch.toTypedArray()).use {
                    while (it.moveToNext()) add(it.getString(0))
                }
            }
        }

        fun windowScope(id: String): String? = scalar("SELECT scope FROM windows WHERE id=?", id)

        fun generation(target: String) = scalar(
            "SELECT target_generation FROM invalidation_marks WHERE target=?", target)?.toLong() ?: 0L
        fun blocked(target: String) = scalar("SELECT blocked FROM invalidation_marks WHERE target=?", target) == "1"

        fun invalidate(target: String, block: Boolean = true) {
            execute("INSERT OR REPLACE INTO invalidation_marks VALUES (?,?,?)",
                arrayOf<Any?>(target, generation(target) + 1, if (block) 1 else 0))
            revokeDisplay(setOf(target))
        }

        fun displayGeneration(): Long = meta("display_generation")?.toLong() ?: 0L

        fun displayVersion(): Long = meta("committed_version")!!.toLong()

        fun replyHistoryGeneration(repliesKey: String): Long =
            meta("reply-history:$repliesKey")?.toLong() ?: 0

        fun clearReplyHistory(repliesKey: String) {
            set("reply-history:$repliesKey", version.toString())
        }

        fun containsMessage(key: String, id: String): Boolean =
            scalar("SELECT 1 FROM window_members WHERE entity_id=? AND window_id=?", id, key) != null

        fun windowVersion(key: String): Long? =
            scalar("SELECT committed_version FROM windows WHERE id=?", key)?.toLong()

        fun supersededDisplay(key: String, expected: Long): Boolean =
            (key != zoo.ActivityPubDisplay.notifications &&
                (windowVersion(key) ?: 0) > expected) ||
                (meta("apub_audience_version")?.toLong() ?: 0) > expected

        fun hasNewerPostDisplay(target: String, expected: Long): Boolean = scalar(
            "SELECT 1 FROM dependencies AS d INDEXED BY reverse_targets CROSS JOIN windows w ON w.id=d.window_id " +
                "WHERE d.target=? AND w.committed_version>CAST(? AS INTEGER) AND w.id<>? LIMIT 1",
            target, expected.toString(), zoo.ActivityPubDisplay.notifications,
        ) != null

        fun revokeDisplay(targets: Set<String>) {
            if (targets.isEmpty()) return
            targets.flatMapTo(mutableSetOf()) {
                references("SELECT window_id FROM dependencies WHERE target=?", it)
            }.forEach(::delete)
            val version = increment("committed_version").toString()
            set("display_generation", version)
            if (zoo.ActivityPubDisplay.audience in targets) set("apub_audience_version", version)
        }

        fun delete(id: String) {
            if (!id.startsWith("conversation:") && !id.startsWith(zoo.ActivityPubDisplay.prefix)) mark(id)
            val size = scalar("SELECT bytes FROM windows WHERE id=?", id)?.toLong() ?: return
            execute("DELETE FROM windows WHERE id=?", arrayOf<Any?>(id))
            increment("bytes", -size)
        }

        fun protectStartup(id: String) {
            execute("UPDATE windows SET protected=1 WHERE id=? AND protected<>1", arrayOf(id))
        }

        fun pin(id: String, visible: Boolean) {
            execute("UPDATE windows SET protected=? WHERE id=? AND protected<>1", arrayOf<Any?>(if (visible) 2 else 0, id))
        }

        fun viewport(id: String): ConversationViewport? =
            query("SELECT anchor_id, anchor_px, follow_tail FROM windows WHERE id=?", arrayOf(id)).use { cursor ->
                if (!cursor.moveToFirst()) return@use null
                val anchor = cursor.getString(0)
                val follow = cursor.getInt(2) == 1
                if (anchor == null && !follow) null else ConversationViewport(anchor, cursor.getInt(1), follow)
            }

        private fun update(sql: String, args: Array<out Any?>): Int {
            trace?.invoke(sql, args)
            return db.compileStatement(sql).use { statement ->
                args.forEachIndexed { index, value ->
                    android.database.DatabaseUtils.bindObjectToProgram(statement, index + 1,
                        if (value is Boolean) if (value) 1 else 0 else value)
                }
                statement.executeUpdateDelete()
            }
        }

        // Null means no write, false means the missing anchor was cleared.
        fun saveViewport(id: String, position: ConversationViewport, clearMissing: Boolean = false): Boolean? {
            val found = position.followTail || position.messageId?.let {
                containsMessage(id, it)
            } == true
            if (!found && !clearMissing) return null
            val updated = update("UPDATE windows SET anchor_id=?, anchor_px=?, follow_tail=? WHERE id=?",
                arrayOf<Any?>(position.messageId.takeIf { found }, if (found) position.offset else 0,
                    found && position.followTail, id)) > 0
            return if (updated) found else null
        }

        fun read(id: String): String? {
            val size = scalar("SELECT bytes FROM windows WHERE id=?", id)?.toInt() ?: return null
            require(size.toLong() in 0..budget)
            val body = ByteArray(size)
            var offset = 0
            query("SELECT body FROM entities WHERE id=? ORDER BY part", arrayOf(id)).use { cursor ->
                while (cursor.moveToNext()) {
                    val part = cursor.getBlob(0)
                    part.copyInto(body, offset)
                    offset += part.size
                }
            }
            if (offset != size) {
                delete(id)
                return null
            }
            execute("UPDATE windows SET accessed=? WHERE id=?", arrayOf<Any?>(increment("clock"), id))
            execute("UPDATE entities SET accessed=? WHERE id=?", arrayOf<Any?>(System.currentTimeMillis(), id))
            return body.decodeToString()
        }

        private val version by lazy { increment("committed_version") }

        fun put(window: DisplayWindow, retainedVersion: Long? = null) = with(window) {
            require(blockedTargets(targets).isEmpty())
            val data = json.toByteArray()
            require(data.size <= budget)
            val pinned = scalar("SELECT protected FROM windows WHERE id=?", id) == "2"
            delete(id)
            execute("INSERT INTO windows VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)", arrayOf<Any?>(
                id, scope, parent, first?.first, first?.second, last?.first, last?.second,
                hasOlder, hasNewer, anchor, pixels, followTail, retainedVersion ?: version, data.size, increment("clock"),
                if (startup) 1 else if (visible || pinned) 2 else 0))
            val now = System.currentTimeMillis()
            val epoch = targets.singleOrNull()?.let(::generation) ?: retainedVersion ?: version
            // Keep each CursorWindow row below the platform limit even for large Shape snapshots.
            val chunkSize = 256 * 1024
            for (start in data.indices step chunkSize) {
                val chunk = data.copyOfRange(start, minOf(start + chunkSize, data.size))
                execute("INSERT INTO entities VALUES (?,?,?,?,?,?,?,?,?)",
                    arrayOf<Any?>(id, start / chunkSize, scope, chunk, chunk.size, now, now, login, epoch))
            }
            members.forEachIndexed { index, member ->
                execute("INSERT INTO window_members VALUES (?,?,?)", arrayOf<Any?>(id, index, member))
            }
            targets.forEach { execute("INSERT INTO dependencies VALUES (?,?)", arrayOf<Any?>(id, it)) }
            increment("bytes", data.size.toLong())
            Unit
        }

        fun trim(): Boolean {
            while (meta("bytes")!!.toLong() > budget) {
                val victim = scalar("SELECT id FROM windows WHERE protected=0 ORDER BY accessed,id LIMIT 1") ?: return false
                // Keep the source and its migration mark pending if the imported window cannot fit.
                if (victim in imports) return false
                delete(victim)
            }
            return true
        }
    }
}
