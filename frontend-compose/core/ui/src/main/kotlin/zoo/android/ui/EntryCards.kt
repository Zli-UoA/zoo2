package zoo.android.ui

import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Row
import androidx.compose.ui.Alignment
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.semantics.Role
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.aspectRatio
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyListState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.LocalTextStyle
import androidx.compose.material3.ProvideTextStyle
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.SideEffect
import androidx.compose.runtime.derivedStateOf
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.runtime.snapshotFlow
import androidx.compose.runtime.structuralEqualityPolicy
import androidx.compose.ui.Modifier
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.TextUnit
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import kotlinx.coroutines.flow.collectLatest

data class EntryCardField(
    val title: String, val value: String, val code: Boolean = false, val url: String? = null, val short: Boolean = false,
)

sealed interface EntryContentBlock

data class EntryContentText(val body: String) : EntryContentBlock

data class EntryContentPanel(
    val blocks: List<EntryContentBlock>,
    val caption: String = "",
    val url: String? = null,
    val title: String = "",
    val showAccent: Boolean = false,
    val accent: Color? = null,
) : EntryContentBlock

data class EntryCard(
    val title: String,
    val description: String,
    val url: String? = null,
    val caption: String = "",
    val fields: List<EntryCardField> = emptyList(),
    val image: TimelineMedia? = null,
    val formatted: Boolean = true,
    val summaly: Boolean = false,
    val author: String = "",
    val badge: String = "",
    val accent: Color? = null,
    val player: zoo.PreviewPlayer? = null,
) : EntryContentBlock

data class EntryRichContent(
    val blocks: List<EntryContentBlock> = emptyList(),
    val hidesBody: Boolean = false,
)

fun EntryContentBlock.displayedText(): Sequence<String> = when (this) {
    is EntryContentText -> sequenceOf(body)
    is EntryContentPanel -> sequenceOf(title).filter { it.isNotBlank() } + blocks.asSequence().flatMap { it.displayedText() }
    is EntryCard -> emptySequence()
}

internal fun Modifier.entryCardSurface(colors: AndroidColors, accent: Color? = null): Modifier =
    clip(RoundedCornerShape(12.dp)).background(colors.inputSurface).drawBehind {
        if (accent != null) drawRect(accent, size = Size(4.dp.toPx(), size.height))
    }

@Composable
internal fun EntryBlocks(
    blocks: List<EntryContentBlock>, colors: AndroidColors, fontSize: TextUnit, emoji: Map<String, TimelineMedia>,
) {
    blocks.forEach { block ->
        when (block) {
            is EntryCard -> EntryCards(listOf(block), colors)
            // 連携の投稿の本文は、アプリ内リンクを短くせず、行き先も取らない（docs/mfm.md）。
            is EntryContentText -> EntryBody(block.body, colors.foreground, fontSize, emoji, appLinks = false, mentionColors = colors)
            is EntryContentPanel -> Column(
                Modifier.entryCardSpacing().fillMaxWidth()
                    .entryCardSurface(colors, if (block.showAccent) block.accent ?: colors.accent else null)
                    .padding(12.dp),
                verticalArrangement = Arrangement.spacedBy(4.dp),
            ) {
                if (block.caption.isNotBlank()) Text(entryLabel(block.caption, block.url, colors.link), color = colors.secondary, fontSize = 12.sp)
                if (block.title.isNotBlank()) {
                    ProvideTextStyle(LocalTextStyle.current.copy(fontWeight = AndroidWeights.emphasis)) {
                        EntryBody(block.title, colors.foreground, entryTextSize, emoji, appLinks = false, mentionColors = colors)
                    }
                }
                EntryBlocks(block.blocks, colors, fontSize, emoji)
            }
        }
    }
}

@Composable
fun EntryCards(cards: List<EntryCard>, colors: AndroidColors, open: ((String) -> Unit)? = null, modifier: Modifier = Modifier) {
    if (cards.isEmpty()) return
    Column(modifier.entryCardSpacing(), verticalArrangement = Arrangement.spacedBy(6.dp)) {
        cards.forEach { card ->
            if (card.summaly) SummalyCard(card, colors, open)
            else IntegrationCard(card, colors)
        }
    }
}

@Composable
private fun IntegrationCard(card: EntryCard, colors: AndroidColors) {
    Column(
        Modifier.fillMaxWidth().entryCardSurface(colors, card.accent)
            .padding(12.dp),
        verticalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        card.image?.let { media ->
            rememberTimelineImage(media)?.let {
                Image(it, null, Modifier.fillMaxWidth().heightIn(max = 128.dp), contentScale = ContentScale.Crop)
            }
        }
        if (card.caption.isNotBlank() || card.badge.isNotBlank()) {
            Text(listOf(card.caption, card.badge).filter { it.isNotBlank() }.joinToString(" · "),
                color = colors.secondary, fontSize = metadataTextSize)
        }
        Text(entryLabel(card.title, card.url, colors.link), color = if (card.url == null) colors.foreground else colors.link,
            fontSize = entryTextSize, fontWeight = AndroidWeights.emphasis)
        if (card.description.isNotBlank()) {
            val description = if (card.formatted) rememberFormattedText(card.description, colors.link)
                else entryLabel(card.description, null)
            var expanded by remember(description) { mutableStateOf(false) }
            var overflows by remember(description) { mutableStateOf(false) }
            Text(rememberEntryCodeHighlighting(description, colors), modifier = Modifier.entryTextSemantics(description), color = colors.secondary, fontSize = entryTextSize,
                maxLines = if (expanded) Int.MAX_VALUE else 8, overflow = TextOverflow.Ellipsis,
                onTextLayout = { if (!expanded) overflows = it.didOverflowHeight })
            if (expanded || overflows) {
                val label = if (expanded) androidLabel("cards.showLess", "折りたたむ")
                    else androidLabel("cards.showMore", "もっと見る")
                TextAction(label, colors, style = TextActionStyle.Plain) { expanded = !expanded }
            }
        }
        if (card.fields.isNotEmpty()) {
            BoxWithConstraints(Modifier.fillMaxWidth()) {
                val twoColumns = maxWidth >= 384.dp
                Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    var index = 0
                    while (index < card.fields.size) {
                        val field = card.fields[index++]
                        if (twoColumns && field.short) {
                            Row(horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                                IntegrationField(field, colors, Modifier.weight(1f))
                                val next = card.fields.getOrNull(index)
                                if (next?.short == true) {
                                    IntegrationField(next, colors, Modifier.weight(1f))
                                    index++
                                } else Spacer(Modifier.weight(1f))
                            }
                        } else IntegrationField(field, colors, Modifier.fillMaxWidth())
                    }
                }
            }
        }
        if (card.author.isNotBlank()) Text(card.author, color = colors.secondary, fontSize = metadataTextSize)
    }
}

@Composable
private fun IntegrationField(field: EntryCardField, colors: AndroidColors, modifier: Modifier) {
    Column(modifier) {
        val titleUrl = field.url.takeIf { field.value.isBlank() }
        if (field.title.isNotBlank()) {
            Text(
                entryLabel(field.title, titleUrl, colors.link),
                color = if (titleUrl == null) colors.foreground else colors.link,
                fontSize = 14.sp,
                fontWeight = AndroidWeights.emphasis,
            )
        }
        if (field.value.isBlank()) return@Column
        val value = when {
            field.url != null -> entryLabel(field.value, field.url, colors.link)
            field.code -> entryCode(field.value)
            else -> rememberFormattedText(field.value, colors.link)
        }
        Text(rememberEntryCodeHighlighting(value, colors), modifier = Modifier.entryTextSemantics(value), color = if (field.url == null) colors.secondary else colors.link, fontSize = 14.sp,
            fontFamily = if (field.code) FontFamily.Monospace else null)
    }
}

@Composable
private fun SummalyCard(card: EntryCard, colors: AndroidColors, open: ((String) -> Unit)?) {
    val url = remember(card.url) { card.url?.let { zoo.publicUrlString(it) } }
    val host = remember(url) { url?.let { android.net.Uri.parse(it).host }.orEmpty() }
    val site = remember(card.caption, host) {
        listOf(card.caption, host).filter { it.isNotBlank() }.distinctBy { it.lowercase() }.joinToString(" · ")
    }
    val shape = RoundedCornerShape(12.dp)
    val openArticleLabel = androidLabel("android.post.openArticle", "記事を開く")
    Column(Modifier.fillMaxWidth().clip(shape).background(colors.background).border(1.dp, colors.inputBoundary, shape)
        .then(if (url != null && open != null) Modifier.clickable(role = Role.Button, onClickLabel = openArticleLabel) {
            open(url)
        } else Modifier)) {
        card.image?.let { media ->
            val bitmap = rememberTimelineImage(media)
            Box(Modifier.fillMaxWidth().aspectRatio(16f / 9f).background(colors.inputSurface)) {
                bitmap?.let { Image(it, null, Modifier.matchParentSize(), contentScale = ContentScale.Crop) }
            }
        }
        Column(Modifier.padding(12.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
            Row(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalAlignment = Alignment.CenterVertically) {
                UiGlyph(UiIcon.External, colors.secondary, 14.dp)
                Text(site,
                    color = colors.secondary, fontSize = 12.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
            }
            Text(card.title.ifBlank { host }, color = if (url != null && open != null) colors.link else colors.foreground,
                fontSize = entryTextSize,
                fontWeight = AndroidWeights.emphasis, maxLines = 2, overflow = TextOverflow.Ellipsis)
            if (card.description.isNotBlank()) Text(card.description, color = colors.secondary, fontSize = 14.sp,
                maxLines = 3, overflow = TextOverflow.Ellipsis)
        }
    }
}

sealed interface PostPreview {
    data object Loading : PostPreview
    data object Unavailable : PostPreview
    data object Failed : PostPreview
    data class Loaded(
        val author: String, val body: String, val avatar: String?, val media: List<TimelineMedia>,
        val handle: String? = null, val authorEmojis: Map<String, TimelineMedia> = emptyMap(),
    ) : PostPreview
}

interface PostPreviewSource {
    fun watch(id: String)
    fun release(id: String)
    fun read(id: String): PostPreview
    fun retry(id: String)
}

val LocalPostPreviews = androidx.compose.runtime.staticCompositionLocalOf<PostPreviewSource?> { null }

@Composable
internal fun PostLinkCard(url: String, id: String, colors: AndroidColors, open: () -> Unit) {
    val source = LocalPostPreviews.current
    if (LocalHomeRowVisible.current != false) {
        androidx.compose.runtime.DisposableEffect(source, id) {
            source?.watch(id)
            onDispose { source?.release(id) }
        }
    }
    when (val preview = source?.read(id) ?: PostPreview.Loading) {
        is PostPreview.Loaded -> TimelineQuoteCard(
            TimelineQuote(url, id, preview.author, preview.body, preview.media, avatar = preview.avatar, local = true,
                handle = preview.handle, authorEmojis = preview.authorEmojis),
            colors, open, openMedia = { open() },
        )
        else -> Unit
    }
}

val LocalSavedLinkPreviews = androidx.compose.runtime.staticCompositionLocalOf<Map<String, zoo.PreviewData?>> { emptyMap() }

fun summalyCard(url: String, preview: zoo.PreviewData, attachedImages: Set<String>): EntryCard {
    val image = zoo.publicUrlString(preview.image)?.takeUnless { it in attachedImages }
        ?.let { TimelineMedia(it, "", TimelineMediaKind.Image, url = it) }
    return EntryCard(preview.title, preview.description, url, preview.site, image = image,
        formatted = false, summaly = true, player = preview.player)
}

val LocalRestoreLinkPreview =
    androidx.compose.runtime.staticCompositionLocalOf<(suspend (String) -> Unit)?> { null }

val LocalCachedLinkPreview =
    androidx.compose.runtime.staticCompositionLocalOf<(String) -> zoo.PreviewData?> { { null } }

fun interface LinkPreviewRequest {
    suspend fun load(url: String, onlyIfSaved: Boolean)
}

val LocalLinkPreviewRequest =
    androidx.compose.runtime.compositionLocalOf<LinkPreviewRequest?> { null }

// 最新のメッセージに追従している会話だけが、末尾の目印の位置を渡す。
internal val LocalFollowingEnd = androidx.compose.runtime.compositionLocalOf<Int?> { null }

@Composable
internal fun EntryLinkPreview(
    entry: TimelineItem, colors: AndroidColors, conversationScroll: LazyListState?, open: (String) -> Unit,
) {
    val url = entry.link
    if (url == null) {
        entry.linkCard?.let { TimelineLinkPreview(null, it, colors, open) }
        return
    }
    val homeRowVisible = LocalHomeRowVisible.current
    val restore = LocalRestoreLinkPreview.current
    if (restore != null && homeRowVisible != false) LaunchedEffect(url, restore) { restore(url) }
    val request = LocalLinkPreviewRequest.current
    if (request != null && LocalPageActive.current && homeRowVisible != false) {
        if (conversationScroll == null) {
            LaunchedEffect(url, request, homeRowVisible) { request.load(url, onlyIfSaved = homeRowVisible == null) }
        } else {
            // LazyColumn は画面外も先に合成する。通信は実際に見えた行だけに絞る。
            LaunchedEffect(conversationScroll, entry.entryKey, url, request) {
                snapshotFlow {
                    val layout = conversationScroll.layoutInfo
                    layout.visibleItemsInfo.any { item ->
                        item.key == entry.entryKey && item.offset < layout.viewportEndOffset &&
                            item.offset + item.size > layout.viewportStartOffset
                    }
                }.collectLatest { visible -> if (visible) request.load(url, onlyIfSaved = false) }
            }
        }
    }
    val cached = LocalCachedLinkPreview.current
    val saved = LocalSavedLinkPreviews.current
    // キャッシュ更新をリンクカードで観測し、別の行や画面のモデルを組み立て直さない。
    val preview by remember(url, cached, saved) {
        derivedStateOf(structuralEqualityPolicy()) { cached(url) ?: saved[url] }
    }
    val card = entry.linkCard ?: remember(url, preview, entry.attachedImageUrls) {
        preview?.let { summalyCard(url, it, entry.attachedImageUrls) }
    }
    if (conversationScroll != null) {
        val end = LocalFollowingEnd.current
        val shown = remember(conversationScroll, entry.entryKey, url) { mutableStateOf(card) }
        SideEffect {
            // 配置結果を観測してから末尾に戻すと、カードが伸びた1フレームだけ本文が下にずれる。
            if (shown.value != card) {
                shown.value = card
                if (end != null && !conversationScroll.isScrollInProgress &&
                    conversationScroll.layoutInfo.visibleItemsInfo.any { it.key == entry.entryKey }) {
                    conversationScroll.requestScrollToItem(end)
                }
            }
        }
    }
    TimelineLinkPreview(url, card, colors, open)
}
