package zoo.android

import android.app.Activity
import android.net.Uri
import androidx.compose.runtime.staticCompositionLocalOf

/** Only attached windows can handle device UI. A conversation-only window cannot own the camera. */
internal class ActivityActions(
    val activity: Activity,
    val chooseFiles: suspend (Boolean) -> List<Uri>,
    val requestRecentPhotos: suspend () -> Unit,
    val confirmUnbackedKeys: suspend (Int) -> Boolean,
    val saveFile: suspend (ByteArray, String, String) -> Unit,
    val preparePhone: suspend () -> Unit,
    val prepareCamera: suspend () -> Unit,
) {
    var navigation = NavigationHistory()
    var reauth: AndroidReauth? = null
    var passkey: zoo.crypto.UnlockMethod.Passkey? = null

    fun protectScreen(): () -> Unit {
        val flag = android.view.WindowManager.LayoutParams.FLAG_SECURE
        val alreadyProtected = activity.window.attributes.flags and flag != 0
        if (!alreadyProtected) activity.window.addFlags(flag)
        return { if (!alreadyProtected) activity.window.clearFlags(flag) }
    }
}

internal val LocalActivityActions = staticCompositionLocalOf<ActivityActions?> { null }

/** Main thread only. Keep the most recently resumed window last. */
internal class SessionScreens<S : Any>(private val onLastDetach: () -> Unit = {}) {
    private class Window(val calls: Boolean, var visible: Boolean = false)
    private val windows = linkedMapOf<S, Window>()

    val visible get() = windows.values.any { it.visible }
    val current get() = windows.entries.lastOrNull { it.value.visible }?.key ?: windows.keys.lastOrNull()
    val callScreen get() = windows.entries.lastOrNull { it.value.calls && it.value.visible }?.key
    val empty get() = windows.isEmpty()
    fun onlyVisible(screen: S) = windows.none { (other, window) -> other !== screen && window.visible }

    /** Keep only the registration, never the Activity. Reattaching creates a new registration. */
    fun bind(screen: S): () -> S {
        val window = windows.getValue(screen)
        return {
            windows.entries.firstOrNull { it.value === window }?.key
                ?: throw kotlinx.coroutines.CancellationException("Screen detached")
        }
    }

    fun attach(screen: S, calls: Boolean) {
        windows[screen] = Window(calls)
    }

    fun update(screen: S, visible: Boolean, resumed: Boolean) {
        val window = windows[screen] ?: return
        window.visible = visible
        if (resumed) {
            windows.remove(screen)
            windows[screen] = window
        }
    }

    fun detach(screen: S) {
        if (windows.remove(screen) != null && windows.isEmpty()) onLastDetach()
    }
}
