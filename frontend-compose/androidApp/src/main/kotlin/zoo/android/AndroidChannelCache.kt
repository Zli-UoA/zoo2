package zoo.android

import android.content.Context
import io.ktor.client.HttpClient
import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.util.Locale
import java.util.concurrent.atomic.AtomicReference
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import zoo.*
import zoo.android.ui.*
import zoo.crypto.CryptoStoreFiles
import zoo.crypto.decryptCachedMessages

internal val startupDisplayDispatcher = Dispatchers.Default.limitedParallelism(2)

internal data class CachedNotifications(
    val items: List<InboxItem> = emptyList(),
    val mentions: Map<String, Int> = emptyMap(),
    val unreadCount: Int = 0,
)

internal data class CachedChannelList(
    val channels: List<Row>,
    val users: Map<String, Row>,
    val memberships: List<Row>,
    /** 前回サーバーで確定したピン留め（`ConnectedScreenState` が保存した控え）。 */
    val pins: ChannelPinState? = null,
    val encryptedIds: Set<String> = emptySet(),
    val encryptionHistoryKnown: Boolean = true,
    val readPositions: Map<String, ChannelReadPosition>? = null,
    val joinedThreads: List<JoinedThread>? = null,
) {
    fun sections(
        account: ShareAccount, locale: String, mentions: Map<String, Int> = emptyMap(),
        onlyChannel: String? = null, includeSelfDmRow: Boolean = false, translate: (String) -> String,
    ): List<ChannelSection> {
        val threads = joinedThreads.orEmpty().groupBy { it.channelId }
        return channelSections(
            channels, users, memberships, account.userId, locale, account.server,
            pins = pins?.ids.orEmpty(), mentions = mentions, encryptedIds = encryptedIds,
            hasUnread = { readPositions?.get(it)?.hasUnread == true },
            threads = { id -> threads[id].orEmpty().map { it.channelItem(translate) } },
            eligible = { onlyChannel == null || it.text("id") == onlyChannel },
            includeSelfDmRow = includeSelfDmRow, translate = translate,
        )
    }

    fun selectedChannel(account: ShareAccount, id: String, locale: String, translate: (String) -> String): ChannelItem? =
        sections(account, locale, onlyChannel = id, translate = translate)
            .firstNotNullOfOrNull { it.channels.firstOrNull() }
}

internal fun JoinedThread.channelItem(translate: (String) -> String) =
    ChannelThreadItem(id, content.lineSequence().firstOrNull { it.isNotBlank() }?.trim()
        ?: translate("threads.untitled"), replies)

internal fun Row.readableAfterLeave(): Boolean =
    !present("deleted_at") && !isDmChannel() && text("is_private") in setOf("false", "0", "f")

internal fun channelHeaderVisibility(channel: Row, encrypted: Boolean?): Pair<UiIcon, String>? = when {
    channel.present("deleted_at") -> null
    encrypted == true || channel.indicatesEncryption() -> UiIcon.ChannelLockKeyhole to "channelLink.encryptedChannel"
    channel.isDmChannel() -> UiIcon.Groups to "dms.title"
    channel.flag("is_private") -> UiIcon.ChannelLock to "channelLink.privateChannel"
    encrypted == false && listOf("is_dm", "is_private", "encrypted").all { channel.text(it) in setOf("false", "0", "f") } ->
        UiIcon.ChannelHash to "android.channel.publicChannel"
    else -> null
}

internal fun cachedChannelHeader(channel: Row?, encrypted: Boolean?, translate: (String) -> String): ChannelHeaderDetails {
    val visibility = channel?.let { channelHeaderVisibility(it, encrypted) }
    return ChannelHeaderDetails(visibility = visibility?.first, visibilityLabel = visibility?.second?.let(translate).orEmpty())
}

internal class StartupChannels(context: Context, account: ShareAccount) {
    val folders = AccountFolders(context, account)
    val cache = AndroidChannelCache(context, account)
    val saved = cache.channels()
    // The shared startup snapshot is built off the main thread before publication. Its first
    // frame must already have folders, thread counts and readable titles, even without an inbox.
    val initialLanguage = appLocale(context)
    private val initialLabels = context.localeText(initialLanguage)
    val rowsById by lazy { saved.channels.associateBy { it.text("id") } }
    val initialIndex by lazy {
        StartupIndex(saved.sections(account, initialLanguage, includeSelfDmRow = true, translate = initialLabels))
    }

    suspend fun prepareDisplay() {
        withContext(startupDisplayDispatcher) {
            rowsById
            initialIndex
        }
    }

    /** サーバー確認済みの行とは区別したまま、最初の Shape の表示にも同じ一覧を渡す。 */
    fun repository(config: Config, platform: Platform, http: HttpClient, scope: CoroutineScope): Repository {
        require(folders.account == ShareAccount(config.apiBaseUrl, config.userId))
        return Repository(config, platform, http, scope, initialChannels = saved.channels,
            initialUsers = saved.users.values.toList(), initialMembers = saved.memberships,
            restoreChannelAccess = { granted, rooms, users ->
                withContext(Dispatchers.IO) { cache.confirm(granted, rooms, users) }
            })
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

    fun channels(): CachedChannelList {
        val history = runCatching { encryptionHistory() }.getOrNull()
        return CachedChannelList(
            rows("channels"), rows("users").associateBy { it.text("id") }, rows("channel_users"), pins(),
            history.orEmpty(), encryptionHistoryKnown = history != null,
            readPositions = readPositions(),
            joinedThreads = runCatching { cache.read(joinedThreadsCacheKey)?.let(::decodeJoinedThreads) }.getOrNull(),
        )
    }

    private fun readPositions(): Map<String, ChannelReadPosition>? =
        runCatching { cache.read(channelReadPositionsCacheKey(config))?.let(::decodeChannelReadPositions) }.getOrNull()

    /** オフライン起動やセッションの復元中の一覧にも、接続後と同じピンの節を出す。 */
    private fun pins(): ChannelPinState? = runCatching {
        cache.read(channelPinCacheKey(account.server, account.userId))?.let(::decodeChannelPinCache)
    }.getOrNull()

    suspend fun notifications(
        locale: String,
        users: Collection<Row>? = null,
        canOpenChannel: (String) -> Boolean = { false },
        translate: (String, Map<String, String>) -> String,
    ): CachedNotifications = withContext(startupDisplayDispatcher) {
        val (raw, people) = withContext(Dispatchers.IO) {
            cache.read(shapeCacheKey(config, "notifications")) to (users ?: rows("users"))
        }
        val notifications = runCatching {
            raw?.let { json.parseToJsonElement(it).jsonArray.map { item -> item.jsonObject } }.orEmpty()
        }.getOrDefault(emptyList())
        val dateTime = DateTimeFormatter.ofPattern("yyyy/MM/dd HH:mm", Locale.forLanguageTag(locale))
            .withZone(ZoneId.systemDefault())
        val saved = activityPubSnapshot(ActivityPubDisplay.notifications)
        val federated = saved.array("items").rows()
        val items = cachedNotificationDisplays(notifications, people.toList(), translate, { timestamp ->
            timestampMillis(timestamp)?.let { dateTime.format(Instant.ofEpochMilli(it)) } ?: timestamp
        }, federated).map {
            it.copy(target = it.target?.takeIf { path -> path.startsWith("post:") || canOpenChannel(path) },
                followActor = null, followActivity = null, reactionContext = null).inboxItem()
        }
        val unread = (saved["unread_count"] as? JsonPrimitive)?.intOrNull ?: 0
        CachedNotifications(items, unreadMentionsByChannel(notifications),
            unifiedUnreadCount(notifications, federated, unread))
    }

    private suspend fun activityPubSnapshot(key: String): Row {
        val raw = withContext(Dispatchers.IO) { cache.read(key) } ?: return obj()
        return runCatching { json.parseToJsonElement(raw).objectOrEmpty() }.getOrDefault(obj())
    }

    suspend fun post(id: String): List<Row> {
        return activityPubSnapshot(ActivityPubDisplay.thread(id)).array("posts").rows()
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

    private suspend fun conversationEntries(
        rows: List<Row>, users: Map<String, Row>, locale: String, translate: (String) -> String,
        encrypted: Boolean,
        date: (String) -> String = androidTimestampFormatter("yyyy/MM/dd", locale),
    ): List<TimelineItem> {
        val ciphertext = rows.filter { it.present("ciphertext") }
        val decrypted = withContext(Dispatchers.IO) {
            decryptCachedMessages(
                CryptoStoreFiles.android(context, account.server, account.userId), account.userId, ciphertext,
            )
        }
        val mapper = TimelineEntryMapper(
            account.server, account.userId, androidTimestampFormatter("HH:mm", locale), date,
            mediaName = { kind -> translatedTimelineMediaName(kind, translate) },
        )
        val unknownAuthor = translate("sync.user")
        val entries = rows.map { row ->
            val decoded = decrypted[row]
            val data = if (decoded == null) row else JsonObject(row + ("content" to JsonPrimitive(decoded.body.orEmpty())))
            val item = mapper.entry(data, users,
                attachments = if (decoded == null) displayAttachments(row) else emptyList(),
                reactions = displayReactions(row), writable = false, allowPreview = !encrypted,
                unknownAuthor = unknownAuthor)
            val display = encryptedEntry(item, row, decoded, encrypted, translate)
            display.copy(
                richContent = if (display.notice == null) display.richContent else EntryRichContent(),
                allowedMentions = decoded?.mentions?.let { allowedMentionNames(it, users) },
            )
        }
        return withEncryptionBoundary(entries, rows.associateBy { it.text("id") }, encrypted, translate)
    }

    private fun saveViewport(
        channelId: String, saved: SavedConversation?, scope: CoroutineScope?,
    ): ((ConversationViewport) -> Unit)? {
        if (saved == null || scope == null) return null
        return saveViewport(saved.viewport, scope) { position ->
            cache.writeConversation(channelId, saved.slot, saved.generation, null, position)
        }
    }

    private fun saveViewport(
        initial: ConversationViewport?, scope: CoroutineScope, write: (ConversationViewport) -> Unit,
    ): (ConversationViewport) -> Unit {
        val latest = AtomicReference(initial)
        val writes = Mutex()
        return { position ->
            if (latest.getAndSet(position) != position) scope.launch(Dispatchers.IO) {
                writes.withLock {
                    if (latest.get() == position) write(position)
                }
            }
        }
    }

    suspend fun conversation(
        channel: Row, title: String, users: Map<String, Row>, locale: String,
        scope: CoroutineScope? = null, snapshot: CachedChannelList? = null, translate: (String) -> String,
    ): AndroidScreen.Conversation {
        val id = channel.text("id")
        val saved = withContext(Dispatchers.IO) { cache.readBaseConversation(id, ConversationSlot.Main) }
        val feed = saved?.let { runCatching { decodeCachedMessagePage(it.raw) }.getOrNull() }
        val rows = feed?.first.orEmpty().filter {
            it.text("channel_id") == id && it.text("parent_id").isEmpty() && !it.present("deleted_at")
        }.sortedWith(compareBy({ it.text("created_at") }, { it.text("id") }))
        val date = androidTimestampFormatter("yyyy/MM/dd", locale)
        val encrypted = withContext(Dispatchers.IO) { isEncrypted(channel) }
        val withBoundary = conversationEntries(rows, users, locale, translate, encrypted, date)
        val positions = if (snapshot != null) snapshot.readPositions else withContext(Dispatchers.IO) { readPositions() }
        val position = positions?.get(id)
        val firstUnread = firstUnreadRow(rows.asSequence(), position, account.userId)
        val unreadId = firstUnread.takeUnless {
            unreadHistoryOutsideWindow(feed?.second, position?.copy(hasUnread = position.hasUnread || firstUnread != null))
        }
        return AndroidScreen.Conversation(
            id, title, channel.text("description"),
            withConversationDividers(withBoundary, unreadId, java.time.ZoneId.systemDefault(), date, translate("messages.new")),
            InputState(),
            lockedTitle = channel.isDmChannel() && encrypted,
            canCall = !channel.present("archive_at") && !encrypted,
            channelDetails = cachedChannelHeader(channel, encrypted, translate),
            initialViewport = saved?.viewport,
            onViewport = saveViewport(id, saved, scope),
        )
    }

    suspend fun openConversation(
        channel: Row, title: String, users: Map<String, Row>, locale: String,
        threadId: String?, focusedMessage: String?, linkedThreadId: String?, viewportScope: CoroutineScope,
        snapshot: CachedChannelList? = null, translate: (String) -> String,
    ): AndroidScreen? {
        if (threadId != null && focusedMessage == threadId) {
            val cachedThread = thread(channel, threadId, title, users, locale, viewportScope, translate)
            if (linkedThreadId != threadId) return cachedThread
            if (cachedThread != null) {
                return cachedThread.copy(focusMessage = focusedMessage, focusRequest = focusedMessage,
                    initialViewport = null, onViewport = null)
            }
        }
        if (focusedMessage != null) {
            return focusedConversation(channel, focusedMessage, title, users, locale, viewportScope, threadId, translate)
        }
        return if (threadId != null) thread(channel, threadId, title, users, locale, viewportScope, translate)
        else conversation(channel, title, users, locale, viewportScope, snapshot, translate)
    }

    suspend fun focusedConversation(
        channel: Row, target: String, title: String, users: Map<String, Row>,
        locale: String, viewportScope: CoroutineScope, threadId: String? = null, translate: (String) -> String,
    ): AndroidScreen? {
        val saved = withContext(Dispatchers.IO) {
            cache.readFocusedConversation(channel.text("id"), ConversationSlot.Focus(target))
        } ?: return null
        val encrypted = withContext(Dispatchers.IO) { isEncrypted(channel) }
        val window = decodeDisplayHistory(saved.raw) ?: return null
        val focused = window.rows.firstOrNull { it.text("id") == target } ?: return null
        // 返信が未保存でも、通常の履歴に残る親だけで指定のスレッドを開ける。
        if (threadId != null) when (val scope = window.scope) {
            PageScope.Main -> {
                if (target != threadId) return null
                val root = conversationEntries(listOf(focused), users, locale, translate, encrypted).single()
                return AndroidScreen.Thread(title, root, emptyList(), InputState(), focusMessage = target,
                    historicalWindow = true, lockedTitle = channel.isDmChannel() && encrypted)
            }
            is PageScope.Replies -> if (scope.rootId != threadId) return null
        }
        val rememberViewport = if (saved.slot is ConversationSlot.Replies) {
            saveViewport(saved.viewport, viewportScope) { position ->
                cache.saveInferredFocusViewport(channel.text("id"), ConversationSlot.Focus(target),
                    saved.slot, saved.generation, position)
            }
        } else saveViewport(channel.text("id"), saved, viewportScope)
        return when (val scope = window.scope) {
            PageScope.Main -> {
                val date = androidTimestampFormatter("yyyy/MM/dd", locale)
                val entries = conversationEntries(window.rows, users, locale, translate, encrypted, date)
                AndroidScreen.Conversation(
                    channel.text("id"), title, channel.text("description"),
                    withConversationDividers(entries, null, java.time.ZoneId.systemDefault(), date, translate("messages.new")),
                    InputState(), lockedTitle = channel.isDmChannel() && encrypted,
                    historicalWindow = true, focusMessage = target, onViewport = rememberViewport,
                    channelDetails = cachedChannelHeader(channel, encrypted, translate),
                )
            }
            is PageScope.Replies -> {
                val root = window.threadRoot?.let {
                    conversationEntries(listOf(it), users, locale, translate, encrypted).single()
                } ?: thread(channel, scope.rootId, title, users, locale, translate = translate)?.root ?: return null
                AndroidScreen.Thread(title, root, conversationEntries(window.rows, users, locale, translate, encrypted),
                    InputState(), focusMessage = target, historicalWindow = true,
                    lockedTitle = channel.isDmChannel() && encrypted,
                    initialViewport = saved.viewport,
                    onViewport = rememberViewport)
            }
        }
    }

    suspend fun thread(
        channel: Row, rootId: String, title: String, users: Map<String, Row>,
        locale: String, scope: CoroutineScope? = null, translate: (String) -> String,
    ): AndroidScreen.Thread? {
        val saved = withContext(Dispatchers.IO) {
            cache.readBaseConversation(channel.text("id"), ConversationSlot.Replies(rootId))
        } ?: return null
        val encrypted = withContext(Dispatchers.IO) { isEncrypted(channel) }
        val rows = runCatching { decodeCachedMessagePage(saved.raw).first }.getOrNull() ?: return null
        val root = rows.firstOrNull() ?: return null
        val ordered = listOf(root) + rows.drop(1).sortedWith(compareBy({ it.text("created_at") }, { it.text("id") }))
        val entries = conversationEntries(ordered, users, locale, translate, encrypted)
        return AndroidScreen.Thread(title, entries.first(), entries.drop(1), InputState(),
            lockedTitle = channel.isDmChannel() && encrypted, initialViewport = saved.viewport,
            onViewport = saveViewport(channel.text("id"), saved, scope))
    }
}
