package zoo.android.ui

import androidx.compose.foundation.gestures.awaitEachGesture
import androidx.compose.foundation.gestures.awaitFirstDown
import androidx.compose.foundation.gestures.awaitHorizontalTouchSlopOrCancellation
import androidx.compose.foundation.gestures.horizontalDrag
import androidx.compose.foundation.layout.*
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.ui.Modifier
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.input.pointer.positionChange
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalLayoutDirection
import androidx.compose.ui.unit.LayoutDirection
import kotlin.math.abs

@Composable
internal fun <T> Modifier.swipeSelection(
    options: List<T>,
    selected: T,
    onSelect: (T) -> Unit,
): Modifier {
    val index = options.indexOf(selected)
    if (index < 0 || options.size < 2 || !LocalPageInteractive.current) return this
    val direction = LocalLayoutDirection.current
    val density = LocalDensity.current
    val gestures = WindowInsets.systemGestures
    val reserve = with(density) { SelectionTrackDesign.backEdge.roundToPx() }
    val left = maxOf(gestures.getLeft(density, direction), reserve)
    val right = maxOf(gestures.getRight(density, direction), reserve)
    val select by rememberUpdatedState(onSelect)
    return pointerInput(options, index, direction, left, right) {
        val distance = SelectionTrackDesign.swipeDistance.toPx()
        val forward = if (direction == LayoutDirection.Ltr) -1 else 1
        awaitEachGesture {
            val down = awaitFirstDown(requireUnconsumed = false)
            val awayFromBackEdge = down.position.x >= left && down.position.x < size.width - right
            var drag = 0f
            // 子のスクロールや画像操作が先に触点を取った場合は確定しない。
            val start = awaitHorizontalTouchSlopOrCancellation(down.id) { change, overSlop ->
                drag = overSlop
                change.consume()
            } ?: return@awaitEachGesture
            val released = horizontalDrag(start.id) { change ->
                drag += change.positionChange().x
                change.consume()
            }
            // OS が戻る操作を引き取らなかった端のドラッグも、投稿のタップには変換しない。
            if (released && awayFromBackEdge && abs(drag) >= distance) {
                val next = index + if (drag * forward > 0) 1 else -1
                options.getOrNull(next)?.let(select)
            }
        }
    }
}
