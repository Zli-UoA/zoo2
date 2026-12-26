package zoo.android

import androidx.activity.BackEventCompat
import androidx.activity.compose.BackHandler
import androidx.activity.compose.PredictiveBackHandler
import androidx.compose.animation.core.tween
import androidx.compose.runtime.*
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.launch
import zoo.android.ui.BackMotion
import zoo.android.ui.BackGesture

/** 履歴を動かすのは最後のイベントを受け取ったときだけ。中断時は表示だけを戻す。 */
@Composable
internal fun ScreenBackHandler(
    navigation: NavigationHistory,
    overlay: String?,
    unreadWindow: Boolean,
    interceptBack: Boolean,
    reducedMotion: Boolean,
    back: () -> Unit,
): BackGesture {
    val scope = rememberCoroutineScope()
    val gesture = remember(navigation) { BackGesture() }
    val enabled = !interceptBack && (navigation.canGoBack || navigation.thread != null || overlay != null || unreadWindow)
    // 通知などでスワイプ中に画面が切り替わったら、新しい画面には戻る操作を適用しない。
    val destination by rememberUpdatedState(
        remember(navigation, navigation.revision, navigation.thread, overlay, unreadWindow, enabled) { Any() }
    )
    val currentBack by rememberUpdatedState(back)
    PredictiveBackHandler(enabled) { events ->
        val start = destination
        try {
            events.collect { event ->
                if (!reducedMotion && start === destination) {
                    val sign = if (event.swipeEdge == BackEventCompat.EDGE_RIGHT) -1 else 1
                    gesture.progress.snapTo(sign * event.progress)
                }
            }
        } catch (cancelled: CancellationException) {
            scope.launch { gesture.progress.animateTo(0f, tween(BackMotion.cancelMillis)) }
            throw cancelled
        }
        val moved = gesture.active
        gesture.progress.snapTo(0f)
        if (start === destination && enabled) {
            gesture.committed = moved
            currentBack()
        }
    }
    BackHandler(interceptBack) { back() }
    return gesture
}
