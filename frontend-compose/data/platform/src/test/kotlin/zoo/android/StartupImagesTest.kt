package zoo.android

import android.graphics.Bitmap
import androidx.compose.ui.graphics.asImageBitmap
import java.io.ByteArrayOutputStream
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNotNull
import kotlin.test.assertSame
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.JsonArray
import okhttp3.mockwebserver.MockResponse
import okio.Buffer
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import zoo.DecodedImageCache
import zoo.obj
import zoo.android.ui.TimelineMedia
import zoo.android.ui.TimelineMediaKind

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class StartupImagesTest {
    @Test
    fun startupAvatarReusesDiskAndDecodedMemoryWithoutAnotherDownload() = runBlocking {
        AndroidImageCacheTest.Fixture().use { fixture ->
            val base = fixture.server.url("/").toString().removeSuffix("/")
            val avatar = TimelineMedia(fixture.url, "avatar", TimelineMediaKind.Image, url = fixture.url)
            fixture.server.enqueue(MockResponse().setBody(Buffer().write(testPng())))
            fixture.cache().use { it.download(ImageRequest(fixture.url), 1024) }

            val bitmaps = DecodedImageCache(this)
            try {
                fixture.cache().use { cache ->
                    val disk = assertNotNull(cachedHomeImage(base, cache, avatar, bitmaps))
                    assertSame(disk, restoredTimelineImage(base, bitmaps, avatar))
                }
                val live = Bitmap.createBitmap(8, 8, Bitmap.Config.ARGB_8888).asImageBitmap()
                bitmaps.get(fixture.url) { live }
                assertSame(live, restoredTimelineImage(base, bitmaps, avatar))
                assertEquals(1, fixture.server.requestCount)
            } finally {
                bitmaps.close()
            }
        }
    }

    @Test
    fun publicChannelPostReusesTheSignedThumbnailWithoutMakingARequest() = runBlocking {
        val post = obj("id" to "post", "visibility" to "public", "channel_id" to "public-channel",
            "media" to JsonArray(listOf(obj("media_type" to "image/png", "url" to "/api/activitypub/media/picture", "description" to "入口の写真"))))
        val attachment = obj("id" to "attachment-id", "content_type" to "image/png")
        val entry = obj("post" to post, "display" to obj("attachments" to JsonArray(listOf(attachment))))
        val mapper = TimelineEntryMapper("https://zoo.example", "user", { "" }, { "" }, mediaName = testMediaName)
        val media = mapper.entry(entry, emptyMap()).media.single()
        assertEquals("attachment-id", media.attachmentId)
        assertEquals("入口の写真", media.description)

        val png = testPng()
        AndroidImageCacheTest.Fixture().use { fixture ->
            fixture.server.enqueue(MockResponse().setBody(Buffer().write(png)))
            fixture.cache().use { cache -> cache.signedImage(fixture.url, "attachment-id:thumbnail") }
            val decoded = DecodedImageCache(this)
            try {
                val restored = fixture.cache().use { cache ->
                    assertNotNull(cachedHomeImage("https://zoo.example", cache, media, decoded))
                }
                val previewKey = DecodedImageCache.attachmentKey(0, "attachment-id:thumbnail")
                assertSame(restored, restoredTimelineImage("https://zoo.example", decoded, media))
                assertSame(restored, decoded.getRestoredPreviewIfPresent(previewKey))
                assertEquals(null, decoded.getIfPresent(previewKey))
                assertEquals(null, decoded.getPreviewIfPresent(previewKey))
                assertEquals(null, decoded.getRestoredPreviewIfPresent(DecodedImageCache.attachmentKey(1, "attachment-id:thumbnail")))
            } finally {
                decoded.close()
            }
            assertEquals(1, fixture.server.requestCount)
        }
    }
    @Test
    fun channelPostCanUsePublicDiskCacheWithoutBypassingAttachmentKeys() = runBlocking {
        AndroidImageCacheTest.Fixture().use { fixture ->
            val base = fixture.server.url("/").toString().removeSuffix("/")
            val path = "/api/home/images/123"
            val url = base + path
            val post = obj("id" to "post", "visibility" to "public", "media" to JsonArray(listOf(
                obj("media_type" to "image/png", "url" to path),
            )))
            val attachment = obj("id" to "123", "content_type" to "image/png")
            val row = obj("post" to post, "display" to obj("attachments" to JsonArray(listOf(attachment))))
            val media = TimelineEntryMapper(base, "user", { "" }, { "" }, mediaName = testMediaName).entry(row, emptyMap()).media.single()
            assertEquals(null, media.url)
            fixture.server.enqueue(MockResponse().setBody(Buffer().write(testPng())))
            fixture.cache().use { cache -> cache.download(ImageRequest(url), 1024) }
            val decoded = DecodedImageCache(this)
            try {
                val image = fixture.cache().use { cache -> assertNotNull(cachedHomeImage(base, cache, media, decoded)) }
                val signedKey = DecodedImageCache.attachmentKey(0, "123:thumbnail")
                assertSame(image, decoded.getRestoredPreviewIfPresent(signedKey))
                assertEquals(null, decoded.getIfPresent(signedKey))
                assertEquals(1, fixture.server.requestCount)
            } finally {
                decoded.close()
            }
        }
    }

    private fun testPng(): ByteArray = ByteArrayOutputStream().also { output ->
        val bitmap = Bitmap.createBitmap(4, 4, Bitmap.Config.ARGB_8888)
        try {
            check(bitmap.compress(Bitmap.CompressFormat.PNG, 100, output))
        } finally {
            bitmap.recycle()
        }
    }.toByteArray()

}
