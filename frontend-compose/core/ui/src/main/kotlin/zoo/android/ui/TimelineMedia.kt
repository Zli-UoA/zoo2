package zoo.android.ui

import androidx.compose.ui.semantics.selected
import androidx.compose.foundation.border
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.indication
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyRow
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.ripple
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.SideEffect
import androidx.compose.runtime.compositionLocalOf
import androidx.compose.runtime.derivedStateOf
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.mutableStateMapOf
import androidx.compose.runtime.setValue
import androidx.compose.runtime.produceState
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.snapshotFlow
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.runtime.structuralEqualityPolicy
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.DpSize
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.collectLatest
import kotlinx.coroutines.flow.first
import zoo.ChannelLinkTarget
import kotlinx.coroutines.withContext

enum class TimelineMediaKind { Image, Video }

data class TimelineMediaSelection(
    val items: List<TimelineMedia>, val initialPage: Int, val searchTarget: ChannelLinkTarget? = null,
) {
    val selected get() = items[initialPage]
}

fun selectMediaPreview(items: List<TimelineMedia>, key: String): TimelineMediaSelection? {
    val selected = items.firstOrNull { it.key == key } ?: return null
    val pages = if (selected.kind == TimelineMediaKind.Image) items.filter { it.kind == TimelineMediaKind.Image }
        else listOf(selected)
    return TimelineMediaSelection(pages, pages.indexOf(selected))
}

data class TimelineMedia(
    val key: String, val name: String, val kind: TimelineMediaKind, val sensitive: Boolean = false,
    val url: String? = null, val attachmentId: String? = null, val previewUrl: String? = null,
    val imageAspectRatio: Float? = null, val blurhash: String? = null,
    val thumbnailUrl: String? = null, val useThumbnail: Boolean = true, val description: String? = null,
    val localImage: ImageBitmap? = null,
    val cachedPublicUrls: List<String> = emptyList(),
)

data class TimelineQuote(
    val uri: String, val postId: String?, val author: String, val body: String, val media: List<TimelineMedia>,
    val emoji: Map<String, TimelineMedia> = emptyMap(),
    val avatar: String? = null,
    val local: Boolean = false,
    val handle: String? = null,
    val authorEmojis: Map<String, TimelineMedia> = emptyMap(),
    val dateTime: String = "",
    val remoteHost: String? = null,
) {
    val canOpen: Boolean get() = postId != null || !local
}

val LocalKitchenReactionImage = staticCompositionLocalOf<suspend (String) -> String?> { { null } }

val LocalTimelineImage = staticCompositionLocalOf<suspend (TimelineMedia) -> ImageBitmap?> { { null } }

val LocalTimelineImageWithPreview =
    staticCompositionLocalOf<(suspend (TimelineMedia, (ImageBitmap) -> Unit) -> ImageBitmap?)?> { null }

val LocalAttachmentImageDenied = staticCompositionLocalOf<(String) -> Boolean> { { false } }

val LocalCachedTimelineImage = staticCompositionLocalOf<(TimelineMedia) -> ImageBitmap?> { { null } }

val LocalTimelineImageOnline = compositionLocalOf { true }

/** Home rows can be composed for prefetch or a navigation preview before entering the viewport. */
val LocalHomeRowVisible = compositionLocalOf<Boolean?> { null }

@Composable
fun rememberTimelineImage(media: TimelineMedia?, revealed: Boolean = true): ImageBitmap? {
    if (media == null) return null
    media.localImage?.let { return it.takeIf { revealed } }
    val isDenied = LocalAttachmentImageDenied.current
    val denied = media.attachmentId?.let(isDenied) == true
    val cached = LocalCachedTimelineImage.current
    val load = LocalTimelineImage.current
    val loadWithPreview = LocalTimelineImageWithPreview.current
    val retry = LocalTimelineImageRetry.current
    val rowVisible = LocalHomeRowVisible.current != false
    val online = LocalTimelineImageOnline.current
    val initial = remember(media, cached, denied) { if (denied) null else cached(media) }
    val isRevealed = rememberUpdatedState(revealed)
    return key(media, load, loadWithPreview, retry, isDenied) {
        var bitmap by remember { mutableStateOf(initial) }
        var needsAccessReload by remember { mutableStateOf(denied) }
        LaunchedEffect(rowVisible, online) {
            val attachmentId = media.attachmentId
            val recheckAccess = rowVisible && online && attachmentId?.let(isDenied) == true
            if (recheckAccess) {
                needsAccessReload = true
                bitmap = null
                // 権限の確認で拒否状態が解除されても、進行中の画像取得は続ける。
                val loaded = load(media)
                bitmap = loaded?.takeUnless { isDenied(attachmentId) }
            }
            var first = true
            snapshotFlow { attachmentId?.let(isDenied) == true }.collectLatest { blocked ->
                val opening = first
                first = false
                if (blocked) {
                    needsAccessReload = true
                    bitmap = null
                    return@collectLatest
                }
                if (!rowVisible) return@collectLatest
                if (opening && recheckAccess) return@collectLatest
                if (opening && bitmap != null && media.attachmentId == null) return@collectLatest

                val prefetching = !isRevealed.value
                val loaded = if (opening && !needsAccessReload && loadWithPreview != null) {
                    loadWithPreview(media) { bitmap = it }
                } else load(media)
                bitmap = if (media.attachmentId?.let(isDenied) == true) null else loaded ?: bitmap
                if (prefetching && bitmap == null) {
                    snapshotFlow { isRevealed.value }.first { it }
                    bitmap = retry(media)
                }
            }
        }
        (bitmap ?: initial.takeUnless { needsAccessReload }).takeUnless { denied }
    }
}

/**
 * 名前のない添付・メディアの表示名（読み込み中の表示と TalkBack の説明）を表示言語で返す。
 * 日本語の既定値は持たせない。timelinePostMedia などは呼び出し側にこれを必ず渡させる。
 */
fun translatedTimelineMediaName(kind: TimelineMediaKind, t: (String) -> String): String =
    t(if (kind == TimelineMediaKind.Video) "android.media.video" else "home.image")

/** Android の `BitmapFactory` がデコードできない画像。インラインにせず、一般の添付として開く・保存する導線に回す。 */
private val undecodableImageTypes = setOf("image/svg+xml", "image/tiff", "image/x-tiff")

fun timelineMediaKind(mimeType: String): TimelineMediaKind? {
    val type = mimeType.substringBefore(';').trim().lowercase()
    return when (type.substringBefore('/')) {
        "image" -> if (type in undecodableImageTypes) null else TimelineMediaKind.Image
        "video" -> TimelineMediaKind.Video
        else -> null
    }
}

/** 定型文の `{{name}}` に入れる目印。利用者の名前に現れない私用領域の文字にする。 */
internal const val repostNameMark = "\uE000"

/**
 * リノートした人の表示。[template] は `{{name}}` に [repostNameMark] を入れて訳した定型文で、目印の位置に [actor] を
 * 太字で入れる。名前を訳文から探さないので、名前が定型文の語（英語の by など）と同じでも、入れた名前だけを太字にする。
 */
internal fun repostAttributionLabel(template: String, actor: String): androidx.compose.ui.text.AnnotatedString =
    androidx.compose.ui.text.buildAnnotatedString {
        val text = template.ifBlank { repostNameMark }
        val at = text.indexOf(repostNameMark)
        if (at < 0) append(text) else {
            append(text.substring(0, at))
            pushStyle(androidx.compose.ui.text.SpanStyle(fontWeight = androidx.compose.ui.text.font.FontWeight.Bold))
            append(actor)
            pop()
            append(text.substring(at + repostNameMark.length).replace(repostNameMark, actor))
        }
    }

@Composable
internal fun RepostAttribution(actor: String, avatar: String?, colors: AndroidColors) {
    Row(Modifier.fillMaxWidth().padding(bottom = 4.dp), verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(5.dp)) {
        UiGlyph(UiIcon.Repost, colors.renote, 16.dp)
        val bitmap = timelineIcon(avatar)
        Box(Modifier.size(18.dp).clip(CircleShape).background(colors.renote.copy(alpha = .12f)),
            contentAlignment = Alignment.Center) {
            if (bitmap == null) UiGlyph(UiIcon.Person, colors.renote, 14.dp)
            else Image(bitmap, null, Modifier.fillMaxSize(), contentScale = ContentScale.Crop)
        }
        // 名前の代わりに目印を入れて訳し、目印の位置で定型文を分ける（翻訳によって名前の位置が変わる）。
        val template = androidLabel("home.repostedBy", "${repostNameMark}さんがリノート", "name" to repostNameMark)
        val label = repostAttributionLabel(template, actor)
        Text(label, color = colors.renote, fontSize = 13.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
    }
}

@Composable
fun QuoteHeader(
    author: String, avatar: String?, authorEmojis: Map<String, TimelineMedia>, dateTime: String,
    colors: AndroidColors, handle: String? = null, fallback: String = "", trailing: (@Composable () -> Unit)? = null,
) {
    val spacing = Arrangement.spacedBy(QuoteHeaderDesign.gap)
    Row(Modifier.fillMaxWidth().heightIn(min = QuoteHeaderDesign.minHeight),
        verticalAlignment = Alignment.CenterVertically, horizontalArrangement = spacing) {
        if (author.isNotBlank()) TimelineAvatar(author, avatar, colors, QuoteHeaderDesign.avatar)
        BoxWithConstraints(Modifier.weight(1f)) {
            val nameWidth = if (handle == null) maxWidth else maxWidth * QuoteHeaderDesign.nameFraction
            Row(horizontalArrangement = spacing) {
                DisplayName(author.ifBlank { fallback }, authorEmojis, Modifier.widthIn(max = nameWidth).alignByBaseline(),
                    colors.foreground, entryTextSize, AndroidWeights.entryAuthor, maxLines = 1)
                if (handle != null) {
                    Text(handle, Modifier.alignByBaseline(), color = colors.secondary, fontSize = metadataTextSize,
                        maxLines = 1, overflow = TextOverflow.Ellipsis)
                }
            }
        }
        if (dateTime.isNotBlank()) Text(dateTime, color = colors.secondary, fontSize = metadataTextSize, maxLines = 1)
        trailing?.invoke()
    }
}

@Composable
internal fun TimelineQuoteCard(
    quote: TimelineQuote, colors: AndroidColors, open: () -> Unit, openMedia: (TimelineMedia) -> Unit,
) {
    val shape = RoundedCornerShape(12.dp)
    Column(Modifier.fillMaxWidth().padding(top = 6.dp).clip(shape).background(colors.background)
        .border(1.dp, colors.inputBoundary, shape).padding(horizontal = 12.dp, vertical = 8.dp)) {
        if (quote.postId == null) {
            Text(androidLabel("home.quoteUnavailable", "引用元の投稿を表示できません"), color = colors.secondary)
            if (quote.canOpen) {
                TextAction(androidLabel("home.openQuotedPost", "引用元を開く"), colors,
                    icon = UiIcon.External, style = TextActionStyle.Plain, click = open)
            }
            return@Column
        }
        val quoteFrame = Modifier.heightIn(min = AndroidControlSize.target)
        val quoteLink = quoteFrame.clickable(role = Role.Button, onClick = open)
        val openPostLabel = androidLabel("android.post.open", "投稿を開く")
        Column(Modifier.fillMaxWidth().then(quoteLink), verticalArrangement = Arrangement.spacedBy(3.dp)) {
            QuoteHeader(quote.author, quote.avatar, quote.authorEmojis, quote.dateTime, colors, quote.handle,
                fallback = if (quote.author.isBlank()) android.net.Uri.parse(quote.uri).host ?: openPostLabel else "")
            if (quote.body.isNotBlank()) EntryBody(quote.body, colors.foreground, entryTextSize, quote.emoji,
                mentionColors = colors, maxLines = 4, remoteHost = quote.remoteHost)
        }
        TimelineMediaGroup(quote.media, colors, apub = true, open = openMedia)
    }
}

private val TimelineMedia.aspect: Float
    get() = imageAspectRatio?.takeIf { it.isFinite() && it > 0f } ?: 4f / 3f

@Composable
fun TimelineMediaGroup(
    media: List<TimelineMedia>, colors: AndroidColors, apub: Boolean,
    showSensitiveToggle: Boolean = true, open: ((TimelineMedia) -> Unit)?,
) {
    if (media.isEmpty()) return
    Column {
        var start = 0
        while (start < media.size) {
            val first = media[start]
            if (first.kind == TimelineMediaKind.Video) {
                key(first.key) { TimelineMediaTile(first, colors, open?.let { { it(first) } }) }
                start++
            } else {
                var end = start + 1
                while (end < media.size && media[end].kind == TimelineMediaKind.Image) end++
                val images = media.subList(start, end)
                key(first.key) {
                    if (apub) ApubImageGrid(images, colors, open)
                    else ChannelImageStrip(images, colors, showSensitiveToggle, open)
                }
                start = end
            }
        }
    }
}

@Composable
private fun ApubImageGrid(images: List<TimelineMedia>, colors: AndroidColors, open: ((TimelineMedia) -> Unit)?) {
    val single = images.singleOrNull()
    // Keep the Home frame stable once it has been placed, including after a disk cache miss.
    val fixedFrame = LocalHomeRowVisible.current != null
    val cachedImage = LocalCachedTimelineImage.current
    val knownRatio = remember(single, cachedImage.takeUnless { fixedFrame }, fixedFrame) {
        single?.imageAspectRatio ?: single?.takeUnless { it.sensitive }?.let { media ->
            (media.localImage ?: cachedImage(media))?.let { it.width.toFloat() / it.height }
        }
    }
    var decodedRatio by remember(single) { mutableStateOf<Float?>(null) }
    val imageRatio = knownRatio ?: decodedRatio
    ApubPhotoGrid(images.size, imageRatio, Modifier.padding(top = 6.dp).testTag("apub-image-grid")) { index, frame ->
        val image = images[index]
        key(image.key) {
            MediaFrame(image, colors, frame,
                contentScale = if (single != null && imageRatio == null) ContentScale.Fit else ContentScale.Crop,
                onImageRatio = if (single != null && knownRatio == null && !fixedFrame && !image.sensitive) ({ decodedRatio = it }) else null,
                more = if (index == 3) images.size - 4 else 0,
                open = open?.let { { it(image) } })
        }
    }
}

/** 写真の縦横比と組み方を、投稿表示と投稿前のプレビューで共有する。 */
@Composable
fun ApubPhotoGrid(
    count: Int,
    singleRatio: Float?,
    modifier: Modifier = Modifier,
    tile: @Composable (Int, Modifier) -> Unit,
) {
    val ratio = if (count == 1) (singleRatio?.takeIf { it.isFinite() && it > 0f } ?: 4f / 3f)
        .coerceIn(3f / 4f, 16f / 9f) else 16f / 9f
    val gap = 2.dp
    Box(modifier.fillMaxWidth().aspectRatio(ratio).clip(RoundedCornerShape(8.dp))) {
        if (count == 1) {
            tile(0, Modifier.matchParentSize())
        } else {
            Row(Modifier.matchParentSize(), horizontalArrangement = Arrangement.spacedBy(gap)) {
                val columns = when (count) {
                    2 -> listOf(listOf(0), listOf(1))
                    3 -> listOf(listOf(0), listOf(1, 2))
                    else -> listOf(listOf(0, 2), listOf(1, 3))
                }
                columns.forEach { column ->
                    Column(Modifier.weight(1f).fillMaxHeight(), verticalArrangement = Arrangement.spacedBy(gap)) {
                        column.forEach { index -> tile(index, Modifier.weight(1f).fillMaxWidth()) }
                    }
                }
            }
        }
    }
}

@Composable
private fun ChannelImageStrip(
    images: List<TimelineMedia>, colors: AndroidColors, showSensitiveToggle: Boolean, open: ((TimelineMedia) -> Unit)?,
) {
    val cachedImage = LocalCachedTimelineImage.current
    val decodedRatios = remember(images, cachedImage) {
        mutableStateMapOf<String, Float>().apply {
            images.filter { it.imageAspectRatio == null && !it.sensitive }.forEach { media ->
                cachedImage(media)?.let { put(media.key, it.width.toFloat() / it.height) }
            }
        }
    }
    BoxWithConstraints(Modifier.fillMaxWidth().padding(top = 6.dp)) {
        val single = images.size == 1
        val limitWidth = if (single) maxWidth else (maxWidth - 24.dp).coerceAtLeast(maxWidth / 2)
        val limitHeight = if (single) 220.dp else 160.dp
        val sizes by remember(images, decodedRatios, limitWidth, limitHeight) {
            derivedStateOf(structuralEqualityPolicy()) {
                images.associate { image ->
                    val ratio = image.imageAspectRatio ?: decodedRatios[image.key] ?: image.aspect
                    val height = (limitWidth / ratio).coerceAtMost(limitHeight)
                    val minimum = if (image.sensitive) AndroidControlSize.target + 8.dp else 0.dp
                    image.key to DpSize(
                        (height * ratio).coerceAtLeast(minimum).coerceAtMost(limitWidth),
                        height.coerceAtLeast(minimum),
                    )
                }
            }
        }
        val tile: @Composable (TimelineMedia) -> Unit = { image ->
            val size = sizes.getValue(image.key)
            MediaFrame(
                image, colors, Modifier.size(size.width, size.height).clip(RoundedCornerShape(8.dp)),
                contentScale = ContentScale.Fit, imageAlignment = Alignment.TopStart,
                onImageRatio = if (image.imageAspectRatio == null && !image.sensitive) {
                    { ratio ->
                        if ((decodedRatios[image.key] ?: image.aspect) != ratio) decodedRatios[image.key] = ratio
                    }
                } else null,
                showSensitiveToggle = showSensitiveToggle,
                open = open?.let { { it(image) } },
            )
        }
        if (single) tile(images.first())
        else LazyRow(Modifier.fillMaxWidth().height(sizes.values.maxOf { it.height }).testTag("channel-image-strip"),
            horizontalArrangement = Arrangement.spacedBy(6.dp)) {
            items(images, key = { it.key }) { tile(it) }
        }
    }
}

@Composable
fun TimelineMediaTile(media: TimelineMedia, colors: AndroidColors, open: (() -> Unit)?) {
    val video = media.kind == TimelineMediaKind.Video
    if (video && !media.sensitive) {
        Row(Modifier.fillMaxWidth().padding(top = 6.dp).clip(RoundedCornerShape(8.dp))
            .background(colors.inputSurface)
            .then(if (open == null) Modifier else Modifier.clickable(role = Role.Button, onClick = open))
            .heightIn(min = AndroidControlSize.target).padding(horizontal = 10.dp),
            verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            UiGlyph(UiIcon.Play, colors.secondary, AndroidControlSize.inlineIcon)
            Text(androidLabel("android.media.playVideo", "動画を再生"), color = colors.foreground, fontSize = 14.sp)
        }
        return
    }
    BoxWithConstraints(Modifier.fillMaxWidth().padding(top = 6.dp).clip(RoundedCornerShape(8.dp))) {
        val ratio = media.aspect.coerceIn(0.85f, 2.4f)
        MediaFrame(media, colors,
            Modifier.fillMaxWidth().height((maxWidth / ratio).coerceIn(AndroidControlSize.target, 220.dp)), open = open)
    }
}

@Composable
fun rememberMediaBlurHash(hash: String?): ImageBitmap? = if (hash != null) key(hash) {
    produceState<ImageBitmap?>(null) {
        value = withContext(Dispatchers.Default) { decodeBlurHash(hash) }
    }.value
} else null

@Composable
private fun MediaFrame(
    media: TimelineMedia, colors: AndroidColors, modifier: Modifier,
    contentScale: ContentScale = ContentScale.Crop, more: Int = 0, imageAlignment: Alignment = Alignment.Center,
    onImageRatio: ((Float) -> Unit)? = null, showSensitiveToggle: Boolean = true, open: (() -> Unit)?,
) {
    val video = media.kind == TimelineMediaKind.Video
    var revealed by remember(media.key, media.url, media.previewUrl, media.sensitive) { mutableStateOf(false) }
    val hidden = media.sensitive && !revealed
    val loaded = rememberTimelineImage(media.takeUnless { video }, revealed = !hidden)
    val bitmap = loaded.takeUnless { hidden }
    if (bitmap != null && onImageRatio != null) {
        val ratio = remember(bitmap) { bitmap.width.toFloat() / bitmap.height }
        SideEffect { onImageRatio(ratio) }
    }
    val denied = media.attachmentId?.let(LocalAttachmentImageDenied.current) == true
    val placeholder = rememberMediaBlurHash(media.blurhash.takeIf { bitmap == null && !denied })
    val showLabel = if (video) androidLabel("attachments.showSensitiveVideo", "動画を表示") else androidLabel("attachments.showSensitive", "画像を表示")
    val hideLabel = if (video) androidLabel("attachments.hideSensitiveVideo", "動画を隠す") else androidLabel("attachments.hideSensitive", "画像を隠す")
    val playLabel = androidLabel("attachments.play", "再生")
    val origins = LocalImageMotionOrigin.current
    val origin = if (origins != null && !video && open != null) rememberMotionOrigin() else null
    Box(modifier.background(colors.inputSurface)) {
        val action = if (open == null) Modifier else Modifier.clickable(
            role = Role.Button, onClickLabel = showLabel.takeIf { hidden },
            onClick = {
                if (hidden) revealed = true
                else {
                    origins?.capture(media, origin?.takeIf { !denied && bitmap != null }?.let {
                        ImageMotionOrigin.Source(it, contentScale, imageAlignment)
                    })
                    open()
                }
            },
        )
        Box(Modifier.matchParentSize().then(origin?.modifier ?: Modifier).then(action), contentAlignment = Alignment.Center) {
            when {
                bitmap != null -> Image(bitmap, media.description ?: media.name, Modifier.matchParentSize().then(origin?.thumbnailVisibility ?: Modifier),
                    alignment = imageAlignment, contentScale = contentScale)
                placeholder != null -> Image(placeholder, (media.description ?: media.name).takeUnless { hidden }, Modifier.matchParentSize().testTag("media-blurhash"),
                    contentScale = ContentScale.FillBounds)
                hidden && !showSensitiveToggle -> Text(showLabel, color = colors.foreground, fontSize = 14.sp)
                !hidden && !video -> Text(media.name, Modifier.padding(horizontal = 10.dp), color = colors.foreground,
                    fontSize = 14.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
            }
            if (video && !hidden) {
                Box(Modifier.semantics { contentDescription = playLabel }) {
                    UiGlyph(UiIcon.Play, colors.foreground)
                }
            }
        }
        if (more > 0) {
            Box(Modifier.matchParentSize().background(Color.Black.copy(alpha = 0.55f)),
                contentAlignment = Alignment.Center) {
                Text("+$more", color = Color.White, fontSize = 24.sp, fontWeight = AndroidWeights.emphasis)
            }
        }
        if (media.sensitive && (showSensitiveToggle || !hidden)) {
            UiIconButton(
                when {
                    !showSensitiveToggle -> UiIcon.Close
                    hidden -> UiIcon.Eye
                    else -> UiIcon.EyeOff
                },
                if (hidden) showLabel else hideLabel,
                Color.White, { revealed = hidden }, fill = Color.Black.copy(alpha = 0.65f),
                modifier = Modifier.align(Alignment.TopEnd).padding(4.dp),
            )
        }
    }
}

data class TimelineReaction(
    val value: String, val label: String, val count: String, val selected: Boolean,
    val image: String? = null, val imageId: String? = null, val canToggle: Boolean = true,
)

@Composable
fun cachedTimelineIcon(url: String?): ImageBitmap? =
    url?.takeIf { it.startsWith("https://", ignoreCase = true) }
        ?.let { LocalCachedTimelineImage.current(TimelineMedia(it, "", TimelineMediaKind.Image, url = it)) }

@Composable
private fun timelineIcon(url: String?): ImageBitmap? =
    rememberTimelineImage(url?.let { TimelineMedia(it, "", TimelineMediaKind.Image, url = it) })

@Composable
fun TimelineAvatar(
    author: String, url: String?, colors: AndroidColors, size: Dp = AndroidControlSize.timelineAvatar, openProfile: (() -> Unit)? = null,
    avatarAlignment: Alignment = Alignment.TopStart,
) {
    val image = timelineIcon(url)
    val imageContent: @Composable () -> Unit = {
        UserAvatar(author, image, Modifier.size(size).then(if (image == null) Modifier else Modifier.testTag("timeline-avatar")),
            colors.background, colors.secondary, 13.sp)
    }
    if (openProfile == null) imageContent()
    else {
        val label = androidLabel("home.openAuthorProfile", "「${author}」のプロフィールを開く", "author" to author)
        val interactions = remember { MutableInteractionSource() }
        Box(Modifier.size(AndroidControlSize.target)
            .clickable(interactions, indication = null, role = Role.Button, onClick = openProfile)
            .semantics { contentDescription = label },
            contentAlignment = avatarAlignment,
        ) {
            Box(Modifier.clip(CircleShape).indication(interactions, ripple(bounded = false))) { imageContent() }
        }
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
internal fun TimelineReactions(
    entry: TimelineItem, colors: AndroidColors, showAdd: Boolean, dispatch: (AndroidUiAction) -> Unit,
) {
    val sending = entry.operationStatus[EntryOperation.React] == EntryOperationStatus.Sending
    // 別の絵文字の追加で既存のボタンを作り直さず、タップ時には最新の投稿を渡す。
    val currentEntry by rememberUpdatedState(entry)
    val currentDispatch by rememberUpdatedState(dispatch)
    FlowRow(
        Modifier.fillMaxWidth().padding(top = 6.dp),
        horizontalArrangement = Arrangement.spacedBy(6.dp),
        verticalArrangement = Arrangement.spacedBy(4.dp),
    ) {
        entry.reactions.forEach { reaction ->
            val chip = if (reaction.canToggle && (!entry.canReact || sending)) reaction.copy(canToggle = false) else reaction
            key(reaction.value, reaction.imageId) {
                TimelineReactionChip(chip, colors) {
                    currentDispatch(AndroidUiAction.ActOnEntry(currentEntry, EntryOperation.React, reaction.value, reaction.imageId, removeReaction = reaction.selected))
                }
            }
        }
        if (showAdd && entry.canReact) {
            val label = androidLabel("reactions.add", "リアクションを追加")
            Box(
                Modifier.size(width = 38.dp, height = 32.dp).clip(ReactionShape)
                    .border(1.dp, colors.inputBoundary, ReactionShape)
                    .clickable(enabled = !sending, role = Role.Button) { dispatch(AndroidUiAction.ActOnEntry(entry, EntryOperation.React)) }
                    .semantics { contentDescription = label },
                contentAlignment = Alignment.Center,
            ) {
                UiGlyph(UiIcon.AddReaction, colors.foreground, 20.dp)
            }
        }
    }
}

private val ReactionShape = RoundedCornerShape(9.dp)

@Composable
internal fun TimelineReactionChip(reaction: TimelineReaction, colors: AndroidColors, toggle: () -> Unit) {
    val kitchen = LocalKitchenReactionImage.current
    val rowVisible = LocalHomeRowVisible.current != false
    val url = if (reaction.image == null && reaction.value.startsWith("kitchen:")) {
        key(reaction.value, kitchen) {
            produceState<String?>(null, rowVisible) {
                if (rowVisible && value == null) value = kitchen(reaction.value)
            }.value
        }
    } else reaction.image
    val image = timelineIcon(url)
    Row(
        Modifier.alpha(if (reaction.canToggle) 1f else 0.55f).heightIn(min = 32.dp)
            .clip(ReactionShape)
            .selectionBackground(reaction.selected, colors.headerLight, colors.reactionUnselectedSurface)
            .border(1.dp, if (reaction.selected) colors.reactionSelectedBoundary else colors.inputBoundary, ReactionShape)
            .semantics { selected = reaction.selected }
            .clickable(enabled = reaction.canToggle, role = Role.Button, onClick = toggle).padding(horizontal = 10.dp, vertical = 4.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        if (image == null) Text(reaction.label, color = colors.foreground, fontSize = 18.sp, maxLines = 1, overflow = TextOverflow.Ellipsis, modifier = Modifier.widthIn(max = 112.dp))
        else Image(image, contentDescription = reaction.label, Modifier.size(18.dp), contentScale = ContentScale.Fit)
        Text(reaction.count, color = colors.foreground, fontSize = 13.sp, fontWeight = AndroidWeights.emphasis)
    }
}
