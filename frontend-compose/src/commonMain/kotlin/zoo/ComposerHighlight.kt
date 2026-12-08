package zoo

/** 入力欄で即時に装飾する書式の種類。MFM 固有の記法（`$[…]`・メンション・絵文字・ハッシュタグなど）は対象外。 */
enum class ComposerHighlightKind { Marker, Bold, Italic, Strike, Code, Link, Quote, Block }

/** [start, end) を [kind] で装飾する。文字列は変えない（表示だけ）。重なる範囲は入れ子の書式。 */
data class ComposerHighlight(val start: Int, val end: Int, val kind: ComposerHighlightKind)

/** 長い本文で入力が重くならないよう、これを超える本文は装飾しない。 */
private const val highlightLimit = 10_000

private class Rule(val regex: Regex, val open: Int, val close: Int, val kind: ComposerHighlightKind)

// Web の `composerHighlight.ts` と同じ判定。先に並べたものを優先する。
private val rules = listOf(
    Rule(Regex("`([^`\\n]+)`"), 1, 1, ComposerHighlightKind.Code),
    Rule(Regex("\\*\\*(?=\\S)([\\s\\S]+?)\\*\\*"), 2, 2, ComposerHighlightKind.Bold),
    Rule(Regex("<i>([\\s\\S]+?)</i>"), 3, 4, ComposerHighlightKind.Italic),
    Rule(Regex("<s>([\\s\\S]+?)</s>"), 3, 4, ComposerHighlightKind.Strike),
    Rule(Regex("~~([^~\\n]+?)~~"), 2, 2, ComposerHighlightKind.Strike),
    Rule(Regex("\\*([A-Za-z0-9 \\t\u3000]+?)\\*(?!\\*)"), 1, 1, ComposerHighlightKind.Italic),
)
private val plain = Regex("<plain>[\\s\\S]*?</plain>")
private val link = Regex("\\[([^\\]\\n]*)]\\((https?://[^)\\s]+)\\)")

/**
 * 入力欄の本文から、装飾する範囲を返す純関数。閉じた記法だけが対象で、閉じていない間は何も返さない。
 * 何を書式とみなすかは Web 版（`composerHighlight.ts`）と同じ: `*x*` は ASCII の英数字と空白だけ、`~~`・インラインコードは 1 行内、
 * `**`・`<i>`・`<s>` は行をまたげる。閉じた `<plain>…</plain>` とコードの中は装飾しない。
 */
fun composerHighlights(text: String): List<ComposerHighlight> {
    if (text.isEmpty() || text.length > highlightLimit) return emptyList()
    val out = mutableListOf<ComposerHighlight>()
    val inBlock = BooleanArray(text.length)
    fun add(start: Int, end: Int, kind: ComposerHighlightKind) { if (end > start) out += ComposerHighlight(start, end, kind) }

    // コードブロック: 行頭の ``` から、行全体が ``` の行まで。
    var offset = 0
    var openStart = -1
    var openEnd = 0
    for (line in text.split('\n')) {
        val lineEnd = offset + line.length
        if (openStart < 0) {
            if (line.startsWith("```")) { openStart = offset; openEnd = lineEnd }
        } else if (line.trimEnd() == "```") {
            add(openStart, lineEnd, ComposerHighlightKind.Block)
            add(openStart, openEnd, ComposerHighlightKind.Marker)
            add(offset, lineEnd, ComposerHighlightKind.Marker)
            for (k in openStart until lineEnd) inBlock[k] = true
            openStart = -1
        }
        offset = lineEnd + 1
    }
    var i = 0
    while (i < text.length) {
        if (inBlock[i]) { i++; continue }
        var end = i
        while (end < text.length && !inBlock[end]) end++
        scan(text, i, end, out)
        i = end
    }
    // 引用: 行頭の `> `。
    var lineStart = 0
    for (line in text.split('\n')) {
        if (!inBlock.getOrElse(lineStart) { false } && line.startsWith("> ")) {
            add(lineStart, lineStart + 2, ComposerHighlightKind.Marker)
            add(lineStart + 2, lineStart + line.length, ComposerHighlightKind.Quote)
        }
        lineStart += line.length + 1
    }
    return out
}

private fun scan(text: String, from: Int, to: Int, out: MutableList<ComposerHighlight>) {
    val slice = text.substring(0, to)
    fun add(start: Int, end: Int, kind: ComposerHighlightKind) { if (end > start) out += ComposerHighlight(start, end, kind) }
    var i = from
    while (i < to) {
        var matched = false
        val ch = slice[i]
        if (ch == '<') {
            val p = plain.matchAt(slice, i)
            if (p != null) { i += p.value.length; continue }
        }
        if (ch == '`' || ch == '*' || ch == '<' || ch == '~') {
            for (rule in rules) {
                val m = rule.regex.matchAt(slice, i) ?: continue
                val end = i + m.value.length
                add(i, i + rule.open, ComposerHighlightKind.Marker)
                add(end - rule.close, end, ComposerHighlightKind.Marker)
                add(i + rule.open, end - rule.close, rule.kind)
                if (rule.kind != ComposerHighlightKind.Code) scan(text, i + rule.open, end - rule.close, out)
                i = end
                matched = true
                break
            }
        } else if (ch == '[') {
            val m = link.matchAt(slice, i)
            if (m != null) {
                val end = i + m.value.length
                val labelEnd = i + 1 + m.groupValues[1].length
                add(i, i + 1, ComposerHighlightKind.Marker)
                add(i + 1, labelEnd, ComposerHighlightKind.Link)
                scan(text, i + 1, labelEnd, out)
                add(labelEnd, end, ComposerHighlightKind.Marker)
                i = end
                matched = true
            }
        }
        if (!matched) i++
    }
}
