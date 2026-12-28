package zoo.android

import android.os.Looper
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.runtime.SideEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import java.util.concurrent.TimeUnit
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlinx.coroutines.flow.MutableStateFlow
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class ChannelTransitionTest {
    @Test
    fun switchingChannelsNeverPairsTheNewChannelWithPreviousMessages() {
        val channels = mapOf("a" to MutableStateFlow(listOf("first")), "b" to MutableStateFlow(emptyList<String>()))
        var selected by mutableStateOf("a")
        val frames = mutableListOf<Pair<String, List<String>>>()
        val main = shadowOf(Looper.getMainLooper())
        Robolectric.buildActivity(ComponentActivity::class.java).setup().use { controller ->
            controller.get().setContent {
                val id = selected
                val messages = channels.getValue(id).collectChannelState().value
                SideEffect { frames += id to messages }
            }
            main.idleFor(100, TimeUnit.MILLISECONDS)
            selected = "b"
            main.idleFor(100, TimeUnit.MILLISECONDS)
            channels.getValue("b").value = listOf("second")
            main.idleFor(100, TimeUnit.MILLISECONDS)
            assertEquals(listOf("a" to listOf("first"), "b" to emptyList(), "b" to listOf("second")),
                frames.distinct())
        }
    }
}
