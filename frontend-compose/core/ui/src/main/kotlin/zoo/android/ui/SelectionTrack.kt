package zoo.android.ui

import androidx.compose.animation.animateColorAsState
import androidx.compose.animation.animateContentSize
import androidx.compose.animation.core.LinearOutSlowInEasing
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.tween
import androidx.compose.foundation.background
import androidx.compose.foundation.gestures.awaitEachGesture
import androidx.compose.foundation.gestures.awaitFirstDown
import androidx.compose.foundation.gestures.awaitHorizontalTouchSlopOrCancellation
import androidx.compose.foundation.gestures.horizontalDrag
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyItemScope
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.input.pointer.positionChange
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalLayoutDirection
import androidx.compose.ui.unit.LayoutDirection
import kotlin.math.abs

// 一つの表示面で内容を交換する。前のフィードや WebView を裏で動かさない。
@Composable
fun Modifier.selectionSlide(index: Int, reducedMotion: Boolean = LocalReducedMotion.current): Modifier {
    if (reducedMotion || index < 0) return this
    val direction = if (LocalLayoutDirection.current == LayoutDirection.Ltr) 1 else -1
    val position = animateFloatAsState(index.toFloat(),
        tween(SelectionTrackDesign.motionMillis, easing = LinearOutSlowInEasing), label = "Selection slide")
    return graphicsLayer {
        val distance = (index - position.value).coerceIn(-1f, 1f) * SelectionTrackDesign.travelFraction
        translationX = size.width * direction * distance
    }
}

// 選択で変わる高さだけを補間する。キーボードの動きに二重に追従しない。
@OptIn(ExperimentalLayoutApi::class)
@Composable
fun Modifier.selectionSize(): Modifier =
    if (LocalReducedMotion.current || WindowInsets.isImeVisible) this
    else animateContentSize(tween(SelectionTrackDesign.motionMillis))

// 選択・既読の意味はすぐに切り替え、行の背景色だけを描画時に補間する。
@Composable
fun Modifier.selectionBackground(selected: Boolean, tint: Color, base: Color = tint.copy(alpha = 0f)): Modifier {
    val target = if (selected) tint else base
    if (LocalReducedMotion.current || !LocalPageActive.current) return background(target)
    val fill = animateColorAsState(target, tween(SelectionTrackDesign.motionMillis), label = "Selection")
    return drawBehind {
        val color = fill.value
        if (color.alpha > 0f) drawRect(color)
    }
}

// 選択・折りたたみでは残った行だけを動かす。除外された行は画面に残さない。
fun LazyItemScope.selectionPlacement(reducedMotion: Boolean): Modifier =
    if (reducedMotion) Modifier else Modifier.animateItem(
        fadeInSpec = null, placementSpec = tween(SelectionTrackDesign.motionMillis), fadeOutSpec = null,
    )

@Composable
fun <T> Modifier.swipeSelection(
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
