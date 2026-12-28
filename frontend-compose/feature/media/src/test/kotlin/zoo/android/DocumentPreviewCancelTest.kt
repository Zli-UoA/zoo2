package zoo.android

import android.app.Activity
import io.ktor.client.HttpClient
import io.ktor.client.engine.mock.*
import io.ktor.http.*
import kotlin.test.*
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeout
import kotlinx.coroutines.test.*
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.shadows.ShadowToast
import zoo.*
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
        setup: (AndroidPlatform) -> Unit = {}, authorized: () -> Boolean = { true },
        urlStatus: () -> HttpStatusCode = { HttpStatusCode.OK },
        downloading: suspend () -> Unit = {}, save: (suspend (ByteArray) -> Unit)? = null, block: suspend (MediaWindow, Session) -> Unit,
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
                    if (it.url.encodedPath.endsWith("/html/url")) {
                        if (urlStatus() != HttpStatusCode.OK) respond("{}", urlStatus())
                        else if (authorized()) respond("""{"data":{"download_url":"https://files.test/page"}}""")
                        else respond("{}", HttpStatusCode.Forbidden)
                    } else if (it.url.host == "files.test") {
                        downloading()
                        respond(requireNotNull(encryptedHtml))
                    }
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
        val attachments = platform.attachments()
        val actions = if (save == null) attachments else object : AttachmentActions by attachments {
            override suspend fun saveFile(bytes: ByteArray, name: String, type: String) = save(bytes)
        }
        val state = MediaWindow(session, platform, NavigationHistory(), actions, object : SearchPreviewAccess {
            override fun canKeepMediaPreview(selection: TimelineMediaSelection) = error("Not a search result")
            override fun unavailable(selection: TimelineMediaSelection, message: LinkedMessageState) = error("Not a search result")
        })
        try {
            setup(platform)
            block(state, session)
        } finally {
            state.close()
            http.close()
        }
    }

    @Test fun anEncryptedSaveSurvivesReconnectionAndReturnToTheApp() {
        val bytes = "test".encodeToByteArray()
        val started = CompletableDeferred<Unit>()
        val release = CompletableDeferred<Unit>()
        val saved = CompletableDeferred<ByteArray>()
        withScreen(bytes.reversedArray(), downloading = {
            started.complete(Unit)
            release.await()
        }, save = { saved.complete(it) }) { state, session ->
            val info = encryptedAttachmentInfo("html", "notes.txt", "text/plain", bytes.size, obj())
            val item = TimelineItem("m", "a", "", "", encryptedFiles = mapOf("html" to info.toString()))
            state.openAttachment(AndroidUiAction.ActOnEntry(item, EntryOperation.Attachment, "html"), preview = false)
            started.await()
            session.update(session.env.copy(visible = false), reconnect = true)
            release.complete(Unit)
            session.update(session.env.copy(visible = true), reconnect = true)
            assertContentEquals(bytes, withContext(Dispatchers.Default) { withTimeout(5_000) { saved.await() } })
        }
    }

    @Test fun encryptedPreviewDistinguishesDownloadFailureFromInvalidContents() {
        var status = HttpStatusCode.ServiceUnavailable
        withScreen(byteArrayOf(1), urlStatus = { status }) { state, session ->
            val info = encryptedAttachmentInfo("html", "notes", "text/html", 2, obj())
            val item = TimelineItem("m", "a", "", "", encryptedFiles = mapOf("html" to info.toString()))
            val action = AndroidUiAction.ActOnEntry(item, EntryOperation.AttachmentPreview, "html")
            suspend fun failureNotice(): String? {
                state.openAttachment(action, preview = true)
                assertIs<DocumentSource.Decrypting>(state.documentPreview).job!!.join()
                assertNull(state.documentPreview)
                return session.toast
            }
            assertEquals(session.t("attachments.downloadError"), failureNotice())
            session.toast = null
            status = HttpStatusCode.OK
            assertEquals(session.t("e2ee.attachments.decryptFailed"), failureNotice())
        }
    }

    @Test fun encryptedHtmlRetriesAfterTimeoutAndKeepsItsOriginalCharset() {
        val type = "text/html; charset=Shift_JIS"
        val source = "<p>確認</p>"
        val bytes = source.toByteArray(charset("Shift_JIS"))
        withScreen(bytes.reversedArray(), stallFirst = true) { state, session ->
            val info = encryptedAttachmentInfo("html", "notes", type, bytes.size, obj())
            val item = TimelineItem("m", "a", "", "", encryptedFiles = mapOf("html" to info.toString()))
            state.openAttachment(AndroidUiAction.ActOnEntry(item, EntryOperation.AttachmentPreview, "html"), preview = true)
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

    @Test fun anotherViewerCanRevokeAnEncryptedFileWhileItsBytesAreInFlight() {
        val bytes = "test".encodeToByteArray()
        val started = kotlinx.coroutines.CompletableDeferred<Unit>()
        val resume = kotlinx.coroutines.CompletableDeferred<Unit>()
        var allowed = true
        var downloads = 0
        withScreen(bytes.reversedArray(), authorized = { allowed }, downloading = {
            downloads++
            started.complete(Unit)
            resume.await()
        }) { state, session ->
            val info = encryptedAttachmentInfo("html", "notes", "text/html", bytes.size, obj())
            val item = TimelineItem("m", "a", "", "", encryptedFiles = mapOf("html" to info.toString()))
            val open = AndroidUiAction.ActOnEntry(item, EntryOperation.AttachmentPreview, "html")
            state.openAttachment(open, preview = true)
            val first = assertIs<DocumentSource.Decrypting>(state.documentPreview).job!!
            started.await()
            allowed = false
            assertFailsWith<ApiException> { session.attachmentLinks.get("html", force = true) }
            allowed = true
            session.attachmentLinks.get("html", force = true)
            resume.complete(Unit)
            first.join()
            assertNull(state.documentPreview)
            state.openAttachment(open, preview = true)
            assertIs<DocumentSource.Decrypting>(state.documentPreview).job!!.join()
            assertContentEquals(bytes, assertIs<DocumentSource.Decrypted>(state.documentPreview).bytes)
            assertEquals(2, downloads)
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

    }
}
