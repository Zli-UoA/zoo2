package zoo.android.ui

import android.graphics.Bitmap
import androidx.activity.ComponentActivity
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.test.*
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import org.junit.Assert.assertEquals
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class TimelineMediaLayoutTest {
    @get:Rule val ui = createAndroidComposeRule<ComponentActivity>()
    private val images = List(6) { index ->
        TimelineMedia("key-$index", "photo-$index", TimelineMediaKind.Image,
            imageAspectRatio = if (index == 0) 0.5f else 2f)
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
        ui.onNodeWithContentDescription("再試行").performClick()
        ui.onNodeWithContentDescription(image.name).assertIsDisplayed()
        ui.onNodeWithContentDescription("元のファイル").performClick()
        ui.runOnIdle {
            assertEquals(2, loads)
            assertEquals(image, opened)
        }
    }
}
