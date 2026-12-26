package zoo.android

import java.nio.charset.Charset
import org.jsoup.Jsoup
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
    .addTags("style", "main", "article", "section", "aside", "nav", "header", "footer", "figure",
        "figcaption", "details", "summary", "mark", "time", "ruby", "rp", "rt", "del", "ins", "s", "kbd", "small")
    .addAttributes(":all", "id", "class", "style", "lang", "dir", "title", "hidden")

internal fun htmlDocument(bytes: ByteArray, type: String): HtmlDocument {
    require(bytes.size <= MaxHtmlBytes)
    val source = String(bytes, bytes.htmlCharset(type)).removePrefix("\uFEFF")
    require(source.length <= MaxHtmlCharacters)
    val parsed = Jsoup.parse(source)
    parsed.select("script, iframe, object, embed, noscript, svg, math").remove()
    parsed.select("template[shadowrootmode]").unwrap()
    parsed.select("template").remove()
    parsed.body().prependChildren(parsed.head().select("style"))
    val clean = Cleaner(staticHtml).clean(parsed)
    clean.outputSettings().prettyPrint(false)
    for (tag in listOf("html", "body")) {
        val original = parsed.selectFirst(tag) ?: continue
        val target = clean.selectFirst(tag) ?: continue
        for (key in listOf("lang", "dir", "style", "class", "id")) {
            if (original.hasAttr(key)) target.attr(key, original.attr(key))
        }
    }
    val policy = """<!doctype html><meta http-equiv="Content-Security-Policy" content="$HtmlCsp">"""
    return HtmlDocument(source, policy + clean.outerHtml())
}
