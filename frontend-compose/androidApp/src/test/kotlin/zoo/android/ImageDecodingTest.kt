package zoo.android

import android.graphics.Bitmap
import android.graphics.Color
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.SideEffect
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.snapshots.Snapshot
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.test.junit4.createEmptyComposeRule
import io.ktor.client.HttpClient
import io.ktor.client.engine.mock.MockEngine
import io.ktor.client.engine.mock.respond
import io.ktor.http.HttpStatusCode
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.async
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.launch
import kotlinx.coroutines.flow.flow
import kotlinx.coroutines.test.runTest
import zoo.*
import zoo.android.ui.LocalAttachmentImageDenied
import zoo.android.ui.LocalCachedTimelineImage
import zoo.android.ui.LocalTimelineImage
import zoo.android.ui.LocalTimelineImageOnline
import zoo.android.ui.LocalTimelineImageWithPreview
import zoo.android.ui.rememberTimelineImage
import zoo.android.ui.TimelineMedia
import zoo.android.ui.TimelineMediaKind
import java.io.ByteArrayOutputStream
import kotlin.test.*
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [26, 28], manifest = Config.NONE)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
class ImageDecodingTest {
    @get:Rule val ui = createEmptyComposeRule()

    @Test
    fun deniedTimelineImageRechecksOnReconnectAndReopening() {
        val original = Bitmap.createBitmap(2, 2, Bitmap.Config.ARGB_8888).asImageBitmap()
        val restored = Bitmap.createBitmap(3, 3, Bitmap.Config.ARGB_8888).asImageBitmap()
        val denied = mutableStateOf(true)
        val online = mutableStateOf(false)
        val showing = mutableStateOf(true)
        val download = CompletableDeferred<Unit>()
        val media = TimelineMedia("photo", "Photo", TimelineMediaKind.Image, attachmentId = "photo")
        var observed: androidx.compose.ui.graphics.ImageBitmap? = null
        var requests = 0
        val controller = Robolectric.buildActivity(ComponentActivity::class.java)
        controller.get().setTheme(android.R.style.Theme_Material_Light_NoActionBar)
        val activity = controller.setup().get()
        try {
            activity.setContent {
                CompositionLocalProvider(
                    LocalAttachmentImageDenied provides { denied.value },
                    LocalTimelineImageOnline provides online.value,
                    LocalCachedTimelineImage provides { original },
                    LocalTimelineImage provides {
                        if (++requests == 1) null
                        else {
                            denied.value = false
                            download.await()
                            restored
                        }
                    },
                    LocalTimelineImageWithPreview provides { _, _ -> error("A denied attachment used the preview loader") },
                ) {
                    val bitmap = if (showing.value) rememberTimelineImage(media) else null
                    SideEffect { observed = bitmap }
                }
            }
            ui.runOnIdle {
                assertNull(observed)
                assertEquals(0, requests)
                online.value = true
            }
            ui.runOnIdle {
                assertNull(observed)
                assertEquals(1, requests)
                showing.value = false
            }
            ui.runOnIdle {
                assertEquals(1, requests)
                showing.value = true
            }
            ui.runOnIdle {
                assertNull(observed)
                assertEquals(2, requests)
                download.complete(Unit)
            }
            ui.runOnIdle {
                assertSame(restored, observed)
                assertEquals(2, requests)
            }
        } finally {
            controller.pause().stop().destroy()
        }
    }

    @Test
    fun visibleTimelineImageReloadsWhenAnotherScreenRestoresAccess() {
        val original = Bitmap.createBitmap(2, 2, Bitmap.Config.ARGB_8888).asImageBitmap()
        val restored = Bitmap.createBitmap(3, 3, Bitmap.Config.ARGB_8888).asImageBitmap()
        val denied = mutableStateOf(false)
        val media = TimelineMedia("photo", "Photo", TimelineMediaKind.Image, attachmentId = "photo")
        var observed: androidx.compose.ui.graphics.ImageBitmap? = null
        var requests = 0
        var verifications = 0
        val controller = Robolectric.buildActivity(ComponentActivity::class.java)
        controller.get().setTheme(android.R.style.Theme_Material_Light_NoActionBar)
        val activity = controller.setup().get()
        try {
            activity.setContent {
                CompositionLocalProvider(
                    LocalAttachmentImageDenied provides { denied.value },
                    LocalCachedTimelineImage provides { original },
                    LocalTimelineImage provides { requests++; restored },
                    LocalTimelineImageWithPreview provides { _, showCached ->
                        showCached(original)
                        verifications++
                        original
                    },
                ) {
                    val bitmap = rememberTimelineImage(media)
                    SideEffect { observed = bitmap }
                }
            }
            ui.runOnIdle {
                assertSame(original, observed)
                assertEquals(1, verifications)
                denied.value = true
            }
            ui.runOnIdle {
                assertNull(observed)
                assertEquals(0, requests)
                assertEquals(1, verifications)
                denied.value = false
            }
            ui.runOnIdle {
                assertSame(restored, observed)
                assertEquals(1, requests)
                assertEquals(1, verifications)
            }
        } finally {
            controller.pause().stop().destroy()
        }
    }

    @Test
    fun cachedAttachmentRechecksOnReconnectAndEvictsEvenAfterTheViewerLeaves() = runTest {
        val bitmap = Bitmap.createBitmap(2, 2, Bitmap.Config.ARGB_8888).asImageBitmap()
        val evicted = CompletableDeferred<String>()
        val started = CompletableDeferred<Unit>()
        val deny = CompletableDeferred<Unit>()
        var requests = 0
        val http = HttpClient(MockEngine {
            when (++requests) {
                1 -> respond("""{"download_url":"https://storage.test/photo"}""")
                2 -> respond("{}", HttpStatusCode.ServiceUnavailable)
                3 -> {
                    started.complete(Unit)
                    deny.await()
                    respond("{}", HttpStatusCode.NotFound)
                }
                4 -> respond("""{"download_url":"https://storage.test/restored"}""")
                else -> error("Unexpected attachment request")
            }
        })
        var clock = "2026-11-15T00:00:00Z"
        val platform = object : Platform {
            override suspend fun headers() = emptyMap<String, String>()
            override suspend fun readCache(key: String): String? = null
            override suspend fun writeCache(key: String, value: String) {}
            override fun uuid() = "preview"
            override fun now() = clock
            override fun navigate(path: String) {}
            override fun action(name: String) {}
            override fun translate(key: String, args: Map<String, String>) = key
            override fun time(timestamp: String) = timestamp
            override fun day(timestamp: String) = timestamp
            override suspend fun cachedAttachmentPreview(cacheKey: String) = byteArrayOf(1)
            override suspend fun attachmentImage(url: String, cacheKey: String?, retry: Boolean) = byteArrayOf(2)
            override suspend fun removeAttachmentImages(id: String) { evicted.complete(id) }
            override fun imageFrames(bytes: ByteArray) = flow { emit(bitmap) }
        }
        val app = Session(
            Repository(zoo.Config("https://zoo.test", "/api/shapes", "alice", false), platform,
                http, backgroundScope, synchronize = false), backgroundScope, Environment(online = false),
        )
        try {
            app.attachmentLinks.getLinks("photo")
            // 確かめてから AttachmentLinks.RECONFIRM_AFTER_MILLIS を過ぎた表示は、閲覧権限を確かめ直す。
            clock = "2026-11-15T00:01:01Z"
            val displayed = CompletableDeferred<Unit>()
            val media = TimelineMedia("photo", "Photo", TimelineMediaKind.Image, attachmentId = "photo")
            val viewer = launch {
                timelineImage(app, media, onCached = { displayed.complete(Unit) })
            }
            displayed.await()
            assertEquals(1, requests)
            app.env = app.env.copy(online = true)
            Snapshot.sendApplyNotifications()
            started.await()
            assertTrue(testScheduler.currentTime >= 5_000)
            val otherViewer = async(start = CoroutineStart.UNDISPATCHED) {
                runCatching { app.attachmentLinks.getLinks("photo", force = true) }
            }
            viewer.cancelAndJoin()
            otherViewer.cancelAndJoin()
            deny.complete(Unit)
            assertEquals("photo", evicted.await())
            assertNull(app.attachmentLinks.cachedLinks("photo"))
            assertTrue(app.attachmentLinks.isDenied("photo"))
            assertEquals(3, requests)

            assertSame(bitmap, timelineImage(app, media, onCached = { error("A denied attachment must not be shown first") }))
            assertFalse(app.attachmentLinks.isDenied("photo"))
            assertEquals(4, requests)
        } finally { app.close(); http.close() }
    }

    @Test
    fun revocationDuringDecodingInvalidatesMemoryEvenIfTheSameLinkIsAuthorizedAgain() = runTest {
        val oldBitmap = Bitmap.createBitmap(2, 2, Bitmap.Config.ARGB_8888).asImageBitmap()
        val newBitmap = Bitmap.createBitmap(3, 3, Bitmap.Config.ARGB_8888).asImageBitmap()
        val decoding = CompletableDeferred<Unit>()
        val previewDecoding = CompletableDeferred<Unit>()
        val permissionStarted = CompletableDeferred<Unit>()
        val deny = CompletableDeferred<Unit>()
        val finishDecoding = CompletableDeferred<Unit>()
        val url = "https://storage.test/photo"
        var requests = 0
        var downloads = 0
        val http = HttpClient(MockEngine {
            when (++requests) {
                2 -> {
                    permissionStarted.complete(Unit)
                    deny.await()
                    respond("{}", HttpStatusCode.NotFound)
                }
                else -> respond("""{"download_url":"$url"}""")
            }
        })
        var clock = "2026-11-15T00:00:00Z"
        val platform = object : Platform {
            override suspend fun headers() = emptyMap<String, String>()
            override suspend fun readCache(key: String): String? = null
            override suspend fun writeCache(key: String, value: String) {}
            override fun uuid() = "preview"
            override fun now() = clock
            override fun navigate(path: String) {}
            override fun action(name: String) {}
            override fun translate(key: String, args: Map<String, String>) = key
            override fun time(timestamp: String) = timestamp
            override fun day(timestamp: String) = timestamp
            override suspend fun cachedAttachmentPreview(cacheKey: String) = byteArrayOf(9)
            override suspend fun attachmentImage(url: String, cacheKey: String?, retry: Boolean) =
                byteArrayOf((++downloads).toByte())
            override fun imageFrames(bytes: ByteArray) = flow {
                if (bytes[0] == 1.toByte()) {
                    decoding.complete(Unit)
                    finishDecoding.await()
                    emit(oldBitmap)
                } else if (bytes[0] == 9.toByte()) {
                    previewDecoding.complete(Unit)
                    finishDecoding.await()
                    emit(oldBitmap)
                } else emit(newBitmap)
            }
        }
        val app = Session(
            Repository(zoo.Config("https://zoo.test", "/api/shapes", "alice", false), platform,
                http, backgroundScope, synchronize = false), backgroundScope, Environment(),
        )
        val key = "photo:original"
        try {
            app.attachmentLinks.getLinks("photo")
            // 確かめてから AttachmentLinks.RECONFIRM_AFTER_MILLIS を過ぎた表示は、閲覧権限を確かめ直す。
            clock = "2026-11-15T00:01:01Z"
            val pending = async {
                assertFailsWith<ApiException> { app.imageBitmap(url, signedAttachment = true, cacheKey = key) }
            }
            val preview = async {
                timelineImage(app, TimelineMedia("photo", "Photo", TimelineMediaKind.Image, attachmentId = "photo", useThumbnail = false),
                    onCached = { error("A preview decoded before revocation must not be displayed") })
            }
            decoding.await()
            previewDecoding.await()
            permissionStarted.await()
            val invalidated = async(start = CoroutineStart.UNDISPATCHED) {
                assertFailsWith<ApiException> { app.attachmentLinks.getLinks("photo", force = true) }
            }
            deny.complete(Unit)
            assertEquals(404, invalidated.await().status)
            app.attachmentLinks.getLinks("photo", force = true)
            finishDecoding.complete(Unit)
            assertEquals(403, pending.await().status)
            assertSame(newBitmap, preview.await())
            assertSame(newBitmap, app.cachedImageBitmap(url, signedAttachment = true, cacheKey = key))
            assertSame(newBitmap, app.imageBitmap(url, signedAttachment = true, cacheKey = key))
            assertEquals(2, downloads)
        } finally { app.close(); http.close() }
    }

    @Test
    fun recentlyConfirmedAttachmentIsNotRecheckedOnRemountUntilTheWindowPasses() = runTest {
        val bitmap = Bitmap.createBitmap(2, 2, Bitmap.Config.ARGB_8888).asImageBitmap()
        var requests = 0
        var clock = "2026-11-15T00:00:00Z"
        var failNext = false
        val http = HttpClient(MockEngine {
            requests++
            if (failNext) {
                failNext = false
                respond("{}", HttpStatusCode.ServiceUnavailable)
            } else respond("""{"download_url":"https://storage.test/photo"}""")
        })
        val platform = object : Platform {
            override suspend fun headers() = emptyMap<String, String>()
            override suspend fun readCache(key: String): String? = null
            override suspend fun writeCache(key: String, value: String) {}
            override fun uuid() = "preview"
            override fun now() = clock
            override fun navigate(path: String) {}
            override fun action(name: String) {}
            override fun translate(key: String, args: Map<String, String>) = key
            override fun time(timestamp: String) = timestamp
            override fun day(timestamp: String) = timestamp
            override suspend fun cachedAttachmentPreview(cacheKey: String) = byteArrayOf(1)
            override suspend fun attachmentImage(url: String, cacheKey: String?, retry: Boolean) = byteArrayOf(2)
            override fun imageFrames(bytes: ByteArray) = flow { emit(bitmap) }
        }
        val app = Session(
            Repository(zoo.Config("https://zoo.test", "/api/shapes", "alice", false), platform,
                http, backgroundScope, synchronize = false), backgroundScope, Environment(),
        )
        val media = TimelineMedia("photo", "Photo", TimelineMediaKind.Image, attachmentId = "photo")
        try {
            assertSame(bitmap, timelineImage(app, media, onCached = {}))
            assertEquals(1, requests)
            // スクロールで再マウントしても、確かめたばかりの添付には /url を呼ばない。
            clock = "2026-11-15T00:00:30Z"
            assertSame(bitmap, timelineImage(app, media, onCached = {}))
            assertSame(bitmap, timelineImage(app, media, onCached = {}))
            assertEquals(1, requests)
            // 利用者の再試行は、必ず確かめ直す。
            assertSame(bitmap, timelineImage(app, media, retry = true))
            assertEquals(2, requests)
            // 確かめてから 60 秒を過ぎたら、確かめ直す。
            clock = "2026-11-15T00:01:31Z"
            assertSame(bitmap, timelineImage(app, media, onCached = {}))
            assertEquals(3, requests)
            // オフラインでの再表示は、確認から 60 秒以内でも、再接続を待って確かめ直す。
            clock = "2026-11-15T00:01:40Z"
            app.env = app.env.copy(online = false)
            val offline = async { timelineImage(app, media, onCached = {}) }
            testScheduler.advanceUntilIdle()
            assertEquals(3, requests)
            app.env = app.env.copy(online = true)
            Snapshot.sendApplyNotifications()
            assertSame(bitmap, offline.await())
            assertEquals(4, requests)
            // 確認に失敗したら、前の成功を使い回さない。
            failNext = true
            assertNull(timelineImage(app, media, retry = true))
            assertEquals(5, requests)
            assertFalse(app.attachmentLinks.recentlyConfirmed("photo"))
            assertSame(bitmap, timelineImage(app, media, onCached = {}))
            assertEquals(6, requests)
        } finally { app.close(); http.close() }
    }

    @Test
    fun oversizedBitmapIsActuallyDecodedAtThePreviewSize() {
        val original = Bitmap.createBitmap(4096, 32, Bitmap.Config.ARGB_8888)
        val stream = ByteArrayOutputStream()
        assertTrue(original.compress(Bitmap.CompressFormat.PNG, 100, stream))
        original.recycle()
        val decoded = decodeOrientedBitmap(stream.toByteArray())
        assertEquals(2048, decoded.width)
        assertEquals(16, decoded.height)
        decoded.recycle()
    }

    @Test
    fun invalidBytesFailWithoutAllocatingAnImage() {
        assertFailsWith<IllegalArgumentException> { decodeOrientedBitmap(byteArrayOf(1, 2, 3)) }
    }

    private fun jpeg(orientation: Int): ByteArray {
        val bitmap = Bitmap.createBitmap(40, 20, Bitmap.Config.ARGB_8888)
        for (y in 0 until 20) for (x in 0 until 40) {
            bitmap.setPixel(x, y, if (x < 20) Color.RED else Color.BLUE)
        }
        val stream = ByteArrayOutputStream()
        assertTrue(bitmap.compress(Bitmap.CompressFormat.JPEG, 100, stream))
        bitmap.recycle()
        val jpeg = stream.toByteArray()
        val exif = byteArrayOf(69,120,105,102,0,0,73,73,42,0,8,0,0,0,1,0,18,1,3,0,1,0,0,0,orientation.toByte(),0,0,0,0,0,0,0)
        val length = exif.size + 2
        return byteArrayOf(0xff.toByte(),0xd8.toByte(),0xff.toByte(),0xe1.toByte(),(length shr 8).toByte(),length.toByte()) + exif + jpeg.copyOfRange(2, jpeg.size)
    }

    @Test
    fun rotatedAndMirroredJpegsMatchTheServerPreview() {
        for (orientation in 1..8) {
            val image = decodeOrientedBitmap(jpeg(orientation))
            val swapped = orientation >= 5
            assertEquals(if (swapped) 20 else 40, image.width, "EXIF $orientation")
            assertEquals(if (swapped) 40 else 20, image.height, "EXIF $orientation")
            val first = image.getPixel(if (swapped) 10 else 5, if (swapped) 5 else 10)
            val last = image.getPixel(if (swapped) 10 else 35, if (swapped) 35 else 10)
            val redFirst = orientation in listOf(1, 4, 5, 6)
            assertEquals(redFirst, Color.red(first) > Color.blue(first), "EXIF $orientation first half")
            assertEquals(!redFirst, Color.red(last) > Color.blue(last), "EXIF $orientation last half")
            image.recycle()
        }
    }
}
