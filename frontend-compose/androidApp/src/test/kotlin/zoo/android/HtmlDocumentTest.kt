package zoo.android

import kotlin.test.*
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Job
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.test.runTest
import kotlinx.coroutines.withTimeoutOrNull
import org.jsoup.Jsoup

class HtmlDocumentTest {
    @Test fun recognizesMimeOrExtensionAndUsesBrowserCharsetPrecedence() {
        assertTrue(isHtmlAttachment("notes", "Text/HTML; charset=Shift_JIS"))
        assertTrue(isHtmlAttachment("notes.HTM", "application/octet-stream"))
        assertTrue(isHtmlAttachment("notes.html", "text/plain"))
        assertFalse(isHtmlAttachment("notes.html.txt", "text/plain"))
        val source = "<!--<meta charset=utf-8>--><meta charset=Shift_JIS><p>日本語"
        assertEquals(source, htmlDocument(source.toByteArray(charset("Shift_JIS")), "").source)
        assertEquals(source, htmlDocument(source.encodeToByteArray(), "text/html; charset=UTF-8").source)
        assertEquals(source, htmlDocument(("\uFEFF" + source).encodeToByteArray(), "text/html; charset=Shift_JIS").source)
    }

    @Test fun sanitizesOnlyTheRenderedCopyEvenWithBrokenMarkup() {
        val source = """
            <meta http-equiv=refresh content="0;url=https://example.org"><style>p{color:red}</style>
            <body onload="run()"><script>run()</script><iframe srcdoc="bad"></iframe>
            <template shadowrootmode=open><a href="//example.org" ping="/log">本文</a></template>
            <form action="/send"><input formaction="/send"><button>送信</button></form>
            <img src="https://example.org/image"><p onclick=run()>末尾
        """.trimIndent()
        val page = htmlDocument(source.encodeToByteArray(), "text/html")
        assertEquals(source, page.source)
        assertTrue(page.rendered.startsWith("""<!doctype html><meta http-equiv="Content-Security-Policy" content="default-src 'none';"""))
        val doc = Jsoup.parse(page.rendered)
        assertEquals(1, doc.select("meta").size)
        assertContains(doc.select("meta").attr("content"), "form-action 'none'")
        assertTrue(doc.select("script, iframe, form, input, button, [href], [src], [ping], [onload], [onclick]").isEmpty())
        assertContains(doc.text(), "本文")
        assertContains(doc.text(), "末尾")
        assertContains(doc.select("style").html(), "color:red")
    }

    @Test fun retainsEmbeddedImagesAndOpenDetailsButDropsExternalImageSources() {
        val image = "data:image/png;base64,iVBORw0KGgo="
        val source = """<hr><details open><summary>図</summary><img src="$image"><img src="https://example.org/x"></details>"""
        val doc = Jsoup.parse(htmlDocument(source.encodeToByteArray(), "").rendered)
        assertEquals(image, doc.select("hr + details[open] img[src]").single().attr("src"))
    }

    @Test fun rejectsFormattingAttributesReconstructedAcrossParagraphs() {
        val source = "<p><b title='${"x".repeat(100_000)}'>text" + "<p>more".repeat(10_000)
        assertFailsWith<IllegalArgumentException> { htmlDocument(source.encodeToByteArray(), "") }
    }

    @Test fun boundsNodesAndEscapedOutputIndependentlyOfInputLength() {
        assertFailsWith<IllegalArgumentException> { htmlDocument("<br>".repeat(25_001).encodeToByteArray(), "") }
        // 1 ノードでも & は &amp; に展開される。
        assertFailsWith<IllegalArgumentException> { htmlDocument("&".repeat(210_000).encodeToByteArray(), "") }
    }

    @OptIn(kotlinx.coroutines.ExperimentalCoroutinesApi::class)
    @Test fun parsingStopsWhenThePreviewDeadlineExpires() = runTest {
        val bytes = "<p>text".repeat(2_000).encodeToByteArray()
        val result = withTimeoutOrNull(15_000) {
            htmlDocument(bytes, "") {
                // 仮想時計を進めて、同期解析の途中でタイムアウトさせる。
                testScheduler.advanceTimeBy(1_000)
                ensureActive()
            }
            fail("Parsing continued after the deadline")
        }
        assertNull(result)
    }

    @Test fun closingTheViewerStopsSerializationBeforeTheNextWrite() {
        val job = Job()
        val output = HtmlOutput { job.ensureActive() }
        output.append("<p>")
        job.cancel()
        assertFailsWith<CancellationException> { output.append("body") }
        assertEquals("<p>", output.toString())
    }

    @Test fun enforcesByteAndDecodedTextLimits() {
        val max = "あ".repeat(500_000)
        assertEquals(max, htmlDocument(max.encodeToByteArray(), "").source)
        assertFailsWith<IllegalArgumentException> { htmlDocument((max + "a").encodeToByteArray(), "") }
        assertFailsWith<IllegalArgumentException> { htmlDocument(ByteArray(MaxHtmlBytes.toInt() + 1), "") }
    }
}
