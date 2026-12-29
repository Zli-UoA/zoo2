package zoo.android.ui

import androidx.compose.foundation.ScrollState
import androidx.compose.foundation.background
import androidx.compose.foundation.focusable
import androidx.compose.foundation.gestures.awaitEachGesture
import androidx.compose.foundation.gestures.awaitFirstDown
import androidx.compose.foundation.gestures.awaitVerticalTouchSlopOrCancellation
import androidx.compose.foundation.gestures.scrollBy
import androidx.compose.foundation.gestures.verticalDrag
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material3.Text
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.ui.geometry.Rect
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.input.key.*
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.layout.LayoutCoordinates
import androidx.compose.ui.layout.onGloballyPositioned
import androidx.compose.ui.layout.positionInRoot
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.semantics.CustomAccessibilityAction
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.customActions
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.sp
import androidx.compose.ui.zIndex

@Composable
fun NavigationTabSettings(colors: AndroidColors, scroll: ScrollState, viewport: Rect?, save: (NavigationTabs) -> Unit) {
    val tabs = LocalNavigationTabs.current
    val centers = remember { mutableStateMapOf<TopPage, Float>() }
    var preview by remember { mutableStateOf<NavigationTabs?>(null) }
    var draggedPage by remember { mutableStateOf<TopPage?>(null) }
    var pointerY by remember { mutableFloatStateOf(0f) }
    var grabOffset by remember { mutableFloatStateOf(0f) }
    val pages = (preview ?: tabs).order

    fun previewAtPointer() {
        val page = draggedPage ?: return
        val current = preview ?: return
        // Several pointer events can arrive before Compose places the reordered rows.
        val placedOrder = current.order.sortedBy { centers[it] ?: Float.POSITIVE_INFINITY }
        val index = placedOrder.indexOf(page)
        val center = pointerY - grabOffset
        val above = placedOrder.take(index).indexOfFirst { center < (centers[it] ?: Float.NEGATIVE_INFINITY) }
        val below = placedOrder.indexOfLast { center > (centers[it] ?: Float.POSITIVE_INFINITY) }
        val destination = when {
            above >= 0 -> above
            below > index -> below
            else -> index
        }
        preview = current.copy(order = placedOrder).move(page, destination - index)
    }

    val currentViewport by rememberUpdatedState(viewport)
    val edge = with(LocalDensity.current) { AndroidControlSize.target.toPx() }
    val speed = with(LocalDensity.current) { SettingsDesign.reorderScrollPerSecond.toPx() }
    LaunchedEffect(draggedPage, scroll, edge, speed) {
        if (draggedPage == null) return@LaunchedEffect
        var previous = withFrameNanos { it }
        while (draggedPage != null) {
            // リフレッシュレートによって並び替えの速さを変えず、停止後の大きな飛びも防ぐ。
            val now = withFrameNanos { it }
            val seconds = (now - previous).coerceAtMost(SettingsDesign.reorderMaxFrameMillis * 1_000_000L) / 1_000_000_000f
            previous = now
            val bounds = currentViewport ?: continue
            val margin = minOf(edge, bounds.height / 4)
            if (margin <= 0f) continue
            val velocity = when {
                pointerY < bounds.top + margin -> (pointerY - bounds.top - margin) / margin
                pointerY > bounds.bottom - margin -> (pointerY - bounds.bottom + margin) / margin
                else -> 0f
            }
            if (velocity != 0f) {
                previewAtPointer()
                val order = preview?.order ?: continue
                val edgePage = if (velocity < 0f) order.first() else order.last()
                if (draggedPage != edgePage) scroll.scrollBy(velocity.coerceIn(-1f, 1f) * speed * seconds)
            }
        }
    }

    Text(androidLabel("androidTabs.reorderHint", "ハンドルを上下にドラッグして並べ替えます。"),
        Modifier.padding(start = SettingsDesign.inset, end = SettingsDesign.inset),
        color = colors.secondary, fontSize = 13.sp)

    SettingsSegments(pages.size + 1, colors.settingsSurface, itemKey = { pages.getOrElse(it) { TopPage.Settings } }) { index, segment ->
        if (index == pages.size) {
            LabeledRow(androidLabel(TopPage.Settings.translationKey, TopPage.Settings.title),
                androidLabel("androidTabs.fixed", "常に末尾に表示"), colors,
                segment, titleWeight = AndroidWeights.label,
                leading = { Spacer(Modifier.size(AndroidControlSize.target)) })
        } else {
            val page = pages[index]
            val label = androidLabel(page.translationKey, page.title)
            Box(Modifier.zIndex(if (draggedPage == page) 1f else 0f)
                .onGloballyPositioned { centers[page] = it.positionInRoot().y + it.size.height / 2f }) {
                LabeledRow(label, null, colors, Modifier.graphicsLayer {
                    if (draggedPage == page) {
                        val first = centers.values.minOrNull() ?: 0f
                        val last = centers.values.maxOrNull() ?: first
                        translationY = (pointerY - grabOffset).coerceIn(first, last) - (centers[page] ?: first)
                    } else translationY = 0f
                }.then(segment), titleWeight = AndroidWeights.label, leading = {
                    NavigationDragHandle(label, colors, draggedPage == page, index > 0, index < pages.lastIndex,
                        move = { if (draggedPage == null) save(tabs.move(page, it)) },
                        start = { y ->
                            val center = centers[page]
                            if (draggedPage == null && center != null) {
                                pointerY = y
                                grabOffset = y - center
                                preview = tabs
                                draggedPage = page
                            }
                        },
                        drag = { y ->
                            if (draggedPage == page) {
                                pointerY = y
                                previewAtPointer()
                            }
                        },
                        finish = { dropped ->
                            if (draggedPage == page) {
                                // 最後の自動スクロールで指の下に移った行も含めて確定する。
                                if (dropped) previewAtPointer()
                                val order = preview?.order ?: tabs.order
                                draggedPage = null
                                preview = null
                                if (dropped && order != tabs.order) save(tabs.copy(order = order))
                            }
                        })
                }) {
                    SettingsSwitch(page !in tabs.hidden, { save(tabs.toggle(page)) },
                        Modifier.semantics { contentDescription = label })
                }
            }
        }
    }
    val visible = tabs.visible()
    SettingsGroupColumn(
        SettingsGroup(androidLabel("androidTabs.start", "起動時に開くタブ"), visible.map { page ->
            SettingsEntry.Choice(page.name, androidLabel(page.translationKey, page.title), page == tabs.initial())
        }),
        colors,
        open = { name -> save(tabs.copy(start = visible.first { it.name == name })) },
        toggle = { _, _ -> },
    )
}

@Composable
private fun NavigationDragHandle(
    label: String,
    colors: AndroidColors,
    dragging: Boolean,
    canMoveUp: Boolean,
    canMoveDown: Boolean,
    move: (Int) -> Unit,
    start: (Float) -> Unit,
    drag: (Float) -> Unit,
    finish: (Boolean) -> Unit,
) {
    val handleLabel = androidLabel("androidTabs.reorder", "$label の並べ替え", "title" to label)
    val up = androidLabel("androidTabs.up", "$label を上へ移動", "title" to label)
    val down = androidLabel("androidTabs.down", "$label を下へ移動", "title" to label)
    var focused by remember { mutableStateOf(false) }
    var coordinates by remember { mutableStateOf<LayoutCoordinates?>(null) }
    val onStart by rememberUpdatedState(start)
    val onDrag by rememberUpdatedState(drag)
    val onFinish by rememberUpdatedState(finish)
    Box(
        Modifier.size(AndroidControlSize.target)
            .then(if (focused || dragging) Modifier.background(colors.settingsIconSurface, CircleShape) else Modifier)
            .onGloballyPositioned { coordinates = it }
            .pointerInput(Unit) {
                awaitEachGesture {
                    val down = awaitFirstDown(requireUnconsumed = false)
                    val layout = coordinates?.takeIf { it.isAttached } ?: return@awaitEachGesture
                    val origin = layout.localToRoot(down.position).y
                    val firstDrag = awaitVerticalTouchSlopOrCancellation(down.id) { change, _ ->
                        change.consume()
                    } ?: return@awaitEachGesture
                    onStart(origin)
                    var dropped = false
                    try {
                        onDrag(layout.localToRoot(firstDrag.position).y)
                        dropped = verticalDrag(firstDrag.id) { change ->
                            change.consume()
                            coordinates?.takeIf { it.isAttached }?.let { onDrag(it.localToRoot(change.position).y) }
                        }
                    } finally {
                        onFinish(dropped)
                    }
                }
            }
            .onKeyEvent { event ->
                if (!event.isShiftPressed || event.isCtrlPressed || event.isAltPressed || event.isMetaPressed ||
                    event.type != KeyEventType.KeyDown
                ) return@onKeyEvent false
                val offset = when (event.key) {
                    Key.DirectionUp -> if (canMoveUp) -1 else return@onKeyEvent false
                    Key.DirectionDown -> if (canMoveDown) 1 else return@onKeyEvent false
                    else -> return@onKeyEvent false
                }
                move(offset)
                true
            }
            .onFocusChanged { focused = it.isFocused }
            .focusable()
            .semantics {
                contentDescription = handleLabel
                customActions = buildList {
                    if (canMoveUp) add(CustomAccessibilityAction(up) { move(-1); true })
                    if (canMoveDown) add(CustomAccessibilityAction(down) { move(1); true })
                }
            },
        contentAlignment = Alignment.Center,
    ) { UiGlyph(UiIcon.DragIndicator, colors.secondary) }
}
