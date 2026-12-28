package zoo.android.ui

import androidx.compose.foundation.Image
import com.hrm.latex.renderer.measure.rememberLatexMeasurer
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.runtime.mutableStateOf
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.text.TextLayoutResult
import androidx.compose.ui.unit.dp
import androidx.compose.runtime.staticCompositionLocalOf
import zoo.Row
import zoo.text
import androidx.compose.foundation.text.InlineTextContent
import androidx.compose.foundation.text.appendInlineContent
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateMapOf
import androidx.compose.runtime.remember
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.text
import androidx.compose.ui.text.ParagraphStyle
import androidx.compose.ui.text.Placeholder
import androidx.compose.ui.text.PlaceholderVerticalAlign
import androidx.compose.ui.unit.TextUnit
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.LinkAnnotation
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.TextLinkStyles
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextIndent
import androidx.compose.ui.text.style.TextDecoration
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.text.withLink
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.unit.em
import androidx.compose.ui.unit.sp
import kotlinx.coroutines.launch
import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.time.format.FormatStyle
import zoo.messageHeadingBlocks
import zoo.mfmCodeBlock
import zoo.mfmFont
import zoo.mfmFunction
import zoo.mfmRuby
import zoo.mfmUnixSeconds
import zoo.parseInline
import zoo.highlightSegments
import zoo.publicUrlString
import zoo.richSegments
import zoo.supportedMfmFunctions
import zoo.previewUrls
import zoo.fetchedLinks

private const val mathTag = "zoo-entry-math"
private const val displayMathTag = "zoo-entry-display-math"
private const val blockBoundaryTag = "zoo-entry-block-boundary"
private const val quoteTag = "zoo-entry-quote"
internal const val codeBlockTag = "zoo-entry-code-block"
private val headingScale = listOf(1.75f, 1.5f, 1.25f, 1.125f, 1f, .9f)
private val kitchenShortcode = Regex(":kitchen_([a-f0-9]{1,6}(?:-[a-f0-9]{1,6})*_[a-f0-9]{1,6}(?:-[a-f0-9]{1,6})*):")

private fun kitchenBodyReaction(code: String): String? =
    kitchenShortcode.matchEntire(code)?.groupValues?.get(1)?.let { "kitchen:$it" }

private fun kitchenBodyLabel(reaction: String): String? {
    val glyphs = reaction.removePrefix("kitchen:").split('_').map { component ->
        buildString {
            for (part in component.split('-')) {
                val point = part.toInt(16)
                if (!Character.isValidCodePoint(point) || point in 0xd800..0xdfff ||
                    Character.isISOControl(point) ||
                    (Character.getType(point) == Character.FORMAT.toInt() && point != 0x200d && point !in 0xe0020..0xe007f)
                ) return null
                appendCodePoint(point)
            }
        }
    }
    return glyphs.joinToString(" + ")
}

private const val emojiTag = "zoo-entry-emoji"
private const val channelLinkIconId = "zoo-channel-link-message"
/** Compose のインラインアイコンに置き換える文字。 */
private const val channelLinkIconText = "\uFFFC"
private const val channelLinkTag = "zoo-channel-link"
/** 1 つの本文で、短い表示にするアプリ内リンクの上限（取得する行き先の数を抑える）。 */
private const val maxResolvedLinks = 20
private val monospace = SpanStyle(fontFamily = FontFamily.Monospace)

/** Search terms to mark in the text parts of an entry; code, math, emoji and mentions are left as they are. */
internal class EntryHighlight(val terms: List<String>, val style: SpanStyle)

/** このアプリのチャンネル・メッセージへのリンク。`label` は行き先が分かったときの短い表示。 */
internal class EntryChannelLink(val label: String?, val messageIcon: Boolean, val open: () -> Unit)

/** 本文の #名前 から、同期済みの一覧にある閲覧可能なチャンネルを開く。 */
class ChannelHashtags(val ids: Map<String, String>, val open: (name: String, id: String) -> Unit)
val LocalChannelHashtags = staticCompositionLocalOf<ChannelHashtags?> { null }
val LocalMentionProfiles = staticCompositionLocalOf<Map<String, Row>> { emptyMap() }
val LocalMentionUsernames = staticCompositionLocalOf<Set<String>> { emptySet() }
private const val mentionAvatarTag = "mention-avatar"
private const val renderedMentionTag = "rendered-mention"

private val remoteMentionHost = Regex("[A-Za-z0-9.-]+(?::[0-9]+)?")

private class EntryFormat(
    val emoji: Set<String>, val mark: EntryHighlight?, val links: Boolean,
    val channelLink: ((url: String, bare: Boolean) -> EntryChannelLink?)?,
    val mentionStyle: SpanStyle?,
    val allowedMentions: Set<String>?,
    val mentionProfiles: Map<String, Row>,
    val mentionUsernames: Set<String>,
    val linkColor: Color,
    val hashtags: ChannelHashtags? = null,
    val remoteHost: String? = null,
) {
    /** リンクのラベル用。中の URL は、リンクにせず、短くせず、行き先も取らない。 */
    fun withoutLinks() = EntryFormat(emoji, mark, links = false, channelLink = null, mentionStyle = null, allowedMentions = emptySet(), mentionProfiles = emptyMap(), mentionUsernames = emptySet(), linkColor = linkColor)
}

// 文字・数字・空白・句読点だけの一行には MFM の開始記号もリンクもない。
// 検索強調や独自絵文字がある場合は、本文の文字種によらず通常の解析を通す。
private fun isPlainEntry(body: String) = body.all { it.isLetterOrDigit() || it in " 　、。！？,.!?" }

internal fun formatEntry(
    body: String, emoji: Set<String> = emptySet(), highlight: EntryHighlight? = null, links: Boolean = true,
    mentionStyle: SpanStyle? = null, allowedMentions: Set<String>? = null,
    mentionProfiles: Map<String, Row> = emptyMap(),
    mentionUsernames: Set<String> = emptySet(),
    linkColor: Color = Color.Unspecified,
    hashtags: ChannelHashtags? = null,
    remoteHost: String? = null,
    channelLink: ((url: String, bare: Boolean) -> EntryChannelLink?)? = null,
) = if (highlight == null && emoji.isEmpty() && isPlainEntry(body)) AnnotatedString(body) else buildAnnotatedString {
    val format = EntryFormat(emoji, highlight?.takeIf { it.terms.isNotEmpty() }, links, channelLink, mentionStyle, allowedMentions, mentionProfiles, mentionUsernames, linkColor, hashtags, remoteHost)
    messageHeadingBlocks(body).forEachIndexed { index, block ->
        if (index > 0) append('\n')
        val level = block.level
        if (level == null) appendBlocks(block.content, format)
        else withStyle(SpanStyle(fontSize = headingScale[level - 1].em,
            fontWeight = AndroidWeights.emphasis)) { appendMfm(block.content, format) }
    }
}.let { formatted ->
    // コードやリンクの途中で切っても、残った文字列を解析し直さない。
    val start = if (highlight == null) 0 else zoo.focusSnippetStart(formatted.text, highlight.terms)
    if (start == 0) formatted else AnnotatedString("…") + formatted.subSequence(start, formatted.length)
}

/** アバターを埋め込まないカードやプロフィールでも、本文と同じ行き先を使う。 */
@Composable
internal fun rememberFormattedText(body: String, linkColor: Color): AnnotatedString {
    val hashtags = LocalChannelHashtags.current
    val usernames = LocalMentionUsernames.current
    return remember(body, linkColor, hashtags, usernames) {
        formatEntry(body, linkColor = linkColor, hashtags = hashtags, mentionUsernames = usernames)
    }
}

private fun entryEmojiCodes(formatted: AnnotatedString): List<String> =
    formatted.getStringAnnotations(emojiTag, 0, formatted.length).map { it.item }.distinct().take(32)

fun containsRenderedEmoji(body: String, known: Set<String>, candidates: Set<String>): Boolean {
    val formatted = formatEntry(body, known + candidates)
    return entryEmojiCodes(formatted).any { it in candidates }
}

fun bodyMentionsUser(
    body: String,
    username: String,
    usernames: Set<String>,
    allowedMentions: Set<String>?,
    emoji: Set<String>,
): Boolean {
    if ('@' !in body) return false
    val targets = setOf(username, "channel", "here")
    if (allowedMentions != null && targets.none { it in allowedMentions }) return false
    val formatted = formatEntry(body, emoji = emoji, allowedMentions = allowedMentions, mentionUsernames = usernames)
    return formatted.getStringAnnotations(renderedMentionTag, 0, formatted.length).any {
        zoo.isAllowedMention(it.item, targets)
    }
}

/** [text] with the parts that hit [highlight]'s terms in its style. */
internal fun AnnotatedString.Builder.appendHighlighted(text: String, highlight: EntryHighlight?) {
    if (highlight == null) {
        append(text)
        return
    }
    highlightSegments(text, highlight.terms).forEach { segment ->
        if (segment.match) withStyle(highlight.style) { append(segment.text) } else append(segment.text)
    }
}

private fun AnnotatedString.Builder.appendBlocks(
    body: String, format: EntryFormat, depth: Int = 0, trailingBoundary: Boolean = false,
) {
    if (depth >= 16) {
        append(body)
        if (trailingBoundary && !body.endsWith('\n')) appendBlockBoundary()
        return
    }
    // The scanner distinguishes actual block tags from escaped tags and literal regions.
    val segments = richSegments(body)
    val pending = StringBuilder()
    var offset = 0
    var afterBlock = false
    fun flush(beforeBlock: Boolean) {
        var text = pending.toString()
        // ParagraphStyle already inserts a boundary. Consume the separating newline and
        // one adjacent blank line, but keep any additional blank lines in the post.
        if (afterBlock) text = text.removePrefix("\n").removePrefix("\n")
        if (beforeBlock && !(afterBlock && pending.all { it == '\n' })) {
            text = text.removeSuffix("\n").removeSuffix("\n")
        }
        appendMfm(text, format, depth)
        if (beforeBlock && text.isNotEmpty() && !text.endsWith('\n') && pending.endsWith('\n')) {
            appendBlockBoundary()
        }
        pending.clear()
    }
    segments.forEach { (source, candidate) ->
        val start = offset
        offset += source.length
        val block = candidate && isEntryBlock(source) &&
            (start == 0 || body[start - 1] == '\n') &&
            (offset == body.length || body[offset] == '\n')
        if (!block) {
            pending.append(source)
            return@forEach
        }
        flush(beforeBlock = true)
        afterBlock = true
        val needsBoundary = offset < body.length || trailingBoundary
        when {
            source.startsWith("```") -> {
                val block = mfmCodeBlock(source)
                val code = if (needsBoundary) block.body.removeSuffix("\n") else block.body
                withStyle(ParagraphStyle(textIndent = TextIndent(.5.em, .5.em))) {
                    pushStringAnnotation(codeBlockTag, block.language)
                    withStyle(monospace) { append(code) }
                    pop()
                    if (needsBoundary) appendBlockBoundary()
                }
            }
            source.startsWith("\\[") -> withStyle(ParagraphStyle(textAlign = TextAlign.Center)) {
                appendMath(source.removeSurrounding("\\[", "\\]").trim(), displayMathTag)
                if (needsBoundary) appendBlockBoundary()
            }
            source.startsWith("<center>") -> withStyle(ParagraphStyle(textAlign = TextAlign.Center)) {
                appendBlocks(source.removeSurrounding("<center>", "</center>").trim(), format, depth + 1, needsBoundary)
            }
            else -> withStyle(ParagraphStyle(textIndent = TextIndent(.875.em, .875.em))) {
                pushStringAnnotation(quoteTag, "")
                val quote = source.lineSequence().joinToString("\n") { it.removePrefix(">").removePrefix(" ") }
                appendBlocks(quote, format, depth + 1, needsBoundary)
                pop()
            }
        }
    }
    val terminalBlockCarriesBoundary = afterBlock && pending.isEmpty()
    flush(beforeBlock = false)
    if (trailingBoundary && !terminalBlockCarriesBoundary && !body.endsWith('\n')) appendBlockBoundary()
}

private fun AnnotatedString.Builder.appendBlockBoundary() {
    pushStringAnnotation(blockBoundaryTag, "")
    // ParagraphStyle makes the visual break. A single code unit reserves the same
    // offset for the accessibility newline without creating an empty line.
    append('\u200B')
    pop()
}

internal fun entryAccessibilityText(formatted: AnnotatedString): AnnotatedString {
    val boundaries = formatted.getStringAnnotations(blockBoundaryTag, 0, formatted.length)
    if (boundaries.isEmpty()) return formatted
    val text = StringBuilder(formatted.text)
    boundaries.forEach { text.setCharAt(it.start, '\n') }
    return formatted.withSameLengthText(text.toString())
}

internal fun Modifier.entryTextSemantics(formatted: AnnotatedString): Modifier {
    val accessible = entryAccessibilityText(formatted)
    return if (accessible === formatted) this else semantics { text = accessible }
}

private fun isEntryBlock(source: String) =
    source.startsWith("```") || source.startsWith("<center>") ||
        source.startsWith(">") || source.startsWith("\\[")

private fun AnnotatedString.Builder.appendMath(source: String, tag: String) {
    if (source.isBlank()) return
    val id = "$tag:$length"
    // 抜粋の短縮で開始位置が変わっても、描画側は同じインライン ID を使う。
    pushStringAnnotation(id, source)
    withStyle(monospace) {
        appendInlineContent(id, source)
    }
    pop()
}

private fun AnnotatedString.Builder.appendMfm(body: String, format: EntryFormat, depth: Int = 0) {
    if (depth >= 16) {
        append(body)
        return
    }
    parseInline(body, format.emoji).forEach { token ->
        val value = token.value
        when (token.kind) {
            "bold" -> withStyle(SpanStyle(fontWeight = AndroidWeights.emphasis)) { appendMfm(value, format, depth + 1) }
            "italic" -> withStyle(SpanStyle(fontStyle = FontStyle.Italic)) { appendMfm(value, format, depth + 1) }
            "strike" -> withStyle(SpanStyle(textDecoration = TextDecoration.LineThrough)) { appendMfm(value, format, depth + 1) }
            "small" -> withStyle(SpanStyle(fontSize = .8.em)) { appendMfm(value, format, depth + 1) }
            "code" -> withStyle(monospace) { append(value) }
            "math" -> appendMath(value, mathTag)
            "mathLiteral" -> append(value)
            "effect" -> appendEffect(value, format, depth)
            "link" -> {
                val url = token.url?.let(::publicUrlString)
                if (url == null) append(value)
                else if (!format.links) {
                    // Plain text with the link's formatting; a bare URL is not parsed again.
                    if (value == token.url) appendHighlighted(value, format.mark) else appendMfm(value, format.withoutLinks(), depth + 1)
                }
                else {
                    val bare = token.bare
                    val app = format.channelLink?.invoke(url, bare)
                    val style = entryLinkStyles(format.linkColor)
                    val annotation = if (app == null) LinkAnnotation.Url(url, style)
                    else LinkAnnotation.Clickable(channelLinkTag, style) { app.open() }
                    withLink(annotation) {
                        // 短くするのは URL の文字そのものだけ。検索語を強調している間は書き換えない。
                        val short = app?.label?.takeIf { bare && format.mark == null }
                        if (short != null) {
                            if (app.messageIcon) {
                                appendInlineContent(channelLinkIconId, channelLinkIconText)
                                append(' ')
                            }
                            append(short)
                        } else {
                            // Keep inline emoji annotations while suppressing links inside the label.
                            if (value == token.url) appendHighlighted(value, format.mark)
                            else appendMfm(value, format.withoutLinks(), depth + 1)
                        }
                    }
                }
            }
            "emoji" -> {
                val fallback = if (value in format.emoji) value else kitchenBodyReaction(value)?.let(::kitchenBodyLabel)
                if (fallback == null) append(value)
                else {
                    pushStringAnnotation(emojiTag, value)
                    appendInlineContent(value, fallback)
                    pop()
                }
            }
            "mention" -> {
                val allowed = format.allowedMentions
                val warm = value.startsWith("@@") && format.remoteHost == null
                val prefix = if (warm) "@@" else "@"
                val rawName = value.removePrefix(prefix)
                if (format.remoteHost != null && allowed == null) {
                    val account = rawName.trimEnd('.')
                    val host = account.substringAfter('@', format.remoteHost)
                    val name = account.substringBefore('@')
                    if (name.isNotEmpty() && remoteMentionHost.matches(host)) {
                        if (format.links) append(entryLabel("@$account", "https://$host/@$name", format.linkColor))
                        else append("@$account")
                        append(rawName.drop(account.length))
                    } else append(value)
                    return@forEach
                }
                val exact = rawName in format.mentionProfiles || rawName in format.mentionUsernames || allowed?.contains(rawName) == true
                val username = zoo.resolvedMentionName(rawName, exact)
                val mention = "$prefix$username"
                val recognized = if (allowed != null) zoo.isAllowedMention(username, allowed)
                    else username.equals("channel", true) || username.equals("here", true) ||
                        username in format.mentionProfiles || username in format.mentionUsernames
                if (username.isEmpty() || !recognized) append(mention)
                else {
                    pushStringAnnotation(renderedMentionTag, username)
                    if (format.mentionStyle != null) append('\u202F')
                    withStyle(format.mentionStyle ?: SpanStyle(fontWeight = AndroidWeights.emphasis)) {
                        val profile = format.mentionProfiles[username]
                            ?.takeUnless { username.equals("channel", true) || username.equals("here", true) }
                        if (profile == null) append(mention)
                        else {
                            val label = profile.text("display_name").ifEmpty { username }
                            pushStringAnnotation(mentionAvatarTag, username)
                            appendInlineContent("$mentionAvatarTag:$username", "\uFFFC")
                            pop()
                            append("\u202F")
                            if (warm) append("@@")
                            append(label)
                        }
                    }
                    if (format.mentionStyle != null) append('\u202F')
                    pop()
                }
                append(rawName.drop(username.length))
            }
            "hashtag" -> {
                val hashtags = format.hashtags
                val name = value.drop(1)
                val id = hashtags?.ids?.get(name)
                if (id == null) appendHighlighted(value, format.mark)
                else withLink(LinkAnnotation.Clickable(channelLinkTag, entryLinkStyles(format.linkColor)) {
                    hashtags.open(name, id)
                }) { appendHighlighted(value, format.mark) }
            }
            else -> appendHighlighted(value, format.mark)
        }
    }
}

private fun AnnotatedString.Builder.appendEffect(source: String, format: EntryFormat, depth: Int) {
    val effect = mfmFunction(source.substring(2, source.length - 1))
    if (effect.name !in supportedMfmFunctions) {
        append(source)
        return
    }
    val style = when (effect.name) {
        "fg" -> SpanStyle(color = effect.argb("color")?.let(::Color) ?: Color.Unspecified)
        "bg" -> SpanStyle(background = effect.argb("color")?.let(::Color) ?: Color.Unspecified)
        "x2", "x3", "x4", "scale" -> SpanStyle(fontSize = effect.scale(1f).y.coerceIn(.5f, 4f).em)
        "font" -> SpanStyle(fontFamily = when (mfmFont(effect.args)) {
            "serif", "math" -> FontFamily.Serif
            "monospace" -> FontFamily.Monospace
            "cursive", "fantasy" -> FontFamily.Cursive
            else -> null
        })
        "ruby" -> {
            val ruby = mfmRuby(effect.body, format.emoji)
            appendMfm(ruby.base, format, depth + 1)
            if (ruby.reading.isNotBlank()) withStyle(SpanStyle(fontSize = .7.em)) { append("（${ruby.reading}）") }
            return
        }
        "unixtime" -> {
            val seconds = mfmUnixSeconds(effect.body)
            if (seconds == null) append(source)
            else append(DateTimeFormatter.ofLocalizedDateTime(FormatStyle.MEDIUM)
                .withZone(ZoneId.systemDefault()).format(Instant.ofEpochSecond(seconds)))
            return
        }
        else -> SpanStyle()
    }
    withStyle(style) { appendMfm(effect.body, format, depth + 1) }
}

internal fun entryCode(value: String) = buildAnnotatedString { withStyle(monospace) { append(value) } }

private fun entryLinkStyles(color: Color) = TextLinkStyles(style = SpanStyle(color = color, textDecoration = TextDecoration.None))

internal fun entryLabel(value: String, url: String?, linkColor: Color = Color.Unspecified) = buildAnnotatedString {
    if (url == null) append(value)
    else withLink(LinkAnnotation.Url(url, entryLinkStyles(linkColor))) { append(value) }
}

/**
 * [body] のうち、このアプリへのリンクと、その行き先の短い表示。行き先は、URL の文字そのものを書いたリンクだけ
 * 取得する。アプリ内のリンクを扱わない画面や、リンクがない本文では `null`。
 */
@Composable
private fun entryChannelLinks(body: String, links: Boolean): Map<String, EntryChannelLink>? {
    val provider = LocalChannelLinks.current
    // アプリ内リンクがありえない本文は、リンクを探す解析をしない。
    if (provider == null || !links || "/channels/" !in body) return null
    val found = remember(body, provider) {
        val urls = linkedMapOf<String, Boolean>()
        formatEntry(body, channelLink = { url, bare ->
            if (provider.target(url) != null) urls[url] = bare || urls[url] == true
            null
        })
        urls.toList()
    }
    if (found.isEmpty()) return null
    // 取得するリンク先は本文ごとに上限がある。超えた分は URL のまま出す。
    val fetched = remember(found, provider) {
        fetchedLinks(
            previewUrls(body).mapNotNull { provider.target(it) },
            found.filter { it.second }.mapNotNull { provider.target(it.first) },
        )
    }
    var resolved = 0
    val result = found.associate { (url, bare) ->
        url to key(url) {
            val target = checkNotNull(provider.target(url))
            val allowed = target.linkedMessageId?.let { (target.channelId to it) in fetched } ?: true
            val view = if (LocalResolveChannelLinks.current && bare && allowed && resolved++ < maxResolvedLinks) provider.view(target) else null
            val parent = (view as? ChannelLinkView.Message)?.parentId
            val label = when (view) {
                is ChannelLinkView.Message -> view.inlineLabel
                is ChannelLinkView.Channel -> view.channel
                else -> null
            }
            ChannelLinkState(label, view is ChannelLinkView.Message, target, parent)
        }
    }
    return remember(result, provider) {
        result.mapValues { (_, link) ->
            EntryChannelLink(link.label, link.messageIcon) { provider.open(link.target, link.parentId) }
        }
    }
}

private data class ChannelLinkState(
    val label: String?, val messageIcon: Boolean, val target: zoo.ChannelLinkTarget, val parentId: String?,
)

@Composable
private fun rememberEntryEmojiImages(codes: Collection<String>, emoji: Map<String, TimelineMedia>): Map<String, ImageBitmap> {
    if (codes.isEmpty()) return emptyMap()
    val loader = LocalTimelineImage.current
    val cached = LocalCachedTimelineImage.current
    val kitchenImage = LocalKitchenReactionImage.current
    val rowVisible = LocalHomeRowVisible.current != false
    val images = remember(codes, emoji, loader, cached, kitchenImage) {
        mutableStateMapOf<String, ImageBitmap>().apply {
            codes.forEach { code -> emoji[code]?.let(cached)?.let { put(code, it) } }
        }
    }
    LaunchedEffect(codes, emoji, loader, cached, kitchenImage, rowVisible, LocalTimelineImageOnline.current) {
        if (!rowVisible) return@LaunchedEffect
        codes.filterNot(images::containsKey).forEach { code ->
            launch {
                val media = emoji[code] ?: run {
                    val reaction = kitchenBodyReaction(code) ?: return@launch
                    val url = kitchenImage(reaction) ?: return@launch
                    TimelineMedia(code, code, TimelineMediaKind.Image, url = url)
                }
                (cached(media) ?: loader(media))?.let { images[code] = it }
            }
        }
    }
    return images
}

@Composable
internal fun DisplayName(
    name: String, emoji: Map<String, TimelineMedia>, modifier: Modifier,
    color: Color, fontSize: TextUnit, fontWeight: FontWeight, maxLines: Int,
    lineHeight: TextUnit = TextUnit.Unspecified,
) {
    val matches = remember(name, emoji) {
        if (emoji.isEmpty()) emptyList() else
            Regex(emoji.keys.sortedByDescending(String::length).joinToString("|", transform = Regex::escape))
                .findAll(name).toList()
    }
    if (matches.isEmpty()) {
        Text(name, modifier, color = color, fontSize = fontSize, fontWeight = fontWeight,
            lineHeight = lineHeight, maxLines = maxLines, overflow = TextOverflow.Ellipsis)
        return
    }
    val images = rememberEntryEmojiImages(matches.map { it.value }.distinct(), emoji)
    val text = buildAnnotatedString {
        var start = 0
        for (match in matches) {
            append(name.substring(start, match.range.first))
            if (match.value in images) appendInlineContent(match.value, match.value) else append(match.value)
            start = match.range.last + 1
        }
        append(name.substring(start))
    }
    val inline = images.mapValues { (code, image) ->
        InlineTextContent(Placeholder(1.3.em, 1.3.em, PlaceholderVerticalAlign.TextCenter)) {
            Image(image, contentDescription = code)
        }
    }
    Text(text, modifier, color = color, fontSize = fontSize, fontWeight = fontWeight,
        lineHeight = lineHeight, inlineContent = inline, maxLines = maxLines, overflow = TextOverflow.Ellipsis)
}

@Composable
internal fun EntryBody(
    body: String, color: Color, fontSize: TextUnit, emoji: Map<String, TimelineMedia>, maxLines: Int = Int.MAX_VALUE,
    highlight: EntryHighlight? = null, lineHeight: TextUnit = entryLineHeight, links: Boolean = true,
    /** アプリ内リンクを短くして、行き先を取るか。 */
    appLinks: Boolean = true,
    mentionColors: AndroidColors, allowedMentions: Set<String>? = null, remoteHost: String? = null,
) {
    val mentionProfiles = LocalMentionProfiles.current
    val mentionUsernames = LocalMentionUsernames.current
    // 検索結果や Bubble でも、URL の展開とは独立に同期済みの名前を引く。
    val hashtags = LocalChannelHashtags.current
    val channelLinks = entryChannelLinks(body, links && appLinks)
    val formatted = remember(body, emoji, highlight, links, channelLinks, hashtags, mentionColors, allowedMentions, mentionProfiles, mentionUsernames, remoteHost) {
        val lookup: ((String, Boolean) -> EntryChannelLink?)? =
            channelLinks?.let { found -> { url: String, _: Boolean -> found[url] } }
        formatEntry(body, emoji.keys, highlight, links, SpanStyle(fontWeight = AndroidWeights.label),
            allowedMentions, mentionProfiles, mentionUsernames, linkColor = mentionColors.link, hashtags = hashtags, channelLink = lookup, remoteHost = remoteHost)
    }
    // リンクやインライン画像などの注釈がない本文には、装飾用のレイアウト結果は不要。
    if (formatted == AnnotatedString(formatted.text)) {
        Text(formatted.text, color = color, fontSize = fontSize, lineHeight = lineHeight,
            maxLines = maxLines, overflow = TextOverflow.Ellipsis)
        return
    }
    val codes = remember(formatted) {
        entryEmojiCodes(formatted)
    }
    val images = rememberEntryEmojiImages(codes, emoji)
    val iconSize = with(LocalDensity.current) { (if (fontSize == TextUnit.Unspecified) entryTextSize else fontSize).toDp() }
    val inline = images.toMap().mapValues { (code, image) ->
        InlineTextContent(Placeholder(1.3.em, 1.3.em, PlaceholderVerticalAlign.TextCenter)) {
            Image(image, contentDescription = code)
        }
    } + (channelLinkIconId to InlineTextContent(Placeholder(1.em, 1.em, PlaceholderVerticalAlign.TextCenter)) {
        UiGlyph(UiIcon.Bubble, mentionColors.link, iconSize)
    })
    val mentionAvatars =
        formatted.getStringAnnotations(mentionAvatarTag, 0, formatted.length).associate { annotation ->
            val username = annotation.item
            val profile = mentionProfiles.getValue(username)
            "$mentionAvatarTag:$username" to InlineTextContent(
                Placeholder(1.em, 1.em, PlaceholderVerticalAlign.TextCenter)
            ) {
                TimelineAvatar(profile.text("display_name").ifEmpty { username },
                    profile.text("avatar_url").ifEmpty { null }, mentionColors, iconSize)
            }
        }
    val mentions = remember(formatted) { formatted.getStringAnnotations(renderedMentionTag, 0, formatted.length) }
    val quotes = remember(formatted) { formatted.getStringAnnotations(quoteTag, 0, formatted.length) }
    val codeBlocks = remember(formatted) { formatted.getStringAnnotations(codeBlockTag, 0, formatted.length) }
    val math = remember(formatted) {
        formatted.getStringAnnotations(0, formatted.length)
            .filter { it.tag.startsWith("$mathTag:") || it.tag.startsWith("$displayMathTag:") }
            .sortedBy { it.start }.take(16)
    }
    val highlighted = rememberEntryCodeHighlighting(formatted, mentionColors)
    val layout = remember(formatted) { mutableStateOf<TextLayoutResult?>(null) }
    val decorations = if (mentions.isEmpty() && quotes.isEmpty() && codeBlocks.isEmpty()) Modifier else Modifier.drawBehind {
        val textLayout = layout.value ?: return@drawBehind
        if (textLayout.lineCount == 0) return@drawBehind
        val visibleEnd = textLayout.getLineEnd(textLayout.lineCount - 1, visibleEnd = true)
        fun visibleLines(start: Int, end: Int): IntRange? {
            val clippedEnd = minOf(end, visibleEnd)
            if (start >= clippedEnd) return null
            return textLayout.getLineForOffset(start)..textLayout.getLineForOffset(clippedEnd - 1)
        }
        for (code in codeBlocks) {
            val lines = visibleLines(code.start, code.end) ?: continue
            val top = textLayout.getLineTop(lines.first)
            val bottom = textLayout.getLineBottom(lines.last)
            drawRoundRect(
                mentionColors.inputSurface, Offset(0f, top), Size(size.width, bottom - top), CornerRadius(4.dp.toPx()),
            )
        }
        for (quote in quotes) {
            val lines = visibleLines(quote.start, quote.end) ?: continue
            val top = textLayout.getLineTop(lines.first)
            val left = textLayout.getLineLeft(lines.first)
            drawRect(mentionColors.secondary, Offset((left - 12.dp.toPx()).coerceAtLeast(0f), top),
                Size(2.dp.toPx(), textLayout.getLineBottom(lines.last) - top))
        }
        val radius = CornerRadius(4.dp.toPx())
        for (mention in mentions) {
            val lines = visibleLines(mention.start, mention.end) ?: continue
            for (line in lines) {
                val start = maxOf(mention.start, textLayout.getLineStart(line))
                val end = minOf(mention.end, textLayout.getLineEnd(line, visibleEnd = true))
                if (start >= end) continue
                val bounds = textLayout.getPathForRange(start, end).getBounds()
                val em = iconSize.toPx()
                val baseline = textLayout.multiParagraph.getLineBaseline(line)
                val center = baseline - em * 0.35f
                val height = minOf(bounds.height, em * 1.25f)
                drawRoundRect(mentionColors.mentionBackground, Offset(bounds.left, center - height / 2),
                    Size(bounds.width, height), radius)
            }
        }
    }
    val paragraphModifier = if (codeBlocks.isNotEmpty() ||
        formatted.paragraphStyles.any { it.item.textAlign == TextAlign.Center }
    ) decorations.fillMaxWidth() else decorations
    val paragraph: @Composable (AnnotatedString, Map<String, InlineTextContent>) -> Unit = { text, mathContent ->
        Text(text, modifier = paragraphModifier.entryTextSemantics(formatted), color = color, fontSize = fontSize, lineHeight = lineHeight,
            inlineContent = inline + mentionAvatars + mathContent, maxLines = maxLines, overflow = TextOverflow.Ellipsis,
            onTextLayout = { if (decorations != Modifier) layout.value = it })
    }
    if (math.isEmpty()) paragraph(highlighted, emptyMap())
    else BoxWithConstraints {
        val density = LocalDensity.current
        val measurer = rememberLatexMeasurer()
        val mathContent = mutableMapOf<String, InlineTextContent>()
        val placeholders = mutableListOf<AnnotatedString.Range<String>>()
        for (formula in math) {
            val id = formula.tag
            val display = id.startsWith("$displayMathTag:")
            key(id) {
                val baseSize = if (fontSize == TextUnit.Unspecified) entryTextSize else fontSize
                var size = baseSize
                var foreground = color
                for (span in formatted.spanStyles) {
                    if (formula.start !in span.start until span.end) continue
                    val style = span.item
                    if (style.fontSize.isSp) size = style.fontSize
                    if (style.fontSize.isEm) size = (size.value * style.fontSize.value).sp
                    if (style.color != Color.Unspecified) foreground = style.color
                }
                size = size.value.coerceAtMost(baseSize.value * 8).sp
                measurer.entryMath(formula.item, size, foreground, display, maxWidth, density)?.let {
                    mathContent[id] = it
                    if ('\n' in formula.item) placeholders += formula
                }
            }
        }
        paragraph(flattenMathPlaceholders(highlighted, placeholders), mathContent)
    }
}

/** Inline placeholders cannot cross line breaks. Keep every annotation and offset intact. */
internal fun flattenMathPlaceholders(
    formatted: AnnotatedString, placeholders: List<AnnotatedString.Range<String>>,
): AnnotatedString {
    if (placeholders.isEmpty()) return formatted
    val text = StringBuilder(formatted.text)
    for (range in placeholders) {
        for (index in range.start until range.end) {
            if (text[index] == '\n') text.setCharAt(index, ' ')
        }
    }
    return formatted.withSameLengthText(text.toString())
}

private fun AnnotatedString.withSameLengthText(value: String): AnnotatedString {
    val annotations = mutableListOf<AnnotatedString.Range<out AnnotatedString.Annotation>>()
    mapAnnotations { annotations += it; it }
    return AnnotatedString(value, annotations)
}
