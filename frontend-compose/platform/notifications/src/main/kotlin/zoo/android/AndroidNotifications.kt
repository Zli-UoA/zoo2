package zoo.android

import android.Manifest
import android.app.*
import android.content.*
import android.content.pm.PackageManager
import android.os.Build
import android.net.Uri
import android.graphics.Bitmap
import android.os.Bundle
import androidx.compose.runtime.snapshotFlow
import kotlinx.coroutines.sync.Semaphore
import kotlinx.coroutines.sync.withPermit
import kotlinx.coroutines.*
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.collectLatest
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.drop
import kotlinx.coroutines.flow.map
import zoo.*
import zoo.android.ui.ConversationBubbleDesign

internal const val READ_CHANNEL = "zoo.notification.channel"
internal const val READ_MESSAGE = "zoo.notification.message"

internal const val READ_ROOT_AT = "zoo.notification.rootAt"

internal data class NotificationAvatar(val sender: Bitmap, val shortcut: Bitmap)

internal fun decodeNotificationAvatar(bytes: ByteArray): NotificationAvatar {
    // デコーダーは 2 の累乗で間引く。96px を指定すると 256px や 512px の画像が
    // 64px になるので、従来の上限で一度だけ読み、用途ごとに縮小する。
    val source = decodeOrientedBitmap(bytes, maxEdge = 256)
    val edge = maxOf(source.width, source.height)
    fun thumbnail(limit: Int): Bitmap = if (edge <= limit) source else Bitmap.createScaledBitmap(
        source, (source.width * limit / edge).coerceAtLeast(1), (source.height * limit / edge).coerceAtLeast(1), true,
    )
    return NotificationAvatar(thumbnail(SENDER_ICON_EDGE), thumbnail(ConversationBubbleDesign.adaptiveIconSizePx))
}

private fun Row.rootAt(): Long? =
    if (text("notification_type") in setOf("reaction", "reply")) null
    else nested("display_data").nested("message").text("root_at").toLongOrNull()

internal fun Bundle.readRoot(channel: String, message: String, at: Long) {
    putString(READ_CHANNEL, channel)
    putString(READ_MESSAGE, message)
    putLong(READ_ROOT_AT, at)
}

// Runs under PushBinding.lock, including when no Activity is alive.
internal fun cancelReadNotifications(context: Context, user: String, binding: String, data: Map<String, String>) {
    val ids = data["notificationIds"]?.split(',')?.filter(::isCanonicalUuid)?.toSet().orEmpty()
    val channel = data["channelId"]?.takeIf(::isCanonicalUuid)
    val message = data["messageId"]?.takeIf(::isCanonicalUuid)
    val through = data["readThrough"]?.toLongOrNull()
    if (channel != null && message != null && through != null) {
        PushBinding(context).advanceReadThrough(channel, through)
    }
    val manager = context.getSystemService(NotificationManager::class.java)
    val prefix = "zoo:$user:"
    val active = manager.activeNotifications.filter { it.id == 0 && it.tag?.startsWith(prefix) == true }
    val removed = mutableSetOf<String>()
    val affected = mutableSetOf<String>()
    val remaining = mutableSetOf<String>()
    for (item in active) {
        val id = item.notification.extras.getString(CONVERSATION_NOTICE) ?: item.tag.removePrefix(prefix)
        if (!isCanonicalUuid(id)) continue
        val notice = item.notification
        val group = notice.group
        val entries = notice.conversationMessages().associate { it.noticeId to it.extras }.ifEmpty { mapOf(id to notice.extras) }
        val read = entries.filter { (key, extras) ->
            key in ids || (channel != null && message != null && through != null &&
                extras.containsKey(READ_ROOT_AT) && extras.getString(READ_CHANNEL) == channel &&
                (extras.getLong(READ_ROOT_AT) <= through || extras.getString(READ_MESSAGE) == message))
        }.keys
        if (read.isNotEmpty()) {
            manager.removeMessages(context, item.tag, notice, read)
            removed += read
            if (group != null) affected += group
        }
        if (group != null && read.size < entries.size) remaining += group
    }
    for (group in affected - remaining) {
        if (group.startsWith(prefix)) manager.cancel("${prefix}group:${group.removePrefix(prefix)}", 0)
    }
    for (group in affected.intersect(remaining)) refreshPushSummary(context, user, group, removed)
    if (removed.isNotEmpty()) AndroidNotifications.active?.dismissRead(user, binding, removed)
}

/** Notifications use the live authenticated session; credentials are never put in intents. */
class AndroidNotifications(
    private val context: Context,
    private val app: Session,
    private val avatarDispatcher: CoroutineDispatcher = Dispatchers.Default,
) {
    private val manager = context.getSystemService(NotificationManager::class.java)
    private val store = PushBinding(context)
    private val binding = store.identity().takeIf { it.server == app.config.apiBaseUrl && it.user == app.config.userId }?.binding
    internal val token = java.util.UUID.randomUUID().toString()
    private val inbox = NotificationInbox()
    private val arrivals = PausedArrivals()
    /**
     * 最後に分かった通知の一時停止の終わり（エポックミリ秒）。API は期限を過ぎた停止を返さないので、端末に残し、
     * 起動直後に保留した新着や遅れて同期した行が停止中に作られたものかを判断する。
     */
    private val pausePrefs = context.getSharedPreferences("notification-pause", Context.MODE_PRIVATE)
    private val pauseKey = "${app.config.apiBaseUrl}|${app.config.userId}"
    private var pauseEnd: Long? = pausePrefs.getLong(pauseKey, -1L).takeIf { it >= 0 }

    /**
     * 最新の停止の終わりを記録する。停止中はその期限、期限の前に（どの端末かによらず）再開されていればサーバーが返す
     * 再開の時刻（`dnd_resumed_at`。最新の停止のものなので、知っている期限より優先する）、どちらもなければ
     * 知っている期限（期限で終わった）のまま。時刻はどれもサーバーの時刻で、通知の `created_at` と比べられる。
     */
    private fun trackPause(own: OwnPresence) {
        if (!own.loaded) return
        // 端末の時計で期限を過ぎて届いた停止（まだサーバーで終わりを確かめていない）も、その期限を記録する。
        val next = own.dndUntil ?: own.expiredUnconfirmed ?: own.dndResumedAt ?: run {
            // 確かめた設定に停止も再開の時刻もないのに、記録した終わりがまだ先（ほかの端末で期間を縮め、その停止が期限で
            // 終わった）。その後の新着を捨て続けないよう、確かめた時刻まで縮める（消すと、停止中に作られた行も出る）。
            val now = System.currentTimeMillis()
            val settled = !own.pauseUnsettled && !own.behindRoster && !own.reconnectUnconfirmed
            if (settled && pauseEnd.let { it != null && it > now }) now else return
        }
        if (next == pauseEnd) return
        pauseEnd = next
        pausePrefs.edit().putLong(pauseKey, next).apply()
    }

    /** 端末の時計で達した期限を確かめるために読み直した期限。同じ期限では読み直さない。 */
    private var expiryReadFor: Long? = null

    /**
     * 新着を保留している間に停止の期限を過ぎたら、本人の設定を 1 回読み直す（在席の処理の読み込みと同じ 1 本。読み込み中なら
     * それが終わった後の 1 回にまとめる）。読み直しは版の検査を通して採用され、設定が変われば保留した新着を判断し直す。
     * 名簿の本人の版が進んだときの読み直しは、Session が在席の処理に渡す（[PresenceHub.noticeRev]）。
     */
    private fun readPauseIfBehind() {
        if (closed || !arrivals.holding) return
        // この端末の時計で期限に達した停止は、早めの再開がなかったかを期限ごとに 1 回確かめる。失敗したら保留したまま、
        // 次に読めたとき（前面への復帰・オンラインへの復帰・名簿の版の進み。名簿の版は Session が見ている）に判断する。
        val expired = app.presence.own.value.unconfirmedEnd(System.currentTimeMillis())
        if (expired == null || expiryReadFor == expired) return
        expiryReadFor = expired
        app.scope.launch { app.presence.loadOwn(fresh = true) }
    }

    /**
     * 終わりをサーバーで確かめていない停止の期限。端末のタイマーを待たず、期限を過ぎた `dndUntil` も含める
     * （期限からタイマーが動くまでの間に同期した行も、早めの再開の後のものかもしれない）。
     */
    private fun OwnPresence.unconfirmedEnd(now: Long): Long? = expiredUnconfirmed ?: dndUntil?.takeIf { it <= now }

    private fun Row.alreadyRead(): Boolean = rootAt()?.let {
        store.alreadyRead(app.config.apiBaseUrl, app.config.userId, text("channel_id"), it)
    } == true

    private var unread = emptyMap<String, Row>()
    private val shown = mutableMapOf<String, Row>()
    private val removedChildren = mutableSetOf<String>()
    private val errors = mutableMapOf<String, String>()
    private val avatars = linkedMapOf<String, NotificationAvatar>()
    private val avatarJobs = mutableMapOf<String, Job>()
    private val pictures = linkedMapOf<String, Bitmap>()
    private val requestedPictures = mutableMapOf<String, String>()
    private val pendingPictures = linkedSetOf<String>()
    private val pictureJobs = mutableMapOf<String, Job>()
    private val avatarSlots = Semaphore(2)
    private var closed = false
    private val actions = NotificationActions(
        shown = shown,
        owner = app.scope,
        session = token,
        current = { !closed && active === this && app.scope.isActive &&
            (binding == null || store.matches(binding, app.config.userId)) },
        request = { path, method, body, beforeSend -> app.api.request(path, method, body, beforeSend = beforeSend); Unit },
        uuid = app.platform::uuid,
        pushRender = { id ->
            manager.messageExtras(app.config.userId, id)?.getString(PUSH_ACTION_RENDER)
        },
        replySent = { manager.cancelUnsentReply(app.config.userId, it) },
        canReply = ::canReply,
        requirePlaintext = app::requirePlaintextChannel,
        replyParent = ::replyParent,
        showError = { row, key ->
            errors[row.text("id")] = app.t(key)
            post(row)
        },
        dismiss = { dismiss(it) },
    )
    private val observer: Job
    private val stopPictureObserver: () -> Unit
    private val pictureVersions = mutableMapOf<String, Long>()
    private val postedPictures = mutableMapOf<String, String>()

    init {
        active = this
        val prefix = "zoo:${app.config.userId}:"
        manager.activeNotifications.filter { notice ->
            notice.tag?.let { it.startsWith("zoo:") && !it.startsWith(prefix) } == true
        }.forEach { manager.cancel(it.tag, it.id) }
        DeliveryChannel.entries.forEach { it.register(context, manager) }
        observer = app.scope.launch {
            launch { observeSensitiveChannels() }
            launch { recheckPictures() }
            if (Build.VERSION.SDK_INT >= 30 && binding != null) launch {
                combine(app.repo.channels.connectionRows, app.repo.members.connectionRows,
                    app.recordedEncryptedIds(), snapshotFlow { app.canAdminister }) { channels, members, encryptedIds, canAdminister ->
                    if (channels == null || members == null) return@combine null
                    val joined = joinedConversations(channels, members, app.config.userId)
                    joined to writableConversations(channels, joined, app.config.userId, canAdminister, encryptedIds)
                }.collect { snapshot ->
                    val (joined, writable) = snapshot ?: return@collect
                    val changed = store.syncConversations(binding, joined, writable)
                    val affected = shown.values.filter { it.text("channel_id") in changed }
                    for (row in affected.sortedByDescending { timestampMillis(it.text("created_at")) }) {
                        if (row.text("channel_id") in joined) post(row, refreshSummary = false)
                        else dismiss(row.text("id"), refreshSummary = false)
                    }
                    if (affected.isNotEmpty()) updateSummaries()
                }
            }
            // 端末通知は今回の同期結果だけを使う。履歴の復元で鳴らさず、失効した通知はすぐに消す。
            val table = app.repo.notifications
            val denied = app.repo.channelsWithoutAccess
            // 本人のプロフィールを読んだとき、停止・再開・期限で設定が変わったときに、保留していた新着を判断し直す。
            launch { app.presence.own.collect(::trackPause) }
            val pause = app.presence.own.map { listOf(it.loaded, it.dndUntil, it.dndResumedAt, it.expiredUnconfirmed, it.pauseUnsettled, it.behindRoster, it.reconnectUnconfirmed) }
                .distinctUntilChanged()
            combine(table.connectionRows, table.displaySources, denied, pause) { rows, source, blocked, _ ->
                Triple(rows, source, blocked)
            }.collectLatest { (rows, source, blocked) ->
                if (denied.value !== blocked) return@collectLatest
                // 通知の再同期を待っている間にも、退出が確認された会話の通知は残さない。
                if (blocked.isNotEmpty()) dismissBlocked(blocked)
                val visible = when {
                    source.denied -> emptyList()
                    rows == null -> return@collectLatest
                    blocked.isEmpty() -> rows
                    else -> app.prepareDisplay { rows.filterNot { it.text("channel_id") in blocked } }
                }
                if (source.valid() && rows === table.connectionRows.value && denied.value === blocked) update(visible)
            }
        }
        stopPictureObserver = app.attachmentLinks.onRevoked { id ->
            if (!closed && pictureVersions[id] != app.attachmentLinks.accessVersion(id)) {
                pictureVersions.remove(id)
                pictures.remove(id)
                postedPictures.filterValues { it == id }.keys.forEach { notice ->
                    shown[notice]?.let { post(it, refreshSummary = false, suppressPicture = true) }
                }
            }
        }
    }

    private fun dismissBlocked(blocked: Set<String>) {
        val removed = unread.filterValues { it.text("channel_id") in blocked }.keys
        if (removed.isEmpty()) return
        unread = unread - removed
        removed.forEach { dismiss(it, refreshSummary = false) }
        updateSummaries()
    }

    internal fun update(rows: List<Row>?) {
        if (closed || rows == null) return
        val posted = mutableMapOf<String, Notification>()
        // 通知一覧の行は残し、端末の通知・バブル・グループ要約の対象からだけ外す。
        unread = rows.filterNot { it.flag("in_app_only") || it.flag("is_read") || it.alreadyRead() }
            .associateBy { it.text("id") }
        reconcileActiveNotifications(posted)
        shown.keys.toList().filter { it !in unread }.forEach { dismiss(it, refreshSummary = false) }
        unread.forEach { (id, row) ->
            if (id in shown) {
                val previous = shown.put(id, row)
                if (previous != row) post(row, refreshSummary = false, batch = posted)
            }
        }
        // 通知の一時停止中に作られた新着は、サーバーと同じく端末に出さない（期限後や再開後にも出し直さない）。
        // 本人のプロフィールを読むまでと停止中は、停止の終わりが分からないので判断を保留する（PausedArrivals）。
        // 停止・再開の保存中と、その結果を確かめるまでも、サーバーの設定が分からないので保留する。採用した設定の版が
        // 名簿で見た本人の版に追いつくまで（古い応答を捨てて読み直している間）も保留する。切断の後、今の接続で本人の設定を
        // 確かめるまで（名簿の本人の版か、切断の後に始めた読み込み）も保留する（通知の同期が名簿より先に終わることがある）。
        val own = app.presence.own.value
        val now = System.currentTimeMillis()
        trackPause(own)
        // OS 通知の対象の新着だけを保留・判断する（対象外の行で保留の枠を使わない）。
        val targets = inbox.update(rows).filter { unread[it.text("id")]?.notifiesDevice() == true }
        // 既読になった（消えた）保留中の行を、上限を判断する前に外す。
        arrivals.prune(unread.filterValues { it.notifiesDevice() }.keys)
        val admitted = arrivals.admit(targets, own.loaded && !own.pauseUnsettled && !own.behindRoster && !own.reconnectUnconfirmed, own.notificationsPaused(now), pauseEnd, now,
            unconfirmedUntil = own.unconfirmedEnd(now))
        readPauseIfBehind()
        for (arrival in admitted) {
            val row = unread[arrival.text("id")] ?: continue
            if (allowed() && row.notifiesDevice()) {
                shown[row.text("id")] = row
                post(row, refreshSummary = false, batch = posted, newPost = true)
            }
        }
        updateSummaries(posted)
    }

    /** 端末の OS 通知の対象（会話の通知。不在着信は着信の処理が出す）。 */
    private fun Row.notifiesDevice(): Boolean = text("channel_id").isNotEmpty() && text("notification_type") != "missed_call"

    fun allowed(): Boolean = manager.areNotificationsEnabled() &&
        (Build.VERSION.SDK_INT < 33 || context.checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED)

    private fun intent(id: String, action: String): Intent =
        AndroidEntry.NotificationAction.intent(context)
            .setAction(action)
            .setData(Uri.parse("zoo-notification://$token/$id/$action"))
            .putExtra("session", token).putExtra("notification", id)

    private fun action(id: String, name: String, mutable: Boolean = false): PendingIntent =
        PendingIntent.getBroadcast(context, 0, intent(id, name), PendingIntent.FLAG_UPDATE_CURRENT or
            if (mutable) PendingIntent.FLAG_MUTABLE else PendingIntent.FLAG_IMMUTABLE)

    fun observeEncryptedPush(base: String, user: String, channel: String) {
        if (app.config.apiBaseUrl != base || app.config.userId != user) return
        app.scope.launch {
            if (!closed) runCatching { app.rememberEncryptedChannel(channel) }
        }
    }

    fun pushFailed(account: PushIdentity, id: String, sent: Boolean, key: String): Boolean {
        if (closed || account.user != app.config.userId || account.server != app.config.apiBaseUrl || id !in shown) return false
        actions.pushFailed(id, sent, key)
        return true
    }

    private fun canReply(row: Row): Boolean {
        val binding = store.identity().binding
        if (binding != null && pushReplyPending(binding, row.text("id"))) return false
        val id = row.text("channel_id")
        val channel = app.repo.channels.displayRows.value.find { it.text("id") == id }
        // 行の `encrypted` だけでなく、これまでに暗号化と確認したチャンネルも平文で返信しない。
        return channel != null && id !in app.repo.channelsWithoutAccess.value &&
            !app.isEncryptedChannel(id) && !channel.present("archive_at") &&
            replyParent(row) != null
    }

    private fun replyParent(row: Row): String? =
        notificationReplyParent(row, app.repo.cachedMessages(row.text("channel_id")))

    // Activity の再作成をまたいだ通知は履歴扱いで shown に入らない。端末に残っているものだけを更新する。
    private fun reconcileActiveNotifications(
        posted: MutableMap<String, Notification>, newlySensitive: Set<String>? = null,
    ) {
        val prefix = "zoo:${app.config.userId}:"
        synchronized(PushBinding.lock) {
            val active = manager.activeNotifications
            for (notice in active) {
                val tag = notice.tag ?: continue
                if (notice.id != 0 || !tag.startsWith(prefix)) continue
                val id = notice.notification.extras.getString(CONVERSATION_NOTICE) ?: tag.removePrefix(prefix)
                if (':' in id) continue // 着信とグループ概要は別に管理する。
                if (newlySensitive == null) {
                    val read = notice.notification.conversationMessages().map { it.noticeId }.toSet() - unread.keys
                    if (read.isNotEmpty()) {
                        manager.removeMessages(context, tag, notice.notification, read)
                        continue
                    }
                }
                val row = unread[id]
                if (row == null) {
                    if (newlySensitive == null) {
                        manager.dismissMessage(context, tag)
                        removedChildren += id
                    }
                    continue
                }
                if (newlySensitive != null && row.text("channel_id") !in newlySensitive) continue
                if (id in shown) {
                    if (newlySensitive != null) post(row, refreshSummary = false, batch = posted)
                } else if (isSensitive(row) && !notice.notification.extras.getBoolean(MEDIA_HIDDEN)) {
                    val hidden = hideRetainedMedia(row, notice.notification)
                    // 通知の組み立て中にユーザーが消した場合は再表示しない。
                    if (manager.activeNotifications.none { it.id == 0 && it.tag == tag }) continue
                    try {
                        manager.notify(tag, 0, hidden)
                        posted[tag] = hidden
                    } catch (_: SecurityException) {
                        manager.cancel(tag, 0)
                        removedChildren += id
                    }
                }
            }
        }
    }

    // 古いセッションの操作や送信者の画像を引き継がず、本文とタップ先は残す。
    private fun hideRetainedMedia(row: Row, current: Notification): Notification =
        notificationWithoutMedia(current)
            .setContentTitle(notificationTitle(row, ""))
            .setContentIntent(current.contentIntent)
            .setGroup(current.group)
            .setOnlyAlertOnce(true)
            .addExtras(Bundle().apply {
                putBoolean(MEDIA_HIDDEN, true)
                if (row.text("notification_type") == "reaction") {
                    putString(REACTION_LABEL, "")
                    // A sensitive reaction must also lose its emoji in the overview.
                    val body = current.extras.getCharSequence(Notification.EXTRA_TEXT) ?: ""
                    putString(PUSH_LINE, "${notificationSender(row, "")}: $body")
                }
            }).build()

    // 通知より後にチャンネルの設定が届いた場合も、表示中の画像を取り除く。
    private suspend fun observeSensitiveChannels() {
        var sensitive = emptySet<String>()
        app.repo.channels.displayRows.collect { channels ->
            val current = channels.filter { it.flag("is_nsfw") }.mapTo(mutableSetOf()) { it.text("id") }
            val added = current - sensitive
            sensitive = current
            if (added.isEmpty()) return@collect
            if (unread.values.none { it.text("channel_id") in added }) return@collect
            val posted = mutableMapOf<String, Notification>()
            reconcileActiveNotifications(posted, added)
            updateSummaries(posted)
        }
    }

    private fun isSensitive(row: Row): Boolean {
        val id = row.text("channel_id")
        return row.nested("display_data").nested("channel").flag("is_nsfw") ||
            app.repo.channels.displayRows.value.any { it.text("id") == id && it.flag("is_nsfw") }
    }

    private fun previewImage(row: Row): Row? {
        if (row.text("notification_type") in setOf("reaction", "dm")) return null
        val id = row.text("channel_id")
        val channel = app.repo.channels.displayRows.value.find { it.text("id") == id } ?: return null
        if (channel.flag("is_dm") || channel.flag("is_nsfw") || channel.flag("is_private")) return null
        return notificationPreviewImage(
            notificationCachedMessage(channel, row.text("message_id"), app.repo.cachedMessages(id)),
        )
    }

    private fun destination(row: Row): Intent {
        val id = row.text("id")
        return PushBinding(context).openIntent(app.config.userId, id,
            "/channels/${row.text("channel_id")}?message=${row.text("message_id")}") ?: AndroidEntry.Main.intent(context)
            .setAction("zoo.notification.OPEN")
            .setData(Uri.parse("zoo-notification://$token/$id/open"))
            .putExtra("session", token).putExtra("notification", id)
            .addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP)
    }

    private fun deliveryTag(row: Row) = store.deliveryTag(app.config.userId, row.text("id"), binding,
        row.text("channel_id"), row.text("notification_type"))

    private fun post(
        row: Row,
        error: String? = errors[row.text("id")],
        refreshSummary: Boolean = true,
        suppressPicture: Boolean = false,
        batch: MutableMap<String, Notification>? = null,
        newPost: Boolean = false,
    ) {
        if (!allowed()) return
        val id = row.text("id")
        if (id !in shown || row.text("channel_id") in app.repo.channelsWithoutAccess.value) return
        val kind = row.text("notification_type")
        val channelId = notificationChannel(row)
        // Push で端末が復号した本文が同じ通知に出ていれば、それを残す（サーバーは暗号化チャンネルの本文を持たない。#510）。
        // 印は端末が復号したときだけ付けるので、チャンネルの行がまだ同期されていなくても使う。
        val tag = deliveryTag(row)
        val sharedTag = tag != notificationTag(app.config.userId, id)
        val prior = manager.messageExtras(app.config.userId, id)
        val render = prior?.getString(PUSH_RENDER) ?: prior?.getString(PUSH_ACTION_RENDER)
        val replied = prior?.getBoolean(PUSH_REPLIED) == true || actions.hasReplied(id)
        val decrypted = prior?.getString(PUSH_DECRYPTED_BODY)
        val body = decrypted ?: notificationBody(row) { key, name -> app.t(key, "actor" to name) }
        val sensitive = isSensitive(row)
        val conversation = binding?.let { store.conversation(ConversationTarget(it, row.text("channel_id"))) }
        val hideAvatars = sensitive || conversation == ConversationKind.Hidden ||
            row.nested("display_data").nested("channel").flag("encrypted") || app.isEncryptedChannel(row.text("channel_id"))
        val images = if (hideAvatars) null else avatars[notificationAvatar(row)]
        val avatar = images?.sender
        val image = if (conversation != null || sensitive || suppressPicture) null else previewImage(row)
        val pictureId = image?.text("id")?.takeIf {
            !app.attachmentLinks.isDenied(it) && pictureVersions[it] == app.attachmentLinks.accessVersion(it)
        }
        val picture = pictureId?.let(pictures::get)
        val self = app.repo.users.displayRows.value.find { it.text("id") == app.config.userId }
            ?.let(::author)?.ifEmpty { null } ?: "Zoo"
        val builder = messageNotification(context, "zoo.$channelId", row)
            .setContentText(error ?: body)
            .setStyle(when {
                error != null && conversation == null -> Notification.BigTextStyle().bigText(error)
                picture != null -> Notification.BigPictureStyle().bigPicture(picture).setSummaryText(body)
                else -> notificationStyle(row, error ?: body, self, avatar, conversation == ConversationKind.Group)
            })
            .setLargeIcon(avatar)
            .setGroup(if (sharedTag) null else "zoo:${app.config.userId}:${notificationGroup(row)}")
            .setContentIntent(PendingIntent.getActivity(context, 0, destination(row),
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE))
            .setAutoCancel(true)
            .setExtras(Bundle().apply {
                putString(PUSH_KIND, kind)
                putString(READ_CHANNEL, row.text("channel_id"))
                render?.let { putString(PUSH_ACTION_RENDER, it) }
                if (replied) putBoolean(PUSH_REPLIED, true)
                row.rootAt()?.let { readRoot(row.text("channel_id"), row.text("message_id"), it) }
                decrypted?.let { putString(PUSH_DECRYPTED_BODY, it) }
            })
            .setDeleteIntent(action(id, "dismiss"))
            .addAction(Notification.Action.Builder(null, app.t("notifications.read"), action(id, "read")).build())
        if (kind != "reaction" && !replied && canReply(row)) {
            val input = RemoteInput.Builder("reply").setLabel(app.t("home.reply")).build()
            builder.addAction(Notification.Action.Builder(null, app.t("home.reply"), action(id, "reply", true))
                .addRemoteInput(input).setAllowGeneratedReplies(true).build())
        }
        // Push と同じロックで、出す直前にもう一度確かめる（読んでから出すまでのあいだに Push が復号した本文を出したら、
        // それで上書きしない）。
        synchronized(PushBinding.lock) {
            // A receipt may arrive while building the notification or loading its image.
            if (row.alreadyRead()) {
                dismiss(id, refreshSummary = false)
                return
            }
            val current = if (sharedTag) batch?.get(tag) ?: manager.activeNotifications.firstOrNull { it.tag == tag && it.id == 0 }?.notification else null
            if (sharedTag) {
                manager.cancel(notificationTag(app.config.userId, id), 0)
                builder.addExtras(Bundle().apply { putString(CONVERSATION_NOTICE, id) })
            }
            val latest = preservedDecryptedBody(manager, tag, id)
            // エラーを出すときも、復号した本文の印は残す（次に出し直すときに本文へ戻すため）。
            (latest ?: decrypted)?.let { kept -> builder.addExtras(Bundle().apply { putString(PUSH_DECRYPTED_BODY, kept) }) }
            if (latest != null && latest != decrypted && error == null) {
                builder.setContentText(latest)
                    .setStyle(if (picture != null) Notification.BigPictureStyle().bigPicture(picture).setSummaryText(latest)
                        else notificationStyle(row, latest, self, avatar))
            }
            // Preserve the first observed label per notification ID until an exact FCM
            // label arrives. Read inside the posting lock so a concurrent push wins.
            if (kind == "reaction") {
                val hidden = sensitive || reactionHidden(row)
                val label = if (hidden) "" else manager.activeNotifications.firstOrNull { it.tag == tag && it.id == 0 }
                    ?.notification?.extras?.getString(REACTION_LABEL)?.takeIf { it.isNotEmpty() } ?: reactionKey(row)
                builder.reactionIcon(context, row, label, error ?: latest ?: body)
                // An empty label also prevents a delayed push from restoring a hidden reaction.
                if (label.isNotBlank() || hidden) builder.addExtras(Bundle().apply { putString(REACTION_LABEL, label) })
                if (label.isCustomReaction()) app.scope.launch {
                    applyCachedReaction(context, app.config.apiBaseUrl, app.config.userId, tag, label, app)
                }
            }
            if (conversation != null && kind != "reaction") {
                val hidden = sensitive || app.hideConversation(row.text("channel_id"), app.currentEncryptionRecords) ||
                    row.nested("display_data").nested("channel").flag("encrypted")
                val groupTitle = if (!hidden && conversation == ConversationKind.Group) {
                    app.groupShortcutTitle(row.text("channel_id"))
                } else null
                builder.conversation(context, binding, row, images?.shortcut, hidden, groupTitle = groupTitle)
            }
            try {
                val child = builder.build().withUnread(context, current, newPost, token, hideAvatars)
                child.extras.putString(PUSH_TITLE, conversationName(row) ?: notificationActor(row))
                val sender = notificationSender(row, child.extras.getString(REACTION_LABEL))
                child.extras.putString(PUSH_LINE, "$sender: ${latest ?: body}")
                manager.notify(tag, 0, child)
                batch?.put(tag, child)
                removedChildren.remove(id)
                if (error == null && picture != null && pictureId != null) {
                    postedPictures[id] = pictureId
                } else {
                    postedPictures.remove(id)
                }
            } catch (_: SecurityException) { /* Permission may be revoked while building the notification. */ }
        }
        if (refreshSummary) updateSummaries()
        if (!hideAvatars && kind != "reaction") loadAvatar(row)
        if (error == null && image != null) {
            val attachment = image.text("id")
            requestedPictures[id] = attachment
            loadPicture(attachment)
        } else requestedPictures.remove(id)
    }

    private suspend fun recheckPictures() {
        snapshotFlow { app.networkRevision to app.env.online }.drop(1).collect { (_, online) ->
            val active = pictureJobs.values.toList()
            pictureJobs.clear()
            pendingPictures.clear()
            active.forEach { it.cancel() }
            if (online) requestedPictures.values.toSet()
                .forEach { loadPicture(it, refresh = true) }
        }
    }

    private fun loadPicture(id: String, refresh: Boolean = false) {
        pendingPictures.remove(id)
        if (closed || id.isBlank() || (!refresh && id in pictures) || id in pictureJobs ||
            id !in requestedPictures.values) return
        if (pictureJobs.size >= 2) {
            pendingPictures.add(id)
            return
        }
        val job = app.scope.launch(start = CoroutineStart.LAZY) {
            fun show(bitmap: Bitmap) {
                if (closed) return
                pictures[id] = bitmap
                pictureVersions[id] = app.attachmentLinks.accessVersion(id)
                while (pictures.size > 8) {
                    val oldest = pictures.keys.first()
                    pictures.remove(oldest)
                    pictureVersions.remove(oldest)
                }
                requestedPictures.filterValues { it == id }.keys.mapNotNull(shown::get)
                    .forEach { post(it, refreshSummary = false) }
            }

            suspend fun decode(bytes: ByteArray): Bitmap =
                withContext(avatarDispatcher) { decodeOrientedBitmap(bytes, maxEdge = 720) }

            val access = app.attachmentLinks
            val version = access.accessVersion(id)
            val connection = app.networkRevision
            val key = "$id:original"
            fun current() = !closed && connection == app.networkRevision && version == access.accessVersion(id)
            val restored = CompletableDeferred<Bitmap?>()
            val read = DisplayRead(saved = {
                var saved = pictures[id]?.takeIf { pictureVersions[id] == version }
                try {
                    if (access.isDenied(id)) null
                    else {
                        if (saved == null) saved = app.platform.cachedAttachmentPreview(key)?.let { decode(it) }
                        saved
                    }
                } finally {
                    restored.complete(saved)
                }
            }, latest = {
                withTimeoutOrNull(8_000) {
                    val url = access.getLinks(id, force = true).original
                    // 認可は控えを待たずに始める。同じ添付の読み出しとデコードは重ねない。
                    restored.await() ?: decode(app.image(url, signedAttachment = true, cacheKey = key))
                } ?: error("Notification picture timed out")
            })
            try {
                read.collect(::current, refresh = app.env.online) { bitmap, _ ->
                    if (!access.isDenied(id) && bitmap !== pictures[id]) show(bitmap)
                }
            } catch (e: CancellationException) { throw e }
            catch (_: Exception) { /* 一時障害では表示済みの画像を保つ。 */ }
            finally {
                if (pictureJobs[id] === coroutineContext[Job]) {
                    pictureJobs.remove(id)
                    while (pictureJobs.size < 2 && pendingPictures.isNotEmpty()) {
                        loadPicture(pendingPictures.first(), refresh = true)
                    }
                }
            }
        }
        pictureJobs[id] = job
        job.start()
    }

    private fun loadAvatar(row: Row) {
        val url = notificationAvatar(row)
        if (closed || url.isEmpty() || avatars.containsKey(url) || url in avatarJobs) return
        // ImageCache shares downloads with the UI. Limit decoding and keep thumbnails only.
        val job = app.scope.launch(start = CoroutineStart.LAZY) {
            val bitmap = try {
                withTimeoutOrNull(8_000) {
                    val bytes = app.image(url)
                    avatarSlots.withPermit {
                        withContext(avatarDispatcher) {
                            decodeNotificationAvatar(bytes)
                        }
                    }
                }
            } catch (e: CancellationException) { throw e }
            catch (_: Exception) { null }
            avatarJobs.remove(url)
            if (closed || bitmap == null) return@launch
            avatars[url] = bitmap
            while (avatars.size > 64) avatars.remove(avatars.keys.first())
            // The summary has no avatar; only update the affected child notifications.
            shown.values.filter { notificationAvatar(it) == url }.toList()
                .forEach { post(it, refreshSummary = false) }
        }
        avatarJobs[url] = job
        job.start()
    }

    // Both producers own children in the same OS group. Cancelling a summary also
    // dismisses its children, including those absent from the synchronized inbox.
    private fun updateSummaries(posted: Map<String, Notification> = emptyMap()) = synchronized(PushBinding.lock) {
        val user = app.config.userId
        val prefix = "zoo:$user:"
        val groups = manager.activeNotifications.filter {
            it.id == 0 && it.tag?.startsWith(prefix) == true && it.notification.group?.startsWith(prefix) == true
        }.groupBy { it.notification.group }
        val fresh = posted.entries.filter { it.value.group?.startsWith(prefix) == true }.groupBy { it.value.group }
        for (group in groups.keys + fresh.keys) {
            val key = group.removePrefix(prefix)
            refreshPushSummary(context, user, group, removedChildren, snapshot = groups[group].orEmpty(),
                posted = fresh[group].orEmpty().associate { it.key to it.value },
                dismiss = if (closed) null else action(key, "dismissGroup"))
        }
        removedChildren.clear()
    }

    fun open(intent: Intent, navigate: (String) -> Unit = app::navigate) {
        if (closed || active !== this || intent.getStringExtra("session") != token) return
        val row = shown[intent.getStringExtra("notification")] ?: return
        navigate("/channels/${row.text("channel_id")}?message=${row.text("message_id")}")
        dismiss(row.text("id"))
    }

    // FCM callbacks run off the main thread. Keep image refreshes from posting a removed row again.
    fun dismissRead(user: String, binding: String, ids: Set<String>) {
        app.scope.launch {
            if (closed || user != app.config.userId || !store.matches(binding, user)) return@launch
            ids.filter { it in shown }.forEach { dismiss(it, refreshSummary = false) }
            updateSummaries()
        }
    }

    fun dismissTag(tag: String) {
        shown.keys.firstOrNull { notificationTag(app.config.userId, it) == tag }?.let { dismiss(it) }
    }

    private fun dismiss(id: String, refreshSummary: Boolean = true, cancel: Boolean = true) {
        if (cancel) synchronized(PushBinding.lock) {
            manager.dismissPost(context, app.repo.config.userId, id, shown[id]?.let(::deliveryTag))
        }
        removedChildren += id
        shown.remove(id)
        requestedPictures.remove(id)
        postedPictures.remove(id)
        errors.remove(id)
        if (refreshSummary) updateSummaries()
    }

    suspend fun receive(intent: Intent) {
        if (closed || active !== this || intent.getStringExtra("session") != token) return
        val id = intent.getStringExtra("notification") ?: return
        // A mutable RemoteInput can add extras, but cannot change the PendingIntent's original URI.
        if (intent.data != Uri.parse("zoo-notification://$token/$id/${intent.action}")) return
        if (intent.action == "dismissGroup") {
            shown.values.filter { notificationGroup(it) == id }.map { it.text("id") }
                .forEach { dismiss(it, refreshSummary = false) }
            updateSummaries()
            return
        }
        if (intent.action == "read" && id in shown) {
            val tag = deliveryTag(shown.getValue(id))
            val ids = manager.activeNotifications.firstOrNull { it.id == 0 && it.tag == tag }
                ?.notification?.conversationMessages().orEmpty().map { it.noticeId }
            val tapped = ids.indexOf(id)
            if (tapped > 0) {
                val accepted = ids.take(tapped + 1)
                actions.readConversation(id, accepted) {
                    synchronized(PushBinding.lock) {
                        // Only remove the posts that were visible before the request started.
                        val current = manager.activeNotifications.firstOrNull { it.id == 0 && it.tag == tag }
                        if (current == null) manager.cancel(tag, 0)
                        else manager.removeMessages(context, tag, current.notification, accepted.toSet())
                    }
                    accepted.forEach { dismiss(it, refreshSummary = false, cancel = false) }
                }
                return
            }
        }
        val text = if (intent.action == "reply")
            RemoteInput.getResultsFromIntent(intent)?.getCharSequence("reply")?.toString() else null
        actions.receive(id, intent.action.orEmpty(), text)
    }

    fun close(preserveNotifications: Boolean = false) {
        closed = true
        actions.close()
        observer.cancel()
        stopPictureObserver()
        requestedPictures.clear()
        pictureVersions.clear()
        avatarJobs.values.forEach { it.cancel() }
        avatarJobs.clear()
        val pending = pictureJobs.values.toList()
        pictureJobs.clear()
        pendingPictures.clear()
        pending.forEach { it.cancel() }
        pictures.clear()
        avatars.clear()
        // Push と同じロックの中で、今出ている通知を読んでから出し直す（あいだに Push が出した復号した本文を上書きしない）。
        if (preserveNotifications) synchronized(PushBinding.lock) {
            val posted = manager.activeNotifications.associateBy { it.tag }
            for (row in shown.values.toList()) {
                val id = row.text("id")
                val tag = manager.messageTag(app.config.userId, id)
                val destination = PushBinding(context).openIntent(app.config.userId, id,
                    "/channels/${row.text("channel_id")}?message=${row.text("message_id")}")
                val notification = posted[tag]?.notification ?: continue
                if (destination == null) {
                    dismiss(id, refreshSummary = false)
                    continue
                }
                val hasPicture = id in postedPictures ||
                    notification.extras.getString(Notification.EXTRA_TEMPLATE) == Notification.BigPictureStyle::class.java.name
                val builder = if (hasPicture) {
                    notificationWithoutMedia(notification).setLargeIcon(notification.getLargeIcon())
                } else Notification.Builder.recoverBuilder(context, notification)
                if (Build.VERSION.SDK_INT >= 30) {
                    (builder.style as? Notification.MessagingStyle)?.messages?.forEach { it.clearSessionAction() }
                }
                val detached = builder.setActions().setDeleteIntent(null).setGroup(null)
                    .setContentIntent(PendingIntent.getActivity(context, 0, destination,
                        PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE))
                    .setOnlyAlertOnce(true).build().apply {
                        // recoverBuilder can retain the original array when its action list is empty.
                        actions = null
                    }
                try { manager.notify(tag, 0, detached) }
                catch (_: SecurityException) { manager.cancel(tag, 0) }
            }
            shown.clear()
        }
        else shown.keys.toList().forEach { dismiss(it, refreshSummary = false) }
        postedPictures.clear()
        updateSummaries()
        if (active === this) active = null
    }

    private fun notificationWithoutMedia(notification: Notification): Notification.Builder {
        val extras = notification.extras
        val body = extras.getCharSequence(Notification.EXTRA_TEXT)
        return zooNotification(context, notification.channelId)
            .setSmallIcon(notification.smallIcon)
            .setDeleteIntent(notification.deleteIntent)
            .setContentTitle(extras.getCharSequence(Notification.EXTRA_TITLE))
            .setContentText(body)
            .setStyle(Notification.BigTextStyle().bigText(body))
            .setWhen(notification.`when`)
            .setCategory(notification.category)
            .setVisibility(notification.visibility)
            .setPublicVersion(notification.publicVersion)
            .setSubText(extras.getCharSequence(Notification.EXTRA_SUB_TEXT))
            .setAutoCancel(true)
            .setExtras(Bundle().apply {
                putString(CONVERSATION_NOTICE, extras.getString(CONVERSATION_NOTICE))
                if (extras.containsKey(READ_ROOT_AT)) putLong(READ_ROOT_AT, extras.getLong(READ_ROOT_AT))
                putString(READ_CHANNEL, extras.getString(READ_CHANNEL))
                putString(READ_MESSAGE, extras.getString(READ_MESSAGE))
                for (key in listOf(PUSH_TITLE, PUSH_LINE, PUSH_KIND)) {
                    extras.getString(key)?.let { putString(key, it) }
                }
                extras.getString(PUSH_DECRYPTED_BODY)?.let { putString(PUSH_DECRYPTED_BODY, it) }
            })
    }

    fun dispatch(intent: Intent): Job = app.scope.launch { receive(intent) }

    companion object {
        private const val MEDIA_HIDDEN = "zoo.notification.mediaHidden"
        @Volatile var active: AndroidNotifications? = null
            private set
    }
}
