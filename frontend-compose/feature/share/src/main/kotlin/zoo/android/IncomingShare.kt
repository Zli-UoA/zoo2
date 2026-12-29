package zoo.android

import android.content.ContentResolver
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.net.Uri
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
import zoo.android.ui.ChannelSection
import zoo.android.ui.androidLabel

class IncomingShare(
    val text: String, val files: List<Uri>, val target: ConversationTarget? = null, val imagesOnly: Boolean = true,
    val directRequested: Boolean = target != null,
    val access: DirectShareAccess? = null,
) {
    private val receivedLogin = access?.identity()

    // The receiving Activity may not have attached to the application's login yet.
    fun sameLogin(account: ShareAccount): Boolean {
        val binding = receivedLogin?.binding ?: return false
        return receivedLogin == PushIdentity(account.server, account.userId, binding) &&
            access?.identity() == receivedLogin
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

fun ConversationTarget.available(store: DirectShareAccess?, account: ShareAccount): Boolean {
    if (store == null) return false
    return store.identity() == PushIdentity(account.server, account.userId, binding) &&
        store.canShare(this)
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

data class PendingShareDestination(val share: IncomingShare, val account: ShareAccount, val channelId: String?)

@Composable
internal fun HandleIncomingShare(
    session: Session, state: ShareWindow, incoming: IncomingShare, destinations: List<ChannelSection>?,
    language: String?, dark: Boolean, shareList: ShareDestinationListState,
    pendingDestination: PendingShareDestination?, consumeDestination: () -> Unit,
    receivedWithoutSession: Boolean, finishShare: () -> Unit, zap: ZapPresentation, unreadVisit: UnreadVisit,
    visible: Boolean = session.env.visible,
) {
    val visit = state.navigation.visitId
    val currentVisit by rememberUpdatedState(unreadVisit)
    val currentFinish by rememberUpdatedState(finishShare)
    val allowed by rememberUpdatedState(visible)
    val currentDestinations by rememberUpdatedState(destinations.orEmpty())
    val context = LocalContext.current.applicationContext
    val account = ShareAccount(session.config.apiBaseUrl, session.config.userId)
    val owner = rememberCoroutineScope()
    val store = remember(state, incoming) {
        incomingShareStore(owner, session.t("android.share.openFailed"), receive = { choice ->
            val operation = currentCoroutineContext()
            val channel = choice.channel
            fun valid() = operation.isActive && session.scope.isActive && allowed &&
                state.navigation.visitId == choice.visit && channel !in session.repo.channelsWithoutAccess.value &&
                choice.direct?.available(incoming.access, account) != false
            fun destination(): Row? {
                val directory = session.repo.directory.value
                if (directory.denied) return null
                // 保存済みの参加先を選んだ直後でも、参加解除や投稿禁止が届けば下書きに移さない。
                val rooms = session.repo.channels.connectionRows.value ?: directory.channels
                val members = session.repo.members.connectionRows.value ?: directory.members
                return shareDestination(channel ?: return null, rooms, members,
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
                if (!incoming.offlineText || receivedWithoutSession) {
                    return state.receiveShare(incoming, channel, ::valid, receivedWithoutSession = receivedWithoutSession)
                }
                // 同じログインのオフライン下書きでは端末にある一覧を使う。同期後は変更前の候補を信用しない。
                val room = destination()
                fun cachedText() = incoming.offlineText && !session.repo.directory.value.denied &&
                    session.repo.channels.synchronizedRows.value == null &&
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
        val explicit = direct?.takeIf { withContext(Dispatchers.IO) { it.available(incoming.access, account) } }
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
fun IncomingShareSheet(
    language: String?, incoming: IncomingShare, destinations: List<ChannelSection>?, dark: Boolean, busy: Boolean,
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
