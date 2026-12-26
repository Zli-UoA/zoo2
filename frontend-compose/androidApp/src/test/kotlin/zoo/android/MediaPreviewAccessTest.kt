package zoo.android

import android.app.Activity
import io.ktor.client.HttpClient
import io.ktor.client.engine.mock.*
import io.ktor.http.HttpStatusCode
import java.io.File
import kotlin.test.*
import kotlinx.coroutines.*
import kotlinx.coroutines.test.*
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.shadows.ShadowToast
import zoo.*
import zoo.android.ui.ImageExport
import zoo.android.ui.TimelineMedia
import zoo.android.ui.TimelineMediaKind

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class MediaPreviewAccessTest {
    private suspend fun TestScope.withSession(http: HttpClient, block: suspend (Session, AndroidPlatform.Attachments) -> Unit) {
        val activity = Robolectric.buildActivity(Activity::class.java).setup().get()
        val config = zoo.Config("https://zoo.test", "/api/shapes", "me", false)
        val platform = testAndroidPlatform(activity, http, config)
        val transport = object : Platform by platform {
            override suspend fun headers() = emptyMap<String, String>()
        }
        val session = Session(Repository(config, transport, http, backgroundScope, synchronize = false), backgroundScope, platform.env)
        try {
            block(session, platform.attachments())
        } finally {
            platform.close()
            http.close()
        }
    }

    @Test fun exportFailureShowsAnAndroidToastForSaveAndShare() = runTest {
        val http = HttpClient(MockEngine { respond("{}", HttpStatusCode.Forbidden) })
        withSession(http) { session, attachments ->
            val item = TimelineMedia("photo", "photo.png", TimelineMediaKind.Image, attachmentId = "photo")
            for (action in ImageExport.entries) {
                val before = ShadowToast.shownToastCount()
                exportTimelineImage(session, attachments, item, action) { true }
                assertEquals(before + 1, ShadowToast.shownToastCount())
                assertEquals(session.t("attachments.downloadError"), ShadowToast.getTextOfLatestToast())
            }
        }
    }

    @Test fun repeatedTapsStartOnlyOneExportPerImageAndActionUntilCompletion() = runTest {
        val http = HttpClient(MockEngine { error("unavailable images should not be downloaded") })
        withSession(http) { session, attachments ->
            val image = TimelineMedia("one", "photo.png", TimelineMediaKind.Image)
            val before = ShadowToast.shownToastCount()
            repeat(2) {
                requestTimelineImageExport(session, attachments, image, ImageExport.Save) { false }
                requestTimelineImageExport(session, attachments, image, ImageExport.Share) { false }
                requestTimelineImageExport(session, attachments, image.copy(key = "two"), ImageExport.Save) { false }
            }
            testScheduler.runCurrent()
            assertEquals(before + 3, ShadowToast.shownToastCount())
            requestTimelineImageExport(session, attachments, image, ImageExport.Save) { false }
            testScheduler.runCurrent()
            assertEquals(before + 4, ShadowToast.shownToastCount())
        }
    }

    @Test fun lateApprovalFromPreviousVisitCannotResumeRevokedVideo() = runTest {
        val started = CompletableDeferred<Unit>()
        val release = CompletableDeferred<Unit>()
        var requests = 0
        val http = HttpClient(MockEngine {
            if (++requests == 1) {
                started.complete(Unit)
                release.await()
                respond("""{"download_url":"https://storage.test/video"}""")
            } else respond("{}", HttpStatusCode.Forbidden)
        })
        withSession(http) { session, _ ->
            val playback = PreviewPlayback()
            val file = File.createTempFile("preview", ".video")
            playback.open({ "initial" }) { file }
            suspend fun resume() = playback.open({ session.attachmentLinks.getAfterResume("clip") }) {
                error("unexpected download")
            }
            val previous = launch { resume() }
            started.await()
            previous.cancelAndJoin()
            val current = async(start = CoroutineStart.UNDISPATCHED) {
                assertFailsWith<ApiException> { resume() }
            }
            release.complete(Unit)
            assertEquals(403, current.await().status)
            assertEquals(2, requests)
            assertFalse(file.exists())
        }
    }
}
