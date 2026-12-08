package zoo

/** 入力欄で即時に装飾する書式の種類。MFM 固有の記法（`$[…]`・メンション・絵文字・ハッシュタグなど）は対象外。 */
enum class ComposerHighlightKind { Marker, Bold, Italic, Strike, Code, Link, Quote }

/** [start, end) を [kind] で装飾する。文字列は変えない（表示だけ）。重なる範囲は入れ子の書式。 */
data class ComposerHighlight(val start: Int, val end: Int, val kind: ComposerHighlightKind)

/** 長い本文で入力が重くならないよう、これを超える本文は装飾しない。 */
private const val highlightLimit = 20_000
private const val highlightDepth = 4

/**
 * 入力欄の本文から、装飾する範囲を返す純関数。閉じた記法だけが対象で、閉じていない間は何も返さない。
 * 判定は MFM が実際に解釈する条件に合わせる: `*x*` は本文が ASCII の英数字と空白だけで、直前が文字・数字でないとき、
 * `~~`・`*`・インラインコードは 1 行内、リンクは http(s) の行き先を持つ `[ラベル](url)`。コードの中は他の書式を解釈しない。
 */
fun composerHighlights(text: String): List<ComposerHighlight> {
    if (text.isEmpty() || text.length > highlightLimit) return emptyList()
    val out = mutableListOf<ComposerHighlight>()
    var lineStart = 0
    while (lineStart <= text.length) {
        val lineEnd = text.indexOf('\n', lineStart).let { if (it < 0) text.length else it }
        if (text.startsWith("```", lineStart)) {
            val close = text.indexOf("```", lineStart + 3)
            if (close >= 0) {
                out += ComposerHighlight(lineStart, lineStart + 3, ComposerHighlightKind.Marker)
                out += ComposerHighlight(lineStart + 3, close, ComposerHighlightKind.Code)
                out += ComposerHighlight(close, close + 3, ComposerHighlightKind.Marker)
                val after = close + 3
                lineStart = text.indexOf('\n', after).let { if (it < 0) text.length + 1 else it + 1 }
                continue
            }
        }
        var contentStart = lineStart
        if (text.startsWith(">", lineStart)) {
            out += ComposerHighlight(lineStart, lineStart + 1, ComposerHighlightKind.Marker)
            out += ComposerHighlight(lineStart + 1, lineEnd, ComposerHighlightKind.Quote)
            contentStart = lineStart + 1
        }
        scan(text, contentStart, lineEnd, 0, out)
        lineStart = lineEnd + 1
    }
    return out.filter { it.end > it.start }
}

private fun isAsciiWordOrSpace(c: Char) = c in 'a'..'z' || c in 'A'..'Z' || c in '0'..'9' || c == ' '

/** 1 行 [from, to) を走査する。`**`・`<i>`・`<s>` も同じ行の中で閉じたものだけ装飾する。 */
private fun scan(text: String, from: Int, to: Int, depth: Int, out: MutableList<ComposerHighlight>) {
    var at = from
    fun pair(open: String, close: String, kind: ComposerHighlightKind, asciiOnly: Boolean = false): Boolean {
        if (!text.startsWith(open, at) || at + open.length > to) return false
        if (open.length == 1 && at > from && text[at - 1].isLetterOrDigit()) return false
        val bodyStart = at + open.length
        val stop = text.indexOf(close, bodyStart).takeIf { it in bodyStart + 1..to - close.length } ?: return false
        if (asciiOnly && !(bodyStart until stop).all { isAsciiWordOrSpace(text[it]) }) return false
        out += ComposerHighlight(at, bodyStart, ComposerHighlightKind.Marker)
        out += ComposerHighlight(bodyStart, stop, kind)
        out += ComposerHighlight(stop, stop + close.length, ComposerHighlightKind.Marker)
        if (depth < highlightDepth) scan(text, bodyStart, stop, depth + 1, out)
        at = stop + close.length
        return true
    }
    while (at < to) {
        val c = text[at]
        if (c == '\\') { at += 2; continue }
        if (c == '`' && !text.startsWith("```", at)) {
            val stop = text.indexOf('`', at + 1)
            if (stop > at + 1 && stop < to) {
                out += ComposerHighlight(at, at + 1, ComposerHighlightKind.Marker)
                out += ComposerHighlight(at + 1, stop, ComposerHighlightKind.Code)
                out += ComposerHighlight(stop, stop + 1, ComposerHighlightKind.Marker)
                at = stop + 1
                continue
            }
        }
        if (c == '[') {
            val labelEnd = text.indexOf("](", at + 1)
            if (labelEnd > at + 1 && labelEnd < to) {
                val urlEnd = linkDestinationEnd(text, labelEnd + 2) { true }
                if (urlEnd != null && urlEnd < to) {
                    out += ComposerHighlight(at, at + 1, ComposerHighlightKind.Marker)
                    out += ComposerHighlight(at + 1, labelEnd, ComposerHighlightKind.Link)
                    out += ComposerHighlight(labelEnd, urlEnd + 1, ComposerHighlightKind.Marker)
                    at = urlEnd + 1
                    continue
                }
            }
        }
        val matched = pair("**", "**", ComposerHighlightKind.Bold) ||
            pair("<i>", "</i>", ComposerHighlightKind.Italic) ||
            pair("<s>", "</s>", ComposerHighlightKind.Strike) ||
            pair("~~", "~~", ComposerHighlightKind.Strike) ||
            (!text.startsWith("**", at) && pair("*", "*", ComposerHighlightKind.Italic, asciiOnly = true))
        if (!matched) at++
    }
}
