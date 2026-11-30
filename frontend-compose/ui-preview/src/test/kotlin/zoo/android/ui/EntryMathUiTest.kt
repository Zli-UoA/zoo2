package zoo.android.ui

import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Color
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
@GraphicsMode(GraphicsMode.Mode.NATIVE)
class EntryMathUiTest {
    @Test
    fun measuresAndDrawsBeforeTheFormulaIsPlacedInTheParagraph() {
        val box = checkNotNull(entryMathBox("\\frac{1}{2} + x^2", 24f, Color.BLACK, display = true))
        assertTrue(box.width > 24)
        assertTrue(box.height > 24)

        val bitmap = Bitmap.createBitmap(256, 128, Bitmap.Config.ARGB_8888)
        try {
            box.draw(Canvas(bitmap), 0f, box.ascent)
            val pixels = IntArray(bitmap.width * bitmap.height)
            bitmap.getPixels(pixels, 0, bitmap.width, 0, 0, bitmap.width, bitmap.height)
            assertTrue(pixels.any { Color.alpha(it) > 0 })
        } finally {
            bitmap.recycle()
        }
    }

    @Test
    fun unsupportedMatrixCellFallsBackToTheOriginalTex() {
        assertNull(entryMathBox("\\begin{matrix}x & \\unknown{y}\\end{matrix}", 24f, Color.BLACK, false))
    }
}
