package zoo.android

import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.runtime.SideEffect
import androidx.compose.ui.test.junit4.v2.createEmptyComposeRule
import kotlin.test.*
import org.junit.Rule
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import zoo.UserStatus
import zoo.android.ui.AndroidScreen

/** 競合時のカードの絵文字は、カードと同じ期限の判定で表示している間だけ絵文字一覧の取得条件に入れる。 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class ConflictStatusEmojiTest {
    @get:Rule val ui = createEmptyComposeRule()
    private val activity = Robolectric.buildActivity(ComponentActivity::class.java).setup()

    @AfterTest fun close() {
        activity.pause().stop().destroy()
    }

    @Test fun anExpiredConflictCardNoLongerNeedsTheCustomEmojiCatalog() {
        val start = 1_798_340_400_000L
        var clock = start
        var needs: Boolean? = null
        ui.mainClock.autoAdvance = false
        activity.get().setContent {
            val shown = rememberShownConflictStatus(UserStatus(":party:", "移動中", start + 60_000), visible = true) { clock }
            val result = needsStatusEmojiCatalog(shownStatusEmoji(listOf(AndroidScreen.Settings(emptyList())), null,
                listOfNotNull("", shown?.emoji), zoo.UserStatuses.Empty), emptyMap())
            SideEffect { needs = result }
        }
        ui.mainClock.advanceTimeByFrame()
        ui.runOnIdle { assertEquals(true, needs) }
        // 前面のまま期限を過ぎたら、カードは「未設定」になり、その絵文字では一覧を読まない。
        clock = start + 60_000
        ui.mainClock.advanceTimeBy(60_001)
        ui.runOnIdle { assertEquals(false, needs) }
    }

    @Test fun aConflictCardThatHasAlreadyExpiredIsNotCounted() {
        val start = 1_798_340_400_000L
        var shown: UserStatus? = UserStatus.Empty
        activity.get().setContent {
            val current = rememberShownConflictStatus(UserStatus(":party:", "移動中", start), visible = true) { start }
            SideEffect { shown = current }
        }
        ui.runOnIdle { assertNull(shown) }
    }
}
