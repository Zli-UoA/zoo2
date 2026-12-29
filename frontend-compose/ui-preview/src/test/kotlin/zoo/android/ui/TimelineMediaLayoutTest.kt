package zoo.android.ui

import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Paint
import android.view.View
import androidx.activity.ComponentActivity
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.width
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.test.*
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.CompletableDeferred
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotEquals
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class TimelineMediaLayoutTest {
    @get:Rule val ui = createAndroidComposeRule<ComponentActivity>()
    private val images = List(6) { index ->
        TimelineMedia("key-$index", "photo-$index", TimelineMediaKind.Image,
            imageAspectRatio = if (index == 0) 0.5f else 2f)
    }

    @Test
    fun channelReservesTheAttachmentAspectRatioBeforeDecode() {
        val image = images[1]
        val decoding = CompletableDeferred<androidx.compose.ui.graphics.ImageBitmap>()
        ui.setContent {
            CompositionLocalProvider(LocalTimelineImage provides { decoding.await() }) {
                Column(Modifier.width(240.dp)) {
                    TimelineWithInput(listOf(
                        TimelineItem("photo", "はる", "会場の写真", "10:00", media = listOf(image)),
                        TimelineItem("following", "あおい", "次の投稿", "10:01"),
                    ), InputState(), AndroidColors(false), dispatch = {})
                }
            }
        }
        val following = ui.onNodeWithText("次の投稿")
        ui.onNodeWithText(image.name).assertIsDisplayed()
        val before = following.getUnclippedBoundsInRoot()
        decoding.complete(Bitmap.createBitmap(8, 8, Bitmap.Config.ARGB_8888).asImageBitmap())
        ui.waitUntil(5_000) { ui.onAllNodesWithContentDescription(image.name).fetchSemanticsNodes().isNotEmpty() }
        val imageBounds = ui.onNodeWithContentDescription(image.name).getUnclippedBoundsInRoot()
        assertEquals(
            (imageBounds.right - imageBounds.left).value / 2f,
            (imageBounds.bottom - imageBounds.top).value,
            1f,
        )
        assertEquals(before, following.getUnclippedBoundsInRoot())
    }

    @Test
    fun existingReactionUsesTheUpdatedMessageAndRespectsPendingChanges() {
        val mine = TimelineReaction("⭐", "⭐", "1", selected = true)
        val saved = TimelineItem("message", "はる", "予定", "10:00", canReact = true, reactions = listOf(mine))
        val updated = saved.copy(reactions = listOf(mine, TimelineReaction("👏", "👏", "1", selected = false)))
        var entry by mutableStateOf(saved)
        val actions = mutableListOf<AndroidUiAction>()
        val colors = AndroidColors(false)
        ui.setContent {
            val dispatch: (AndroidUiAction) -> Unit = if (entry == saved) {
                { error("更新前の操作先が残っています") }
            } else {
                { actions.add(it) }
            }
            Column { TimelineWithInput(listOf(entry), InputState(), colors, dispatch) }
        }
        val star = ui.onNodeWithText("⭐")
        star.assertIsSelected()
        ui.runOnIdle { entry = updated }
        ui.onNodeWithText("👏").assertIsDisplayed()
        star.performClick()
        ui.runOnIdle {
            assertEquals(listOf(AndroidUiAction.ActOnEntry(updated, EntryOperation.React, mine.value, removeReaction = true)), actions)
            entry = updated.copy(operationStatus = mapOf(EntryOperation.React to EntryOperationStatus.Sending))
        }
        star.assertIsNotEnabled()
    }

    @Test
    fun viewerRetriesAnUnavailableImageAndOpensTheOriginal() {
        val bitmap = Bitmap.createBitmap(8, 8, Bitmap.Config.ARGB_8888).asImageBitmap()
        val image = images.first().copy(attachmentId = "original")
        var loads = 0
        var opened: TimelineMedia? = null
        ui.setContent {
            CompositionLocalProvider(
                LocalTimelineImage provides { loads++; null },
                LocalTimelineImageRetry provides { loads++; bitmap },
            ) {
                TimelineImagePages(TimelineMediaSelection(listOf(image), 0), openOriginal = { opened = it }) {}
            }
        }
        ui.onNodeWithText("画像を読み込めませんでした").assertIsDisplayed()
        ui.onNodeWithContentDescription("保存").assertDoesNotExist()
        ui.onNodeWithContentDescription("共有").assertDoesNotExist()
        ui.onNodeWithContentDescription("再試行").performClick()
        ui.onNodeWithContentDescription(image.name).assertIsDisplayed()
        ui.onNodeWithContentDescription("元のファイル").performClick()
        ui.runOnIdle {
            assertEquals(2, loads)
            assertEquals(image, opened)
        }
    }

    @Test
    @GraphicsMode(GraphicsMode.Mode.NATIVE)
    fun reducingMotionMidZoomFinishesAtTheSameScaleAsAnInstantZoom() {
        val bitmap = Bitmap.createBitmap(100, 100, Bitmap.Config.ARGB_8888).apply {
            eraseColor(Color.BLACK)
            Canvas(this).drawRect(40f, 0f, 60f, 100f, Paint().apply { color = Color.RED })
        }.asImageBitmap()
        var reduced by mutableStateOf(false)
        ui.setContent {
            CompositionLocalProvider(LocalTimelineImage provides { bitmap }, LocalReducedMotion provides reduced) {
                TimelineImagePages(TimelineMediaSelection(images.take(1), 0)) {}
            }
        }
        val first = ui.onNodeWithTag("viewer-image-0")
        fun stripePixel() = ui.runOnIdle {
            val view = ui.activity.findViewById<View>(android.R.id.content)
            val frame = Bitmap.createBitmap(view.width, view.height, Bitmap.Config.ARGB_8888)
            try {
                view.draw(Canvas(frame))
                frame.getPixel((view.width * .68f).toInt(), view.height / 2)
            } finally {
                frame.recycle()
            }
        }
        val original = stripePixel()
        ui.mainClock.autoAdvance = false
        try {
            first.performTouchInput { doubleClick() }
            ui.mainClock.advanceTimeBy(48)
            assertEquals(original, stripePixel())
            ui.runOnIdle { reduced = true }
            ui.mainClock.advanceTimeBy(32)
            val completed = stripePixel()
            assertNotEquals(original, completed)
            first.performTouchInput { doubleClick() }
            ui.mainClock.advanceTimeBy(32)
            assertEquals(original, stripePixel())
            first.performTouchInput { doubleClick() }
            ui.mainClock.advanceTimeBy(32)
            assertEquals(completed, stripePixel())
        } finally {
            ui.mainClock.autoAdvance = true
        }
    }

    @Test
    fun zoomKeepsDragsOnTheImageUntilReset() {
        val bitmap = Bitmap.createBitmap(100, 100, Bitmap.Config.ARGB_8888).asImageBitmap()
        var closed = false
        ui.setContent {
            CompositionLocalProvider(LocalTimelineImage provides { bitmap }) {
                TimelineImagePages(TimelineMediaSelection(images.take(2), 0)) { closed = true }
            }
        }
        val first = ui.onNodeWithTag("viewer-image-0")
        val top = first.fetchSemanticsNode().positionInRoot.y
        first.performTouchInput {
            down(center.copy(y = height * .15f))
            moveTo(center.copy(y = height * .6f))
            moveTo(center.copy(y = height * .85f))
            cancel()
        }
        ui.runOnIdle { assertEquals(false, closed) }
        assertEquals(top, first.fetchSemanticsNode().positionInRoot.y)
        first.performTouchInput { doubleClick() }
        first.performTouchInput { swipeLeft() }
        first.performTouchInput { swipeDown() }
        first.assertIsDisplayed()
        ui.runOnIdle { assertEquals(false, closed) }
        first.performTouchInput { doubleClick() }
        first.performTouchInput {
            down(0, center.copy(x = center.x * 0.8f))
            down(1, center.copy(x = center.x * 1.2f))
            updatePointerTo(0, center.copy(x = center.x * 0.3f))
            updatePointerTo(1, center.copy(x = center.x * 1.7f))
            move()
            up(0)
            up(1)
        }
        first.performTouchInput { swipeLeft() }
        first.assertIsDisplayed()
        // タップ中のわずかな指の揺れをパンと判定すると、等倍に戻らずページを送れない。
        first.performTouchInput {
            repeat(2) {
                down(center)
                moveTo(center.copy(x = center.x + 1f))
                up()
                advanceEventTime(80)
            }
        }
        first.performTouchInput { swipeLeft() }
        ui.onNodeWithTag("viewer-image-1").assertIsDisplayed().performTouchInput { swipeDown() }
        ui.runOnIdle { assertEquals(true, closed) }
    }
}
