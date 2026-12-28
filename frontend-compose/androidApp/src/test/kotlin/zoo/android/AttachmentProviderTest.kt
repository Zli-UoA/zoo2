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
import zoo.android.ui.*

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class AttachmentProviderTest {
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
            "https://zoo.test", "me", {}, screens, unexpectedKeywordRpc)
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
}
