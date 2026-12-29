package zoo.android.ui

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.text.TextAutoSize
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Badge
import androidx.compose.material3.BadgedBox
import androidx.compose.material3.NavigationDrawerItem
import androidx.compose.material3.NavigationDrawerItemDefaults
import androidx.compose.material3.LocalContentColor
import androidx.compose.material3.LocalTextStyle
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.ShortNavigationBar
import androidx.compose.material3.ShortNavigationBarArrangement
import androidx.compose.material3.ShortNavigationBarItem
import androidx.compose.material3.ShortNavigationBarItemDefaults
import androidx.compose.material3.Text
import androidx.compose.material3.WideNavigationRail
import androidx.compose.material3.WideNavigationRailDefaults
import androidx.compose.material3.WideNavigationRailItem
import androidx.compose.material3.WideNavigationRailItemDefaults
import androidx.compose.material3.WideNavigationRailValue
import androidx.compose.material3.rememberWideNavigationRailState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.MutableState
import androidx.compose.runtime.key
import androidx.compose.runtime.saveable.LocalSaveableStateRegistry
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.runtime.State
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.layout.positionInRoot
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalLayoutDirection
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.rememberTextMeasurer
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Density
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.LayoutDirection
import androidx.compose.ui.unit.dp
import kotlin.math.abs

class TabMotion(val selected: TopPage, val target: Int, val position: State<Float>) {
    fun remaining() = (target - position.value).coerceIn(-1f, 1f)
}

val LocalTabMotion = staticCompositionLocalOf<TabMotion?> { null }

@Composable
fun AppNavigationBar(selected: TopPage, colors: AndroidColors, onSelect: (TopPage) -> Unit) {
    val pages = navigationPages()
    val motion = LocalTabMotion.current?.takeIf { it.selected == selected }
    val icon = rememberMotionOrigin()
    val bar = rememberMotionOrigin()
    val rtl = LocalLayoutDirection.current == LayoutDirection.Rtl
    val indicator = if (motion == null) Modifier else bar.modifier.drawBehind {
        drawRect(colors.quietSurface)
        val iconCoordinates = icon.coordinates?.takeIf { it.isAttached } ?: return@drawBehind
        val barCoordinates = bar.coordinates?.takeIf { it.isAttached } ?: return@drawBehind
        val centerY = iconCoordinates.positionInRoot().y - barCoordinates.positionInRoot().y + iconCoordinates.size.height / 2f
        val fraction = (motion.position.value + .5f) / pages.size
        val centerX = size.width * if (rtl) 1f - fraction else fraction
        val height = ExpressiveMotionDesign.tabIndicatorHeight.toPx()
        val width = (ExpressiveMotionDesign.tabIndicatorWidth.toPx() +
            ExpressiveMotionDesign.tabIndicatorStretch.toPx() * abs(motion.remaining())).coerceAtMost(size.width / pages.size)
        drawRoundRect(colors.headerLight, Offset(centerX - width / 2f, centerY - height / 2f),
            Size(width, height), CornerRadius(height / 2f))
    }
    ShortNavigationBar(
        // 親の最大幅を利用する。最小幅も固定すると 1.4.0 の各項目がバーと同じ幅になる。
        modifier = indicator.testTag("navigation-bar"),
        containerColor = if (motion == null) colors.quietSurface else Color.Transparent,
        arrangement = ShortNavigationBarArrangement.EqualWeight,
        // AndroidShell がコンテンツとナビに共通の safeDrawing を適用する。
        windowInsets = WindowInsets(0, 0, 0, 0),
    ) {
        val itemColors = ShortNavigationBarItemDefaults.colors(
            selectedIconColor = colors.foreground,
            selectedTextColor = colors.foreground,
            unselectedTextColor = colors.secondary,
            selectedIndicatorColor = if (motion == null) colors.headerLight else Color.Transparent,
            unselectedIconColor = colors.secondary,
        )
        for (page in pages) key(page) {
            val title = androidLabel(page.translationKey, page.title)
            ShortNavigationBarItem(
                selected = page == selected,
                onClick = { onSelect(page) },
                icon = {
                    Box(if (page == pages.first()) icon.modifier else Modifier) { NavigationIcon(page, colors) }
                },
                label = {
                    // 読み上げは項目の名前と通知件数にまとめ、表示用の文字を重ねて読ませない。
                    Box(Modifier.clearAndSetSemantics { }) {
                        Text(title, Modifier.testTag("navigation-label-${page.name}"),
                            style = MaterialTheme.typography.labelMedium.copy(localeList = LocalTextStyle.current.localeList),
                            autoSize = TextAutoSize.StepBased(
                                minFontSize = NavigationBarDesign.minimumLabel,
                                maxFontSize = MaterialTheme.typography.labelMedium.fontSize,
                            ),
                            maxLines = 1, overflow = TextOverflow.Ellipsis)
                    }
                },
                modifier = Modifier.semantics { contentDescription = title },
                colors = itemColors,
            )
        }
    }
}

// null は画面幅に応じる初期状態。ユーザーの選択はルートやウィンドウ幅をまたいで共有する。
val LocalNavigationRailPreference = staticCompositionLocalOf<MutableState<Boolean?>?> { null }

val LocalNavigationRailTargetWidth = staticCompositionLocalOf { 0.dp }

@Composable
private fun expandedRailLabelStyle() =
    MaterialTheme.typography.labelLarge.copy(localeList = LocalTextStyle.current.localeList)

@Composable
internal fun navigationRailExpandedWidth(availableWidth: Dp): Dp {
    val style = expandedRailLabelStyle()
    val measurer = rememberTextMeasurer()
    val labelWidth = navigationPages().maxOf { page ->
        measurer.measure(androidLabel(page.translationKey, page.title), style, maxLines = 1).size.width
    }
    val desired = with(LocalDensity.current) { labelWidth.toDp() } + NavigationRailDesign.itemChromeWidth
    val limit = (availableWidth * NavigationRailDesign.maxWindowFraction)
        .coerceIn(NavigationRailDesign.expandedMinWidth, NavigationRailDesign.expandedMaxWidth)
    return desired.coerceIn(NavigationRailDesign.expandedMinWidth, limit)
}

@Composable
internal fun AppNavigationRail(
    selected: TopPage?,
    expanded: Boolean,
    expandedWidth: Dp,
    colors: AndroidColors,
    onExpandedChange: (Boolean) -> Unit,
    onSelect: (TopPage) -> Unit,
) {
    val target = if (expanded) WideNavigationRailValue.Expanded else WideNavigationRailValue.Collapsed
    val operation = if (expanded) androidLabel("androidTabs.railCollapse", "ナビゲーションを閉じる")
        else androidLabel("androidTabs.railExpand", "ナビゲーションを開く")
    val status = if (expanded) androidLabel("androidTabs.railExpanded", "展開済み")
        else androidLabel("androidTabs.railCollapsed", "折りたたみ済み")
    val arrowRotation = if (expanded == (LocalLayoutDirection.current == LayoutDirection.Ltr)) 0f else 180f
    val rotation = androidx.compose.animation.core.animateFloatAsState(arrowRotation,
        if (LocalReducedMotion.current) androidx.compose.animation.core.snap() else ExpressiveMotion.settle(),
        label = "Navigation rail toggle")
    val labelStyle = expandedRailLabelStyle()
    val scroll = rememberScrollState()
    val motion = LocalTabMotion.current?.takeIf { it.selected == selected }
    // 保存する開閉状態はアプリ側に一つだけ持ち、標準 state は現在の選択で初期化する。
    CompositionLocalProvider(LocalSaveableStateRegistry provides null) {
        val state = rememberWideNavigationRailState(target)
        LaunchedEffect(target) {
            // Compose のアニメーション倍率を標準 state と WideNavigationRail が参照する。
            if (target != state.targetValue) {
                if (expanded) state.expand() else state.collapse()
            }
        }
        // 標準レールの上端の余白を開閉列に使う。下だけをスクロールし、両状態で開閉操作を残す。
        Box(Modifier.bottomSurface(colors.quietSurface).testTag("navigation-rail")) {
            WideNavigationRail(
                modifier = Modifier.widthIn(max = expandedWidth),
                state = state,
                colors = WideNavigationRailDefaults.colors(containerColor = colors.quietSurface),
                windowInsets = WindowInsets(0, 0, 0, 0),
            ) {
                val railColors = WideNavigationRailItemDefaults.colors(
                    selectedIconColor = colors.foreground, selectedIndicatorColor = colors.headerLight,
                    unselectedIconColor = colors.secondary,
                )
                val drawerColors = NavigationDrawerItemDefaults.colors(
                    selectedContainerColor = colors.headerLight,
                    selectedIconColor = colors.foreground, selectedTextColor = colors.foreground,
                    unselectedIconColor = colors.secondary, unselectedTextColor = colors.secondary,
                )
                Column(
                    Modifier.width(if (expanded) expandedWidth else NavigationRailDesign.collapsedWidth)
                        .padding(top = NavigationRailDesign.contentInset).verticalScroll(scroll),
                ) {
                    for (page in navigationPages()) key(page) {
                        val title = androidLabel(page.translationKey, page.title)
                        val icon: @Composable () -> Unit = {
                            Box(if (motion?.selected == page) Modifier.graphicsLayer {
                                val scale = 1f + abs(motion.remaining()) * ExpressiveMotionDesign.railIconLift
                                scaleX = scale
                                scaleY = scale
                            } else Modifier) { NavigationIcon(page, colors) }
                        }
                        if (expanded) {
                            NavigationDrawerItem(
                                selected = page == selected, onClick = { onSelect(page) },
                                icon = icon,
                                label = { Text(title, style = labelStyle, maxLines = 2, overflow = TextOverflow.Ellipsis) },
                                modifier = Modifier.padding(horizontal = NavigationRailDesign.headerGap),
                                colors = drawerColors,
                            )
                        } else {
                            WideNavigationRailItem(
                                selected = page == selected, onClick = { onSelect(page) },
                                icon = icon, label = null, railExpanded = false,
                                modifier = Modifier.fillMaxWidth().heightIn(min = NavigationRailDesign.collapsedItemHeight)
                                    .semantics { contentDescription = title },
                                colors = railColors,
                            )
                        }
                    }
                }
            }
            Box(Modifier.matchParentSize()) {
                Row(Modifier.fillMaxWidth().padding(horizontal = NavigationRailDesign.headerInset),
                    horizontalArrangement = if (expanded) Arrangement.SpaceBetween else Arrangement.Center,
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    if (expanded) ZooBadge(colors, Modifier.size(NavigationRailDesign.logoSize))
                    MaterialIconAction(
                        UiIcon.ChevronLeft, operation, colors.foreground, action = { onExpandedChange(!expanded) },
                        modifier = Modifier.testTag("navigation-rail-toggle")
                            .semantics { stateDescription = status }.graphicsLayer { rotationZ = rotation.value },
                    )
                }
            }
        }
    }
}

@Composable
private fun NavigationIcon(page: TopPage, colors: AndroidColors) {
    val count = if (page == TopPage.Notifications) LocalUnreadNotificationCount.current() else 0
    val iconColor = LocalContentColor.current
    BadgedBox(
        badge = {
            if (count > 0) {
                val description = androidLabel(zoo.pluralKey("notifications.unread", count), "未読通知 $count 件",
                    "count" to count.toString())
                Badge(
                    modifier = Modifier.clearAndSetSemantics { contentDescription = description },
                    containerColor = colors.unread,
                    contentColor = colors.background,
                ) {
                    val density = LocalDensity.current
                    CompositionLocalProvider(LocalDensity provides Density(density.density, density.fontScale.coerceAtMost(1.2f))) {
                        Text(if (count > 99) "99+" else count.toString(), maxLines = 1)
                    }
                }
            }
        },
    ) {
        UiGlyph(page.icon, iconColor)
    }
}
