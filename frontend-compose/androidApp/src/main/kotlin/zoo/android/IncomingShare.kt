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

internal class IncomingShare(val text: String, val images: List<Uri>)

internal fun Context.incomingShare(intent: Intent): IncomingShare? {
    val images = when (intent.action) {
        Intent.ACTION_SEND -> listOfNotNull(IntentCompat.getParcelableExtra(intent, Intent.EXTRA_STREAM, Uri::class.java))
        Intent.ACTION_SEND_MULTIPLE -> IntentCompat.getParcelableArrayListExtra(intent, Intent.EXTRA_STREAM, Uri::class.java).orEmpty()
        else -> return null
    }.ifEmpty {
        val clip = intent.clipData
        (0 until (clip?.itemCount ?: 0)).mapNotNull { clip?.getItemAt(it)?.uri }
    }.distinct()
    if (images.size > 10 || images.any { uri ->
        uri.scheme != "content" || uri.authority.orEmpty().substringAfterLast('@').startsWith("$packageName.") ||
            checkUriPermission(uri, Process.myPid(), Process.myUid(), Intent.FLAG_GRANT_READ_URI_PERMISSION) != PackageManager.PERMISSION_GRANTED
    }) return null
    val text = intent.getCharSequenceExtra(Intent.EXTRA_TEXT)?.toString().orEmpty()
    return IncomingShare(text, images).takeIf { text.isNotBlank() || images.isNotEmpty() }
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

internal fun Context.cachedShareDestinations(account: ShareAccount, locale: String): List<ChannelSection> =
    AndroidChannelCache(this, account).channels().sections(account, locale, localeText(locale))

/** 指定した表示言語の辞書で翻訳する（読めなければキーのまま）。 */
internal fun Context.localeText(locale: String): (String) -> String {
    val dictionary = runCatching { readAndroidDictionary(this, locale) }.getOrDefault(zoo.obj())
    return { key -> translateDictionary(dictionary, locale, key, emptyMap()) }
}

private const val GroupDmPrefix = "dm:group:"
private val directDmName = Regex("e?dm:([^:]+):([^:]+)")

private fun directDmPeerId(channelName: String, userId: String): String? {
    val (first, second) = directDmName.matchEntire(channelName)?.destructured ?: return null
    return when {
        // 自分自身との DM（メモ用）。相手は自分。
        first == userId && second == userId -> userId
        first == userId && second != userId -> second
        second == userId && first != userId -> first
        else -> null
    }
}

internal fun channelSections(
    channels: List<Row>, users: Map<String, Row>, members: List<Row>, userId: String, locale: String,
    apiBaseUrl: String,
    pins: List<String> = emptyList(), hasUnread: (String) -> Boolean = { false },
    threads: (String) -> List<ChannelThreadItem> = { emptyList() },
    /** 見出しの翻訳（表示言語の辞書）。 */
    translate: (String) -> String,
    /** 自分自身との平文の DM がなければ、作成用の行を DM に足す（サイドバー用。共有先の一覧では足さない）。 */
    includeSelfDmRow: Boolean = false,
): List<ChannelSection> {
    val joined = members.filter { it.text("user_id") == userId }.map { it.text("channel_id") }.toSet()
    val active = channels.filter {
        it.text("id") in joined && !it.present("deleted_at") && !it.present("archive_at")
    }.sortedWith { left, right ->
        compareLocaleText(left.text("channel_name"), right.text("channel_name"), locale)
    }
    val peersByChannel = members.filter { it.text("user_id") != userId }.groupBy { it.text("channel_id") }
    fun item(row: Row): ChannelItem {
        val id = row.text("id")
        val channelName = row.text("channel_name")
        val direct = row.flag("is_dm")
        val groupDm = direct && channelName.startsWith(GroupDmPrefix)
        val peer = if (direct && !groupDm) directDmPeerId(channelName, userId)?.let(users::get) else null
        val userName = peer?.let(::author)?.takeIf { it.isNotBlank() }
        val selfDm = direct && (channelName == "dm:$userId:$userId" || channelName == "edm:$userId:$userId")
        val title = when {
            selfDm -> userName?.let { translate("dms.selfName").replace("{{name}}", it) } ?: translate("dms.selfNotes")
            groupDm -> peersByChannel[id].orEmpty().mapNotNull { users[it.text("user_id")]?.let(::author) }
                .filter { it.isNotBlank() }.sortedWith { left, right -> compareLocaleText(left, right, locale) }
                .joinToString(", ").ifBlank { translate("dms.untitled") }
            direct -> userName ?: translate("dms.untitled")
            else -> channelName
        }
        return ChannelItem(id, title, hasUnread(id), userName != null, threads = threads(id),
            direct = direct, handle = peer?.text("user_name")?.takeIf { it.isNotBlank() }?.let { "@" + it.removePrefix("@") },
            avatar = peer?.let { timelineAvatarUrl(apiBaseUrl, it) }, groupDm = groupDm,
            isPrivate = row.flag("is_private"), encrypted = row.flag("encrypted"))
    }
    val activeById = active.associateBy { it.text("id") }
    val unpinned = active.filterNot { it.text("id") in pins }
    val hasSelfDm = active.any {
        it.flag("is_dm") && (it.text("channel_name") == "dm:$userId:$userId" || it.text("channel_name") == "edm:$userId:$userId")
    }
    val selfDmRow = if (includeSelfDmRow && !hasSelfDm) {
        val me = users[userId]
        val name = me?.let(::author)?.takeIf { it.isNotBlank() }
        listOf(ChannelItem(SelfDmPendingId, name?.let { translate("dms.selfName").replace("{{name}}", it) } ?: translate("dms.selfNotes"),
            direct = true, isUserName = name != null, handle = me?.text("user_name")?.takeIf { it.isNotBlank() }?.let { "@" + it.removePrefix("@") },
            avatar = me?.let { timelineAvatarUrl(apiBaseUrl, it) }, isPrivate = true))
    } else emptyList()
    return listOf(
        ChannelSection(translate("channelPins.title"), pins.mapNotNull(activeById::get).map(::item), ChannelSectionKind.Pinned),
        ChannelSection(translate("members.joined"), unpinned.filterNot { it.flag("is_dm") }.map(::item)),
        ChannelSection(translate("dms.title"), selfDmRow + unpinned.filter { it.flag("is_dm") }.map(::item), ChannelSectionKind.DirectMessages),
    )
}

internal fun shareChannelAvailable(channel: Row, members: List<Row>, userId: String): Boolean =
    !channel.present("deleted_at") && !channel.present("archive_at") &&
        members.any { it.text("channel_id") == channel.text("id") && it.text("user_id") == userId }

/**
 * 指定した相手（自分自身を含む）との既存の平文 1 対 1 DM があり、暗号化 DM がまだないか。
 * 新規 DM 画面で暗号化を選んだとき、既存 DM の暗号化切替を確認する判定に使う。
 */
internal fun hasExistingPlainOneToOneDm(channels: List<Row>, userId: String, targetId: String): Boolean {
    val (a, b) = if (userId < targetId) userId to targetId else targetId to userId
    val plainName = "dm:$a:$b"
    val encName = "edm:$a:$b"
    var hasPlain = false
    for (channel in channels) {
        if (!channel.flag("is_dm") || channel.present("deleted_at")) continue
        val name = channel.text("channel_name")
        if (name == encName || (name == plainName && channel.flag("encrypted"))) return false
        if (name == plainName && !channel.flag("encrypted")) hasPlain = true
    }
    return hasPlain
}

@Composable
internal fun IncomingShareSheet(
    language: String?, incoming: IncomingShare, destinations: List<ChannelSection>, dark: Boolean, busy: Boolean,
    error: String?, cancel: () -> Unit, allowCancelWhileBusy: Boolean = false,
    state: ShareDestinationListState, allowSelection: Boolean = true, select: (String?) -> Unit,
) {
    val colors = AndroidColors(dark)
    val resolver = LocalContext.current.contentResolver
    ShareDestinationSheet(language, incoming.text, incoming.images.size, destinations, colors, busy, error, cancel, preview = {
        LazyRow(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
            itemsIndexed(incoming.images, key = { _, uri -> uri.toString() }) { index, uri ->
                val thumbnail by produceState<ImageBitmap?>(null, uri) {
                    value = withContext(Dispatchers.IO) {
                        try { resolver.shareThumbnail(uri)?.asImageBitmap() }
                        catch (e: CancellationException) { throw e }
                        catch (_: Exception) { null }
                    }
                }
                val label = androidLabel("android.share.imageNumber", "画像 ${index + 1}", "number" to (index + 1).toString())
                Box(Modifier.size(64.dp), contentAlignment = Alignment.Center) {
                    val bitmap = thumbnail
                    if (bitmap == null) Text(label, color = colors.secondary)
                    else Image(bitmap, label, Modifier.fillMaxSize(), contentScale = ContentScale.Crop)
                }
            }
        }
    }, allowCancelWhileBusy = allowCancelWhileBusy, state = state, allowSelection = allowSelection, select = select)
}
