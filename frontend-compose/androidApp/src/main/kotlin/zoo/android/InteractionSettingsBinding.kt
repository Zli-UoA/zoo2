package zoo.android

import zoo.android.ui.AndroidInteractionSettings
import zoo.android.ui.AndroidUiAction

internal class InteractionSettingsBinding(private val platform: AndroidPlatform) {
    fun snapshot(): AndroidInteractionSettings = with(platform.env) {
        AndroidInteractionSettings(swipeReply, operationHaptics, reducedMotion)
    }

    fun dispatch(action: AndroidUiAction.Toggle): Boolean {
        when (action.id) {
            "swipe" -> if (platform.env.swipeReply != action.value) platform.action("toggleSwipeReply")
            "haptics" -> if (platform.env.operationHaptics != action.value) platform.action("toggleOperationHaptics")
            "home-visible" -> if (platform.env.homeVisible != action.value) platform.action("toggleHomeVisible")
            else -> return false
        }
        return true
    }
}
