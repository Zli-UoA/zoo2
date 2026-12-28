package zoo.android

import android.app.Notification
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.RemoteInput
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Bundle
import io.ktor.client.HttpClient
import io.ktor.client.request.*
import io.ktor.client.statement.bodyAsText
import io.ktor.http.*
import java.util.UUID
import kotlinx.coroutines.*
import kotlinx.serialization.json.*
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import zoo.*

internal const val PUSH_ROOT = "zoo.push.root"
internal const val REPLY_TARGET = "zoo.push.replyTarget"
internal const val PUSH_REPLIED = "zoo.push.replied"
// The synchronized renderer takes over actions, but never the push image loader's render token.
internal const val PUSH_ACTION_RENDER = "zoo.push.actionRender"
private const val UNSENT_MESSAGE = "zoo.push.unsentMessage"
private const val ACTION_ERROR = "zoo.push.actionError"

internal fun Notification.Builder.pushActions(
    context: Context, binding: String, id: String, render: String,
    group: String, channel: String, message: String, reply: Boolean,
): Notification.Builder {
    fun pending(action: String): PendingIntent {
        val intent = Intent(context, NotificationActionReceiver::class.java).setAction(action)
            .setData(Uri.parse("zoo-push-action://$binding/$id/$render/$action"))
        if (action == "dismiss") intent.putExtra("group", group)
        val flags = if (action == "reply") PendingIntent.FLAG_MUTABLE else PendingIntent.FLAG_IMMUTABLE
        return PendingIntent.getBroadcast(context, 0, intent, PendingIntent.FLAG_UPDATE_CURRENT or flags)
    }
    setDeleteIntent(pending("dismiss"))
    addAction(Notification.Action.Builder(null, context.appText("notifications.read"), pending("read")).build())
    if (reply) {
        addExtras(Bundle().apply {
            putString(READ_CHANNEL, channel)
            putString(REPLY_TARGET, message)
        })
        val label = context.appText("home.reply")
        addAction(Notification.Action.Builder(null, label, pending("reply"))
            .addRemoteInput(RemoteInput.Builder("reply").setLabel(label).build()).build())
    }
    return this
}

internal fun Notification.hasPushError() = extras.containsKey(ACTION_ERROR)

internal fun Notification.withPushError(context: Context, error: String): Notification =
    Notification.Builder.recoverBuilder(context, this).setContentText(error).apply {
        if (this@withPushError.extras.containsKey(CONVERSATION_NOTICE)) {
            setSubText(error)
        } else {
            // recoverBuilder は以前のリアクションの本文を両方の表示に残す。
            setCustomContentView(null)
            setCustomBigContentView(null)
            setStyle(Notification.BigTextStyle().bigText(error))
        }
    }.setOnlyAlertOnce(true).build().apply { extras.putBoolean(ACTION_ERROR, true) }

// Both the receiver and the synchronized renderer own action state on Main.
private val pushActions by lazy {
    NotificationActionStore(CoroutineScope(Dispatchers.Main.immediate), retainPosted = false)
}

internal fun pushReplyPending(binding: String, id: String) =
    pushActions.state.value.pending[NoticeId(binding, id)]?.reply == true

internal class PushActionSession(val session: Session, val http: HttpClient, val auth: DeviceAuth)

internal fun loginAfterExpiry(context: Context): PendingIntent = PendingIntent.getActivity(context, 0,
    Intent(context, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP),
    PendingIntent.FLAG_IMMUTABLE)

// Resolve targets from the active notification, never from mutable RemoteInput extras.
internal suspend fun receivePushAction(
    context: Context, intent: Intent, store: AndroidLoginStore,
    actionLock: Mutex = Mutex(),
    existing: suspend () -> PushActionSession? = { null },
    engine: () -> io.ktor.client.engine.HttpClientEngine = { SessionHttpEngine() },
) {
    val uri = intent.data?.takeIf { it.scheme == "zoo-push-action" } ?: return
    val binding = uri.host ?: return
    val (id, render, action) = uri.pathSegments.takeIf { it.size == 3 } ?: return
    if (!isCanonicalUuid(id) || action != intent.action) return
    val push = PushBinding(context)
    val account = push.identity()
    val user = account.user ?: return
    val base = account.server ?: return
    if (!push.matches(binding, user)) return
    val manager = context.getSystemService(NotificationManager::class.java)
    val tag = manager.messageTag(user, id, includeHistory = true)
    fun current(): Notification? = manager.activeNotifications.firstOrNull { it.id == 0 && it.tag == tag }
        ?.notification?.takeIf { push.identity() == account && (it.extras.getString(PUSH_RENDER) == render ||
            it.extras.getString(PUSH_ACTION_RENDER) == render) }
    if (action == "dismiss") {
        synchronized(PushBinding.lock) {
            val group = intent.getStringExtra("group") ?: return
            if (push.identity() == account) refreshPushSummary(context, user, "zoo:$user:$group", setOf(id))
        }
        return
    }
    val notice = manager.activeNotifications.firstOrNull { it.id == 0 && it.tag == tag }?.notification ?: return
    val messages = notice.conversationMessages()
    val index = messages.indexOfFirst { it.noticeId == id }
    val source = if (notice.extras.getString(CONVERSATION_NOTICE, id) == id) notice.extras
        else messages.getOrNull(index)?.extras ?: return
    if (source.getString(PUSH_RENDER) != render && source.getString(PUSH_ACTION_RENDER) != render) return
    val channel = source.getString(READ_CHANNEL).orEmpty()
    val target = source.getString(REPLY_TARGET)
    val input = notificationInput(action, if (action == "reply")
        RemoteInput.getResultsFromIntent(intent)?.getCharSequence("reply")?.toString() else null) ?: return
    val reply = (input as? NotificationInput.Reply)?.text
    if (reply != null && (source.getBoolean(PUSH_REPLIED) || target == null ||
        !isCanonicalUuid(target) || !isCanonicalUuid(channel))) return
    // A queued action belongs to the stack ending at the tapped post, not later arrivals.
    val readIds = if (reply == null) messages.take(index + 1).map { it.noticeId }
        .filter(::isCanonicalUuid).ifEmpty { listOf(id) } else listOf(id)
    // A newer arrival can take over the tag while authentication is in flight.
    fun stillVisible(): Boolean {
        val latest = manager.messageExtras(user, id)
        if (reply == null) return current() != null || latest?.getString(PUSH_ACTION_RENDER) == render
        // A reply already accepted by System UI survives dismissal. A replacement with a different
        // destination or a revoked reply action must not authorize a send under the old render token.
        if (latest == null) return true
        if (latest.getBoolean(PUSH_REPLIED)) return false
        if (latest.getString(READ_CHANNEL) != channel) return false
        if (latest.getString(PUSH_RENDER) == render) return latest.getString(REPLY_TARGET) == target
        return latest.getString(PUSH_ACTION_RENDER) == render
    }
    val pending = NoticeRequest(NoticeId(binding, id), reply != null, readIds.map { NoticeId(binding, it) })
    var sent = false
    var errorKey = if (reply == null) "notifications.readError" else "common.writeError"
    suspend fun perform(http: HttpClient, auth: DeviceAuth, session: Session?) {
        suspend fun request(path: String, verb: HttpMethod, body: Row? = null): String {
            val credentials = auth.headers()
            if (path == "/api/messages") {
                errorKey = "e2ee.sendUnavailable"
                if (session != null) session.requirePlaintextChannel(channel)
                withContext(Dispatchers.IO) {
                    check(!AndroidChannelCache(context, ShareAccount(base, user)).recordedEncryption(channel))
                }
                if (session != null) {
                    check(session.scope.isActive && !session.isEncryptedChannel(channel))
                    check(channel !in session.repo.channelsWithoutAccess.value)
                }
                errorKey = "common.writeError"
            }
            currentCoroutineContext().ensureActive()
            check(push.identity() == account && (sent || stillVisible()))
            val result = http.request(endpoint(base, path)) {
                method = verb
                headers { credentials.forEach { (k, v) -> append(k, v) } }
                if (body != null) {
                    contentType(ContentType.Application.Json)
                    setBody(body.toString())
                }
            }
            check(result.status.isSuccess())
            return result.bodyAsText()
        }
        if (reply != null) {
            // A channel can be archived or encrypted after FCM delivery.
            val channelJson = request("/api/channels/$channel", HttpMethod.Get)
            val row = withContext(Dispatchers.Default) { json.parseToJsonElement(channelJson).jsonObject }
            errorKey = "e2ee.sendUnavailable"
            check(row.text("id") == channel)
            if (row.indicatesEncryption()) {
                withContext(NonCancellable) {
                    if (session != null) session.rememberEncryptedChannel(channel)
                    else withContext(Dispatchers.IO) {
                        AndroidChannelCache(context, ShareAccount(base, user)).rememberEncryption(channel)
                    }
                }
                error("Encrypted channel")
            }
            check(row["encrypted"] == JsonPrimitive(false))
            errorKey = "common.writeError"
            check(!row.present("archive_at"))
            val parent = if (source.getBoolean(PUSH_ROOT)) target else {
                val notification = obj("channel_id" to channel, "message_id" to target)
                val cached = session?.repo?.cachedMessages(channel).orEmpty()
                notificationReplyParent(notification, cached) ?: run {
                    suspend fun resolve(id: String): Row {
                        require(isCanonicalUuid(id))
                        val raw = request("/api/messages/forwards/resolve", HttpMethod.Post,
                            obj("ids" to JsonArray(listOf(JsonPrimitive(id)))))
                        val item = withContext(Dispatchers.Default) {
                            json.parseToJsonElement(raw).jsonObject.nested("data").nested("items").nested(id)
                        }
                        check(item.text("status") == "ok" && item.text("id") == id &&
                            item.text("channel_id") == channel && "parent_id" in item)
                        return item
                    }
                    val child = resolve(checkNotNull(target))
                    val root = child.text("parent_id").takeIf { it.isNotEmpty() }?.let { resolve(it) }
                    checkNotNull(notificationReplyParent(notification, listOfNotNull(child, root)))
                }
            }
            // Retrying the same input after an ambiguous response must not create a second post.
            val messageId = pushReplyId(render, reply)
            request("/api/messages", HttpMethod.Post, obj("id" to messageId, "channel_id" to channel,
                "parent_id" to parent, "content" to reply))
            sent = true
            pushActions.posted(pending.target, pending)
            errorKey = "notifications.readError"
            manager.cancelUnsentReply(user, messageId)
        }
        if (readIds.size > 1) {
            request("/api/notifications/read", HttpMethod.Post, obj("ids" to JsonArray(readIds.map(::JsonPrimitive))))
        } else request("/api/notifications/$id/read", HttpMethod.Patch, obj())
    }
    fun showUnsentReply(key: String, expired: Boolean = false) {
        if (reply == null || sent) return
        // After expiry the original push intent points at a retired registration.
        val open = if (expired) loginAfterExpiry(context) else notice.contentIntent
        val failure = zooNotification(context, notice.channelId)
            .setContentTitle(context.appText(key)).setContentText(reply)
            .setStyle(Notification.BigTextStyle().bigText(reply))
            .setVisibility(Notification.VISIBILITY_PRIVATE).setPublicVersion(notice.publicVersion)
            .addExtras(Bundle().apply { putString(UNSENT_MESSAGE, pushReplyId(render, reply)) })
            .setContentIntent(open).setAutoCancel(!expired).build()
        try { manager.notify("zoo:$user:unsent:$render", 0, failure) } catch (_: SecurityException) { }
    }

    var requiresLogin = false
    var accepted = false
    var success: Boolean? = false
    pushActions.receive(pending) {
        accepted = true
        success = try {
            withTimeoutOrNull(8_000) {
                actionLock.withLock {
                    check(push.identity() == account && stillVisible())
                    val running = existing()
                    check(push.identity() == account && stillVisible())
                    if (running != null) {
                        check(running.session.config.userId == user && running.session.config.apiBaseUrl == base)
                        return@withLock perform(running.http, running.auth, running.session)
                    }
                    // Login storage belongs on IO. Return to the receiver's dispatcher for OS and Store events.
                    val receiver = currentCoroutineContext().minusKey(Job)
                    withContext(Dispatchers.IO) {
                        check(push.identity() == account)
                        withPushLogin(store, base, user, engine, expired = {
                            synchronized(PushBinding.lock) {
                                if (push.identity() == account) push.forgetAll(expired = true)
                            }
                        }) { http, auth -> withContext(receiver) { perform(http, auth, null) } }
                    }
                }
                true
            }
        } catch (failure: LoginFailure) {
            requiresLogin = failure.requiresLogin
            false
        } catch (cancel: CancellationException) {
            currentCoroutineContext().ensureActive()
            false
        } catch (_: Exception) { false }
    }
    if (!accepted) return
    synchronized(PushBinding.lock) {
        if (push.expiredWhileWaiting(binding) || (requiresLogin && push.identity() == account)) {
            showUnsentReply("android.login.sessionExpired", expired = true)
            return
        }
        if (push.identity() != account) return
        if (success == true) {
            // Remove just the accepted IDs, even if a newer post now owns the bubble.
            cancelReadNotifications(context, user, binding, mapOf("notificationIds" to readIds.joinToString(",")))
            return
        }
        val active = current()
        // Keep the input before removing RemoteInput or handing the error to the live session.
        val replyUnavailable = errorKey == "e2ee.sendUnavailable"
        if (success == null || active == null || replyUnavailable) showUnsentReply(errorKey)
        if (active == null) return
        if (active.extras.getString(PUSH_ACTION_RENDER) == render &&
            AndroidNotifications.active?.pushFailed(account, id, sent, errorKey) == true) return
        val updated = active.withPushError(context, context.appText(errorKey))
        if (sent) updated.extras.putBoolean(PUSH_REPLIED, true)
        if (sent || replyUnavailable) {
            updated.extras.remove(REPLY_TARGET)
            updated.actions = updated.actions.filter { it.remoteInputs.isNullOrEmpty() }.toTypedArray()
        }
        try { manager.notify(tag, 0, updated) } catch (_: SecurityException) { }
    }
}

private suspend fun withPushLogin(
    store: AndroidLoginStore, base: String, user: String,
    engine: () -> io.ktor.client.engine.HttpClientEngine,
    expired: () -> Unit,
    perform: suspend (HttpClient, DeviceAuth) -> Unit,
) {
    val saved = checkNotNull(store.load())
    val connection = saved.connection
    check(saved.userId == user && connection.base == base)
    connection.validate()
    val owner = store.beginSession(saved)
    val transport = engine()
    val http = HttpClient(transport) {
        followRedirects = false
        sessionTimeouts()
    }
    val auth = DeviceAuth(http, persistRefresh = { token ->
        if (token == null) {
            store.clear(owner)
            expired()
        } else store.save(SavedLogin(connection, token, user), owner)
    }, consumeRefresh = { store.consume(owner) })
    try {
        auth.restore(connection.issuer, connection.client, connection.resource, saved.refreshToken)
        val me = fetchZooLoginUser(http, base, auth.headers(), auth::forget)
        if (me.text("id") != user) {
            auth.forget()
            error("Account changed")
        }
        perform(http, auth)
    } finally {
        auth.close()
        http.close()
        transport.close()
    }
}

// The POST confirms delivery even if the subsequent read receipt fails.
// A different reply from the same notification must not discard the saved draft.
internal fun NotificationManager.cancelUnsentReply(user: String, messageId: String) {
    val draft = activeNotifications.firstOrNull {
        it.id == 0 && it.tag?.startsWith("zoo:$user:unsent:") == true &&
            it.notification.extras.getString(UNSENT_MESSAGE) == messageId
    } ?: return
    cancel(draft.tag, draft.id)
}

// The render token survives replacement by the synchronized renderer. Never persist reply text.
internal fun pushReplyId(render: String, text: String): String =
    UUID.nameUUIDFromBytes("$render:$text".toByteArray()).toString()
