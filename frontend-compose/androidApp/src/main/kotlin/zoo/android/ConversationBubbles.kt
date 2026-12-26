package zoo.android

import android.app.Notification
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.pm.ShortcutManager
import android.graphics.Bitmap
import android.graphics.Canvas
import android.net.Uri
import android.os.Build
import androidx.annotation.RequiresApi
import androidx.core.app.NotificationCompat
import androidx.core.app.Person
import androidx.core.content.LocusIdCompat
import androidx.core.content.pm.ShortcutInfoCompat
import androidx.core.content.pm.ShortcutManagerCompat
import androidx.core.graphics.drawable.IconCompat
import zoo.*
import zoo.android.ui.ConversationBubbleDesign

/** Stored with the login binding so a cold FCM delivery needs neither a login nor a new request. */
internal enum class ConversationKind { Direct, Group, Channel, Hidden }

internal fun joinedConversations(channels: List<Row>, members: List<Row>, user: String): Map<String, ConversationKind> {
    val joined = members.filter { it.text("user_id") == user }.mapTo(hashSetOf()) { it.text("channel_id") }
    return channels.filter {
        it.text("id") in joined && !it.present("deleted_at")
    }.associate { it.text("id") to it.conversationKind() }
}

internal fun writableConversations(
    channels: List<Row>, joined: Map<String, ConversationKind>, user: String, isAdmin: Boolean,
    encryptedIds: Set<String> = emptySet(),
): Set<String> {
    val encryptedDms = encryptedDmsByPeer(channels, user, encryptedIds)
    return channels.filter {
        val id = it.text("id")
        id in joined && joined[id] != ConversationKind.Hidden && id !in encryptedIds &&
            !it.supersededDm(user, encryptedDms) && !it.present("archive_at") && it.allowsPosting(user, isAdmin)
    }.mapTo(mutableSetOf()) { it.text("id") }
}

private fun Row.conversationKind(): ConversationKind {
    val name = text("channel_name")
    return when {
        flag("is_nsfw") || indicatesEncryption() -> ConversationKind.Hidden
        name.startsWith("dm:group:", ignoreCase = true) -> ConversationKind.Group
        isDmChannel() -> ConversationKind.Direct
        else -> ConversationKind.Channel
    }
}

internal data class ConversationTarget(val binding: String, val channel: String) {
    val id = "conversation:$binding:$channel"
    fun navigation() = NavigationHistory("/channels/$channel", conversation = channel)
    fun intent(context: Context) = Intent(context, BubbleActivity::class.java)
        .setAction(Intent.ACTION_VIEW)
        .setData(Uri.Builder().scheme("zoo-conversation").authority(binding).appendPath(channel).build())

    companion object {
        fun from(context: Context, intent: Intent): ConversationTarget? {
            val uri = intent.data ?: return null
            val target = ConversationTarget(uri.authority ?: return null, uri.pathSegments.singleOrNull() ?: return null)
            if (!isCanonicalUuid(target.channel) || target.intent(context).data != uri) return null
            return target.takeIf { PushBinding(context).conversation(target) != null }
        }
    }
}

@RequiresApi(30)
private fun Context.adaptiveIcon(avatar: Bitmap?): IconCompat {
    val size = ConversationBubbleDesign.adaptiveIconSizePx
    val bitmap = Bitmap.createBitmap(size, size, Bitmap.Config.ARGB_8888)
    val canvas = Canvas(bitmap)
    if (avatar == null) {
        applicationInfo.loadIcon(packageManager).apply {
            setBounds(0, 0, bitmap.width, bitmap.height)
            draw(canvas)
        }
    } else canvas.drawBitmap(avatar, null, android.graphics.Rect(0, 0, bitmap.width, bitmap.height), null)
    return IconCompat.createWithAdaptiveBitmap(bitmap)
}

private const val SHARE_CATEGORY = "works.zli.zoo.category.CONVERSATION"

private fun conversationCategories(writable: Boolean, label: CharSequence?) =
    setOf(if (writable && !label.isNullOrBlank() && label.toString() != "Zoo") SHARE_CATEGORY else "works.zli.zoo.category.BUBBLE")

// Updating only categories preserves the bubble, its launch intent and any synchronized avatar.
internal fun updateShareCategories(context: Context, binding: String, changed: Set<String>, writable: Set<String>) {
    if (Build.VERSION.SDK_INT < 30 || changed.isEmpty()) return
    val manager = context.getSystemService(ShortcutManager::class.java)
    val byId = changed.associateBy { ConversationTarget(binding, it).id }
    val flags = ShortcutManager.FLAG_MATCH_DYNAMIC or ShortcutManager.FLAG_MATCH_CACHED or ShortcutManager.FLAG_MATCH_PINNED
    val updates = manager.getShortcuts(flags).mapNotNull { shortcut ->
        val channel = byId[shortcut.id] ?: return@mapNotNull null
        android.content.pm.ShortcutInfo.Builder(context, shortcut.id)
            .setCategories(conversationCategories(channel in writable, shortcut.shortLabel)).build()
    }
    if (updates.isNotEmpty() && !runCatching { manager.updateShortcuts(updates) }.getOrDefault(false)) {
        // If Android throttles updates, drop revoked dynamic targets while keeping long-lived bubbles.
        val revoked = updates.map { it.id }.filter { byId[it] !in writable }
        if (revoked.isNotEmpty()) manager.removeDynamicShortcuts(revoked)
    }
}

@RequiresApi(30)
private fun Context.conversationShortcut(target: ConversationTarget, intent: Intent, label: String, icon: IconCompat) =
    ShortcutInfoCompat.Builder(this, target.id)
        .setShortLabel(label).setIcon(icon).setIntent(intent)
        .setPerson(Person.Builder().setName(label).setKey(target.id).setIcon(icon).build())
        .setCategories(conversationCategories(PushBinding(this).canShare(target), label)).setRank(0)
        .setLongLived(true).setLocusId(LocusIdCompat(target.id)).build()

internal fun groupShortcutTitle(
    channel: String, user: String, locale: String, users: List<Row>, members: List<Row>,
): String = dmDisplay("dm:group:$channel", user, users.associateBy { it.text("id") }, locale, { "Zoo" }) {
    members.filter { it.text("channel_id") == channel }.map { it.text("user_id") }
}.title

internal fun Session.groupShortcutTitle(channel: String): String =
    groupShortcutTitle(channel, config.userId, env.locale, repo.users.rows.value, repo.members.channelListRows.value)

internal fun Session.hideConversation(channelId: String, records: EncryptionRecords): Boolean =
    records != EncryptionRecords.Loaded || isEncryptedChannel(channelId)

/** Include conversations opened without receiving a notification. Keep a synchronized DM avatar. */
internal fun Context.recordConversation(account: ShareAccount, channel: Row, title: String, hidden: Boolean) {
    if (Build.VERSION.SDK_INT < 30) return
    synchronized(PushBinding.lock) {
        val store = PushBinding(this)
        val binding = store.identity().takeIf { it.server == account.server && it.user == account.userId }?.binding ?: return
        val target = ConversationTarget(binding, channel.text("id"))
        val kind = store.conversation(target) ?: return
        if (kind != channel.conversationKind()) return
        val label = if (hidden || kind == ConversationKind.Hidden) "Zoo" else title.ifBlank { "Zoo" }.take(120)
        runCatching {
            val current = getSystemService(ShortcutManager::class.java).dynamicShortcuts.find { it.id == target.id }
            if (!hidden && current != null && current.isEnabled && current.shortLabel == label && current.categories == conversationCategories(store.canShare(target), label)) {
                ShortcutManagerCompat.reportShortcutUsed(this, target.id)
            } else {
                val shortcut = conversationShortcut(target, target.intent(this), label, adaptiveIcon(null))
                ShortcutManagerCompat.pushDynamicShortcut(this, shortcut)
            }
        }
    }
}

/** Called inside PushBinding.lock, including delayed avatar updates. */
internal fun Notification.Builder.conversation(
    context: Context, binding: String?, row: Row, avatar: Bitmap?, hidden: Boolean, fromPush: Boolean = false,
    groupTitle: String? = null,
): Notification.Builder {
    if (Build.VERSION.SDK_INT < 30 || binding == null || row.text("notification_type") == "reaction") return this
    val target = ConversationTarget(binding, row.text("channel_id"))
    val kind = PushBinding(context).conversation(target) ?: return this
    return attachConversation(context, target, target.intent(context), row, kind, avatar, hidden, fromPush, groupTitle)
}

@RequiresApi(30)
internal fun Notification.Builder.attachConversation(
    context: Context, target: ConversationTarget, intent: Intent, row: Row,
    kind: ConversationKind, avatar: Bitmap?, hidden: Boolean, fromPush: Boolean = false,
    groupTitle: String? = null,
): Notification.Builder {
    val redact = fromPush || hidden || kind == ConversationKind.Hidden
    val label = when {
        redact -> "Zoo"
        kind == ConversationKind.Group -> groupTitle ?: "Zoo"
        kind == ConversationKind.Direct -> notificationActor(row)
        else -> conversationName(row) ?: "Zoo"
    }.take(120)
    val icon = context.adaptiveIcon(avatar.takeIf { !redact && kind == ConversationKind.Direct })
    val locus = LocusIdCompat(target.id)
    val shortcut = context.conversationShortcut(target, intent, label, icon)
    // A launcher can refuse an update. Keep the ordinary notification usable in that case.
    // FCM cannot supply a trusted label. Keep the shortcut published by the last sync.
    val reuse = fromPush && !hidden && kind != ConversationKind.Hidden && runCatching {
        context.getSystemService(ShortcutManager::class.java)
            .getShortcuts(ShortcutManager.FLAG_MATCH_DYNAMIC or ShortcutManager.FLAG_MATCH_CACHED or ShortcutManager.FLAG_MATCH_PINNED)
            .any { it.id == target.id && it.isEnabled }
    }.getOrDefault(false)
    if (!reuse && !runCatching { ShortcutManagerCompat.pushDynamicShortcut(context, shortcut) }.getOrDefault(false)) return this
    val pending = PendingIntent.getActivity(context, 0, intent, PendingIntent.FLAG_MUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
    val bubble = NotificationCompat.BubbleMetadata.Builder(pending, icon).setDesiredHeight(ConversationBubbleDesign.desiredHeightDp).build()
    return setShortcutId(target.id).setLocusId(locus.toLocusId())
        .setBubbleMetadata(NotificationCompat.BubbleMetadata.toPlatform(bubble))
        .setAutoCancel(false)
}

internal fun removeConversations(context: Context, targets: List<ConversationTarget>) {
    if (Build.VERSION.SDK_INT < 30 || targets.isEmpty()) return
    val ids = targets.mapTo(hashSetOf()) { it.id }
    val manager = context.getSystemService(NotificationManager::class.java)
    manager.activeNotifications.filter { it.id == 0 && it.notification.shortcutId in ids }
        .forEach { manager.cancel(it.tag, it.id) }
    // Android keeps launcher pins even after removing a long-lived shortcut. Replace their labels first.
    val pinned = context.getSystemService(ShortcutManager::class.java).pinnedShortcuts.map { it.id }.toSet()
    val retiredPins = ids.intersect(pinned)
    if (retiredPins.isNotEmpty()) {
        retryPinnedCleanup(context, retiredPins)
        ShortcutManagerCompat.disableShortcuts(context, retiredPins.toList(), null)
    }
    ids.chunked(100).forEach {
        ShortcutManagerCompat.removeDynamicShortcuts(context, it)
        ShortcutManagerCompat.removeLongLivedShortcuts(context, it)
    }
}

// Keep failed replacements outside the login preferences. Logout clears those immediately.
internal fun retryPinnedCleanup(
    context: Context,
    retired: Set<String> = emptySet(),
    update: (List<ShortcutInfoCompat>) -> Boolean = { ShortcutManagerCompat.updateShortcuts(context, it) },
) = synchronized(PushBinding.lock) {
    if (Build.VERSION.SDK_INT < 30) return@synchronized
    val prefs = context.getSharedPreferences("conversation-cleanup", Context.MODE_PRIVATE)
    val pending = prefs.getStringSet("pins", emptySet()).orEmpty() + retired
    if (pending.isEmpty()) return@synchronized
    if (retired.isNotEmpty()) prefs.edit().putStringSet("pins", pending).apply()
    val icon = context.adaptiveIcon(null)
    val remaining = pending.toMutableSet()
    for (batch in pending.chunked(50)) {
        val replacements = batch.map { id ->
            ShortcutInfoCompat.Builder(context, id).setShortLabel("Zoo").setLongLabel("Zoo").setIcon(icon)
                .setPerson(Person.Builder().setName("Zoo").setIcon(icon).build())
                .setIntent(Intent(context, MainActivity::class.java).setAction(Intent.ACTION_MAIN)).build()
        }
        if (runCatching { update(replacements) }.getOrDefault(false)) remaining.removeAll(batch.toSet())
    }
    if (remaining != pending) prefs.edit().putStringSet("pins", remaining).apply()
}

/** A candidate is not necessarily a bubble. Only System UI can set FLAG_BUBBLE. */
internal fun NotificationManager.dismissMessage(
    context: Context, tag: String,
    current: Notification? = activeNotifications.firstOrNull { it.tag == tag && it.id == 0 }?.notification,
) {
    if (Build.VERSION.SDK_INT >= 30 && current != null) {
        val bubble = current.bubbleMetadata
        if (current.flags and Notification.FLAG_BUBBLE != 0 && bubble != null) {
            if (bubble.isNotificationSuppressed && current.group == null) return
            val metadata = Notification.BubbleMetadata.Builder(bubble.intent ?: return, bubble.icon ?: return)
                .setDesiredHeight(bubble.desiredHeight).setSuppressNotification(true).build()
            val quiet = Notification.Builder.recoverBuilder(context, current)
                .setBubbleMetadata(metadata).setGroup(null).setOnlyAlertOnce(true).build()
            quiet.extras.remove(PUSH_RENDER)
            try { notify(tag, 0, quiet) } catch (_: SecurityException) { }
            return
        }
    }
    cancel(tag, 0)
}
