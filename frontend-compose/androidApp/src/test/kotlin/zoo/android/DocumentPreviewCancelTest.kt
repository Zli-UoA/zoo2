package zoo.android

import android.app.Activity
import io.ktor.client.HttpClient
import io.ktor.client.engine.mock.*
import io.ktor.http.*
import kotlin.test.*
import kotlinx.coroutines.Job
import kotlinx.coroutines.test.*
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import zoo.*
import zoo.android.phone.AndroidPhoneHost
import zoo.android.ui.TimelineMedia
import zoo.android.ui.TimelineMediaKind
import zoo.android.ui.TimelineMediaSelection

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class DocumentPreviewCancelTest {
    /** 復号中の PDF を閉じる・別の添付に置き換えると、その取得を取り消す（移動先の画面に後から開かない）。 */
    @Test fun closingADecryptingPreviewCancelsItsFetch() = runTest {
        val http = HttpClient(MockEngine { respond("[]", headers = headersOf(HttpHeaders.ContentType, "application/json")) })
        val activity = Robolectric.buildActivity(Activity::class.java).setup().get()
        val config = zoo.Config("https://zoo.test", "/api/shapes", "me", false)
        val platform = AndroidPlatform(activity, http, DeviceAuth(http), config.apiBaseUrl, "me",
            {}, { emptyList() }, RecentPhotos(activity), {}, { true }, { _, _, _ -> })
        val transport = object : Platform by platform {
            override suspend fun headers() = emptyMap<String, String>()
        }
        val session = Session(Repository(config, transport, http, backgroundScope, synchronize = false), backgroundScope, platform.env)
        val phone = AndroidPhoneHost(activity, session, http) {}
        val state = ConnectedScreenState(session, platform, phone.controller)
        try {
            val first = DocumentSource.Decrypting("a.pdf").apply { job = Job() }
            state.documentPreview = first
            val second = DocumentSource.Decrypting("b.pdf").apply { job = Job() }
            state.documentPreview = second
            assertTrue(first.job!!.isCancelled)
            assertFalse(second.job!!.isCancelled)
            state.documentPreview = null
            assertTrue(second.job!!.isCancelled)

            // 通知から別の画面へ移ったときも閉じ、復号中なら取得を取り消す。
            val third = DocumentSource.Decrypting("c.pdf").apply { job = Job() }
            state.documentPreview = third
            val clip = TimelineMedia("video", "clip.mp4", TimelineMediaKind.Video, attachmentId = "video")
            val video = TimelineMediaSelection(listOf(clip), 0)
            state.mediaPreview = video
            val before = platform.navigations
            platform.navigate("/channels/other?message=m")
            assertNotEquals(before, platform.navigations)
            state.openedFromNotification()
            assertNull(state.mediaPreview)
            assertNull(state.documentPreview)
            assertTrue(third.job!!.isCancelled)

            // 共有先の下書きを開いたときも閉じる（前面に戻ったときに、開いていた PDF が下書きを覆わない）。
            val fourth = DocumentSource.Decrypting("d.pdf").apply { job = Job() }
            state.documentPreview = fourth
            state.mediaPreview = video
            assertNull(state.receiveShare(IncomingShare("共有した本文", emptyList()), null, confirmed = null))
            assertNull(state.documentPreview)
            assertNull(state.mediaPreview)
            assertTrue(fourth.job!!.isCancelled)
            assertEquals("new-post", state.overlay)
        } finally {
            state.close()
            phone.close()
            http.close()
        }
    }
}
