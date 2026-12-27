package zoo.android.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.gestures.awaitEachGesture
import androidx.compose.foundation.gestures.awaitFirstDown
import androidx.compose.foundation.gestures.awaitHorizontalTouchSlopOrCancellation
import androidx.compose.foundation.gestures.horizontalDrag
import androidx.compose.foundation.layout.*
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.LocalTextStyle
import androidx.compose.material3.PrimaryTabRow
import androidx.compose.material3.Tab
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.zIndex
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.input.pointer.positionChange
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalLayoutDirection
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.text.style.LineBreak
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.LayoutDirection
import androidx.compose.ui.unit.TextUnit
import kotlin.math.abs

internal data class TrackOption<T>(
    val value: T,
    val label: String,
    val tag: String,
)

@OptIn(ExperimentalMaterial3Api::class)
@Composable
internal fun <T> SelectionTrack(
    options: List<TrackOption<T>>,
    selected: T,
    colors: AndroidColors,
    reducedMotion: Boolean,
    onSelect: (T) -> Unit,
) {
    val design = SelectionTrackDesign
    val selectedIndex = options.indexOfFirst { it.value == selected }
    PrimaryTabRow(
        selectedTabIndex = selectedIndex.coerceAtLeast(0),
        modifier = Modifier.padding(start = design.inset, end = design.inset, top = design.topGap, bottom = design.bottomGap)
            .widthIn(max = design.maxWidth).fillMaxWidth().clip(design.trackShape),
        containerColor = colors.inputSurface,
        divider = {},
        indicator = {
            if (selectedIndex >= 0 && !reducedMotion) Box(
                Modifier.zIndex(-1f).tabIndicatorOffset(selectedIndex, matchContentSize = false)
                    .fillMaxHeight().padding(design.padding).background(colors.inputBoundary, design.selectedShape),
            )
        },
    ) {
        options.forEach { option ->
            val active = option.value == selected
            Tab(
                selected = active,
                onClick = { onSelect(option.value) },
                modifier = Modifier.testTag(option.tag).heightIn(min = AndroidControlSize.target),
                selectedContentColor = colors.foreground,
                unselectedContentColor = colors.secondary,
            ) {
                Box(
                    Modifier.fillMaxWidth().padding(design.padding)
                        .background(if (active && reducedMotion) colors.inputBoundary else Color.Transparent, design.selectedShape),
                    contentAlignment = androidx.compose.ui.Alignment.Center,
                ) {
                    Text(option.label, Modifier.fillMaxWidth().padding(vertical = design.padding),
                        style = LocalTextStyle.current.copy(lineBreak = LineBreak.Heading, letterSpacing = TextUnit.Unspecified),
                        fontSize = design.labelSize, lineHeight = design.labelLineHeight,
                        fontWeight = if (active) AndroidWeights.emphasis else AndroidWeights.label,
                        textAlign = TextAlign.Center)
                }
            }
        }
    }
}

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
