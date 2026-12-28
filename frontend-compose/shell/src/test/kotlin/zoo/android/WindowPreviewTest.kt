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
class WindowPreviewTest {
    private val clip = TimelineMedia("video", "clip.mp4", TimelineMediaKind.Video, attachmentId = "video")
    private val video = TimelineMediaSelection(listOf(clip), 0)

    private fun withScreen(block: suspend (ConnectedScreenState, Session) -> Unit) = runTest {
        val http = HttpClient(MockEngine { error("Unexpected network request") })
        val activity = Robolectric.buildActivity(Activity::class.java).setup().get()
        val config = zoo.Config("https://zoo.test", "/api/shapes", "me", false)
        val platform = testAndroidPlatform(activity, http, config)
        val transport = object : Platform by platform {
            override suspend fun headers() = emptyMap<String, String>()
        }
        val session = Session(Repository(config, transport, http, backgroundScope, synchronize = false), backgroundScope, platform.env)
        val phone = AndroidPhoneHost(activity, session, http) {}
        val state = ConnectedScreenState(session, platform, phone.controller)
        try {
            block(state, session)
        } finally {
            state.close()
            phone.close()
            http.close()
        }
    }

    @Test fun notificationDismissesTheTabEditor() = withScreen { state, _ ->
        state.navigation.navigate("/settings")
        state.overlay = "navigation-tabs"
        state.navigation.openNotification("/channels/other?message=m")
        state.openedFromNotification()
        assertNull(state.overlay)
        assertEquals("/settings", state.navigation.back()?.path)
    }

    @Test fun notificationAndShareClosePreviewsFromThePreviousScreen() = withScreen { state, _ ->
        // 通知から別の画面へ移ったときも閉じ、復号中なら取得を取り消す。
        val third = DocumentSource.Decrypting("c.pdf").apply { job = Job() }
        state.previews.documentPreview = third
        state.previews.mediaPreview = video
        val before = state.navigation.notificationNavigation
        state.navigation.openNotification("/channels/other?message=m")
        assertNotEquals(before, state.navigation.notificationNavigation)
        state.openedFromNotification()
        assertNull(state.previews.mediaPreview)
        assertNull(state.previews.documentPreview)
        assertTrue(third.job!!.isCancelled)

        // 共有先の下書きを開いたときも閉じる（前面に戻ったときに、開いていた PDF が下書きを覆わない）。
        val fourth = DocumentSource.Decrypting("d.pdf").apply { job = Job() }
        state.previews.documentPreview = fourth
        state.previews.mediaPreview = video
        assertNull(state.receiveShare(IncomingShare("共有した本文", emptyList()), null, confirmed = null))
        assertNull(state.previews.documentPreview)
        assertNull(state.previews.mediaPreview)
        assertTrue(fourth.job!!.isCancelled)
        assertEquals("new-post", state.overlay)
    }
}
