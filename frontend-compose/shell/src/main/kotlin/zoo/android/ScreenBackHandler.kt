package zoo.android

import android.os.Build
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
    verifying: Boolean = false,
    feedRevision: Int = 0,
    back: () -> Unit,
): BackGesture {
    val scope = rememberCoroutineScope()
    // 認証が途中で始まったら、開始済みのコールバックからプレビューと確定先を切り離す。
    val gesture = remember(navigation, verifying) { BackGesture() }
    val enabled = !verifying && !interceptBack && (navigation.canGoBack || navigation.thread != null || overlay != null)
    // 通知などでスワイプ中に画面が切り替わったら、新しい画面には戻る操作を適用しない。
    val start = remember(gesture, navigation.revision, navigation.thread, overlay, unreadWindow, enabled, feedRevision) { Any() }
    val destination by rememberUpdatedState(start)
    val currentBack by rememberUpdatedState(back)
    val motionDisabled by rememberUpdatedState(reducedMotion)
    LaunchedEffect(start, reducedMotion) {
        if (gesture.active) gesture.progress.snapTo(0f)
    }
    PredictiveBackHandler(enabled) { events ->
        try {
            events.collect { event ->
                if (!motionDisabled && start === destination) {
                    val sign = if (event.swipeEdge == BackEventCompat.EDGE_RIGHT) -1 else 1
                    gesture.progress.snapTo(sign * event.progress)
                }
            }
        } catch (cancelled: CancellationException) {
            if (start === destination && gesture.active) {
                scope.launch { gesture.progress.animateTo(0f, tween(BackMotion.cancelMillis)) }
            }
            throw cancelled
        }
        if (start === destination && enabled) {
            if (!motionDisabled) gesture.release()
            currentBack()
        }
        gesture.progress.snapTo(0f)
    }
    // Android 11 まではルートで OS に任せると Activity が終了し、通話も切れてしまう。
    val keepTask = Build.VERSION.SDK_INT <= Build.VERSION_CODES.R && !enabled
    BackHandler(!verifying && (interceptBack || keepTask)) { back() }
    return gesture
}
