package zoo.android.ui

import androidx.activity.ComponentActivity
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.ui.graphics.Color
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.test.*
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.compose.ui.text.TextRange
import org.junit.Assert.assertEquals
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35], qualifiers = "ja-rJP-w320dp-h640dp-xhdpi")
@GraphicsMode(GraphicsMode.Mode.NATIVE)
class ComposerFormatToolbarTest {
    @get:Rule val ui = createAndroidComposeRule<ComponentActivity>()

    private var text by mutableStateOf("hello world")
    private var selection by mutableStateOf<TextRange?>(TextRange(6, 11))
    private var open by mutableStateOf(false)

    private fun show() = ui.setContent {
        CompositionLocalProvider(LocalComposerFormatToolbar provides ComposerFormatToolbarState(open) { open = it }) {
            ConversationInput(InputState(text, selection = selection), AndroidColors(false),
                textChanged = { text = it }, onTool = {}, onSelection = { selection = it })
        }
    }

    @Test fun theFormatRowReplacesTheActionRowInPlace() {
        show()
        ui.onNodeWithTag("format-toolbar").assertDoesNotExist()
        ui.onNodeWithContentDescription("絵文字").assertExists()
        ui.onNodeWithContentDescription("書式設定を表示する").performClick()
        ui.onNodeWithTag("format-toolbar").assertIsDisplayed()
        ui.onNodeWithContentDescription("絵文字").assertDoesNotExist()
        ui.onNodeWithContentDescription("送信").assertExists()
        ui.onNodeWithTag("format-close").performClick()
        ui.onNodeWithTag("format-toolbar").assertDoesNotExist()
        ui.onNodeWithContentDescription("絵文字").assertExists()
    }

    @Test fun theToolbarOffersTheSevenFormatsInOrder() {
        open = true
        show()
        listOf("太字", "斜体", "取り消し線", "リンク", "引用", "コード", "コードブロック").forEach {
            ui.onNodeWithContentDescription(it).assertExists().assertHasClickAction()
        }
    }

    @Test fun highlightingKeepsTheTextAndSelectionAsTyped() {
        open = false
        text = "a **b** c"
        selection = TextRange(4, 5)
        show()
        ui.onNodeWithText("a **b** c").assertExists()
        assertEquals("a **b** c", text)
        assertEquals(TextRange(4, 5), selection)
    }

    @Test fun boldWrapsTheSelectionAndKeepsItSelected() {
        open = true
        show()
        ui.onNodeWithTag("format-Bold").performClick()
        ui.waitForIdle()
        assertEquals("hello **world**", text)
        assertEquals(TextRange(8, 13), selection)
    }

    @Test fun linkSelectsTheUrlPlaceholder() {
        open = true
        show()
        ui.onNodeWithTag("format-Link").performClick()
        ui.waitForIdle()
        assertEquals("hello [world](https://)", text)
        assertEquals("https://", text.substring(selection!!.min, selection!!.max))
    }

    @Test fun capturesTheActionRowAndTheFormatRowInLightAndDark() {
        open = false
        text = "**太字** <i>斜体</i> ~~取消~~ `code`\n> 引用 [リンク](https://example.com)"
        selection = TextRange(2, 4)
        var dark by mutableStateOf(false)
        ui.setContent {
            CompositionLocalProvider(LocalComposerFormatToolbar provides ComposerFormatToolbarState(open) { open = it }) {
                androidx.compose.foundation.layout.Box(
                    androidx.compose.ui.Modifier.fillMaxSize().background(if (dark) Color(0xff0b0b0b) else Color.White),
                    contentAlignment = androidx.compose.ui.Alignment.BottomCenter,
                ) {
                    ConversationInput(InputState(text, selection = selection), AndroidColors(dark),
                        textChanged = { text = it }, onTool = {}, onSelection = { selection = it })
                }
            }
        }
        listOf(false to false, true to false, false to true, true to true).forEach { (isDark, formatRow) ->
            dark = isDark
            open = formatRow
            ui.waitForIdle()
            ui.runOnIdle {
                val view = ui.activity.findViewById<android.view.View>(android.R.id.content)
                val bitmap = android.graphics.Bitmap.createBitmap(view.width, view.height, android.graphics.Bitmap.Config.ARGB_8888)
                try {
                    view.draw(android.graphics.Canvas(bitmap))
                    val out = java.io.File("build/reports/android-ui").apply { mkdirs() }
                    out.resolve("composer-${if (formatRow) "format-toolbar" else "actions"}-${if (isDark) "dark" else "light"}.png").outputStream()
                        .use { check(bitmap.compress(android.graphics.Bitmap.CompressFormat.PNG, 100, it)) }
                } finally { bitmap.recycle() }
            }
        }
    }
}
