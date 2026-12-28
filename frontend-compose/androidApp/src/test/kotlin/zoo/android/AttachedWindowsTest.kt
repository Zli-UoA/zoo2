package zoo.android

import android.net.ConnectivityManager
import org.robolectric.RuntimeEnvironment
import kotlin.test.*
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [26, 35], manifest = Config.NONE)
class AttachedWindowsTest {
    @Test
    @Config(sdk = [35], manifest = Config.NONE)
    fun onlyAttachedWindowsOwnOneDefaultNetworkCallback() {
        val app = RuntimeEnvironment.getApplication()
        val manager = shadowOf(app.getSystemService(ConnectivityManager::class.java))
        val before = manager.networkCallbacks.size
        val sessions = AndroidSessions(app)
        fun window() = testActivityActions(android.app.Activity())
        val main = window()
        val conversation = window()
        assertEquals(before, manager.networkCallbacks.size)
        sessions.attach(main, calls = true)
        sessions.attach(conversation, calls = false)
        assertEquals(before + 1, manager.networkCallbacks.size)
        sessions.detach(main)
        assertEquals(before + 1, manager.networkCallbacks.size)
        sessions.detach(conversation)
        assertEquals(before, manager.networkCallbacks.size)
    }
}
