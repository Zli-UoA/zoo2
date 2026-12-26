package zoo.android

import java.io.StringReader
import java.nio.charset.Charset
import org.jsoup.nodes.Document
import org.jsoup.nodes.Element
import org.jsoup.nodes.Node
import org.jsoup.parser.Parser
import org.jsoup.parser.StreamParser
import org.jsoup.safety.Cleaner
import org.jsoup.safety.Safelist

internal const val MaxHtmlBytes = 12L * 1024 * 1024
private const val MaxHtmlCharacters = 500_000
private const val HtmlCsp = "default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:; base-uri 'none'; form-action 'none'"

internal fun isHtmlAttachment(name: String, type: String): Boolean =
    type.substringBefore(';').trim().equals("text/html", ignoreCase = true) ||
        name.substringAfterLast('.', "").lowercase() in setOf("html", "htm")

internal class HtmlDocument(val source: String, val rendered: String)

private val charsetParameter = Regex("""charset\s*=\s*["']?([^\s;"']+)""", RegexOption.IGNORE_CASE)
private val metaCharset = Regex("""<meta\b[^>]*?charset\s*=\s*["']?\s*([^\s"';>/]+)""", RegexOption.IGNORE_CASE)

private fun charset(label: String?): Charset? {
    if (label == null) return null
    return try {
        Charset.forName(when (label.lowercase()) {
            "latin1", "iso-8859-1", "us-ascii" -> "windows-1252"
            "shift_jis", "shift-jis", "sjis" -> "windows-31j"
            else -> label
        })
    } catch (_: IllegalArgumentException) { null }
}

// Web の htmlFileText と同じ順で BOM、MIME、先頭 1 KiB の meta を調べる。
private fun ByteArray.htmlCharset(type: String): Charset {
    val head = String(this, 0, minOf(size, 1024), Charsets.ISO_8859_1)
    if (head.startsWith("\u00ef\u00bb\u00bf")) return Charsets.UTF_8
    if (head.startsWith("\u00ff\u00fe")) return Charsets.UTF_16LE
    if (head.startsWith("\u00fe\u00ff")) return Charsets.UTF_16BE
    val markup = head.replace(Regex("<!--[\\s\\S]*?(?:-->|$)"), "")
    return charset(charsetParameter.find(type)?.groupValues?.get(1))
        ?: charset(metaCharset.find(markup)?.groupValues?.get(1)) ?: Charsets.UTF_8
}

// WebView に渡すのは静的な要素だけ。リンク先、イベント、フォーム、meta、外部リソースの指定は引き継がない。
private val staticHtml = Safelist.relaxed()
    .removeAttributes("a", "href")
    .removeAttributes("blockquote", "cite")
    .removeAttributes("q", "cite")
    .removeProtocols("img", "src", "http", "https")
    .addProtocols("img", "src", "data")
    .addAttributes("details", "open")
    .addTags("hr", "style", "main", "article", "section", "aside", "nav", "header", "footer", "figure",
        "figcaption", "details", "summary", "mark", "time", "ruby", "rp", "rt", "del", "ins", "s", "kbd", "small")
    .addAttributes(":all", "id", "class", "style", "lang", "dir", "title", "hidden")

// 未閉鎖の書式タグを jsoup が段落ごとに再構築すると、短い入力でも属性が何度も複製される。
private class DomBudget(private val checkActive: () -> Unit) {
    private var nodes = 25_000
    private var attributes = 25_000
    private var characters = MaxHtmlCharacters

    fun count(node: Node) {
        checkActive()
        require(--nodes >= 0) { "Too many HTML nodes" }
        if (node !is Element || node.attributesSize() == 0) return
        attributes -= node.attributesSize()
        require(attributes >= 0) { "Too many HTML attributes" }
        for (attribute in node.attributes()) {
            checkActive()
            characters -= attribute.key.length + attribute.value.length
            require(characters >= 0) { "HTML attributes too large" }
        }
    }
}

private fun parseBounded(source: String, checkActive: () -> Unit): Document {
    // 閉じタグが現れない入力でも、パーサーが次のバッファを読むときに取り消せるようにする。
    val reader = object : StringReader(source) {
        override fun read(buffer: CharArray, offset: Int, length: Int): Int {
            checkActive()
            return super.read(buffer, offset, length)
        }
    }
    return StreamParser(Parser.htmlParser()).parse(reader, "").use { parser ->
        // 要素が閉じるたびに調べ、巨大なツリーを最後まで組み立てない。
        val elements = DomBudget(checkActive)
        for (element in parser) elements.count(element)
        // 補正後のツリーでは、テキストやコメントなどの非要素ノードも数える。
        val tree = DomBudget(checkActive)
        parser.document().also { doc -> doc.traverse { node, _ -> tree.count(node) } }
    }
}

// エスケープや閉じタグの補完で増えた分も、Base64 変換前に CSP 込みで 100 万文字までに抑える。
internal class HtmlOutput(private val checkActive: () -> Unit) : Appendable {
    private val buffer = StringBuilder()

    override fun append(value: CharSequence?): Appendable {
        val text = value ?: "null"
        return append(text, 0, text.length)
    }

    override fun append(value: CharSequence?, start: Int, end: Int): Appendable = apply {
        checkActive()
        require(end - start <= 1_000_000 - buffer.length) { "Rendered HTML too large" }
        buffer.append(value, start, end)
    }

    override fun append(value: Char): Appendable = apply {
        checkActive()
        require(buffer.length < 1_000_000) { "Rendered HTML too large" }
        buffer.append(value)
    }

    override fun toString() = buffer.toString()
}

internal fun htmlDocument(bytes: ByteArray, type: String, checkActive: () -> Unit = {}): HtmlDocument {
    checkActive()
    require(bytes.size <= MaxHtmlBytes)
    val source = String(bytes, bytes.htmlCharset(type)).removePrefix("\uFEFF")
    require(source.length <= MaxHtmlCharacters)
    val parsed = parseBounded(source, checkActive)
    parsed.select("script, iframe, object, embed, noscript, svg, math").asReversed().forEach {
        checkActive()
        it.remove()
    }
    parsed.select("template").asReversed().forEach {
        checkActive()
        if (it.hasAttr("shadowrootmode")) it.unwrap() else it.remove()
    }
    parsed.body().prependChildren(parsed.head().select("style"))
    val rules = object : Safelist(staticHtml) {
        override fun isSafeTag(tag: String): Boolean {
            checkActive()
            return super.isSafeTag(tag)
        }
    }
    val clean = Cleaner(rules).clean(parsed)
    clean.outputSettings().prettyPrint(false)
    for (tag in listOf("html", "body")) {
        val original = parsed.selectFirst(tag) ?: continue
        val target = clean.selectFirst(tag) ?: continue
        for (key in listOf("lang", "dir", "style", "class", "id")) {
            if (original.hasAttr(key)) target.attr(key, original.attr(key))
        }
    }
    val policy = """<!doctype html><meta http-equiv="Content-Security-Policy" content="$HtmlCsp">"""
    return HtmlDocument(source, clean.html(HtmlOutput(checkActive).append(policy)).toString())
}
