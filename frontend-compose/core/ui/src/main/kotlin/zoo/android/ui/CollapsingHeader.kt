package zoo.android.ui

import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.core.animateFloat
import androidx.compose.animation.core.spring
import androidx.compose.animation.core.tween
import androidx.compose.animation.core.updateTransition
import androidx.compose.animation.slideInVertically
import androidx.compose.animation.slideOutVertically
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clipToBounds
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.input.nestedscroll.NestedScrollConnection
import androidx.compose.ui.input.nestedscroll.NestedScrollSource
import androidx.compose.ui.input.nestedscroll.nestedScroll
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.layout.SubcomposeLayout
import androidx.compose.ui.layout.onSizeChanged
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.IntOffset
import androidx.compose.ui.unit.dp

class CollapsingHeaderState {
    var height by mutableIntStateOf(0)
    var visible by mutableStateOf(true)
}

@Composable
fun CollapsingHeader(
    header: @Composable () -> Unit,
    forceVisible: Boolean = false,
    sharedState: CollapsingHeaderState? = null,
    motionMillis: Int? = null,
    bodyModifier: @Composable (Dp, State<Float>) -> Modifier = { _, _ -> Modifier },
    content: @Composable ColumnScope.(Dp, Boolean) -> Unit,
) {
    val density = LocalDensity.current
    val threshold = with(density) { 20.dp.toPx() }
    val heightState = rememberSaveable { mutableIntStateOf(0) }
    val visibleState = rememberSaveable { mutableStateOf(true) }
    fun setVisible(value: Boolean) {
        if (sharedState == null) visibleState.value = value else sharedState.visible = value
    }
    LaunchedEffect(forceVisible) { if (forceVisible) setVisible(true) }
    val scroll = remember(threshold, sharedState, forceVisible) {
        object : NestedScrollConnection {
            private var distance = 0f
            override fun onPostScroll(consumed: Offset, available: Offset, source: NestedScrollSource): Offset {
                if (!forceVisible && source == NestedScrollSource.UserInput) {
                    val delta = if (consumed.y == 0f) available.y.coerceAtLeast(0f) else consumed.y
                    if (delta != 0f) {
                        if (distance * delta < 0) distance = 0f
                        distance += delta
                        if (distance <= -threshold || distance >= threshold) {
                            setVisible(distance > 0)
                            distance = 0f
                        }
                    }
                }
                return Offset.Zero
            }
        }
    }
    val shown = (sharedState?.visible ?: visibleState.value) || forceVisible
    val transition = updateTransition(shown, label = "Collapsing header")
    val animatedCoverage = transition.animateFloat(transitionSpec = { tween(motionMillis ?: 0) },
        label = "Header coverage") { if (it) 1f else 0f }
    val coverage = if (motionMillis == null) rememberUpdatedState(if (shown) 1f else 0f) else animatedCoverage
    val reportHeader = LocalHeaderCoverage.current
    if (LocalPageActive.current) SideEffect { reportHeader(coverage) }
    // 先にヘッダーを測り、同じフレームで一覧の余白とスクロール位置を決める。
    SubcomposeLayout(Modifier.fillMaxSize().clipToBounds().nestedScroll(scroll)) { constraints ->
        val bar = subcompose("header") {
            Box {
                val slide = if (motionMillis == null) spring(visibilityThreshold = IntOffset(1, 1)) else tween(motionMillis)
                transition.AnimatedVisibility(
                    visible = { it },
                    enter = slideInVertically(slide) { -it },
                    exit = slideOutVertically(slide) { -it },
                ) {
                    Box(Modifier.onSizeChanged {
                        if (sharedState == null) heightState.intValue = it.height else sharedState.height = it.height
                    }.pointerInput(Unit) { detectTapGestures {} }) { header() }
                }
            }
        }.single().measure(constraints.copy(minWidth = 0, minHeight = 0))
        // 非表示の間も余白を維持し、読み進めた位置をずらさない。
        val height = (if (shown) bar.height else sharedState?.height ?: heightState.intValue).toDp()
        val body = subcompose("content") {
            Column(Modifier.fillMaxSize().then(bodyModifier(height, coverage))) { content(height, shown) }
        }.single().measure(constraints)
        layout(body.width, body.height) {
            body.placeRelative(0, 0)
            bar.placeRelative(0, 0)
        }
    }
}
