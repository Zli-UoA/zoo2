package zoo

/** 入力欄で即時に装飾する書式の種類。MFM 固有の記法（`$[…]`・メンション・絵文字・ハッシュタグなど）は対象外。 */
enum class ComposerHighlightKind { Marker, Bold, Italic, Strike, Code, Link, Quote, Block }

/** [start, end) を [kind] で装飾する。文字列は変えない（表示だけ）。重なる範囲は入れ子の書式。 */
data class ComposerHighlight(val start: Int, val end: Int, val kind: ComposerHighlightKind)

/** 極端に長い本文で入力が重くならないための安全弁。通常の下書きでは届かない。 */
private const val highlightLimit = 60_000

private class Rule(
    val opener: String,
    val regex: Regex?,
    val open: Int,
    val close: Int,
    val kind: ComposerHighlightKind,
    /** 閉じ記号が文字列に 1 つもなくなったら、以降の開き記号は調べない（長文の再走査を避ける）。 */
    val closer: String? = null,
    /** 閉じ記号を、インラインコードの中を読み飛ばして探す（MFM と同じ。コード内の記号で外側が閉じない）。 */
    val skipsCode: Boolean = false,
    val nonSpaceStart: Boolean = false,
)

// Web の `composerHighlight.ts` と同じ判定。先に並べたものを優先する。
private val rules = listOf(
    Rule("`", Regex("`([^`\\n]+)`"), 1, 1, ComposerHighlightKind.Code),
    Rule("**", null, 2, 2, ComposerHighlightKind.Bold, "**", skipsCode = true, nonSpaceStart = true),
    Rule("<b>", null, 3, 4, ComposerHighlightKind.Bold, "</b>", skipsCode = true),
    Rule("<i>", null, 3, 4, ComposerHighlightKind.Italic, "</i>", skipsCode = true),
    Rule("<s>", null, 3, 4, ComposerHighlightKind.Strike, "</s>", skipsCode = true),
    Rule("~~", Regex("~~([^~\\n]+?)~~"), 2, 2, ComposerHighlightKind.Strike),
    Rule("*", Regex("\\*([A-Za-z0-9 \\t\u3000]+?)\\*(?!\\*)"), 1, 1, ComposerHighlightKind.Italic),
)
private val plain = Regex("<plain>[\\s\\S]*?</plain>")
private const val none = Int.MAX_VALUE

/** [needle] の次の位置を、問い合わせが進む間は再検索せずに返す（長文でも線形に保つ）。 */
private class NextFinder(private val text: String, private val needle: String) {
    private var from = -1
    private var result = -1
    fun next(query: Int): Int {
        if (from in 0..query && result >= query) return result
        result = indexOrNone(text, needle, query)
        from = query
        return result
    }
}

private class Finders(text: String) {
    val linkClose = NextFinder(text, "](")
    val newline = NextFinder(text, "\n")
    val plainClose = NextFinder(text, "</plain>")
    /** 宛先の解析に失敗した `http(s)://` の位置。同じ宛先を、ラベルの `[` ごとに調べ直さない。 */
    var failedUrlStart = -1
}

private class Range(val start: Int, val end: Int, val open: Int, val close: Int, val block: Boolean)

/**
 * 入力欄の本文から、装飾する範囲を返す純関数。閉じた記法だけが対象で、閉じていない間は何も返さない。
 * 何を書式とみなすかは Web 版（`composerHighlight.ts`）と同じ: `*x*` は ASCII の英数字と空白だけ、`~~`・インラインコードは 1 行内、
 * `**`・`<b>`・`<i>`・`<s>` は行をまたげる。コード・コードブロック・閉じた `<plain>…</plain>` の中は装飾しない。
 * 閉じ記号がもうないと分かった種類は以降の開き記号を調べず、長文でも二乗にならない。
 */
fun composerHighlights(text: String): List<ComposerHighlight> {
    if (text.isEmpty() || text.length > highlightLimit) return emptyList()
    val out = mutableListOf<ComposerHighlight>()
    fun add(start: Int, end: Int, kind: ComposerHighlightKind) { if (end > start) out += ComposerHighlight(start, end, kind) }
    val inBlock = BooleanArray(text.length)
    val finders = Finders(text)
    // コードブロックと閉じた <plain> は、先に始まる方が後の方を飲み込む（MFM の解析順）。
    val ranges = (codeBlocks(text) + plainRanges(text)).sortedBy { it.start }
    var taken = 0
    for (range in ranges) {
        if (range.start < taken) continue
        taken = range.end
        for (k in range.start until range.end) inBlock[k] = true
        if (!range.block) continue
        add(range.start, range.end, ComposerHighlightKind.Block)
        add(range.start, range.open, ComposerHighlightKind.Marker)
        add(range.close, range.end, ComposerHighlightKind.Marker)
    }
    var i = 0
    while (i < text.length) {
        if (inBlock[i]) { i++; continue }
        var end = i
        while (end < text.length && !inBlock[end]) end++
        scan(text, i, end, out, finders)
        i = end
    }
    // 引用: 行頭の `> `。
    var lineStart = 0
    for (line in text.split('\n')) {
        if (lineStart < text.length && !inBlock[lineStart] && line.startsWith("> ")) {
            add(lineStart, lineStart + 2, ComposerHighlightKind.Marker)
            add(lineStart + 2, lineStart + line.length, ComposerHighlightKind.Quote)
        }
        lineStart += line.length + 1
    }
    return out
}

private fun indexOrNone(text: String, needle: String, from: Int) = text.indexOf(needle, from).let { if (it < 0) none else it }

private fun scan(text: String, from: Int, to: Int, out: MutableList<ComposerHighlight>, finders: Finders) {
    fun add(start: Int, end: Int, kind: ComposerHighlightKind) { if (end > start) out += ComposerHighlight(start, end, kind) }
    val gone = HashSet<String>()
    var noUrlBefore = -1
    var i = from
    while (i < to) {
        var matched = false
        val ch = text[i]
        if (ch == '<' && "</plain>" !in gone && text.startsWith("<plain>", i)) {
            val p = plain.matchAt(text, i)
            if (p != null && i + p.value.length <= to) { i += p.value.length; continue }
            val c = indexOrNone(text, "</plain>", i + 7)
            if (c >= to) gone += "</plain>"
        }
        if (ch == '\\' && i + 1 < to && text[i + 1] in inlineEscapes) {
            // エスケープした記号は、記法として読まない。
            i += 2
            continue
        }
        if (ch == '`' || ch == '*' || ch == '<' || ch == '~') {
            for (rule in rules) {
                if (!text.startsWith(rule.opener, i)) continue
                if (rule.closer != null && rule.closer in gone) continue
                if (rule.opener == "*" && i > 0 && text[i - 1].isLetterOrDigit()) continue
                // 開き記号の直後が空白のときは、この開き記号が無効なだけ。後続の候補は調べる。
                if (rule.nonSpaceStart && text.getOrNull(i + rule.opener.length)?.isWhitespace() != false) continue
                val end = if (rule.skipsCode) pairedEnd(text, i, rule, finders) else rule.regex!!.matchAt(text, i)?.let { i + it.value.length } ?: -1
                if (end < 0 || end > to) {
                    // 有効な閉じ記号（エスケープやコード内を除く）が、この範囲にもうないなら、以降の開き記号は調べない。
                    if (rule.closer != null) gone += rule.closer
                    continue
                }
                add(i, i + rule.open, ComposerHighlightKind.Marker)
                add(end - rule.close, end, ComposerHighlightKind.Marker)
                add(i + rule.open, end - rule.close, rule.kind)
                // コードの中は装飾しない。
                if (rule.kind != ComposerHighlightKind.Code) scan(text, i + rule.open, end - rule.close, out, finders)
                i = end
                matched = true
                break
            }
        } else if (ch == '[') {
            // ラベルは同じ行の中で最初の `](` までで、`[` を含められる（表示側と同じ）。長さの上限はない。
            val found = finders.linkClose.next(i + 1)
            val close = if (found < to && found < finders.newline.next(i + 1)) found else -1
            if (close >= 0) {
                val urlStart = close + 2
                val scheme = if (text.startsWith("https://", urlStart)) 8 else if (text.startsWith("http://", urlStart)) 7 else 0
                if (scheme != 0 && urlStart + scheme >= noUrlBefore && urlStart != finders.failedUrlStart) {
                    val destination = linkDestinationEnd(text, urlStart) { true }
                    if (destination != null) {
                        if (destination > urlStart + scheme && destination + 1 <= to) {
                            val end = destination + 1
                            add(i, i + 1, ComposerHighlightKind.Marker)
                            add(i + 1, close, ComposerHighlightKind.Link)
                            scan(text, i + 1, close, out, finders)
                            add(close, end, ComposerHighlightKind.Marker)
                            i = end
                            matched = true
                        }
                    } else {
                        // 空白か文字列の終わりまで対応する `)` がない。そこまでの url は同じく成立しない。
                        finders.failedUrlStart = urlStart
                        var e = urlStart + scheme
                        var sawClose = false
                        while (e < text.length && !text[e].isWhitespace()) { if (text[e] == ')') sawClose = true; e++ }
                        // `)` がなければ、この範囲から始まる別のリンクも成立しない。`)` があれば、後続の候補は個別に調べる。
                        if (!sawClose) noUrlBefore = e
                    }
                }
            }
        }
        if (!matched) i++
    }
}

/** コードブロックの範囲（開始フェンスの行頭から、閉じフェンスの行末まで）。 */
private fun codeBlocks(text: String): List<Range> {
    val blocks = mutableListOf<Range>()
    var offset = 0
    var openStart = -1
    var openEnd = 0
    for (line in text.split('\n')) {
        val lineEnd = offset + line.length
        if (openStart < 0) {
            if (line.startsWith("```")) { openStart = offset; openEnd = lineEnd }
        } else if (line.trimEnd() == "```") {
            blocks += Range(openStart, lineEnd, openEnd, offset, true)
            openStart = -1
        }
        offset = lineEnd + 1
    }
    return blocks
}

/**
 * 先に範囲を確定する `<plain>…</plain>`。改行をまたぐものだけ（引用・フェンスの判定に効くため）。
 * 1 行で閉じるものは [scan] が先に始まる記号の順で扱う。インラインコードの中で始まるものは除く。
 * 閉じ記号がなければそこで打ち切る（走査を線形に保つ）。
 */
private fun plainRanges(text: String): List<Range> {
    val ranges = mutableListOf<Range>()
    var from = 0
    var close = -1
    var newline = -1
    var tick = -1
    var scanned = 0
    var ticks = 0
    while (true) {
        val start = text.indexOf("<plain>", from)
        if (start == -1) break
        // 直前にバックスラッシュが奇数個あれば、エスケープされた `<` で、タグではない。
        var slashes = 0
        while (start - 1 - slashes >= 0 && text[start - 1 - slashes] == '\\') slashes++
        if (slashes % 2 == 1) { from = start + 7; continue }
        if (close < start + 7) {
            val c = text.indexOf("</plain>", start + 7)
            if (c == -1) break
            close = c
        }
        if (newline < start + 7) newline = indexOrNone(text, "\n", start + 7)
        if (newline > close) { from = close + 8; continue }
        while (scanned < start) {
            val c = text[scanned]
            if (c == '\n') ticks = 0 else if (c == '`') ticks++
            scanned++
        }
        if (tick < start + 7) tick = indexOrNone(text, "`", start + 7)
        if (ticks % 2 == 1 && tick < newline) { from = start + 7; continue }
        ranges += Range(start, close + 8, start, close + 8, false)
        from = close + 8
    }
    return ranges
}

/** [rule] の閉じ記号の直後の位置。インラインコード（1 行内の `…`）の中は読み飛ばす。閉じなければ -1。 */
private fun pairedEnd(text: String, at: Int, rule: Rule, finders: Finders): Int {
    val bodyStart = at + rule.opener.length
    if (rule.nonSpaceStart && (bodyStart >= text.length || text[bodyStart].isWhitespace())) return -1
    var k = bodyStart
    while (k < text.length) {
        if (k > bodyStart && text.startsWith(rule.closer!!, k)) return k + rule.closer.length
        if (text[k] == '\\' && k + 1 < text.length && text[k + 1] in inlineEscapes) {
            k += 2
            continue
        }
        // 閉じた `<plain>…</plain>` は丸ごと読み飛ばす（MFM と同じ）。閉じていなければ通常の文字。
        if (text[k] == '<' && text.startsWith("<plain>", k)) {
            val c = finders.plainClose.next(k + 7)
            if (c != none) {
                k = c + 8
                continue
            }
        }
        if (text[k] == '`') {
            // 閉じのバッククォートか改行の、先に現れた方で探索を止める。
            var j = k + 1
            while (j < text.length && text[j] != '`' && text[j] != '\n') j++
            if (j > k + 1 && j < text.length && text[j] == '`') {
                k = j + 1
                continue
            }
        }
        k++
    }
    return -1
}
