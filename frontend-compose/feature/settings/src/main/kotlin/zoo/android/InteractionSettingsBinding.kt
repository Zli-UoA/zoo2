package zoo.android

import zoo.android.ui.AndroidInteractionSettings
import zoo.android.ui.AndroidUiAction

class InteractionSettingsBinding(private val platform: ScreenPlatform) {
    fun snapshot(windowReducedMotion: Boolean = platform.env.reducedMotion): AndroidInteractionSettings = with(platform.env) {
        AndroidInteractionSettings(swipeReply, operationHaptics, windowReducedMotion)
    }

    fun dispatch(action: AndroidUiAction.Toggle): Boolean {
        when (action.id) {
            "swipe" -> if (platform.env.swipeReply != action.value) platform.action("toggleSwipeReply")
            "haptics" -> if (platform.env.operationHaptics != action.value) platform.action("toggleOperationHaptics")
            else -> return false
        }
        return true
    }
}
