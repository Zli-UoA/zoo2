package zoo.android

import android.Manifest
import android.app.Notification
import android.app.NotificationManager
import android.content.Context
import android.content.pm.ShortcutManager
import android.os.Build
import java.util.UUID
import kotlin.test.*
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import zoo.obj

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class ConversationBubblesTest {
    private val context: Context get() = RuntimeEnvironment.getApplication()
    private val manager get() = context.getSystemService(NotificationManager::class.java)
    private val shortcuts get() = context.getSystemService(ShortcutManager::class.java).dynamicShortcuts
    private val store get() = PushBinding(context)
    private val user = UUID.randomUUID().toString()
    private lateinit var binding: String

    @BeforeTest fun prepare() {
        shadowOf(RuntimeEnvironment.getApplication()).grantPermissions(Manifest.permission.POST_NOTIFICATIONS)
        binding = store.bind("https://zoo.test", user)
    }

    @Test fun onlyHashtagWindowsAllowUnjoinedPublicChannels() {
        val target = ConversationTarget(binding, "dev")
        fun allowed(privateChannel: Boolean, dm: Boolean, fromHashtag: Boolean) = target.canOpenBubble(
            listOf(obj("id" to "dev", "is_private" to privateChannel, "is_dm" to dm)),
            emptyList(), user, fromHashtag,
        )
        assertTrue(allowed(false, false, fromHashtag = true))
        assertFalse(allowed(false, false, fromHashtag = false))
        assertFalse(allowed(true, false, fromHashtag = true))
        assertFalse(allowed(false, true, fromHashtag = true))
    }

    private fun send(name: String, hidden: String? = null): ConversationTarget {
        val channel = UUID.randomUUID().toString()
        val row = obj("id" to channel, "channel_name" to name,
            "is_nsfw" to (hidden == "is_nsfw"), "encrypted" to (hidden == "encrypted"))
        val joined = joinedConversations(listOf(row), listOf(obj("channel_id" to channel, "user_id" to user)), user)
        store.syncConversations(binding, joined)
        showPushNotification(context, mapOf(
            "userId" to user, "binding" to binding, "notificationType" to if (name.startsWith("dm:")) "dm" else "channel_message",
            "channelName" to name, "actor" to "Alice", "body" to "Hello", "tag" to "zoo-${UUID.randomUUID()}",
            "url" to "/channels/$channel?message=${UUID.randomUUID()}",
        ))
        return ConversationTarget(binding, channel)
    }

    @Test @Config(sdk = [26, 35])
    fun directGroupAndChannelMessagesUseTheConversationShortcutOnlyOnSupportedDevices() {
        for (name in listOf("dm:alice:me", "dm:group:friends", "general")) {
            val target = send(name)
            val notice = manager.activeNotifications.single().notification
            assertEquals(Notification.MessagingStyle::class.java.name, notice.extras.getString(Notification.EXTRA_TEMPLATE))
            assertEquals(Notification.VISIBILITY_PRIVATE, notice.visibility)
            assertEquals("Zoo", notice.publicVersion.extras.getCharSequence(Notification.EXTRA_TITLE))
            assertNull(notice.publicVersion.extras.get(Notification.EXTRA_MESSAGES))
            if (Build.VERSION.SDK_INT >= 30) {
                val style = androidx.core.app.NotificationCompat.MessagingStyle.extractMessagingStyleFromNotification(notice)
                assertEquals(name != "dm:alice:me", style?.isGroupConversation)
                val shortcut = shortcuts.single()
                // FCM omits privacy flags, even when the last synchronized channel was public.
                assertEquals("Zoo", shortcut.shortLabel)
                assertEquals(target.id, shortcut.id)
                assertFalse("works.zli.zoo.category.CONVERSATION" in shortcut.categories.orEmpty())
                assertEquals(shortcut.id, notice.shortcutId)
                assertEquals(shortcut.locusId, notice.locusId)
                val bubble = assertNotNull(notice.bubbleMetadata)
                assertFalse(bubble.autoExpandBubble)
                val pending = assertNotNull(bubble.intent)
                assertFalse(pending.isImmutable)
                assertEquals(target, ConversationTarget.from(context, shadowOf(pending).savedIntent))
                assertEquals(BubbleActivity::class.java.name, shortcut.intent?.component?.className)
            } else assertTrue(shortcuts.isEmpty())
            manager.cancelAll()
        }
    }

    @Test fun openingWithoutANotificationPublishesOneShortcutAndHidesSensitiveChanges() {
        val channel = UUID.randomUUID().toString()
        val account = ShareAccount("https://zoo.test", user)
        val members = listOf(obj("channel_id" to channel, "user_id" to user))
        fun open(vararg fields: Pair<String, Any?>) {
            val row = obj("id" to channel, "channel_name" to "general", *fields)
            store.syncConversations(binding, joinedConversations(listOf(row), members, user))
            context.recordConversation(account, row, "general", hidden = false)
        }
        open()
        assertEquals("general", shortcuts.single().shortLabel)
        assertContains(shortcuts.single().categories.orEmpty(), "works.zli.zoo.category.CONVERSATION")
        assertEquals(ConversationTarget(binding, channel).id, shortcuts.single().id)
        assertEquals(0, shortcuts.single().rank)
        open("is_nsfw" to true)
        assertEquals("Zoo", shortcuts.single().shortLabel)
        assertFalse("works.zli.zoo.category.CONVERSATION" in shortcuts.single().categories.orEmpty())
        open("encrypted" to true)
        assertEquals("Zoo", shortcuts.single().shortLabel)
        open("deleted_at" to "2026-12-01")
        assertTrue(shortcuts.isEmpty())
    }

    @Test fun aGroupNotificationKeepsTheMemberNamesFromTheConversationList() {
        val target = send("dm:group:friends")
        val users = listOf(obj("id" to "b", "user_name" to "Bob"), obj("id" to "a", "display_name" to "Alice"))
        val members = listOf(user, "b", "a").map { obj("channel_id" to target.channel, "user_id" to it) }
        val title = groupShortcutTitle(target.channel, user, "en", users, members)
        Notification.Builder(context, "zoo.channel").conversation(context, binding, obj("channel_id" to target.channel),
            null, hidden = false, groupTitle = title)
        assertEquals("Alice, Bob", shortcuts.single().shortLabel)
        assertContains(shortcuts.single().categories.orEmpty(), "works.zli.zoo.category.CONVERSATION")
        store.syncConversations(binding, mapOf(target.channel to ConversationKind.Group), emptySet())
        assertFalse("works.zli.zoo.category.CONVERSATION" in shortcuts.single().categories.orEmpty())
    }

    @Test fun encryptedPeerRemovesOldDmFromDirectShareBeforeItsMembershipArrives() {
        val target = send("dm:$user:alice")
        val channels = listOf(obj("id" to target.channel, "channel_name" to "dm:$user:alice"),
            obj("id" to "new", "channel_name" to "edm:$user:alice"))
        val joined = joinedConversations(channels, listOf(obj("channel_id" to target.channel, "user_id" to user)), user)
        assertTrue(store.canShare(target))
        store.syncConversations(binding, joined, writableConversations(channels, joined, user, false))
        assertFalse(store.canShare(target))
        assertFalse("works.zli.zoo.category.CONVERSATION" in shortcuts.single().categories.orEmpty())
        assertEquals(target, ConversationTarget.from(context, target.intent(context)))
    }

    @Test fun archivingKeepsTheUnreadBubbleButRemovesDirectShare() {
        val target = send("general")
        val channels = listOf(obj("id" to target.channel, "channel_name" to "general", "archive_at" to "2026-12-01"))
        val members = listOf(obj("channel_id" to target.channel, "user_id" to user))
        val joined = joinedConversations(channels, members, user)
        store.syncConversations(binding, joined, writableConversations(channels, joined, user, true))
        assertFalse(store.canShare(target))
        assertEquals(target, ConversationTarget.from(context, target.intent(context)))
        assertNotNull(manager.activeNotifications.single().notification.bubbleMetadata)
    }

    @Test fun managersOnlyRemovesTheShareCategoryButKeepsTheBubble() {
        val target = send("announcements")
        val channel = obj("id" to target.channel, "posting_policy" to "managers", "created_user_id" to "owner")
        assertTrue(channel.allowsPosting("owner", false))
        assertTrue(channel.allowsPosting(user, true))
        val writable = setOf(target.channel).filterTo(mutableSetOf()) { channel.allowsPosting(user, false) }
        store.syncConversations(binding, mapOf(target.channel to ConversationKind.Channel), writable)
        assertFalse(store.canShare(target))
        assertFalse("works.zli.zoo.category.CONVERSATION" in shortcuts.single().categories.orEmpty())
        assertEquals(target, ConversationTarget.from(context, target.intent(context)))
        assertNotNull(manager.activeNotifications.single().notification.bubbleMetadata)
    }

    @Test fun sensitiveConversationsUseNeutralShortcutsAndRevocationInvalidatesOldLaunches() {
        for (flag in listOf("is_nsfw", "encrypted")) {
            val target = send("private", flag)
            assertEquals("Zoo", shortcuts.single().shortLabel)
            val intent = target.intent(context)
            assertEquals(target, ConversationTarget.from(context, intent))
            store.syncConversations(binding, emptyMap())
            assertTrue(shortcuts.isEmpty())
            assertTrue(manager.activeNotifications.isEmpty())
            assertTrue(Robolectric.buildActivity(BubbleActivity::class.java, intent).create().get().isFinishing)
        }
        send("general")
        binding = store.bind("https://other.test", user)
        assertTrue(shortcuts.isEmpty())
        send("other")
        store.forgetAll()
        assertTrue(shortcuts.isEmpty())
    }

    @Test fun pushKeepsTheSynchronizedShortcutLabel() {
        val target = send("general")
        Notification.Builder(context, "zoo.channel").attachConversation(context, target, target.intent(context),
            obj("channel_name" to "general", "display_data" to obj("channel" to obj("channel_name" to "general"))),
            ConversationKind.Channel, null, hidden = false)
        val label = shortcuts.single().shortLabel
        assertNotEquals("Zoo", label)
        showPushNotification(context, mapOf(
            "userId" to user, "binding" to binding, "notificationType" to "mention",
            "channelName" to "untrusted", "body" to "next", "tag" to "zoo-${UUID.randomUUID()}",
            "url" to "/channels/${target.channel}?message=${UUID.randomUUID()}",
        ))
        assertEquals(label, shortcuts.single().shortLabel)
    }

    @Test fun rateLimitedPinnedReplacementSurvivesLogoutAndStopsAfterSuccess() {
        val target = send("general")
        store.forgetAll()
        retryPinnedCleanup(context, setOf(target.id)) { false }
        val attempted = mutableListOf<String>()
        repeat(2) {
            retryPinnedCleanup(context) { replacements ->
                attempted += replacements.single().id
                assertEquals("Zoo", replacements.single().shortLabel)
                true
            }
        }
        assertEquals(listOf(target.id), attempted)
    }

    @Test fun consecutivePostsReplaceOneBubbleAndAnOlderReadCannotDismissIt() {
        val target = send("general")
        val first = manager.activeNotifications.single()
        val next = UUID.randomUUID().toString()
        showPushNotification(context, mapOf(
            "userId" to user, "binding" to binding, "notificationType" to "mention",
            "body" to "next", "tag" to "zoo-$next", "url" to "/channels/${target.channel}?message=${UUID.randomUUID()}",
        ))
        showPushNotification(context, mapOf(
            "userId" to user, "binding" to binding, "notificationType" to "notification_read",
            "notificationIds" to first.notification.extras.getString(CONVERSATION_NOTICE)!!,
        ))
        val latest = manager.activeNotifications.single()
        assertEquals(listOf(next), latest.notification.conversationMessages().map { it.noticeId })
        assertEquals(first.tag, latest.tag)
        assertEquals(next, latest.notification.extras.getString(CONVERSATION_NOTICE))
        assertNotNull(latest.notification.bubbleMetadata)
    }

    @Test fun delayedPushMergesInTimeOrderAndReadingTheNewestKeepsEarlierMentions() {
        val target = send("general")
        val latest = manager.activeNotifications.single().notification.extras.getString(CONVERSATION_NOTICE)!!
        val mention = UUID.randomUUID().toString()
        repeat(2) {
            showPushNotification(context, mapOf(
                "userId" to user, "binding" to binding, "notificationType" to "mention",
                "body" to "older", "messageAt" to "1000000000000", "tag" to "zoo-$mention",
                "url" to "/channels/${target.channel}?message=${UUID.randomUUID()}",
            ))
        }
        val merged = manager.activeNotifications.single().notification
        assertEquals(listOf(mention, latest), merged.conversationMessages().map { it.noticeId })
        assertEquals("zoo.mentions", merged.channelId)
        assertEquals(works.zli.zoo.R.drawable.ic_notification, merged.smallIcon.resId)
        showPushNotification(context, mapOf(
            "userId" to user, "binding" to binding, "notificationType" to "notification_read",
            "notificationIds" to latest,
        ))
        val retained = manager.activeNotifications.single().notification
        assertEquals(mention, retained.extras.getString(CONVERSATION_NOTICE))
        assertEquals(works.zli.zoo.R.drawable.ic_notification_mention, retained.smallIcon.resId)
        assertEquals(listOf("older"), retained.conversationMessages().map { it.text.toString() })
    }

    @Test fun delayedPushAvatarUpdatesOnlyItsMessageWhileItIsStillVisible() = kotlinx.coroutines.test.runTest {
        val channel = UUID.randomUUID().toString()
        store.syncConversations(binding, mapOf(channel to ConversationKind.Channel))
        fun push(author: String) = assertNotNull(showPushNotification(context, mapOf(
            "userId" to user, "binding" to binding, "notificationType" to "channel_message",
            "actor" to author, "body" to author, "avatarUrl" to "https://zoo.test/$author.png",
            "tag" to "zoo-${UUID.randomUUID()}", "url" to "/channels/$channel?message=${UUID.randomUUID()}",
        )))
        val first = push("Alice")
        val second = push("Bob")
        val third = push("Carol")
        val image = android.graphics.Bitmap.createBitmap(16, 16, android.graphics.Bitmap.Config.ARGB_8888)
        enrichPushNotification(context, first) { _, _ -> image }
        val stack = manager.activeNotifications.single().notification
        val messages = stack.conversationMessages()
        assertEquals(listOf("Alice", "Bob", "Carol"), messages.map { it.text.toString() })
        assertEquals(listOf(true, false, false), messages.map { it.senderPerson?.icon != null })
        assertTrue(stack.flags and Notification.FLAG_ONLY_ALERT_ONCE != 0)
        assertNull(stack.getLargeIcon())
        showPushNotification(context, mapOf(
            "notificationType" to "notification_read", "userId" to user, "binding" to binding,
            "notificationIds" to messages[1].noticeId,
        ))
        enrichPushNotification(context, second) { _, _ -> image }
        val remaining = manager.activeNotifications.single().notification.conversationMessages()
        assertEquals(listOf("Alice", "Carol"), remaining.map { it.text.toString() })
        assertEquals(listOf(true, false), remaining.map { it.senderPerson?.icon != null })
        // 新着だけを既読にすると、まだ画像を待っている Carol が再び最後の投稿になる。
        push("Dana")
        val latest = manager.activeNotifications.single().notification.conversationMessages().last()
        showPushNotification(context, mapOf(
            "notificationType" to "notification_read", "userId" to user, "binding" to binding,
            "notificationIds" to latest.noticeId,
        ))
        enrichPushNotification(context, third) { _, _ -> image }
        val retained = manager.activeNotifications.single().notification
        assertEquals("Carol", retained.conversationMessages().last().text.toString())
        assertNotNull(retained.conversationMessages().last().senderPerson?.icon)
        assertNotNull(retained.getLargeIcon())
        assertTrue(retained.flags and Notification.FLAG_ONLY_ALERT_ONCE != 0)
        store.syncConversations(binding, mapOf(channel to ConversationKind.Hidden))
        assertTrue(manager.activeNotifications.isEmpty())
        enrichPushNotification(context, third) { _, _ -> image }
        assertTrue(manager.activeNotifications.isEmpty())
    }

    @Test fun aQuietPostCannotReplayTheSoundOfAnUnreadMention() {
        manager.createNotificationChannel(android.app.NotificationChannel(
            "zoo.channel_messages", "Posts", NotificationManager.IMPORTANCE_LOW))
        val target = send("general")
        fun deliver(kind: String): Notification {
            showPushNotification(context, mapOf(
                "userId" to user, "binding" to binding, "notificationType" to kind,
                "body" to "new", "tag" to "zoo-${UUID.randomUUID()}",
                "url" to "/channels/${target.channel}?message=${UUID.randomUUID()}",
            ))
            return manager.activeNotifications.single().notification
        }
        assertEquals(0, deliver("mention").flags and Notification.FLAG_ONLY_ALERT_ONCE)
        val stack = deliver("channel_message")
        assertEquals("zoo.mentions", stack.channelId)
        assertTrue(stack.flags and Notification.FLAG_ONLY_ALERT_ONCE != 0)
    }

    @Test fun recreationCancelsObservationWithoutClosingTheBubble() = kotlinx.coroutines.test.runTest {
        var finished = false
        assertFailsWith<kotlinx.coroutines.CancellationException> {
            observeBubbleSession({ finished = true }) { throw kotlinx.coroutines.CancellationException() }
        }
        assertFalse(finished)
        observeBubbleSession({ finished = true }) { error("restore failed") }
        assertTrue(finished)
    }

    @Test fun cancelAlsoReachesNotificationsMissingFromTheActiveSnapshot() {
        send("general")
        manager.dismissMessage(context, manager.activeNotifications.single().tag, current = null)
        assertTrue(manager.activeNotifications.isEmpty())
    }

    @Test fun onlyActualBubblesSurviveReadCleanup() {
        val target = send("general")
        val notice = manager.activeNotifications.single()
        val activity = Robolectric.buildActivity(BubbleActivity::class.java, target.intent(context)).create()
        assertFalse(activity.get().isFinishing)
        activity.destroy()
        notice.notification.flags = notice.notification.flags or Notification.FLAG_BUBBLE
        manager.notify(notice.tag, 0, notice.notification)
        showPushNotification(context, mapOf(
            "notificationType" to "notification_read", "userId" to user, "binding" to binding,
            "notificationIds" to notice.notification.extras.getString(CONVERSATION_NOTICE)!!,
        ))
        val retained = manager.activeNotifications.single().notification
        assertTrue(retained.bubbleMetadata!!.isNotificationSuppressed)
        retained.flags = retained.flags and Notification.FLAG_BUBBLE.inv()
        manager.notify(notice.tag, 0, retained)
        showPushNotification(context, mapOf(
            "notificationType" to "notification_read", "userId" to user, "binding" to binding,
            "notificationIds" to notice.notification.extras.getString(CONVERSATION_NOTICE)!!,
        ))
        assertTrue(manager.activeNotifications.isEmpty())
    }
}
