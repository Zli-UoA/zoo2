package zoo.android

import android.content.ContentResolver
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Process
import androidx.core.content.IntentCompat
import androidx.core.content.pm.ShortcutManagerCompat
import androidx.compose.foundation.Image
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyRow
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.material3.Text
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import kotlinx.coroutines.isActive
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.job
import zoo.android.ui.AndroidColors
import zoo.android.ui.ShareDestinationSheet
import zoo.android.ui.ShareDestinationListState
import zoo.*
import zoo.android.ui.ChannelItem
import zoo.android.ui.SelfDmPendingId
import zoo.android.ui.ChannelSection
import zoo.android.ui.ChannelSectionKind
import zoo.android.ui.androidLabel
import zoo.android.ui.ChannelThreadItem

internal class IncomingShare(
    val text: String, val files: List<Uri>, val target: ConversationTarget? = null, val imagesOnly: Boolean = true,
    val directRequested: Boolean = target != null,
    private val receivedLogin: PushBinding.Identity? = null,
) {
    // The receiving Activity may not have attached to the application's login yet.
    fun sameLogin(context: Context, account: ShareAccount): Boolean {
        val binding = receivedLogin?.binding ?: return false
        return receivedLogin == PushBinding.Identity(account.server, account.userId, binding) &&
            PushBinding(context).identity() == receivedLogin
    }

    val offlineText get() = !directRequested && files.isEmpty()

    fun appendTo(original: String) = listOf(original, text).filter { it.isNotBlank() }.joinToString("\n")

    fun canShareToHome(typeOf: (Uri) -> String?): Boolean = files.all { uri ->
        val type = typeOf(uri)
        if (type == null) imagesOnly else type in imageTypes
    }

    private var pending: kotlinx.coroutines.Job? = null
    var waitingForDirect = target != null
        private set

    suspend fun openDirect(block: suspend () -> Unit) {
        if (!waitingForDirect) return
        pending = currentCoroutineContext().job
        try { block() } finally {
            pending = null
            waitingForDirect = false
        }
    }

    fun cancelDirect() {
        waitingForDirect = false
        pending?.cancel()
    }
}

private fun Context.shareTarget(intent: Intent): ConversationTarget? {
    if (android.os.Build.VERSION.SDK_INT < 30) return null
    val id = intent.getStringExtra(ShortcutManagerCompat.EXTRA_SHORTCUT_ID) ?: return null
    val store = PushBinding(this)
    val binding = store.identity().binding ?: return null
    val target = ConversationTarget(binding, id.substringAfterLast(':'))
    return target.takeIf { it.id == id && isCanonicalUuid(it.channel) && store.canShare(it) }
}

internal fun ConversationTarget.available(context: Context, account: ShareAccount): Boolean {
    val store = PushBinding(context)
    return store.identity() == PushBinding.Identity(account.server, account.userId, binding) &&
        store.canShare(this)
}

internal fun Context.incomingShare(intent: Intent): IncomingShare? {
    val files = when (intent.action) {
        Intent.ACTION_SEND -> listOfNotNull(IntentCompat.getParcelableExtra(intent, Intent.EXTRA_STREAM, Uri::class.java))
        Intent.ACTION_SEND_MULTIPLE -> IntentCompat.getParcelableArrayListExtra(intent, Intent.EXTRA_STREAM, Uri::class.java).orEmpty()
        else -> return null
    }.ifEmpty {
        val clip = intent.clipData
        (0 until (clip?.itemCount ?: 0)).mapNotNull { clip?.getItemAt(it)?.uri }
    }.distinct()
    if (files.size > MAX_ATTACHMENTS || files.any { uri ->
        uri.scheme != "content" || uri.authority.orEmpty().substringAfterLast('@').startsWith("$packageName.") ||
            checkUriPermission(uri, Process.myPid(), Process.myUid(), Intent.FLAG_GRANT_READ_URI_PERMISSION) != PackageManager.PERMISSION_GRANTED
    }) return null
    val text = intent.getCharSequenceExtra(Intent.EXTRA_TEXT)?.toString().orEmpty()
    return IncomingShare(text, files, shareTarget(intent), intent.type?.startsWith("image/") == true,
        directRequested = intent.hasExtra(ShortcutManagerCompat.EXTRA_SHORTCUT_ID),
        receivedLogin = PushBinding(this).identity())
        .takeIf { text.isNotBlank() || files.isNotEmpty() }
}

internal fun ContentResolver.shareThumbnail(uri: Uri): Bitmap? {
    if (android.os.Build.VERSION.SDK_INT >= 29) {
        try { return loadThumbnail(uri, android.util.Size(144, 144), null) }
        catch (_: java.io.IOException) { /* Some providers only expose the original stream. */ }
    }
    val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
    openInputStream(uri)?.use { BitmapFactory.decodeStream(it, null, bounds) }
    if (bounds.outWidth <= 0 || bounds.outHeight <= 0) return null
    val options = BitmapFactory.Options().apply {
        inSampleSize = imageSampleSize(bounds.outWidth, bounds.outHeight, 144)
    }
    return openInputStream(uri)?.use { BitmapFactory.decodeStream(it, null, options) }
}

internal data class ShareAccount(val server: String, val userId: String)

internal data class PendingShareDestination(val share: IncomingShare, val account: ShareAccount, val channelId: String?)

internal fun Context.cachedShareDestinations(
    account: ShareAccount, locale: String, saved: CachedChannelList = AndroidChannelCache(this, account).channels(),
): List<ChannelSection> {
    // Without a live session we cannot assume administrator privileges.
    return channelSections(saved.channels, saved.users, saved.memberships, account.userId, locale, account.server,
        pins = saved.pins?.ids.orEmpty(), translate = localeText(locale), encryptedIds = saved.encryptedIds,
        eligible = { it.allowsPosting(account.userId, isAdmin = false) })
}

/** 指定した表示言語の辞書で翻訳する（読めなければキーのまま）。 */
internal fun Context.localeText(locale: String): (String) -> String {
    val dictionary = runCatching { readAndroidDictionary(this, locale) }.getOrDefault(zoo.obj())
    return { key -> translateDictionary(dictionary, locale, key, emptyMap()) }
}

internal fun activeMemberChannels(
    channels: List<Row>, members: List<Row>, userId: String, encryptedIds: Set<String>,
): List<Row> {
    val joined = members.asSequence().filter { it.text("user_id") == userId }.map { it.text("channel_id") }.toSet()
    // 共有・転送の可否を判定する前に解決する。暗号化先が対象外でも旧 DM で代替しない。
    val encryptedPeers = encryptedDmsByPeer(channels, userId, encryptedIds)
    return channels.filter {
        it.text("id") in joined && !it.present("deleted_at") && !it.present("archive_at") &&
            !it.supersededDm(userId, encryptedPeers)
    }
}

internal fun channelSections(
    channels: List<Row>, users: Map<String, Row>, members: List<Row>, userId: String, locale: String,
    apiBaseUrl: String,
    pins: List<String> = emptyList(), hasUnread: (String) -> Boolean = { false },
    threads: (String) -> List<ChannelThreadItem> = { emptyList() },
    /** 見出しの翻訳（表示言語の辞書）。 */
    translate: (String) -> String,
    /** 自分自身との DM がなければ、作成用の行を DM に足す（サイドバー用。共有先の一覧では足さない）。 */
    includeSelfDmRow: Boolean = false,
    mentions: Map<String, Int> = emptyMap(),
    encryptedIds: Set<String> = emptySet(),
    eligible: (Row) -> Boolean = { true },
): List<ChannelSection> {
    fun encrypted(row: Row) = row.indicatesEncryption() || row.text("id") in encryptedIds
    val active = activeMemberChannels(channels, members, userId, encryptedIds).filter(eligible).sortedWith { left, right ->
        compareLocaleText(left.text("channel_name"), right.text("channel_name"), locale)
    }
    val peersByChannel = members.filter { it.text("user_id") != userId }.groupBy { it.text("channel_id") }
    fun item(row: Row): ChannelItem {
        val id = row.text("id")
        val channelName = row.text("channel_name")
        val direct = row.isDmChannel()
        val dm = if (direct) dmDisplay(channelName, userId, users, locale, translate) {
            peersByChannel[id].orEmpty().map { it.text("user_id") }
        } else null
        val peer = dm?.peer
        val title = dm?.title ?: channelName
        return ChannelItem(id, title, hasUnread(id), peer?.dmUserName() != null, threads = threads(id),
            direct = direct, handle = peer?.text("user_name")?.takeIf { it.isNotBlank() }?.let { "@" + it.removePrefix("@") },
            avatar = peer?.let { timelineAvatarUrl(apiBaseUrl, it) }, groupDm = dm?.group == true,
            isPrivate = row.flag("is_private"), encrypted = encrypted(row), unreadMentions = mentions[id] ?: 0)
    }
    val activeById = active.associateBy { it.text("id") }
    val unpinned = active.filterNot { it.text("id") in pins }
    val hasSelfDm = active.any {
        it.isDmChannel() && (it.text("channel_name") == "dm:$userId:$userId" || it.text("channel_name") == "edm:$userId:$userId")
    }
    val selfDmRow = if (includeSelfDmRow && !hasSelfDm) {
        val me = users[userId]
        val name = me?.dmUserName()
        listOf(ChannelItem(SelfDmPendingId, name?.let { translate("dms.selfName").replace("{{name}}", it) } ?: translate("dms.selfNotes"),
            direct = true, isUserName = name != null, handle = me?.text("user_name")?.takeIf { it.isNotBlank() }?.let { "@" + it.removePrefix("@") },
            avatar = me?.let { timelineAvatarUrl(apiBaseUrl, it) }, isPrivate = true))
    } else emptyList()
    return listOf(
        ChannelSection(translate("channelPins.title"), pins.mapNotNull(activeById::get).map(::item), ChannelSectionKind.Pinned),
        ChannelSection(translate("members.joined"), unpinned.filterNot { it.isDmChannel() }.map(::item)),
        ChannelSection(translate("dms.title"), selfDmRow + unpinned.filter { it.isDmChannel() }.map(::item), ChannelSectionKind.DirectMessages),
    )
}

internal fun Row.channelPolicy(userId: String? = null, isAdmin: Boolean = false, knownEncrypted: Boolean = false) =
    zoo.domain.ChannelPolicy(
        deleted = present("deleted_at"), archived = present("archive_at"),
        encrypted = knownEncrypted || indicatesEncryption(), managersOnly = text("posting_policy") == "managers",
        manager = userId != null && canManage(this, userId, isAdmin),
    )

internal fun Row.allowsPosting(userId: String, isAdmin: Boolean) =
    channelPolicy(userId, isAdmin).allowsPosting

internal fun shareChannelAvailable(channel: Row, members: List<Row>, userId: String): Boolean =
    channel.channelPolicy(userId, false).canParticipate(
        members.any { it.text("channel_id") == channel.text("id") && it.text("user_id") == userId },
    )

/** 同期途中は参加行や encrypted より先に edm: が届く。旧 ID の履歴もある場合は edm: を優先する。 */
internal fun encryptedDmsByPeer(channels: List<Row>, userId: String, encryptedIds: Set<String> = emptySet()): Map<String, String> =
    buildMap {
        for (row in channels) {
            val id = row.text("id")
            if (id.isBlank() || row.present("deleted_at") || (!row.indicatesEncryption() && id !in encryptedIds)) continue
            val name = row.text("channel_name")
            val peer = name.directDmPeer(userId) ?: continue
            if (peer !in this || name.startsWith("edm:", ignoreCase = true)) put(peer, id)
        }
    }

internal fun Row.supersededDm(userId: String, encryptedDms: Map<String, String>): Boolean {
    val peer = text("channel_name").directDmPeer(userId) ?: return false
    val encryptedId = encryptedDms[peer] ?: return false
    return text("id") != encryptedId
}

internal class UnreadVisit(latest: MutableState<String?> = mutableStateOf(null)) {
    var id by mutableStateOf<String?>(null)
    var pending by mutableStateOf(false)

    var latestRequest by latest
        private set

    // 「最新のメッセージへ」を押した後も URL には元の投稿 ID が残っている。
    fun liveFocus(path: String, linkedMessage: String?): Pair<String?, String?> {
        latestRequest?.let { return null to it }
        return linkedMessage to linkedMessage?.let { path.substringAfter('?') }
    }

    fun returnToLatest() {
        latestRequest = "latest:$id"
        id = null
    }

    fun showSharedDraft(zap: ZapPresentation) {
        zap.close()
        id = null
        pending = false
    }
}

@Composable
internal fun HandleIncomingShare(
    session: Session, state: ConnectedScreenState, incoming: IncomingShare, destinations: List<ChannelSection>,
    language: String?, dark: Boolean, shareList: ShareDestinationListState,
    pendingDestination: PendingShareDestination?, consumeDestination: () -> Unit,
    receivedWithoutSession: Boolean, finishShare: () -> Unit, zap: ZapPresentation, unreadVisit: UnreadVisit,
    visible: Boolean = session.env.visible,
) {
    val visit = state.navigation.visitId
    val currentVisit by rememberUpdatedState(unreadVisit)
    val currentFinish by rememberUpdatedState(finishShare)
    val allowed by rememberUpdatedState(visible)
    val currentDestinations by rememberUpdatedState(destinations)
    val context = LocalContext.current.applicationContext
    val account = ShareAccount(session.config.apiBaseUrl, session.config.userId)
    val owner = rememberCoroutineScope()
    val store = remember(state, incoming) {
        incomingShareStore(owner, session.t("android.share.openFailed"), receive = { choice ->
            val operation = currentCoroutineContext()
            val channel = choice.channel
            fun valid() = operation.isActive && session.scope.isActive && allowed &&
                state.navigation.visitId == choice.visit && channel !in session.repo.channelsWithoutAccess.value &&
                choice.direct?.available(context, account) != false
            fun destination(): Row? {
                val rooms = session.repo.channels.rows.value
                return shareDestination(channel ?: return null, rooms, session.repo.members.rows.value,
                    account.userId, session.canAdminister, session.encryptedChannelIds(rooms))
            }
            suspend fun receive(): String? {
                val unavailable = session.t("android.share.destinationUnavailable")
                if (!valid()) return unavailable
                if (channel == null) {
                    val allowedType = withContext(Dispatchers.IO) {
                        incoming.canShareToHome { context.contentResolver.getType(it) }
                    }
                    if (!allowedType || !valid()) return unavailable
                    return state.receiveShare(incoming, null, confirmed = null, stillValid = ::valid)
                }
                if (incoming.directRequested || receivedWithoutSession) {
                    return state.receiveShare(incoming, channel, ::valid, receivedWithoutSession = receivedWithoutSession)
                }
                // 同じログインのオフライン下書きでは端末にある一覧を使う。同期後は変更前の候補を信用しない。
                val room = destination()
                fun cachedText() = incoming.offlineText && session.repo.channels.synchronizedRows.value == null &&
                    session.repo.members.synchronizedRows.value == null &&
                    currentDestinations.any { section -> section.channels.any { it.id == channel } }
                if (room == null && !cachedText()) return unavailable
                return state.receiveShare(incoming, channel, room) {
                    valid() && if (room == null) cachedText() else destination() == room
                }
            }
            if (choice.direct == null) receive() else {
                var result: String? = session.t("android.share.destinationUnavailable")
                incoming.openDirect { result = receive() }
                result
            }
        }) { accepted ->
            if (accepted) currentVisit.showSharedDraft(zap)
            currentFinish()
        }
    }
    DisposableEffect(store) { onDispose { store.close() } }
    val picker by store.state.collectChannelState()
    var initial by remember(incoming, state) { mutableStateOf(true) }
    val direct = incoming.target?.takeIf { initial && incoming.waitingForDirect }
    rememberScreenStore<Boolean, Nothing, Unit>(store, initial && visible, { if (it) setOf(Unit) else emptySet() }, {
        val explicit = direct?.takeIf { withContext(Dispatchers.IO) { it.available(context, account) } }
        currentCoroutineContext().ensureActive()
        initial = false
        if (explicit != null) {
            store.dispatch(ShareIntent.Select(ShareChoice(explicit.channel, explicit, visit)))
        } else {
            incoming.cancelDirect()
            if (pendingDestination?.share === incoming) {
                consumeDestination()
                if (pendingDestination.account == account) {
                    store.dispatch(ShareIntent.Select(ShareChoice(pendingDestination.channelId, visit = visit)))
                }
            }
        }
    }) { _, _ -> }
    if (visible && !picker.finished && direct == null && picker.opening?.direct == null) SessionTranslation(session) {
        IncomingShareSheet(language, incoming, destinations, dark, picker.opening != null || initial, picker.error,
            { store.dispatch(ShareIntent.Cancel) }, state = shareList) { id ->
            if (allowed && (id == null || currentDestinations.any { section -> section.channels.any { it.id == id } })) {
                store.dispatch(ShareIntent.Select(ShareChoice(id, visit = visit)))
            }
        }
    }
}

@Composable
internal fun IncomingShareSheet(
    language: String?, incoming: IncomingShare, destinations: List<ChannelSection>, dark: Boolean, busy: Boolean,
    error: String?, cancel: () -> Unit, allowCancelWhileBusy: Boolean = false,
    state: ShareDestinationListState, allowSelection: Boolean = true, channelsOnly: Boolean = false, select: (String?) -> Unit,
) {
    val colors = AndroidColors(dark)
    val resolver = LocalContext.current.contentResolver
    val allowHome by produceState(incoming.files.isEmpty(), incoming, resolver) {
        value = withContext(Dispatchers.IO) {
            incoming.canShareToHome { uri ->
                try { resolver.getType(uri) } catch (_: SecurityException) { "" }
            }
        }
    }
    ShareDestinationSheet(language, incoming.text, if (incoming.imagesOnly) incoming.files.size else 0, destinations, colors, busy, error, cancel, preview = {
        if (incoming.files.isNotEmpty()) LazyRow(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
            itemsIndexed(incoming.files, key = { _, uri -> uri.toString() }) { index, uri ->
                val thumbnail by produceState<ImageBitmap?>(null, uri) {
                    value = withContext(Dispatchers.IO) {
                        try { resolver.shareThumbnail(uri)?.asImageBitmap() }
                        catch (e: CancellationException) { throw e }
                        catch (_: Exception) { null }
                    }
                }
                val label = if (!incoming.imagesOnly) androidLabel("android.attachments.file", "添付ファイル") + " " + (index + 1)
                    else androidLabel("android.share.imageNumber", "画像 ${index + 1}", "number" to (index + 1).toString())
                Box(Modifier.size(64.dp), contentAlignment = Alignment.Center) {
                    val bitmap = thumbnail
                    if (bitmap == null) Text(label, color = colors.secondary)
                    else Image(bitmap, label, Modifier.fillMaxSize(), contentScale = ContentScale.Crop)
                }
            }
        }
    }, allowCancelWhileBusy = allowCancelWhileBusy, state = state, allowSelection = allowSelection, allowHome = allowHome && !channelsOnly, select = select)
}
