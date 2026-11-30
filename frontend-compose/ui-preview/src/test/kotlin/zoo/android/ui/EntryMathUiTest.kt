package zoo.android.ui

import android.view.View
import android.view.ViewGroup
import android.webkit.RenderProcessGoneDetail
import android.webkit.WebView
import androidx.activity.ComponentActivity
import androidx.compose.ui.test.junit4.v2.createAndroidComposeRule
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class EntryMathUiTest {
    @get:Rule val ui = createAndroidComposeRule<ComponentActivity>()

    @Test
    fun keepsOtherFormulaeWhenOneViewFallsBackToText() {
        val colors = AndroidColors(dark = false)
        ui.setContent {
            EntryBody("Before \\(x^2\\) and \\(y^3\\) after",
                colors.foreground, entryTextSize, emptyMap(), mentionColors = colors)
        }
        ui.runOnIdle {
            val second = mathViews().also { assertEquals(2, it.size) }.last()
            second.webChromeClient!!.onReceivedTitle(second, "katex:40:30")
        }
        ui.runOnIdle {
            val (first, second) = mathViews()
            assertEquals(1f, second.alpha, 0f)
            assertTrue(first.webViewClient.onRenderProcessGone(first, object : RenderProcessGoneDetail() {
                override fun didCrash() = true
                override fun rendererPriorityAtExit() = WebView.RENDERER_PRIORITY_BOUND
            }))
        }
        ui.runOnIdle {
            val remaining = mathViews().single()
            remaining.webChromeClient!!.onReceivedTitle(remaining, "katex:40:30")
        }
        ui.runOnIdle { assertEquals(1f, mathViews().single().alpha, 0f) }
    }

    private fun mathViews() = webViews(ui.activity.window.decorView).toList()

    private fun webViews(view: View): Sequence<WebView> = when (view) {
        is WebView -> sequenceOf(view)
        is ViewGroup -> (0 until view.childCount).asSequence().flatMap { webViews(view.getChildAt(it)) }
        else -> emptySequence()
    }
}
