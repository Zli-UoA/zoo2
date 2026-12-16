package zoo.android

import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.luminance
import kotlinx.serialization.json.JsonArray
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue
import zoo.android.ui.PageHeaderPalette
import zoo.obj

class ZapDialogTest {
    @Test
    fun emptyCatalogPageWithNextCursorKeepsPaginationAvailable() {
        val first = ZapCatalogPage.from(obj("items" to JsonArray(emptyList()), "next" to "cursor"))
        assertFalse(first.isEmpty)
        assertEquals("cursor", first.next)

        val row = obj("id" to "published")
        val second = ZapCatalogPage.from(obj("items" to JsonArray(listOf(row))), previous = first)
        assertEquals(listOf(row), second.items)
        assertFalse(second.isEmpty)
        assertNull(second.next)
        assertTrue(ZapCatalogPage.from(obj("items" to JsonArray(emptyList())), previous = first).isEmpty)
    }

    @Test
    fun headerUsesTheExactColorAndReadableForeground() {
        val light = Color(0xffa6cbeb)
        val dark = Color(0xff172032)
        assertEquals(Color.Black, PageHeaderPalette(light).foreground)
        assertEquals(Color.White, PageHeaderPalette(dark).foreground)
        for (background in listOf(light, dark, Color(0xff757575), Color(0xff777777))) {
            val palette = PageHeaderPalette(background)
            assertEquals(background, palette.background)
            val tones = listOf(background.luminance(), palette.foreground.luminance()).sorted()
            assertTrue((tones[1] + 0.05) / (tones[0] + 0.05) >= 4.5)
        }
    }
}
