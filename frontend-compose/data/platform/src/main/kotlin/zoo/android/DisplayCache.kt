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

        fun projection(key: String, version: String, encoded: String, startup: Boolean = true) =
            DisplayWindow(key, "read", version + encoded, startup = startup)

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

        fun focusPosition(key: String, channel: String, parent: String, target: String, position: ConversationViewport) =
            DisplayWindow(key, "focus_position", obj("focus_parent" to parent).toString(),
                targets = setOf(channel), members = listOfNotNull(target, position.messageId).distinct(),
                anchor = position.messageId, pixels = position.offset, followTail = position.followTail)

        fun messages(
            key: String, channel: String, raw: String, restricted: Boolean, visible: Boolean,
            scope: String = "main", parent: String? = null,
            viewport: ConversationViewport? = null,
        ): DisplayWindow {
            val value = zoo.json.parseToJsonElement(raw)
            val input = if (value is JsonArray) value else value.jsonObject.getValue("rows").jsonArray
            val channelRows = input.map { it.jsonObject }.filter { it.text("channel_id") == channel }
            val source = channelRows.filterNot { it.present("deleted_at") }
            val encrypted = restricted || source.any { it["ciphertext"] is JsonObject || it.present("ciphertext") || it.present("epoch") }
            val rows = source.mapNotNull { row ->
                require(row.text("id").isNotBlank())
                if (encrypted) encryptedRow(row) else row
            }
            val page = (value as? JsonObject)?.takeIf {
                channelRows.size == input.size && rows.size == source.size
            }
            val body = buildJsonObject {
                put("rows", JsonArray(rows))
                for (field in listOf("has_older", "oldest_id", "oldest_time")) {
                    (page?.get(field) as? JsonPrimitive)?.let { put(field, it) }
                }
                (page?.get("history") as? JsonObject)?.let { put("history", it) }
            }
            val ordered = rows.sortedWith(compareBy({ it.text("created_at") }, { it.text("id") }))
            fun Row.cursor() = text("created_at") to text("id")
            val position = viewport?.takeIf { it.followTail || rows.any { row -> row.text("id") == it.messageId } }
            val savedHistory = body["history"] as? JsonObject
            return DisplayWindow(key, scope, body.toString(), references(body) + channel, rows.map { it.text("id") },
                visible = visible, parent = parent, first = ordered.firstOrNull()?.cursor(),
                last = ordered.lastOrNull()?.cursor(),
                hasOlder = page?.flag("has_older") == true || savedHistory?.containsKey("before") == true,
                hasNewer = savedHistory?.containsKey("after") == true,
                anchor = position?.messageId, pixels = position?.offset ?: 0, followTail = position?.followTail == true)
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

        fun activityPub(key: String, body: Row): DisplayWindow {
            val targets = references(body).toMutableSet()
            targets += ActivityPubDisplay.audience
            if (key != ActivityPubDisplay.notifications) targets += ActivityPubDisplay.navigation
            targets += key

            fun add(field: String, row: Row, target: (String) -> String) {
                row.text(field).takeIf { it.isNotBlank() }?.let { targets += target(it) }
            }

            fun post(row: Row) {
                if (row.isEmpty()) return
                require(!row.present("ciphertext") && !row.present("epoch"))
                add("id", row, ActivityPubDisplay::post)
                post(row.nested("parent"))
                post(row.nested("quote").nested("post"))
            }

            when {
                key == ActivityPubDisplay.notifications -> body.array("items").rows().forEach { row ->
                    require(!row.present("ciphertext") && !row.present("epoch"))
                    add("post_id", row, ActivityPubDisplay::post)
                    add("target_post_id", row, ActivityPubDisplay::post)
                }
                key.startsWith(ActivityPubDisplay.profile("")) -> add("id", body, ActivityPubDisplay::actor)
                else -> {
                    body.text("actor").takeIf { it.isNotBlank() }?.let { targets += ActivityPubDisplay.actor(it) }
                    body.array("posts").rows().forEach { row ->
                        post(row.nested("post").ifEmpty { row })
                    }
                }
            }
            val safeBody = if (key == ActivityPubDisplay.notifications) {
                val rows = body.array("items").rows().map { row ->
                    // The notification DTO has no channel ID for a local post. Keep
                    // its target but don't cache channel text without a dependency.
                    if (row.text("post_id").let { it.isNotBlank() && publicUrl(it) == null }) {
                        JsonObject(row - "content" - "content_emojis")
                    } else row
                }
                JsonObject(body + ("items" to JsonArray(rows)))
            } else body
            return DisplayWindow(key, "activitypub", safeBody.toString(), targets)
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

class DisplayCache(context: Context, private val account: ShareAccount) {
    val db = DisplayDatabase.open(context, account)
    private val config = Config(account.server, "/api/shapes", account.userId, false)
    private val root = accountCacheDirectory(context, account.server, account.userId)
    private val old = AccountCache(root)
    private val history = AccountCache(context.noBackupFilesDir.resolve("e2ee-channel-history").resolve(root.name))
    private val positions = channelReadPositionsCacheKey(config)
    private val channels = shapeCacheKey(config, "channels")
    private val members = shapeCacheKey(config, "channel_users")
    private val homeKeys = listOf("home", "local", "social").map(::homeTimelineCacheKey)
    private val shapes = listOf("channels", "users", "channel_users", "channel_notification_settings", "notifications")
        .associateBy { shapeCacheKey(config, it) }

    private fun messageKey(channel: String) =
        shapeCacheKey(config, "messages", mapOf("channel_id" to channel), onDemand = true)

    private fun channelFor(key: String): String? =
        key.substringAfterLast("[channel_id=", "").removeSuffix("]").takeIf { it.isNotBlank() && messageKey(it) == key }

    private fun name(key: String): String? = shapes[key] ?: when (key) {
        channelPinCacheKey(account.server, account.userId) -> "pins"
        positions -> "positions"
        joinedThreadsCacheKey -> "joined-threads"
        "emoji-catalog:v1:${account.server}:${account.userId}" -> "emoji"
        instanceColorsCacheKey -> "colors"
        legacyStartupHomeCacheKey, in homeKeys -> "home"
        else -> null
    }

    private fun hasLegacySource(key: String) =
        key != joinedThreadsCacheKey && (channelFor(key) != null || name(key) != null)

    private fun retiredShapeKey(key: String): Boolean {
        val channel = key.substringAfterLast("[channel_id=", "").removeSuffix("]")
        return channel.isNotBlank() && listOf("messages", "attachments", "message_reactions").any {
            key == shapeCacheKey(config, it, mapOf("channel_id" to channel))
        }
    }

    private fun DisplayDatabase.Tx.removeLegacyAfterCommit(key: String) {
        afterCommit { old.delete(key) }
    }

    private fun DisplayDatabase.Tx.removeSupersededHomeFile(key: String) {
        if (key !in homeKeys) return
        afterCommit {
            val fallback = old.read(legacyStartupHomeCacheKey) ?: return@afterCommit
            val timeline = json.parseToJsonElement(fallback).jsonObject.text("timeline")
            if (homeTimelineCacheKey(timeline) == key) old.delete(legacyStartupHomeCacheKey)
        }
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
        if (channel != null) return DisplayWindow.messages(key, channel, raw, restricted(channel), visible,
            viewport = viewport(key))
        val body = json.parseToJsonElement(raw)
        if (key.startsWith(ActivityPubDisplay.prefix)) return DisplayWindow.activityPub(key, body.jsonObject)
        val scope = requireNotNull(name(key)) { "Unknown display key" }
        if (scope == "home") return DisplayWindow.activityPub(key, body.jsonObject)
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

    fun read(key: String): String? = readStored(key, null)?.raw

    private fun readStored(key: String, messageChannel: String?): SavedConversation? = try {
        val notifications = shapes[key] == "notifications"
        val channel = channelFor(key)
        if ((channel != null || notifications) && db.transaction { meta("m:$channels") } == null) read(channels)
        db.transaction {
            if (channel != null && blocked(channel)) {
                removeLegacyAfterCommit(key)
                return@transaction null
            }
            val legacy by lazy { old.read(key) }
            fun savedValue(raw: String) = SavedConversation(
                raw, messageChannel?.let { viewport(key) }, ConversationSlot.Main, messageChannel?.let(::generation) ?: 0L,
            )
            val saved = read(key)
            if (key == legacyStartupHomeCacheKey) {
                // Both startup and connected Home use this fallback. A current slot's tombstone
                // survives eviction and takes precedence even over an already imported fallback.
                val fallback = saved ?: if (meta("m:$key") == null) legacy else null
                if (fallback != null) {
                    val timeline = runCatching { json.parseToJsonElement(fallback).jsonObject.text("timeline") }
                        .getOrDefault("")
                    val currentKey = homeTimelineCacheKey(timeline)
                    if (currentKey !in homeKeys || meta("m:$currentKey") != null) {
                        delete(key)
                        removeLegacyAfterCommit(key)
                        return@transaction null
                    }
                }
            }
            if (saved != null) {
                if (hasLegacySource(key)) removeLegacyAfterCommit(key)
                removeSupersededHomeFile(key)
                if (key == positions) protectStartup(key)
                if (notifications) {
                    val checked = project(key, saved)
                    if (checked.json != saved) put(checked)
                    return@transaction savedValue(checked.json)
                }
                if (channel != null && restricted(channel)) {
                    val checked = DisplayWindow.messages(key, channel, saved, restricted = true, visible = false,
                        viewport = viewport(key))
                    if (checked.json != saved) put(checked)
                    return@transaction savedValue(checked.json)
                }
                return@transaction savedValue(saved)
            }
            if (!hasLegacySource(key)) return@transaction null
            if (meta("m:$key") != null) {
                removeLegacyAfterCommit(key)
                removeSupersededHomeFile(key)
                return@transaction null
            }
            importLegacy(key, legacy ?: return@transaction null)?.let(::savedValue)
        }
    } catch (_: Exception) { null }

    private fun DisplayDatabase.Tx.importLegacy(key: String, raw: String): String? {
        val window = try {
            project(key, raw, key in viewing)
        } catch (_: IllegalArgumentException) {
            null
        } catch (_: NoSuchElementException) {
            null
        }
        removeLegacyAfterCommit(key)
        if (window == null || blockedTargets(window.targets).isNotEmpty()) {
            delete(key)
            return null
        }
        importWindow(window)
        removeSupersededHomeFile(key)
        return window.json
    }

    private fun conversationKey(channel: String, slot: ConversationSlot): String {
        val main = messageKey(channel)
        return when (slot) {
            ConversationSlot.Main -> main
            is ConversationSlot.Replies -> "conversation:replies:$main:${slot.root}"
            is ConversationSlot.Focus -> "conversation:focus:$main:${slot.target}"
            is ConversationSlot.Unread -> "conversation:unread:$main:${slot.cursor.orEmpty()}"
            is ConversationSlot.Resume -> "conversation:resume:$main:${slot.root.orEmpty()}"
        }
    }

    private fun replyKey(channel: String, root: String) = conversationKey(channel, ConversationSlot.Replies(root))

    fun replyHistoryGeneration(channel: String, root: String): Long =
        runCatching { db.transaction { replyHistoryGeneration(replyKey(channel, root)) } }.getOrNull() ?: 0

    private fun DisplayDatabase.Tx.conversationWindow(
        channel: String, slot: ConversationSlot, key: String, raw: String, visible: Boolean,
        position: ConversationViewport? = viewport(key),
    ): DisplayWindow? {
        val scope = when (slot) {
            ConversationSlot.Main -> "main"
            is ConversationSlot.Replies -> "replies"
            is ConversationSlot.Focus, is ConversationSlot.Unread, is ConversationSlot.Resume -> "history"
        }
        val parent = when (slot) {
            is ConversationSlot.Replies -> slot.root
            is ConversationSlot.Resume -> slot.root
            else -> null
        }
        val window = DisplayWindow.messages(key, channel, raw, restricted(channel), visible, scope, parent, position)
        fun MessageHistoryWindow.isDisplayable(): Boolean =
            belongsToScope() && rows.isNotEmpty() && (window.anchor != null || rows.any { it.text("id") == targetId })
        return window.takeIf {
            if (slot is ConversationSlot.Resume && window.anchor == null) return@takeIf false
            when (slot) {
                ConversationSlot.Main -> true
                is ConversationSlot.Replies, is ConversationSlot.Resume -> {
                    val (rows, _) = decodeCachedMessagePage(window.json)
                    if (parent == null) rows.isNotEmpty() && rows.size <= MESSAGE_PAGE_SIZE &&
                        rows.all { it.text("parent_id").isEmpty() && !it.present("deleted_at") }
                    else rows.size <= (if (slot is ConversationSlot.Replies) MESSAGE_PAGE_SIZE * 2 else MESSAGE_PAGE_SIZE) + 1 &&
                        rows.firstOrNull()?.text("id") == parent &&
                        rows.first().text("parent_id").isEmpty() && !rows.first().present("deleted_at") &&
                        rows.drop(1).all { it.text("parent_id") == parent && !it.present("deleted_at") }
                }
                is ConversationSlot.Focus -> decodeDisplayHistory(window.json)?.let { history ->
                    !history.isUnread && history.targetId == slot.target && history.isDisplayable()
                } == true
                is ConversationSlot.Unread -> decodeDisplayHistory(window.json)?.let { history ->
                    history.isUnread && history.cursor == slot.cursor && history.scope == PageScope.Main &&
                        history.belongsToReader(account.userId) && history.isDisplayable()
                } == true
            }
        }
    }

    fun readBaseConversation(channel: String, slot: ConversationSlot): SavedConversation? =
        readConversation(channel, ConversationSlot.Resume((slot as? ConversationSlot.Replies)?.root))
            ?: readConversation(channel, slot)

    fun readConversation(channel: String, slot: ConversationSlot): SavedConversation? = runCatching {
        val key = conversationKey(channel, slot)
        // Main still imports the existing per-channel v3 snapshot on first use.
        if (slot == ConversationSlot.Main) return@runCatching readStored(key, channel)
        db.transaction {
            if (blocked(channel)) null else readConversationWindow(channel, slot, key)
        }
    }.getOrNull()

    private fun DisplayDatabase.Tx.readConversationWindow(
        channel: String, slot: ConversationSlot, key: String, stored: String? = read(key),
    ): SavedConversation? {
        val raw = stored ?: return null
        if (slot is ConversationSlot.Focus && raw.startsWith("{\"focus_parent\":")) return null
        val parent = when (slot) {
            is ConversationSlot.Resume -> slot.root
            is ConversationSlot.Focus -> (decodeDisplayHistory(raw)?.scope as? PageScope.Replies)?.rootId
            else -> null
        }
        if (parent != null && (windowVersion(key) ?: 0) < replyHistoryGeneration(replyKey(channel, parent))) {
            delete(key)
            return null
        }
        val checked = conversationWindow(channel, slot, key, raw, key in viewing)
        if (checked == null || blockedTargets(checked.targets).isNotEmpty()) {
            delete(key)
            return null
        }
        if (checked.json != raw) put(checked, retainedVersion = windowVersion(key))
        return SavedConversation(checked.json, viewport(key), slot, generation(channel))
    }

    fun readFocusedConversation(channel: String, focus: ConversationSlot.Focus): SavedConversation? = runCatching {
        db.transaction {
            if (blocked(channel)) {
                removeLegacyAfterCommit(messageKey(channel))
                return@transaction null
            }
            readFocusOrReplies(channel, focus) ?: focusFromMain(channel, focus)
        }
    }.getOrNull()

    private fun DisplayDatabase.Tx.readFocusOrReplies(channel: String, focus: ConversationSlot.Focus): SavedConversation? {
        val focusKey = conversationKey(channel, focus)
        val stored = read(focusKey)
        val focused = readConversationWindow(channel, focus, focusKey, stored)
        val prefix = conversationKey(channel, ConversationSlot.Replies(""))
        val key = replyWindowContaining(focus.target, prefix) ?: return focused
        // Earlier releases also stored inferred bodies as Focus. Prefer newer verified Replies when available.
        if (focused != null && (windowVersion(focusKey) ?: 0) >= (windowVersion(key) ?: 0)) return focused
        val slot = ConversationSlot.Replies(key.removePrefix(prefix))
        if (slot.root.isEmpty() || slot.root == focus.target) return focused
        val saved = readConversationWindow(channel, slot, key) ?: return focused
        val raw = focusFromCachedPage(saved.raw, slot.root, focus.target) ?: return focused
        val separatePosition = stored?.startsWith("{\"focus_parent\":") == true &&
            zoo.json.parseToJsonElement(stored).jsonObject.text("focus_parent") == slot.root &&
            (windowVersion(focusKey) ?: 0) >= replyHistoryGeneration(key)
        val position = (if (separatePosition) viewport(focusKey) else focused?.viewport)?.takeIf { candidate ->
            candidate.followTail || decodeDisplayHistory(raw)?.let { history ->
                history.threadRoot?.text("id") == candidate.messageId ||
                    history.rows.any { it.text("id") == candidate.messageId }
            } == true
        }
        return saved.copy(raw = raw, viewport = position ?: saved.viewport?.takeIf { it.messageId == focus.target })
    }

    private fun DisplayDatabase.Tx.focusFromMain(channel: String, focus: ConversationSlot.Focus): SavedConversation? {
        // 指定の行がある窓だけを読み、通常の会話で読んでいた位置は動かさない。
        for (slot in listOf(ConversationSlot.Resume(null), ConversationSlot.Main)) {
            val key = conversationKey(channel, slot)
            val saved = when {
                containsMessage(key, focus.target) -> readConversationWindow(channel, slot, key)
                slot == ConversationSlot.Main -> importMain(key)?.let { SavedConversation(it, null, slot, generation(channel)) }
                else -> null
            } ?: continue
            val body = focusFromCachedPage(saved.raw, null, focus.target) ?: continue
            return saved.copy(raw = body, viewport = null, slot = focus)
        }
        return null
    }

    private fun DisplayDatabase.Tx.importMain(key: String): String? {
        // 旧形式にはメッセージ索引がない。移行済み・削除済みのファイルは再び取り込まない。
        if (meta("m:$key") != null) {
            removeLegacyAfterCommit(key)
            return null
        }
        val raw = old.read(key) ?: return null
        if (meta("m:$channels") == null) old.read(channels)?.let { importLegacy(channels, it) }
        return importLegacy(key, raw)
    }

    fun saveInferredFocusViewport(
        channel: String, focus: ConversationSlot.Focus, replies: ConversationSlot.Replies, expected: Long,
        position: ConversationViewport,
    ) = runCatching {
        db.transaction {
            if (blocked(channel) || generation(channel) != expected) return@transaction
            val key = conversationKey(channel, focus)
            if (readConversationWindow(channel, focus, key) != null) {
                saveViewport(key, position)
                return@transaction
            }
            val base = replyKey(channel, replies.root)
            if (!containsMessage(base, focus.target)) return@transaction
            if (!position.followTail && position.messageId?.let { containsMessage(base, it) } != true) return@transaction
            put(DisplayWindow.focusPosition(key, channel, replies.root, focus.target, position))
        }
    }

    fun confirmEmptyReplies(channel: String, root: String, raw: String?, expected: Long, isCurrent: () -> Boolean) {
        runCatching {
            db.transaction(isCurrent) {
                if (!isCurrent() || blocked(channel) || generation(channel) != expected) return@transaction
                val key = replyKey(channel, root)
                clearReplyHistory(key)
                delete(conversationKey(channel, ConversationSlot.Resume(root)))
                val window = raw?.let {
                    conversationWindow(channel, ConversationSlot.Replies(root), key, it, key in viewing)
                }
                if (window == null || window.members != listOf(root) || blockedTargets(window.targets).isNotEmpty()) delete(key)
                else put(window)
            }
        }
    }

    fun saveAcceptedReplies(
        channel: String, root: String, raw: String, expected: Long, deleted: Set<String> = emptySet(),
        confirmed: List<Row> = emptyList(),
        isCurrent: () -> Boolean,
    ): Boolean = runCatching {
        val confirmedReplies = confirmed.asSequence().filter { it.text("parent_id") == root }.associateBy { it.text("id") }
        db.transaction(isCurrent) {
            if (!isCurrent() || blocked(channel) || generation(channel) != expected) return@transaction false
            val slot = ConversationSlot.Replies(root)
            val key = conversationKey(channel, slot)
            val position = viewport(key)
            val (rows, page) = decodeCachedMessagePage(raw)
            if (page?.loaded != true) return@transaction false
            val window = conversationWindow(channel, slot, key, raw, key in viewing, position)
                ?: return@transaction false
            if (blockedTargets(window.targets).isNotEmpty()) return@transaction false
            preserveReplyResume(channel, root, key, position, rows, page, deleted, confirmedReplies)
            put(window)
            true
        } == true
    }.getOrDefault(false)

    private fun DisplayDatabase.Tx.preserveReplyResume(
        channel: String, root: String, repliesKey: String, position: ConversationViewport?,
        rows: List<Row>, page: PageState, deleted: Set<String>, confirmedReplies: Map<String, Row>,
    ) {
        val slot = ConversationSlot.Resume(root)
        val key = conversationKey(channel, slot)
        val priorPosition = viewport(key)
        val anchor = (priorPosition ?: position)?.takeUnless { it.followTail } ?: return
        val anchorId = anchor.messageId ?: return
        if (priorPosition == null && (rows.any { it.text("id") == anchorId } || !page.hasOlder)) return
        val previous = read(if (priorPosition != null) key else repliesKey) ?: return
        val (old, coverage) = decodeCachedMessagePage(previous)
        val fresh = rows.associateBy { it.text("id") }
        val merged = old.mapNotNull { row ->
            val id = row.text("id")
            when {
                id in deleted -> null
                id in fresh -> fresh[id]
                page.hasOlder && page.oldest != null && !pageCovers(page.oldest, row.text("created_at"), id) ->
                    confirmedReplies[id] ?: row
                else -> null
            }
        }
        val raw = if (coverage != null && merged.any { it.text("id") == anchorId }) {
            encodeDisplayReplies(merged, root, coverage, anchorId)
        } else null
        val window = raw?.let { conversationWindow(channel, slot, key, it, key in viewing, anchor) }
        if (window != null && blockedTargets(window.targets).isEmpty()) put(window)
        else if (priorPosition != null) delete(key)
    }

    fun writeConversation(
        channel: String, slot: ConversationSlot, expected: Long, raw: String?,
        position: ConversationViewport?, live: Boolean = false, isCurrent: () -> Boolean = { true },
        defaultAnchor: String? = null, fallbackToResume: Boolean = false,
        historyGeneration: Long? = null, historyParent: String? = null,
    ): Boolean {
        val key = conversationKey(channel, slot)
        return runCatching {
            db.transaction(isCurrent) {
                if (!isCurrent() || blocked(channel) || generation(channel) != expected) return@transaction false
                if (historyParent != null && historyGeneration != replyHistoryGeneration(replyKey(channel, historyParent))) {
                    return@transaction false
                }
                val resume = when (slot) {
                    ConversationSlot.Main -> ConversationSlot.Resume(null)
                    is ConversationSlot.Replies -> ConversationSlot.Resume(slot.root)
                    else -> null
                }
                if (raw == null) {
                    val savedPosition = position?.let {
                        saveViewport(key, it, clearMissing = slot is ConversationSlot.Focus || slot is ConversationSlot.Replies)
                    }
                    if (!live || resume == null || position == null) return@transaction savedPosition == true
                    val resumeKey = conversationKey(channel, resume)
                    if (savedPosition == true) {
                        delete(resumeKey)
                        return@transaction true
                    }
                    return@transaction fallbackToResume && saveViewport(resumeKey, position) == true
                }
                val candidate = position ?: viewport(key) ?: defaultAnchor?.let { anchor ->
                    val base = (slot as? ConversationSlot.Resume)?.root?.let(ConversationSlot::Replies)
                        ?: ConversationSlot.Main
                    viewport(conversationKey(channel, base))?.takeIf { it.messageId == anchor }
                        ?: ConversationViewport(anchor, 0, false)
                }
                val window = conversationWindow(channel, slot, key, raw, key in viewing, candidate)
                if (window == null || blockedTargets(window.targets).isNotEmpty()) {
                    delete(key)
                    return@transaction false
                }
                put(window)
                // A position confirmed in the live range supersedes its resume window.
                if (position != null && (window.anchor != null || window.followTail) && resume != null) {
                    delete(conversationKey(channel, resume))
                }
                true
            } == true
        }.getOrDefault(false)
    }

    fun discardConversation(channel: String, slot: ConversationSlot, expected: Long) {
        runCatching {
            db.transaction {
                if (!blocked(channel) && generation(channel) == expected) delete(conversationKey(channel, slot))
            }
        }
    }

    fun showConversation(channel: String, slot: ConversationSlot, visible: Boolean) {
        val keys = listOfNotNull(conversationKey(channel, slot).takeUnless { slot == ConversationSlot.Main }) +
            if (slot == ConversationSlot.Main || slot is ConversationSlot.Replies) {
                listOf(conversationKey(channel, ConversationSlot.Resume((slot as? ConversationSlot.Replies)?.root)))
            } else emptyList()
        runCatching {
            db.transaction {
                for (key in keys) {
                    val previous = db.scopedViewers[key] ?: 0
                    val next = if (visible) previous + 1 else (previous - 1).coerceAtLeast(0)
                    if (next == 0) db.scopedViewers.remove(key) else db.scopedViewers[key] = next
                    if (previous == 0 && next == 1) {
                        viewing.add(key)
                        pin(key, true)
                    } else if (previous == 1 && next == 0) {
                        viewing.remove(key)
                        pin(key, false)
                    }
                }
            }
        }
    }

    private val viewing get() = db.viewing

    fun show(channel: String, visible: Boolean) {
        val key = messageKey(channel)
        if (visible) viewing.add(key) else viewing.remove(key)
        runCatching { db.transaction { pin(key, visible) } }
    }

    private fun DisplayDatabase.Tx.removeMessageWindows(ids: Set<String>, replacing: String? = null) {
        val windows = ids.flatMapTo(mutableSetOf(), ::referringTo)
        if (replacing != null) windows.remove(replacing)
        windows.forEach(::delete)
    }

    fun discardMessage(channel: String, id: String, expected: Long) {
        runCatching {
            db.transaction {
                if (!blocked(channel) && generation(channel) == expected) removeMessageWindows(setOf(id))
            }
        }
    }

    private fun DisplayDatabase.Tx.saveLatestMain(
        channel: String, latest: DisplayWindow, raw: String, deleted: Set<String>,
    ) {
        val (rows, page) = decodeCachedMessagePage(raw)
        val present = rows.filterNot { it.present("deleted_at") }.mapTo(mutableSetOf()) { it.text("id") }
        fun covers(row: Row): Boolean = page != null &&
            (!page.hasOlder || pageCovers(page.oldest, row.text("created_at"), row.text("id")))
        fun removed(rows: List<Row>) = rows.any {
            val id = it.text("id")
            id in deleted || id !in present && covers(it)
        }

        val resume = ConversationSlot.Resume(null)
        val resumeKey = conversationKey(channel, resume)
        val resumePosition = viewport(resumeKey)
        if (resumePosition != null && page != null) {
            if (read(resumeKey)?.let { removed(decodeCachedMessagePage(it).first) } == true) delete(resumeKey)
        }

        // The current Main anchor may have fallen off the bounded newest page between UI writes.
        val position = viewport(latest.id)
        if (resumePosition == null && latest.anchor == null &&
            position?.messageId != null && page?.hasOlder == true && page.oldest != null
        ) {
            val previous = read(latest.id)
            if (previous != null) {
                val oldRows = decodeCachedMessagePage(previous).first
                val anchor = oldRows.firstOrNull { it.text("id") == position.messageId }
                if (anchor != null && anchor.text("created_at").isNotEmpty() && !covers(anchor) && !removed(oldRows)) {
                    val window = conversationWindow(channel, resume, resumeKey, previous, resumeKey in viewing, position)
                    if (window != null && blockedTargets(window.targets).isEmpty()) put(window)
                }
            }
        }
        put(latest)
    }

    fun write(
        key: String, value: String, expected: Long? = null, deleted: Set<String> = emptySet(),
        isCurrent: () -> Boolean = { true },
    ): Boolean {
        val channel = channelFor(key)
        return db.transaction {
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
            if (channel != null && deleted.isNotEmpty()) {
                removeMessageWindows(deleted, replacing = key)
            }
            val window = project(key, value, channel != null && key in viewing)
            if (blockedTargets(window.targets).isNotEmpty()) {
                delete(key)
            } else if (channel != null) {
                saveLatestMain(channel, window, value, deleted)
            } else {
                put(window)
            }
            if (hasLegacySource(key)) removeLegacyAfterCommit(key)
            true
        } == true
    }

    fun acknowledgeActivityPub(ids: Set<String>, allThroughVersion: Long?, knownUnread: Set<String> = emptySet()) {
        runCatching {
            db.transaction {
                val key = ActivityPubDisplay.notifications
                val version = windowVersion(key) ?: return@transaction
                val raw = read(key) ?: return@transaction
                val head = json.parseToJsonElement(raw).jsonObject
                val updated = ActivityPubDisplay.acknowledge(head, ids,
                    all = allThroughVersion != null && version <= allThroughVersion, knownUnread = knownUnread)
                if (updated !== head) {
                    val window = project(key, updated.toString())
                    if (blockedTargets(window.targets).isEmpty()) put(window, retainedVersion = version)
                }
            }
        }
    }

    fun activityPubGeneration(): Long = runCatching { db.transaction { displayVersion() } }.getOrNull() ?: -1

    fun writeActivityPub(key: String, raw: String, expected: Long, unavailable: Set<String> = emptySet()) {
        val saved = runCatching {
            db.transaction {
                if (expected < 0 || supersededDisplay(key, expected)) return@transaction false
                val canWrite = displayGeneration() <= expected
                discardUnavailable(unavailable, expected)
                if (!canWrite) return@transaction false
                val window = project(key, raw)
                if (blockedTargets(window.targets).isEmpty()) put(window) else delete(key)
                if (hasLegacySource(key)) removeLegacyAfterCommit(key)
                true
            }
        }.getOrNull()
        if (saved == null && unavailable.isNotEmpty()) {
            try {
                db.transaction {
                    if (expected >= 0 && !supersededDisplay(key, expected)) discardUnavailable(unavailable, expected)
                }
            } catch (_: Exception) {
                db.close(erase = true)
            }
        }
    }

    private fun DisplayDatabase.Tx.discardUnavailable(targets: Set<String>, expected: Long) {
        val confirmed = targets.filterNotTo(mutableSetOf()) { hasNewerPostDisplay(it, expected) }
        if (confirmed.isEmpty()) return
        revokeDisplay(confirmed)
        discardUnindexedHome()
    }

    private fun DisplayDatabase.Tx.discardUnindexedHome() {
        // Home snapshots written before post IDs were indexed cannot participate
        // in targeted revocation. Cover the three known slots and the old fallback.
        for (key in homeKeys) {
            if (meta("m:$key") == null || windowScope(key) == "home") delete(key)
            removeLegacyAfterCommit(key)
        }
        delete(legacyStartupHomeCacheKey)
        removeLegacyAfterCommit(legacyStartupHomeCacheKey)
    }

    fun revokeActivityPub(targets: Set<String>, expected: Long?) {
        try {
            db.transaction {
                if (expected != null && displayGeneration() > expected) return@transaction
                revokeDisplay(targets)
                if (ActivityPubDisplay.revokesHome(targets)) discardUnindexedHome()
                // 起動時に参照する旧ファイルは依存先の索引を持たない。該当する種類だけを失効させる。
                for (key in homeKeys) if (key in targets) {
                    delete(key)
                    removeSupersededHomeFile(key)
                    removeLegacyAfterCommit(key)
                }
            }
        } catch (_: Exception) {
            db.close(erase = true)
        }
    }

    fun delete(key: String) {
        db.transaction {
            delete(key)
            if (hasLegacySource(key) || retiredShapeKey(key)) removeLegacyAfterCommit(key)
        }
    }

    private fun DisplayDatabase.Tx.pruneSidebar(ids: Set<String>) {
        if (ids.isEmpty()) return
        for (key in listOf(positions, joinedThreadsCacheKey)) {
            val saved = read(key) ?: if (key == positions && meta("m:$key") == null) old.read(key) else null
            if (saved == null) continue
            val window = runCatching {
                DisplayWindow.snapshot(key, requireNotNull(name(key)), json.parseToJsonElement(saved), ids::contains)
            }.getOrNull()
            if (window == null || blockedTargets(window.targets).isNotEmpty()) delete(key)
            else if (window.json != saved || meta("m:$key") == null) put(window)
            if (key == positions) removeLegacyAfterCommit(key)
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
            removeLegacyAfterCommit(messageKey(id))
        }
        for (slot in listOf(channels, members)) {
            if (slot == replacing) continue
            val field = if (slot == channels) "id" else "channel_id"
            val kept = rows(slot).filterNot { it.text(field) in ids }
            put(DisplayWindow.snapshot(slot, requireNotNull(name(slot)), JsonArray(kept), ids::contains))
        }
    }

    fun revoke(ids: Set<String>) {
        if (ids.isEmpty()) return
        try {
            db.transaction {
                pruneSidebar(ids)
                revokeTargets(ids)
            }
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
