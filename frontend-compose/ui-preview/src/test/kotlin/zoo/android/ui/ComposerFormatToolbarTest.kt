package zoo.android.ui

import android.graphics.Bitmap
import android.graphics.Canvas
import android.view.View
import androidx.activity.ComponentActivity
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.Row
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.unit.dp
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.test.*
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.compose.ui.text.TextRange
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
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

    @Test fun channelAndThreadKeepSeparateFileAndPhotoTargetsNextToTheDraft() {
        val actions = mutableListOf<InputTool>()
        val parent = TimelineItem("p", "はる", "会場の準備", "12:00")
        var thread by mutableStateOf(false)
        var draft by mutableStateOf(InputState())
        ui.setContent {
            val page = if (thread) AndroidScreen.Thread("準備", parent, emptyList(), draft)
                else AndroidScreen.Conversation("dev", "準備", "", listOf(parent), draft)
            AndroidScreens(page, dark = thread, foreground = true, language = "ja", dispatch = {
                when (it) {
                    is AndroidUiAction.TextChanged -> draft = draft.copy(text = it.text)
                    is AndroidUiAction.UseInputTool -> actions += it.tool
                    else -> Unit
                }
            }) { _, _ -> }
        }
        for (inThread in listOf(false, true)) {
            ui.runOnIdle {
                thread = inThread
                draft = InputState()
                actions.clear()
            }
            val editor = ui.onNode(hasSetTextAction()).assertIsNotFocused()
            val add = ui.onNodeWithContentDescription("ファイルを添付")
            val plus = add.assertTouchWidthIsEqualTo(48.dp).assertTouchHeightIsEqualTo(48.dp)
                .fetchSemanticsNode().touchBoundsInRoot
            val collapsed = ui.onNodeWithTag("composer-surface").fetchSemanticsNode().boundsInRoot
            check(plus.right <= editor.fetchSemanticsNode().touchBoundsInRoot.left)
            ui.onNodeWithContentDescription("送信").assertDoesNotExist()
            ui.onNodeWithContentDescription("写真を選択").assertDoesNotExist()
            ui.onNodeWithTag("format-toggle").assertDoesNotExist()
            ui.onNodeWithContentDescription("絵文字").assertDoesNotExist()
            add.performTouchInput { click(Offset(right - 1f, centerY)) }
            editor.assertIsNotFocused().performClick()
            val buttons = listOf("ファイルを添付", "写真を選択", "絵文字", "書式設定を表示する", "送信").map {
                ui.onNodeWithContentDescription(it).assertIsDisplayed().assertHasClickAction()
                    .assertTouchWidthIsEqualTo(48.dp).assertTouchHeightIsEqualTo(48.dp)
            }
            val send = buttons.last().assertIsNotEnabled()
            val initial = send.fetchSemanticsNode().boundsInRoot
            val expanded = ui.onNodeWithTag("composer-surface").fetchSemanticsNode().boundsInRoot
            val moved = add.fetchSemanticsNode().touchBoundsInRoot
            check(expanded.height > collapsed.height && plus.left == moved.left)
            check(editor.fetchSemanticsNode().boundsInRoot.bottom <= moved.top)
            check(buttons.all { it.fetchSemanticsNode().touchBoundsInRoot.top == moved.top })
            buttons.zipWithNext().forEach { (left, right) ->
                check(left.fetchSemanticsNode().touchBoundsInRoot.right <= right.fetchSemanticsNode().touchBoundsInRoot.left)
            }
            editor.performTextInput("準備できました")
            buttons[0].performTouchInput { click(Offset(right - 1f, centerY)) }
            buttons[1].performTouchInput { click(Offset(left + 1f, centerY)) }
            editor.assertIsFocused().assertTextContains("準備できました")
            buttons[2].assertIsEnabled().performClick()
            buttons[3].performClick()
            ui.onNodeWithTag("format-toolbar").assertIsDisplayed()
            assertEquals(initial, send.assertIsEnabled().fetchSemanticsNode().boundsInRoot)
            ui.onNodeWithTag("format-close").performClick()
            send.performClick()
            ui.runOnIdle { assertEquals(listOf(InputTool.Attach, InputTool.Attach, InputTool.Photos, InputTool.Emoji, InputTool.Send), actions) }
        }
    }

    @Test fun sendFromWaitingRowUsesTheCurrentDraftAndDoesNotStartEditing() {
        var draft by mutableStateOf(InputState("  "))
        val sent = mutableListOf<String>()
        val parent = TimelineItem("p", "はる", "会場の準備", "12:00")
        var page by mutableStateOf(0)
        ui.setContent {
            val screen = when (page) {
                0 -> AndroidScreen.Conversation("dev", "準備", "", listOf(parent), draft)
                1 -> AndroidScreen.Thread("準備", parent, emptyList(), draft)
                else -> AndroidScreen.Post(parent, emptyList(), draft)
            }
            AndroidScreens(screen, dark = false, foreground = true, language = "ja", dispatch = {
                if (it == AndroidUiAction.UseInputTool(InputTool.Send)) {
                    sent += draft.text
                    draft = draft.copy(canSend = false)
                }
            }) { _, _ -> }
        }
        val send = ui.onNodeWithContentDescription("送信")
        val field = ui.onNode(hasSetTextAction())
        send.assertDoesNotExist()
        for (index in 0..2) {
            ui.runOnIdle { page = index; draft = InputState("準備中", characterLimit = 2) }
            send.assertIsNotEnabled()
            ui.runOnIdle { draft = draft.copy(text = "🌸$index") }
            val target = send.assertIsEnabled().assertTouchWidthIsEqualTo(48.dp).assertTouchHeightIsEqualTo(48.dp)
                .fetchSemanticsNode().touchBoundsInRoot
            check(field.fetchSemanticsNode().touchBoundsInRoot.right <= target.left)
            if (index < 2) {
                val add = ui.onNodeWithContentDescription("ファイルを添付").fetchSemanticsNode().touchBoundsInRoot
                assertEquals(add.top, target.top)
                check(add.right <= field.fetchSemanticsNode().touchBoundsInRoot.left)
            }
            send.performTouchInput { click(Offset(left + 1f, centerY)) }
            send.assertIsNotEnabled().performTouchInput { click() }
            field.assertIsNotFocused()
            ui.runOnIdle { assertEquals(index + 1, sent.size); assertEquals("🌸$index", sent.last()) }
        }
        ui.runOnIdle { page = 0; draft = InputState(hasAttachments = true, files = listOf("file" to "展示.png")) }
        send.assertIsEnabled().performClick()
        ui.runOnIdle { assertEquals(listOf("🌸0", "🌸1", "🌸2", ""), sent) }
    }

    @Test fun openingTheToolbarOffersFormattingAndClosingRestoresActions() {
        show()
        ui.onNodeWithTag("format-toolbar").assertDoesNotExist()
        ui.onNodeWithContentDescription("絵文字").assertExists()
        ui.onNodeWithContentDescription("書式設定を表示する").performClick()
        ui.onNodeWithTag("format-toolbar").assertIsDisplayed()
        ui.onNodeWithContentDescription("絵文字").assertDoesNotExist()
        ui.onNodeWithContentDescription("送信").assertExists()
        listOf("太字", "斜体", "取り消し線", "リンク", "引用", "コード", "コードブロック").forEach {
            ui.onNodeWithContentDescription(it).assertHasClickAction()
        }
        ui.onNodeWithTag("format-Bold").performClick()
        ui.waitForIdle()
        assertEquals("hello **world**", text)
        assertEquals(TextRange(8, 13), selection)
        ui.onNodeWithTag("format-close").performClick()
        ui.onNodeWithTag("format-toolbar").assertDoesNotExist()
        ui.onNodeWithContentDescription("絵文字").assertExists()
    }

    @Test fun disabledToolbarIconDimmingMatchesTheStandardActionAndIgnoresTouch() {
        var clicks = 0
        ui.setContent {
            Row(Modifier.background(Color.White)) {
                UiIconButton(UiIcon.Format, "書式", Color.Black, { clicks++ }, enabled = false)
                MaterialIconAction(UiIcon.Format, "標準の書式", Color.Black, { clicks++ }, enabled = false)
            }
        }
        val bounds = listOf("書式", "標準の書式").map { label ->
            val action = ui.onNodeWithContentDescription(label).assertIsNotEnabled()
            action.performTouchInput { click() }
            action.fetchSemanticsNode().boundsInRoot
        }
        val shades = withRenderedBitmap { bitmap ->
            bounds.map { rect ->
                (rect.top.toInt() until rect.bottom.toInt()).minOf { y ->
                    (rect.left.toInt() until rect.right.toInt()).minOf { x ->
                        Color(bitmap.getPixel(x, y)).red
                    }
                }
            }
        }
        assertEquals(0, clicks)
        assertTrue(shades.all { it in 0.55f..0.70f })
        assertEquals(shades[0], shades[1], 0.01f)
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
            withRenderedBitmap { bitmap ->
                val out = java.io.File("build/reports/android-ui").apply { mkdirs() }
                out.resolve("composer-${if (formatRow) "format-toolbar" else "actions"}-${if (isDark) "dark" else "light"}.png").outputStream()
                    .use { check(bitmap.compress(Bitmap.CompressFormat.PNG, 100, it)) }
            }
        }
    }

    private fun <T> withRenderedBitmap(read: (Bitmap) -> T): T = ui.runOnIdle {
        val view = ui.activity.findViewById<View>(android.R.id.content)
        val bitmap = Bitmap.createBitmap(view.width, view.height, Bitmap.Config.ARGB_8888)
        try {
            view.draw(Canvas(bitmap))
            read(bitmap)
        } finally {
            bitmap.recycle()
        }
    }
}
