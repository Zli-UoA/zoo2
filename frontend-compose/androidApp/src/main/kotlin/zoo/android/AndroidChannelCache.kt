package zoo.android

import android.content.Context
import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.util.Locale
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import zoo.*
import zoo.android.ui.*
import zoo.crypto.CryptoStoreFiles
import zoo.crypto.decryptCachedMessages

internal data class CachedChannelList(
    val channels: List<Row>,
    val users: Map<String, Row>,
    val memberships: List<Row>,
) {
    fun sections(userId: String, locale: String): List<ChannelSection> =
        channelSections(channels, users, memberships, userId, locale)
}

/** Reads the account's normal Shape snapshots without opening subscriptions. */
internal class AndroidChannelCache(private val context: Context, private val account: ShareAccount) {
    private val config = Config(account.server, "/api/shapes", account.userId, false)
    private val directory = accountCacheDirectory(context, account.server, account.userId)
    private val cache = AccountCache(directory)

    private fun rows(name: String): List<Row> = runCatching {
        cache.read(shapeCacheKey(config, name))?.let { raw ->
            json.parseToJsonElement(raw).jsonArray.map { it.jsonObject }
        }.orEmpty()
    }.getOrDefault(emptyList())

    fun channels(): CachedChannelList =
        CachedChannelList(rows("channels"), rows("users").associateBy { it.text("id") }, rows("channel_users"))

    fun notifications(
        locale: String,
        translate: (String, Map<String, String>) -> String,
    ): List<InboxItem> {
        val dateTime = DateTimeFormatter.ofPattern("yyyy/MM/dd HH:mm", Locale.forLanguageTag(locale))
            .withZone(ZoneId.systemDefault())
        return cachedNotificationDisplays(rows("notifications"), rows("users"), translate) { timestamp ->
            timestampMillis(timestamp)?.let { dateTime.format(Instant.ofEpochMilli(it)) } ?: timestamp
        }.map { it.copy(target = null, followActor = null, followActivity = null, reactionContext = null).inboxItem() }
    }

    fun conversation(
        channel: Row, title: String, users: Map<String, Row>, locale: String, translate: (String) -> String,
    ): AndroidScreen.Conversation {
        val id = channel.text("id")
        val rows = runCatching {
            val key = shapeCacheKey(config, "messages", mapOf("channel_id" to id), onDemand = true)
            cache.read(key)?.let(::decodeCachedMessageRows).orEmpty()
        }.getOrDefault(emptyList()).filter {
            it.text("channel_id") == id && it.text("parent_id").isEmpty() && !it.present("deleted_at")
        }.sortedWith(compareBy({ it.text("created_at") }, { it.text("id") }))
        val encrypted = channel.flag("encrypted") || runCatching {
            val history = AccountCache(context.noBackupFilesDir.resolve("e2ee-channel-history").resolve(directory.name))
            history.read(encryptedChannelHistoryKey(config))?.let { raw ->
                json.parseToJsonElement(raw).jsonArray.any { it.jsonPrimitive.content == id }
            } ?: false
        }.getOrDefault(true)
        val decrypted = decryptCachedMessages(
            CryptoStoreFiles.android(context, account.server, account.userId), account.userId,
            rows.filter { it.present("ciphertext") },
        )
        val time = DateTimeFormatter.ofPattern("HH:mm", Locale.forLanguageTag(locale)).withZone(ZoneId.systemDefault())
        val day = DateTimeFormatter.ofPattern("yyyy/MM/dd").withZone(ZoneId.systemDefault())
        fun format(value: String, formatter: DateTimeFormatter) =
            timestampMillis(value)?.let { formatter.format(Instant.ofEpochMilli(it)) } ?: value
        val entries = rows.map { row ->
            val userId = row.text("user_id")
            val user = users[userId]
            val ciphertext = row.present("ciphertext")
            val showPlaintext = !ciphertext && (!encrypted || isPlaintextBeforeEncryption(row))
            val richContent = if (showPlaintext) messageRichContent(row) else EntryRichContent()
            val files = if (ciphertext || encrypted) emptyList() else displayAttachments(row)
            val media = files.mapNotNull(::timelineAttachmentMedia)
            val imageIds = media.mapNotNull(TimelineMedia::attachmentId).toSet()
            val createdAt = row.text("created_at")
            val item = TimelineItem(
                row.text("id"), row.text("display_name").ifBlank { user?.let(::author) ?: userId },
                row.text("content").takeIf { showPlaintext && !richContent.hidesBody }.orEmpty(), format(createdAt, time),
                attachments = files.filterNot { it.text("id") in imageIds }.map { it.text("id") to it.text("file_name") },
                media = media, richContent = richContent, avatar = timelineAvatarUrl(account.server, row, user),
                authorId = userId, createdAt = createdAt, edited = row.present("updated_at"),
            )
            encryptedEntry(item, row, decrypted[row], encrypted, translate).copy(
                allowedMentions = decrypted[row]?.mentions?.let { allowedMentionNames(it, users) },
            )
        }
        val withBoundary = withEncryptionBoundary(entries, rows.associateBy { it.text("id") }, encrypted, translate)
        val date: (String) -> String = { format(it, day) }
        return AndroidScreen.Conversation(
            id, title, channel.text("description"), withConversationDividers(withBoundary, null, date, date, ""),
            InputState(),
        )
    }
}
