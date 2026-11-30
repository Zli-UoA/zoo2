package zoo

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.Image
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.text.InlineTextContent
import androidx.compose.foundation.text.appendInlineContent
import androidx.compose.material3.MaterialTheme
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.text.*
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.*
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.flow.collect

@Composable
fun ActivityPubEmoji(
    emoji: Row,
    size: Dp = 20.dp,
    modifier: Modifier = Modifier,
    onFailure: (() -> Unit)? = null,
) {
    val app = LocalApp.current
    val id = emoji.text("image_id")
    var failed by remember(id) { mutableStateOf(!emoji.flag("local") && !Regex("^[a-f0-9]{64}$").matches(id)) }
    var bitmap by remember(id) { mutableStateOf<androidx.compose.ui.graphics.ImageBitmap?>(null) }
    LaunchedEffect(id) {
        if (!failed)
            try {
                val url = if (emoji.flag("local")) {
                    emoji.text("url").let { if (it.startsWith("/")) endpoint(app.config.apiBaseUrl, it) else it }
                } else endpoint(app.config.apiBaseUrl, "/api/activitypub/emoji-images/$id")
                bitmap = app.imageBitmap(url)
            } catch (e: CancellationException) {
                throw e
            } catch (_: Exception) {
                failed = true
                onFailure?.invoke()
            }
        else onFailure?.invoke()
    }
    val slot = modifier.height(size).width(size * emojiRatio(emoji))
    if (failed) Text(emoji.text("name"), modifier.heightIn(min = size), maxLines = 1)
    else
        bitmap?.let { Image(it, emoji.text("name"), slot) }
            ?: Box(slot)
}

internal val LocalActivityPubEmojis = staticCompositionLocalOf<List<Row>> { emptyList() }

@Composable
fun ActivityPubContent(text: String, emojis: List<Row>? = null, modifier: Modifier = Modifier,
    textStyle: TextStyle = TextStyle.Default, maxLines: Int = Int.MAX_VALUE) {
    CompositionLocalProvider(LocalActivityPubEmojis provides emojis.orEmpty(), LocalJoinedEmojis provides emojis,
        LocalMfmStyle provides LocalMfmStyle.current.merge(textStyle)) {
        Box(modifier) { RichText(text, maxLines = maxLines) }
    }
}

@Composable
fun ActivityPubText(
    text: String,
    emojis: List<Row> = emptyList(),
    modifier: Modifier = Modifier,
    textStyle: TextStyle? = null,
    maxLines: Int = Int.MAX_VALUE,
) {
    val fonts = LocalFonts.current
    val style = MaterialTheme.typography.bodyMedium.merge(LocalMfmStyle.current).merge(textStyle)
    val density = LocalDensity.current
    val size = with(density) { (if (style.fontSize.isSp) style.fontSize else 14.sp).toDp() * 1.3f }
    val parts = mutableMapOf<String, Row>()
    val annotated = buildAnnotatedString {
        var cursor = 0
        Regex(":[A-Za-z0-9_+\\-]+:").findAll(text).forEach { match ->
            append(fontText(text.substring(cursor, match.range.first), fonts, style.fontWeight))
            val emoji = emojis.find { it.text("name") == match.value }
            if (
                emoji == null ||
                    (!emoji.flag("local") && !Regex("^[a-f0-9]{64}$").matches(emoji.text("image_id")))
            )
                append(fontText(match.value, fonts, style.fontWeight))
            else {
                val key = "ap-${parts.size}"
                parts[key] = emoji
                appendInlineContent(key, match.value)
            }
            cursor = match.range.last + 1
        }
        append(fontText(text.substring(cursor), fonts, style.fontWeight))
    }
    androidx.compose.material3.Text(
        annotated,
        modifier,
        color =
            style.color.takeIf { it != Color.Unspecified }
                ?: MaterialTheme.colorScheme.onBackground,
        style = style,
        maxLines = maxLines,
        overflow = TextOverflow.Ellipsis,
        inlineContent =
            parts.mapValues { (_, emoji) ->
                InlineTextContent(
                    Placeholder((1.3f * emojiRatio(emoji)).em, 1.3.em, PlaceholderVerticalAlign.TextCenter)
                ) {
                    ActivityPubEmoji(
                        emoji,
                        size,
                    )
                }
            },
    )
}

@Composable
fun FederatedAccount(
    userName: String,
    actorId: String,
    remote: Boolean = false,
    modifier: Modifier = Modifier,
) {
    val host =
        if (remote)
            try {
                publicUrl(actorId)?.host ?: userName.substringAfterLast('@', "")
            } catch (_: Exception) {
                userName.substringAfterLast('@', "")
            }
        else ""
    val name =
        if (host.isNotEmpty() && userName.endsWith("@$host")) userName.removeSuffix("@$host")
        else userName
    val colors = MaterialTheme.colorScheme
    val fonts = LocalFonts.current
    androidx.compose.material3.Text(
        buildAnnotatedString {
            withStyle(SpanStyle(color = colors.onBackground)) { append(fontText("@$name", fonts)) }
            if (host.isNotEmpty())
                withStyle(SpanStyle(color = colors.onSurfaceVariant)) {
                    append(fontText("@$host", fonts))
                }
        },
        modifier,
        style = MaterialTheme.typography.bodySmall,
    )
}

internal fun Row.homeRows(key: String): List<Row> =
    (get(key) as? kotlinx.serialization.json.JsonArray)?.mapNotNull { it as? Row }.orEmpty()

/** Remote images always use the server cache; malformed IDs keep the ordinary initials. */
@Composable
fun ActivityPubAvatar(avatar: Row?, name: String, modifier: Modifier = Modifier, size: Dp = 32.dp) {
    val app = LocalApp.current
    val id = avatar?.text("image_id").orEmpty()
    val valid = Regex("^[a-f0-9]{64}$").matches(id)
    var bitmap by remember(id) { mutableStateOf<androidx.compose.ui.graphics.ImageBitmap?>(null) }
    var loading by remember(id) { mutableStateOf(valid) }
    LaunchedEffect(id) {
        if (valid)
            try {
                val bytes =
                    app.image(endpoint(app.config.apiBaseUrl, "/api/activitypub/emoji-images/$id"))
                app.platform.imageFrames(bytes).collect {
                    bitmap = it
                    loading = false
                }
            } catch (e: CancellationException) {
                throw e
            } catch (_: Exception) {
                loading = false
            }
    }
    Box(
        modifier
            .size(size)
            .clip(androidx.compose.foundation.shape.CircleShape)
            .then(
                webControlModifier("img", busy = loading, attributes = mapOf("aria-label" to name))
            )
    ) {
        if (bitmap != null)
            Image(
                bitmap!!,
                null,
                Modifier.fillMaxSize(),
                contentScale = androidx.compose.ui.layout.ContentScale.Crop,
            )
        else Avatar(obj("display_name" to name), size = size)
    }
}

/** Both authenticated timelines and public profiles use the same image proxy paths. */
@Composable
fun HomeMedia(media: List<Row>) {
    Column(Modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(8.dp)) {
        media.forEach { item ->
            val path = homeMediaPath(item)
            val blurhash = item.text("blurhash")
            if (path != null || remember(blurhash) { decodeBlurhash(blurhash) != null })
                HomeMediaImage(item, path, Modifier.fillMaxWidth())
            else if (item.text("url").startsWith("https://") && hasMediaPreview(item.text("media_type"), item.text("name"))) HomeDocumentMedia(item)
        }
    }
}

internal fun homeMediaPath(item: Row): String? {
    val id = item.text("image_id")
    return if (Regex("^[a-f0-9]{64}$").matches(id)) "/api/activitypub/media-images/$id"
    else item.text("url").takeIf { Regex("^/api/home/images/[a-f0-9-]+$").matches(it) }
}

@Composable
private fun HomeMediaImage(item: Row, path: String?, modifier: Modifier) {
    val app = LocalApp.current
    val url = path?.let { endpoint(app.config.apiBaseUrl, it) }
    val label = item.text("name").ifEmpty { app.t("home.image") }
    var revealed by remember(url ?: item, item.flag("is_sensitive")) { mutableStateOf(false) }
    BoxWithConstraints(modifier) {
        val frameModifier = Modifier.fillMaxWidth().height(constrainedImageHeight(maxWidth, item, 320.dp))
            .clip(androidx.compose.foundation.shape.RoundedCornerShape(8.dp))
            .background(MaterialTheme.colorScheme.surfaceVariant)
        if (item.flag("is_sensitive") && !revealed) {
            SensitiveImagePlaceholder(app, item, frameModifier) { revealed = true }
        } else {
            var bitmap by remember(app, url) { mutableStateOf<androidx.compose.ui.graphics.ImageBitmap?>(null) }
            var failed by remember(app, url) { mutableStateOf(false) }
            LaunchedEffect(app, url) {
                if (url == null) return@LaunchedEffect
                try {
                    app.platform.imageFrames(app.image(url)).collect { bitmap = it }
                } catch (e: CancellationException) { throw e }
                catch (_: Exception) { failed = true }
            }
            var preview by remember(url ?: item) { mutableStateOf(false) }
            if (preview) MediaPreviewPanel(label, { preview = false }) {
                NativeImagePreview(app, url, label, Modifier.fillMaxWidth().weight(1f), bitmap,
                    item.text("blurhash"), sourceFailed = url == null)
                if (url != null) Button(app.t("attachments.downloadShort")) { app.platform.action("open:$url") }
            }
            Box(frameModifier.clickable(role = Role.Button) { preview = true }) {
                val frame = bitmap
                if (frame != null) Image(frame, label, Modifier.fillMaxSize(), contentScale = androidx.compose.ui.layout.ContentScale.Fit)
                else {
                    BlurhashPlaceholder(item.text("blurhash"), Modifier.fillMaxSize())
                    if (failed) Text(label)
                }
            }
        }
    }
}

@Composable
private fun HomeDocumentMedia(item: Row) {
    val app = LocalApp.current
    var revealed by remember(item) { mutableStateOf(false) }
    var preview by remember(item) { mutableStateOf(false) }
    val label = item.text("name").ifEmpty { item.text("media_type") }
    if (item.flag("is_sensitive") && !revealed) {
        SensitiveImagePlaceholder(app, item, Modifier.fillMaxWidth().height(120.dp)) { revealed = true }
    } else {
        Button(app.t("attachments.preview", "name" to label)) { preview = true }
        if (preview) HomeMediaPanel(app, item.text("url"), label, item.text("media_type")) { preview = false }
    }
}
@Composable
private fun HomeMediaPanel(app: Session, url: String, name: String, type: String, close: () -> Unit) {
    MediaPreviewPanel(name, close) {
        MediaPreviewSurface(app, url, name, type, Modifier.fillMaxWidth().weight(1f))
        Button(app.t("attachments.downloadShort")) { app.platform.action("open:$url") }
    }
}
