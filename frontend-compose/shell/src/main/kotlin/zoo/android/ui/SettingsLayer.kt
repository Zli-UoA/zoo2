package zoo.android.ui

import androidx.compose.animation.core.EaseInOutSine
import androidx.compose.animation.core.LinearOutSlowInEasing
import androidx.compose.animation.core.animateFloat
import androidx.compose.animation.core.snap
import androidx.compose.animation.core.tween
import androidx.compose.animation.core.updateTransition
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.SideEffect
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.LocalSaveableStateRegistry
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.platform.LocalLayoutDirection
import androidx.compose.ui.unit.LayoutDirection
import androidx.compose.ui.util.lerp
import androidx.compose.ui.zIndex
import zoo.android.SettingsVisit
import kotlin.math.abs
import kotlin.math.sign

/** 専用の画面を持つ設定でも、カテゴリの上で子だけを動かす。 */
@Composable
internal fun SettingsLayer(
    destination: SettingsVisit?, overlay: String?, gesture: BackGesture, reduced: Boolean, dark: Boolean, language: String,
    positions: Map<String, SettingsPosition>, parent: (String?) -> AndroidScreen,
    content: @Composable (SettingsVisit, Boolean) -> Unit,
) {
    val transition = updateTransition(destination, label = "Settings child")
    val active = destination != null
    val released = remember(destination) { if (active || reduced) 0f else gesture.releasedProgress }
    val progress = transition.animateFloat(transitionSpec = {
        when {
            reduced -> snap()
            active -> tween(BackMotion.openMillis, easing = EaseInOutSine)
            else -> tween(BackMotion.closeMillis, easing = LinearOutSlowInEasing)
        }
    }, label = "Settings cover") { if (it == null) 0f else 1f }
    val visit = destination ?: transition.currentState ?: return
    val id = visit.page ?: return
    val category = settingsParent(id)
    // 別のタブ、権限失効、暗号化の復旧キーは、退出中の描画にも残さない。
    if (!active && (reduced || overlay != category || id == "encryption")) return
    val direction = if (LocalLayoutDirection.current == LayoutDirection.Ltr) 1f else -1f
    val preview = active && !reduced && (gesture.active || transition.isRunning || transition.currentState != visit)
    Box(Modifier.fillMaxSize().zIndex(1f)) {
        if (preview) {
            val screen = parent(category)
            SideEffect { gesture.previewing(screen) }
            CompositionLocalProvider(LocalPageActive provides false, LocalPageInteractive provides false,
                LocalSaveableStateRegistry provides null) {
                Box(inactivePage) {
                    AndroidShell(if (screen is AndroidScreen.Settings) TopPage.Settings else null, dark, {}, language,
                        section = TopPage.Settings, settingsSurface = true) { colors ->
                        val position = positions[screen.routeKey()]
                        when (screen) {
                            is AndroidScreen.Settings -> SettingsPage(screen.groups, colors, {}, { _, _ -> }, position = position)
                            is AndroidScreen.SettingsDetail -> SettingsPage(screen.groups, colors, {}, { _, _ -> },
                                screen.title, {}, scopeNote = screen.scopeNote, position = position)
                            else -> Unit
                        }
                    }
                }
            }
        }
        if (preview || !active) Box(Modifier.matchParentSize().drawBehind {
            val drag = if (active) gesture.progress.value else released
            drawRect(Color.Black, alpha = BackMotion.previewScrim * progress.value * (1f - abs(drag)))
        })
        val motion = if (reduced) Modifier else Modifier.graphicsLayer {
            val drag = if (active) gesture.progress.value else released
            val end = if (released == 0f) direction else sign(released)
            translationX = size.width * lerp(end, drag * BackMotion.travelFraction, progress.value)
        }
        CompositionLocalProvider(LocalPageActive provides active, LocalPageInteractive provides active) {
            Box(if (active) motion else motion.then(inactivePage)) { content(visit, active) }
        }
    }
}
