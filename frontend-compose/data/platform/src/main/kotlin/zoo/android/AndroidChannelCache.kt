package zoo.android

import android.content.Context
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

class StartupChannels(
    private val context: Context,
    private val account: ShareAccount,
    decoder: CachedMessageDecoder,
) : StartupDisplaySource {
    override val folders = AccountFolders(context, account)
    override val cache = AndroidChannelCache(context, account, decoder)
    override val saved = cache.channels()
    // The shared startup snapshot is built off the main thread before publication. Its first
    // frame must already have folders, thread counts and readable titles, even without an inbox.
    override val initialLanguage = appLocale(context)
    private val initialLabels = context.localeText(initialLanguage)
    override val rowsById by lazy { saved.channels.associateBy { it.text("id") } }
    override val initialIndex by lazy {
        StartupIndex(saved.sections(account, initialLanguage, includeSelfDmRow = true, translate = initialLabels),
            folders.topics)
    }

    private val directory = accountCacheDirectory(context, account.server, account.userId)
    override val accountKey get() = directory.name

    override fun openImages(): StartupImages? {
        val maxBytes = readImageCacheSize(context, accountKey) * BytesPerMiB
        if (maxBytes <= 0L) return null
        val images = AndroidImageCache(
            accountImageDirectory(context, account.server, account.userId), maxBytes, legacyDirectory = directory.resolve("images"),
        )
        return object : StartupImages {
            override suspend fun load(media: TimelineMedia, decoded: DecodedImageCache?) =
                cachedHomeImage(account.server, images, media, decoded)
            override fun close() = images.close()
        }
    }

    override suspend fun prepareDisplay() {
        withContext(startupDisplayDispatcher) {
            rowsById
            initialIndex
        }
    }
}

/** 一覧、共有先、プッシュ通知の判定はメッセージの復号を必要としない。 */
open class ChannelSnapshot(protected val context: Context, protected val account: ShareAccount) {
    protected val config = Config(account.server, "/api/shapes", account.userId, false)
    private val directory = accountCacheDirectory(context, account.server, account.userId)
    protected val cache = DisplayCache(context, account)

    fun confirm(ids: Set<String>, rooms: List<Row>, users: List<Row>) = cache.allow(ids, rooms, users)

    protected fun rows(name: String): List<Row> = runCatching {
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

    protected fun readPositions(): Map<String, ChannelReadPosition>? =
        runCatching { cache.read(channelReadPositionsCacheKey(config))?.let(::decodeChannelReadPositions) }.getOrNull()

    /** オフライン起動やセッションの復元中の一覧にも、接続後と同じピンの節を出す。 */
    private fun pins(): ChannelPinState? = runCatching {
        cache.read(channelPinCacheKey(account.server, account.userId))?.let(::decodeChannelPinCache)
    }.getOrNull()

    protected fun isEncrypted(channel: Row): Boolean =
        channel.indicatesEncryption() || recordedEncryption(channel.text("id"))

    /** 履歴の読み取りは IO で済ませ、ログインを再確認してから入力欄と保存値を一度に更新する。 */
    fun prepareOfflineShare(channel: Row, append: (String) -> String): (String) -> String {
        if (channel.isDmChannel() || isEncrypted(channel)) return append
        val input = accountInputPreferences(context, directory)
        val id = channel.text("id")
        return { original ->
            append(original).also { text -> input.edit().replaceDraft(id, text) }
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

}

/** ログインを復元する間に表示する会話と通知。 */
class AndroidChannelCache(
    context: Context,
    account: ShareAccount,
    private val decoder: CachedMessageDecoder,
) : ChannelSnapshot(context, account), StartupCache {
    override suspend fun notifications(
        locale: String,
        users: Collection<Row>?,
        canOpenChannel: (String) -> Boolean,
        translate: (String, Map<String, String>) -> String,
    ): CachedNotifications = withContext(startupDisplayDispatcher) {
        // 保存済みの両方の通知と表示名を同じ一覧として渡す。既に読んだ利用者は再取得しない。
        val (local, saved) = DisplayRead.parallel(
            {
                DisplayRead.parallel(
                    { withContext(Dispatchers.IO) { rows("notifications") } },
                    { users ?: withContext(Dispatchers.IO) { rows("users") } },
                )
            },
            { activityPubSnapshot(ActivityPubDisplay.notifications) },
        )
        val (notifications, people) = local
        val dateTime = DateTimeFormatter.ofPattern("yyyy/MM/dd HH:mm", Locale.forLanguageTag(locale))
            .withZone(ZoneId.systemDefault())
        val federated = saved.array("items").rows()
        val unread = (saved["unread_count"] as? JsonPrimitive)?.intOrNull ?: 0
        val prepared = cachedNotificationPage(notifications, people.toList(), translate, { timestamp ->
            timestampMillis(timestamp)?.let { dateTime.format(Instant.ofEpochMilli(it)) } ?: timestamp
        }, federated, unread)
        val items = prepared.items.map {
            it.copy(target = it.target?.takeIf { path -> path.startsWith("post:") || canOpenChannel(path) },
                followActor = null, followActivity = null, reactionContext = null).inboxItem()
        }
        CachedNotifications(items, unreadMentionsByChannel(notifications),
            unifiedUnreadCount(notifications, federated, unread), InboxPage(prepared, items))
    }

    private suspend fun activityPubSnapshot(key: String): Row {
        val raw = withContext(Dispatchers.IO) { cache.read(key) } ?: return obj()
        return runCatching { json.parseToJsonElement(raw).objectOrEmpty() }.getOrDefault(obj())
    }

    override suspend fun post(id: String): List<Row> {
        return activityPubSnapshot(ActivityPubDisplay.thread(id)).array("posts").rows()
    }

    private suspend fun conversationEntries(
        rows: List<Row>, users: Map<String, Row>, locale: String, translate: (String) -> String,
        encrypted: Boolean,
        date: (String) -> String = androidTimestampFormatter("yyyy/MM/dd", locale),
    ): List<TimelineItem> {
        val ciphertext = rows.filter { it.present("ciphertext") }
        val decrypted = withContext(Dispatchers.IO) {
            decoder.read(context, account.server, account.userId, ciphertext)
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

    override suspend fun openConversation(
        channel: Row, title: String, users: Map<String, Row>, locale: String,
        threadId: String?, focusedMessage: String?, linkedThreadId: String?, viewportScope: CoroutineScope,
        snapshot: CachedChannelList?, translate: (String) -> String,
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
        val slot = saved.slot
        val rememberViewport = if (slot is ConversationSlot.Replies) {
            saveViewport(saved.viewport, viewportScope) { position ->
                cache.saveInferredFocusViewport(channel.text("id"), ConversationSlot.Focus(target),
                    slot, saved.generation, position)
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
