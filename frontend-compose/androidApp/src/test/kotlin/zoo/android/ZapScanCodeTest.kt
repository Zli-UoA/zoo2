package zoo.android

import android.graphics.Bitmap
import android.graphics.Color
import android.net.Uri
import com.google.zxing.BarcodeFormat
import com.google.zxing.qrcode.QRCodeWriter
import com.google.zxing.qrcode.decoder.Decoder
import kotlinx.serialization.json.boolean
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonPrimitive
import java.io.ByteArrayOutputStream
import kotlin.random.Random
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertTrue
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35], manifest = Config.NONE)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
class ZapScanCodeTest {
    private fun shareUrl(title: String) = zapShareUrl(
        "https://web.zoo.test", "96f706ae-daa2-41b9-b35d-14eaf3c8c340", "index.html?title=$title",
    )

    @Test
    fun decodesShareQrWithLongPercentEncodedTitle() {
        val title = "あ".repeat(60)
        val url = shareUrl(title)
        assertTrue(url.length > 512)
        val modules = zapShareQr(url)
        val bits = Array(modules.size) { y ->
            val row = modules[y].jsonArray
            BooleanArray(row.size) { x -> row[x].jsonPrimitive.boolean }
        }
        val decoded = Decoder().decode(bits).text
        assertEquals(url, decoded)
        assertEquals("index.html?title=$title", Uri.parse(decoded).getQueryParameter("page"))
    }

    @Test
    fun reportsPayloadLimitWhenTheEncodedUrlExceedsQrCapacity() {
        val failure = assertFailsWith<IllegalStateException> { zapShareQr(shareUrl("あ".repeat(400))) }
        assertEquals("ZAP_PAYLOAD_LIMIT", failure.message)
    }

    @Test
    fun readsQrFromCameraSizedJpegThatExceedsTheBridgeImageLimit() {
        val message = "ZAP camera QR"
        val width = 2304
        val height = 1728
        val qrSize = 700
        val qr = QRCodeWriter().encode(message, BarcodeFormat.QR_CODE, qrSize, qrSize)
        val random = Random(42)
        val pixels = IntArray(width * height) { Color.rgb(random.nextInt(256), random.nextInt(256), random.nextInt(256)) }
        val left = (width - qrSize) / 2
        val top = (height - qrSize) / 2
        for (y in 0 until qrSize) {
            for (x in 0 until qrSize) {
                pixels[(top + y) * width + left + x] = if (qr[x, y]) Color.BLACK else Color.WHITE
            }
        }
        val bitmap = Bitmap.createBitmap(pixels, width, height, Bitmap.Config.ARGB_8888)
        val bytes = try {
            val output = ByteArrayOutputStream()
            assertTrue(bitmap.compress(Bitmap.CompressFormat.JPEG, 95, output))
            output.toByteArray()
        } finally {
            bitmap.recycle()
        }

        assertTrue(bytes.size > 1024 * 1024)
        assertFailsWith<IllegalStateException> { readZapPhotoBytes(bytes.inputStream(), 256 * 1024) }
        assertEquals(message, scanZapCode(readZapPhotoBytes(bytes.inputStream(), zapScanInputBytes)))
    }

    @Test
    fun readsExactlyTheLimitAndRejectsAnAdditionalByte() {
        val bytes = ByteArray(8193)
        assertEquals(bytes.size, readZapPhotoBytes(bytes.inputStream(), bytes.size).size)
        val failure = assertFailsWith<IllegalStateException> {
            readZapPhotoBytes(bytes.inputStream(), bytes.size - 1)
        }
        assertEquals("ZAP_PAYLOAD_LIMIT", failure.message)
    }
}
