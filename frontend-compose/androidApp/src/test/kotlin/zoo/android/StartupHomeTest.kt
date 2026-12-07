package zoo.android

import android.content.Context
import android.graphics.Bitmap
import java.io.ByteArrayOutputStream
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNotNull
import kotlin.test.assertTrue
import kotlin.test.assertSame
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.JsonArray
import okhttp3.mockwebserver.MockResponse
import okio.Buffer
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config
import zoo.DecodedImageCache
import zoo.obj

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class StartupHomeTest {
    @Test
    fun startupUsesTheSavedThemeAndHomeLabels() {
        val context = RuntimeEnvironment.getApplication()
        val prefs = context.getSharedPreferences("startup-test-appearance", Context.MODE_PRIVATE)
        prefs.edit().putString("theme", "dark").putString("locale", "en").apply()
        assertTrue(androidDark(androidTheme(prefs), systemDark = false))
        val language = androidLanguage(prefs, listOf("ja-JP"))
        assertEquals("en", language)
        val dictionary = readAndroidDictionary(context, language)
        assertEquals("Home", translateDictionary(dictionary, language, "home.title", emptyMap()))
        assertEquals("Local", translateDictionary(dictionary, language, "home.timelineLabels.local", emptyMap()))
    }

    @Test
    fun publicChannelPostReusesTheSignedThumbnailWithoutMakingARequest() = runBlocking {
        val post = obj("id" to "post", "visibility" to "public", "channel_id" to "public-channel",
            "media" to JsonArray(listOf(obj("media_type" to "image/png", "url" to "/api/activitypub/media/picture", "description" to "入口の写真"))))
        val attachment = obj("id" to "attachment-id", "content_type" to "image/png")
        val entry = obj("post" to post, "display" to obj("attachments" to JsonArray(listOf(attachment))))
        val media = startupPostMedia("https://zoo.example", entry) { "画像" }.single()
        assertEquals("attachment-id", media.attachmentId)
        assertEquals("入口の写真", media.description)

        val png = ByteArrayOutputStream().also { output ->
            val bitmap = Bitmap.createBitmap(4, 4, Bitmap.Config.ARGB_8888)
            try {
                check(bitmap.compress(Bitmap.CompressFormat.PNG, 100, output))
            } finally {
                bitmap.recycle()
            }
        }.toByteArray()
        AndroidImageCacheTest.Fixture().use { fixture ->
            fixture.server.enqueue(MockResponse().setBody(Buffer().write(png)))
            fixture.cache().use { cache -> cache.signedImage(fixture.url, "attachment-id:thumbnail") }
            val decoded = DecodedImageCache(this)
            try {
                val restored = fixture.cache().use { cache ->
                    assertNotNull(cachedHomeImage("https://zoo.example", cache, media, decoded))
                }
                val previewKey = DecodedImageCache.attachmentKey(0, "attachment-id:thumbnail")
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
}
