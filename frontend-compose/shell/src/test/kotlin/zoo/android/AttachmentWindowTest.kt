package zoo.android

import android.app.Activity
import io.ktor.client.HttpClient
import io.ktor.client.engine.mock.*
import kotlin.test.*
import kotlinx.coroutines.*
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.runTest
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import zoo.*
import zoo.android.phone.AndroidPhoneHost
import zoo.android.ui.*

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class AttachmentWindowTest {
    @Test fun delayedDownloadOpensThePickerOnlyOnItsOriginalWindow() = runTest {
        val screens = SessionScreens<ActivityActions>()
        val saved = mutableListOf<String>()
        fun window(label: String): ActivityActions {
            val activity = Robolectric.buildActivity(Activity::class.java).setup().get()
            return ActivityActions(activity, { emptyList() }, {}, { true }, { _, name, _ ->
                saved += "$label/$name"
            }, {}, {}).also { screens.attach(it, calls = true) }
        }
        val first = window("first")
        val second = window("second")
        screens.update(first, visible = true, resumed = true)
        var started = CompletableDeferred<Unit>()
        var release = CompletableDeferred<Unit>()
        var interrupted: CompletableDeferred<Unit>? = null
        var authorized = true
        val http = HttpClient(MockEngine) {
            engine {
                dispatcher = StandardTestDispatcher(testScheduler)
                addHandler { request ->
                    when (request.url.encodedPath) {
                        "/api/attachments/file/url" -> if (authorized) respond("""{"download_url":"https://storage.test/report"}""")
                            else respond("{}", io.ktor.http.HttpStatusCode.Forbidden)
                        "/report" -> {
                            started.complete(Unit)
                            val requestRelease = release
                            val cancellation = interrupted
                            try {
                                requestRelease.await()
                            } catch (cancelled: CancellationException) {
                                cancellation?.complete(Unit)
                                throw cancelled
                            }
                            respond("contents")
                        }
                        else -> awaitCancellation()
                    }
                }
            }
        }
        val config = zoo.Config("https://zoo.test", "/api/shapes", "me", false)
        val platform = AndroidPlatform(first.activity.applicationContext, http, DeviceAuth(http),
            config.apiBaseUrl, config.userId, {}, screens, unexpectedKeywordRpc)
        val transport = object : Platform by platform {
            override suspend fun headers() = emptyMap<String, String>()
            override suspend fun allowAttachmentImages(id: String) {}
            override suspend fun removeAttachmentImages(id: String) {}
        }
        val repo = Repository(config, transport, http, backgroundScope, synchronize = false)
        val session = Session(repo, backgroundScope, platform.env)
        val phone = AndroidPhoneHost(first.activity, session, http) {}
        val state = ConnectedScreenState(session, platform, phone.controller, attachments = platform.attachments(first))
        try {
            val item = TimelineItem("message", "Alice", "", "", attachments = listOf("file" to "report.txt"))
            state.previews.attachmentAction = AndroidUiAction.ActOnEntry(item, EntryOperation.Attachment, "file")
            state.previews.downloadAttachment()
            started.await()
            screens.update(second, visible = true, resumed = true)
            state.previews.attachmentAction = AndroidUiAction.ActOnEntry(item, EntryOperation.Attachment, "file")
            state.previews.downloadAttachment()
            testScheduler.runCurrent()
            release.complete(Unit)
            testScheduler.runCurrent()
            assertEquals(listOf("first/report.txt"), saved)

            suspend fun delayedDownload(expectedSaves: Int = 1, waiting: suspend () -> Unit) {
                started = CompletableDeferred()
                release = CompletableDeferred()
                state.previews.attachmentAction = AndroidUiAction.ActOnEntry(item, EntryOperation.Attachment, "file")
                state.previews.downloadAttachment()
                started.await()
                waiting()
                release.complete(Unit)
                testScheduler.runCurrent()
                if (expectedSaves > 1) {
                    assertEquals(listOf("first/report.txt"), saved)
                    session.update(session.env.copy(visible = true), reconnect = true)
                    testScheduler.runCurrent()
                }
                assertEquals(List(expectedSaves) { "first/report.txt" }, saved)
                if (expectedSaves > 1) saved.removeAt(saved.lastIndex)
            }
            // 同じ URL でも、取り消された閲覧権限で取得を始めた本文は渡さない。
            delayedDownload {
                authorized = false
                assertFailsWith<ApiException> { session.attachmentLinks.get("file", force = true) }
                authorized = true
                session.attachmentLinks.get("file", force = true)
            }
            delayedDownload { state.navigation.navigate("/notifications") }

            fun saveAgain() {
                state.previews.attachmentAction = AndroidUiAction.ActOnEntry(item, EntryOperation.Attachment, "file")
                state.previews.downloadAttachment()
            }
            started = CompletableDeferred()
            val staleResponse = CompletableDeferred<Unit>()
            release = staleResponse
            val cancelled = CompletableDeferred<Unit>()
            interrupted = cancelled
            saveAgain()
            started.await()
            state.navigation.navigate("/settings")
            state.navigation.back()
            started = CompletableDeferred()
            release = CompletableDeferred()
            interrupted = null
            saveAgain()
            testScheduler.runCurrent()
            assertTrue(started.isCompleted, "The new visit can start before the old response arrives")
            assertTrue(cancelled.isCompleted)
            release.complete(Unit)
            staleResponse.complete(Unit)
            testScheduler.runCurrent()
            assertEquals(listOf("first/report.txt", "first/report.txt"), saved)
            saved.removeAt(saved.lastIndex)
            delayedDownload(expectedSaves = 2) {
                session.update(session.env.copy(visible = false), reconnect = true)
            }
            delayedDownload { state.closePreviews() }
            delayedDownload { state.close() }

            // 別の画面が残っていても、開始元の終了・登録解除後はそこへ引き継がない。
            first.activity.finish()
            assertFailsWith<CancellationException> { state.previews.attachments.open("https://storage.test/report") }
            val other = platform.attachments(second)
            screens.detach(second)
            screens.attach(second, calls = true)
            assertFailsWith<CancellationException> { other.saveFile(byteArrayOf(), "late.txt", "text/plain") }
            assertEquals(listOf("first/report.txt"), saved)
        } finally {
            state.close()
            phone.close()
            platform.close()
            session.close()
        }
    }
}
