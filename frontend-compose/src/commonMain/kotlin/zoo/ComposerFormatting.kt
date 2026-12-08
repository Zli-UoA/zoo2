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
    ComposerFormat.Bold -> listOf("**" to "**")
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
private fun unwrapComposerText(text: String, start: Int, end: Int, pairs: List<MarkerPair>): ComposerEdit? {
    val selected = text.substring(start, end)
    for ((open, close) in pairs) {
        if (selected.length >= open.length + close.length && selected.startsWith(open) && selected.endsWith(close)) {
            val inner = selected.substring(open.length, selected.length - close.length)
            return ComposerEdit(text.replaceSpan(start, end, inner), TextRange(start, start + inner.length))
        }
        if (start >= open.length && text.startsWith(open, start - open.length) && text.startsWith(close, end)) {
            return ComposerEdit(
                text.replaceSpan(start - open.length, end + close.length, selected),
                TextRange(start - open.length, end - open.length),
            )
        }
    }
    return null
}

private fun wrapComposerText(text: String, start: Int, end: Int, format: ComposerFormat): ComposerEdit {
    unwrapComposerText(text, start, end, format.pairs())?.let { return it }
    val selected = text.substring(start, end)
    val (open, close) = format.applyPair('\n' in selected)
    return ComposerEdit(text.replaceSpan(start, end, open + selected + close), TextRange(start + open.length, end + open.length))
}

private val wrappedLine = Regex("^`.*`$")

/** インラインコードは改行をまたげないので、空でない行ごとに囲む。 */
private fun inlineCodeComposerText(text: String, start: Int, end: Int): ComposerEdit {
    val selected = text.substring(start, end)
    // 何も選んでいなければ、空の組を入れて間にキャレットを置く。
    if (selected.isEmpty()) return ComposerEdit(text.replaceSpan(start, end, "``"), TextRange(start + 1))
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
    return ComposerEdit(text.replaceSpan(lineStart, lineEnd, next), TextRange(lineStart, lineStart + next.length))
}

private const val FenceOpen = "```\n"
private const val FenceClose = "\n```"

/** フェンスは単独の行に置く必要があるので、選択行の全体を囲む。改行を足さないので、同じ操作で元に戻る。 */
private fun codeBlockComposerText(text: String, start: Int, end: Int): ComposerEdit {
    val selected = text.substring(start, end)
    if (selected.length >= FenceOpen.length + FenceClose.length && selected.startsWith(FenceOpen) && selected.endsWith(FenceClose)) {
        val inner = selected.substring(FenceOpen.length, selected.length - FenceClose.length)
        return ComposerEdit(text.replaceSpan(start, end, inner), TextRange(start, start + inner.length))
    }
    val (lineStart, lineEnd) = lineRange(text, start, end)
    val inner = text.substring(lineStart, lineEnd)
    if (lineStart >= FenceOpen.length && text.startsWith(FenceOpen, lineStart - FenceOpen.length) && text.startsWith(FenceClose, lineEnd)) {
        val from = lineStart - FenceOpen.length
        return ComposerEdit(text.replaceSpan(from, lineEnd + FenceClose.length, inner), TextRange(from, from + inner.length))
    }
    return ComposerEdit(
        text.replaceSpan(lineStart, lineEnd, FenceOpen + inner + FenceClose),
        TextRange(lineStart + FenceOpen.length, lineStart + FenceOpen.length + inner.length),
    )
}

private val linkPattern = Regex("^\\[([^\\]]*)]\\([^)\\s]*\\)$")
private val linkTail = Regex("^]\\([^)\\s]*\\)")

private fun linkComposerText(text: String, start: Int, end: Int): ComposerEdit {
    val selected = text.substring(start, end)
    // 選んだリンク全体、またはラベルだけを選んだときは外す。
    linkPattern.matchEntire(selected)?.let {
        val label = it.groupValues[1]
        return ComposerEdit(text.replaceSpan(start, end, label), TextRange(start, start + label.length))
    }
    // URL だけを選んでいるとき（リンクを作った直後）も外す。
    if (start >= 2 && text.startsWith("](", start - 2) && end < text.length && text[end] == ')') {
        val open = text.lastIndexOf('[', start - 2)
        val label = if (open == -1) "" else text.substring(open + 1, start - 2)
        if (open != -1 && label.none { it == ']' || it == '\n' } && selected.none { it.isWhitespace() }) {
            return ComposerEdit(text.replaceSpan(open, end + 1, label), TextRange(open, open + label.length))
        }
    }
    val tail = linkTail.find(text.substring(end))
    if (start > 0 && text[start - 1] == '[' && tail != null) {
        return ComposerEdit(
            text.replaceSpan(start - 1, end + tail.value.length, selected),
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
