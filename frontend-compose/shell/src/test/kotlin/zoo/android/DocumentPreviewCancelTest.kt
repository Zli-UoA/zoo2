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
import org.robolectric.shadows.ShadowToast
import zoo.*
import zoo.android.phone.AndroidPhoneHost
import zoo.android.ui.AndroidScreen
import zoo.android.ui.AndroidUiAction
import zoo.android.ui.EntryOperation
import zoo.android.ui.TimelineItem
import zoo.android.ui.TimelineMedia
import zoo.android.ui.TimelineMediaKind
import zoo.android.ui.TimelineMediaSelection

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class DocumentPreviewCancelTest {
    private val clip = TimelineMedia("video", "clip.mp4", TimelineMediaKind.Video, attachmentId = "video")
    private val video = TimelineMediaSelection(listOf(clip), 0)

    private fun withScreen(
        encryptedHtml: ByteArray? = null, stallFirst: Boolean = false,
        setup: (AndroidPlatform) -> Unit = {}, block: suspend (ConnectedScreenState, Session) -> Unit,
    ) = runTest {
        var stall = stallFirst
        val http = HttpClient(MockEngine) {
            engine {
                dispatcher = StandardTestDispatcher(testScheduler)
                addHandler {
                    if (stall && it.url.encodedPath.endsWith("/html/url")) {
                        stall = false
                        kotlinx.coroutines.awaitCancellation()
                    }
                    if (it.url.encodedPath.endsWith("/html/url")) respond("""{"data":{"download_url":"https://files.test/page"}}""")
                    else if (it.url.host == "files.test") respond(requireNotNull(encryptedHtml))
                    else if (it.url.encodedPath.endsWith("/video/url")) respond("{}", HttpStatusCode.Forbidden)
                    else respond("[]", headers = headersOf(HttpHeaders.ContentType, "application/json"))
                }
            }
        }
        val activity = Robolectric.buildActivity(Activity::class.java).setup().get()
        val config = zoo.Config("https://zoo.test", "/api/shapes", "me", false)
        val platform = testAndroidPlatform(activity, http, config)
        val transport = object : Platform by platform {
            override suspend fun headers() = emptyMap<String, String>()
        }
        val session = Session(Repository(config, transport, http, backgroundScope, synchronize = false), backgroundScope, platform.env)
        if (encryptedHtml != null) {
            val encryption = zoo.crypto.AndroidMessageEncryption(kotlinx.coroutines.flow.MutableStateFlow(null), session.api, backgroundScope)
            platform.messageEncryption = object : MessageEncryption by encryption {
                override val attachmentCipher = object : AttachmentCipher {
                    override fun encrypt(plaintext: ByteArray): EncryptedBytes = error("unused")
                    override fun decrypt(file: Row, ciphertext: ByteArray) = ciphertext.reversedArray()
                }
            }
        }
        val phone = AndroidPhoneHost(activity, session, http) {}
        val state = ConnectedScreenState(session, platform, phone.controller)
        try {
            setup(platform)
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

    @Test fun encryptedHtmlRetriesAfterTimeoutAndKeepsItsOriginalCharset() {
        val type = "text/html; charset=Shift_JIS"
        val source = "<p>確認</p>"
        val bytes = source.toByteArray(charset("Shift_JIS"))
        withScreen(bytes.reversedArray(), stallFirst = true) { state, session ->
            val info = encryptedAttachmentInfo("html", "notes", type, bytes.size, obj())
            val item = TimelineItem("m", "a", "", "", encryptedFiles = mapOf("html" to info.toString()))
            state.dispatch(AndroidUiAction.ActOnEntry(item, EntryOperation.AttachmentPreview, "html"),
                AndroidScreen.Settings(emptyList()), null, emptyList(), null, null) {}
            val pending = assertIs<DocumentSource.Decrypting>(state.documentPreview)
            pending.job!!.join()
            assertSame(pending, state.documentPreview)
            assertNotEquals(session.t("attachments.previewLimit"), session.toast)
            assertNotNull(pending.retry).invoke()
            val retried = assertIs<DocumentSource.Decrypting>(state.documentPreview)
            retried.job!!.join()
            val opened = assertIs<DocumentSource.Decrypted>(state.documentPreview)
            assertEquals(source, htmlDocument(opened.bytes, assertNotNull(opened.htmlType)).source)
        }
    }

    @Test fun decryptionFinishesOffTheScreenThreadAndCannotReopenARevokedVisit() {
        val bytes = "test".encodeToByteArray()
        lateinit var platform: AndroidPlatform
        val screenThread = Thread.currentThread()
        val decryptedOn = kotlinx.coroutines.CompletableDeferred<Thread>()
        withScreen(bytes.reversedArray(), setup = { android ->
            platform = android
            val encryption = checkNotNull(android.messageEncryption)
            android.messageEncryption = object : MessageEncryption by encryption {
                override val attachmentCipher = object : AttachmentCipher by encryption.attachmentCipher {
                    override fun decrypt(file: Row, ciphertext: ByteArray): ByteArray {
                        decryptedOn.complete(Thread.currentThread())
                        return ciphertext.reversedArray()
                    }
                }
            }
        }) { state, session ->
            val info = encryptedAttachmentInfo("html", "notes", "text/html", bytes.size, obj())
            val cache = DecryptedAttachmentCache()
            openEncryptedFile(session, platform, state, cache, info.toString(), preview = true)
            val pending = assertIs<DocumentSource.Decrypting>(state.documentPreview)
            state.navigation.navigate("/channels/other")
            pending.job!!.join()
            assertNotSame(screenThread, decryptedOn.await())
            assertNull(state.documentPreview)
            openEncryptedFile(session, platform, state, cache, info.toString(), preview = true)
            assertIs<DocumentSource.Decrypting>(state.documentPreview).job!!.join()
            assertContentEquals(bytes, assertIs<DocumentSource.Decrypted>(state.documentPreview).bytes)
        }
    }

    @Test fun initialVideoDenialExplainsWhyTheViewerClosed() = withScreen { state, session ->
        state.mediaPreview = video
        assertEquals(403, assertFailsWith<ApiException> { session.attachmentLinks.getAfterResume("video") }.status)
        state.dismissDeniedVideo(video)
        assertNull(state.mediaPreview)
        assertEquals(session.t("android.media.video") + " — " + session.t("android.media.previewFailed"),
            ShadowToast.getTextOfLatestToast())
    }

    @Test fun closingADecryptingPreviewCancelsItsFetch() = withScreen { state, _ ->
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
        state.mediaPreview = video
        val before = state.navigation.notificationNavigation
        state.navigation.openNotification("/channels/other?message=m")
        assertNotEquals(before, state.navigation.notificationNavigation)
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
    }
}
