package zoo.android

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.nio.file.Files
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.asCoroutineDispatcher
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okio.Buffer

class DocumentPreviewTest {
    @Test fun pdfAttachmentsAreRecognizedByName() {
        assertTrue(isPdfAttachment("Report.PDF"))
        assertTrue(isPdfAttachment("notes.v2.pdf"))
        assertFalse(isPdfAttachment("pdf"))
        assertFalse(isPdfAttachment("slides.pptx"))
    }

    @Test fun onlyPdfContentIsOpened() {
        assertTrue(isPdfHeader("%PDF-1.7\n".toByteArray()))
        assertFalse(isPdfHeader("<html>".toByteArray()))
        assertFalse(isPdfHeader("%PD".toByteArray()))
    }

    @Test fun pagesStayWithinThePixelLimit() {
        // A4 縦を幅 1080px で描くときは、表示幅のまま。
        assertEquals(1080 to 1528, PdfPages.pageSize(595, 842, 1080))
        // 幅の上限。
        assertEquals(PdfPages.MAX_PAGE_WIDTH, PdfPages.pageSize(842, 595, 4000).first) // 横向きのページ
        // 幅の 4 倍の縦長ページは、幅を縮めて 1 枚 16 MiB までに収める。
        for ((w, h) in listOf(1000 to 4000, 100 to 100_000, 4000 to 100)) {
            val (width, height) = PdfPages.pageSize(w, h, 2400)
            assertTrue("$w x $h -> $width x $height", width.toLong() * height <= PdfPages.MAX_PAGE_PIXELS)
            // 各辺もテクスチャの上限に収める（100 x 100,000 のページが 64 x 64,000 にならない）。
            assertTrue("$w x $h -> $width x $height", width <= PdfPages.MAX_PAGE_SIDE && height <= PdfPages.MAX_PAGE_SIDE)
            assertTrue(width >= 1 && height >= 1)
        }
        // 縦横比は保つ。
        val (narrow, tall) = PdfPages.pageSize(100, 100_000, 2400)
        assertEquals(4 to 4000, narrow to tall)
        // キャッシュ 6 枚が上限いっぱいでも、合計はバイト数の上限で抑える。
        assertTrue(PdfPages.MAX_CACHED_BYTES < PdfPages.MAX_CACHED_PAGES * PdfPages.MAX_PAGE_PIXELS * 4)
    }

    @Test fun downloadsGetAFreeName() {
        val taken = setOf("report.pdf", "report (1).pdf", "README")
        assertEquals("notes.pdf", uniqueFileName("notes.pdf") { it in taken })
        assertEquals("report (2).pdf", uniqueFileName("report.pdf") { it in taken })
        assertEquals("README (1)", uniqueFileName("README") { it in taken })
        assertEquals(".env (1)", uniqueFileName(".env") { it == ".env" })
    }

    /** 名前の確認（DownloadManager とファイル）と登録は、呼び出し元（メインスレッド）ではなく IO で行う。 */
    @Test fun downloadNamesAreReservedOffTheCallingThread() {
        val io = java.util.concurrent.Executors.newSingleThreadExecutor { Thread(it, "download-io") }
        try {
            val threads = mutableListOf<String>()
            fun record() { synchronized(threads) { threads += Thread.currentThread().name } }
            val registered = mutableListOf<String>()
            val name = runBlocking {
                reserveDownloadName("report.pdf", io.asCoroutineDispatcher(),
                    inFlight = { record(); setOf("report.pdf") },
                    exists = { record(); it == "report (1).pdf" },
                ) { record(); registered += it }
            }
            assertEquals("report (2).pdf", name)
            assertEquals(listOf("report (2).pdf"), registered)
            assertTrue(threads.isNotEmpty())
            assertTrue(threads.toString(), threads.all { it.startsWith("download-io") })
        } finally {
            io.shutdown()
        }
    }

    /** 続けて押した同じ名前の保存は、先の登録（取得中の名前）を見てから名前を選ぶ（同じ保存先を指定しない）。 */
    @Test fun concurrentDownloadsOfTheSameNameGetDifferentNames() = runBlocking {
        val registered = java.util.Collections.synchronizedSet(mutableSetOf<String>())
        val lock = kotlinx.coroutines.sync.Mutex()
        val names = (1..4).map {
            async(kotlinx.coroutines.Dispatchers.IO) {
                reserveDownloadName("report.pdf", kotlinx.coroutines.Dispatchers.IO,
                    inFlight = { synchronized(registered) { registered.toSet() } },
                    exists = { false }, lock = lock,
                ) { name ->
                    // DownloadManager への登録に時間がかかっても、次の保存はこの登録を待ってから一覧を読む。
                    Thread.sleep(50)
                    registered += name
                }
            }
        }.awaitAll()
        assertEquals(setOf("report.pdf", "report (1).pdf", "report (2).pdf", "report (3).pdf"), names.toSet())
    }

    @Test fun accountSettingsOpenOnTheIssuerOrigin() {
        assertEquals("https://zoo.example/settings/profile", accountProfileUrl("https://zoo.example/api/auth"))
        assertEquals("http://localhost:8080/settings/profile", accountProfileUrl("http://localhost:8080/api/auth/"))
        assertNull(accountProfileUrl("zoo.example/api/auth"))
        assertNull(accountProfileUrl("javascript:alert(1)"))
    }

    @Test fun pdfDownloadsStreamToAFileWithinTheLimit() = runBlocking {
        val directory = Files.createTempDirectory("zoo-share").toFile()
        MockWebServer().use { server ->
            server.enqueue(MockResponse().setBody("%PDF-1.7 small"))
            server.enqueue(MockResponse().setBody(Buffer().write(ByteArray(64))).removeHeader("Content-Length")
                .setChunkedBody(Buffer().write(ByteArray(64)), 8))
            server.enqueue(MockResponse().setBody("<html>error</html>"))
            // （テスト用のサーバーは HTTP なので、接続先の検証を外して本体の扱いだけを確かめる。）
            val file = downloadPreviewFile(server.url("/a.pdf").toString(), directory, ".pdf", 32, ::isPdfHeader, publicOnly = false)
            assertEquals("%PDF-1.7 small", file.readText())
            // 長さを先に送らない応答も、受信中に上限を超えたら止め、途中のファイルを残さない。
            assertTrue(runCatching { downloadPreviewFile(server.url("/b.pdf").toString(), directory, ".pdf", 32, ::isPdfHeader, publicOnly = false) }.isFailure)
            // 200 で返った HTML のエラーページは、PDF として受け付けない（共有にも渡さない）。
            assertTrue(runCatching { downloadPreviewFile(server.url("/c.pdf").toString(), directory, ".pdf", 32, ::isPdfHeader, publicOnly = false) }.isFailure)
            assertEquals(listOf(file), directory.listFiles().orEmpty().toList())
        }
        directory.deleteRecursively()
        Unit
    }

    /** プレビューと共有の取り直しは同じ経路（[downloadPdf]）で、HTTP・内部のアドレスには接続しない。 */
    @Test fun pdfDownloadsRefusePrivateDestinations() = runBlocking {
        val directory = Files.createTempDirectory("zoo-share").toFile()
        MockWebServer().use { server ->
            server.enqueue(MockResponse().setBody("%PDF-1.7"))
            assertTrue(runCatching { downloadPdf(server.url("/a.pdf").toString(), directory) }.isFailure)
            assertTrue(runCatching { downloadPdf("https://127.0.0.1/a.pdf", directory) }.isFailure)
            assertTrue(runCatching { downloadPdf("https://[::1]/a.pdf", directory) }.isFailure)
            assertEquals(0, server.requestCount)
            assertTrue(directory.listFiles().orEmpty().isEmpty())
        }
        directory.deleteRecursively()
        Unit
    }

    /**
     * 公開の HTTPS でない接続先（HTTP・IP アドレス・内部のアドレスに解決される名前）は、プレビューでは取らずに
     * [NonPublicPreviewDestination] で断る（呼び出し元は、対応するアプリで開く経路に切り替える）。
     */
    @Test fun nonPublicDestinationsAreReportedSoThePdfCanOpenElsewhere() = runBlocking {
        val directory = Files.createTempDirectory("zoo-private").toFile()
        for (url in listOf("http://storage.example/a.pdf", "https://10.0.0.5/a.pdf", "https://localhost/a.pdf")) {
            val failure = runCatching { downloadPdf(url, directory) }.exceptionOrNull()
            assertTrue(url, failure?.isNonPublicPreviewDestination() == true)
        }
        // 公開のアドレスでも、PDF でない応答などは別の失敗（ビューアーの「再試行」）のまま。
        assertFalse(java.io.IOException("broken").isNonPublicPreviewDestination())
        directory.deleteRecursively()
        Unit
    }

    /** 開き終えたあとに取り消されても、開いた PdfPages（ここでは代わりのもの）を閉じる。 */
    @Test fun openedDocumentsAreClosedWhenTheViewerIsCancelled() = runBlocking {
        val closed = java.util.concurrent.atomic.AtomicBoolean(false)
        val opened = kotlinx.coroutines.CompletableDeferred<Unit>()
        val release = java.util.concurrent.CountDownLatch(1)
        val job = launch(kotlinx.coroutines.Dispatchers.Default) {
            openClosingOnCancel(kotlinx.coroutines.Dispatchers.IO) {
                opened.complete(Unit)
                release.await()
                AutoCloseable { closed.set(true) }
            }
            error("cancelled viewer must not receive the document")
        }
        opened.await()
        job.cancel()
        release.countDown()
        job.join()
        assertTrue(closed.get())
    }

    /** ページの描画の取り消しは失敗（null。「再試行」を出す）にせず、そのまま伝える。 */
    @Test fun renderCancellationIsNotTurnedIntoAFailure() = runBlocking {
        assertNull(nullOnFailure<Int> { error("broken page") })
        assertEquals(1, nullOnFailure { 1 })
        val cancelled = runCatching { nullOnFailure<Int> { throw kotlinx.coroutines.CancellationException("zoomed") } }.exceptionOrNull()
        assertTrue(cancelled is kotlinx.coroutines.CancellationException)
    }

    /** 画面を閉じても、保存・共有が写し終えるまでは取得したファイルを残す。全員が使い終えたら消す。 */
    @Test fun thePreviewFileOutlivesTheScreenUntilCopiesFinish() {
        val file = Files.createTempFile("zoo-preview-", ".pdf").toFile()
        val shared = SharedPreviewFile(file)
        assertTrue(shared.retain()) // 保存を始めた
        assertTrue(shared.retain()) // 共有を始めた
        shared.release() // 画面を閉じた
        assertTrue(file.exists())
        shared.release() // 保存が終わった
        assertTrue(file.exists())
        shared.release() // 共有が終わった
        assertFalse(file.exists())
        // 消したあとは持ち主に加われない（取り直す）。余分に外しても何もしない。
        assertFalse(shared.retain())
        shared.release()
    }
}
