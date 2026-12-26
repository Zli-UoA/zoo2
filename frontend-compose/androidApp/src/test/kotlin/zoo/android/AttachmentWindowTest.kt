package zoo.android

import android.app.Activity
import android.content.Intent
import io.ktor.client.HttpClient
import io.ktor.client.engine.mock.*
import kotlin.test.*
import kotlinx.coroutines.*
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.resetMain
import kotlinx.coroutines.test.setMain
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
    class RecordingActivity : Activity() {
        val launches = mutableListOf<String?>()
        override fun startActivity(intent: Intent) { launches += intent.action }
    }

    @OptIn(ExperimentalCoroutinesApi::class)
    @Test fun stagedFilesOpenOnlyOnTheInitiatingActivity() = runTest {
        val screens = SessionScreens<ActivityActions>()
        fun window() = testActivityActions(Robolectric.buildActivity(RecordingActivity::class.java).setup().get()).also {
            screens.attach(it, calls = true)
            screens.update(it, visible = true, resumed = true)
        }
        val first = window()
        val http = HttpClient(MockEngine { error("No network expected") })
        val platform = AndroidPlatform(first.activity.applicationContext, http, DeviceAuth(http),
            "https://zoo.test", "me", {}, screens)
        val files = platform.attachments(first)
        val second = window()
        Dispatchers.setMain(StandardTestDispatcher(testScheduler))
        try {
            files.shareFile(byteArrayOf(1), "a.txt", "text/plain")
            files.previewFile(byteArrayOf(2), "b.txt", "text/plain")
            screens.detach(first)
            assertFailsWith<CancellationException> { files.previewFile(byteArrayOf(3), "c.txt", "text/plain") }
            assertEquals(listOf<String?>(Intent.ACTION_CHOOSER, Intent.ACTION_VIEW), (first.activity as RecordingActivity).launches)
            assertTrue((second.activity as RecordingActivity).launches.isEmpty())
        } finally {
            Dispatchers.resetMain()
            platform.close()
            http.close()
        }
    }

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
        val started = CompletableDeferred<Unit>()
        val release = CompletableDeferred<Unit>()
        val http = HttpClient(MockEngine) {
            engine {
                dispatcher = StandardTestDispatcher(testScheduler)
                addHandler { request ->
                    when (request.url.encodedPath) {
                        "/api/attachments/file/url" -> respond("""{"download_url":"https://storage.test/report"}""")
                        "/report" -> {
                            started.complete(Unit)
                            release.await()
                            respond("contents")
                        }
                        else -> awaitCancellation()
                    }
                }
            }
        }
        val config = zoo.Config("https://zoo.test", "/api/shapes", "me", false)
        val platform = AndroidPlatform(first.activity.applicationContext, http, DeviceAuth(http),
            config.apiBaseUrl, config.userId, {}, screens)
        val transport = object : Platform by platform {
            override suspend fun headers() = emptyMap<String, String>()
            override suspend fun allowAttachmentImages(id: String) {}
        }
        val repo = Repository(config, transport, http, backgroundScope, synchronize = false)
        val session = Session(repo, backgroundScope, platform.env)
        val phone = AndroidPhoneHost(first.activity, session, http) {}
        val state = ConnectedScreenState(session, platform, phone.controller, attachments = platform.attachments(first))
        try {
            val item = TimelineItem("message", "Alice", "", "", attachments = listOf("file" to "report.txt"))
            state.attachmentAction = AndroidUiAction.ActOnEntry(item, EntryOperation.Attachment, "file")
            state.downloadAttachment()
            started.await()
            screens.update(second, visible = true, resumed = true)
            release.complete(Unit)
            testScheduler.runCurrent()
            assertEquals(listOf("first/report.txt"), saved)

            // 別の画面が残っていても、開始元の終了・登録解除後はそこへ引き継がない。
            first.activity.finish()
            assertFailsWith<CancellationException> { state.attachments.open("https://storage.test/report") }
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
