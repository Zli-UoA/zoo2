package zoo

import kotlinx.serialization.json.*
import org.jetbrains.compose.resources.decodeToImageBitmap

typealias Row = JsonObject

val json = Json { ignoreUnknownKeys = true }

fun Row.text(key: String): String = (get(key) as? JsonPrimitive)?.contentOrNull.orEmpty()

fun Row.flag(key: String): Boolean = text(key) in setOf("true", "1", "t")

fun Row.present(key: String): Boolean =
    get(key) != null && get(key) != JsonNull && text(key).isNotEmpty()

fun rowKey(row: Row): String =
    row.text("id").ifEmpty { "${row.text("user_id")}:${row.text("channel_id")}" }

/** 通知設定 Shape (`channel_notification_settings`) の 1 行。本人の行だけが届く。 */
fun Row.notificationLevel(): String? =
    text("notification_level").takeIf { it in setOf("all", "mentions", "mute") }

/** チャンネルの通知レベル。設定行が届いていなければ null（現在値不明）。 */
fun channelNotificationLevel(settings: List<Row>, channelId: String): String? =
    settings.firstOrNull { it.text("channel_id") == channelId }?.notificationLevel()

fun author(row: Row): String =
    row.text("display_name").ifEmpty { row.text("user_name") }.ifEmpty { row.text("user_id") }

fun visibleChannels(rows: List<Row>): List<Row> =
    rows.filterNot { it.present("deleted_at") }.sortedBy { it.text("channel_name").lowercase() }

fun visibleMessages(rows: List<Row>, parent: String? = null): List<Row> =
    rows
        .filter { !it.present("deleted_at") && it.text("parent_id").ifEmpty { null } == parent }
        .sortedWith(
            compareBy(
                { timestampMillis(it.text("created_at")) ?: Long.MIN_VALUE },
                { it.text("id") },
            )
        )

fun canManage(channel: Row, userId: String, isAdmin: Boolean) =
    isAdmin || channel.text("created_user_id") == userId

fun isMember(rows: List<Row>, channelId: String, userId: String) =
    rows.any { it.text("channel_id") == channelId && it.text("user_id") == userId }

fun interface SessionHeaders {
    suspend fun headers(): Map<String, String>
}

interface Platform : SessionHeaders {
    /** 接続先と利用者が同じ設定の控え。端末の実装がない場合はメモリ上の画面だけを更新する。 */
    val displayReads: DisplayReads? get() = null
    val startupPins: ChannelPinState? get() = null
    /** 会話の同期と保存データの変換を直列に実行する。指定がなければセッションの実行環境を使う。 */
    val messageDispatcher: kotlinx.coroutines.CoroutineDispatcher? get() = null
    /** チャンネル一覧などの共有購読と、HTTP の本文を変換する。UI の処理は呼び出し元に戻す。 */
    val dataDispatcher: kotlinx.coroutines.CoroutineDispatcher? get() = null
    val messageTranslationEnabled: Boolean get() = false

    /** 端末の既定のタイムゾーン（IANA 名）。読めなければ null（docs/user-status.md）。位置情報は使わない。 */
    fun deviceTimeZone(): String? = try {
        kotlinx.datetime.TimeZone.currentSystemDefault().id
    } catch (_: Exception) {
        null
    }

    /** この端末でこのアカウントが前回検出したタイムゾーン。端末の実装がなければ覚えない。 */
    fun readDetectedTimeZone(): String? = null

    fun writeDetectedTimeZone(zone: String) {}
    val messageEncryption: MessageEncryption? get() = null

    fun imageFrames(
        bytes: ByteArray
    ): kotlinx.coroutines.flow.Flow<androidx.compose.ui.graphics.ImageBitmap> =
        kotlinx.coroutines.flow.flow { emit(bytes.decodeToImageBitmap()) }

    fun fileTarget(id: String, bounds: String, receive: (String) -> Boolean) {}

    fun forgetFileTarget(id: String) {}

    fun controlSemantics(
        id: String,
        role: String,
        enabled: Boolean,
        selected: Boolean?,
        expanded: Boolean? = null,
        attributes: Map<String, String> = emptyMap(),
    ) {}

    fun controlFocus(id: String, focus: () -> Unit) {}

    fun forgetControlSemantics(id: String) {}

    fun outsideClick(id: String, bounds: String, close: () -> Unit) {}

    fun forgetOutsideClick(id: String) {}

    suspend fun image(url: String): ByteArray? = null

    suspend fun refreshImage(url: String): ByteArray? = image(url)
    suspend fun attachmentImage(url: String, cacheKey: String? = null, retry: Boolean = false): ByteArray? =
        if (retry) refreshImage(url) else image(url)

    suspend fun cachedAttachmentPreview(cacheKey: String): ByteArray? = null
    suspend fun discardUndecodableImage(url: String, attachmentKey: String?, bytes: ByteArray) {}

    suspend fun removeAttachmentImages(id: String) {}

    suspend fun allowAttachmentImages(id: String) {}

    suspend fun rasterizeSvg(svg: String, width: Int, height: Int): ByteArray? = null

    suspend fun notificationKeywords(change: KeywordChange?): List<NotificationKeyword> =
        error("Keyword RPC is unavailable")

    suspend fun readEncryptionHistory(key: String): String? = readCache(key)

    suspend fun writeEncryptionHistory(key: String, value: String) = writeCache(key, value)

    suspend fun updatePendingEncryption(key: String, token: String, id: String?) =
        writeEncryptionHistory(key, updatedPendingEncryption(readEncryptionHistory(key), token, id))

    suspend fun readLinkPreview(url: String): String? = readCache("link-preview:$url")

    suspend fun writeLinkPreview(url: String, value: String) = writeCache("link-preview:$url", value)

    suspend fun removeLinkPreview(url: String) = removeCache("link-preview:$url")

    suspend fun readCache(key: String): String?

    suspend fun writeDisplayProjection(key: String, value: String, isCurrent: () -> Boolean) {
        if (isCurrent()) writeCache(key, value)
    }
    suspend fun activityPubDisplayGeneration(): Long = 0
    suspend fun writeActivityPubDisplay(key: String, value: String, generation: Long, unavailable: Set<String> = emptySet()): Boolean = false
    suspend fun acknowledgeActivityPubDisplay(ids: Set<String>, allThroughVersion: Long? = null, knownUnread: Set<String> = emptySet()) {}
    suspend fun revokeActivityPubDisplay(targets: Set<String>, generation: Long? = null) {}

    suspend fun forgetChannelMemberships(ids: Set<String>) {}
    suspend fun forgetJoinedThread(id: String) {}
    suspend fun writeCache(key: String, value: String)
    suspend fun channelGeneration(id: String): Long = 0
    suspend fun saveChannel(key: String, value: String, generation: Long, deleted: Set<String> = emptySet()): Boolean {
        writeCache(key, value)
        return true
    }
    suspend fun replyHistoryGeneration(channel: String, root: String): Long = 0
    suspend fun confirmEmptyReplies(
        channel: String, root: String, raw: String?, generation: Long, isCurrent: () -> Boolean,
    ) {}
    suspend fun saveResumeDisplay(
        channel: String, parent: String?, raw: String, position: ConversationViewport, generation: Long,
        historyGeneration: Long,
        isCurrent: () -> Boolean,
    ) {}
    suspend fun saveReplyDisplay(
        channel: String, root: String, raw: String, generation: Long, deleted: Set<String>, confirmed: List<Row>, isCurrent: () -> Boolean,
    ) {}
    suspend fun saveHistoryDisplay(
        channel: String, window: MessageHistoryWindow, root: Row?, resume: Boolean, viewport: ConversationViewport?, generation: Long,
        isCurrent: () -> Boolean,
    ) {}
    suspend fun revokeChannels(ids: Set<String>) {}
    suspend fun showChannel(id: String, visible: Boolean) {}

    /** 同期キャッシュを 1 件消す。キーごとに消せない保存先では何もしない。 */
    suspend fun removeCache(key: String) {}

    fun uuid(): String

    fun now(): String

    /** 再接続時、ほかの購読より先に更新する会話。複数画面では最前面の履歴から選ぶ。 */
    fun activeChannelId(env: Environment): String? = channelIdFromPath(env.path)

    fun navigate(path: String)

    fun navigate(path: String, state: Row) = navigate(path)

    fun replace(path: String) = navigate(path)

    fun translate(key: String, args: Map<String, String> = emptyMap()): String

    fun action(name: String)

    fun time(timestamp: String): String

    fun fullTimestamp(timestamp: String): String = "${day(timestamp)} ${time(timestamp)}"

    fun relativeTimestamp(timestamp: String): String = fullTimestamp(timestamp)

    fun notificationTime(timestamp: String): String = "${day(timestamp)} ${time(timestamp)}"

    fun day(timestamp: String): String

    fun previousDay(timestamp: String): String =
        day(
            kotlinx.datetime.Instant.fromEpochMilliseconds(
                    (timestampMillis(timestamp) ?: 0L) - 86_400_000
                )
                .toString()
        )

    suspend fun invoke(name: String, payload: String = ""): String = "{}"
}

data class Config(
    val apiBaseUrl: String,
    val shapeProxyPath: String,
    val userId: String,
    val isAdmin: Boolean,
    val shapeMode: String = "proxy",
    val electricShapeUrl: String = "",
    val txidMode: String = "awaitTxId",
    val assetsBaseUrl: String = "",
    val previewUsers: List<Row> = emptyList(),
    val summalyUrl: String = "",
)

data class Environment(
    val path: String = "/",
    val online: Boolean = true,
    val visible: Boolean = true,
    val dark: Boolean = false,
    val locale: String = "ja",
    val mac: Boolean = false,
    val touch: Boolean = false,
    val oidc: Boolean = false,
    val reducedMotion: Boolean = false,
    val development: Boolean = false,
    val focused: Boolean = true,
    val persistenceStatus: String = "ready",
    val persistenceError: String = "",
    val theme: String = "system",
    val historyState: Row = JsonObject(emptyMap()),
    val visualViewportHeight: Float? = null,
    val visualViewportTop: Float = 0f,
    val swipeReply: Boolean = true,
    val operationHaptics: Boolean = true,
    /** 「ホームを表示」。false なら、ホームと ActivityPub（連合）の UI と通知を隠す（端末だけの設定）。 */
    val homeVisible: Boolean = true,
    /** 端末の画面がオン（Android の PowerManager.isInteractive）。オフの間は在席を送らない。 */
    val interactive: Boolean = true,
)

fun endpoint(base: String, path: String): String = base.trimEnd('/') + "/" + path.trimStart('/')

/** Match Rust chars().count(), including supplementary Unicode characters. */
fun String.codePointCount(): Int {
    var result = 0
    var index = 0
    while (index < length) {
        val ch = this[index++]
        if (ch.isHighSurrogate() && index < length && this[index].isLowSurrogate()) index++
        result++
    }
    return result
}

fun timestampMillis(raw: String): Long? =
    try {
        val value = raw.trim().replace(' ', 'T')
        val suffix = value.drop(10)
        kotlinx.datetime.Instant.parse(
                if (suffix.contains('Z') || suffix.contains('+') || suffix.contains('-')) value
                else "${value}Z"
            )
            .toEpochMilliseconds()
    } catch (_: IllegalArgumentException) {
        null
    }

fun groupedWith(previous: Row?, current: Row): Boolean {
    if (previous == null || previous.text("user_id") != current.text("user_id")) return false
    val earlier = timestampMillis(previous.text("created_at")) ?: return false
    val later = timestampMillis(current.text("created_at")) ?: return false
    return later - earlier in 0..300_000
}

internal fun isHomePath(path: String): Boolean {
    val route = path.substringBefore('?')
    return route == "/home" || route.startsWith("/home/posts/") || route.startsWith("/home/users/")
}

/**
 * 暗号化フラグが欠けた暗号化 DM も平文経路へ渡さない。
 */
fun Row.indicatesEncryption(): Boolean =
    flag("encrypted") || text("channel_name").startsWith("edm:", ignoreCase = true)

fun isEncryptedChannel(channels: List<Row>, channel: String): Boolean =
    channels.any { it.text("id") == channel && it.indicatesEncryption() }

internal fun isPublicProfilePath(path: String): Boolean =
    Regex("^/public/users/[^/]+/?$").matches(path.substringBefore('?').substringBefore('#'))
