package zoo.android

import android.Manifest
import android.app.Notification
import android.app.NotificationManager
import android.app.RemoteInput
import android.os.Bundle
import io.ktor.client.engine.mock.*
import io.ktor.http.HttpStatusCode
import kotlinx.coroutines.runBlocking
import javax.crypto.KeyGenerator
import android.app.PendingIntent
import android.content.Intent
import android.content.Context
import android.graphics.Bitmap
import android.graphics.Color
import kotlinx.coroutines.test.runTest
import java.util.UUID
import kotlin.test.*
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import zoo.android.phone.DM_PUSH_ANSWER_ACTION
import zoo.android.phone.DM_PUSH_OPEN_ACTION
import zoo.android.phone.DmCallPushAnswer
import zoo.android.phone.IncomingCallActivity
import zoo.android.phone.incomingCallerInitials
import zoo.android.phone.phoneDictionaryLocale
import zoo.android.phone.phoneLabel
import zoo.android.phone.phoneTranslation
import zoo.obj
import works.zli.zoo.R

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [33])
class AndroidPushTest {
    private val context: Context get() = RuntimeEnvironment.getApplication()
    private val manager get() = context.getSystemService(NotificationManager::class.java)
    private val user = UUID.randomUUID().toString()
    private val channel = UUID.randomUUID().toString()
    private val message = UUID.randomUUID().toString()
    private val id = UUID.randomUUID().toString()

    @BeforeTest fun prepare() {
        context.getSharedPreferences("push-binding", Context.MODE_PRIVATE).edit().clear().commit()
        context.getSharedPreferences("push-subscription-cleanup", Context.MODE_PRIVATE).edit().clear().commit()
        manager.cancelAll()
        shadowOf(RuntimeEnvironment.getApplication()).grantPermissions(Manifest.permission.POST_NOTIFICATIONS)
    }

    private fun data(binding: String) = mapOf(
        "binding" to binding, "userId" to user, "title" to "投稿者", "body" to "新しいメッセージ",
        "url" to "/channels/$channel?message=$message", "tag" to "zoo-$id", "notificationType" to "dm",
    )

    @Test fun readPushRemovesOnlyMatchingChildrenAndTheirEmptySummary() {
        val binding = PushBinding(context).bind("https://zoo.example", user)
        val second = UUID.randomUUID().toString()
        showPushNotification(context, data(binding) + mapOf("messageAt" to "1000", "isRoot" to "true"), sentTime = 4000)
        showPushNotification(context, data(binding) + mapOf(
            "tag" to "zoo-$second", "url" to "/channels/$channel?message=${UUID.randomUUID()}",
        ), sentTime = 3000)
        val child = manager.activeNotifications.first().notification
        val summary = child.group.replaceFirst("zoo:$user:", "zoo:$user:group:")
        val grouped = manager.activeNotifications.single { it.tag == summary }.notification
        assertEquals(2, grouped.number)
        assertEquals(2, grouped.extras.getCharSequenceArray(Notification.EXTRA_TEXT_LINES)?.size)
        assertNull(grouped.publicVersion.extras.getCharSequenceArray(Notification.EXTRA_TEXT_LINES))
        manager.notify("zoo:$user:call:$id", 604, child)
        val read = mapOf("notificationType" to "notification_read", "userId" to user, "binding" to binding)
        val selected = read + ("notificationIds" to second)
        showPushNotification(context, selected + ("binding" to "stale"))
        assertEquals(4, manager.activeNotifications.size)
        showPushNotification(context, read + mapOf("channelId" to channel, "readThrough" to "2000", "messageId" to UUID.randomUUID().toString()))
        assertEquals(setOf(notificationTag(user, second), summary),
            manager.activeNotifications.filter { it.id == 0 }.map { it.tag }.toSet())
        showPushNotification(context, selected)
        assertEquals(604, manager.activeNotifications.single().id)
    }

    @Test fun channelReadKeepsThreadsAndReactionsUntilReadById() {
        val binding = PushBinding(context).bind("https://zoo.example", user)
        val ids = listOf("reply", "mention", "reaction").map { kind ->
            val notice = UUID.randomUUID().toString()
            showPushNotification(context, data(binding) + mapOf(
                "notificationType" to kind, "tag" to "zoo-$notice", "messageAt" to "1000",
            ))
            notice
        }
        val read = mapOf("notificationType" to "notification_read", "userId" to user, "binding" to binding)
        showPushNotification(context, read + mapOf("channelId" to channel, "messageId" to message, "readThrough" to "2000"))
        assertEquals(ids.map { notificationTag(user, it) }.toSet(), manager.activeNotifications.map { it.tag }.toSet())
        showPushNotification(context, read + ("notificationIds" to ids.joinToString(",")))
        assertTrue(manager.activeNotifications.isEmpty())
    }

    @Test fun discardsLegacyPushImageCacheOnBindingReuse() {
        val store = PushBinding(context)
        val binding = store.bind("https://zoo.example", user)
        val dir = context.cacheDir.resolve("push-images/$binding").apply { mkdirs() }
        val image = dir.resolve("image").apply { writeText("cached") }
        assertEquals(binding, store.bind("https://zoo.example", user))
        assertFalse(image.exists())
        assertTrue(store.clear(binding))
        assertFalse(dir.exists())
    }

    @Test fun coldStartReceivesAndRepeatedDeliveryReplacesTheSameNotification() {
        val binding = PushBinding(context).bind("https://zoo.example", user)
        // No Activity, Session, coroutine scope or in-memory notification controller is present.
        repeat(2) { showPushNotification(context, data(binding)) }
        val notifications = manager.activeNotifications
        assertEquals(1, notifications.size)
        assertEquals(notificationTag(user, id), notifications.single().tag)
        assertEquals("新しいメッセージ", notifications.single().notification.extras.getString(Notification.EXTRA_TEXT))
        assertEquals(Notification.VISIBILITY_PRIVATE, notifications.single().notification.visibility)
        val dm = notifications.single().notification
        assertEquals("投稿者", dm.extras.getCharSequence(Notification.EXTRA_TITLE).toString())
        assertNull(dm.extras.getCharSequence(Notification.EXTRA_CONVERSATION_TITLE))
        assertEquals(Notification.MessagingStyle::class.java.name, dm.extras.getString(Notification.EXTRA_TEMPLATE))
        assertEquals(works.zli.zoo.R.drawable.ic_notification, dm.smallIcon.resId)
        assertEquals(context.getColor(works.zli.zoo.shared.R.color.zoo_brand_yellow), dm.color)
        val open = shadowOf(dm.contentIntent).savedIntent
        assertEquals(AndroidPushRegistration.OPEN_ACTION, open.action)
        assertEquals("/channels/$channel?message=$message", open.getStringExtra("path"))
        assertEquals(binding, open.getStringExtra("binding"))
    }

    @Config(sdk = [26, 33])
    @Test fun coldSummaryReplacesTheEncryptedPlaceholderAfterDecryption() {
        val binding = PushBinding(context).bind("https://zoo.example", user)
        val first = data(binding) + mapOf("actor" to "Alice", "e2ee" to "encrypted", "body" to "placeholder")
        showPushNotification(context, first)
        showPushNotification(context, first + mapOf("tag" to "zoo-${UUID.randomUUID()}", "body" to "other"))
        assertNull(AndroidNotifications.active)
        showPushNotification(context, first, decryptedBody = "private text")
        assertEquals(setOf("Alice: private text", "Alice: other"), summaryLines())
    }

    @Config(sdk = [26, 33])
    @Test fun coldSummaryReplacesTheReactionForOnlyTheUpdatedPost() {
        val binding = PushBinding(context).bind("https://zoo.example", user)
        val first = data(binding) + mapOf("notificationType" to "reaction", "actor" to "Alice",
            "channelName" to "general", "body" to "post", "reaction" to "👏")
        showPushNotification(context, first)
        showPushNotification(context, first + mapOf("tag" to "zoo-${UUID.randomUUID()}", "body" to "other"))
        assertNull(AndroidNotifications.active)
        showPushNotification(context, first + ("reaction" to "🎉"))
        assertEquals(setOf("🎉  Alice: post", "👏  Alice: other"), summaryLines())
    }

    private fun summaryLines() = manager.activeNotifications.single {
        it.notification.flags and Notification.FLAG_GROUP_SUMMARY != 0
    }.notification.extras.getCharSequenceArray(Notification.EXTRA_TEXT_LINES)!!.map { it.toString() }.toSet()

    @Test fun channelPostsIdentifyTheSenderConversationAndReasonForDelivery() {
        val binding = PushBinding(context).bind("https://zoo.example", user)
        context.getSharedPreferences("preferences", Context.MODE_PRIVATE).edit().putString("locale", "ja").commit()
        for ((kind, icon) in mapOf(
            "channel_message" to R.drawable.ic_notification,
            "keyword" to R.drawable.ic_notification,
            "mention" to R.drawable.ic_notification_mention,
            "reply" to R.drawable.ic_notification_reply,
        )) {
            manager.cancelAll()
            showPushNotification(context, data(binding) + mapOf(
                "notificationType" to kind, "actor" to "Alice", "channelName" to "開発", "body" to "10時に集合",
                "channelId" to channel, "senderId" to "stable",
            ), sentTime = 1700000000000L)
            val notice = manager.activeNotifications.single().notification
            assertEquals(icon, notice.smallIcon.resId)
            assertNull(notice.extras.getCharSequence(Notification.EXTRA_SUB_TEXT))
            assertEquals(Notification.CATEGORY_MESSAGE, notice.category)
            assertEquals(1700000000000L, notice.`when`)
            val style = Notification.Builder.recoverBuilder(context, notice).style as Notification.MessagingStyle
            assertTrue(style.isGroupConversation)
            assertEquals("#開発", style.conversationTitle.toString())
            assertEquals("Alice", style.messages.single().senderPerson?.name.toString())
            assertEquals("stable", style.messages.single().senderPerson?.key)
            assertEquals("10時に集合", style.messages.single().text.toString())
            assertEquals("/channels/$channel?message=$message", shadowOf(notice.contentIntent).savedIntent.getStringExtra("path"))
        }
    }

    @Suppress("DEPRECATION")
    @org.robolectric.annotation.GraphicsMode(org.robolectric.annotation.GraphicsMode.Mode.NATIVE)
    @Test fun reactionShowsEmojiAndActorAboveTheOriginalPostEvenWithAnOlderServer() {
        val binding = PushBinding(context).bind("https://zoo.example", user)
        for (emoji in listOf("👏", ":party:", "")) {
            manager.cancelAll()
            showPushNotification(context, data(binding) + mapOf(
                "notificationType" to "reaction", "actor" to "Alice", "channelName" to "開発",
                "body" to "展示の予定", "reaction" to emoji,
            ))
            val notice = manager.activeNotifications.single().notification
            assertEquals(R.drawable.ic_notification, notice.smallIcon.resId)
            assertNull(notice.extras.getCharSequence(Notification.EXTRA_SUB_TEXT))
            assertNull(notice.actions.single().remoteInputs)
            assertEquals(Notification.CATEGORY_SOCIAL, notice.category)
            val template = if (emoji == "👏") Notification.DecoratedCustomViewStyle::class else Notification.BigTextStyle::class
            assertEquals(template.java.name, notice.extras.getString(Notification.EXTRA_TEMPLATE))
            assertNull(notice.getLargeIcon())
            for (expanded in listOf(false, true)) {
                assertEquals(emoji == "👏", notice.displayedImage(expanded) != null)
                assertNull(notice.publicVersion.displayedImage(expanded))
                if (emoji == "👏") {
                    val content = assertNotNull(if (expanded) notice.bigContentView else notice.contentView)
                    val view = content.apply(context, android.widget.FrameLayout(context))
                    assertEquals("Alice · #開発", view.findViewById<android.widget.TextView>(R.id.reaction_title).text.toString())
                    val text = view.findViewById<android.widget.TextView>(R.id.reaction_body)
                    assertEquals("展示の予定", text.text.toString())
                    assertEquals(if (expanded) 5 else 1, text.maxLines)
                    assertEquals(emoji, view.findViewById<android.widget.ImageView>(R.id.reaction_image).contentDescription)
                }
            }
            if (emoji != "👏") assertEquals("展示の予定", notice.extras.getCharSequence(Notification.EXTRA_BIG_TEXT).toString())
            assertEquals(if (emoji == ":party:") ":party:  Alice · #開発" else "Alice · #開発", notice.extras.getCharSequence(Notification.EXTRA_TITLE).toString())
            assertEquals("展示の予定", notice.extras.getCharSequence(Notification.EXTRA_TEXT).toString())
        }
    }

    @org.robolectric.annotation.GraphicsMode(org.robolectric.annotation.GraphicsMode.Mode.NATIVE)
    @Test fun cachedCustomReactionReplacesTheShortcodeOnlyWhileTheNotificationIsActive() = runTest {
        val base = "https://zoo.example"
        val binding = PushBinding(context).bind(base, user)
        val url = "$base/party.png"
        AccountCache(accountCacheDirectory(context, base, user)).write("emoji-catalog:v1:$base:$user",
            """{"emojis":[{"name":"party","url":"$url"}]}""")
        val directory = AndroidImageCache.imageBodyDirectory(accountImageDirectory(context, base, user))
        val disk = AttachmentImageDiskCache(directory, 1024 * 1024)
        val key = "public:$url"
        val token = assertNotNull(disk.beginLoad(key))
        val image = java.io.ByteArrayOutputStream()
        Bitmap.createBitmap(192, 512, Bitmap.Config.ARGB_8888).apply {
            eraseColor(Color.GREEN)
            compress(Bitmap.CompressFormat.PNG, 100, image)
        }
        disk.write(key, token, AttachmentImageDiskCache.Entry(null, null, null, image.toByteArray()))
        disk.endLoad(key, token)
        disk.close()
        val payload = data(binding) + mapOf("notificationType" to "reaction", "actor" to "Alice", "reaction" to ":party:")
        var update: (suspend () -> Unit)? = null
        showPushNotification(context, payload) { update = it }
        val load = assertNotNull(update)
        load()
        val notice = manager.activeNotifications.single().notification
        val bitmap = assertNotNull(notice.displayedImage())
        assertTrue(bitmap.sameAs(notice.displayedImage(expanded = true)))
        assertTrue(notice.flags and Notification.FLAG_ONLY_ALERT_ONCE != 0)
        assertEquals(128 to 128, bitmap.width to bitmap.height)
        assertEquals(Color.TRANSPARENT, bitmap.getPixel(39, 64))
        assertEquals(Color.GREEN, bitmap.getPixel(40, 0))
        assertEquals(Color.GREEN, bitmap.getPixel(87, 127))
        assertEquals(Color.TRANSPARENT, bitmap.getPixel(88, 64))
        assertEquals("Alice", notice.extras.getCharSequence(Notification.EXTRA_TITLE).toString())
        val item = manager.activeNotifications.single()
        manager.notify(item.tag, item.id, notice.withPushError(context, context.appText("notifications.readError")))
        load()
        val failed = manager.activeNotifications.single().notification
        assertNull(failed.displayedImage())
        assertNull(failed.displayedImage(expanded = true))
        manager.cancelAll()
        load()
        assertTrue(manager.activeNotifications.isEmpty())
        showPushNotification(context, payload + ("e2ee" to "encrypted")) { fail("Encrypted reactions must skip the cache") }
        val hidden = manager.activeNotifications.single().notification
        assertNull(hidden.displayedImage())
        assertNull(hidden.displayedImage(expanded = true))
        assertTrue(hidden.extras.getString(REACTION_LABEL).isNullOrEmpty())
    }

    @Test fun coldReadAndReplyRotateCredentialsWithoutOpeningASession() = runBlocking {
        val binding = PushBinding(context).bind("https://zoo.example", user)
        val store = savedPushLogin(context, user)
        for (reply in listOf(false, true)) {
            if (reply) PushBinding(context).syncConversations(binding, mapOf(channel to ConversationKind.Direct))
            val root = UUID.randomUUID().toString()
            val requests = mutableListOf<String>()
            val noticeId = UUID.randomUUID().toString()
            showPushNotification(context, data(binding) + mapOf("tag" to "zoo-$noticeId",
                "channelId" to channel, "canReply" to "true"))
            val notice = manager.activeNotifications.single().notification
            val action = notice.actions.single { (it.remoteInputs != null) == reply }
            val intent = Intent(shadowOf(action.actionIntent).savedIntent)
            if (reply) RemoteInput.addResultsToIntent(action.remoteInputs, intent,
                Bundle().apply { putCharSequence("reply", "hello") })
            assertNull(AndroidNotifications.active)
            receivePushAction(context, intent, store) {
                MockEngine { request ->
                    val path = request.url.encodedPath
                    requests += "${request.method.value} $path"
                    if (path.startsWith("/api/")) assertEquals("Bearer access", request.headers["Authorization"])
                    when (path) {
                        "/.well-known/openid-configuration" -> respond("""{"issuer":"https://id.example","token_endpoint":"https://id.example/token"}""")
                        "/token" -> {
                            if (!reply) kotlinx.coroutines.delay(3_200)
                            assertFalse(store.hasSession)
                            respond("""{"access_token":"access","refresh_token":"rotated","expires_in":3600}""")
                        }
                        "/api/users/me" -> {
                            if (reply) manager.cancelAll()
                            respond("""{"id":"$user"}""")
                        }
                        "/api/channels/$channel" -> respond("""{"id":"$channel","encrypted":false}""")
                        "/api/messages/forwards/resolve" -> {
                            val child = request.body.toByteArray().decodeToString().contains(message)
                            val key = if (child) message else root
                            val item = zoo.obj("status" to "ok", "id" to key, "channel_id" to channel,
                                "parent_id" to root.takeIf { child })
                            respond("""{"data":{"items":{"$key":$item}}}""")
                        }
                        "/api/messages" -> {
                            val body = request.body.toByteArray().decodeToString()
                            assertTrue(body.contains("hello") && body.contains(root))
                            respond("{}")
                        }
                        "/api/notifications/$noticeId/read" -> respond("{}")
                        else -> fail(path)
                    }
                }
            }
            assertEquals(listOf("GET /.well-known/openid-configuration", "POST /token", "GET /api/users/me") +
                (if (reply) listOf("GET /api/channels/$channel", "POST /api/messages/forwards/resolve",
                    "POST /api/messages/forwards/resolve", "POST /api/messages") else emptyList()) +
                "PATCH /api/notifications/$noticeId/read", requests)
            assertEquals("rotated", store.load()?.refreshToken)
            assertTrue(manager.activeNotifications.isEmpty())
        }
    }

    @Test fun earlierBubbleActionsKeepTheirOwnTargetWhenANewerPostArrivesFirst() = runBlocking {
        val push = PushBinding(context)
        val binding = push.bind("https://zoo.example", user)
        push.syncConversations(binding, mapOf(channel to ConversationKind.Direct))
        val store = savedPushLogin(context, user)
        for (reply in listOf(false, true)) {
            manager.cancelAll()
            val newer = UUID.randomUUID().toString()
            showPushNotification(context, data(binding) + mapOf("channelId" to channel,
                "isRoot" to "true", "canReply" to "true", "messageAt" to "1000"))
            val action = manager.activeNotifications.single().notification.actions.single { (it.remoteInputs != null) == reply }
            val intent = Intent(shadowOf(action.actionIntent).savedIntent)
            if (reply) RemoteInput.addResultsToIntent(action.remoteInputs, intent,
                Bundle().apply { putCharSequence("reply", "hello") })
            showPushNotification(context, data(binding) + mapOf("tag" to "zoo-$newer",
                "url" to "/channels/$channel?message=${UUID.randomUUID()}", "messageAt" to "2000"))
            val paths = mutableListOf<String>()
            receivePushAction(context, intent, store) {
                MockEngine { request ->
                    val path = request.url.encodedPath
                    if (path.startsWith("/api/") && path != "/api/users/me") paths += path
                    when (path) {
                        "/.well-known/openid-configuration" -> respond("""{"issuer":"https://id.example","token_endpoint":"https://id.example/token"}""")
                        "/token" -> respond("""{"access_token":"access","refresh_token":"rotated","expires_in":3600}""")
                        "/api/users/me" -> respond("""{"id":"$user"}""")
                        "/api/channels/$channel" -> respond("""{"id":"$channel","encrypted":false}""")
                        "/api/messages" -> {
                            assertContains(request.body.toByteArray().decodeToString(), """"parent_id":"$message"""")
                            respond("{}")
                        }
                        "/api/notifications/$id/read" -> respond("{}")
                        else -> fail(path)
                    }
                }
            }
            assertEquals((if (reply) listOf("/api/channels/$channel", "/api/messages") else emptyList()) +
                "/api/notifications/$id/read", paths)
            assertEquals(listOf(newer), manager.activeNotifications.single().notification.conversationMessages().map { it.noticeId })
        }
    }

    @Test fun coldBubbleReadOnlyClearsThePostsVisibleWhenTapped() = runBlocking<Unit> {
        val push = PushBinding(context)
        val binding = push.bind("https://zoo.example", user)
        push.syncConversations(binding, mapOf(channel to ConversationKind.Direct))
        fun deliver(id: String, time: Long) {
            showPushNotification(context, data(binding) + mapOf("tag" to "zoo-$id",
                "channelId" to channel, "canReply" to "true", "messageAt" to time.toString()))
        }
        val second = UUID.randomUUID().toString()
        val later = UUID.randomUUID().toString()
        deliver(id, 1000)
        deliver(second, 2000)
        val notice = manager.activeNotifications.single().notification
        assertNotNull(notice.bubbleMetadata)
        assertNotNull(notice.actions.single { it.remoteInputs != null })
        val read = shadowOf(notice.actions.single { it.remoteInputs == null }.actionIntent).savedIntent
        receivePushAction(context, read, savedPushLogin(context, user)) {
            MockEngine { request ->
                when (val path = request.url.encodedPath) {
                    "/.well-known/openid-configuration" -> respond("""{"issuer":"https://id.example","token_endpoint":"https://id.example/token"}""")
                    "/token" -> respond("""{"access_token":"access","refresh_token":"rotated","expires_in":3600}""")
                    "/api/users/me" -> respond("""{"id":"$user"}""")
                    "/api/notifications/read" -> {
                        assertEquals("""{"ids":["$id","$second"]}""", request.body.toByteArray().decodeToString())
                        deliver(later, 3000)
                        respond("{}")
                    }
                    else -> fail(path)
                }
            }
        }
        val remaining = manager.activeNotifications.single().notification
        assertEquals(listOf(later), remaining.conversationMessages().map { it.noticeId })
        assertNotNull(remaining.actions.single { it.remoteInputs != null })
    }

    @Test fun encryptionAfterDeliveryStopsTheReplyBeforePosting() = runBlocking {
        val binding = PushBinding(context).bind("https://zoo.example", user)
        val store = savedPushLogin(context, user)
        for (encrypted in listOf(true, false)) {
            val channel = UUID.randomUUID().toString()
            val observed = zoo.obj("id" to channel, "encrypted" to encrypted,
                "channel_name" to if (encrypted) "general" else "edm:private")
            for (response in listOf(observed, zoo.obj("id" to channel, "encrypted" to false))) {
                showPushNotification(context, data(binding) + mapOf(
                    "url" to "/channels/$channel?message=$message", "tag" to "zoo-${UUID.randomUUID()}",
                    "channelId" to channel, "canReply" to "true"))
                if (response != observed) {
                    assertNull(manager.activeNotifications.single().notification.actions.single().remoteInputs)
                    manager.cancelAll()
                    continue
                }
                val action = manager.activeNotifications.single().notification.actions.single { it.remoteInputs != null }
                val intent = Intent(shadowOf(action.actionIntent).savedIntent)
                RemoteInput.addResultsToIntent(action.remoteInputs, intent, Bundle().apply { putCharSequence("reply", "private") })
                receivePushAction(context, intent, store) {
                    MockEngine { request ->
                        when (val path = request.url.encodedPath) {
                            "/.well-known/openid-configuration" -> respond("""{"issuer":"https://id.example","token_endpoint":"https://id.example/token"}""")
                            "/token" -> respond("""{"access_token":"access","refresh_token":"rotated","expires_in":3600}""")
                            "/api/users/me" -> respond("""{"id":"$user"}""")
                            "/api/channels/$channel" -> respond(response.toString())
                            else -> fail(path)
                        }
                    }
                }
                val notices = manager.activeNotifications
                val draft = notices.single { it.tag.startsWith("zoo:$user:unsent:") }.notification
                assertEquals("private", draft.extras.getCharSequence(Notification.EXTRA_TEXT))
                assertEquals(Notification.VISIBILITY_PRIVATE, draft.visibility)
                assertNull(draft.publicVersion.extras.getCharSequence(Notification.EXTRA_TEXT))
                val notice = notices.single { !it.tag.startsWith("zoo:$user:unsent:") }.notification
                assertEquals(context.appText("e2ee.sendUnavailable"), notice.extras.getCharSequence(Notification.EXTRA_TEXT))
                assertNull(notice.actions.single().remoteInputs)
                manager.cancelAll()
            }
        }
    }

    @Suppress("DEPRECATION")
    @org.robolectric.annotation.GraphicsMode(org.robolectric.annotation.GraphicsMode.Mode.NATIVE)
    @Test fun failedReactionReadReplacesBothCustomViewsWithoutAnActiveSession() = runBlocking {
        val binding = PushBinding(context).bind("https://zoo.example", user)
        showPushNotification(context, data(binding) + mapOf(
            "notificationType" to "reaction", "actor" to "Alice", "channelName" to "開発",
            "body" to "展示の予定", "reaction" to "👏",
        ))
        val original = manager.activeNotifications.single().notification
        assertNotNull(original.contentView)
        assertNotNull(original.bigContentView)
        val read = shadowOf(original.actions.single().actionIntent).savedIntent
        receivePushAction(context, read, savedPushLogin(context, user)) {
            MockEngine { respond("{}", HttpStatusCode.ServiceUnavailable) }
        }
        val failed = manager.activeNotifications.single().notification
        val error = context.appText("notifications.readError")
        assertEquals(error, failed.extras.getCharSequence(Notification.EXTRA_TEXT))
        assertEquals(error, failed.extras.getCharSequence(Notification.EXTRA_BIG_TEXT))
        assertNull(failed.contentView)
        assertNull(failed.bigContentView)
        assertEquals(original.actions.single().actionIntent, failed.actions.single().actionIntent)
        assertTrue(failed.flags and Notification.FLAG_ONLY_ALERT_ONCE != 0)
    }

    @Test fun removedNotificationShowsTheUnsentDraftPrivatelyOnFailure() = runBlocking {
        val binding = PushBinding(context).bind("https://zoo.example", user)
        showPushNotification(context, data(binding) + mapOf("channelId" to channel, "canReply" to "true"))
        val action = manager.activeNotifications.single().notification.actions.single { it.remoteInputs != null }
        val intent = Intent(shadowOf(action.actionIntent).savedIntent)
        RemoteInput.addResultsToIntent(action.remoteInputs, intent, Bundle().apply { putCharSequence("reply", "draft") })
        receivePushAction(context, intent, savedPushLogin(context, user)) {
            MockEngine {
                manager.cancelAll()
                respond("{}", HttpStatusCode.ServiceUnavailable)
            }
        }
        val failure = manager.activeNotifications.single().notification
        assertEquals("draft", failure.extras.getCharSequence(Notification.EXTRA_TEXT))
        assertNull(failure.publicVersion.extras.getCharSequence(Notification.EXTRA_TEXT))
    }

    @Test fun failedRefreshKeepsPrivateDraftAndOpensLoginWithoutTheExpiredBinding() = runBlocking {
        val binding = PushBinding(context).bind("https://zoo.example", user)
        showPushNotification(context, data(binding) + mapOf("channelId" to channel, "canReply" to "true"))
        val action = manager.activeNotifications.single().notification.actions.single { it.remoteInputs != null }
        val intent = Intent(shadowOf(action.actionIntent).savedIntent)
        RemoteInput.addResultsToIntent(action.remoteInputs, intent, Bundle().apply { putCharSequence("reply", "draft") })
        receivePushAction(context, intent, savedPushLogin(context, user)) {
            MockEngine { request ->
                if (request.url.encodedPath == "/token") respond("{}", HttpStatusCode.ServiceUnavailable)
                else respond("""{"issuer":"https://id.example","token_endpoint":"https://id.example/token"}""")
            }
        }
        assertFalse(PushBinding(context).matches(binding, user))
        val failure = manager.activeNotifications.single().notification
        assertEquals(context.appText("android.login.sessionExpired"), failure.extras.getCharSequence(Notification.EXTRA_TITLE))
        assertEquals("draft", failure.extras.getCharSequence(Notification.EXTRA_TEXT))
        assertEquals(Notification.VISIBILITY_PRIVATE, failure.visibility)
        assertNull(failure.publicVersion.extras.getCharSequence(Notification.EXTRA_TEXT))
        assertEquals(0, failure.flags and Notification.FLAG_AUTO_CANCEL)
        assertNull(shadowOf(failure.contentIntent).savedIntent.getStringExtra("binding"))
    }

    @Test fun expiredColdAuthenticationRemovesBindingAndNotifications() = runBlocking {
        val binding = PushBinding(context).bind("https://zoo.example", user)
        showPushNotification(context, data(binding))
        val notice = manager.activeNotifications.single().notification
        val intent = shadowOf(notice.actions.single().actionIntent).savedIntent
        val store = savedPushLogin(context, user)
        receivePushAction(context, intent, store) {
            MockEngine { request ->
                if (request.url.encodedPath == "/token") respond("{}", HttpStatusCode.Unauthorized)
                else respond("""{"issuer":"https://id.example","token_endpoint":"https://id.example/token"}""")
            }
        }
        assertFalse(store.hasSession)
        assertFalse(PushBinding(context).matches(binding, user))
        assertTrue(manager.activeNotifications.isEmpty())
    }

    @Test fun encryptedPushRevokesOlderReplyAndPersistsTheObservation() = runBlocking {
        val base = "https://zoo.example"
        val binding = PushBinding(context).bind(base, user)
        showPushNotification(context, data(binding) + mapOf("channelId" to channel, "canReply" to "true"))
        assertEquals(2, manager.activeNotifications.single().notification.actions.size)
        showPushNotification(context, data(binding) + mapOf("tag" to "zoo-${UUID.randomUUID()}", "e2ee" to "encrypted"))
        assertTrue(AndroidChannelCache(context, ShareAccount(base, user)).recordedEncryption(channel))
        val older = manager.activeNotifications.single { it.tag == notificationTag(user, id) }
        assertNull(older.notification.actions.single().remoteInputs)
        val read = shadowOf(older.notification.actions.single().actionIntent).savedIntent
        receivePushAction(context, read, savedPushLogin(context, user)) {
            MockEngine { request ->
                when (val path = request.url.encodedPath) {
                    "/.well-known/openid-configuration" -> respond("""{"issuer":"https://id.example","token_endpoint":"https://id.example/token"}""")
                    "/token" -> respond("""{"access_token":"access","refresh_token":"rotated","expires_in":3600}""")
                    "/api/users/me" -> respond("""{"id":"$user"}""")
                    "/api/notifications/$id/read" -> respond("{}")
                    else -> fail(path)
                }
            }
        }
        assertTrue(manager.activeNotifications.none { it.tag == older.tag })
    }

    @Test fun sameIdDecryptionDoesNotRestoreTheRevokedReply() {
        val binding = PushBinding(context).bind("https://zoo.example", user)
        showPushNotification(context, data(binding) + mapOf("channelId" to channel, "canReply" to "true"))
        showPushNotification(context, data(binding) + ("e2ee" to "encrypted"), decryptedBody = "private")
        val updated = manager.activeNotifications.single().notification
        assertEquals("private", updated.extras.getString(PUSH_DECRYPTED_BODY))
        assertNull(updated.actions.single().remoteInputs)
    }

    @Test fun encryptedFallbackHasNoRemoteMediaOrPublicPreview() {
        val binding = PushBinding(context).bind("https://zoo.example", user)
        val posted = assertNotNull(showPushNotification(context, data(binding) + mapOf(
            "notificationType" to "mention", "actor" to "Alice", "channelName" to "秘密",
            "channelId" to channel, "canReply" to "true", "e2ee" to "unavailable", "avatarUrl" to "https://zoo.example/a.png", "imageId" to message,
        )))
        assertNull(posted.avatarUrl)
        assertNull(posted.imageUrl)
        val notice = manager.activeNotifications.single().notification
        assertNull(notice.actions.single().remoteInputs)
        assertEquals(R.drawable.ic_notification_mention, notice.smallIcon.resId)
        assertNull(notice.extras.getCharSequence(Notification.EXTRA_SUB_TEXT))
        assertEquals(Notification.MessagingStyle::class.java.name, notice.extras.getString(Notification.EXTRA_TEMPLATE))
        assertEquals("新しいメッセージ", notice.extras.getCharSequence(Notification.EXTRA_TEXT).toString())
        showPushNotification(context, data(binding), decryptedBody = "秘密の本文")
        val public = assertNotNull(manager.activeNotifications.single().notification.publicVersion)
        assertEquals("Zoo", public.extras.getCharSequence(Notification.EXTRA_TITLE).toString())
        assertNull(public.extras.getCharSequence(Notification.EXTRA_TEXT))
        assertFalse(public.extras.containsKey(Notification.EXTRA_MESSAGES))
        assertFalse(public.extras.containsKey(PUSH_DECRYPTED_BODY))
        assertNull(public.getLargeIcon())
    }

    @Test fun channelReactionKeepsTheTitleWhenTheActorNameContainsADmPrefix() {
        val binding = PushBinding(context).bind("https://zoo.example", user)
        val actor = "Alice · #dm:friend"
        val title = "$actor · #general"
        val channelData = data(binding) + mapOf("notificationType" to "reaction", "channelName" to "general")
        // actor がなく title に投稿者名だけが届く場合も、channelName を優先する。
        for (sender in listOf(mapOf("actor" to actor, "title" to title), mapOf("title" to actor))) {
            manager.cancelAll()
            showPushNotification(context, channelData + sender)
            assertEquals(title, manager.activeNotifications.single().notification.extras.getCharSequence(Notification.EXTRA_TITLE).toString())
        }
    }

    /** 古い辞書に `notifications.channel_message` が無くても、キー名を出さず既存の文言へ落とす。 */
    @Test fun channelMessageBodyFallsBackWhenTheDictionaryKeyIsMissing() {
        val row = obj(
            "notification_type" to "channel_message",
            "display_data" to obj("actor" to obj("display_name" to "投稿者"), "message" to obj()),
        )
        // translateDictionary と同じく、未定義のキーはキー名を返す。
        assertEquals("投稿者 さんがメッセージを投稿しました", notificationBody(row) { key, actor ->
            when (key) {
                "notifications.channelMessage" -> "{{actor}} さんがメッセージを投稿しました".replace("{{actor}}", actor)
                else -> key
            }
        })
        // 新しいキーが辞書にあれば、そちらを優先する。
        assertEquals("新しいキー", notificationBody(row) { key, _ ->
            if (key == "notifications.channel_message") "新しいキー" else key
        })
        // 既存のキーも無いときは、キー名ではなく一般的な本文を出す。
        assertEquals("新しいメッセージ", notificationBody(row) { key, _ -> key })
    }

    /** 暗号化チャンネル（#510）：端末で復号した本文を出し、同期した通知が先に出ていても、そこに反映して印を残す。 */
    @Test fun decryptedBodiesReplaceTheGenericTextAndAreKeptForResync() {
        val binding = PushBinding(context).bind("https://zoo.example", user)
        showPushNotification(context, data(binding), decryptedBody = "復号した本文")
        val shown = manager.activeNotifications.single().notification
        assertEquals("復号した本文", shown.extras.getString(Notification.EXTRA_TEXT))
        assertEquals("復号した本文", preservedDecryptedBody(manager, notificationTag(user, id)))

        // 同期した通知（印なし）が先に出ている場合も、操作を残したまま本文を置き換える。
        manager.cancelAll()
        fun synced() = Notification.Builder(context, "zoo.messages").setSmallIcon(works.zli.zoo.R.drawable.ic_notification)
            .setContentText("投稿者さんからの DM").addAction(Notification.Action.Builder(null, "既読にする", null).build()).build()
        manager.notify(notificationTag(user, id), 0, synced())
        showPushNotification(context, data(binding), decryptedBody = "あとで復号した本文")
        val updated = manager.activeNotifications.single().notification
        assertEquals("あとで復号した本文", updated.extras.getString(Notification.EXTRA_TEXT))
        assertEquals(1, updated.actions.size)
        // 会話形式（MessagingStyle）のまま本文だけを置き換える。
        assertEquals(Notification.MessagingStyle::class.java.name, updated.extras.getString(Notification.EXTRA_TEMPLATE))
        assertEquals("あとで復号した本文", preservedDecryptedBody(manager, notificationTag(user, id)))

        // 復号できなければ、先に出ている通知はそのまま。
        manager.cancelAll()
        manager.notify(notificationTag(user, id), 0, synced())
        showPushNotification(context, data(binding))
        assertEquals("投稿者さんからの DM", manager.activeNotifications.single().notification.extras.getString(Notification.EXTRA_TEXT))
    }

    @Test fun accountSwitchAndLogoutRejectDelayedDeliveries() {
        val store = PushBinding(context)
        val old = store.bind("https://zoo.example", user)
        val other = store.bind("https://other.example", user)
        showPushNotification(context, data(old))
        assertTrue(manager.activeNotifications.isEmpty())
        store.clear(old) // Disposing an old session must not clear the new one.
        assertTrue(store.matches(other, user))
        store.clear(other)
        showPushNotification(context, data(other))
        assertTrue(manager.activeNotifications.isEmpty())
    }

    @Test fun deniedPermissionWrongRecipientAndUnsupportedDestinationsDoNotNotify() {
        val binding = PushBinding(context).bind("https://zoo.example", user)
        showPushNotification(context, data(binding) + ("userId" to "someone-else"))
        showPushNotification(context, data(binding) + ("url" to "https://evil.example/"))
        showPushNotification(context, data(binding) + ("notificationType" to "call_invite"))
        shadowOf(RuntimeEnvironment.getApplication()).denyPermissions(Manifest.permission.POST_NOTIFICATIONS)
        showPushNotification(context, data(binding))
        assertTrue(manager.activeNotifications.isEmpty())
    }

    @Test fun dmCallPushRingsOnColdStartAndAnEndPreventsReorderedDelivery() {
        val store = PushBinding(context)
        val binding = store.bind("https://zoo.example", user, telecomAvailable = true)
        val payload = data(binding) + mapOf(
            "notificationType" to "call_invite", "inviteId" to id, "title" to "山田 葵",
            "expiresAt" to (System.currentTimeMillis() / 1000L + 25).toString(),
        )
        repeat(2) { showPushNotification(context, payload) }
        val notification = manager.activeNotifications.single().notification
        assertEquals(Notification.CATEGORY_CALL, notification.category)
        assertTrue(notification.flags and Notification.FLAG_ONGOING_EVENT != 0)
        val channel = manager.getNotificationChannel(notification.channelId)
        assertEquals(NotificationManager.IMPORTANCE_HIGH, channel.importance)
        assertTrue(channel.shouldVibrate())
        val fullScreen = assertNotNull(notification.fullScreenIntent)
        val incomingScreen = shadowOf(fullScreen).savedIntent
        assertEquals(IncomingCallActivity::class.java.name, incomingScreen.component?.className)
        assertEquals("山田 葵", incomingScreen.getStringExtra("callerName"))
        val intent = notification.actions.map { shadowOf(it.actionIntent).savedIntent }
            .single { it.action == DM_PUSH_ANSWER_ACTION }
        val open = shadowOf(notification.contentIntent).savedIntent
        assertEquals(DM_PUSH_OPEN_ACTION, open.action)
        assertEquals(id, DmCallPushAnswer.fromIntent(open)?.id)
        assertEquals(DM_PUSH_ANSWER_ACTION, intent.action)
        assertEquals(id, DmCallPushAnswer.fromIntent(intent)?.id)
        assertEquals(binding, DmCallPushAnswer.fromIntent(intent)?.binding)

        showPushNotification(context, payload + ("notificationType" to "call_invite_end"))
        showPushNotification(context, payload)
        assertTrue(manager.activeNotifications.isEmpty())
        showPushNotification(context, payload + mapOf("inviteId" to UUID.randomUUID().toString(), "expiresAt" to "1"))
        assertTrue(manager.activeNotifications.isEmpty())
    }

    @Test fun existingCallOptInSurvivesAnUpdateBeforeTheFirstLaunch() {
        val store = PushBinding(context)
        val binding = store.bind("https://zoo.example", user)
        val prefs = context.getSharedPreferences("push-binding", Context.MODE_PRIVATE)
        assertTrue(prefs.edit().remove("telecomAvailable").putBoolean("dmCalls", true).commit())
        val payload = data(binding) + mapOf(
            "notificationType" to "call_invite", "inviteId" to id,
            "expiresAt" to (System.currentTimeMillis() / 1000L + 25).toString(),
        )

        showPushNotification(context, payload)
        assertEquals(1, manager.activeNotifications.size)
        assertEquals(binding, store.bind("https://zoo.example", user, telecomAvailable = false))
        assertFalse(prefs.contains("dmCalls"))
        showPushNotification(context, payload)
        assertTrue(manager.activeNotifications.isEmpty())
    }

    @Test fun deviceWithoutTelecomStillReceivesOrdinaryNotifications() {
        val store = PushBinding(context)
        val binding = store.bind("https://zoo.example", user, telecomAvailable = true)
        val payload = data(binding)
        val invite = payload + mapOf(
            "notificationType" to "call_invite", "inviteId" to id,
            "expiresAt" to (System.currentTimeMillis() / 1000L + 25).toString(),
        )
        showPushNotification(context, invite)
        assertEquals(1, manager.activeNotifications.size)
        assertEquals(binding, store.bind("https://zoo.example", user, telecomAvailable = false))
        assertTrue(manager.activeNotifications.isEmpty())
        showPushNotification(context, invite)
        assertTrue(manager.activeNotifications.isEmpty())
        showPushNotification(context, payload)
        assertEquals(1, manager.activeNotifications.size)
    }

    @Test fun changingBindingsClearsRingingNotificationAndRejectsStalePush() {
        val store = PushBinding(context)
        val binding = store.bind("https://zoo.example", user, telecomAvailable = true)
        val payload = data(binding) + mapOf(
            "notificationType" to "call_invite", "inviteId" to id,
            "expiresAt" to (System.currentTimeMillis() / 1000L + 25).toString(),
        )
        showPushNotification(context, payload + ("binding" to UUID.randomUUID().toString()))
        assertTrue(manager.activeNotifications.isEmpty())
        showPushNotification(context, payload)
        assertEquals(1, manager.activeNotifications.size)
        store.bind("https://zoo.example", "other-user")
        assertTrue(manager.activeNotifications.isEmpty())
        showPushNotification(context, payload)
        assertTrue(manager.activeNotifications.isEmpty())
    }

    @Test fun phoneLabelsUseTheCurrentBindingsSavedLocale() {
        val store = PushBinding(context)
        val binding = store.bind("https://zoo.example", user)

        store.setPhoneLocale("stale-binding", "ja")
        assertNull(store.phoneLocale())
        store.setPhoneLocale(binding, "ja")
        store.setPhoneLocale("stale-binding", "en")
        assertEquals("ja", PushBinding(context).phoneLocale())
    }

    /**
     * 着信の言語は、接続時に保存した言語ではなく、着信の時点のアプリの言語（未選択なら端末の言語）で決める。端末の言語（英語）と
     * 保存した言語（日本語）を変えておき、アプリの設定を外したら端末の言語になることを確かめる。
     */
    @Config(qualifiers = "en-rUS")
    @Test fun phoneLabelsFollowTheCurrentLanguageNotTheBindingsSavedOne() {
        val store = PushBinding(context)
        val binding = store.bind("https://zoo.example", user)
        store.setPhoneLocale(binding, "ja")
        val prefs = context.getSharedPreferences("preferences", android.content.Context.MODE_PRIVATE)
        prefs.edit().putString("locale", "en").commit()
        assertEquals("en", phoneDictionaryLocale(context))
        prefs.edit().remove("locale").commit()
        assertEquals("ja", store.phoneLocale())
        assertEquals("en", phoneDictionaryLocale(context))
    }

    /** ロック画面の着信（IncomingCallActivity）に渡す翻訳。表示言語が英語なら、チャンネルの招待文も英語になる。 */
    @Test fun incomingCallTranslationUsesTheSavedLocaleWithArguments() {
        val store = PushBinding(context)
        store.setPhoneLocale(store.bind("https://zoo.example", user), "en")
        // 着信の言語はアプリの表示言語で決まるので、端末の既定の言語に頼らずアプリの設定を英語にする。
        context.getSharedPreferences("preferences", Context.MODE_PRIVATE).edit().putString("locale", "en").commit()
        val translate = phoneTranslation(context)
        assertEquals("Alice is inviting you to a call", translate("call.incomingChannel", arrayOf("name" to "Alice")))
        assertEquals(phoneLabel(context, "sip.answer", "応答"), translate("sip.answer", emptyArray()))
        assertEquals("Answer", translate("sip.answer", emptyArray()))
        // 辞書にないキーはキーのまま返し、androidLabel の既定の文言に任せる。
        assertEquals("missing.key", translate("missing.key", emptyArray()))
    }

    @Test fun initialsPreserveWholeEmoji() {
        assertEquals("A😀", incomingCallerInitials("A😀B"))
        assertEquals("👩‍💻B", incomingCallerInitials("👩‍💻Bob"))
    }

    @Test fun lockScreenFinishesIfRingEndedBeforeItWasCreated() {
        val action = PendingIntent.getBroadcast(context, 0, Intent("zoo.test.action"), PendingIntent.FLAG_IMMUTABLE)
        val screen = Intent(context, IncomingCallActivity::class.java)
            .putExtra("answer", action).putExtra("dismiss", action)
        val activity = Robolectric.buildActivity(IncomingCallActivity::class.java, screen).create().get()
        assertTrue(activity.isFinishing)
    }

    @Test fun publicImageUpgradesExistingPushToBigPicture() = runTest {
        val binding = PushBinding(context).bind("https://zoo.example", user)
        val attachment = UUID.randomUUID().toString()
        val posted = assertNotNull(showPushNotification(context, data(binding) + mapOf(
            "notificationType" to "mention", "actor" to "投稿者", "channelName" to "開発",
            "avatarUrl" to "https://zoo.example/avatar.png", "imageId" to attachment,
        )))
        assertEquals("https://zoo.example/api/home/images/$attachment", posted.imageUrl)
        assertEquals("android.app.Notification\$MessagingStyle",
            manager.activeNotifications.single().notification.extras.getString(Notification.EXTRA_TEMPLATE))
        val requested = mutableSetOf<String>()
        enrichPushNotification(context, posted) { url, _ ->
            requested += url
            Bitmap.createBitmap(16, 16, Bitmap.Config.ARGB_8888)
        }
        val displayed = manager.activeNotifications.single().notification
        assertEquals("android.app.Notification\$BigPictureStyle", displayed.extras.getString(Notification.EXTRA_TEMPLATE))
        assertNotNull(displayed.getLargeIcon())
        assertEquals(setOf(posted.avatarUrl, posted.imageUrl), requested)
        assertEquals(Notification.VISIBILITY_PRIVATE, displayed.visibility)
    }

    /** 画像を待つあいだに復号した本文が反映されたら、画像の取得のあとでサーバーの本文に戻さない（#510）。 */
    @Test fun lateMediaDoesNotRevertADecryptedBody() = runTest {
        val binding = PushBinding(context).bind("https://zoo.example", user)
        val posted = assertNotNull(showPushNotification(context, data(binding) + ("avatarUrl" to "https://zoo.example/avatar.png")))
        // 同じ通知に、あとから届いた Push の復号した本文が反映された。
        showPushNotification(context, data(binding), decryptedBody = "復号した本文")
        enrichPushNotification(context, posted) { _, _ -> android.graphics.Bitmap.createBitmap(1, 1, android.graphics.Bitmap.Config.ARGB_8888) }
        assertEquals("復号した本文", manager.activeNotifications.single().notification.extras.getString(Notification.EXTRA_TEXT))
        assertEquals("復号した本文", preservedDecryptedBody(manager, notificationTag(user, id)))
    }

    @Test fun dismissedPushIsNotRestoredByLateMedia() = runTest {
        val binding = PushBinding(context).bind("https://zoo.example", user)
        val posted = assertNotNull(showPushNotification(context, data(binding) +
            ("avatarUrl" to "https://zoo.example/avatar.png")))
        enrichPushNotification(context, posted) { _, _ ->
            manager.cancel(posted.tag, 0)
            Bitmap.createBitmap(16, 16, Bitmap.Config.ARGB_8888)
        }
        assertTrue(manager.activeNotifications.isEmpty())
    }

    @Test fun blocksExternalAvatarAndDoesNotRequestAttachmentsForDm() {
        val binding = PushBinding(context).bind("https://zoo.example", user)
        val posted = assertNotNull(showPushNotification(context, data(binding) + mapOf(
            "avatarUrl" to "https://elsewhere.example/avatar.png", "imageId" to UUID.randomUUID().toString(),
        )))
        assertNull(posted.avatarUrl)
        assertNull(posted.imageUrl)
    }

    @Test fun notificationTapUsesOnlyAnInternalMessageDestination() {
        assertEquals("/channels/$channel?message=$message", pushDestination("/channels/$channel?message=$message"))
        for (invalid in listOf(null, "//evil.example/", "/channels/$channel?message=$message&url=evil", "/settings")) {
            assertNull(pushDestination(invalid))
        }
    }
}

internal fun savedPushLogin(context: Context, user: String, base: String = "https://zoo.example"): AndroidLoginStore {
    val key = KeyGenerator.getInstance("AES").apply { init(256) }.generateKey()
    val store = AndroidLoginStore(context.getSharedPreferences("action-login", 0), { key }, { key }, {})
    val connection = LoginConnection(base, "https://id.example", "client", "$base/api")
    store.save(SavedLogin(connection, "old", user), store.beginSession())
    return store
}
