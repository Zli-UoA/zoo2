package zoo

import androidx.compose.ui.text.TextRange

/** 入力欄の書式ツールバーに並べる順。Web の `composerFormat.ts` と同じ記法・同じ順序にする。 */
enum class ComposerFormat(val titleKey: String, val titleFallback: String) {
    Bold("composer.bold", "太字"),
    Italic("composer.italic", "斜体"),
    Strike("composer.strike", "取り消し線"),
    Link("composer.link", "リンク"),
    Quote("composer.quote", "引用"),
    InlineCode("composer.inlineCode", "コード"),
    CodeBlock("composer.code", "コードブロック"),
}

data class ComposerEdit(val text: String, val selection: TextRange)

fun insertComposerText(text: String, selection: TextRange, insertion: String): ComposerEdit {
    val start = selection.min.coerceIn(0, text.length)
    val end = selection.max.coerceIn(start, text.length)
    return ComposerEdit(text.replaceRange(start, end, insertion), TextRange(start + insertion.length))
}

private typealias MarkerPair = Pair<String, String>

/**
 * 外せる組と、付けるときの組。MFM の `*x*` は ASCII の英数字の周りでしか効かず、`~~` は 1 行の中でしか効かないため、
 * 斜体は `<i>`、複数行の取り消し線は `<s>` を使う。
 */
private fun ComposerFormat.pairs(): List<MarkerPair> = when (this) {
    ComposerFormat.Bold -> listOf("**" to "**", "<b>" to "</b>")
    ComposerFormat.Italic -> listOf("<i>" to "</i>")
    ComposerFormat.Strike -> listOf("~~" to "~~", "<s>" to "</s>")
    else -> emptyList()
}

private fun ComposerFormat.applyPair(multiline: Boolean): MarkerPair = when (this) {
    ComposerFormat.Bold -> "**" to "**"
    ComposerFormat.Italic -> "<i>" to "</i>"
    else -> if (multiline) "<s>" to "</s>" else "~~" to "~~"
}

private fun String.replaceSpan(start: Int, end: Int, replacement: String) = substring(0, start) + replacement + substring(end)

/** 選択範囲の中、またはすぐ外にある組を外す。 */
/** [from] 以降で最初の [close] の位置。1 行内のインラインコードの中とエスケープした記号は読み飛ばす（入力欄の装飾と同じ）。 */
private fun firstCloseOutsideCode(text: String, from: Int, close: String): Int {
    var k = from
    while (k < text.length) {
        if (k > from && text.startsWith(close, k)) return k
        // 閉じた `<plain>…</plain>` は丸ごと読み飛ばす（入力欄の装飾と同じ）。
        if (text[k] == '<' && text.startsWith("<plain>", k)) {
            val c = text.indexOf("</plain>", k + 7)
            if (c >= 0) { k = c + 8; continue }
        }
        if (text[k] == '\\' && k + 1 < text.length && text[k + 1] in inlineEscapes) { k += 2; continue }
        if (text[k] == '`') {
            var j = k + 1
            while (j < text.length && text[j] != '`' && text[j] != '\n') j++
            if (j > k + 1 && j < text.length && text[j] == '`') { k = j + 1; continue }
        }
        k++
    }
    return -1
}

private fun unwrapComposerText(text: String, start: Int, end: Int, pairs: List<MarkerPair>): ComposerEdit? {
    val selected = text.substring(start, end)
    for ((open, close) in pairs) {
        // 先頭の開き記号に対応する閉じ記号が末尾にあるときだけ外す（`**a** **b**` は別々の範囲）。
        if (selected.length >= open.length + close.length && selected.startsWith(open) && selected.endsWith(close) &&
            (if (close == "~~") selected.indexOf(close, open.length).takeIf { '\n' !in selected } else firstCloseOutsideCode(selected, open.length, close)) == selected.length - close.length) {
            val inner = selected.substring(open.length, selected.length - close.length)
            return ComposerEdit(text.replaceSpan(start, end, inner), TextRange(start, start + inner.length))
        }
        // `~~` は 1 行の中でしか効かないので、改行を含む選択の外側の `~~` は外さない。
        if (start >= open.length && text.startsWith(open, start - open.length) && text.startsWith(close, end) &&
            (close != "~~" || '\n' !in selected)) {
            return ComposerEdit(
                text.replaceSpan(start - open.length, end + close.length, selected),
                TextRange(start - open.length, end - open.length),
            )
        }
    }
    return null
}

/** [index] の直前に連続するバックスラッシュが奇数個なら、その文字はエスケープされている。 */
private fun escapedAt(text: String, index: Int): Boolean {
    var n = 0
    while (index - 1 - n >= 0 && text[index - 1 - n] == '\\') n++
    return n % 2 == 1
}

/** 選択範囲が、入力欄で斜体として成立する `*…*` の中身か（ASCII の英数字・空白だけ、直前が文字・数字でなく、エスケープされていない）。 */
private fun isAsteriskItalic(text: String, start: Int, end: Int): Boolean {
    if (start < 1 || end >= text.length || text[start - 1] != '*' || text[end] != '*') return false
    // 入力欄の即時装飾が、この範囲を実際に斜体として認めるときだけ（コード内・エスケープ・単語内の `*` を除く）。
    return composerHighlights(text).any { it.kind == ComposerHighlightKind.Italic && it.start == start && it.end == end }
}

private fun wrapComposerText(text: String, start: Int, end: Int, format: ComposerFormat): ComposerEdit {
    // `*abc*` の斜体も外す。新しく付けるときは `<i>` を使う。
    if (format == ComposerFormat.Italic && isAsteriskItalic(text, start, end)) {
        return ComposerEdit(text.replaceSpan(start - 1, end + 1, text.substring(start, end)), TextRange(start - 1, end - 1))
    }
    unwrapComposerText(text, start, end, format.pairs())?.let { return it }
    val selected = text.substring(start, end)
    // 隣のアスタリスク（`*abc*` の斜体など）と並ぶと `***` になり、MFM では別の効果になるので、太字は `<b>` で囲む。
    if (format == ComposerFormat.Bold && isAsteriskItalic(text, start, end)
    ) {
        // `*abc*` の斜体は `<i>` に直して、太字の `<b>` と両方が入力欄にも投稿にも効くようにする。
        val wrapped = "<i><b>$selected</b></i>"
        return ComposerEdit(text.replaceSpan(start - 1, end + 1, wrapped), TextRange(start + 5, start + 5 + selected.length))
    }
    val touchesAsterisk = format == ComposerFormat.Bold &&
        (text.getOrNull(start - 1) == '*' || text.getOrNull(end) == '*' || selected.startsWith("*") || selected.endsWith("*"))
    val (open, close) = if (touchesAsterisk) "<b>" to "</b>" else format.applyPair('\n' in selected)
    return ComposerEdit(text.replaceSpan(start, end, open + selected + close), TextRange(start + open.length, end + open.length))
}

private val wrappedLine = Regex("^`.*`$")

/** インラインコードは改行をまたげないので、空でない行ごとに囲む。 */
private fun inlineCodeComposerText(text: String, start: Int, end: Int): ComposerEdit {
    val selected = text.substring(start, end)
    // 何も選んでいなければ、空の組を入れて間にキャレットを置く。
    if (selected.isEmpty()) {
        // キャレットが空の組の間にあれば、その組を外す（もう一度押すと元に戻る）。
        if (start > 0 && start < text.length && text[start - 1] == '`' && text[start] == '`' &&
            text.getOrNull(start - 2) != '`' && text.getOrNull(start + 1) != '`'
        ) return ComposerEdit(text.replaceSpan(start - 1, start + 1, ""), TextRange(start - 1))
        return ComposerEdit(text.replaceSpan(start, end, "``"), TextRange(start + 1))
    }
    val lines = selected.split("\n")
    val filled = lines.filter { it.isNotEmpty() }
    if (filled.isNotEmpty() && filled.all { it.length >= 2 && wrappedLine.matches(it) }) {
        val next = lines.joinToString("\n") { if (it.isNotEmpty()) it.substring(1, it.length - 1) else it }
        return ComposerEdit(text.replaceSpan(start, end, next), TextRange(start, start + next.length))
    }
    if (lines.size == 1) unwrapComposerText(text, start, end, listOf("`" to "`"))?.let { return it }
    val next = lines.joinToString("\n") { if (it.isNotEmpty()) "`$it`" else it }
    val single = lines.size == 1
    return ComposerEdit(
        text.replaceSpan(start, end, next),
        if (single) TextRange(start + 1, end + 1) else TextRange(start, start + next.length),
    )
}

/** 選択が触れる最初の行の先頭と最後の行の末尾。改行の直後で終わる選択は、次の行まで含めない。 */
private fun lineRange(text: String, start: Int, end: Int): Pair<Int, Int> {
    val lineStart = if (start == 0) 0 else text.lastIndexOf('\n', start - 1) + 1
    val lastChar = if (end > start && text[end - 1] == '\n') end - 1 else end
    val nextBreak = text.indexOf('\n', lastChar)
    return lineStart to if (nextBreak == -1) text.length else nextBreak
}

private fun quoteComposerText(text: String, start: Int, end: Int): ComposerEdit {
    val (lineStart, lineEnd) = lineRange(text, start, end)
    val lines = text.substring(lineStart, lineEnd).split("\n")
    val allQuoted = lines.all { it.startsWith("> ") }
    val next = lines.joinToString("\n") { if (allQuoted) it.drop(2) else "> $it" }
    // 何も選んでいなければ、引用記号の増減に合わせてキャレットを動かし、そのまま入力を続けられるようにする。
    val selection = if (start == end) TextRange(if (allQuoted) maxOf(lineStart, start - 2) else start + 2)
        else TextRange(lineStart, lineStart + next.length)
    return ComposerEdit(text.replaceSpan(lineStart, lineEnd, next), selection)
}

private const val FenceOpen = "```\n"
private const val FenceClose = "\n```"

/** [selected] の末尾にある閉じフェンスの位置（`\n` の位置）と、その行より後に残す改行。末尾の空白はフェンスの一部。 */
private fun closingFenceAt(selected: String): Pair<Int, String>? {
    val at = selected.lastIndexOf(FenceClose)
    if (at < 0) return null
    var k = at + FenceClose.length
    while (k < selected.length && selected[k].let { it == ' ' || it == '\t' || it == '\u3000' }) k++
    val rest = selected.substring(k)
    return if (rest.all { it == '\n' }) at to rest else null
}

/** フェンスは単独の行に置く必要があるので、選択行の全体を囲む。改行を足さないので、同じ操作で元に戻る。 */
private fun codeBlockComposerText(text: String, start: Int, end: Int): ComposerEdit {
    val selected = text.substring(start, end)
    // 外側のブロックを実際に閉じる行（末尾の空白を除いて ``` だけの行）があるか。```kotlin のような行は本文。
    fun hasFence(value: String) = value.split("\n").any { it.trimEnd() == "```" }
    // 新しく囲むときは、開始フェンス（```kotlin など）も保護する。囲むと元のブロックが分断される。
    fun hasAnyFence(value: String) = value.split("\n").any { it.startsWith("```") }
    // 閉じフェンスの行末の空白は、フェンスの一部として扱う。直後の改行は、次の段落との区切りなので残す。
    val closeAt = closingFenceAt(selected)
    if (selected.startsWith(FenceOpen) && closeAt != null && closeAt.first >= FenceOpen.length) {
        val inner = selected.substring(FenceOpen.length, closeAt.first)
        // 複数のブロックを含む選択は、両端のフェンスを外すと内側のフェンスが残って壊れるので、触らない。
        if (hasFence(inner)) return ComposerEdit(text, TextRange(start, end))
        return ComposerEdit(text.replaceSpan(start, end, inner + closeAt.second), TextRange(start, start + inner.length))
    }
    val (lineStart, lineEnd) = lineRange(text, start, end)
    val inner = text.substring(lineStart, lineEnd)
    // フェンスは行全体で照合する（```kotlin の先頭を閉じフェンスとみなさない）。
    val openLineStart = lineStart - FenceOpen.length
    val openIsWholeLine = openLineStart == 0 || (openLineStart > 0 && text[openLineStart - 1] == '\n')
    val afterClose = lineEnd + FenceClose.length
    val closeIsWholeLine = afterClose >= text.length || text.substring(afterClose, text.indexOf('\n', afterClose).let { if (it < 0) text.length else it }).isBlank()
    if (!hasFence(inner) && lineStart >= FenceOpen.length && text.startsWith(FenceOpen, openLineStart) && openIsWholeLine &&
        text.startsWith(FenceClose, lineEnd) && closeIsWholeLine) {
        val from = lineStart - FenceOpen.length
        // 閉じフェンスの行末（末尾の空白を含む）まで外す。
        val closeLineEnd = text.indexOf('\n', afterClose).let { if (it < 0) text.length else it }
        return ComposerEdit(text.replaceSpan(from, closeLineEnd, inner), TextRange(from, from + inner.length))
    }
    // 既存のフェンスを含む行をさらに囲むと、元のフェンスが新しいブロックを閉じて表示が崩れる。下書きはそのまま残す。
    if (hasAnyFence(inner)) return ComposerEdit(text, TextRange(start, end))
    return ComposerEdit(
        text.replaceSpan(lineStart, lineEnd, FenceOpen + inner + FenceClose),
        TextRange(lineStart + FenceOpen.length, lineStart + FenceOpen.length + inner.length),
    )
}

/** `(` の直後 [from] から始まる行き先の終わり（`)` の位置）。http(s) は表示側と同じく丸括弧を対にし、それ以外は最初の `)` まで。 */
private fun linkDestination(text: String, from: Int): Int? {
    linkDestinationEnd(text, from) { true }?.let { return it }
    val close = text.indexOf(')', from)
    return close.takeIf { it >= 0 && text.substring(from, it).none(Char::isWhitespace) }
}

/** `[ラベル](行き先)` の全体なら、ラベルを返す。 */
private fun wholeLinkLabel(selected: String): String? {
    if (!selected.startsWith("[")) return null
    val labelEnd = selected.indexOf("](")
    if (labelEnd < 1) return null
    val label = selected.substring(1, labelEnd)
    if (label.contains(']')) return null
    return label.takeIf { linkDestination(selected, labelEnd + 2) == selected.lastIndex }
}

private fun linkComposerText(text: String, start: Int, end: Int): ComposerEdit {
    val selected = text.substring(start, end)
    // 選んだリンク全体、またはラベルだけを選んだときは外す。
    wholeLinkLabel(selected)?.let { label ->
        return ComposerEdit(text.replaceSpan(start, end, label), TextRange(start, start + label.length))
    }
    // URL だけを選んでいるとき（リンクを作った直後）も外す。
    if (start >= 2 && text.startsWith("](", start - 2) && end < text.length && text[end] == ')') {
        val open = text.lastIndexOf('[', start - 2)
        val label = if (open == -1) "" else text.substring(open + 1, start - 2)
        if (open != -1 && label.none { it == ']' || it == '\n' } && selected.none { it.isWhitespace() } && linkDestination(text, start) == end) {
            return ComposerEdit(text.replaceSpan(open, end + 1, label), TextRange(open, open + label.length))
        }
    }
    val tailEnd = if (text.startsWith("](", end)) linkDestination(text, end + 2) else null
    if (start > 0 && text[start - 1] == '[' && tailEnd != null) {
        return ComposerEdit(
            text.replaceSpan(start - 1, tailEnd + 1, selected),
            TextRange(start - 1, start - 1 + selected.length),
        )
    }
    val url = "https://"
    val urlStart = start + selected.length + 3
    return ComposerEdit("${text.substring(0, start)}[$selected]($url)${text.substring(end)}", TextRange(urlStart, urlStart + url.length))
}

/** 選択範囲に MFM の書式を適用する。すべての書式は、すでに付いていれば外す。 */
fun applyComposerFormat(text: String, selection: TextRange, format: ComposerFormat): ComposerEdit {
    val start = selection.min.coerceIn(0, text.length)
    val end = selection.max.coerceIn(start, text.length)
    return when (format) {
        ComposerFormat.Quote -> quoteComposerText(text, start, end)
        ComposerFormat.CodeBlock -> codeBlockComposerText(text, start, end)
        ComposerFormat.Link -> linkComposerText(text, start, end)
        ComposerFormat.InlineCode -> inlineCodeComposerText(text, start, end)
        else -> wrapComposerText(text, start, end, format)
    }
}
