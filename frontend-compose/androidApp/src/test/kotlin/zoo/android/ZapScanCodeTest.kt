package zoo.android

import android.net.Uri
import com.google.zxing.qrcode.decoder.Decoder
import kotlinx.serialization.json.boolean
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonPrimitive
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
}
