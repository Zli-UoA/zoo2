package zoo.android

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.asCoroutineDispatcher
import kotlinx.coroutines.runBlocking

class DownloadNameTest {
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
}
