package zoo.android

import android.content.Context
import io.ktor.client.HttpClient
import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.util.Locale
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import zoo.*
import zoo.android.ui.*
import zoo.crypto.CryptoStoreFiles
import zoo.crypto.decryptCachedMessages

internal data class CachedNotifications(
    val items: List<InboxItem> = emptyList(),
    val mentions: Map<String, Int> = emptyMap(),
)

internal data class CachedChannelList(
    val channels: List<Row>,
    val users: Map<String, Row>,
    val memberships: List<Row>,
    /** 前回サーバーで確定したピン留め（`ConnectedScreenState` が保存した控え）。 */
    val pins: ChannelPinState? = null,
    val encryptedIds: Set<String> = emptySet(),
    val readPositions: Map<String, ChannelReadPosition>? = null,
    val joinedThreads: List<JoinedThread> = emptyList(),
) {
    fun sections(
        account: ShareAccount, locale: String, mentions: Map<String, Int> = emptyMap(), translate: (String) -> String,
    ): List<ChannelSection> {
        val threads = joinedThreads.groupBy { it.channelId }
        return channelSections(
            channels, users, memberships, account.userId, locale, account.server,
            pins = pins?.ids.orEmpty(), mentions = mentions, encryptedIds = encryptedIds,
            hasUnread = { readPositions?.get(it)?.hasUnread == true },
            threads = { id -> threads[id].orEmpty().map { it.channelItem(translate) } },
            translate = translate,
        )
    }
}

internal fun JoinedThread.channelItem(translate: (String) -> String) =
    ChannelThreadItem(id, content.lineSequence().firstOrNull { it.isNotBlank() }?.trim()
        ?: translate("threads.untitled"), replies)

internal fun Row.readableAfterLeave(): Boolean =
    !present("deleted_at") && !isDmChannel() && text("is_private") in setOf("false", "0", "f")

internal class StartupChannels(context: Context, account: ShareAccount) {
    val folders = AccountFolders(context, account)
    val cache = AndroidChannelCache(context, account)
    val saved = cache.channels()

    /** サーバー確認済みの行とは区別したまま、最初の Shape の表示にも同じ一覧を渡す。 */
    fun repository(config: Config, platform: Platform, http: HttpClient, scope: CoroutineScope): Repository {
        require(folders.account == ShareAccount(config.apiBaseUrl, config.userId))
        val repo = Repository(config, platform, http, scope, initialChannels = saved.channels,
            initialUsers = saved.users.values.toList(), initialMembers = saved.memberships)
        // Compare only committed snapshots. A reconnect/reset or optimistic deletion is not a revocation.
        scope.launch {
            var known = saved.channels.map { it.text("id") }.toSet()
            var tombstones = emptySet<String>()
            var joined = syncedJoinedChannels(saved.memberships, config.userId).orEmpty()
            var publicRooms = saved.channels.filter { it.readableAfterLeave() }.map { it.text("id") }.toSet()
            combine(repo.channels.synchronizedRows, repo.members.synchronizedRows, ::Pair).collect { (rooms, users) ->
                val deleted = rooms.orEmpty().filter { it.present("deleted_at") }.mapTo(mutableSetOf()) { it.text("id") }
                val current = rooms?.mapTo(mutableSetOf()) { it.text("id") }?.minus(deleted) ?: known
                val membership = syncedJoinedChannels(users, config.userId) ?: joined
                if (rooms != null) publicRooms = rooms.filter { it.readableAfterLeave() }.map { it.text("id") }.toSet()
                val removed = (known - current) + (joined - membership - publicRooms) + (deleted - tombstones)
                repo.invalidateChannels(removed)
                repo.forgetChannelMemberships(joined - membership - removed)
                repo.confirmSidebarMemberships((membership - joined) intersect current)
                if (rooms != null) tombstones = deleted
                known = current
                joined = membership
                if (rooms != null && users != null) {
                    val next = current intersect (membership + publicRooms)
                    repo.confirmChannels(next) { granted ->
                        withContext(Dispatchers.IO) { cache.confirm(granted, rooms, users) }
                    }
                }
            }
        }
        return repo
    }
}

/** Reads the account's normal Shape snapshots without opening subscriptions. */
internal class AndroidChannelCache(private val context: Context, private val account: ShareAccount) {
    private val config = Config(account.server, "/api/shapes", account.userId, false)
    private val directory = accountCacheDirectory(context, account.server, account.userId)
    private val cache = DisplayCache(context, account)

    fun confirm(ids: Set<String>, rooms: List<Row>, users: List<Row>) = cache.allow(ids, rooms, users)

    private fun rows(name: String): List<Row> = runCatching {
        cache.read(shapeCacheKey(config, name))?.let { raw ->
            json.parseToJsonElement(raw).jsonArray.map { it.jsonObject }
        }.orEmpty()
    }.getOrDefault(emptyList())

    fun channels(): CachedChannelList =
        CachedChannelList(
            rows("channels"), rows("users").associateBy { it.text("id") }, rows("channel_users"), pins(),
            runCatching { encryptionHistory() }.getOrDefault(emptySet()),
            readPositions(),
            runCatching { cache.read(joinedThreadsCacheKey)?.let(::decodeJoinedThreads) }.getOrNull().orEmpty(),
        )

    private fun readPositions(): Map<String, ChannelReadPosition>? =
        runCatching { cache.read(channelReadPositionsCacheKey(config))?.let(::decodeChannelReadPositions) }.getOrNull()

    /** オフライン起動やセッションの復元中の一覧にも、接続後と同じピンの節を出す。 */
    private fun pins(): ChannelPinState? = runCatching {
        cache.read(channelPinCacheKey(account.server, account.userId))?.let(::decodeChannelPinCache)
    }.getOrNull()

    fun notifications(
        locale: String,
        translate: (String, Map<String, String>) -> String,
    ): CachedNotifications {
        val notifications = rows("notifications")
        val dateTime = DateTimeFormatter.ofPattern("yyyy/MM/dd HH:mm", Locale.forLanguageTag(locale))
            .withZone(ZoneId.systemDefault())
        val items = cachedNotificationDisplays(notifications, rows("users"), translate) { timestamp ->
            timestampMillis(timestamp)?.let { dateTime.format(Instant.ofEpochMilli(it)) } ?: timestamp
        }.map { it.copy(target = null, followActor = null, followActivity = null, reactionContext = null).inboxItem() }
        return CachedNotifications(items, unreadMentionsByChannel(notifications))
    }

    private fun isEncrypted(channel: Row): Boolean =
        channel.indicatesEncryption() || recordedEncryption(channel.text("id"))

    /** 履歴の読み取りは IO で済ませ、ログインを再確認してから入力欄と保存値を一度に更新する。 */
    fun prepareOfflineShare(channel: Row, share: IncomingShare): (String) -> String {
        if (channel.isDmChannel() || isEncrypted(channel)) return share::appendTo
        val input = accountInputPreferences(context, directory)
        val id = channel.text("id")
        return { original ->
            share.appendTo(original).also { text -> input.edit().replaceDraft(id, text) }
        }
    }

    fun rememberEncryption(id: String) {
        val history = AccountCache(context.noBackupFilesDir.resolve("e2ee-channel-history").resolve(directory.name))
        val key = encryptedChannelHistoryKey(config)
        history.mergeEncryptionHistory(key, kotlinx.serialization.json.JsonArray(listOf(JsonPrimitive(id))))
    }

    private fun encryptionHistory(): Set<String> {
        val history = AccountCache(context.noBackupFilesDir.resolve("e2ee-channel-history").resolve(directory.name))
        val pending = pendingEncryptionEntries(history.read(pendingEncryptionKey(config))).values
        return pending.toSet() + history.read(encryptedChannelHistoryKey(config))?.let { raw ->
            json.parseToJsonElement(raw).jsonArray.mapTo(mutableSetOf()) { it.jsonPrimitive.content }
        }.orEmpty()
    }

    /** Unreadable history must never permit a plaintext reply. */
    fun recordedEncryption(id: String): Boolean = runCatching { id in encryptionHistory() }.getOrDefault(true)

    fun conversation(
        channel: Row, title: String, users: Map<String, Row>, locale: String, translate: (String) -> String,
    ): AndroidScreen.Conversation {
        val id = channel.text("id")
        val key = shapeCacheKey(config, "messages", mapOf("channel_id" to id), onDemand = true)
        val feed = runCatching { cache.read(key)?.let(::decodeCachedMessagePage) }.getOrNull()
        val rows = feed?.first.orEmpty().filter {
            it.text("channel_id") == id && it.text("parent_id").isEmpty() && !it.present("deleted_at")
        }.sortedWith(compareBy({ it.text("created_at") }, { it.text("id") }))
        val encrypted = isEncrypted(channel)
        val decrypted = decryptCachedMessages(
            CryptoStoreFiles.android(context, account.server, account.userId), account.userId,
            rows.filter { it.present("ciphertext") },
        )
        val date: (String) -> String = { androidFormatTimestamp(it, "yyyy/MM/dd", locale) }
        val mapper = TimelineEntryMapper(
            account.server, account.userId, { androidFormatTimestamp(it, "HH:mm", locale) }, date,
            mediaName = { kind -> translatedTimelineMediaName(kind, translate) },
        )
        val unknownAuthor = translate("sync.user")
        val entries = rows.map { row ->
            val decoded = decrypted[row]
            val data = if (decoded == null) row else JsonObject(row + ("content" to JsonPrimitive(decoded.body.orEmpty())))
            val item = mapper.entry(data, users,
                attachments = if (decoded == null) displayAttachments(row) else emptyList(),
                reactions = displayReactions(row), writable = !channel.present("archive_at"), allowPreview = !encrypted,
                unknownAuthor = unknownAuthor)
            val display = encryptedEntry(item, row, decoded, encrypted, translate)
            display.copy(
                richContent = if (display.notice == null) display.richContent else EntryRichContent(),
                allowedMentions = decoded?.mentions?.let { allowedMentionNames(it, users) },
            )
        }
        val withBoundary = withEncryptionBoundary(entries, rows.associateBy { it.text("id") }, encrypted, translate)
        val position = readPositions()?.get(id)
        val firstUnread = firstUnreadRow(rows, position, account.userId)
        val unreadId = firstUnread.takeUnless {
            unreadHistoryOutsideWindow(feed?.second, position?.copy(hasUnread = position.hasUnread || firstUnread != null))
        }
        return AndroidScreen.Conversation(
            id, title, channel.text("description"),
            withConversationDividers(withBoundary, unreadId, date, date, translate("messages.new")),
            InputState(),
            lockedTitle = channel.isDmChannel() && encrypted,
            canCall = !channel.present("archive_at") && !encrypted,
        )
    }
}
