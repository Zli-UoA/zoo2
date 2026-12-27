package zoo.android

import android.content.Context
import kotlinx.serialization.json.*
import zoo.*

/** Only projected snapshots cross the SQLite boundary. No UI/decrypted message overload. */
internal class DisplayWindow private constructor(
    val id: String, val scope: String, val json: String,
    val targets: Set<String> = emptySet(), val members: List<String> = emptyList(),
    val startup: Boolean = false, val visible: Boolean = false, val parent: String? = null,
    val first: Pair<String, String>? = null, val last: Pair<String, String>? = null,
    val hasOlder: Boolean = false, val hasNewer: Boolean = false,
    val anchor: String? = null, val pixels: Int = 0, val followTail: Boolean = false,
) {
    companion object {
        private val envelope = setOf("id", "channel_id", "parent_id", "user_id", "kind", "epoch",
            "revision", "ciphertext", "created_at", "updated_at", "deleted_at")
        private val notice = setOf("id", "channel_id", "actor_id", "message_id", "notification_type",
            "is_read", "created_at", "user_id", "parent_id")

        fun projection(key: String, version: String, encoded: String) =
            DisplayWindow(key, "read", version + encoded, startup = true)

        private val cipherFields = setOf("algorithm", "sender_key", "session_id", "device_id", "ciphertext")

        private fun encryptedRow(row: Row): Row? {
            val cipher = when (val value = row["ciphertext"]) {
                is JsonObject -> value
                is JsonPrimitive -> if (value.isString) zoo.json.parseToJsonElement(value.content).jsonObject else return null
                else -> return null
            }
            require(cipher.text("algorithm") == "m.megolm.v1.aes-sha2")
            val safe = JsonObject(cipherFields.associateWith { key ->
                cipher.getValue(key).jsonPrimitive.also { require(it.isString && it.content.isNotBlank()) }
            })
            // The existing readers expect the wire JSON as a string.
            return JsonObject(row.filter { (k, v) -> k in envelope && v is JsonPrimitive } +
                ("ciphertext" to JsonPrimitive(safe.toString())))
        }

        fun messages(
            key: String, channel: String, raw: String, restricted: Boolean, visible: Boolean,
            scope: String = "main", parent: String? = null,
        ): DisplayWindow {
            val value = zoo.json.parseToJsonElement(raw)
            val input = if (value is JsonArray) value else value.jsonObject.getValue("rows").jsonArray
            val source = input.map { it.jsonObject }.filter { it.text("channel_id") == channel }
            val encrypted = restricted || source.any { it["ciphertext"] is JsonObject || it.present("ciphertext") || it.present("epoch") }
            val rows = source.mapNotNull { row ->
                require(row.text("id").isNotBlank())
                if (encrypted) encryptedRow(row) else row
            }
            val page = (value as? JsonObject)?.takeIf { rows.size == input.size }
            val body = buildJsonObject {
                put("rows", JsonArray(rows))
                for (field in listOf("has_older", "oldest_id", "oldest_time")) {
                    (page?.get(field) as? JsonPrimitive)?.let { put(field, it) }
                }
            }
            val ordered = rows.sortedWith(compareBy({ it.text("created_at") }, { it.text("id") }))
            fun Row.cursor() = text("created_at") to text("id")
            return DisplayWindow(key, scope, body.toString(), references(body) + channel, rows.map { it.text("id") },
                visible = visible, parent = parent, first = ordered.firstOrNull()?.cursor(),
                last = ordered.lastOrNull()?.cursor(), hasOlder = page?.flag("has_older") == true)
        }

        private fun references(value: JsonElement): Set<String> = buildSet {
            fun visit(node: JsonElement, depth: Int) {
                require(depth <= 32)
                when (node) {
                    is JsonArray -> node.forEach { visit(it, depth + 1) }
                    is JsonObject -> {
                        node.text("channel_id").takeIf { it.isNotBlank() }?.let(::add)
                        node.values.forEach { visit(it, depth + 1) }
                    }
                    else -> Unit
                }
            }
            visit(value, 0)
        }

        fun snapshot(
            key: String, name: String, value: JsonElement, denied: (String) -> Boolean,
            plain: Set<String> = emptySet(),
        ): DisplayWindow {
            val body = when (name) {
                "channels", "users", "channel_users", "channel_notification_settings", "notifications" -> {
                    val rows = value.jsonArray.map { it.jsonObject }.mapNotNull { row ->
                        val channel = row.text("channel_id")
                        when (name) {
                            "channel_users", "channel_notification_settings" -> require(channel.isNotBlank())
                            else -> require(row.text("id").isNotBlank())
                        }
                        when {
                            name == "channels" && (row.present("deleted_at") || denied(row.text("id"))) -> null
                            channel.isNotEmpty() && denied(channel) -> null
                            name == "notifications" && channel.isNotEmpty() ->
                                JsonObject(row.filter { (k, v) ->
                                    (k in notice && v is JsonPrimitive) ||
                                        (k == "display_data" && channel in plain && v is JsonObject &&
                                            !v.nested("channel").indicatesEncryption() && !v.nested("channel").isDmChannel())
                                })
                            else -> row
                        }
                    }
                    JsonArray(rows)
                }
                "pins" -> {
                    val pins = requireNotNull(decodeChannelPinCache(value.toString()))
                    zoo.json.parseToJsonElement(encodeChannelPinCache(pins.copy(ids = pins.ids.filterNot(denied))))
                }
                "positions" -> json.parseToJsonElement(encodeChannelReadPositions(
                    decodeChannelReadPositions(value.toString()).filterKeys { !denied(it) },
                ))
                "joined-threads" -> json.parseToJsonElement(encodeJoinedThreads(
                    decodeJoinedThreads(value.toString()).filterNot { denied(it.channelId) },
                ))
                "home" -> value.jsonObject.also { require(it["posts"] is JsonArray && it.text("timeline").isNotBlank()) }
                "emoji" -> value.jsonObject.also { require(it["emojis"] is JsonArray) }
                "colors" -> value.jsonObject
                else -> error("Unknown display projection")
            }
            val targets = when (name) {
                "positions" -> body.jsonObject.keys
                "pins" -> body.jsonObject.getValue("pins").jsonArray.map { it.jsonPrimitive.content }.toSet()
                "channel_users", "channels" -> emptySet() // rewritten on revocation
                else -> references(body)
            }
            return DisplayWindow(key, name, body.toString(), targets,
                startup = name in setOf("channels", "users", "channel_users", "pins", "positions"))
        }
    }
}

internal class DisplayCache(context: Context, private val account: ShareAccount) {
    val db = DisplayDatabase.open(context, account)
    private val config = Config(account.server, "/api/shapes", account.userId, false)
    private val root = accountCacheDirectory(context, account.server, account.userId)
    private val old = AccountCache(root)
    private val history = AccountCache(context.noBackupFilesDir.resolve("e2ee-channel-history").resolve(root.name))
    private val positions = channelReadPositionsCacheKey(config)
    private val channels = shapeCacheKey(config, "channels")
    private val members = shapeCacheKey(config, "channel_users")
    private val shapes = listOf("channels", "users", "channel_users", "channel_notification_settings", "notifications")
        .associateBy { shapeCacheKey(config, it) }

    private fun messageKey(channel: String) =
        shapeCacheKey(config, "messages", mapOf("channel_id" to channel), onDemand = true)

    private fun channelFor(key: String): String? =
        key.substringAfterLast("[channel_id=", "").removeSuffix("]").takeIf { it.isNotBlank() && messageKey(it) == key }

    private fun name(key: String) = shapes[key] ?: when (key) {
        channelPinCacheKey(account.server, account.userId) -> "pins"
        positions -> "positions"
        joinedThreadsCacheKey -> "joined-threads"
        "emoji-catalog:v1:${account.server}:${account.userId}" -> "emoji"
        instanceColorsCacheKey -> "colors"
        legacyStartupHomeCacheKey, homeTimelineCacheKey("home"), homeTimelineCacheKey("local"), homeTimelineCacheKey("social") -> "home"
        else -> error("Unknown cache key")
    }

    private fun DisplayDatabase.Tx.rows(key: String) =
        read(key)?.let { json.parseToJsonElement(it).jsonArray.map { row -> row.jsonObject } }.orEmpty()

    private fun DisplayDatabase.Tx.restricted(channel: String): Boolean {
        if (meta("room:$channel") != "plain") return true
        return runCatching {
            channel in pendingEncryptionEntries(history.read(pendingEncryptionKey(config))).values ||
                history.read(encryptedChannelHistoryKey(config))?.let { raw ->
                    json.parseToJsonElement(raw).jsonArray.any { it.jsonPrimitive.content == channel }
                } == true
        }.getOrDefault(true)
    }

    private fun Row.confirmedPlain(): Boolean =
        text("channel_name").isNotBlank() && !isDmChannel() && !indicatesEncryption() &&
            listOf("is_dm", "encrypted").all { text(it) in setOf("false", "0", "f") }

    private fun DisplayDatabase.Tx.plainNotificationRooms(): Set<String> = runCatching {
        val protected = pendingEncryptionEntries(history.read(pendingEncryptionKey(config))).values.toMutableSet()
        history.read(encryptedChannelHistoryKey(config))?.let { encoded ->
            json.parseToJsonElement(encoded).jsonArray.mapTo(protected) { it.jsonPrimitive.content }
        }
        rows(channels).filter { it.confirmedPlain() }.map { it.text("id") }.toSet() - protected
    }.getOrDefault(emptySet())

    private fun DisplayDatabase.Tx.project(key: String, raw: String, visible: Boolean = false): DisplayWindow {
        val channel = channelFor(key)
        if (channel != null) return DisplayWindow.messages(key, channel, raw, restricted(channel), visible)
        val body = json.parseToJsonElement(raw)
        val scope = name(key)
        val candidates = when (scope) {
            "channels" -> body.jsonArray.map { it.jsonObject.text("id") }
            "channel_users", "channel_notification_settings", "notifications", "joined-threads" ->
                body.jsonArray.map { it.jsonObject.text("channel_id") }
            "pins" -> body.jsonObject.getValue("pins").jsonArray.map { it.jsonPrimitive.content }
            "positions" -> body.jsonObject.keys
            else -> emptyList()
        }
        val denied = blockedTargets(candidates)
        val plain = if (scope == "notifications") plainNotificationRooms() else emptySet()
        val window = DisplayWindow.snapshot(key, scope, body, denied::contains, plain)
        if (key == channels) {
            val previous = rows(channels).associateBy { it.text("id") }
            body.jsonArray.forEach {
                val room = it.jsonObject
                val id = room.text("id")
                if (room.present("deleted_at")) {
                    if (id !in denied) invalidate(id)
                    delete(messageKey(id))
                    return@forEach
                }
                val policy = if (room.confirmedPlain()) "plain" else "restricted"
                val prior = previous[id]
                if (prior == null || prior.confirmedPlain() != room.confirmedPlain()) {
                    if (policy == "restricted" && prior != null) invalidate(id, id in denied)
                    set("room:$id", policy)
                }
            }
        }
        return window
    }

    fun read(key: String): String? = try {
        val notifications = shapes[key] == "notifications"
        if ((channelFor(key) != null || notifications) && db.transaction { meta("m:$channels") } == null) read(channels)
        val result = db.transaction {
            val saved = read(key)
            if (key == legacyStartupHomeCacheKey) {
                // Both startup and connected Home use this fallback. A current slot's tombstone
                // survives eviction and takes precedence even over an already imported fallback.
                val fallback = saved ?: old.read(key) ?: return@transaction null
                val timeline = runCatching { json.parseToJsonElement(fallback).jsonObject.text("timeline") }.getOrNull()
                if (timeline.isNullOrBlank() || meta("m:${homeTimelineCacheKey(timeline)}") != null) {
                    delete(key)
                    return@transaction null
                }
            }
            if (saved != null) {
                if (key == positions) protectStartup(key)
                if (notifications) {
                    val checked = project(key, saved)
                    if (checked.json != saved) put(checked)
                    return@transaction checked.json
                }
                val channel = channelFor(key)
                if (channel != null && restricted(channel)) {
                    val checked = DisplayWindow.messages(key, channel, saved, restricted = true, visible = false)
                    if (checked.json != saved) put(checked)
                    return@transaction checked.json
                }
                return@transaction saved
            }
            if (meta("m:$key") != null) return@transaction null
            val raw = old.read(key) ?: return@transaction null
            val window = runCatching { project(key, raw, channelFor(key)?.let(viewing::contains) == true) }.getOrNull()
            if (window == null || blockedTargets(window.targets).isNotEmpty()) {
                delete(key)
                return@transaction null
            }
            put(window)
            window.json
        }
        if (result != null || db.transaction { meta("m:$key") } != null) old.delete(key)
        result
    } catch (_: Exception) { null }

    private val viewing get() = db.viewing

    fun show(channel: String, visible: Boolean) {
        if (visible) viewing.add(channel) else viewing.remove(channel)
        runCatching { db.transaction { pin(messageKey(channel), visible) } }
    }

    fun write(key: String, value: String, expected: Long? = null, isCurrent: () -> Boolean = { true }) {
        val channel = channelFor(key)
        if (db.transaction {
            if (!isCurrent()) return@transaction false
            if (channel != null && (blocked(channel) || expected != null && generation(channel) != expected))
                return@transaction false
            if (key == channels || key == members) {
                val next = json.parseToJsonElement(value).jsonArray.map { it.jsonObject }
                val revoked = if (key == channels) {
                    val removed = rows(channels).map { it.text("id") }.toSet() -
                        next.filterNot { it.present("deleted_at") }.map { it.text("id") }.toSet()
                    pruneSidebar(removed)
                    removed
                } else {
                    val lost = syncedJoinedChannels(rows(members), account.userId).orEmpty() -
                        syncedJoinedChannels(next, account.userId).orEmpty()
                    pruneSidebar(lost)
                    if (lost.isEmpty()) lost else
                        lost - rows(channels).filter { it.readableAfterLeave() }.map { it.text("id") }.toSet()
                }
                if (revoked.isNotEmpty()) revokeTargets(revoked, replacing = key)
            }
            val window = project(key, value, channel != null && channel in viewing)
            if (blockedTargets(window.targets).isNotEmpty()) {
                delete(key)
            } else put(window)
            true
        } == true) old.delete(key)
    }

    fun delete(key: String) {
        if (db.transaction { delete(key) } != null) old.delete(key)
    }

    private fun DisplayDatabase.Tx.pruneSidebar(ids: Set<String>) {
        if (ids.isEmpty()) return
        for (key in listOf(positions, joinedThreadsCacheKey)) {
            val saved = read(key) ?: if (meta("m:$key") == null) old.read(key) else null
            if (saved == null) continue
            val window = runCatching {
                DisplayWindow.snapshot(key, name(key), json.parseToJsonElement(saved), ids::contains)
            }.getOrNull()
            if (window == null || blockedTargets(window.targets).isNotEmpty()) delete(key)
            else if (window.json != saved || meta("m:$key") == null) put(window)
        }
    }

    fun forgetJoinedThread(id: String) {
        try {
            db.transaction {
                val saved = read(joinedThreadsCacheKey)?.let(::decodeJoinedThreads) ?: return@transaction
                val kept = saved.filterNot { it.id == id }
                if (kept.size != saved.size) put(project(joinedThreadsCacheKey, encodeJoinedThreads(kept)))
            }
        } catch (_: Exception) {
            db.close(erase = true)
        }
    }

    fun forgetMemberships(ids: Set<String>) {
        try {
            db.transaction { pruneSidebar(ids) }
        } catch (_: Exception) {
            db.close(erase = true)
        }
    }

    private fun DisplayDatabase.Tx.revokeTargets(ids: Set<String>, replacing: String? = null) {
        ids.forEach { id ->
            invalidate(id)
            delete(messageKey(id))
        }
        for (slot in listOf(channels, members)) {
            if (slot == replacing) continue
            val field = if (slot == channels) "id" else "channel_id"
            val kept = rows(slot).filterNot { it.text(field) in ids }
            put(DisplayWindow.snapshot(slot, name(slot), JsonArray(kept), ids::contains))
        }
    }

    fun revoke(ids: Set<String>) {
        if (ids.isEmpty()) return
        try {
            db.transaction {
                pruneSidebar(ids)
                revokeTargets(ids)
            }
            ids.forEach { old.delete(messageKey(it)) }
        } catch (_: Exception) {
            db.close(erase = true)
        }
    }

    fun allow(confirmed: Set<String>, rooms: List<Row>, users: List<Row>) {
        val active = rooms.filterNot { it.present("deleted_at") }.mapTo(mutableSetOf()) { it.text("id") }
        val joined = syncedJoinedChannels(users, account.userId).orEmpty() +
            rooms.filter { it.readableAfterLeave() }.map { it.text("id") }
        runCatching {
            db.transaction {
                val granted = blockedTargets(confirmed).filter { it in active && it in joined }
                if (granted.isEmpty()) return@transaction
                granted.forEach { invalidate(it, block = false) }
                put(project(channels, JsonArray(rooms).toString()))
                put(project(members, JsonArray(users).toString()))
            }
        }
    }
}
