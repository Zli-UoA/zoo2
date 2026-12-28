package zoo.android

import android.Manifest
import android.app.Notification
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.graphics.Bitmap
import android.os.Bundle
import android.os.Build
import com.google.android.gms.tasks.Task
import com.google.firebase.FirebaseApp
import com.google.firebase.messaging.FirebaseMessaging
import io.ktor.client.HttpClient
import io.ktor.client.engine.okhttp.OkHttp
import io.ktor.client.plugins.HttpTimeout
import io.ktor.http.URLProtocol
import java.util.UUID
import kotlin.coroutines.resume
import kotlin.coroutines.resumeWithException
import kotlinx.coroutines.*
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.flow.collectLatest
import androidx.compose.runtime.snapshotFlow
import zoo.*

internal fun notificationTag(user: String, id: String) = "zoo:$user:$id"

// System UI keys bubbles by notification tag. Actions and receipts still identify individual posts.
const val CONVERSATION_NOTICE = "zoo.conversation.notice"

internal fun PushBinding.deliveryTag(user: String, id: String, binding: String?, channel: String, kind: String?): String {
    if (Build.VERSION.SDK_INT >= 30 && binding != null && kind != "reaction" && conversation(ConversationTarget(binding, channel)) != null)
        return notificationTag(user, ConversationTarget(binding, channel).id)
    return notificationTag(user, id)
}

internal fun NotificationManager.messageTag(user: String, id: String, includeHistory: Boolean = false): String =
    activeNotifications.firstOrNull {
        it.id == 0 && it.tag?.startsWith("zoo:$user:conversation:") == true &&
            (it.notification.extras.getString(CONVERSATION_NOTICE) == id ||
                includeHistory && it.notification.conversationMessages().any { message -> message.noticeId == id })
    }?.tag ?: notificationTag(user, id)

/** No account credentials or message bodies are persisted. A new login gets a new delivery binding. */
class PushBinding(private val context: Context) : DirectShareAccess {
    private val prefs = context.getSharedPreferences("push-binding", Context.MODE_PRIVATE)
    private val cleanup = context.getSharedPreferences("push-subscription-cleanup", Context.MODE_PRIVATE)

    private fun cleanupEntry(base: String, user: String, endpoint: String) =
        obj("base" to base, "user" to user, "endpoint" to endpoint).toString()

    fun deferRemoval(base: String, user: String, endpoint: String, atomic: Boolean = false) = synchronized(lock) {
        val entry = cleanupEntry(base, user, endpoint)
        val entries = cleanup.getStringSet("pending", emptySet()).orEmpty()
        val edit = cleanup.edit().putStringSet("pending", entries + entry)
        if (atomic) edit.putStringSet("atomic", cleanup.getStringSet("atomic", emptySet()).orEmpty() + entry)
        check(edit.commit())
    }

    fun hasPendingAtomicRegistration(base: String, user: String, endpoints: Set<String>): Boolean = synchronized(lock) {
        val entries = cleanup.getStringSet("atomic", emptySet()).orEmpty()
        endpoints.any { cleanupEntry(base, user, it) in entries }
    }

    fun pendingRemovals(base: String, user: String): List<String> = synchronized(lock) {
        cleanup.getStringSet("pending", emptySet()).orEmpty().map { json.parseToJsonElement(it) as Row }
            .filter { it.text("base") == base && it.text("user") == user }.map { it.text("endpoint") }
    }

    fun removed(base: String, user: String, endpoint: String) = synchronized(lock) {
        val entry = cleanupEntry(base, user, endpoint)
        val entries = cleanup.getStringSet("pending", emptySet()).orEmpty()
        val atomic = cleanup.getStringSet("atomic", emptySet()).orEmpty()
        check(cleanup.edit().putStringSet("pending", entries - entry).putStringSet("atomic", atomic - entry).commit())
    }

    fun conversation(target: ConversationTarget): ConversationKind? = synchronized(lock) {
        if (prefs.getString("binding", null) != target.binding) return@synchronized null
        ConversationKind.entries.firstOrNull { target.channel in channels(it) }
    }

    private fun channels(kind: ConversationKind) = prefs.getStringSet("conversations.$kind", emptySet()).orEmpty()

    override fun canShare(target: ConversationTarget): Boolean = synchronized(lock) {
        conversation(target) != null && target.channel in prefs.getStringSet("writable", emptySet()).orEmpty()
    }

    fun syncConversations(
        binding: String, joined: Map<String, ConversationKind>, writable: Set<String> = joined.keys,
    ): Set<String> = synchronized(lock) {
        if (prefs.getString("binding", null) != binding) return@synchronized emptySet()
        retryPinnedCleanup(context)
        val edit = prefs.edit()
        val previous = prefs.getStringSet("writable", emptySet()).orEmpty()
        val changed = mutableSetOf<String>()
        val removed = mutableListOf<ConversationTarget>()
        for (kind in ConversationKind.entries) {
            val before = channels(kind)
            val after = joined.filterValues { it == kind }.keys
            if (before == after) continue
            removed += (before - after).map { ConversationTarget(binding, it) }
            changed += after - before
            edit.putStringSet("conversations.$kind", after)
        }
        removeConversations(context, removed)
        changed += removed.map { it.channel }
        if (changed.isNotEmpty() || previous != writable) {
            edit.putStringSet("writable", writable).apply()
            val policyChanges = ((previous - writable) + (writable - previous)).intersect(joined.keys) - changed
            updateShareCategories(context, binding, policyChanges, writable)
            changed += policyChanges
        }
        changed
    }

    private fun retireCurrent() {
        prefs.getString("binding", null)?.let { syncConversations(it, emptyMap()) }
        prefs.getString("binding", null)?.let { pushImageDirectory(context, it).deleteRecursively() }
        val base = prefs.getString("base", null) ?: return
        val user = prefs.getString("user", null) ?: return
        prefs.getString("endpoint", null)?.let { deferRemoval(base, user, it) }
    }

    /** 以前の接続の完了が新しいログインの配信先を消さないよう、照合と登録を同じロックで行う。 */
    suspend fun bindLogin(expected: PushIdentity, base: String, user: String, telecomAvailable: Boolean): PushIdentity =
        withContext(Dispatchers.IO) {
            synchronized(lock) {
                if (identity() != expected) throw CancellationException("Login binding changed")
                PushIdentity(base, user, bind(base, user, telecomAvailable))
            }
        }

    fun bind(base: String, user: String, telecomAvailable: Boolean = false): String = synchronized(lock) {
        context.cacheDir.resolve("push-images").deleteRecursively()
        if (prefs.getString("base", null) == base && prefs.getString("user", null) == user) {
            prefs.getString("binding", null)?.let {
                check(prefs.edit().putBoolean("telecomAvailable", telecomAvailable).remove("dmCalls").commit())
                if (!telecomAvailable) {
                    val manager = context.getSystemService(NotificationManager::class.java)
                    manager.activeNotifications.filter { it.tag?.startsWith("zoo:$user:call:") == true }
                        .forEach { zoo.android.phone.dismissIncomingCall(context, it.tag) }
                }
                return@synchronized it
            }
        }
        retireCurrent()
        prefs.getString("user", null)?.let { clearNotifications(context, it) }
        UUID.randomUUID().toString().also {
            check(prefs.edit().clear().putString("base", base).putString("user", user)
                .putString("binding", it).putBoolean("telecomAvailable", telecomAvailable).commit())
        }
    }

    override fun identity() = synchronized(lock) {
        PushIdentity(prefs.getString("base", null), prefs.getString("user", null), prefs.getString("binding", null))
    }

    fun matches(binding: String?, user: String?): Boolean = synchronized(lock) {
        !binding.isNullOrEmpty() && !user.isNullOrEmpty() &&
            prefs.getString("binding", null) == binding && prefs.getString("user", null) == user
    }

    // The binding preferences are cleared on sign-out or a server/account change.
    fun advanceReadThrough(channel: String, through: Long) = synchronized(lock) {
        val key = "readThrough:$channel"
        if (through > prefs.getLong(key, 0L)) prefs.edit().putLong(key, through).apply()
    }

    fun alreadyRead(base: String, user: String, channel: String, at: Long): Boolean = synchronized(lock) {
        prefs.getString("base", null) == base && prefs.getString("user", null) == user &&
            at <= prefs.getLong("readThrough:$channel", Long.MIN_VALUE)
    }

    fun telecomAvailable(): Boolean {
        // A push may arrive after an app update, before Telecom has been registered again.
        return prefs.getBoolean("telecomAvailable", prefs.getBoolean("dmCalls", false))
    }

    fun phoneLocale(): String? = prefs.getString("locale", null)

    fun setPhoneLocale(binding: String, locale: String) = synchronized(lock) {
        if (prefs.getString("binding", null) == binding && phoneLocale() != locale) {
            prefs.edit().putString("locale", locale).apply()
        }
    }

    fun dmInviteEnded(id: String): Boolean = synchronized(lock) {
        val now = System.currentTimeMillis() / 1000L
        prefs.getStringSet("endedDmInvites", emptySet()).orEmpty().any {
            it.substringBefore(':') == id && (it.substringAfter(':').toLongOrNull() ?: 0L) > now
        }
    }

    fun rememberEndedDmInvite(user: String, id: String) = synchronized(lock) {
        if (prefs.getString("user", null) != user) return@synchronized
        val now = System.currentTimeMillis() / 1000L
        val recent = prefs.getStringSet("endedDmInvites", emptySet()).orEmpty()
            .filter { it.substringBefore(':') != id && (it.substringAfter(':').toLongOrNull() ?: 0L) > now }
            .sortedByDescending { it.substringAfter(':').toLongOrNull() }
            .take(63).toSet()
        prefs.edit().putStringSet("endedDmInvites", recent + "$id:${now + 60}").apply()
    }

    fun base(binding: String): String? = synchronized(lock) {
        if (prefs.getString("binding", null) == binding) prefs.getString("base", null) else null
    }

    fun endpoint(binding: String): String? = synchronized(lock) {
        if (prefs.getString("binding", null) == binding) prefs.getString("endpoint", null) else null
    }

    fun registered(binding: String, endpoint: String): Boolean = synchronized(lock) {
        if (prefs.getString("binding", null) != binding) return@synchronized false
        check(prefs.edit().putString("endpoint", endpoint).commit())
        removed(prefs.getString("base", null)!!, prefs.getString("user", null)!!, endpoint)
        true
    }

    fun clear(binding: String, expired: Boolean = false): Boolean = synchronized(lock) {
        if (prefs.getString("binding", null) != binding) return@synchronized false
        if (expired) expiredBinding = binding
        retireCurrent()
        check(prefs.edit().clear().commit())
        true
    }
    fun openIntent(user: String, id: String, path: String): Intent? = synchronized(lock) {
        val binding = prefs.getString("binding", null)
        if (!matches(binding, user) || pushDestination(path) == null) return@synchronized null
        AndroidEntry.Main.intent(context).setAction(AndroidPushRegistration.OPEN_ACTION)
            .setData(Uri.parse("zoo-push://$binding/$id"))
            .putExtra("binding", binding).putExtra("path", path).putExtra("tag", notificationTag(user, id))
            .addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP)
    }

    fun forgetAll(expired: Boolean = false) = synchronized(lock) {
        if (expired) expiredBinding = identity().binding
        retireCurrent()
        prefs.getString("user", null)?.let { clearNotifications(context, it, expired) }
        check(prefs.edit().clear().commit())
    }

    // Only actions already accepted in this process need to distinguish expiry from logout.
    fun expiredWhileWaiting(binding: String) = synchronized(lock) {
        expiredBinding == binding && identity().binding == null
    }

    companion object {
        val lock = Any()
        private var expiredBinding: String? = null
    }
}

/** Persist uncertain POSTs before sending. Cleanup is retried with the same user's next session. */
internal class PushSubscriptionRegistration(
    private val store: PushBinding,
    private val base: String,
    private val user: String,
    private val binding: String,
    private val request: suspend (method: String, endpoint: String) -> Unit,
) {
    private var registeredEndpoint: Pair<String, Boolean>? = null

    suspend fun refresh(token: String, supportsDmCalls: Boolean, atomicRegistration: Boolean = false) {
        val ordinary = "fcm:$token:$binding"
        val calls = "$ordinary:dm-calls"
        val variants = setOf(ordinary, calls)
        val desired = if (supportsDmCalls) calls else ordinary
        val endpoint = if (atomicRegistration) desired else {
            val pending = store.pendingRemovals(base, user).filter { it in variants }
            val confirmed = store.endpoint(binding)?.takeIf { it in variants }
            val candidates = (pending + listOfNotNull(confirmed)).toSet()
            // An unacknowledged switch may have left either variant live. A single candidate can
            // still be registered idempotently even when the server no longer supports PUT.
            if (candidates.size > 1 && store.hasPendingAtomicRegistration(base, user, candidates)) return
            // A legacy POST attempt comes after removal of the previous endpoint.
            pending.firstOrNull() ?: confirmed ?: desired
        }
        val registration = endpoint to atomicRegistration
        if (registration == registeredEndpoint) {
            cleanupExcept(variants)
            return
        }
        registeredEndpoint = null
        register(endpoint, atomicRegistration, variants)
        registeredEndpoint = registration
    }

    suspend fun cleanup() = cleanupExcept(emptySet())

    private suspend fun cleanupExcept(retained: Set<String>) {
        for (endpoint in store.pendingRemovals(base, user)) {
            if (endpoint in retained) continue
            request("DELETE", endpoint)
            store.removed(base, user, endpoint)
        }
    }

    suspend fun register(endpoint: String) = register(endpoint, false, emptySet())

    private suspend fun register(endpoint: String, atomic: Boolean, variants: Set<String>) {
        store.endpoint(binding)?.takeIf { it != endpoint && it !in variants }
            ?.let { store.deferRemoval(base, user, it) }
        cleanupExcept(variants + endpoint)
        store.deferRemoval(base, user, endpoint, atomic)
        var settled = false
        try {
            currentCoroutineContext().ensureActive()
            // Finish a committed registration even if the Activity is disposed or logout cancels its worker.
            withContext(NonCancellable) {
                withTimeout(10_000) {
                    request(if (atomic) "PUT" else "POST", endpoint)
                    if (!store.registered(binding, endpoint)) {
                        request("DELETE", endpoint)
                        store.removed(base, user, endpoint)
                    } else if (atomic) {
                        variants.filter { it != endpoint }.forEach { store.removed(base, user, it) }
                    }
                    settled = true
                }
            }
        } catch (failure: Throwable) {
            // A lost response may follow a successful server commit. Never discard that endpoint.
            if (!settled) store.deferRemoval(base, user, endpoint, atomic)
            throw failure
        }
    }
}

internal suspend fun <T> Task<T>.awaitPushTask(): T = suspendCancellableCoroutine { continuation ->
    addOnSuccessListener { if (continuation.isActive) continuation.resume(it) }
    addOnFailureListener { if (continuation.isActive) continuation.resumeWithException(it) }
    addOnCanceledListener { continuation.cancel() }
}

/** Reconcile on login, permission change, token refresh, connectivity recovery and resume.
 * One conflated worker uses the existing authenticated API; there is no additional polling.
 */
class AndroidPushRegistration(
    private val context: Context,
    private val app: Session,
    private val logoutApi: RequestApi,
    delivery: PushIdentity,
    private val telecomAvailable: Boolean = false,
) {
    private val store = PushBinding(context)
    private val binding = checkNotNull(delivery.binding)

    init {
        check(delivery.server == app.config.apiBaseUrl && delivery.user == app.config.userId && delivery == store.identity())
    }
    private val updates = Channel<Unit>(Channel.CONFLATED)
    private var closed = false
    private val registration = PushSubscriptionRegistration(store, app.config.apiBaseUrl, app.config.userId, binding) { method, endpoint ->
        app.api.request("/api/push/subscriptions", method,
            if (method == "DELETE") obj("endpoint" to endpoint) else obj("transport" to "fcm", "endpoint" to endpoint))
        Unit
    }
    private val observer = app.scope.launch {
        snapshotFlow { Triple(app.env.online, app.env.visible, app.env.locale) }.collectLatest { (online, _, locale) ->
            store.setPhoneLocale(binding, locale)
            if (online) refresh()
        }
    }
    private data class Project(val id: String, val dmCalls: Boolean, val atomic: Boolean)

    private suspend fun checkProject(current: () -> Boolean): Project? {
        var result: Project? = null
        DisplayRead {
            val response = app.readDisplay("/api/push/config")
            app.prepareDisplay {
                val row = response as Row
                Project(row.text("fcmProjectId"), row.flag("fcmDmCalls"), row.flag("fcmAtomicRegistration"))
            }
        }.collect(current) { project, _ -> result = project }
        return result
    }

    private val worker = app.scope.launch {
        snapshotFlow { app.networkRevision to app.env.online }.collectLatest { (connection, online) ->
            if (!online) return@collectLatest
            fun current() = !closed && app.scope.isActive && app.env.online && app.networkRevision == connection &&
                store.matches(binding, app.config.userId)
            // 登録の構成は今回の接続でだけ使う。以前の通信を待たず、回線が替わったら確認し直す。
            var verified: Project? = null
            updates.trySend(Unit)
            for (ignored in updates) {
                if (!current()) continue
                try {
                    val project = verified ?: checkProject(::current) ?: continue
                    if (project.id.isBlank() || !current()) continue
                    // 原子的な置換に未対応のサーバーは、復帰やトークン更新のときにも再確認する。
                    if (project.atomic) verified = project
                    if (!notificationsAllowed(context)) continue
                    val firebase = FirebaseApp.initializeApp(context) ?: continue
                    if (project.id != firebase.options.projectId) continue
                    val messaging = FirebaseMessaging.getInstance()
                    messaging.isAutoInitEnabled = true
                    val token = messaging.token.awaitPushTask()
                    if (current() && notificationsAllowed(context)) {
                        registration.refresh(token, telecomAvailable && project.dmCalls, project.atomic)
                    }
                } catch (cancelled: CancellationException) {
                    throw cancelled
                } catch (_: Exception) {
                    // Retry on the next lifecycle/network/token event; never log registration tokens.
                    android.util.Log.w("ZooPush", "Android push registration failed")
                }
            }
        }
    }

    init { active = this; refresh() }
    fun refresh() { if (!closed) updates.trySend(Unit) }

    suspend fun logout() {
        forget() // Reject in-flight pushes before attempting any network cleanup.
        withTimeoutOrNull(5_000) {
            try {
                PushSubscriptionRegistration(store, app.config.apiBaseUrl, app.config.userId, binding) { method, endpoint ->
                    logoutApi.request("/api/push/subscriptions", method, obj("endpoint" to endpoint))
                    Unit
                }.cleanup()
            } catch (cancelled: CancellationException) { throw cancelled }
            catch (_: Exception) { /* A delayed delivery is rejected by the cleared binding. */ }
        }
    }

    suspend fun forget(expired: Boolean = false) {
        close()
        withContext(NonCancellable + Dispatchers.IO) {
            synchronized(PushBinding.lock) {
                if (store.clear(binding, expired)) clearNotifications(context, app.repo.config.userId, expired)
            }
        }
    }

    fun open(intent: Intent, dismissed: (String) -> Unit = {}, navigate: (String) -> Unit = app::navigate): Boolean {
        if (intent.action != OPEN_ACTION) return false
        if (closed || active !== this || !app.scope.isActive) return true
        if (intent.getStringExtra("binding") != binding || !store.matches(binding, app.repo.config.userId)) {
            app.toast = app.t("android.notifications.accountChanged")
            return true
        }
        val path = pushDestination(intent.getStringExtra("path")) ?: return false
        navigate(path)
        if (closed || active !== this || !store.matches(binding, app.repo.config.userId)) return true
        intent.getStringExtra("tag")?.takeIf { it.startsWith("zoo:${app.config.userId}:") }?.let {
            dismissed(it)
            val manager = context.getSystemService(NotificationManager::class.java)
            manager.dismissPost(context, app.config.userId, it.substringAfterLast(':'))
        }
        return true
    }

    fun close() {
        closed = true
        observer.cancel()
        worker.cancel()
        updates.close()
        if (active === this) active = null
    }

    companion object {
        const val OPEN_ACTION = pushOpenAction
        private var active: AndroidPushRegistration? = null
        fun tokenChanged() { active?.refresh() }
    }
}

internal fun notificationsAllowed(context: Context): Boolean =
    context.getSystemService(NotificationManager::class.java).areNotificationsEnabled() &&
        (Build.VERSION.SDK_INT < 33 || context.checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED)

internal fun clearNotifications(context: Context, user: String, expired: Boolean = false) {
    val manager = context.getSystemService(NotificationManager::class.java)
    for (item in manager.activeNotifications) {
        val tag = item.tag ?: continue
        if (!tag.startsWith("zoo:$user:")) continue
        if (expired && tag.startsWith("zoo:$user:unsent:")) {
            // A timed-out action may already have returned before the shared refresh fails.
            val draft = Notification.Builder.recoverBuilder(context, item.notification)
                .setContentTitle(context.appText("android.login.sessionExpired"))
                .setContentIntent(loginAfterExpiry(context)).setAutoCancel(false).setOnlyAlertOnce(true).build()
            try { manager.notify(tag, item.id, draft) } catch (_: SecurityException) { }
        } else manager.cancel(tag, item.id)
    }
}

private fun pushImageDirectory(context: Context, binding: String) = context.cacheDir.resolve("push-images/$binding")

/** Data-only delivery also runs while no Activity or Session is present. */
fun Context.receivePush(data: Map<String, String>, sentTime: Long) {
    // 暗号化チャンネルの通知は、端末の暗号ストアで復号できたら本文を置き換える（#510）。
    var cachedIcon: (suspend () -> Unit)? = null
    val posted = showPushNotification(this, data, decryptPushBody(this, data), sentTime) {
        cachedIcon = it
    }
    cachedIcon?.let { runBlocking { it() } }
    if (posted == null) return
    if (posted.avatarUrl == null && posted.imageUrl == null) return
    val base = PushBinding(this).base(posted.binding) ?: return
    runBlocking {
        val client = HttpClient(OkHttp) {
            followRedirects = false
            engine { config { followSslRedirects(false) } }
            install(HttpTimeout) { requestTimeoutMillis = 3_000 }
        }
        try {
            pushImageDirectory(this@receivePush, posted.binding).deleteRecursively()
            val proxy = AndroidMediaProxy(this@receivePush, base)
            val images = synchronized(PushBinding.lock) {
                if (!PushBinding(this@receivePush).matches(posted.binding, posted.user)) {
                    return@runBlocking
                }
                val legacy = accountCacheDirectory(this@receivePush, base, posted.user)
                AndroidImageCache(accountImageDirectory(this@receivePush, base, posted.user),
                    maxBytes = readImageCacheSize(this@receivePush, legacy.name) * BytesPerMiB,
                    timeoutMillis = 3_000, legacyDirectory = legacy.resolve("images"))
            }
            images.use {
                enrichPushNotification(this@receivePush, posted) { url, maxEdge ->
                    val bytes = proxy.image(url, client, images, limit = 4 * 1024 * 1024, push = true)
                    try {
                        withContext(Dispatchers.Default) { decodeOrientedBitmap(bytes, maxEdge) }
                    } catch (cancelled: CancellationException) {
                        throw cancelled
                    } catch (failure: Exception) {
                        normalizedImageSource(base, url)?.toString()?.let { source ->
                            images.discardUndecodableImage(source, null, bytes)
                        }
                        throw failure
                    }
                }
            }
        } finally {
            client.close()
        }
    }
}

internal const val PUSH_RENDER = "zoo.push.render"

/**
 * 端末で復号した暗号化チャンネルの本文（#510）。アプリが動いていて同期した通知で同じ通知を出し直すとき、
 * サーバーの本文（「新しいメッセージ」）で上書きしないために使う（[preservedDecryptedBody]）。
 */
internal const val PUSH_DECRYPTED_BODY = "zoo.push.decrypted"

/** 同じ通知に、Push で端末が復号した本文が出ていれば返す。 */
internal fun preservedDecryptedBody(manager: NotificationManager, tag: String, id: String = tag.substringAfterLast(':')): String? =
    manager.activeNotifications.firstOrNull { it.tag == tag && it.id == 0 }?.notification?.let { current ->
        if ((current.extras.getString(CONVERSATION_NOTICE) ?: id) == id) current.extras.getString(PUSH_DECRYPTED_BODY)
        else current.conversationMessages().find { it.noticeId == id }?.extras?.getString(PUSH_DECRYPTED_BODY)
    }

data class PostedPush(
    val binding: String,
    val user: String,
    val tag: String,
    val render: String,
    val channel: String,
    val avatarUrl: String?,
    val imageUrl: String?,
    val build: (Bitmap?, Bitmap?) -> Notification,
)

fun showPushNotification(
    context: Context,
    data: Map<String, String>,
    decryptedBody: String? = null,
    sentTime: Long = 0L,
    onCustomReaction: (suspend () -> Unit) -> Unit = {},
): PostedPush? =
    synchronized(PushBinding.lock) {
        val binding = data["binding"] ?: return@synchronized null
        val user = data["userId"] ?: return@synchronized null
        val store = PushBinding(context)
        if (!store.matches(binding, user)) return@synchronized null
        if (data["notificationType"] == "notification_read") {
            cancelReadNotifications(context, user, binding, data)
            return@synchronized null
        }
        if (data["notificationType"] in setOf("call_invite", "call_invite_end")) {
            zoo.android.phone.showDmCallPush(context, store, user, binding, data)
            return@synchronized null
        }
        val base = store.base(binding) ?: return@synchronized null
        val path = pushDestination(data["url"]) ?: return@synchronized null
        val kind = data["notificationType"]
        if (kind !in setOf("mention", "dm", "reply", "reaction", "channel_message", "keyword")) return@synchronized null
        val id = data["tag"]?.removePrefix("zoo-")?.takeIf(::isCanonicalUuid) ?: return@synchronized null
        val channelId = path.substringAfter("/channels/").substringBefore('?')
        val tag = store.deliveryTag(user, id, binding, channelId, kind)
        val manager = context.getSystemService(NotificationManager::class.java)
        val rootAt = data["messageAt"]?.toLongOrNull()?.takeIf {
            kind != "reaction" && kind != "reply" && data["isRoot"] == "true"
        }
        val conversation = data["channelName"].orEmpty().take(120)
        // 投稿者名にも「 · #」が入る。チャンネル名が空の場合（DM、プレビューなし、旧形式）は、末尾を調べる。
        val title = data["title"].orEmpty().takeUnless {
            conversation.ifBlank { it.substringAfterLast(" · #") }.isDmName()
        }.orEmpty().take(200)
        val actor = data["actor"].orEmpty().take(120).ifBlank { title.ifBlank { "Zoo" } }
        var revoked: Notification? = null
        val encrypted = "e2ee" in data || decryptedBody != null || conversation.startsWith("edm:", ignoreCase = true)
        val history = ChannelSnapshot(context, ShareAccount(base, user))
        if (encrypted) {
            runCatching { history.rememberEncryption(channelId) }
            AndroidNotifications.active?.observeEncryptedPush(base, user, channelId)
            for (item in manager.activeNotifications) {
                val child = item.notification
                if (item.id != 0 || item.tag?.startsWith("zoo:$user:") != true ||
                    child.extras.getString(READ_CHANNEL) != channelId ||
                    child.actions.orEmpty().none { !it.remoteInputs.isNullOrEmpty() }) continue
                child.actions = child.actions.filter { it.remoteInputs.isNullOrEmpty() }.toTypedArray()
                child.extras.remove(REPLY_TARGET)
                child.extras.getString(PUSH_RENDER)?.let { child.extras.putString(PUSH_ACTION_RENDER, it) }
                child.extras.remove(PUSH_RENDER)
                if (item.tag == tag) revoked = child
                try { manager.notify(item.tag, 0, child) } catch (_: SecurityException) { }
            }
        }
        if (!notificationsAllowed(context)) return@synchronized null
        if (rootAt != null && store.alreadyRead(base, user, channelId, rootAt)) return@synchronized null
        // notify() can still be queued. Never recover a builder from pre-revocation actions.
        val previous = manager.activeNotifications.firstOrNull { it.tag == tag && it.id == 0 }
            ?.let { revoked ?: it.notification }
        val existing = previous?.takeIf { (it.extras.getString(CONVERSATION_NOTICE) ?: id) == id }
        val timestamp = existing?.`when` ?: data["messageAt"]?.toLongOrNull()?.takeIf { it > 0 }
            ?: sentTime.takeIf { it > 0 } ?: System.currentTimeMillis()
        if (existing == null && decryptedBody == null && previous?.conversationMessages()?.any { it.noticeId == id } == true)
            return@synchronized null
        val row = obj(
            "notification_type" to kind,
            "actor_id" to (data["senderId"]?.takeIf {
                !encrypted && data["channelId"] == channelId && it.isNotBlank() && it.length <= 128
            } ?: actor),
            "channel_id" to channelId,
            "created_at" to java.time.Instant.ofEpochMilli(timestamp).toString(),
            "reaction" to data["reaction"]?.takeUnless { encrypted }?.take(512),
            "display_data" to obj("actor" to obj("display_name" to actor),
                "channel" to obj("channel_name" to conversation, "is_dm" to (kind == "dm")),
                "message" to obj("content" to data["body"].orEmpty().take(2000))),
        )
        val reaction = when {
            kind != "reaction" -> null
            encrypted || existing?.extras?.getString(REACTION_LABEL) == "" -> ""
            else -> reactionKey(row).ifBlank { null }
        }
        if (reaction?.isCustomReaction() == true) {
            onCustomReaction { applyCachedReaction(context, base, user, tag, reaction) }
        }
        fun publish(child: Notification) {
            manager.notify(tag, 0, child)
            // notify() can return before the replacement appears in activeNotifications.
            child.group?.let { refreshPushSummary(context, user, it, posted = mapOf(tag to child)) }
        }

        // Preserve actions and richer previews already posted by the synchronized session.
        if (existing != null) {
            val changedReaction = reaction?.takeIf { existing.extras.getString(REACTION_LABEL) != it }
            if (changedReaction == null && decryptedBody == null) return@synchronized null
            val builder = Notification.Builder.recoverBuilder(context, existing)
            if (changedReaction != null) builder.reactionIcon(context, row, changedReaction,
                decryptedBody ?: existing.extras.getCharSequence(Notification.EXTRA_TEXT) ?: "")
            if (decryptedBody != null) {
                val avatar = existing.getLargeIcon()?.loadDrawable(context)?.let {
                    (it as? android.graphics.drawable.BitmapDrawable)?.bitmap
                }
                builder.setContentText(decryptedBody)
                    .setStyle(notificationStyle(row, decryptedBody, "Zoo", avatar))
            }
            val updated = builder.build()
            // On API 26 recovered extras can override addExtras, so update the built notification.
            changedReaction?.let { updated.extras.putString(REACTION_LABEL, it) }
            decryptedBody?.let { updated.extras.putString(PUSH_DECRYPTED_BODY, it) }
            val text = decryptedBody ?: updated.extras.getCharSequence(Notification.EXTRA_TEXT) ?: ""
            updated.extras.putString(PUSH_LINE, "${notificationSender(row, reaction)}: $text")
            try { publish(updated.withUnread(context, existing, hideAvatars = encrypted)) } catch (_: SecurityException) { }
            return@synchronized null
        }
        val delivery = deliveryChannel(kind.orEmpty())
        val channel = delivery.id
        delivery.register(context, manager)
        val intent = store.openIntent(user, id, path) ?: return@synchronized null
        val body = decryptedBody ?: notificationBody(row) { key, name -> context.appText(key, "actor" to name) }
        val render = UUID.randomUUID().toString()
        val group = notificationGroup(row)
        val metadata = store.conversation(ConversationTarget(binding, row.text("channel_id")))
        val hideAvatars = metadata == ConversationKind.Hidden || encrypted ||
            (metadata != null || data["avatarUrl"] != null) && history.recordedEncryption(channelId)
        val avatarUrl = if (hideAvatars || kind == "reaction") null else pushAvatarUrl(base, data["avatarUrl"])
        val imageUrl = data["imageId"]?.takeIf { metadata == null && !encrypted && kind != "reaction" && kind != "dm" && isCanonicalUuid(it) }
            ?.let { endpoint(base, "/api/home/images/$it") }
        val posted = PostedPush(binding, user, tag, render, channelId, avatarUrl, imageUrl) { avatar, picture ->
            messageNotification(context, "zoo.$channel", row)
                .setContentText(body)
                .setStyle(if (picture != null) Notification.BigPictureStyle().bigPicture(picture).setSummaryText(body)
                    else notificationStyle(row, body, "Zoo", avatar, metadata == ConversationKind.Group))
                .apply { if (kind == "reaction") reactionIcon(context, row, reaction.orEmpty(), body) else setLargeIcon(avatar) }
                .setGroup(if (tag == notificationTag(user, id)) "zoo:$user:$group" else null)
                .setExtras(Bundle().apply {
                    rootAt?.let { readRoot(channelId, path.substringAfter("?message=", ""), it) }
                    putBoolean(PUSH_ROOT, data["isRoot"] == "true")
                    if (tag != notificationTag(user, id)) putString(CONVERSATION_NOTICE, id)
                    putString(PUSH_RENDER, render)
                    putString(PUSH_TITLE, conversationName(row) ?: notificationActor(row))
                    putString(PUSH_LINE, "${notificationSender(row, reaction)}: $body")
                    putString(PUSH_KIND, kind)
                    reaction?.let { putString(REACTION_LABEL, it) }
                    decryptedBody?.let { putString(PUSH_DECRYPTED_BODY, it) }
                })
                .setContentIntent(PendingIntent.getActivity(context, 0, intent, PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE))
                .pushActions(context, binding, id, render, group, channelId, path.substringAfter("?message="),
                    !encrypted && kind != "reaction" && data["channelId"] == channelId && data["canReply"] == "true" &&
                        !history.recordedEncryption(channelId))
                .setAutoCancel(true)
                .apply { if (picture == null) conversation(context, binding, row, avatar, hidden = encrypted, fromPush = true) }
                .build()
        }
        try {
            publish(posted.build(null, null).withUnread(context, previous, newPost = true, hideAvatars = hideAvatars))
            posted
        } catch (_: SecurityException) { null }
    }

private fun pushAvatarUrl(base: String, raw: String?): String? {
    val avatar = raw?.let(::publicUrl) ?: return null
    val origin = publicUrl(base) ?: return null
    if (avatar.protocol != URLProtocol.HTTPS || avatar.port != 443) return null
    if (avatar.host != origin.host && avatar.host != "avater.zliusercontent.com") return null
    return avatar.toString()
}

internal suspend fun enrichPushNotification(
    context: Context,
    posted: PostedPush,
    load: suspend (url: String, maxEdge: Int) -> Bitmap,
) = coroutineScope {
    suspend fun media(url: String?, maxEdge: Int): Bitmap? = if (url == null) null else try {
        withTimeoutOrNull(3_000) { load(url, maxEdge) }
    } catch (cancelled: CancellationException) {
        throw cancelled
    } catch (_: Exception) { null }
    val avatar = async { media(posted.avatarUrl, SENDER_ICON_EDGE) }
    val picture = async { media(posted.imageUrl, 720) }
    val icon = avatar.await()
    val image = picture.await()
    if (icon == null && image == null) return@coroutineScope
    synchronized(PushBinding.lock) {
        if (!PushBinding(context).matches(posted.binding, posted.user) || !notificationsAllowed(context))
            return@synchronized
        val manager = context.getSystemService(NotificationManager::class.java)
        val current = manager.activeNotifications.firstOrNull { it.tag == posted.tag && it.id == 0 }
        if (current == null || current.notification.hasPushError()) return@synchronized
        if (Build.VERSION.SDK_INT >= 30 && current.notification.bubbleMetadata?.isNotificationSuppressed == true) return@synchronized
        if (icon != null) {
            val store = PushBinding(context)
            val kind = store.conversation(ConversationTarget(posted.binding, posted.channel))
            val base = store.base(posted.binding) ?: return@synchronized
            if (kind == ConversationKind.Hidden || (kind == null && current.notification.extras.containsKey(CONVERSATION_NOTICE)) ||
                ChannelSnapshot(context, ShareAccount(base, posted.user)).recordedEncryption(posted.channel)) return@synchronized
        }
        if (current.notification.extras.getString(PUSH_RENDER) != posted.render) {
            if (Build.VERSION.SDK_INT < 30 || icon == null) return@synchronized
            val updated = current.notification.withMessageAvatar(context, posted.render, icon) ?: return@synchronized
            try { manager.notify(posted.tag, 0, updated) } catch (_: SecurityException) { }
            return@synchronized
        }
        val replacement = posted.build(icon, image)
        // 画像を待つあいだに、端末で復号した本文がこの通知に反映されていたら、サーバーの本文の古い組み立てで戻さない
        // （本文の反映では PUSH_RENDER が変わらないため、ここで確かめる。#510）。
        if (current.notification.extras.getString(PUSH_DECRYPTED_BODY) != null &&
            replacement.extras.getString(PUSH_DECRYPTED_BODY) == null) return@synchronized
        try { manager.notify(posted.tag, 0, replacement.withUnread(context, current.notification)) } catch (_: SecurityException) { }
    }
}

internal const val PUSH_TITLE = "zoo.push.title"
internal const val PUSH_LINE = "zoo.push.line"
const val PUSH_KIND = "zoo.push.kind"

// Reconstruct from OS-owned children after process death. Never copy actions or media to the summary.
internal fun refreshPushSummary(
    context: Context, user: String, group: String, excluded: Set<String> = emptySet(),
    posted: Map<String, Notification> = emptyMap(),
    snapshot: List<android.service.notification.StatusBarNotification>? = null,
    dismiss: PendingIntent? = null,
) {
    val prefix = "zoo:$user:"
    if (!group.startsWith(prefix)) return
    val tag = "${prefix}group:${group.removePrefix(prefix)}"
    val manager = context.getSystemService(NotificationManager::class.java)
    val active = snapshot ?: manager.activeNotifications.filter { it.id == 0 && it.notification.group == group }
    val children = active.filter {
        it.tag?.startsWith(prefix) == true && !it.tag.removePrefix(prefix).contains(':') &&
            it.tag.removePrefix(prefix) !in excluded
    }.associate { it.tag to it.notification }.toMutableMap()
    // NotificationManager may not yet return the notification just posted.
    children.putAll(posted)
    val existing = active.firstOrNull { it.tag == tag }
    if (children.isEmpty()) {
        if (existing != null) manager.cancel(tag, 0)
        return
    }
    if (children.size == 1 && existing == null) return
    val ordered = children.entries.sortedWith(compareBy({ it.value.`when` }, { it.key }))
    val latest = ordered.last().value
    val title = latest.extras.getString(PUSH_TITLE) ?: return
    val lines = ordered.takeLast(5).mapNotNull { it.value.extras.getString(PUSH_LINE) }
    val row = obj("notification_type" to latest.extras.getString(PUSH_KIND))
    val summary = messageNotification(context, latest.channelId, row, summary = true)
        .setWhen(latest.`when`)
        .conversationSummary(group, title, children.size, lines, latest.contentIntent)
        // FCM updates must not drop the synchronized renderer's group dismissal action.
        .setDeleteIntent(if (snapshot == null) existing?.notification?.deleteIntent else dismiss).build()
    try { manager.notify(tag, 0, summary) } catch (_: SecurityException) { }
}
